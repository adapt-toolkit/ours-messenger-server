// Messenger's address-keyed API against a stub SDK client: peers are `<agent ID>@<principal CID>`, two
// contacts in one peer principal stay separate, and the hierarchy/workspace-proof routes are gone.
import assert from 'node:assert/strict';
import { aid } from './fixtures/agents.mjs';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveApi } from '../src/api.ts';
import { readHumanProfile } from '../src/workspace-profile.ts';

const B = 'B'.repeat(64), SELF = 'A'.repeat(64), SECOND = 'E'.repeat(64);
const dir = mkdtempSync(join(tmpdir(), 'messenger-address-'));
const calls = [];
const contacts = [
  { name: 'planner', introducedAs: 'planner', agentId: aid('planner'), principalCid: B, address: `${aid('planner')}@${B}`, type: 'agent' },
  { name: 'Support bot', introducedAs: 'bot', agentId: aid('bot'), principalCid: B, address: `${aid('bot')}@${B}`, type: 'application' },
];
const incoming = [
  { wire_id: 'w-planner', from: { id: B, name: 'planner' }, peer_agent_id: aid('planner') },
  { wire_id: 'w-bot', from: { id: B, name: 'bot' }, peer_agent_id: aid('bot') },
];
const client = {
  currentIdentity: async () => ({ id: aid('messenger'), name: 'messenger', principalCid: SELF, address: `${aid('messenger')}@${SELF}`, type: 'application', temporary: false }),
  // The daemon also hosts a second principal, which is not the person using this Messenger.
  listIdentities: async () => [[aid('worker'), 'worker', SELF], [aid('stranger'), 'stranger', SECOND]]
    .map(([id, name, principalCid]) => ({ id, name, type: 'agent', principalCid, address: `${id}@${principalCid}` })),
  sendMessage: async (args) => { calls.push(['sendMessage', args]); return { sent: true, wireId: 'w-1' }; },
  sendFile: async (args) => { calls.push(['sendFile', args]); return { sent: true, wireId: 'w-2' }; },
  removeContact: async (args) => { calls.push(['removeContact', args]); return { removed: true }; },
  renameContact: async (args) => { calls.push(['renameContact', args]); return { name: args.name }; },
  addContact: async (args) => { calls.push(['addContact', args]); return { confirmed: false }; },
  renameAgent: async ({ id, newName }) => { calls.push(['renameAgent', { id, newName }]); return { id, name: newName, previousName: 'worker' }; },
  listContacts: async () => ({ contacts, origins: {} }),
  listHistory: async (q) => { calls.push(['listHistory', q]); return { items: [], next_cursor: null }; },
  getHistorySummary: async (q) => { calls.push(['getHistorySummary', q]); return { total: 0, unread: 0 }; },
  listFiles: async (q) => { calls.push(['listFiles', q]); return { items: [], next_cursor: null }; },
  listIncomingMessages: async () => incoming,
  getMessages: async ({ wire_ids }) => { calls.push(['getMessages', wire_ids]); return { messages: wire_ids.map(wire_id => ({ wire_id })) }; },
};
const deps = { runtime: { client }, config: { stateDir: dir, publicOrigin: 'http://localhost', identity: 'messenger' },
  identityCid: SELF, identityKey: `${aid('messenger')}@${SELF}`, retireContactNotifications() {} };
const http = createServer((req, res) => void serveApi(req, res, deps));
await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${http.address().port}/api/`;
const headers = { Origin: 'http://localhost', 'Content-Type': 'application/json', 'X-Ours-Messenger-CSRF': '1' };
const get = path => fetch(base + path);
const post = (path, body) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
try {
  // Display aliases preserve the authenticated remote identity and its actor type.
  const view = await (await get('contacts')).json();
  assert.equal('roots' in view, false);
  assert.deepEqual(view.contacts.map(c => [c.principalCid, c.type, c.address, c.display_name]),
    [[B, 'agent', `${aid('planner')}@${B}`, 'planner'], [B, 'application', `${aid('bot')}@${B}`, 'Support bot']]);

  // The peer page is addressed by principal CID plus agent ID.
  calls.length = 0;
  const page = await (await get(`peers/${B.toLowerCase()}/${aid('planner')}/page`)).json();
  assert.deepEqual(page.peer, { kind: 'address', cid: B, agentId: aid('planner') });
  assert.ok(calls.every(([, q]) => q.peer_cid === B && q.peer_agent_id === aid('planner')), JSON.stringify(calls));
  calls.length = 0;
  await (await get(`peers/${B}/${aid('bot')}/files`)).json();
  assert.deepEqual(calls, [['listFiles', { peer_cid: B, peer_agent_id: aid('bot'), before_seq: undefined, limit: 200 }]]);

  // Reading one identity's conversation never marks the other identity of the same principal read.
  calls.length = 0;
  const read = await (await post(`peers/${B}/${aid('bot')}/read`, {})).json();
  assert.equal(read.marked, 1);
  assert.deepEqual(calls, [['getMessages', ['w-bot']]]);

  // Only an address identifies a contact. The bot is deliberately named like the planner's address.
  const planner = contacts[0].address, bot = contacts[1].address;
  contacts[1].name = planner;
  calls.length = 0;
  assert.equal((await get(`conversations/${encodeURIComponent(planner)}/page`)).status, 200);
  assert.ok(calls.length && calls.every(([, q]) => q.peer_agent_id === aid('planner')));
  for (const [path, body, operation] of [
    ['messages/send', { text: 'x' }, 'sendMessage'],
    ['messages/send-file', { data_base64: 'QQ==', filename: 'a.txt' }, 'sendFile'],
    ['contacts/rename', { name: 'New' }, 'renameContact'],
    ['contacts/remove', {}, 'removeContact'],
  ]) for (const address of [planner, bot]) {
    calls.length = 0;
    const answer = await post(path, { ...body, contact: address });
    assert.equal(answer.status, 200, `${path}: ${await answer.text()}`);
    assert.deepEqual(calls.map(([name, args]) => [name, args.address, 'contact' in args]), [[operation, address, false]]);
  }
  // A name, a bare CID and an agent ID select nobody.
  contacts[1].name = 'Support bot';
  calls.length = 0;
  for (const contact of ['Support bot', B, aid('bot'), ` ${bot}x`]) {
    assert.equal((await get(`conversations/${encodeURIComponent(contact)}/page`)).status, 400, contact);
    assert.equal((await post('messages/send', { contact, text: 'x' })).status, 400, contact);
    assert.equal((await post('contacts/remove', { contact })).status, 400, contact);
  }
  assert.deepEqual(calls, []);

  // Accepting an invite waits for the inviter, so the page can tell a claim from a confirmed name.
  assert.deepEqual(await (await post('contacts/add', { invite: 'x' })).json(), { confirmed: false });
  assert.ok(calls[0][1].wait_ms > 0);

  // An own agent is renamed by its address; a name or somebody else's address renames nothing.
  calls.length = 0;
  const own = `${aid('worker')}@${SELF}`;
  const renamed = await post('identities/rename', { address: own.toLowerCase(), name: 'worker @ home' });
  assert.deepEqual(await renamed.json(), { id: aid('worker'), name: 'worker @ home' });
  assert.deepEqual(calls, [['renameAgent', { id: aid('worker'), newName: 'worker @ home' }]]);
  assert.equal((await post('identities/rename', { address: 'worker', name: 'x' })).status, 400);
  assert.equal((await post('identities/rename', { address: contacts[0].address, name: 'x' })).status, 404);
  // Agents of another principal on this computer are neither listed as own nor renamed.
  assert.deepEqual((await (await get('identities')).json()).map(row => row.name), ['worker']);
  assert.equal((await post('identities/rename', { address: `${aid('stranger')}@${SECOND}`, name: 'x' })).status, 404);
  assert.equal(calls.length, 1);

  // A CID-only peer route is gone; malformed addresses are refused.
  assert.equal((await get(`peers/${B}`)).status, 404);
  assert.equal((await get(`peers/${'Z'.repeat(64)}/${aid('planner')}/page`)).status, 400);

  // Hierarchy, local-book, introduction and workspace-proof routes are gone.
  for (const path of ['contacts/roots', 'contacts/local-book', 'workspace/enrollment-identity'])
    assert.equal((await get(path)).status, 404, path);
  for (const path of ['workspace/enroll', 'workspace/unregister', 'contacts/introductions', 'contacts/local-book/policy'])
    assert.equal((await post(path, {})).status, 404, path);

  // The profile needs no root: it is stored under the bound identity's address.
  assert.equal((await post('identity/profile', { name: 'Alice', surname: 'Tester' })).status, 200);
  assert.deepEqual(readHumanProfile(dir, `${aid('messenger')}@${SELF}`), { fullName: null, name: 'Alice', surname: 'Tester' });
  const identity = await (await get('identity')).json();
  assert.equal(identity.address, `${aid('messenger')}@${SELF}`);
  assert.equal(identity.type, 'application');
  assert.equal(identity.principalCid, SELF);
  console.log('peer-address-api: OK');
} finally {
  http.close();
  rmSync(dir, { recursive: true, force: true });
}
