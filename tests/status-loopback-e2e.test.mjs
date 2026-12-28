import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHarnessDaemon, until } from './harness.mjs';

// End to end over a real daemon: an external agent publishes and closes with typed commands; the Owner's Messenger
// stores the status (author = the authenticated sender), and the Owner's answer reaches the agent as the typed
// `ours.status.answer` command, or as a readable text reply when the agent does not advertise it.
const daemon = await startHarnessDaemon('status-loopback');
const appState = mkdtempSync(join(tmpdir(), 'messenger-status-loopback-app-'));
const publicOrigin = 'http://messenger.test';
let server;

try {
  const { OursClient } = daemon.sdk;
  const provision = new OursClient({ ...daemon.clientOptions, leaseToken: 'status-provision' });
  const me = await provision.createIdentity({
    name: 'Me', type: 'application', bio: 'messenger', });
  const agent = new OursClient({ ...daemon.clientOptions, leaseToken: 'status-agent' });
  await agent.createPrincipal({ handle: 'agent' });
  const agentIdentity = await agent.createIdentity({ principal: 'agent', name: 'Builder', type: 'agent', bio: 'external agent', });
  const plain = new OursClient({ ...daemon.clientOptions, leaseToken: 'status-plain' });
  await plain.createPrincipal({ handle: 'plain' });
  const plainIdentity = await plain.createIdentity({ principal: 'plain', name: 'Plain', type: 'agent', bio: 'agent without an answer handler', });
  const answers = [];
  await agent.registerCommands([{
    name: 'ours.status.answer', description: 'Receive the Owner\'s answer',
    input_schema: { type: 'object' },
    handler: async (args, context) => {
      assert.equal(`${context.sender_agent_id}@${context.sender_cid}`, me.info.address, 'the answer comes from the Owner identity');
      answers.push(args); return { received: true };
    },
  }]);
  for (const client of [agent, plain]) {
    const invite = await provision.generateInvite({});
    await client.addContact({ invite: invite.blob });
  }
  await until('Messenger contacts', async () => {
    const rows = (await provision.listContacts()).contacts.map(row => row.address);
    return rows.includes(agentIdentity.info.address) && rows.includes(plainIdentity.info.address) || undefined;
  });
  await provision.releaseLease();

  const { start } = await import('../src/server.ts');
  server = await start({ host: '127.0.0.1', port: 0, publicOrigin, identity: 'Me', force: false, stateDir: appState, typedCommands: true },
    { name: 'messenger', version: 'test', sha: 'status-loopback', dirty: false });
  const base = `http://127.0.0.1:${server.port}`;
  const api = async (method, path, body) => {
    const response = await fetch(base + path, { method,
      headers: method === 'GET' ? {} : { 'content-type': 'application/json', origin: publicOrigin, 'x-ours-messenger-csrf': '1' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };

  // The Owner identity advertises the status commands to its contacts.
  await until('status commands advertised', async () =>
    (await agent.listContactCommands({ address: me.info.address })).some(row => row.name === 'ours.status.publish') || undefined, 30_000);

  const question = { kind: 'question', title: 'Ship the release?', body: 'All checks are green.',
    interaction: { mode: 'single', options: [{ id: 'yes', label: 'Ship it' }, { id: 'no', label: 'Hold' }] } };
  const resultFor = async (client, wire) => until('command_result', async () => {
    const page = await client.getMessages();
    return page.command_results.find(row => row.reply_to?.wire_id === wire) ?? undefined;
  }, 30_000);
  const sent = await agent.sendCommand({ address: me.info.address, command: 'ours.status.publish', arguments: question });
  const result = await resultFor(agent, sent.wireId);
  const outcome = JSON.parse(result.body);
  assert.equal(outcome.ok, true); assert.match(outcome.result.status_id, /^st_/);
  const statusId = outcome.result.status_id;

  // Canonical in the Messenger; the author is the authenticated sender; no mission.
  const feed = await api('GET', '/api/statuses');
  assert.equal(feed.status, 200);
  const item = feed.json.items.find(row => row.status_id === statusId);
  assert.equal(item.source, 'messenger'); assert.equal(item.author.address, agentIdentity.info.address);
  assert.equal(item.awaits_owner, true); assert.equal('task_id' in item, false);
  assert.deepEqual(feed.json.open_questions, [statusId]);
  const card = await api('GET', `/api/statuses/by-wire/${sent.wireId}`);
  assert.equal(card.json.status.status_id, statusId, 'the chat card reads the stored status by its message');

  // The Owner answers; the agent's ours.status.answer handler receives it; first answer wins.
  const answered = await api('POST', `/api/statuses/${statusId}/answer`, { expectedRevision: 1, submissionId: 'submission-1', selection: ['yes'] });
  assert.equal(answered.status, 200); assert.equal(answered.json.status.answer.delivery.state, 'delivered');
  await until('answer command handled', async () => { await agent.getMessages(); return answers.length || undefined; }, 30_000);
  assert.deepEqual(answers[0], { status_id: statusId, submission_id: 'submission-1', question: 'Ship the release?', selection: ['yes'] });
  const second = await api('POST', `/api/statuses/${statusId}/answer`, { expectedRevision: 1, submissionId: 'submission-2', selection: ['no'] });
  assert.equal(second.status, 409); assert.match(JSON.stringify(second.json), /already_answered/);

  // An agent without ours.status.answer gets the readable text reply.
  const plainSent = await plain.sendCommand({ address: me.info.address, command: 'ours.status.publish',
    arguments: { ...question, title: 'Rotate the key?' } });
  const plainId = JSON.parse((await resultFor(plain, plainSent.wireId)).body).result.status_id;
  const textAnswer = await api('POST', `/api/statuses/${plainId}/answer`, { expectedRevision: 1, submissionId: 'submission-3', selection: ['no'] });
  assert.equal(textAnswer.json.status.answer.delivery.state, 'delivered_as_text');
  const reply = await until('text answer', async () => (await plain.getMessages()).messages.find(row => /Rotate the key\?/.test(row.text)) ?? undefined, 30_000);
  assert.match(reply.text, /Hold/);

  // The agent closes its own update; another agent cannot.
  const update = await agent.sendCommand({ address: me.info.address, command: 'ours.status.publish', arguments: { kind: 'update', title: 'Deployed', body: 'v2 is live' } });
  const updateId = JSON.parse((await resultFor(agent, update.wireId)).body).result.status_id;
  const foreignClose = await plain.sendCommand({ address: me.info.address, command: 'ours.status.close', arguments: { status_id: updateId } });
  assert.equal(JSON.parse((await resultFor(plain, foreignClose.wireId)).body).result.error.code, 'not_found');
  const close = await agent.sendCommand({ address: me.info.address, command: 'ours.status.close', arguments: { status_id: updateId, reason: 'superseded by v3' } });
  assert.equal(JSON.parse((await resultFor(agent, close.wireId)).body).result.status_id, updateId);
  assert.equal((await api('GET', `/api/statuses/${updateId}`)).json.status.state, 'closed');
  console.log('external agent statuses: typed publish/close, canonical Messenger store, typed and text answers');
} finally {
  await server?.close();
  await daemon.close();
  rmSync(appState, { recursive: true, force: true });
}
