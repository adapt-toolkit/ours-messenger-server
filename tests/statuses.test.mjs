import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MessengerStatusStore, listFeed, feedScope, StatusError, AlreadyAnsweredError } from '../src/statuses.ts';
import { StatusService, PUBLISH_COMMAND, CLOSE_COMMAND, ANSWER_COMMAND, isStatusCommandMessage } from '../src/status-service.ts';
import { NotificationOutbox } from '../src/notification-outbox.ts';
import { MessengerNotificationProducer } from '../src/notification-producer.ts';
import { canonicalResourceDescriptor } from '../src/resource-views.ts';
import { subscribeStatuses } from '../src/statuses.ts';

mkdirSync('.test-artifacts', { recursive: true });
const OWNER = 'A'.repeat(64), AGENT = 'B'.repeat(64), OTHER = 'C'.repeat(64);
const AGENT_NAME = 'agent', AGENT_ADDRESS = `${AGENT_NAME}@${AGENT}`;
const identityOf = (cid) => cid === AGENT ? AGENT_NAME : 'other';

/** The SDK surface the service uses: unread command rows, read-only history, consuming getMessages with handlers. */
function fakeClient({ catalog = [] } = {}) {
  const history = new Map(), unread = new Set(), results = [], sent = [];
  let handlers = new Map(), advertised = catalog;
  const client = {
    sendBehaviour: async () => ({ kind: 'e2e', wireId: 'W-ANSWER' }),
    textBehaviour: async () => ({ kind: 'e2e', wireId: 'W-TEXT' }),
    deliver(wire, from, command, args, name = 'Agent B') {
      history.set(wire, { wire_id: wire, direction: 'in', message_kind: 'command', from: { id: from, name }, peer: { id: from, name }, peer_identity: identityOf(from),
        body: JSON.stringify({ command, arguments: args }) });
      unread.add(wire);
    },
    async listIncomingMessages() { return [...unread].map(wire_id => ({ wire_id, message_kind: history.get(wire_id).message_kind, from: history.get(wire_id).from })); },
    async getHistoryItem({ wire_id }) { return history.get(wire_id) ?? null; },
    async getMessages({ wire_ids }) {
      for (const wire of wire_ids) {
        if (!unread.delete(wire)) continue;
        const message = history.get(wire), payload = JSON.parse(message.body), handler = handlers.get(payload.command);
        let outcome = { ok: false, error: 'handler_failed' };
        try { outcome = { ok: true, result: await handler(payload.arguments, { sender_cid: message.from.id, sender_identity: message.peer_identity, sender_name: message.from.name, request_wire_id: wire }) }; } catch {}
        results.push({ reply_to: wire, outcome });
      }
      return { messages: [], command_results: [], commands_handled: wire_ids.length, remaining: 0 };
    },
    async registerCommands(commands) { advertised = commands.map(({ handler: _h, ...rest }) => rest); handlers = new Map(commands.map(c => [c.name, c.handler])); },
    async listSelfCommands() { return advertised; },
    async sendCommand(input) { sent.push({ kind: 'command', ...input }); return client.sendBehaviour(input); },
    async sendMessage(input) { sent.push({ kind: 'text', ...input }); return client.textBehaviour(input); },
    history, unread, results, sent, get advertised() { return advertised; }, get handlers() { return handlers; },
  };
  return client;
}

const accepted = [];
const server = createServer(async (req, res) => {
  let body = ''; for await (const chunk of req) body += chunk;
  const value = JSON.parse(body);
  accepted.push({ path: req.url, value });
  if (req.url === '/api/v1/resolve' && value.eventId.endsWith(':404')) { res.writeHead(404); res.end(); return; }
  res.end('{}');
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const config = { origin: `http://127.0.0.1:${server.address().port}`, token: 'p'.repeat(40) };

const question = { kind: 'question', title: 'Which database?', body: 'We need to pick one.\nDetails follow.',
  interaction: { mode: 'single', options: [{ id: 'pg', label: 'Postgres' }, { id: 'sqlite', label: 'SQLite' }], allowOther: true } };

async function setup(options) {
  const dir = mkdtempSync(join('.test-artifacts', 'statuses-'));
  const store = new MessengerStatusStore(dir, OWNER);
  const outbox = new NotificationOutbox(join(dir, 'notification-outbox.json'), config, async () => undefined);
  const client = fakeClient(options);
  const service = new StatusService(store, client, outbox);
  return { dir, store, outbox, client, service };
}

try {
  // --- catalog merge: foreign commands are kept, status commands advertised once ---
  {
    const { client, service } = await setup({ catalog: [{ name: 'deploy', input_schema: { type: 'object' } }, { name: PUBLISH_COMMAND, input_schema: {} }] });
    await service.start();
    assert.deepEqual(client.advertised.map(c => c.name), ['deploy', PUBLISH_COMMAND, CLOSE_COMMAND]);
    console.log('status commands are merged into the existing catalog');
  }

  // --- durable ingest before consumption; author from the authenticated sender; idempotent by wire ID ---
  {
    const { store, client, service, outbox } = await setup();
    await service.start();
    client.deliver('W1', AGENT, PUBLISH_COMMAND, question);
    client.deliver('W-FOREIGN', AGENT, 'deploy', {});
    await service.ingest();
    assert.equal(client.unread.has('W1'), false, 'the status command is consumed');
    assert.equal(client.unread.has('W-FOREIGN'), true, 'a foreign command is never consumed');
    const [{ outcome }] = client.results;
    assert.equal(outcome.ok, true); assert.match(outcome.result.status_id, /^st_/);
    const status = store.get(outcome.result.status_id);
    assert.equal(status.author.address, AGENT_ADDRESS); assert.equal(status.author.display_name, 'Agent B');
    assert.equal(status.source, 'messenger'); assert.equal('task_id' in status, false); assert.equal(status.request_wire_id, 'W1');
    // Re-delivery of the same wire ID (e.g. the handler path after a crash) replays the recorded outcome.
    assert.deepEqual(store.ingestPublish({ cid: AGENT, identity: AGENT_NAME }, question, 'W1'), { ok: true, status_id: status.status_id });
    assert.equal(store.list().length, 1);
    // Durable before consumption: a crash after ingest but before getMessages replays the same result.
    client.deliver('W2', AGENT, PUBLISH_COMMAND, { kind: 'update', title: 'Build green', body: 'All tests pass' });
    store.ingestPublish({ cid: AGENT, identity: AGENT_NAME, name: 'Agent B' }, { kind: 'update', title: 'Build green', body: 'All tests pass' }, 'W2');
    await service.ingest();
    assert.equal(client.results[1].outcome.result.status_id, store.ingested('W2').outcome.status_id);
    assert.equal(store.list().length, 2);
    // Author/mission arguments are refused; the error is returned as the result, not a generic handler failure.
    client.deliver('W3', AGENT, PUBLISH_COMMAND, { ...question, author: OTHER });
    await service.ingest();
    assert.equal(client.results[2].outcome.result.error.code, 'invalid_request');
    assert.match(client.results[2].outcome.result.error.message, /author is the authenticated sender/);
    // Push: one until-resolved send for the question, one inbox send for the update, status targets, frozen text.
    const sends = outbox['entries'].filter(e => e.payload);
    assert.equal(sends.length, 2);
    assert.deepEqual(sends[0].payload.target, { kind: 'status', author: AGENT_ADDRESS, statusId: status.status_id });
    assert.equal(sends[0].payload.delivery, 'until-resolved'); assert.equal(sends[0].payload.title, 'Agent B asks: Which database?');
    assert.equal(sends[0].payload.body, 'We need to pick one.'); assert.equal(sends[1].payload.delivery, 'inbox');
    assert.equal(store.get(status.status_id).notification_events, undefined, 'handed-off events are cleared');
    // The daemon marks rows read before any handler runs; a crash right there must not lose the status.
    client.deliver('W-CRASH', AGENT, PUBLISH_COMMAND, { kind: 'alert', title: 'Disk full', body: 'x' });
    const consume = client.getMessages;
    client.getMessages = async ({ wire_ids }) => { for (const wire of wire_ids) client.unread.delete(wire); throw new Error('crashed after consuming'); };
    await assert.rejects(service.ingest(), /crashed/);
    client.getMessages = consume;
    assert.equal(client.unread.has('W-CRASH'), false);
    assert.equal(store.ingested('W-CRASH').outcome.ok, true, 'applied durably before the row was consumed');
    assert.ok(store.list().some(status => status.title === 'Disk full'));
    console.log('ingest is durable before consumption, idempotent by wire ID, and authored by the sender');
  }

  // --- answer: first wins, typed delivery, resolve; text fallback; not_delivered + manual Try again ---
  {
    const { store, client, service, outbox } = await setup();
    await service.start();
    client.deliver('W1', AGENT, PUBLISH_COMMAND, question);
    await service.ingest();
    const id = client.results[0].outcome.result.status_id;
    const answered = await service.answer(id, { expectedRevision: 1, submissionId: 'sub-00001', selection: ['pg'] });
    assert.equal(answered.status.answer.delivery.state, 'delivered'); assert.equal(answered.status.answer.delivery.wire_id, 'W-ANSWER');
    assert.deepEqual(client.sent[0], { kind: 'command', contact: AGENT_ADDRESS, command: ANSWER_COMMAND,
      arguments: { status_id: id, submission_id: 'sub-00001', question: 'Which database?', selection: ['pg'] } });
    assert.ok(outbox['entries'].some(e => e.operation === 'resolve' && e.value.eventId === `status:${id}:1`));
    // Same submission replays; a different one loses.
    assert.equal((await service.answer(id, { expectedRevision: 1, submissionId: 'sub-00001', selection: ['pg'] })).replayed, true);
    await assert.rejects(service.answer(id, { expectedRevision: 1, submissionId: 'sub-00002', selection: ['sqlite'] }), AlreadyAnsweredError);
    assert.equal(client.sent.length, 1);

    // An agent without ours.status.answer gets a readable text reply to its publish message.
    client.deliver('W2', AGENT, PUBLISH_COMMAND, { ...question, title: 'Second question' });
    await service.ingest();
    const second = client.results[1].outcome.result.status_id;
    client.sendBehaviour = async () => { throw new Error('send_command failed: unsupported_peer'); };
    const text = await service.answer(second, { expectedRevision: 1, submissionId: 'sub-00003', text: 'Use both' });
    assert.equal(text.status.answer.delivery.state, 'delivered_as_text');
    const reply = client.sent.at(-1);
    assert.equal(reply.kind, 'text'); assert.equal(reply.reply_to_wire_id, 'W2');
    assert.match(reply.text, /Second question/); assert.match(reply.text, /Use both/);

    // Any other failure: not_delivered, no automatic retry; only the Owner's Try again sends again.
    client.deliver('W3', AGENT, PUBLISH_COMMAND, { ...question, title: 'Third question' });
    await service.ingest();
    const third = client.results[2].outcome.result.status_id;
    client.sendBehaviour = async () => { throw new Error('send_command failed: transport down'); };
    const failed = await service.answer(third, { expectedRevision: 1, submissionId: 'sub-00004', selection: ['sqlite'] });
    assert.equal(failed.status.answer.delivery.state, 'not_delivered'); assert.match(failed.status.answer.delivery.reason, /transport down/);
    const attempts = client.sent.length;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(client.sent.length, attempts, 'never retried automatically');
    await assert.rejects(service.retry(id), StatusError, 'a delivered answer cannot be re-sent');
    client.sendBehaviour = async () => ({ kind: 'e2e', wireId: 'W-RETRY' });
    const retried = await service.retry(third);
    assert.equal(retried.answer.delivery.state, 'delivered'); assert.equal(retried.answer.delivery.wire_id, 'W-RETRY');
    assert.equal(retried.answer.submission_id, 'sub-00004', 'the same accepted answer is re-sent');

    // A restart with an attempt in flight: not_delivered with the reason, never re-sent on its own.
    client.deliver('W4', AGENT, PUBLISH_COMMAND, { ...question, title: 'Fourth question' });
    await service.ingest();
    const fourth = client.results[3].outcome.result.status_id;
    store.answer(fourth, { expectedRevision: 1, submissionId: 'sub-00005', selection: ['pg'] });
    const before = client.sent.length;
    await new StatusService(store, client, outbox).start();
    assert.equal(store.get(fourth).answer.delivery.state, 'not_delivered');
    assert.match(store.get(fourth).answer.delivery.reason, /restarted/);
    assert.equal(client.sent.length, before);
    console.log('first answer wins; typed or text delivery is receipt-checked; Try again is manual only');
  }

  // --- close: only the author, resolves an unanswered question; supersede ---
  {
    const { store, client, service, outbox } = await setup();
    await service.start();
    client.deliver('W1', AGENT, PUBLISH_COMMAND, question);
    await service.ingest();
    const id = client.results[0].outcome.result.status_id;
    client.deliver('W2', OTHER, CLOSE_COMMAND, { status_id: id });
    await service.ingest();
    assert.equal(client.results[1].outcome.result.error.code, 'not_found', 'another agent cannot close it');
    assert.equal(store.get(id).state, 'active');
    client.deliver('W3', AGENT, CLOSE_COMMAND, { status_id: id, reason: 'no longer needed' });
    await service.ingest();
    assert.equal(store.get(id).state, 'closed'); assert.equal(store.get(id).closed.reason, 'no longer needed');
    assert.ok(outbox['entries'].some(e => e.operation === 'resolve' && e.value.eventId === `status:${id}:1`));
    await assert.rejects(service.answer(id, { expectedRevision: 1, submissionId: 'sub-00009', selection: ['pg'] }), /closed/);

    client.deliver('W4', AGENT, PUBLISH_COMMAND, { ...question, title: 'First' });
    await service.ingest();
    const first = client.results[3].outcome.result.status_id;
    client.deliver('W5', AGENT, PUBLISH_COMMAND, { ...question, title: 'Replacement', supersedes: first });
    await service.ingest();
    const replacement = client.results[4].outcome.result.status_id;
    assert.equal(store.get(first).state, 'closed'); assert.equal(store.get(first).closed.superseded_by, replacement);
    assert.ok(outbox['entries'].some(e => e.operation === 'resolve' && e.value.eventId === `status:${first}:1`));
    client.deliver('W6', OTHER, PUBLISH_COMMAND, { ...question, title: 'Hijack', supersedes: replacement });
    await service.ingest();
    assert.equal(client.results[5].outcome.result.error.code, 'not_found', 'only the author can supersede');
    assert.equal(store.get(replacement).state, 'active');
    console.log('only the author closes or supersedes; ending an open question resolves its notification');
  }

  // --- feed: chronological, scopes, seen; request_key idempotency ---
  {
    const { store, client, service, outbox } = await setup();
    await service.start();
    client.deliver('W1', AGENT, PUBLISH_COMMAND, { kind: 'update', title: 'One', body: 'b', request_key: 'k1' });
    client.deliver('W2', OTHER, PUBLISH_COMMAND, question);
    await service.ingest();
    client.deliver('W3', AGENT, PUBLISH_COMMAND, { kind: 'update', title: 'One', body: 'b', request_key: 'k1' });
    client.deliver('W4', AGENT, PUBLISH_COMMAND, { kind: 'update', title: 'Changed', body: 'b', request_key: 'k1' });
    await service.ingest();
    assert.equal(client.results[2].outcome.result.status_id, client.results[0].outcome.result.status_id, 'a retried publish returns the first result');
    assert.equal(client.results[3].outcome.result.error.code, 'idempotency_conflict');
    const feed = listFeed(store, feedScope({}));
    assert.equal(feed.total, 2); assert.equal(feed.unseen, 2); assert.equal(feed.open_questions.length, 1);
    assert.ok(feed.items.every(item => item.source === 'messenger'));
    assert.equal(listFeed(store, feedScope({ scope: 'agent', agent: AGENT_ADDRESS })).total, 1);
    assert.throws(() => feedScope({ scope: 'mission' }), StatusError);
    const update = feed.items.find(item => item.kind === 'update');
    store.markSeen(update.status_id, 1);
    const q = feed.items.find(item => item.kind === 'question');
    store.markSeen(q.status_id, 1);
    const after = listFeed(store, feedScope({}));
    assert.equal(after.unseen, 1, 'an open question stays unseen when displayed');
    assert.notEqual(after.scope_version, feed.scope_version);
    // Eligible: only what still needs the Owner, counted as its own set; the seen update left it.
    const eligible = listFeed(store, feedScope({}), { eligible: true });
    assert.deepEqual(eligible.items.map(item => item.status_id), [q.status_id]);
    assert.equal(eligible.total, 1); assert.equal(eligible.opens_at, q.status_id); assert.equal(eligible.eligible, true);
    // A cursor whose status became seen still continues after its position.
    assert.deepEqual(listFeed(store, feedScope({}), { eligible: true, after: update.status_id }).items.map(item => item.status_id),
      after.items.slice(after.items.findIndex(item => item.status_id === update.status_id) + 1).filter(item => !item.seen).map(item => item.status_id));
    // Seeing the update read its notification row (by event ID); the question's waits for its answer.
    const resolved = (id) => (store.get(id).notification_events ?? []).some(e => e.op === 'resolve' && e.eventId === `status:${id}:1`)
      || outbox['entries'].some(e => e.operation === 'resolve' && e.value.eventId === `status:${id}:1`)
      || accepted.some(a => a.path === '/api/v1/resolve' && a.value.eventId === `status:${id}:1`);
    assert.ok(resolved(update.status_id), 'seen update resolves its notification');
    assert.ok(!resolved(q.status_id), 'a displayed open question keeps its notification');
    console.log('feed is chronological per scope; open questions stay unseen; eligible listing; seen reads notification; request_key replays');
  }

  // --- statuses seen before seeing read their notification: one resolve each, by event ID, once ---
  {
    const { store, outbox } = await setup();
    const { status: old } = store.publish({ cid: AGENT, identity: AGENT_NAME, name: 'Agent B' }, { kind: 'alert', title: 'Old', body: 'b' }, 'W-OLD');
    const { status: q } = store.publish({ cid: AGENT, identity: AGENT_NAME, name: 'Agent B' }, { kind: 'question', title: 'Q', body: 'b', interaction: { mode: 'text' } }, 'W-Q');
    // As a Messenger before this change stored it: seen, no pending events, no link.
    store['write']({ ...store.get(old.status_id), seen_revision: 1, notification_events: undefined });
    store['write']({ ...store.get(q.status_id), notification_events: undefined });
    assert.equal(store.resolveSeenNotifications(), 1);
    const resolves = () => [...(store.get(old.status_id).notification_events ?? []).filter(e => e.op === 'resolve').map(e => e.eventId),
      ...outbox['entries'].filter(e => e.operation === 'resolve').map(e => e.value.eventId)];
    assert.deepEqual(resolves(), [`status:${old.status_id}:1`]);
    assert.equal(store.get(q.status_id).notification_events, undefined, 'a question is resolved only by its answer');
    assert.equal(store.resolveSeenNotifications(), 0, 'idempotent');
    console.log('statuses seen before the link resolve their notification once, by event ID');
  }

  // --- outbox: status sends then resolves over HTTP; a 404 resolve is done; contact pushes untouched ---
  {
    const { outbox } = await setup();
    accepted.length = 0;
    outbox.enqueueEvent({ eventId: 'status:st_abcdefgh1:1', title: 'Agent asks: X', body: 'b', delivery: 'until-resolved',
      target: { kind: 'status', author: AGENT_ADDRESS, statusId: 'st_abcdefgh1' } });
    outbox.enqueueResolve('status:st_abcdefgh1:1');
    outbox.enqueueResolve('status:st_missing01:404');
    await outbox.drain();
    // Earlier sections' outboxes drain to the same fake service; only this section's events are checked.
    const mine = accepted.filter(a => /st_abcdefgh1|st_missing01/.test(a.value.eventId));
    assert.deepEqual(mine.map(a => a.path), ['/api/v1/send', '/api/v1/resolve', '/api/v1/resolve']);
    assert.equal(mine[0].value.delivery, 'until-resolved');
    assert.equal(outbox['entries'].length, 0, 'a 404 resolve is complete, not retried forever');
    assert.throws(() => outbox.enqueueEvent({ eventId: 'status:st_abcdefgh1:1', title: 't', body: 'b', anchor: { kind: 'messenger-message', wireId: 'x' },
      target: { kind: 'status', author: AGENT_ADDRESS, statusId: 'st_abcdefgh1' } }), /Invalid/);
    assert.throws(() => outbox.enqueueEvent({ eventId: 'other:1', title: 't', body: 'b', target: { kind: 'status', author: AGENT_ADDRESS, statusId: 'st_abcdefgh1' } }), /Invalid/);
    console.log('status pushes send and resolve through the durable outbox');
  }

  // --- exact crash boundaries: replay of the same command message never duplicates and completes a supersede ---
  {
    // A bare store (no service attached), so pending push work stays visible on the status for inspection.
    const dir = mkdtempSync(join('.test-artifacts', 'statuses-crash-'));
    const store = new MessengerStatusStore(dir, OWNER);
    // (1) The status is durable but its ingest record is not (crash between the two writes), no request_key.
    const first = store.publish({ cid: AGENT, identity: AGENT_NAME, name: 'Agent B' }, question, 'wire-one');
    const reopened = new MessengerStatusStore(dir, OWNER);
    assert.equal(reopened.ingested('wire-one'), undefined);
    const replay = reopened.ingestPublish({ cid: AGENT, identity: AGENT_NAME, name: 'Agent B' }, question, 'wire-one');
    assert.deepEqual(replay, { ok: true, status_id: first.status.status_id });
    assert.equal(reopened.list().length, 1, 'no second question');
    assert.equal(reopened.get(first.status.status_id).notification_events.filter(e => e.op === 'send').length, 1, 'no second push');
    // The same arguments in a DIFFERENT message are a different status (wire-bound identity, not content-bound).
    reopened.ingestPublish({ cid: AGENT, identity: AGENT_NAME }, question, 'wire-two');
    assert.equal(reopened.list().length, 2);
    // Another author's same wire ID cannot collide with or replay this author's status.
    const foreign = reopened.ingestPublish({ cid: OTHER, identity: 'other' }, question, 'wire-three');
    assert.equal(reopened.get(foreign.status_id).author.address, `other@${OTHER}`);

    // (2) The replacement is durable, the older question is not yet closed, and no ingest record (crash in publish).
    const older = reopened.publish({ cid: AGENT, identity: AGENT_NAME }, { ...question, title: 'Older' }, 'wire-older').status;
    const olderFile = join(reopened.dir, `${older.status_id}.json`), olderBefore = readFileSync(olderFile, 'utf8');
    const replacementArgs = { ...question, title: 'Replacement', supersedes: older.status_id };
    const replacement = reopened.publish({ cid: AGENT, identity: AGENT_NAME }, replacementArgs, 'wire-replacement').status;
    writeFileSync(olderFile, olderBefore);   // the exact boundary state: older still active
    const again = new MessengerStatusStore(dir, OWNER);
    assert.equal(again.get(older.status_id).state, 'active');
    const recovered = again.ingestPublish({ cid: AGENT, identity: AGENT_NAME }, replacementArgs, 'wire-replacement');
    assert.deepEqual(recovered, { ok: true, status_id: replacement.status_id });
    assert.equal(again.get(older.status_id).state, 'closed', 'the replay closes the superseded question before success');
    assert.equal(again.get(older.status_id).closed.superseded_by, replacement.status_id);
    assert.ok(again.get(older.status_id).notification_events.some(e => e.op === 'resolve'));
    // The same with request_key (the request_key identity path).
    const older2 = again.publish({ cid: AGENT, identity: AGENT_NAME }, { ...question, title: 'Older2' }, 'wire-o2').status;
    const older2File = join(again.dir, `${older2.status_id}.json`), older2Before = readFileSync(older2File, 'utf8');
    const keyed = { ...question, title: 'Keyed', supersedes: older2.status_id, request_key: 'replace-1' };
    again.publish({ cid: AGENT, identity: AGENT_NAME }, keyed, 'wire-k1');
    writeFileSync(older2File, older2Before);
    const keyedReplay = new MessengerStatusStore(dir, OWNER).ingestPublish({ cid: AGENT, identity: AGENT_NAME }, keyed, 'wire-k1');
    assert.equal(keyedReplay.ok, true);
    assert.equal(new MessengerStatusStore(dir, OWNER).get(older2.status_id).state, 'closed');
    console.log('crash boundaries: same-wire replay never duplicates and completes a pending supersede before success');
  }

  // --- retained push work progresses when the outbox recovers, through the existing recovery tick only ---
  {
    const dir = mkdtempSync(join('.test-artifacts', 'statuses-capacity-'));
    const store = new MessengerStatusStore(dir, OWNER);
    let capacity = false; const admitted = [];
    const outbox = { enqueueEvent(payload) { if (!capacity) return false; admitted.push(payload.eventId); return true; },
      enqueueResolve(id) { admitted.push(`resolve:${id}`); }, prompt() {} };
    const client = fakeClient();
    const service = new StatusService(store, client, outbox);
    await service.start();
    const status = store.publish({ cid: AGENT, identity: AGENT_NAME }, { kind: 'update', title: 'Quiet', body: 'x' }, 'wire-quiet').status;
    assert.deepEqual(admitted, [], 'refused while the outbox is full');
    assert.equal(store.get(status.status_id).notification_events.length, 1, 'the refused event stays durable on the status');
    capacity = true;
    await service.ingest();
    assert.deepEqual(admitted, [], 'ingest alone does not hand off push work');
    await service.recover();   // the server's existing 30 s recovery tick, with no status traffic
    assert.deepEqual(admitted, [`status:${status.status_id}:1`], 'admitted once');
    assert.equal(store.get(status.status_id).notification_events, undefined);
    await service.recover();
    assert.equal(admitted.length, 1, 'never admitted twice');
    console.log('retained push work is handed off by the recovery tick once the outbox recovers');
  }

  // --- a status command is pushed as its status only, never also as a raw chat message ---
  {
    const dir = mkdtempSync(join('.test-artifacts', 'statuses-producer-'));
    const history = { W_CMD: { wire_id: 'W_CMD', direction: 'in', message_kind: 'command', text: '{}', peer: { id: AGENT, name: 'Agent' }, peer_identity: AGENT_NAME,
      body: JSON.stringify({ command: PUBLISH_COMMAND, arguments: {} }) },
      W_TXT: { wire_id: 'W_TXT', direction: 'in', message_kind: 'text', text: 'hello', body: 'hello', peer: { id: AGENT, name: 'Agent' }, peer_identity: AGENT_NAME } };
    const producer = new MessengerNotificationProducer(dir, config, OWNER, { getHistoryItem: async ({ wire_id }) => history[wire_id] }, () => {});
    accepted.length = 0;
    producer.admit({ event: 'message_received', sender_id: AGENT, sender_identity: AGENT_NAME, wire_id: 'W_CMD' });
    producer.admit({ event: 'message_received', sender_id: AGENT, sender_identity: AGENT_NAME, wire_id: 'W_TXT' });
    // admit() prompts a pass per arrival; the second arrival runs in a follow-up pass.
    for (let i = 0; i < 50 && producer.outbox['entries'].length; i++) { await producer.outbox.drain(); await new Promise(r => setTimeout(r, 20)); }
    assert.equal(producer.outbox['entries'].length, 0);
    const contactSends = accepted.filter(a => a.value.target?.kind === 'contact');
    assert.deepEqual(contactSends.map(a => a.value.anchor.wireId), ['W_TXT']);
    await producer.close();
    console.log('a status command is not pushed a second time as a chat message');
  }

  // --- live resource: the statuses descriptor, and post-commit observation ---
  {
    assert.deepEqual(canonicalResourceDescriptor({ viewId: 'feed', resource: 'statuses' }), { viewId: 'feed', resource: 'statuses' });
    assert.throws(() => canonicalResourceDescriptor({ viewId: 'feed', resource: 'statuses', entityId: AGENT }));
    const { dir, store } = await setup();
    const controller = new AbortController(); let notified = 0;
    subscribeStatuses(dir, OWNER, () => notified++, controller.signal);
    store.publish({ cid: AGENT, identity: AGENT_NAME }, { kind: 'update', title: 'x', body: 'y' }, 'W-LIVE');
    assert.equal(notified, 1);
    controller.abort();
    store.publish({ cid: AGENT, identity: AGENT_NAME }, { kind: 'update', title: 'x2', body: 'y' }, 'W-LIVE2');
    assert.equal(notified, 1, 'an aborted view is no longer notified');
    console.log('statuses are a live resource re-projected after each commit');
  }

  // --- attachments: only files received from the same author; canonical metadata from the file history ---
  {
    const { store, client, service } = await setup();
    const files = new Map();
    const file = (wire, from, direction, filename = 'photo.jpg', mime = 'image/jpeg') =>
      files.set(wire, { wire_id: wire, from: { id: from, name: 'x' }, peer_identity: identityOf(from), direction, filename, mime, size: 1234, sha256: 'a'.repeat(64) });
    client.getFileInfo = async ({ wire_id }) => files.get(wire_id) ?? null;
    file('F-MINE', AGENT, 'in'); file('F-OTHER', OTHER, 'in'); file('F-OWNER', OWNER, 'out', 'owner.pdf', 'application/pdf');
    await service.start();
    const update = (attachments) => ({ kind: 'update', title: 'Look', body: '', attachments });
    const outcome = (wire) => client.results.find(r => r.reply_to === wire).outcome.result;

    // The agent names a file by wire ID only; the status records its canonical metadata.
    client.deliver('A1', AGENT, PUBLISH_COMMAND, update([{ id: 'F-MINE' }]));
    await service.ingest();
    assert.deepEqual(store.get(outcome('A1').status_id).attachments,
      [{ id: 'F-MINE', name: 'photo.jpg', media_type: 'image/jpeg', size: 1234, sha256: 'a'.repeat(64) }]);
    // Matching supplied metadata is accepted; a mismatch is refused.
    client.deliver('A2', AGENT, PUBLISH_COMMAND, update([{ id: 'F-MINE', name: 'photo.jpg', size: 1234 }]));
    client.deliver('A3', AGENT, PUBLISH_COMMAND, update([{ id: 'F-MINE', name: 'renamed.jpg' }]));
    client.deliver('A4', AGENT, PUBLISH_COMMAND, update([{ id: 'F-MINE', sha256: 'b'.repeat(64) }]));
    await service.ingest();
    assert.match(outcome('A2').status_id, /^st_/);
    assert.equal(outcome('A3').error.code, 'attachment_invalid');
    assert.equal(outcome('A4').error.code, 'attachment_invalid');
    // Another contact's file and the Owner's own file are refused as not the author's; an unknown wire as not received.
    client.deliver('A5', AGENT, PUBLISH_COMMAND, update([{ id: 'F-OTHER' }]));
    client.deliver('A6', AGENT, PUBLISH_COMMAND, update([{ id: 'F-OWNER' }]));
    client.deliver('A7', AGENT, PUBLISH_COMMAND, update([{ id: 'F-LATER' }]));
    await service.ingest();
    assert.equal(outcome('A5').error.code, 'attachment_invalid');
    assert.equal(outcome('A6').error.code, 'attachment_invalid');
    assert.equal(outcome('A7').error.code, 'attachment_not_received');
    const before = store.list().length;
    // A refused command stays refused, also once the file arrives; a NEW command then publishes.
    file('F-LATER', AGENT, 'in', 'late.md', 'text/markdown');
    assert.deepEqual(store.ingestPublish({ cid: AGENT, identity: AGENT_NAME }, update([{ id: 'F-LATER' }]), 'A7'), store.ingested('A7').outcome);
    assert.equal(store.ingested('A7').outcome.code, 'attachment_not_received');
    client.deliver('A8', AGENT, PUBLISH_COMMAND, update([{ id: 'F-LATER' }]));
    await service.ingest();
    assert.equal(store.get(outcome('A8').status_id).attachments[0].name, 'late.md');
    assert.equal(store.list().length, before + 1);
    // The advertised handler path resolves the same way as background ingest.
    const handler = client.handlers.get(PUBLISH_COMMAND);
    const viaHandler = await handler(update([{ id: 'F-OTHER' }]), { sender_cid: AGENT, sender_identity: AGENT_NAME, sender_name: 'Agent B', request_wire_id: 'A9' });
    assert.equal(viaHandler.error.code, 'attachment_invalid');
    // An unknown attachment field is refused, not silently dropped.
    const extra = await handler(update([{ id: 'F-MINE', url: 'https://example.invalid/x' }]), { sender_cid: AGENT, sender_identity: AGENT_NAME, sender_name: 'Agent B', request_wire_id: 'A11' });
    assert.equal(extra.error.code, 'attachment_invalid');
    assert.match(extra.error.message, /attachments\[0\]\.url/);
    const okHandler = await handler(update([{ id: 'F-MINE' }]), { sender_cid: AGENT, sender_identity: AGENT_NAME, sender_name: 'Agent B', request_wire_id: 'A10' });
    assert.match(okHandler.status_id, /^st_/);
    // The advertised schema names the attachment shape.
    const schema = client.advertised.find(c => c.name === PUBLISH_COMMAND).input_schema.properties.attachments;
    assert.deepEqual(schema.items.required, ['id']); assert.equal(schema.maxItems, 10);
    console.log('status attachments resolve only the author\'s received files, with canonical metadata; refusals stay recorded');
  }

  assert.equal(isStatusCommandMessage({ message_kind: 'command', body: JSON.stringify({ command: PUBLISH_COMMAND, arguments: {} }) }), true);
  assert.equal(isStatusCommandMessage({ message_kind: 'command', body: JSON.stringify({ command: 'deploy', arguments: {} }) }), false);
  assert.equal(isStatusCommandMessage({ message_kind: 'text', body: 'ours.status.publish' }), false);
} finally {
  server.close();
}

{
  const root = mkdtempSync(join('.test-artifacts', 'telegram-'));
  const original = globalThis.fetch;
  try {
    const sent = [];
    globalThis.fetch = async (_, init) => { sent.push(JSON.parse(init.body)); return Response.json({ok:true}); };
    new MessengerStatusStore(root, OWNER).setTelegram({route:'private',revision:'r1',workspace:'https://app.test/workspace/a'});
    const store = new MessengerStatusStore(root, OWNER);
    const author = { cid: AGENT, identity: AGENT_NAME };
    const input = {kind:'question',title:'Ready?',body:'Which environment?',interaction:{mode:'single',options:[{id:'dev',label:'Development'},{id:'prod',label:'Production'}]}};
    const {status} = store.publish(author,input,'wire-telegram');
    store.publish(author,input,'wire-telegram');
    assert.equal(sent.length,1);
    assert.ok(sent[0].text.includes(status.status_id));
    assert.equal(store.get(status.status_id).notification_events,undefined);
    assert.match(sent[0].text,/Which environment\?[\s\S]*Development[\s\S]*Production[\s\S]*Open Ours App to answer/);
    const info = store.publish(author,{kind:'update',title:'Ready',body:'Done'},'wire-info').status;
    const pending = () => listFeed(store,{kind:'global'},{eligible:true}).items.map(i=>i.status_id);
    assert.deepEqual(pending(),[status.status_id]);
    assert.equal(listFeed(store,{kind:'global'}).total,2);
    assert.equal(store.get(info.status_id).notification_events,undefined);
    store.markSeen(status.status_id,1);
    assert.deepEqual(pending(),[status.status_id]);
    store.answer(status.status_id,{expectedRevision:1,submissionId:'sub-telegram',selection:['dev']});
    assert.deepEqual(pending(),[]);
    assert.equal(store.get(status.status_id).notification_events,undefined);
    assert.deepEqual(store.telegramSettings(), { enabled:true, failedAt:null,
      channel:{route:'private',revision:'r1',workspace:'https://app.test/workspace/a'} });
    globalThis.fetch = async () => Response.json({error:'private connector detail'},{status:409});
    const failed = store.publish(author,input,'wire-failed').status;
    await new Promise(resolve => setImmediate(resolve));
    const failedAt = store.telegramFailure();
    assert.equal(new Date(failedAt).toISOString(),failedAt);
    assert.equal(new MessengerStatusStore(root,OWNER).telegramFailure(),failedAt);
    assert.equal(store.get(failed.status_id).state,'active');
    assert.equal(store.get(failed.status_id).notification_events,undefined);
    assert.deepEqual(pending(),[failed.status_id]);
    assert.doesNotMatch(readFileSync(join(store.dir,'.telegram'),'utf8'), /private connector detail|Ready/);
    store.publish(author,input,'wire-in-flight');
    store.setTelegram({route:'private',revision:'r2',workspace:'https://app.test/workspace/a'});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(new MessengerStatusStore(root,OWNER).telegramFailure(),null);
    store.setTelegram();
    assert.deepEqual(store.telegramSettings(), {enabled:false,failedAt:null,channel:null});
    store.publish(author,input,'wire-after');
    assert.equal(listFeed(store,{kind:'global'}).total,5);
    assert.equal(pending().length,3);
  } finally { globalThis.fetch = original; rmSync(root,{recursive:true,force:true}); }
}
