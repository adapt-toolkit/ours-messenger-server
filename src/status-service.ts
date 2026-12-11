/**
 * External agents' statuses over typed commands (spec §4.1).
 *
 * - The Owner identity advertises `ours.status.publish` and `ours.status.close`, merged into whatever catalog the
 *   identity already advertises (foreign entries are kept; this process cannot run their handlers, so it never
 *   consumes their messages).
 * - Ingest is durable BEFORE the command is consumed: unread command rows are listed, their bodies read without
 *   consuming them (`getHistoryItem`), and each `ours.status.*` command is applied and recorded by wire ID. Only then
 *   are exactly those rows consumed with `getMessages`, whose handlers return the recorded outcome as the
 *   command_result. A crash at any point replays the same outcome; nothing is applied twice.
 * - The Owner's answer goes to the author as the typed command `ours.status.answer`. An author that does not
 *   advertise it (`unsupported_peer`) gets a readable text reply quoting the question instead ("delivered as text").
 *   Each attempt is receipt-checked (an accepted send has a wire ID); a failed one is `not_delivered` and only the
 *   Owner's Try again sends it again — there is no automatic retry.
 * - Push events committed with each change are handed to the durable notification outbox (status target, resolve on
 *   answer, close or supersede); resolving never cancels other queued jobs.
 */
import type { CommandDefinition, JsonValue, OursClient, RegisteredCommand } from '@ours.network/sdk';

import type { NotificationOutbox } from './notification-outbox.js';
import {
  AlreadyAnsweredError, canonicalCid, MessengerStatusStore, type StatusSender, STATUS_ATTACHMENTS_MAX, StatusError, type AnswerInput, type StatusAttachment, type StatusRecord,
} from './statuses.js';

const ATTACHMENT_KEYS = ['id', 'name', 'media_type', 'size', 'sha256'];

export const PUBLISH_COMMAND = 'ours.status.publish';
export const CLOSE_COMMAND = 'ours.status.close';
export const ANSWER_COMMAND = 'ours.status.answer';
const OWN_COMMANDS = new Set([PUBLISH_COMMAND, CLOSE_COMMAND]);

const option = { type: 'object', additionalProperties: false, required: ['id', 'label'], properties: {
  id: { type: 'string' }, label: { type: 'string' }, description: { type: 'string' }, recommended: { type: 'boolean' } } };
export const STATUS_COMMAND_DEFINITIONS: readonly CommandDefinition[] = Object.freeze([
  {
    name: PUBLISH_COMMAND,
    description: 'Publish a status (update, question or alert) to the Owner\'s feed. The author is you, the sender. '
      + 'The result is {status_id} or {error:{code,message}}. A question needs an interaction; '
      + 'request_key makes a retried publish return the first result.',
    input_schema: { type: 'object', additionalProperties: false, required: ['kind', 'title', 'body'], properties: {
      kind: { type: 'string', enum: ['update', 'question', 'alert'] },
      title: { type: 'string' }, body: { type: 'string' },
      attachments: { type: 'array', maxItems: STATUS_ATTACHMENTS_MAX, items: { type: 'object', additionalProperties: false, required: ['id'], properties: {
        id: { type: 'string', description: 'The wire_id of a file you already sent to this Owner' },
        name: { type: 'string' }, media_type: { type: 'string' }, size: { type: 'integer' }, sha256: { type: 'string' } } } },
      interaction: { type: 'object', additionalProperties: false, required: ['mode'], properties: {
        mode: { type: 'string', enum: ['text', 'single', 'multi'] }, options: { type: 'array', items: option },
        allowOther: { type: 'boolean' }, placeholder: { type: 'string' } } },
      supersedes: { type: 'string' }, request_key: { type: 'string' } } },
  },
  {
    name: CLOSE_COMMAND,
    description: 'Close one of your own statuses (a question you no longer need answered). Result {status_id} or {error}.',
    input_schema: { type: 'object', additionalProperties: false, required: ['status_id'], properties: {
      status_id: { type: 'string' }, reason: { type: 'string' } } },
  },
] as CommandDefinition[]);

type MessagingClient = Pick<OursClient, 'listIncomingMessages' | 'getHistoryItem' | 'getMessages' | 'registerCommands'
  | 'listSelfCommands' | 'sendCommand' | 'sendMessage'> & Partial<Pick<OursClient, 'getFileInfo'>>;

const outcomeJson = (outcome: ReturnType<MessengerStatusStore['ingestPublish']>): JsonValue =>
  outcome.ok ? { status_id: outcome.status_id } : { error: { code: outcome.code, message: outcome.message } };
const wireIdOf = (value: unknown): string | undefined => {
  const id = value && typeof value === 'object' ? (value as Record<string, unknown>).wireId ?? (value as Record<string, unknown>).wire_id : undefined;
  return typeof id === 'string' && id ? id : undefined;
};
const unsupportedPeer = (error: unknown) => /unsupported_peer/.test(String((error as Error)?.message ?? error));

/** Whether a history row is one of the status commands this service owns (not a contact chat push). */
export function isStatusCommandMessage(message: { message_kind?: string; body?: string } | null | undefined): boolean {
  if (message?.message_kind !== 'command' || typeof message.body !== 'string') return false;
  try { return OWN_COMMANDS.has((JSON.parse(message.body) as { command?: string }).command ?? ''); } catch { return false; }
}

/** The readable fallback answer: the question quoted, then the Owner's answer. */
export function answerText(status: StatusRecord): string {
  const answer = status.answer!;
  const labels = (answer.selection ?? []).map(id => status.interaction?.options?.find(option => option.id === id)?.label ?? id);
  const parts = [...labels, ...(answer.text === undefined ? [] : [answer.text])];
  return `Answer to your question "${status.title}" (${status.status_id}):\n${parts.join('\n')}`;
}

export class StatusService {
  private ingesting?: Promise<void>;
  private again = false;
  private readonly delivering = new Map<string, Promise<StatusRecord>>();

  constructor(readonly store: MessengerStatusStore, private readonly client: MessagingClient,
    private readonly outbox: NotificationOutbox | undefined, private readonly warn: (message: string) => void = () => {}) {
    store.onChange(() => this.flushNotifications());
  }

  /**
   * Advertise the status commands, settle attempts a restart interrupted, flush pending push work and ingest.
   * An attempt left pending by a crash may or may not have reached the agent: it becomes `not_delivered` with that
   * reason, and only the Owner's Try again sends it again.
   */
  async start(now = new Date()): Promise<void> {
    await this.advertise();
    for (const status of this.store.list()) {
      const delivery = status.answer?.delivery;
      if (delivery?.state === 'pending')
        this.store.settleDelivery(status.status_id, delivery.command_id, { state: 'not_delivered', command_id: delivery.command_id,
          at: now.toISOString(), reason: 'the server restarted before the delivery result was known; use Try again if the agent did not receive it' });
    }
    // Rows of statuses seen before seeing read their notification: resolved once, by their own event IDs.
    try { this.store.resolveSeenNotifications(); } catch (error) { this.warn(`Seen status notifications not linked yet: ${(error as Error).message}`); }
    this.flushNotifications();
    await this.ingest();
  }

  /** Merge the status commands into the identity's advertised catalog. */
  async advertise(): Promise<void> {
    const current = await this.client.listSelfCommands();
    const foreign = current.filter(command => !OWN_COMMANDS.has(command.name));
    const refuse = () => { throw new Error('handled by another process'); };
    const commands: RegisteredCommand[] = [
      ...foreign.map(command => ({ ...command, handler: refuse })),
      { ...STATUS_COMMAND_DEFINITIONS[0]!, handler: async (args, ctx) =>
        outcomeJson(await this.ingestPublish({ cid: ctx.sender_cid, identity: ctx.sender_identity, name: ctx.sender_name }, args, ctx.request_wire_id)) },
      { ...STATUS_COMMAND_DEFINITIONS[1]!, handler: async (args, ctx) =>
        outcomeJson(this.store.ingestClose({ cid: ctx.sender_cid, identity: ctx.sender_identity, name: ctx.sender_name }, args, ctx.request_wire_id)) },
    ];
    await this.client.registerCommands(commands);
  }

  /**
   * A publish whose attachments name files by wire ID. Each must be a file this Messenger RECEIVED from the same
   * author; its metadata comes from the file history, and any metadata the agent supplied must match it. A status can
   * therefore never present another contact's file, or the Owner's own, as the author's. An already ingested command
   * keeps its recorded outcome: a refused publish stays refused, and the agent sends a new command after the file.
   */
  private async ingestPublish(author: StatusSender, args: unknown, wireId: string): Promise<ReturnType<MessengerStatusStore['ingestPublish']>> {
    if (this.store.ingested(wireId)) return this.store.ingestPublish(author, args, wireId);
    let resolved = args, refusal: StatusError | undefined;
    try { resolved = await this.canonicalAttachments(author, args); }
    catch (error) { if (!(error instanceof StatusError)) throw error; refusal = error; }
    return this.store.ingestPublish(author, resolved, wireId, new Date(), refusal);
  }
  private async canonicalAttachments(author: StatusSender, args: unknown): Promise<unknown> {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
    const raw = (args as Record<string, unknown>).attachments;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > STATUS_ATTACHMENTS_MAX) return args; // validation reports these
    const attachments: StatusAttachment[] = [];
    for (const [index, item] of raw.entries()) {
      const given = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : undefined;
      if (typeof given?.id !== 'string') return args; // validation reports the shape
      // The attachment shape is closed: a field this server does not know is refused, never dropped.
      const unknown = Object.keys(given).find(key => !ATTACHMENT_KEYS.includes(key));
      if (unknown !== undefined)
        throw new StatusError('attachment_invalid', `attachments[${index}].${unknown} is not a known attachment field`);
      const file = this.client.getFileInfo ? await this.client.getFileInfo({ wire_id: given.id }) : null;
      if (!file)
        throw new StatusError('attachment_not_received', `attachments[${index}] is not a file received from you; send the file first, then publish`);
      // Another contact's file, or one the Owner sent, is never presented as the author's.
      if (file.direction !== 'in' || canonicalCid(file.from.id) !== canonicalCid(author.cid) || file.peer_identity !== author.identity)
        throw new StatusError('attachment_invalid', `attachments[${index}] was not sent by you`);
      const canonical = { id: file.wire_id, name: file.filename, media_type: file.mime, size: file.size, sha256: file.sha256 };
      for (const key of ['name', 'media_type', 'size', 'sha256'] as const)
        if (given[key] !== undefined && given[key] !== canonical[key])
          throw new StatusError('attachment_invalid', `attachments[${index}].${key} does not match the file you sent`);
      attachments.push(canonical);
    }
    return { ...(args as Record<string, unknown>), attachments };
  }

  /** Ingest unread status commands; overlapping requests coalesce into one follow-up pass. */
  ingest(): Promise<void> {
    if (this.ingesting) { this.again = true; return this.ingesting; }
    return this.ingesting = this.ingestOnce().finally(() => {
      this.ingesting = undefined;
      if (this.again) { this.again = false; void this.ingest(); }
    });
  }
  private async ingestOnce(): Promise<void> {
    const rows = await this.client.listIncomingMessages();
    const ours: string[] = [];
    for (const row of rows) {
      if (row.message_kind !== 'command') continue;
      const message = await this.client.getHistoryItem({ wire_id: row.wire_id });
      if (!message || message.direction !== 'in' || !isStatusCommandMessage(message)) continue;
      const { command, arguments: args } = JSON.parse(message.body) as { command: string; arguments: unknown };
      const author = { cid: message.from.id, identity: message.peer_identity, name: message.from.name };
      if (command === PUBLISH_COMMAND) await this.ingestPublish(author, args, message.wire_id);
      else this.store.ingestClose(author, args, message.wire_id);
      ours.push(message.wire_id);
    }
    // Consume exactly the rows already applied; their handlers return the recorded outcome as the command_result.
    if (ours.length) await this.client.getMessages({ wire_ids: ours });
  }

  /**
   * Hand committed push work to the durable outbox, then clear it from the status (replay-safe by event ID). Oldest
   * status first; a status's events stay in order (a resolve never overtakes its send). Work that is refused (outbox
   * full) or fails (storage) stays on the status and is handed off by the next call — every change, and the server's
   * existing periodic recovery tick (`recover`), so it progresses without unrelated status traffic or a restart.
   */
  flushNotifications(): void {
    if (!this.outbox) return;
    let statuses: StatusRecord[];
    try { statuses = this.store.list().sort((a, b) => a.created_at.localeCompare(b.created_at) || a.status_id.localeCompare(b.status_id)); }
    catch (error) { this.warn(`Status notifications pending: ${(error as Error).message}`); return; }
    let full = false;
    for (const status of statuses) {
      const events = status.notification_events ?? [];
      if (!events.length) continue;
      const handed = new Set<string>();
      try {
        for (const event of events) {
          if (event.op === 'send') {
            const accepted = this.outbox.enqueueEvent({ eventId: event.eventId, title: event.title, body: event.body,
              target: { kind: 'status', author: status.author.address, statusId: status.status_id }, delivery: event.delivery });
            if (!accepted) { full = true; break; }
          } else this.outbox.enqueueResolve(event.eventId);
          handed.add(`${event.op}:${event.eventId}`);
        }
        this.store.clearEvents(status.status_id, handed);
      } catch (error) { this.warn(`Status notifications pending for ${status.status_id}: ${(error as Error).message}`); }
      if (full) { this.warn('Notification outbox is full; status pushes stay pending'); break; }
    }
    this.outbox.prompt();
  }

  /** The periodic recovery tick: hand off retained push work, then ingest any status command a prompt missed. */
  recover(): Promise<void> {
    this.flushNotifications();
    return this.ingest();
  }

  /** The Owner answers (feed or chat): first answer wins; delivery is attempted once, receipt-checked. */
  async answer(statusId: string, input: AnswerInput): Promise<{ status: StatusRecord; replayed: boolean }> {
    const result = this.store.answer(statusId, input);
    if (result.replayed) return result;
    return { status: await this.deliver(statusId), replayed: false };
  }

  /** The Owner's manual Try again after `not_delivered`. */
  async retry(statusId: string): Promise<StatusRecord> {
    this.store.retryDelivery(statusId);
    return this.deliver(statusId);
  }

  /** One delivery attempt for the pending answer: the typed command, or the readable text when unsupported. */
  deliver(statusId: string): Promise<StatusRecord> {
    const running = this.delivering.get(statusId);
    if (running) return running;
    const attempt = this.deliverOnce(statusId).finally(() => this.delivering.delete(statusId));
    this.delivering.set(statusId, attempt);
    return attempt;
  }
  private async deliverOnce(statusId: string): Promise<StatusRecord> {
    const status = this.store.get(statusId);
    const delivery = status?.answer?.delivery;
    if (!status || delivery?.state !== 'pending') return status!;
    const { command_id: commandId } = delivery;
    const at = () => new Date().toISOString();
    const answer = status.answer!;
    try {
      const sent = await this.client.sendCommand({ contact: status.author.address, command: ANSWER_COMMAND, arguments: {
        status_id: status.status_id, submission_id: answer.submission_id, question: status.title,
        ...(answer.selection ? { selection: answer.selection } : {}), ...(answer.text === undefined ? {} : { text: answer.text }),
      } });
      const wireId = wireIdOf(sent);
      return this.store.settleDelivery(statusId, commandId, wireId
        ? { state: 'delivered', command_id: commandId, at: at(), wire_id: wireId }
        : { state: 'not_delivered', command_id: commandId, at: at(), reason: 'the answer command was not accepted' });
    } catch (error) {
      if (!unsupportedPeer(error)) {
        return this.store.settleDelivery(statusId, commandId, { state: 'not_delivered', command_id: commandId, at: at(),
          reason: `the answer could not be sent: ${String((error as Error)?.message ?? error).slice(0, 300)}` });
      }
    }
    // The agent does not advertise ours.status.answer: a readable reply to its publish message.
    try {
      const sent = await this.client.sendMessage({ contact: status.author.address, text: answerText(status),
        reply_to_wire_id: status.request_wire_id });
      const wireId = wireIdOf(sent);
      return this.store.settleDelivery(statusId, commandId, wireId
        ? { state: 'delivered_as_text', command_id: commandId, at: at(), wire_id: wireId }
        : { state: 'not_delivered', command_id: commandId, at: at(), reason: 'the text reply was not accepted' });
    } catch (error) {
      return this.store.settleDelivery(statusId, commandId, { state: 'not_delivered', command_id: commandId, at: at(),
        reason: `the text reply could not be sent: ${String((error as Error)?.message ?? error).slice(0, 300)}` });
    }
  }
}

export { AlreadyAnsweredError, StatusError };
