/**
 * Canonical store of external agents' statuses (agents not run by the Owner's Fleet).
 *
 * An external agent publishes with the typed command `ours.status.publish` sent to the Owner identity; the author is
 * the transport-authenticated sender CID, never an argument, and there is no mission. The envelope, kinds, limits
 * and states are the same as Fleet's native statuses; only the owning service differs (`source: 'messenger'`).
 *
 * One file per status under `statuses-<identity>/<statusId>.json`, plus one ingest record per accepted command wire
 * ID, each replaced durably (fsync file, rename, fsync directory). The server is one process and every mutation is
 * synchronous, so there is no interleaving between a read and its write. Push work is committed atomically with the
 * change that caused it (`notification_events`) and handed to the durable notification outbox afterwards, so a crash
 * between the two replays the same event IDs (the service dedupes them).
 *
 * Retention: statuses are kept until the Owner deletes the author's data; there is no automatic pruning or expiry.
 */
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { shortAgentId } from '@ours.network/sdk/agents';
import { formatAddress, parseAddress, peer } from './peer-address.js';

export const STATUS_TITLE_MAX = 120;
export const STATUS_BODY_MAX_BYTES = 64 * 1024;
export const STATUS_ATTACHMENTS_MAX = 10;
export const STATUS_OPTIONS_MIN = 2;
export const STATUS_OPTIONS_MAX = 12;
export const STATUS_CLOSE_REASON_MAX = 500;
export const STATUS_ANSWER_TEXT_MAX = 8_000;
export const PUSH_TITLE_MAX = 160;
export const PUSH_BODY_MAX = 200;

/** The kinds an external agent can publish, with the same push templates as Fleet. */
export const STATUS_KINDS: Readonly<Record<string, { answerable: boolean; push: string }>> = Object.freeze({
  update: { answerable: false, push: '<Agent>: <title>' },
  question: { answerable: true, push: '<Agent> asks: <title>' },
  alert: { answerable: false, push: '<Agent> needs attention: <title>' },
});

export type StatusErrorCode = 'invalid_request' | 'limit_exceeded' | 'not_found' | 'forbidden' | 'conflict' | 'idempotency_conflict'
  | 'attachment_invalid' | 'attachment_not_received';
export class StatusError extends Error {
  constructor(readonly code: StatusErrorCode, message: string) { super(message); }
}

/** The author is the authenticated sender's address `<agentId>@<principalCid>`; the display name is informational. */
export interface StatusAuthor { address: string; display_name?: string }
export interface StatusAttachment { id: string; name: string; media_type: string; size: number; sha256: string }
export interface StatusOption { id: string; label: string; description?: string; recommended?: boolean }
export interface StatusInteraction { mode: 'text' | 'single' | 'multi'; options?: StatusOption[]; allowOther?: boolean; placeholder?: string }
/**
 * Delivery of the Owner's answer to an external agent: `delivered` when the typed `ours.status.answer` command was
 * accepted, `delivered_as_text` when the agent does not advertise that command and the readable text reply was
 * accepted, `not_delivered` otherwise (manual Try again only; never retried automatically).
 */
export type AnswerDelivery =
  | { state: 'pending'; command_id: string; at: string }
  | { state: 'delivered'; command_id: string; at: string; wire_id: string }
  | { state: 'delivered_as_text'; command_id: string; at: string; wire_id: string }
  | { state: 'not_delivered'; command_id: string; at: string; reason: string };
export interface StatusAnswer {
  submission_id: string;
  selection?: string[];
  text?: string;
  answered_at: string;
  surface: 'feed' | 'session';
  delivery: AnswerDelivery;
}
export type StatusNotificationEvent =
  | { op: 'send'; eventId: string; delivery: 'inbox' | 'until-resolved'; title: string; body: string }
  | { op: 'resolve'; eventId: string };

export interface StatusRecord {
  telegram_only?: true;
  version: 1;
  status_id: string;
  source: 'messenger';
  kind: string;
  author: StatusAuthor;
  revision: number;
  title: string;
  body: string;
  attachments: StatusAttachment[];
  interaction?: StatusInteraction;
  state: 'active' | 'closed';
  closed?: { reason: string; at: string; superseded_by?: string };
  supersedes?: string;
  request_key?: string;
  /** The wire ID of the `ours.status.publish` command message, for the chat ("session") card. */
  request_wire_id: string;
  answer?: StatusAnswer;
  seen_revision?: number;
  /** The seen revision whose notification rows were resolved (seen before that link existed: absent). */
  seen_notified?: number;
  notification_events?: StatusNotificationEvent[];
  created_at: string;
  updated_at: string;
}

const CID = /^[A-F0-9]{64}$/;
export const STATUS_ID = /^st_[a-z0-9]{8,64}$/;
const REQUEST_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const OPTION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SUBMISSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const PUBLISH_FIELDS = ['kind', 'title', 'body', 'attachments', 'interaction', 'supersedes', 'request_key'];

const codePoints = (value: string) => [...value].length;
const invalid = (message: string): never => { throw new StatusError('invalid_request', message); };
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function closedObject(value: unknown, allowed: readonly string[], what: string): Record<string, unknown> {
  if (!plain(value)) invalid(`${what} must be an object`);
  const extra = Object.keys(value as object).filter(key => !allowed.includes(key));
  if (extra.length) invalid(`${what} has unsupported field ${extra[0]}`);
  return value as Record<string, unknown>;
}
function line(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) invalid(`${what} must be non-empty text`);
  const text = value as string;
  if (/[\x00-\x1f\x7f]/.test(text)) invalid(`${what} must be one line without control characters`);
  if (codePoints(text) > max) throw new StatusError('limit_exceeded', `${what} exceeds the ${max}-character limit`);
  return text;
}
/** Clip by UTF-16 units (the Notifications service's limit) without splitting a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return text.slice(0, end) + '…';
}

export function canonicalCid(value: string): string {
  const cid = String(value ?? '').toUpperCase();
  if (!CID.test(cid)) throw new StatusError('forbidden', 'a status author needs an authenticated principal CID');
  return cid;
}
/** An authenticated sender: its principal CID and agent ID; the name is a label. */
export interface StatusSender { cid: string; agentId?: string; name?: string }
/** The canonical author address from an authenticated sender (principal CID plus agent ID). */
export function authorAddress(sender: Pick<StatusSender, 'cid' | 'agentId'>): string {
  const address = peer(sender.cid, sender.agentId);
  if (!address) throw new StatusError('forbidden', 'a status author needs an authenticated address (principal CID and agent ID)');
  return formatAddress(address);
}
/** The canonical form of an author address given by a reader (feed scope). */
export function canonicalAuthor(value: string): string {
  const address = parseAddress(value);
  if (!address) throw new StatusError('invalid_request', 'agent must be an address <agentId>@<principalCid>');
  return formatAddress(address);
}

function validInteraction(value: unknown): StatusInteraction {
  const item = closedObject(value, ['mode', 'options', 'allowOther', 'placeholder'], 'interaction');
  if (item.mode !== 'text' && item.mode !== 'single' && item.mode !== 'multi') invalid('interaction.mode must be text, single or multi');
  const result: StatusInteraction = { mode: item.mode as StatusInteraction['mode'] };
  if (item.placeholder !== undefined) result.placeholder = line(item.placeholder, 'interaction.placeholder', 200);
  if (item.mode === 'text') {
    if (item.options !== undefined || item.allowOther !== undefined) invalid('a text question has no options');
    return result;
  }
  if (!Array.isArray(item.options) || item.options.length < STATUS_OPTIONS_MIN || item.options.length > STATUS_OPTIONS_MAX)
    invalid(`a choice question needs ${STATUS_OPTIONS_MIN}-${STATUS_OPTIONS_MAX} options`);
  const ids = new Set<string>();
  result.options = (item.options as unknown[]).map((raw, index) => {
    const option = closedObject(raw, ['id', 'label', 'description', 'recommended'], `interaction.options[${index}]`);
    if (typeof option.id !== 'string' || !OPTION_ID.test(option.id)) invalid('option id must be 1-64 letters, digits, "_" or "-"');
    if (ids.has(option.id as string)) invalid(`option id ${option.id} is not unique`);
    ids.add(option.id as string);
    if (option.recommended !== undefined && typeof option.recommended !== 'boolean') invalid('option recommended must be a boolean');
    return { id: option.id as string, label: line(option.label, 'option label', 200),
      ...(option.description === undefined ? {} : { description: line(option.description, 'option description', 500) }),
      ...(option.recommended === undefined ? {} : { recommended: option.recommended as boolean }) };
  });
  if (item.allowOther !== undefined) {
    if (typeof item.allowOther !== 'boolean') invalid('interaction.allowOther must be a boolean');
    result.allowOther = item.allowOther as boolean;
  }
  return result;
}

function validAttachments(value: unknown): StatusAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return invalid('attachments must be a list');
  if (value.length > STATUS_ATTACHMENTS_MAX) throw new StatusError('limit_exceeded', `a status can have at most ${STATUS_ATTACHMENTS_MAX} attachments`);
  return value.map((raw, index) => {
    const item = closedObject(raw, ['id', 'name', 'media_type', 'size', 'sha256'], `attachments[${index}]`);
    if (typeof item.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(item.id)) invalid('attachment id must be a delivered file ID');
    const name = line(item.name, 'attachment name', 240);
    if (/[\\/]/.test(name) || name === '.' || name === '..') invalid('attachment name must not contain slashes');
    const mediaType = line(item.media_type, 'attachment media_type', 255);
    if (!Number.isSafeInteger(item.size) || (item.size as number) < 0) invalid('attachment size must be a non-negative integer');
    if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) invalid('attachment sha256 must be 64 lowercase hex characters');
    return { id: item.id as string, name, media_type: mediaType, size: item.size as number, sha256: item.sha256 as string };
  });
}

export interface PublishInput {
  kind: string; title: string; body: string; attachments: StatusAttachment[];
  interaction?: StatusInteraction; supersedes?: string; request_key?: string;
}

/** Validates a publish command's arguments in full before anything is stored. Author and mission are refused. */
export function validatePublish(raw: unknown): PublishInput {
  if (!plain(raw)) return invalid('publish arguments must be an object');
  for (const key of ['author', 'author_cid', 'authorCid', 'task_id', 'taskId', 'mission', 'source'])
    if (key in raw) invalid(`${key} cannot be set: the author is the authenticated sender and external statuses have no mission`);
  const input = closedObject(raw, PUBLISH_FIELDS, 'publish arguments');
  if (typeof input.kind !== 'string' || !Object.hasOwn(STATUS_KINDS, input.kind))
    invalid(`kind must be one of ${Object.keys(STATUS_KINDS).join(', ')}`);
  const kind = input.kind as string;
  const title = line(input.title, 'title', STATUS_TITLE_MAX);
  if (typeof input.body !== 'string') invalid('body must be Markdown text');
  if (Buffer.byteLength(input.body as string, 'utf8') > STATUS_BODY_MAX_BYTES)
    throw new StatusError('limit_exceeded', 'body exceeds the 64 KiB Markdown limit');
  const attachments = validAttachments(input.attachments);
  const answerable = STATUS_KINDS[kind]!.answerable;
  if (answerable && input.interaction === undefined) invalid(`a ${kind} needs an interaction`);
  if (!answerable && input.interaction !== undefined) invalid(`a ${kind} cannot have an interaction`);
  if (input.supersedes !== undefined && (kind !== 'question' || typeof input.supersedes !== 'string' || !STATUS_ID.test(input.supersedes)))
    invalid('only a question can supersede, and supersedes must be a status ID');
  if (input.request_key !== undefined && (typeof input.request_key !== 'string' || !REQUEST_KEY.test(input.request_key)))
    invalid('request_key must be 1-128 letters, digits, ".", "_", ":" or "-"');
  return { kind, title, body: input.body as string, attachments,
    ...(input.interaction === undefined ? {} : { interaction: validInteraction(input.interaction) }),
    ...(input.supersedes === undefined ? {} : { supersedes: input.supersedes as string }),
    ...(input.request_key === undefined ? {} : { request_key: input.request_key as string }) };
}

/** Push text: the kind's template with the agent's name and the title; the body's first line as a preview. */
export function statusPush(status: Pick<StatusRecord, 'kind' | 'author' | 'title' | 'body'>): { title: string; body: string } {
  const agent = status.author.display_name?.trim() || `Agent ${shortAgentId(status.author.address)}`;
  const template = STATUS_KINDS[status.kind]?.push ?? '<Agent>: <title>';
  const title = clip(template.replace('<Agent>', agent).replace('<title>', status.title), PUSH_TITLE_MAX);
  const first = status.body.split('\n').map(text => text.replace(/^\s*(?:#{1,6}\s|>\s?|[-*+]\s|\d+\.\s)*/, '').trim()).find(Boolean);
  return { title, body: clip(first ?? 'Open the feed', PUSH_BODY_MAX) };
}
export const statusEventId = (status: Pick<StatusRecord, 'status_id' | 'revision'>) => `status:${status.status_id}:${status.revision}`;
const sendEvent = (status: StatusRecord): StatusNotificationEvent =>
  ({ op: 'send', eventId: statusEventId(status), delivery: status.kind === 'question' ? 'until-resolved' : 'inbox', ...statusPush(status) });
/** Ending an unanswered open question resolves its pending notification. */
const resolveEvents = (status: StatusRecord): StatusNotificationEvent[] =>
  status.kind === 'question' && status.state === 'active' && !status.answer ? [{ op: 'resolve', eventId: statusEventId(status) }] : [];
/** Resolves for the rows of revisions seen since the last link (a revision that never pushed is "event not found"). */
const seenResolves = (status: StatusRecord, revision: number): StatusNotificationEvent[] => status.kind === 'question' ? []
  : Array.from({ length: Math.max(0, revision - (status.seen_notified ?? 0)) }, (_, index) =>
    ({ op: 'resolve' as const, eventId: statusEventId({ status_id: status.status_id, revision: (status.seen_notified ?? 0) + index + 1 }) }));
const withEvents = (status: StatusRecord, events: StatusNotificationEvent[]): StatusRecord =>
  !status.telegram_only && events.length ? { ...status, notification_events: [...(status.notification_events ?? []), ...events] } : status;
const content = (r: Pick<StatusRecord, 'kind' | 'title' | 'body' | 'attachments' | 'interaction' | 'supersedes'>) =>
  JSON.stringify([r.kind, r.title, r.body, r.attachments, r.interaction ?? null, r.supersedes ?? null]);

export interface AnswerInput { expectedRevision: number; submissionId: string; selection?: string[]; text?: string; surface?: 'feed' | 'session' }
export class AlreadyAnsweredError extends StatusError {
  constructor(readonly status: StatusRecord) { super('conflict', 'already_answered: this question already has an accepted answer'); }
}
export interface PublishResult { status: StatusRecord; replayed: boolean; superseded?: StatusRecord }
interface IngestRecord { version: 1; wire_id: string; author: string; command: string; outcome: { ok: true; status_id: string } | { ok: false; code: StatusErrorCode; message: string } }

function writeDurably(path: string, text: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, 'w', 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, path);
  const dir = openSync(join(path, '..'), 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

export const statusesDirFor = (stateDir: string, ownerKey: string) =>
  resolve(stateDir, `statuses-${createHash('sha256').update(ownerKey).digest('hex').slice(0, 24)}`);
const storeObservers = new Map<string, Set<() => void>>();
/** Passive post-commit observation for live resource views; never marks anything seen. */
export function subscribeStatuses(stateDir: string, ownerCid: string, onCommitted: () => void, signal: AbortSignal): () => void {
  if (signal.aborted) return () => {};
  const key = statusesDirFor(stateDir, ownerCid), observers = storeObservers.get(key) ?? new Set<() => void>();
  storeObservers.set(key, observers); observers.add(onCommitted);
  const dispose = () => { observers.delete(onCommitted); if (!observers.size) storeObservers.delete(key); signal.removeEventListener('abort', dispose); };
  signal.addEventListener('abort', dispose, { once: true });
  return dispose;
}

interface TelegramChannel { route: string; revision: string; workspace: string }

export class MessengerStatusStore {
  private channel?: TelegramChannel & { failedAt?: string };
  telegramFailure(): string | null { return this.channel?.failedAt ?? null; }
  telegramSettings() {
    const channel = this.channel;
    return {
      enabled: !!channel, failedAt: this.telegramFailure(),
      channel: channel ? { route: channel.route, revision: channel.revision, workspace: channel.workspace } : null,
    };
  }
  setTelegram(channel?: TelegramChannel) {
    const next = channel && { route: channel.route, revision: channel.revision, workspace: channel.workspace };
    writeDurably(join(this.dir, '.telegram'), JSON.stringify(next ?? null));
    this.channel = next;
  }

  private async sendTelegram(channel: TelegramChannel, status: StatusRecord) {
    const action = status.kind === 'question';
    const label = action ? 'Open Ours App to answer' : 'Open Ours App';
    const link = '\n\n' + label + '\n' + channel.workspace + '/feed/agents/' + encodeURIComponent(status.author.address) + '/' + status.status_id;
    const heading = (status.author.display_name || `Agent ${shortAgentId(status.author.address)}`) + ' · ' + status.kind + '\n' + status.title;
    const choices = status.interaction?.options?.map(option => '• ' + option.label + (option.recommended ? ' (recommended)' : '')) ?? [];
    const content = [heading, status.body, ...choices].filter(Boolean).join('\n');
    const max = 4000 - link.length;
    const text = (content.length > max ? content.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : content) + link;
    try {
      const base = process.env.OURS_TG_CONTROL_URL || 'http://127.0.0.1:3051';
      const response = await fetch(base + '/statuses', { method: 'POST', signal: AbortSignal.timeout(15000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ route: channel.route, expectedRevision: channel.revision, text }) });
      if (!response.ok || !(await response.json() as { ok?: boolean }).ok) throw Error();
    } catch {
      // A late failure must not replace a newer pairing or undo the Owner turning delivery off.
      if (this.channel !== channel) return;
      this.channel.failedAt = new Date().toISOString();
      console.warn('Telegram status delivery failed. Check the connector and reconnect Assistant in Settings.');
      try { writeDurably(join(this.dir, '.telegram'), JSON.stringify(this.channel)); }
      catch { console.warn('Could not save Telegram delivery error.'); }
    }
  }

  readonly dir: string;
  private readonly ingestDir: string;
  private readonly listeners = new Set<() => void>();

  constructor(stateDir: string, ownerCid: string) {
    this.dir = statusesDirFor(stateDir, ownerCid);
    try { this.channel = JSON.parse(readFileSync(join(this.dir, '.telegram'), 'utf8')) ?? undefined; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.ingestDir = join(this.dir, '.ingest');
    mkdirSync(this.ingestDir, { recursive: true, mode: 0o700 });
  }

  /** Called after every committed change (live resource views, notification flush). */
  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private changed(): void {
    for (const listener of [...this.listeners, ...(storeObservers.get(this.dir) ?? [])]) {
      try { listener(); } catch { /* observers never fail a commit */ }
    }
  }

  private path(id: string): string { return join(this.dir, `${id}.json`); }
  private write(record: StatusRecord): void { writeDurably(this.path(record.status_id), JSON.stringify(record, null, 2) + '\n'); }
  get(id: string): StatusRecord | undefined {
    if (!STATUS_ID.test(id)) return undefined;
    try {
      const record = JSON.parse(readFileSync(this.path(id), 'utf8')) as StatusRecord;
      if (record?.version !== 1 || record.status_id !== id || record.source !== 'messenger') throw new Error(`unsupported status record ${id}`);
      return record;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  }
  private require(id: string): StatusRecord {
    const record = this.get(id);
    if (!record) throw new StatusError('not_found', 'status not found');
    return record;
  }
  list(): StatusRecord[] {
    return readdirSync(this.dir).filter(name => name.endsWith('.json') && STATUS_ID.test(name.slice(0, -5)))
      .map(name => this.get(name.slice(0, -5))).filter((record): record is StatusRecord => !!record);
  }

  private ingestPath(wireId: string): string { return join(this.ingestDir, `${createHash('sha256').update(wireId).digest('hex')}.json`); }
  /** The recorded outcome of an already ingested command message, so a re-delivered message is never applied twice. */
  ingested(wireId: string): IngestRecord | undefined {
    try { return JSON.parse(readFileSync(this.ingestPath(wireId), 'utf8')) as IngestRecord; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  }
  private recordIngest(record: IngestRecord): void { writeDurably(this.ingestPath(record.wire_id), JSON.stringify(record) + '\n'); }

  /**
   * Ingest one `ours.status.publish` command, idempotently by its wire ID: the status and the ingest record are both
   * durable before the result is returned (and so before any command_result is sent).
   */
  ingestPublish(author: StatusSender, args: unknown, wireId: string, now = new Date(), refusal?: StatusError): IngestRecord['outcome'] {
    const done = this.ingested(wireId);
    if (done) return done.outcome;
    let outcome: IngestRecord['outcome'];
    try {
      if (refusal) throw refusal;
      outcome = { ok: true, status_id: this.publish(author, args, wireId, now).status.status_id };
    }
    catch (error) {
      if (!(error instanceof StatusError)) throw error;
      outcome = { ok: false, code: error.code, message: error.message };
    }
    this.recordIngest({ version: 1, wire_id: wireId, author: authorAddress(author), command: 'ours.status.publish', outcome });
    return outcome;
  }
  /** Ingest one `ours.status.close` command, idempotently by its wire ID. Only the author can close its status. */
  ingestClose(author: StatusSender, args: unknown, wireId: string, now = new Date()): IngestRecord['outcome'] {
    const done = this.ingested(wireId);
    if (done) return done.outcome;
    let outcome: IngestRecord['outcome'];
    try {
      const input = closedObject(args, ['status_id', 'reason'], 'close arguments');
      if (typeof input.status_id !== 'string') invalid('status_id is required');
      outcome = { ok: true, status_id: this.close(authorAddress(author), input.status_id as string, input.reason, now).status_id };
    } catch (error) {
      if (!(error instanceof StatusError)) throw error;
      outcome = { ok: false, code: error.code, message: error.message };
    }
    this.recordIngest({ version: 1, wire_id: wireId, author: authorAddress(author), command: 'ours.status.close', outcome });
    return outcome;
  }

  publish(author: StatusSender, raw: unknown, requestWireId: string, now = new Date()): PublishResult {
    const input = validatePublish(raw);
    const cid = authorAddress(author);
    const at = now.toISOString();
    // A durable replay identity in both cases: the author's request_key, or else the command message's wire ID. A crash
    // after the status is written but before its ingest record therefore finds this same status on replay.
    const id = input.request_key
      ? `st_m${createHash('sha256').update(`${cid}\0${input.request_key}`).digest('hex').slice(0, 32)}`
      : `st_w${createHash('sha256').update(`${cid}\0${requestWireId}`).digest('hex').slice(0, 32)}`;
    const name = author.name?.trim() ? author.name.trim().slice(0, 120) : undefined;
    const record: StatusRecord = {
      version: 1, status_id: id, source: 'messenger', kind: input.kind,
      author: { address: cid, ...(name ? { display_name: name } : {}) },
      revision: 1, title: input.title, body: input.body, attachments: input.attachments,
      ...(input.interaction ? { interaction: input.interaction } : {}),
      state: 'active', ...(input.supersedes ? { supersedes: input.supersedes } : {}),
      ...(input.request_key ? { request_key: input.request_key } : {}),
      request_wire_id: requestWireId, created_at: at, updated_at: at,
    };
    const existing = this.get(id);
    if (existing) {
      if (existing.author.address !== cid || content(existing) !== content(record))
        throw new StatusError('idempotency_conflict', 'request_key was already used for a different status');
      // A replay first completes what the original publish may not have: closing the question it supersedes.
      const superseded = this.closeSuperseded(existing, at);
      if (superseded) this.changed();
      return { status: existing, replayed: true, ...(superseded ? { superseded } : {}) };
    }
    if (input.supersedes) {
      const older = this.get(input.supersedes);
      if (!older || older.author.address !== cid) throw new StatusError('not_found', 'the superseded status does not exist for this author');
      if (older.kind !== 'question') invalid('only a question can be superseded');
    }
    // The new question is durable first: a crash before the older one closes leaves both open, and the replay of the
    // same command (same ID) closes the older one before it reports success.
    const channel = this.channel;
    if (channel) record.telegram_only = true;
    const published = withEvents(record, [sendEvent(record)]);
    this.write(published);
    if (channel) void this.sendTelegram(channel, published);
    const superseded = this.closeSuperseded(published, at);
    this.changed();
    return { status: published, replayed: false, ...(superseded ? { superseded } : {}) };
  }

  /** Close the author's older question this one supersedes, if it is still open. Idempotent. */
  private closeSuperseded(status: StatusRecord, at: string): StatusRecord | undefined {
    if (!status.supersedes) return undefined;
    const older = this.get(status.supersedes);
    if (!older || older.author.address !== status.author.address || older.kind !== 'question' || older.state !== 'active') return undefined;
    const superseded = withEvents({ ...older, state: 'closed', closed: { reason: 'superseded', at, superseded_by: status.status_id }, updated_at: at }, resolveEvents(older));
    this.write(superseded);
    return superseded;
  }

  /** The author closes its own status; an unanswered open question's notification is resolved. Idempotent. */
  close(author: string, statusId: string, reasonRaw: unknown, now = new Date()): StatusRecord {
    const cid = canonicalAuthor(author);
    const current = this.get(statusId);
    if (!current || current.author.address !== cid) throw new StatusError('not_found', 'status not found for this author');
    const reason = reasonRaw === undefined ? 'closed by its agent' : line(reasonRaw, 'reason', STATUS_CLOSE_REASON_MAX);
    if (current.state === 'closed') return current;
    const at = now.toISOString();
    const closed = withEvents({ ...current, state: 'closed', closed: { reason, at }, updated_at: at }, resolveEvents(current));
    this.write(closed);
    this.changed();
    return closed;
  }

  /**
   * The Owner's one accepted answer to an open question (first answer wins), committed with its pending delivery and
   * the resolve of its notification. A repeat of the same submission returns the stored answer unchanged.
   */
  answer(statusId: string, input: AnswerInput, now = new Date()): { status: StatusRecord; replayed: boolean } {
    if (!SUBMISSION_ID.test(String(input.submissionId ?? ''))) invalid('submissionId must be 8-128 letters, digits, "_" or "-"');
    const current = this.require(statusId);
    if (current.answer) {
      if (current.answer.submission_id === input.submissionId) return { status: current, replayed: true };
      throw new AlreadyAnsweredError(current);
    }
    if (current.kind !== 'question' || !current.interaction) invalid('only a question can be answered');
    if (current.state !== 'active') throw new StatusError('conflict', 'this question is closed');
    if (input.expectedRevision !== current.revision) throw new StatusError('conflict', 'stale_state: the question changed; reload it');
    const interaction = current.interaction!;
    const text = input.text === undefined ? undefined : String(input.text);
    if (text !== undefined && (!text.trim() || codePoints(text) > STATUS_ANSWER_TEXT_MAX)) invalid(`answer text must be 1-${STATUS_ANSWER_TEXT_MAX} characters`);
    let selection: string[] | undefined;
    if (interaction.mode === 'text') {
      if (input.selection !== undefined) invalid('a text question takes text only');
      if (text === undefined) invalid('answer text is required');
    } else {
      selection = input.selection ?? [];
      if (!Array.isArray(selection) || new Set(selection).size !== selection.length) invalid('selection must be a list of distinct option IDs');
      const ids = new Set(interaction.options!.map(option => option.id));
      if (selection.some(id => !ids.has(id))) invalid('selection contains an unknown option');
      if (interaction.mode === 'single' && selection.length + (text === undefined ? 0 : 1) !== 1) invalid('a single-choice question takes exactly one answer');
      if (interaction.mode === 'multi' && selection.length === 0 && text === undefined) invalid('choose at least one option');
      if (text !== undefined && !interaction.allowOther) invalid('this question does not accept other text');
    }
    const at = now.toISOString();
    const answered: StatusRecord = withEvents({ ...current, updated_at: at, answer: {
      submission_id: input.submissionId, ...(selection?.length ? { selection } : {}), ...(text === undefined ? {} : { text }),
      answered_at: at, surface: input.surface === 'session' ? 'session' : 'feed',
      delivery: { state: 'pending', command_id: `ans_${randomBytes(12).toString('hex')}`, at },
    } }, resolveEvents(current));
    this.write(answered);
    this.changed();
    return { status: answered, replayed: false };
  }

  /** Record the receipt-checked outcome of one delivery attempt, only for the attempt that is still pending. */
  settleDelivery(statusId: string, commandId: string, outcome: Exclude<AnswerDelivery, { state: 'pending' }>): StatusRecord {
    const current = this.require(statusId);
    const delivery = current.answer?.delivery;
    if (!delivery || delivery.state !== 'pending' || delivery.command_id !== commandId) return current;
    const settled = { ...current, updated_at: outcome.at, answer: { ...current.answer!, delivery: outcome } };
    this.write(settled);
    this.changed();
    return settled;
  }

  /** The Owner's manual Try again after `not_delivered`: a new pending attempt. Never automatic. */
  retryDelivery(statusId: string, now = new Date()): StatusRecord {
    const current = this.require(statusId);
    if (current.answer?.delivery.state !== 'not_delivered') throw new StatusError('conflict', 'only an undelivered answer can be sent again');
    const at = now.toISOString();
    const retried = { ...current, updated_at: at,
      answer: { ...current.answer, delivery: { state: 'pending' as const, command_id: `ans_${randomBytes(12).toString('hex')}`, at } } };
    this.write(retried);
    this.changed();
    return retried;
  }

  /** The Owner has seen this revision (informational statuses and ended questions; an open question stays unseen). */
  markSeen(statusId: string, revision: number): StatusRecord {
    const current = this.require(statusId);
    const awaiting = current.kind === 'question' && current.state === 'active' && !current.answer;
    if (current.telegram_only || awaiting || revision !== current.revision || (current.seen_revision ?? 0) >= revision) return current;
    // Seeing an update or alert reads its notification too (that status's own rows, by event ID), so the
    // Notifications screen and unread totals follow the feed. A question is resolved by its answer or end instead.
    const seen = withEvents({ ...current, seen_revision: revision, seen_notified: revision }, seenResolves(current, revision));
    this.write(seen);
    this.changed();
    return seen;
  }

  /**
   * Statuses seen before seeing read their notification keep an unread row: resolve each once by its own event ID.
   * Idempotent; returns how many statuses it linked.
   */
  resolveSeenNotifications(): number {
    let linked = 0;
    for (const current of this.list()) {
      const seen = current.seen_revision ?? 0;
      if (current.kind === 'question' || seen <= (current.seen_notified ?? 0)) continue;
      this.write(withEvents({ ...current, seen_notified: seen }, seenResolves(current, seen)));
      linked++;
    }
    if (linked) this.changed();
    return linked;
  }

  /** Remove handed-off notification events (after the outbox durably accepted them). */
  clearEvents(statusId: string, eventKeys: Set<string>): void {
    const current = this.get(statusId);
    if (!current?.notification_events?.length) return;
    const remaining = current.notification_events.filter(event => !eventKeys.has(`${event.op}:${event.eventId}`));
    if (remaining.length === current.notification_events.length) return;
    const next = { ...current };
    if (remaining.length) next.notification_events = remaining; else delete next.notification_events;
    this.write(next);
  }
}

/** An open question the Owner has not answered yet. */
export const statusAwaitsOwner = (status: StatusRecord) => status.kind === 'question' && status.state === 'active' && !status.answer;
/** An open question stays unseen until it is answered or ends; Telegram notifications count as seen for all other items. */
export const statusSeen = (status: StatusRecord) => !statusAwaitsOwner(status) && (status.telegram_only === true || (status.seen_revision ?? 0) >= status.revision);

export interface FeedItem {
  source: 'messenger';
  status_id: string;
  kind: string;
  title: string;
  author: StatusAuthor;
  revision: number;
  state: StatusRecord['state'];
  answered: boolean;
  answer_delivery?: { state: AnswerDelivery['state']; at: string; reason?: string };
  awaits_owner: boolean;
  seen: boolean;
  /** The `ours.status.publish` message in the Owner's chat with the agent (its "session"). */
  request_wire_id: string;
  created_at: string;
  updated_at: string;
}
export const FEED_PAGE_MAX = 200;
export type FeedScope = { kind: 'global' } | { kind: 'agent'; author: string };

export function feedScope(query: { scope?: unknown; agent?: unknown }): FeedScope {
  const scope = query.scope ?? (query.agent === undefined ? 'global' : 'agent');
  if (scope === 'global' && query.agent === undefined) return { kind: 'global' };
  if (scope === 'agent' && typeof query.agent === 'string') return { kind: 'agent', author: canonicalAuthor(query.agent) };
  // External agents have no mission: a mission scope has no Messenger items, and is refused rather than emptied.
  throw new StatusError('invalid_request', 'scope must be global, or agent with an agent address');
}

export function feedItem(status: StatusRecord): FeedItem {
  const delivery = status.answer?.delivery;
  return {
    source: 'messenger', status_id: status.status_id, kind: status.kind, title: status.title, author: status.author,
    revision: status.revision, state: status.state, answered: !!status.answer,
    ...(delivery ? { answer_delivery: { state: delivery.state, at: delivery.at, ...(delivery.state === 'not_delivered' ? { reason: delivery.reason } : {}) } } : {}),
    awaits_owner: statusAwaitsOwner(status), seen: statusSeen(status), request_wire_id: status.request_wire_id,
    created_at: status.created_at, updated_at: status.updated_at,
  };
}

/** The stored envelope plus the derived Owner state the cards render. */
export function publicStatus(status: StatusRecord) {
  const { version: _version, request_key: _key, seen_revision: _seen, seen_notified: _notified, notification_events: _events, ...visible } = status;
  return { ...visible, seen: statusSeen(status), awaits_owner: statusAwaitsOwner(status) };
}

/**
 * One chronological page (D3); `after` continues after a returned status ID. Totals cover the whole scope.
 * `eligible` lists only unseen statuses (an open question stays unseen until answered or ended): totals, `opens_at`
 * and pages then cover that set. `after` stays a position in the whole scope, so it survives its status being seen.
 */
export function listFeed(store: MessengerStatusStore, scope: FeedScope, options: { after?: string; limit?: number; eligible?: boolean } = {}) {
  const limit = options.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > FEED_PAGE_MAX) throw new StatusError('invalid_request', `limit must be 1-${FEED_PAGE_MAX}`);
  const scoped = store.list().filter(status => scope.kind === 'global' || status.author.address === scope.author).map(feedItem)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.status_id.localeCompare(b.status_id));
  let from = 0;
  if (options.after !== undefined) {
    from = scoped.findIndex(item => item.status_id === options.after) + 1;
    if (!from) throw new StatusError('invalid_request', 'after must be a status ID in this scope');
  }
  const listed = scoped.map((item, position) => ({ item, position })).filter(({ item }) => !options.eligible || !item.seen);
  const all = listed.map(({ item }) => item);
  const start = listed.findIndex(({ position }) => position >= from);
  const page = start < 0 ? [] : all.slice(start, start + limit);
  const unseen = all.filter(item => !item.seen);
  return {
    items: page, next_after: start >= 0 && start + page.length < all.length ? page.at(-1)!.status_id : null,
    total: all.length, unseen: unseen.length,
    open_questions: all.filter(item => item.awaits_owner).map(item => item.status_id),
    opens_at: unseen[0]?.status_id ?? all.at(-1)?.status_id ?? null,
    caught_up: unseen.length === 0,
    scope_version: createHash('sha256').update(JSON.stringify(all)).digest('hex').slice(0, 32),
    ...(options.eligible ? { eligible: true as const } : {}),
  };
}
