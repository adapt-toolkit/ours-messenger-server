import { StatusService } from './status-service.js';
import { FEED_PAGE_MAX, StatusError, feedScope, listFeed, publicStatus } from './statuses.js';
import { ResourceConnections, ResourceBindingError } from './resource-connections.js';
import { canonicalResourceDescriptor, projectActivity, projectMessageWindow, RESOURCE_ASSEMBLY_BYTES, type ResourceDescriptor } from './resource-views.js';
import { readHumanProfile, writeHumanProfile, workspaceProfile } from './workspace-profile.js';
// The browser surface projected from the shared daemon's durable history.
//
// WHAT IS DELIBERATELY ABSENT, because an absence is invisible unless it is written
// down:
//
//   * `getMessages` IS NOT EXPOSED. It is the CONSUMING read: it hands messages to
//     an agent and emits a read receipt on the way past. A frontend polling it would
//     silently tell every peer that a human had read messages nobody had looked at.
//     The frontend's read path is `GET /api/conversations/:contact` (non-consuming)
//     and `POST /api/conversations/:contact/read` when a person actually sees them.
//     The consuming agent path remains an SDK-host concern outside this server;
//     messenger neither exposes it nor includes an MCP transport.
//
//   * THE CONTROL-PLANE METHODS ARE NOT PORTED. sendControl, manageRoot,
//     listManagedRoots, disableMonitoring belong to the browser-node surface being
//     dismantled. Porting them would carry the thing this repo exists to end.
//
//   * `a2a_notifications` IN ITS ENTIRETY — handout ledger, token issue/rotate/
//     revoke, five hooks. It existed so a browser node could hand tokens to a
//     third-party notifier. This server IS the notifier.

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HistoryFile, OursClient, OursError } from '@ours.network/sdk';
import { ConversationPageError, DEFAULT_PAGE_LIMIT, projectHistoryPage } from './conversation.js';
import type { PushStore } from './push.js';
import { mediaResponsePolicy } from './media-response.js';
import type { Runtime } from './daemon.js';
import type { MessengerConfig } from './config.js';
import type { BuildInfo } from './build-info.js';
import { type MessengerEvent, MessengerEventBus, toSse } from './events.js';
import { publicEngineError, publicInternalError } from './security.js';
import { projectCatalog, requireBoundedJson } from './typed-commands.js';
import {
  CommandInvocationStore, InvocationCapacityError, InvocationConflictError, invocationFingerprint,
} from './command-invocations.js';
import { HtmlPreviewTransformError, MAX_HTML_PREVIEW_BYTES, transformHtmlPreview } from './html-preview-transform.js';
// @ts-ignore -- shared pure-JS core, typed by its sibling .d.mts at this seam.
import { contactDisplayName } from '../shared/roomMessageCore.mjs';
// @ts-ignore -- shared pure-JS core, typed by its sibling .d.mts at this seam.
import { HTML_PREVIEW_CSP, isHtmlAttachment } from '../src/html-preview-policy.mjs';

const HTML_PREVIEW_RESPONSE_CSP = `${HTML_PREVIEW_CSP}; sandbox; frame-ancestors 'self'`;

interface ReplyReference {
  readonly wire_id: string;
  readonly sentence?: number;
}

export const API_PREFIX = '/api/';
export const MAX_HTTP_BODY_BYTES = 32 * 1024 * 1024;
export const MAX_INLINE_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_PUSH_BODY_BYTES = 16 * 1024;

export interface ApiDeps {
  readonly runtime: Runtime;
  readonly push: PushStore;
  readonly config: MessengerConfig;
  readonly buildInfo: BuildInfo;
  readonly watcherStats: () => Record<string, number>;
  readonly events: MessengerEventBus;
  readonly identityCid: string;
  readonly retireContactNotifications?: (cid: string) => void;
  readonly commandInvocations?: CommandInvocationStore;
  /** External agents' statuses (typed `ours.status.*` commands); absent when typed commands are disabled. */
  readonly statuses?: StatusService;
  /** Test seams; production uses the contract defaults. */
  readonly sseHeartbeatMs?: number;
  readonly sseQueueLimit?: number;
  readonly healthTimeoutMs?: number;
}

const resourceConnections = new WeakMap<ApiDeps, ResourceConnections>();
function resourceService(deps: ApiDeps): ResourceConnections {
  let service = resourceConnections.get(deps);
  if (!service) {
    service = new ResourceConnections({ client: deps.runtime.client, identity: deps.config.identity,
      identityCid: deps.identityCid, stateDir: deps.config.stateDir,
      project: (descriptor, signal, source) => projectResourceView(deps, descriptor, signal, source) });
    resourceConnections.set(deps, service);
  }
  return service;
}

const invocationStores = new WeakMap<ApiDeps, CommandInvocationStore>();
function invocationStore(deps: ApiDeps): CommandInvocationStore {
  if (deps.commandInvocations) return deps.commandInvocations;
  let store = invocationStores.get(deps);
  if (!store) {
    store = CommandInvocationStore.open(deps.config.stateDir, deps.identityCid);
    invocationStores.set(deps, store);
  }
  return store;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const bad = (m: string) => new HttpError(400, m);

function statusService(deps: ApiDeps): StatusService {
  if (!deps.statuses) throw new HttpError(404, 'Agent statuses are unavailable (typed commands are disabled)');
  return deps.statuses;
}
/** Status errors keep their stable code in the message so the App can reload on `stale_state`/`already_answered`. */
function statusHttpError(error: unknown): unknown {
  if (!(error instanceof StatusError)) return error;
  const status = error.code === 'not_found' ? 404 : error.code === 'forbidden' ? 403
    : error.code === 'conflict' || error.code === 'idempotency_conflict' ? 409 : error.code === 'limit_exceeded' ? 413 : 400;
  return new HttpError(status, error.message);
}

/** A required string body field. Rejects empty and non-strings alike. */
function str(body: Record<string, unknown>, key: string): string {
  const v = body[key];
  if (typeof v !== 'string' || v === '') throw bad(`${key} must be a non-empty string`);
  return v;
}

function optStr(body: Record<string, unknown>, key: string): string | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v === '') throw bad(`${key}, when present, must be a non-empty string`);
  return v;
}

function optBool(body: Record<string, unknown>, key: string): boolean | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw bad(`${key}, when present, must be a boolean`);
  return v;
}

function filename(body: Record<string, unknown>): string {
  const value = str(body, 'filename').normalize('NFC');
  if (value.length > 255 || /[\u0000-\u001f\u007f/\\]/.test(value) || value === '.' || value === '..') {
    throw bad('filename must be a safe basename of at most 255 characters');
  }
  return value;
}

function mime(body: Record<string, unknown>): string {
  const value = body.mime === undefined ? 'application/octet-stream' : str(body, 'mime');
  if (value.length > 255 || /[\r\n]/.test(value) || !/^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+(?:\s*;\s*[\w!#$&^_.+-]+=[\w!#$&^_.+:-]+)*$/i.test(value)) {
    throw bad('mime must be a safe MIME type with optional token parameters');
  }
  return value;
}

function replyReference(body: Record<string, unknown>): ReplyReference | null {
  const wireId = optStr(body, 'reply_to_wire_id');
  if (!wireId) return null;
  if (body.reply_to_sentence === undefined) return { wire_id: wireId };
  const sentence = Number(body.reply_to_sentence);
  if (!Number.isSafeInteger(sentence) || sentence < 1) throw bad('reply_to_sentence must be a positive integer');
  return { wire_id: wireId, sentence };
}

function outcomeWireId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const wireId = (value as Record<string, unknown>).wireId;
  return typeof wireId === 'string' && wireId ? wireId : undefined;
}

function outcomeKind(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const kind = (value as Record<string, unknown>).kind;
  return typeof kind === 'string' ? kind : undefined;
}

/**
 * A SEND THAT RODE A CONTACT INTRODUCTION IS NOT A FAILED SEND.
 *
 * `sendMessage` to an identity this one has no contact edge with cannot use the
 * ordinary send transaction — there is no edge to send over. The SDK connects on
 * the way past and carries the text INSIDE the introduction, and reports
 * `{ kind: 'introduced' }`. The message arrives. What it does not get is a wire
 * id, because the introduction carries no slot for one, and everything keyed by a
 * wire id is therefore permanently unavailable for that one message: it is absent
 * from the sender's own conversation history, and no delivered or read receipt can
 * ever name it.
 *
 * THIS ROUTE USED TO THROW ON THE MISSING WIRE ID, which answered a successful
 * send with HTTP 500 and made the client render "the message was not delivered"
 * over a message the peer had already received — the surface asserting a
 * falsehood about a delivered message. The outcome is now reported for what it
 * is: delivered, and untracked. The client keeps the message on screen, does not
 * wait for a canonical row that will never appear, and does not invent a receipt
 * it cannot have.
 *
 * A missing wire id on any OTHER outcome kind is still a fault and still throws:
 * those paths promise a tracked send and a silent downgrade would hide it.
 */
const INTRODUCED = 'introduced';

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_HTTP_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const c of req) {
    bytes += (c as Buffer).length;
    // A cap, because this process has no auth in front of it and an unbounded
    // body is the cheapest way to take a self-hosted box down. sendFile's
    // base64 path is the largest legitimate body, hence 32 MiB rather than 1.
    if (bytes > maxBytes) throw new HttpError(413, `request body too large (${maxBytes} byte cap)`);
    chunks.push(c as Buffer);
  }
  if (bytes === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw bad('body must be valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw bad('body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

const pushMutationWindows = new WeakMap<PushStore, Map<string, { startedAt: number; count: number }>>();
const MAX_PUSH_RATE_CLIENTS = 1_024;
function requirePushMutationRate(store: PushStore, req: IncomingMessage, now = Date.now()): void {
  const key = req.socket.remoteAddress ?? 'unknown';
  const windows = pushMutationWindows.get(store) ?? new Map<string, { startedAt: number; count: number }>();
  pushMutationWindows.set(store, windows);
  if (!windows.has(key) && windows.size >= MAX_PUSH_RATE_CLIENTS) {
    for (const [address, window] of windows) {
      if (now - window.startedAt >= 60_000) windows.delete(address);
    }
    if (windows.size >= MAX_PUSH_RATE_CLIENTS) throw new HttpError(429, 'push mutation rate limit exceeded');
  }
  const existing = windows.get(key);
  const current = !existing || now - existing.startedAt >= 60_000 ? { startedAt: now, count: 0 } : existing;
  current.count++;
  windows.set(key, current);
  if (current.count > 30) throw new HttpError(429, 'push mutation rate limit exceeded');
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length) });
  res.end(body);
}

function rawHeaderValues(req: IncomingMessage, name: string): string[] {
  const values: string[] = [];
  const raw = req.rawHeaders ?? [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i].toLowerCase() === name) values.push(raw[i + 1]);
  }
  if (values.length !== 0 || raw.length !== 0) return values;
  const fallback = req.headers[name];
  return Array.isArray(fallback) ? fallback : typeof fallback === 'string' ? [fallback] : [];
}

/** Enforce browser mutation intent before body iteration or route dispatch. */
function requireMutationIntent(req: IncomingMessage, expectedOrigin: string): void {
  const contentTypes = rawHeaderValues(req, 'content-type');
  const mediaType = contentTypes.length === 1 ? contentTypes[0].split(';', 1)[0].trim().toLowerCase() : '';
  if (mediaType !== 'application/json') throw new HttpError(415, 'Content-Type must be application/json');

  const origins = rawHeaderValues(req, 'origin');
  if (origins.length !== 1 || origins[0] !== expectedOrigin) {
    throw new HttpError(403, 'Request origin is not allowed');
  }

  const csrf = rawHeaderValues(req, 'x-ours-messenger-csrf');
  if (csrf.length !== 1 || csrf[0] !== '1') throw new HttpError(403, 'CSRF header is required');
}

function inlineBase64(body: Record<string, unknown>): string {
  if (Object.hasOwn(body, 'path')) throw bad('path is not accepted; use data_base64');
  const value = body.data_base64;
  if (typeof value !== 'string') throw bad('data_base64 must be a base64 string');
  if (value.length % 4 !== 0) throw bad('data_base64 must be valid canonical base64');
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const decodedBytes = (value.length / 4) * 3 - padding;
  if (decodedBytes > MAX_INLINE_FILE_BYTES) {
    throw new HttpError(413, `decoded file exceeds ${MAX_INLINE_FILE_BYTES} byte cap`);
  }
  const contentLength = value.length - padding;
  for (let i = 0; i < contentLength; i++) {
    const code = value.charCodeAt(i);
    const valid = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) || code === 43 || code === 47;
    if (!valid) throw bad('data_base64 must be valid canonical base64');
  }
  for (let i = contentLength; i < value.length; i++) {
    if (value.charCodeAt(i) !== 61) throw bad('data_base64 must be valid canonical base64');
  }
  return value;
}

/**
 * The person on this host: the Human root itself, or a permanent identity the daemon describes as a role
 * under a root. Temporary identities and identities without a described root are neither.
 */
function humanIdentity(value: unknown): { rootCid?: string } | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const identity = value as Record<string, unknown>;
  if (identity.temporary !== false || typeof identity.cid !== 'string') return undefined;
  if (identity.isRoot === true) return {};
  const rootCid = identity.rootCid;
  if (identity.isRoot !== false || identity.described !== true || typeof identity.roleId !== 'string' || !identity.roleId
      || typeof rootCid !== 'string' || !/^[a-f0-9]{64}$/i.test(rootCid) || rootCid.toLowerCase() === identity.cid.toLowerCase()) return undefined;
  return { rootCid };
}

function publicIdentity(value: unknown): Readonly<Record<string, string>> {
  if (value === null || typeof value !== 'object') return {};
  const identity = value as Record<string, unknown>;
  const out: Record<string, string> = {};
  if (typeof identity.cid === 'string') out.cid = identity.cid;
  if (typeof identity.name === 'string') out.name = identity.name;
  if (typeof identity.bio === 'string') out.bio = identity.bio;
  return out;
}

function publicFetchedFiles(value: unknown): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object') return { files: [] };
  const result = value as Record<string, unknown>;
  const files = Array.isArray(result.files) ? result.files.map((entry) => {
    if (entry === null || typeof entry !== 'object') return {};
    const file = entry as Record<string, unknown>;
    const safe: Record<string, unknown> = {};
    for (const key of [
      'file_id', 'wire_id', 'from', 'filename', 'mime', 'size', 'sha256',
      'status', 'date', 'kind', 'transcription',
    ]) {
      if (file[key] !== undefined) safe[key] = file[key];
    }
    return safe;
  }) : [];
  return {
    files,
    ...(result.mode === 'all_unread' || result.mode === 'selected' ? { mode: result.mode } : {}),
    ...(Array.isArray(result.requested) || result.requested === null ? { requested: result.requested } : {}),
  };
}

/** Preserve the SDK contact name and add the label presentation surfaces should render. */
export function presentContacts(value: Awaited<ReturnType<OursClient['listContacts']>>) {
  return {
    ...value,
    capabilities: { canonicalPeerReads: 1 as const },
    contacts: value.contacts.map((contact) => ({
      ...contact,
      display_name: contactDisplayName(contact.name) as string,
    })),
    pending: value.pending.map((contact) => ({
      ...contact,
      display_name: contactDisplayName(contact.name) as string,
    })),
  };
}

async function resolveContact(client: OursClient, contact: string): Promise<{
  readonly cid: string;
  readonly announcedName: string;
}> {
  const contacts = await client.listContacts();
  const row = contacts.contacts.find((item) => item.container_id === contact || item.name === contact);
  return { cid: row?.container_id ?? contact, announcedName: row?.name ?? contact };
}

type CanonicalPeer = NonNullable<import('./conversation.js').ConversationPage['peer']>;
function canonicalPeer(cid: string): CanonicalPeer {
  if (!/^[a-f0-9]{64}$/i.test(cid)) throw bad('peer CID must be exactly 64 hexadecimal characters');
  return { kind: 'cid', cid };
}

/** Explicit CID callers never consult the mutable name/alias directory. */
async function projectConversationPage(client: OursClient, contact: string, query: URLSearchParams, pin?: CanonicalPeer) {
  if (pin && [...query.keys()].some(key => !['before', 'limit', 'preview'].includes(key) || query.getAll(key).length !== 1))
    throw bad('invalid peer page query');
  const previews = query.getAll('preview');
  if (previews.length > 1 || (previews.length === 1 && previews[0] !== 'none')) {
    throw bad('preview must be omitted or exactly none');
  }
  const omitPreview = !!pin || previews.length === 1;
  const rawLimit = query.get('limit');
  const limit = rawLimit === null ? DEFAULT_PAGE_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new ConversationPageError(`limit must be an integer in 1..200, got ${String(rawLimit)}`);
  }
  const peer = pin ? { cid: pin.cid, announcedName: '' } : await resolveContact(client, contact);
  const before = beforeSequence(query.get('before') ?? undefined);
  const [history, summary, newest] = await Promise.all([
    client.listHistory({ peer_cid: peer.cid, before_seq: before, limit }),
    client.getHistorySummary({ peer_cid: peer.cid }),
    before === undefined || omitPreview ? Promise.resolve(null) : client.listHistory({ peer_cid: peer.cid, limit: 1 }),
  ]);
  const projected = projectHistoryPage(contact, history, summary, {
    announcedContact: peer.announcedName, ...(omitPreview ? { preview: false as const } : {}),
  });
  return { ...projected,
    ...(newest ? { preview: projectHistoryPage(contact, newest, summary, { announcedContact: peer.announcedName }).preview } : {}),
    ...(pin ? { peer: pin } : {}),
  };
}

async function markPeerRead(client: OursClient, contact: string, cid: string) {
  const unread = (await client.listIncomingMessages()).filter((row) => row.from.id === cid);
  let marked = 0;
  for (let offset = 0; offset < unread.length; offset += 200) {
    const wireIds = unread.slice(offset, offset + 200).map((row) => row.wire_id);
    if (wireIds.length === 0) continue;
    const result = await client.getMessages({ wire_ids: wireIds });
    marked += result.messages.length;
  }
  return { contact, marked };
}

function beforeSequence(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ConversationPageError(`before cursor ${JSON.stringify(raw)} is invalid`);
  }
  return value;
}

async function listAllFiles(client: OursClient, peerCid: string, signal?: AbortSignal, identity?: { cid: string; name: string }): Promise<HistoryFile[]> {
  const files: HistoryFile[] = [];
  let bytes = 0;
  let before: number | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const page = await client.listFiles({ peer_cid: peerCid, before_seq: before, limit: 200 });
    signal?.throwIfAborted();
    if (signal) {
      bytes += Buffer.byteLength(JSON.stringify(page.items.map(row => publicMediaRecord(row, identity!, 1))));
      if (bytes > RESOURCE_ASSEMBLY_BYTES) throw new Error('resource assembly limit exceeded');
      if (page.next_cursor !== null && (!page.items.length || !Number.isSafeInteger(page.next_cursor)
          || (before !== undefined && page.next_cursor >= before))) throw new Error('invalid file continuation');
    }
    files.push(...page.items);
    if (page.next_cursor === null) return files;
    before = page.next_cursor;
  }
}

function publicMediaRecord(
  row: HistoryFile,
  identity: { readonly cid: string; readonly name: string },
  version: number,
): Readonly<Record<string, unknown>> {
  const inbound = row.direction === 'in';
  const kind = row.kind === 'voice_message'
    ? 'voice_message'
    : row.mime.toLowerCase().split(';', 1)[0].trim().startsWith('image/') ? 'photo' : 'file';
  return {
    wire_id: row.wire_id,
    contact_id: row.peer.id,
    dir: row.direction,
    sender_id: inbound ? row.peer.id : identity.cid,
    sender_name: inbound ? row.peer.name : identity.name,
    filename: row.filename,
    logical_name: row.filename.normalize('NFC').toLocaleLowerCase('en-US'),
    version,
    mime: row.mime,
    size: row.byte_length,
    sha256: row.sha256,
    date: row.date,
    date_source: 'protocol',
    kind,
    reply_to: row.reply_to,
    available: !inbound || row.inbox_state === 'read',
  };
}

async function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('health deadline exceeded')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * One route table, keyed `METHOD /path`. Path parameters are handled by the small
 * matcher below rather than a router dependency: there is exactly one shape of
 * parameter in this surface (`:contact`, `:wireId`) and a regex router would be
 * more machinery than the thing it routes.
 */
type Handler = (ctx: {
  deps: ApiDeps;
  client: OursClient;
  body: Record<string, unknown>;
  params: Record<string, string>;
  query: URLSearchParams;
  res: ServerResponse;
  req: IncomingMessage;
}) => Promise<unknown>;

function writeSse(res: ServerResponse, event: MessengerEvent, identity?: string): boolean {
  const encoded = toSse(event, identity);
  return res.write(`event: ${encoded.event}\ndata: ${JSON.stringify(encoded.data)}\n\n`);
}

async function serveEvents(req: IncomingMessage, res: ServerResponse, deps: ApiDeps): Promise<void> {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();

  const subscription = deps.events.subscribe(deps.sseQueueLimit ?? 64);
  let closed = false;
  let lastOutput = Date.now();
  const heartbeatMs = deps.sseHeartbeatMs ?? 20_000;
  const sendHint = (event: MessengerEvent, identity?: string) => {
    const writable = writeSse(res, event, identity);
    lastOutput = Date.now();
    return writable;
  };
  let drainWait: Promise<void> | null = null;
  let releaseDrain: (() => void) | null = null;
  const onDrain = () => {
    const release = releaseDrain;
    releaseDrain = null;
    drainWait = null;
    release?.();
  };
  const waitForDrain = (): Promise<void> => {
    if (drainWait) return drainWait;
    drainWait = new Promise<void>((resolve) => { releaseDrain = resolve; });
    res.once('drain', onDrain);
    return drainWait;
  };
  const close = () => {
    if (closed) return;
    closed = true;
    subscription.close();
    res.removeListener('drain', onDrain);
    const release = releaseDrain;
    releaseDrain = null;
    drainWait = null;
    release?.();
  };
  req.once('close', close);
  res.once('close', close);
  const heartbeat = setInterval(() => {
    // A heartbeat is disposable while the previous write is backpressured. It
    // must share the same drain barrier as event frames or it can become a
    // second unbounded producer in ServerResponse's internal buffer.
    if (!closed && !res.destroyed && !drainWait && Date.now()-lastOutput>=heartbeatMs) {
      const writable = res.write(': keepalive\n\n');
      lastOutput = Date.now();
      if (!writable) void waitForDrain();
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  try {
    if (!sendHint({ type: 'sync_required', reason: 'connected' }, deps.identityCid)) {
      await waitForDrain();
    }
    while (!closed) {
      const event = await subscription.next();
      if (event === null || closed) break;
      // Do not consume another bus item until Node confirms its HTTP buffer has
      // drained. While blocked, the subscription's fixed-size queue collapses
      // missed details to one overflow sync hint.
      if (drainWait) await drainWait;
      if (closed || res.destroyed) break;
      if (!sendHint(event)) await waitForDrain();
    }
  } finally {
    clearInterval(heartbeat);
    close();
    req.removeListener('close', close);
    res.removeListener('close', close);
    if (!res.destroyed && !res.writableEnded) res.end();
  }
}

async function projectIdentityResource(client: OursClient, deps: ApiDeps) { return ({...publicIdentity(await client.currentIdentity()),humanProfile:readHumanProfile(deps.config.stateDir,deps.identityCid)}); }

async function projectCommandResource(client: OursClient, deps: ApiDeps, params: Record<string, string>) {
  if (deps.config.typedCommands === false) throw new HttpError(404, 'Typed commands are disabled');
  const peer = await resolveContact(client, params.contact);
  return projectCatalog(peer.cid, await client.listContactCommands({ contact: peer.cid }));
}

async function projectFilesResource(client: OursClient, deps: ApiDeps, params: Record<string, string>, signal?: AbortSignal, pin?: CanonicalPeer) {
  const peer = pin ? { cid: pin.cid } : await resolveContact(client, params.contact);
  const files = (await listAllFiles(client, peer.cid, signal, { cid: deps.identityCid, name: deps.config.identity })).reverse();
  const versions = new Map<string, number>();
  return {
    contact: params.contact,
    ...(pin ? { peer: pin } : {}),
    files: files.map((row) => {
      const logicalName = row.filename.normalize('NFC').toLocaleLowerCase('en-US');
      const version = (versions.get(logicalName) ?? 0) + 1;
      versions.set(logicalName, version);
      return publicMediaRecord(row, {
        cid: deps.identityCid,
        name: deps.config.identity,
      }, version);
    }),
  };
}

/** The stream and HTTP routes share the same canonical serializers. */
export async function projectResourceView(deps: ApiDeps, input: ResourceDescriptor, signal: AbortSignal,
  source?: import('@ours.network/sdk').IdentityResourcePosition): Promise<unknown> {
  const descriptor = canonicalResourceDescriptor(input), client = deps.runtime.client;
  signal.throwIfAborted();
  switch (descriptor.resource) {
    case 'contacts': return presentContacts(await client.listContacts());
    case 'identity': return projectIdentityResource(client, deps);
    case 'files': return projectFilesResource(client, deps, { contact: descriptor.entityId! }, signal,
      descriptor.addressing === 'cid' ? canonicalPeer(descriptor.entityId!) : undefined);
    case 'commands': return projectCommandResource(client, deps, { contact: descriptor.entityId! });
    case 'activity': return projectActivity(client, signal, source);
    case 'statuses': return listFeed(statusService(deps).store, { kind: 'global' }, { limit: FEED_PAGE_MAX });
    case 'messages': {
      const pin = descriptor.addressing === 'cid' ? canonicalPeer(descriptor.entityId!) : undefined;
      const peer = pin ? { cid: pin.cid, announcedName: '' } : await resolveContact(client, descriptor.entityId!);
      const page = await projectMessageWindow(client, peer.cid, peer.announcedName, descriptor.window!, signal, pin ? { preview: false } : {});
      return { ...page, contact: descriptor.entityId!, ...(pin ? { peer: pin } : {}) };
    }
  }
}

/** `undefined` from a handler means "already responded" (used by the raw-bytes route). */
const ROUTES: Record<string, Handler> = {
  // ---- live metadata invalidations (canonical state remains REST/MUFL) ------
  'GET /api/events': async ({ req, res, deps, query }) => {
    if (query.get('resources') === '1') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.flushHeaders?.();
      const connection = resourceService(deps).open(res);
      const close = () => connection.close();
      req.once('close', close);
      try { await connection.closed; } finally { req.removeListener('close', close); connection.close(); }
      return undefined;
    }
    await serveEvents(req, res, deps);
    return undefined;
  },

  'POST /api/resource-subscriptions': async ({ req, res, deps, body }) => {
    const connectionId = str(body, 'connectionId'), viewId = str(body, 'viewId');
    const epoch = body.subscriptionEpoch as number;
    if (deps.config.typedCommands === false && (body.descriptor as ResourceDescriptor | undefined)?.resource === 'commands') {
      throw new HttpError(404, 'Typed commands are disabled');
    }
    const controller = new AbortController();
    let installed = false;
    const cleanup = () => {
      req.removeListener('aborted', abort);
      res.removeListener('close', responseClosed);
      res.removeListener('finish', cleanup);
    };
    const abort = () => {
      controller.abort();
      if (installed) resourceService(deps).remove(connectionId, viewId, epoch);
      cleanup();
    };
    req.once('aborted', abort);
    const responseClosed = () => { if (!res.writableFinished) abort(); };
    res.once('close', responseClosed);
    res.once('finish', cleanup);
    try {
      const registered = await resourceService(deps).register(connectionId, viewId, epoch, body.descriptor, controller.signal);
      installed = true;
      if (req.aborted || res.destroyed) { abort(); return undefined; }
      return registered;
    } catch (error) { if (controller.signal.aborted) return undefined; throw error; }
    finally { if (controller.signal.aborted || res.writableFinished || res.destroyed) cleanup(); }
  },
  'DELETE /api/resource-subscriptions': async ({ deps, body }) => {
    resourceService(deps).remove(str(body, 'connectionId'), str(body, 'viewId'), body.subscriptionEpoch as number);
    return { removed: true };
  },

  // ---- messaging -----------------------------------------------------------
  'POST /api/messages/send': async ({ client, body }) => {
    const reply = replyReference(body);
    const result = await client.sendMessage({
      contact: str(body, 'contact'),
      text: str(body, 'text'),
      reply_to_wire_id: reply?.wire_id,
      reply_to_sentence: reply?.sentence,
    });
    const wireId = outcomeWireId(result);
    if (!wireId) {
      if (outcomeKind(result) !== INTRODUCED) throw new Error('SDK sendMessage returned no wire id');
      // No wire id to record a reply reference against, and none is coming.
      return { wire_id: null, delivery: INTRODUCED };
    }
    return { wire_id: wireId, delivery: 'tracked' };
  },

  'GET /api/contacts/:contact/commands': async ({ client, deps, params }) => projectCommandResource(client, deps, params),

  // ---- external agents' statuses (canonical here; Fleet agents' statuses stay in Fleet) -------------------------
  'GET /api/statuses': async ({ deps, query }) => {
    const extra = [...query.keys()].filter(key => !['scope', 'agent', 'after', 'limit', 'filter'].includes(key) || query.getAll(key).length !== 1);
    if (extra.length) throw bad(`unexpected query ${extra[0]}`);
    // `filter=eligible`: only unseen statuses and open questions, counted and paged as their own set.
    const filter = query.get('filter');
    if (filter !== null && filter !== 'eligible') throw bad('filter must be eligible');
    try {
      const after = query.get('after') ?? undefined, limit = query.get('limit');
      return listFeed(statusService(deps).store, feedScope({ scope: query.get('scope') ?? undefined, agent: query.get('agent') ?? undefined }),
        { ...(after === undefined ? {} : { after }), ...(limit === null ? {} : { limit: Number(limit) }), ...(filter === 'eligible' ? { eligible: true } : {}) });
    } catch (error) { throw statusHttpError(error); }
  },
  'GET /api/statuses/:statusId': async ({ deps, params }) => {
    const status = statusService(deps).store.get(params.statusId!);
    if (!status) throw new HttpError(404, 'status not found');
    return { status: publicStatus(status) };
  },
  /** The chat ("session") card: the status a `ours.status.publish` message created, read from the store, never the raw JSON. */
  'GET /api/statuses/by-wire/:wireId': async ({ deps, params }) => {
    const service = statusService(deps);
    const ingested = service.store.ingested(params.wireId!);
    if (!ingested) throw new HttpError(404, 'no status for this message');
    if (!ingested.outcome.ok) return { error: { code: ingested.outcome.code, message: ingested.outcome.message } };
    const status = service.store.get(ingested.outcome.status_id);
    if (!status) throw new HttpError(404, 'status not found');
    return { status: publicStatus(status) };
  },
  'POST /api/statuses/:statusId/answer': async ({ deps, params, body }) => {
    const allowed = ['expectedRevision', 'submissionId', 'selection', 'text', 'surface'];
    const extra = Object.keys(body).filter(key => !allowed.includes(key));
    if (extra.length) throw bad(`unexpected answer field ${extra[0]}`);
    if (body.surface !== undefined && body.surface !== 'feed' && body.surface !== 'session') throw bad('surface must be feed or session');
    if (body.selection !== undefined && (!Array.isArray(body.selection) || body.selection.some(id => typeof id !== 'string'))) throw bad('selection must be a list of option IDs');
    if (body.text !== undefined && typeof body.text !== 'string') throw bad('text must be a string');
    try {
      const { status } = await statusService(deps).answer(params.statusId!, {
        expectedRevision: body.expectedRevision as number, submissionId: body.submissionId as string,
        ...(body.selection === undefined ? {} : { selection: body.selection as string[] }),
        ...(body.text === undefined ? {} : { text: body.text as string }),
        ...(body.surface === undefined ? {} : { surface: body.surface as 'feed' | 'session' }),
      });
      return { status: publicStatus(status) };
    } catch (error) { throw statusHttpError(error); }
  },
  /** The Owner's manual Try again after `not_delivered`. */
  'POST /api/statuses/:statusId/answer/deliver': async ({ deps, params }) => {
    try { return { status: publicStatus(await statusService(deps).retry(params.statusId!)) }; }
    catch (error) { throw statusHttpError(error); }
  },
  /** The Owner displayed this revision as the current feed card or its chat card came on screen. */
  'POST /api/statuses/:statusId/seen': async ({ deps, params, body }) => {
    if (Object.keys(body).some(key => key !== 'revision') || !Number.isSafeInteger(body.revision)) throw bad('expected { revision }');
    try {
      const store = statusService(deps).store;
      if (!store.get(params.statusId!)) throw new HttpError(404, 'status not found');
      return { status: publicStatus(store.markSeen(params.statusId!, body.revision as number)) };
    } catch (error) { throw statusHttpError(error); }
  },

  'POST /api/commands/send': async ({ client, deps, body }) => {
    if (deps.config.typedCommands === false) throw new HttpError(404, 'Typed commands are disabled');
    const peer = await resolveContact(client, str(body, 'contact'));
    const expectedRecipient = str(body, 'recipient_cid');
    if (expectedRecipient !== peer.cid) throw new HttpError(409, 'Recipient changed; refresh commands');
    const command = str(body, 'command');
    const invocationId = str(body, 'invocation_id');
    const fingerprint = str(body, 'catalog_fingerprint');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(invocationId)) {
      throw bad('invocation_id must be a UUID v4');
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(fingerprint)) throw bad('catalog_fingerprint is invalid');
    if (body.confirmed !== true) throw bad('explicit command confirmation is required');
    try { requireBoundedJson(body.arguments, 'arguments'); }
    catch { throw bad('arguments must be bounded valid JSON'); }
    const payloadFingerprint = invocationFingerprint({
      recipient_cid: peer.cid, command, arguments: body.arguments, catalog_fingerprint: fingerprint,
    });
    const store = invocationStore(deps);
    try {
      const existing = store.find({
        invocation_id: invocationId, recipient_cid: peer.cid, payload_fingerprint: payloadFingerprint,
      });
      if (existing) return { ...existing, deduplicated: true };
    } catch (error) {
      if (error instanceof InvocationConflictError) {
        throw new HttpError(409, 'invocation_id is already bound to another recipient or payload');
      }
      throw error;
    }
    const current = projectCatalog(peer.cid, await client.listContactCommands({ contact: peer.cid }));
    if (current.fingerprint !== fingerprint || !current.commands.some((entry) => entry.name === command)) {
      throw new HttpError(409, 'Command catalog changed; refresh before sending');
    }
    let reservation;
    try {
      reservation = store.begin({
        invocation_id: invocationId, recipient_cid: peer.cid, payload_fingerprint: payloadFingerprint,
        command, catalog_fingerprint: current.fingerprint,
      });
    } catch (error) {
      if (error instanceof InvocationCapacityError) {
        throw new HttpError(503, 'Command idempotency store is full; no command was sent');
      }
      if (error instanceof InvocationConflictError) {
        throw new HttpError(409, 'invocation_id is already bound to another recipient or payload');
      }
      throw error;
    }
    if (!reservation.fresh) return { ...reservation.record, deduplicated: true };
    const result = await client.sendCommand({ contact: peer.cid, command, arguments: body.arguments });
    const completed = store.complete(invocationId, {
      wire_id: outcomeWireId(result) ?? null,
      delivery: outcomeKind(result) ?? 'unknown',
    });
    return {
      ...completed,
      deduplicated: false,
    };
  },

  'POST /api/messages/send-file': async ({ client, body }) => {
    const dataBase64 = inlineBase64(body);
    const contact = str(body, 'contact');
    const safeFilename = filename(body);
    const safeMime = mime(body);
    const reply = replyReference(body);
    const result = await client.sendFile({
      contact,
      data_base64: dataBase64,
      filename: safeFilename,
      mime: safeMime,
      reply_to_wire_id: reply?.wire_id,
      reply_to_sentence: reply?.sentence,
    });
    return result;
  },

  // ---- conversations: THE NON-CONSUMING READ PATH --------------------------
  'GET /api/conversations/:contact': async ({ client, params }) => {
    const peer = await resolveContact(client, params.contact);
    const history = await client.listHistory({ peer_cid: peer.cid, limit: 200 });
    return {
      messages: projectHistoryPage(params.contact, history, await client.getHistorySummary({ peer_cid: peer.cid }), {
        announcedContact: peer.announcedName,
      }).messages,
    };
  },

  'GET /api/conversations/:contact/page': async ({ client, params, query }) =>
    projectConversationPage(client, params.contact, query),

  // Distinct strict paths fail before mutation on an older service; never alias-fallback.
  'GET /api/peers/:cid/page': async ({ client, params, query }) =>
    projectConversationPage(client, params.cid, query, canonicalPeer(params.cid)),
  'GET /api/peers/:cid/files': async ({ client, deps, params }) =>
    projectFilesResource(client, deps, { contact: params.cid }, undefined, canonicalPeer(params.cid)),
  'POST /api/peers/:cid/read': async ({ client, params }) => {
    const peer = canonicalPeer(params.cid);
    return { ...await markPeerRead(client, peer.cid, peer.cid), peer };
  },

  'GET /api/conversations/:contact/receipts': async ({ client, params }) => {
    const peer = await resolveContact(client, params.contact);
    const receipts: Record<string, 'delivered' | 'read'> = {};
    let before: number | undefined;
    for (;;) {
      const page = await client.listHistory({ peer_cid: peer.cid, direction: 'out', before_seq: before, limit: 200 });
      for (const row of page.items) {
        if (row.delivery_state === 'delivered' || row.delivery_state === 'read') {
          receipts[row.wire_id] = row.delivery_state;
        }
      }
      if (page.next_cursor === null) break;
      before = page.next_cursor;
    }
    return { contact: params.contact, receipts };
  },

  // THE HUMAN READ EVENT. The only thing in this server that emits a read receipt.
  'POST /api/conversations/:contact/read': async ({ client, params }) => {
    const peer = await resolveContact(client, params.contact);
    return markPeerRead(client, params.contact, peer.cid);
  },

  // The non-consuming inbox summary. Metadata only — it does NOT hand over bodies
  // and does NOT mark anything, so it is safe for a frontend in a way getMessages
  // is not.
  'GET /api/messages/incoming': async ({ client }) => client.listIncomingMessages(),

  // ---- contacts ------------------------------------------------------------
  'GET /api/contacts': async ({ client }) => presentContacts(await client.listContacts()),

  // Last activity per contact for chat-list ordering; no message or file content.
  'GET /api/activity': async ({ deps, res }) => {
    // A reader detaches without cancelling other current bound/HTTP owners.
    const lifetime = new AbortController();
    res.once('close', () => lifetime.abort());
    return resourceService(deps).activity(lifetime.signal);
  },

  // The old browser surface called this `listContactRoots`. It is not a separate
  // operation: roots ride along on the contacts view.
  'GET /api/contacts/roots': async ({ client }) => ({ roots: (await client.listContacts()).roots }),

  'POST /api/contacts/add': async ({ client, body }) =>
    client.addContact({ invite: str(body, 'invite'), name: optStr(body, 'name') }),

  'POST /api/contacts/remove': async ({ client, body, deps }) => {
    const contact = str(body, 'contact');
    const canonical = deps.retireContactNotifications ? (await resolveContact(client, contact)).cid : contact;
    const result = await client.removeContact({ contact: canonical });
    deps.retireContactNotifications?.(canonical);
    return result;
  },

  'POST /api/contacts/rename': async ({ client, body }) =>
    client.renameContact({ contact: str(body, 'contact'), name: str(body, 'name') }),

  'GET /api/contacts/local-book': async ({ client }) => client.listLocalContactBook(),

  'POST /api/contacts/local-book/policy': async ({ client, body }) =>
    client.setLocalBookPolicy({ expose: optBool(body, 'expose'), auto_accept: optBool(body, 'auto_accept') }),

  // The RESPONDER side of an introduction. There is no initiator-side `introduce`
  // anywhere in the SDK or the daemon — see README, "Surface mapping".
  'POST /api/contacts/introductions': async ({ client, body }) => {
    const action = str(body, 'action');
    if (action !== 'approve' && action !== 'reject') throw bad("action must be 'approve' or 'reject'");
    return client.respondToIntroduction({ contact: str(body, 'contact'), action });
  },

  // ---- invites -------------------------------------------------------------
  'POST /api/invites': async ({ client, body }) => {
    const mode = optStr(body, 'mode');
    if (mode !== undefined && mode !== 'one_time' && mode !== 'public') {
      throw bad("mode, when present, must be 'one_time' or 'public'");
    }
    return client.generateInvite({ name: optStr(body, 'name'), mode });
  },

  // The old browser surface called this `listPendingInvites`.
  'GET /api/invites': async ({ client }) => client.listInvites(),

  'POST /api/invites/revoke': async ({ client, body }) =>
    client.revokeInvite({ invite_id: str(body, 'invite_id') }),

  // ---- identity / profile --------------------------------------------------
  // The old browser surface called the read half `getProfileName`; the name is a
  // field on this result.
  'GET /api/identity': async ({ client, deps }) => projectIdentityResource(client, deps),

  'POST /api/identity/profile': async ({ client,deps,body }) => {
    if(!humanIdentity(await client.currentIdentity()))throw bad('Human profile requires the Human root or a permanent identity under it');
    let profile;try{profile=workspaceProfile(body);}catch{throw bad('Profile requires printable text up to 100 characters');}
    return writeHumanProfile(deps.config.stateDir,deps.identityCid,profile);
  },

  // Who the person is on this host. A Messenger that runs as the Human root can sign the workspace proof
  // itself; one that runs as the person's own identity under that root names the root the daemon describes
  // for it, and the proof is then signed by that root outside Messenger.
  'GET /api/workspace/enrollment-identity': async ({client}) => {
    const identity=await client.currentIdentity(),human=humanIdentity(identity);
    if(!human)throw bad('Workspace proof requires the bound Human root or a permanent identity under it');
    return human.rootCid===undefined?{cid:identity.cid,preserveProfile:true,optionalWorkspaceProfileV1:true}:{cid:identity.cid,rootCid:human.rootCid,preserveProfile:true,optionalWorkspaceProfileV1:true};
  },
  // First-party setup operation: daemon signs the command using this bound root.
  'POST /api/workspace/unregister': async ({ client,body }) => {
    const identity=await client.currentIdentity();
    if(!identity.isRoot || identity.temporary)throw bad('Workspace retirement requires the bound Human root');
    const rootCid=str(body,'rootCid').toUpperCase(),serverCid=str(body,'serverCid').toUpperCase();
    if(!/^[A-F0-9]{64}$/.test(rootCid) || !/^[A-F0-9]{64}$/.test(serverCid) || identity.cid.toUpperCase()!==rootCid)throw bad('Workspace retirement identity mismatch');
    const command:Record<string,string|number|Record<string,string>>={type:'ours.app.unregister-workspace.v1'};
    for(const key of ['workspaceId','hostWorkspaceId','operationNonce']) {
      const value=str(body,key);if(!/^[A-Za-z0-9_-]{43}$/.test(value))throw bad('Invalid workspace retirement');command[key]=value;
    }
    if(body.operationExpiresAt!==undefined) {
      if(!Number.isSafeInteger(body.operationExpiresAt) || Number(body.operationExpiresAt)<=0 || Number(body.operationExpiresAt)>Date.now()+86400000)throw bad('Invalid retirement deadline');
      command.operationExpiresAt=Number(body.operationExpiresAt);
    }
    if(body.replacement!==undefined) {
      const replacement=body.replacement as Record<string,unknown>;
      if(!replacement || typeof replacement!=='object' || Object.keys(replacement).length!==3
        || !['workspaceId','accountId','nonce'].every(key=>typeof replacement[key]==='string' && /^[A-Za-z0-9_-]{43}$/.test(replacement[key] as string)))throw bad('Invalid replacement challenge');
      command.replacement=Object.fromEntries(['workspaceId','accountId','nonce'].map(key=>[key,replacement[key] as string]));
    }
    if(!(await client.listContacts()).contacts.some(contact=>contact.container_id.toUpperCase()===serverCid))throw bad('Original enrollment contact is not ready');
    const outcome=await client.sendCommand({contact:serverCid,command:'unregister-workspace',arguments:command});
    if(!('sent' in outcome) || !outcome.sent)throw bad('Workspace retirement was not sent');
    return {submitted:true,rootCid:identity.cid};
  },

  'POST /api/workspace/enroll': async ({ client,deps,body }) => {
    const identity=await client.currentIdentity();
    if(!identity.isRoot || identity.temporary)throw bad('Workspace proof requires the bound Human root');
    const serverCid=str(body,'serverCid').toUpperCase();
    if(!/^[A-F0-9]{64}$/.test(serverCid) || !/^[A-Za-z0-9_-]{43}$/.test(str(body,'hostWorkspaceId')))throw bad('Invalid workspace proof');
    const challenge=body.challenge as Record<string,unknown>;
    if(!challenge || !['nonce','workspaceId','accountId'].every(k=>typeof challenge[k]==='string' && /^[A-Za-z0-9_-]{43}$/.test(String(challenge[k]))) || !Number.isFinite(challenge.expiresAt) || Number(challenge.expiresAt)<=Date.now() || Number(challenge.expiresAt)>Date.now()+16*60000)throw bad('Workspace challenge expired or invalid');
    const preserveProfile=optBool(body,'preserveProfile')===true;
    let humanProfile;
    if(!preserveProfile)try{humanProfile=workspaceProfile(body);}catch{throw bad('Name and Surname require printable text up to 100 characters');}
    const invitation=str(body,'invitation');if(invitation.length>8192)throw bad('Workspace invitation too large');
    if(humanProfile)writeHumanProfile(deps.config.stateDir,deps.identityCid,humanProfile);
    // A retained authenticated peer can carry another signed challenge. The
    // one-time invitation may already have been used by registration retirement.
    const connected=preserveProfile && (await client.listContacts()).contacts.some(contact=>contact.container_id.toUpperCase()===serverCid);
    if(!connected) {
      const peer=await client.addContact({invite:invitation});
      if(peer.cid.toUpperCase()!==serverCid)throw bad('Enrollment server identity mismatch');
    }
    const contactDeadline=Date.now()+10000;
    while(!(await client.listContacts()).contacts.some(contact=>contact.container_id.toUpperCase()===serverCid)) {
      if(Date.now()>=contactDeadline)throw bad('Enrollment contact is not ready; obtain a fresh setup payload before retrying');
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    const argumentsValue={type:'ours.app.bind-workspace.v1',accountId:String(challenge.accountId),workspaceId:String(challenge.workspaceId),nonce:String(challenge.nonce),hostWorkspaceId:String(body.hostWorkspaceId)};
    const outcome=await client.sendCommand({contact:serverCid,command:'bind-workspace',arguments:argumentsValue});
    if(!('sent' in outcome) || !outcome.sent)throw bad('Workspace proof was not sent');
    const invite=await client.generateInvite({mode:'public'});
    return {submitted:true,rootCid:identity.cid,ownerInvite:invite.blob};
  },

  'GET /api/identities': async ({ client }) => client.listIdentities(),

  'POST /api/identity/bio': async ({ client, body }) => {
    const bio = body.bio;
    if (typeof bio !== 'string') throw bad('bio must be a string (empty clears it)');
    return client.setBio({ bio });
  },

  'POST /api/identity/persona': async ({ client, body }) => {
    const persona = body.persona;
    if (typeof persona !== 'string') throw bad('persona must be a string (empty clears it)');
    return client.setPersona({ persona });
  },

  // ---- files ---------------------------------------------------------------
  'GET /api/files/incoming': async ({ client }) => client.listIncomingFiles(),

  'GET /api/conversations/:contact/files': async ({ client, deps, params }) => projectFilesResource(client, deps, params),

  'POST /api/files/fetch': async ({ client, body }) => {
    const ids = body.wire_ids;
    if (ids === undefined || ids === null) throw bad('wire_ids is required for browser file retrieval');
    if (!Array.isArray(ids) || !ids.every((v) => typeof v === 'string' && v !== '')) {
      throw bad('wire_ids, when present, must be an array of non-empty strings');
    }
    const requested = ids as string[];
    const unread = new Set((await client.listIncomingFiles()).map((row) => row.wire_id));
    const pending = requested.filter((wireId) => unread.has(wireId));
    if (pending.length === 0) {
      return publicFetchedFiles({
        files: (await Promise.all(requested.map((wireId) => client.getFileInfo({ wire_id: wireId })))).filter(Boolean),
      });
    }
    return publicFetchedFiles(await client.getFiles({ wire_ids: pending }));
  },

  'GET /api/files/:wireId': async ({ client, params, res }) => {
    const record = await client.getFileInfo({ wire_id: params.wireId });
    if (!record) throw new HttpError(404, 'file not found');
    if (record.direction === 'in' && record.inbox_state !== 'read') {
      throw new HttpError(409, 'file must be explicitly fetched first');
    }
    const bytes = await client.fetchFile(params.wireId);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(bytes.byteLength),
    });
    res.end(Buffer.from(bytes));
    return undefined;
  },

  'GET /api/media/:wireId': async ({ client, params, res }) => {
    const record = await client.getFileInfo({ wire_id: params.wireId });
    if (!record) throw new HttpError(404, 'media not found');
    if (record.direction === 'in' && record.inbox_state !== 'read') {
      throw new HttpError(409, 'media must be explicitly fetched first');
    }
    const bytes = await client.fetchFile(params.wireId);
    const encodedName = encodeURIComponent(record.filename).replaceAll("'", '%27');
    const policy = mediaResponsePolicy(record.mime);
    res.writeHead(200, {
      'content-type': policy.mime,
      'content-length': String(bytes.byteLength),
      'content-disposition': `${policy.disposition}; filename*=UTF-8''${encodedName}`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
    });
    res.end(Buffer.from(bytes));
    return undefined;
  },

  // HTML is active content and never passes through the general media route.
  // This explicit document response is safe both framed and top-level: the
  // response policy is installed before the first attachment byte is parsed,
  // and CSP sandbox gives it an opaque origin even outside our iframe.
  'GET /api/html-preview/:wireId': async ({ client, params, res }) => {
    const record = await client.getFileInfo({ wire_id: params.wireId });
    if (!record) throw new HttpError(404, 'HTML preview not found');
    if (record.direction === 'in' && record.inbox_state !== 'read') {
      throw new HttpError(409, 'HTML file must be explicitly fetched first');
    }
    if (!isHtmlAttachment(record.filename, record.mime)) {
      throw new HttpError(415, 'file is not an HTML document');
    }
    if (!Number.isSafeInteger(record.byte_length) || record.byte_length < 0) {
      throw new HttpError(400, 'HTML preview metadata is invalid');
    }
    if (record.byte_length > MAX_HTML_PREVIEW_BYTES) throw new HttpError(413, 'HTML preview is too large');
    const bytes = await client.fetchFile(params.wireId);
    let transformed: Buffer;
    try {
      transformed = transformHtmlPreview(bytes);
    } catch (error) {
      if (error instanceof HtmlPreviewTransformError && error.kind === 'oversize') {
        throw new HttpError(413, 'HTML preview is too large');
      }
      throw new HttpError(400, 'HTML preview could not be transformed');
    }
    const encodedName = encodeURIComponent(record.filename).replaceAll("'", '%27');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(transformed.byteLength),
      'content-disposition': `inline; filename*=UTF-8''${encodedName}`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': HTML_PREVIEW_RESPONSE_CSP,
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'x-ours-html-preview': 'transformed',
    });
    res.end(transformed);
    return undefined;
  },

  // ---- push: the one endpoint that is genuinely new ------------------------
  'GET /api/push/vapid-public-key': async ({ deps }) => ({ ...deps.push.publicConfig }),

  'POST /api/push/subscriptions/ensure': async ({ deps, body, req }) => {
    requirePushMutationRate(deps.push, req);
    const keys = body.keys;
    if (keys === null || typeof keys !== 'object' || Array.isArray(keys)) {
      throw bad('keys must be an object with p256dh and auth');
    }
    const k = keys as Record<string, unknown>;
    if (typeof k.p256dh !== 'string' || typeof k.auth !== 'string') {
      throw bad('keys.p256dh and keys.auth must be strings');
    }
    let saved: ReturnType<PushStore['ensure']>;
    try {
      saved = deps.push.ensure({
        endpoint: str(body, 'endpoint'),
        keys: { p256dh: k.p256dh, auth: k.auth },
        label: optStr(body, 'label'),
        preview: body.preview === undefined ? undefined : str(body, 'preview') as 'full' | 'private',
        bindingId: optStr(body, 'binding_id'),
      });
    } catch {
      throw bad('push subscription is malformed or exceeds configured limits');
    }
    // Endpoint and keys are capabilities; only the opaque server identifier and
    // public VAPID generation metadata may cross back into the browser.
    return {
      status: 'on', binding_id: saved.bindingId, createdAt: saved.createdAt,
      fingerprint: saved.fingerprint, configEpoch: saved.configEpoch, preview: saved.preview,
    };
  },

  'POST /api/push/subscriptions/delete': async ({ deps, body, req }) => {
    requirePushMutationRate(deps.push, req);
    return { removed: deps.push.delete(str(body, 'binding_id')) };
  },

  // ---- state & build info --------------------------------------------------
  'GET /api/state': async ({ deps, client }) => {
    const identity = await client.currentIdentity();
    return {
      identity: publicIdentity(identity),
      runtime: deps.runtime.described,
      watcher: deps.watcherStats(),
      pushSubscriptions: deps.push.bindingCount,
      pushQueue: deps.push.queueStats(),
    };
  },

  'GET /api/build-info': async ({ deps }) => ({ ...deps.buildInfo }),

  'GET /api/healthz': async ({ deps, client, res }) => {
    const unavailable = {
      status: 'unavailable',
      message: 'Service unavailable',
      version: deps.buildInfo.version,
      sha: deps.buildInfo.sha,
    };
    try {
      const current = await within(client.currentIdentity(), deps.healthTimeoutMs ?? 1_500);
      const identity = publicIdentity(current);
      if (identity.cid !== deps.identityCid) throw new Error('bound identity mismatch');
      const pushQueue = deps.push.queueStats();
      if (pushQueue.healthy === false) {
        sendJson(res, 503, {
          status: 'degraded',
          message: 'Push queue saturated',
          version: deps.buildInfo.version,
          sha: deps.buildInfo.sha,
          identityCid: deps.identityCid,
          pushQueue,
        });
        return undefined;
      }
      sendJson(res, 200, {
        status: 'ok',
        version: deps.buildInfo.version,
        sha: deps.buildInfo.sha,
        identityCid: deps.identityCid,
        pushQueue,
      });
    } catch {
      sendJson(res, 503, unavailable);
    }
    return undefined;
  },
};

/** Split `METHOD /a/:b/c` patterns against a concrete path. */
function match(method: string, pathname: string): { key: string; params: Record<string, string> } | null {
  const parts = pathname.split('/').filter(Boolean);
  for (const key of Object.keys(ROUTES)) {
    const [m, pattern] = key.split(' ');
    if (m !== method) continue;
    const pp = pattern.split('/').filter(Boolean);
    if (pp.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < pp.length; i++) {
      if (pp[i].startsWith(':')) params[pp[i].slice(1)] = decodeURIComponent(parts[i]);
      else if (pp[i] !== parts[i]) { ok = false; break; }
    }
    if (ok) return { key, params };
  }
  return null;
}

/** Every route name, for the README table and for tests to count. */
export const ROUTE_NAMES: readonly string[] = Object.keys(ROUTES);

export async function serveApi(req: IncomingMessage, res: ServerResponse, deps: ApiDeps): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');

  try {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') requireMutationIntent(req, deps.config.publicOrigin);
    const hit = match(method, url.pathname);
    if (!hit) {
      sendJson(res, 404, { error: { code: 'NO_SUCH_ROUTE', message: 'No such route' } });
      return;
    }
    const body = method === 'GET' || method === 'HEAD' ? {} : await readJsonBody(
      req,
      url.pathname.startsWith('/api/push/') ? MAX_PUSH_BODY_BYTES : MAX_HTTP_BODY_BYTES,
    );
    const resourceHeaderNames = ['x-resource-connection', 'x-resource-view', 'x-resource-epoch', 'x-resource-baseline'];
    const resourceHeaders = resourceHeaderNames.map(name => rawHeaderValues(req, name));
    if (resourceHeaders.some(values => values.length > 0)) {
      if (method !== 'GET' || resourceHeaders.some(values => values.length !== 1)) throw new ResourceBindingError(409, 'incomplete resource binding');
      const [connectionId, viewId, epoch, baselineId] = resourceHeaders.map(values => values[0]);
      const baseline = await resourceService(deps).bound(connectionId, viewId, Number(epoch), baselineId);
      const descriptor = baseline.descriptor;
      const route = descriptor.addressing === 'cid'
        ? descriptor.resource === 'files' ? 'GET /api/peers/:cid/files' : 'GET /api/peers/:cid/page'
        : descriptor.resource === 'contacts' ? 'GET /api/contacts'
        : descriptor.resource === 'activity' ? 'GET /api/activity'
        : descriptor.resource === 'statuses' ? 'GET /api/statuses'
        : descriptor.resource === 'identity' ? 'GET /api/identity'
          : descriptor.resource === 'commands' ? 'GET /api/contacts/:contact/commands'
            : descriptor.resource === 'files' ? 'GET /api/conversations/:contact/files' : 'GET /api/conversations/:contact/page';
      const allowedQuery = descriptor.resource === 'messages' && [...url.searchParams.keys()].every(key => key === 'limit')
        && (!url.searchParams.has('limit') || (url.searchParams.getAll('limit').length === 1 && Number(url.searchParams.get('limit')) === descriptor.window!.limit));
      if (hit.key !== route || (descriptor.entityId !== undefined && descriptor.entityId !== (hit.params.cid ?? hit.params.contact))
          || (url.searchParams.size > 0 && !allowedQuery)) throw new ResourceBindingError(409, 'resource read descriptor mismatch');
      res.setHeader('X-Resource-Connection', connectionId);
      res.setHeader('X-Resource-View', viewId);
      res.setHeader('X-Resource-Epoch', epoch);
      res.setHeader('X-Resource-Baseline', baselineId);
      res.setHeader('X-Resource-Producer', baseline.producerGeneration);
      res.setHeader('X-Resource-Revision', String(baseline.revision));
      res.setHeader('X-Resource-Source-Generation', baseline.source.producerGeneration);
      res.setHeader('X-Resource-Source-Position', String(baseline.source.position));
      sendJson(res, 200, baseline.payload);
      return;
    }
    const out = await ROUTES[hit.key]({
      deps,
      client: deps.runtime.client,
      body,
      params: hit.params,
      query: url.searchParams,
      res,
      req,
    });
    if (out === undefined) return; // handler already wrote the response
    sendJson(res, 200, out);
  } catch (e) {
    // Engine text is untrusted: it may contain local paths, endpoints, or packet
    // content. Only fixed code/message pairs from the central allowlist survive.
    if (isOursError(e)) {
      sendJson(res, 400, { error: publicEngineError(e.code) });
    } else if (e instanceof ResourceBindingError) {
      sendJson(res, e.status, { error: { code: 'RESOURCE_BINDING', message: e.message } });
    } else if (e instanceof HttpError) {
      const code = e.status === 403 ? 'FORBIDDEN'
        : e.status === 415 ? 'UNSUPPORTED_MEDIA_TYPE'
          : e.status === 413 ? 'PAYLOAD_TOO_LARGE'
            : e.status === 429 ? 'RATE_LIMITED'
            : 'BAD_REQUEST';
      sendJson(res, e.status, { error: { code, message: e.message } });
    } else if (e instanceof ConversationPageError) {
      sendJson(res, 400, { error: { code: 'BAD_CURSOR', message: 'Invalid conversation cursor' } });
    } else {
      sendJson(res, 500, { error: publicInternalError(e, 'API request') });
    }
  }
}

function isOursError(error: unknown): error is OursError {
  return error instanceof Error && error.name === 'OursError' &&
    'code' in error && typeof (error as Error & { code?: unknown }).code === 'string';
}
