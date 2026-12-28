// Messenger's address-keyed API against a stub SDK client: peers are `name@<principal CID>`, two
// contacts in one peer principal stay separate, and the hierarchy/workspace-proof routes are gone.
import assert from 'node:assert/strict';
import { aid } from './fixtures/agents.mjs';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveApi } from '../src/api.ts';
import { readHumanProfile } from '../src/workspace-profile.ts';

const B = 'B'.repeat(64), SELF = 'A'.repeat(64);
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
  listIdentities: async () => [{ id: aid('worker'), name: 'worker', type: 'agent', principalCid: SELF, address: `${aid('worker')}@${SELF}` }],
  renameAgent: async ({ id, newName }) => { calls.push(['renameAgent', { id, newName }]); return { id, name: newName, previousName: 'worker' }; },
  listContacts: async () => ({ contacts, origins: {} }),
  listHistory: async (q) => { calls.push(['listHistory', q]); return { items: [], next_cursor: null }; },
  getHistorySummary: async (q) => { calls.push(['getHistorySummary', q]); return { total: 0, unread: 0 }; },
  listFiles: async (q) => { calls.push(['listFiles', q]); return { items: [], next_cursor: null }; },
  listIncomingMessages: async () => incoming,
  getMessages: async ({ wire_ids }) => { calls.push(['getMessages', wire_ids]); return { messages: wire_ids.map(wire_id => ({ wire_id })) }; },
};
const deps = { runtime: { client }, config: { stateDir: dir, publicOrigin: 'http://localhost', identity: 'messenger' },
  identityCid: SELF, identityKey: `${aid('messenger')}@${SELF}` };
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

  // A bare CID is refused. An address or a display name identifies one contact.
  assert.equal((await get(`conversations/${B}/page`)).status, 404);
  calls.length = 0;
  assert.equal((await get(`conversations/${encodeURIComponent('Support bot')}/page`)).status, 200);
  assert.ok(calls.every(([, q]) => q.peer_agent_id === aid('bot')));
  assert.equal((await get(`conversations/${encodeURIComponent(`${aid('planner')}@${B}`)}/page`)).status, 200);

  // A name several contacts have never picks one of them; the address still does.
  contacts.push({ ...contacts[1], agentId: aid('second bot'), address: `${aid('second bot')}@${B}` });
  assert.equal((await get(`conversations/${encodeURIComponent('Support bot')}/page`)).status, 409);
  assert.equal((await get(`conversations/${encodeURIComponent(contacts[2].address)}/page`)).status, 200);
  contacts.pop();

  // An own agent is renamed by its address; a name or somebody else's address renames nothing.
  calls.length = 0;
  const own = `${aid('worker')}@${SELF}`;
  const renamed = await post('identities/rename', { address: own.toLowerCase(), name: 'worker @ home' });
  assert.deepEqual(await renamed.json(), { id: aid('worker'), name: 'worker @ home' });
  assert.deepEqual(calls, [['renameAgent', { id: aid('worker'), newName: 'worker @ home' }]]);
  assert.equal((await post('identities/rename', { address: 'worker', name: 'x' })).status, 400);
  assert.equal((await post('identities/rename', { address: contacts[0].address, name: 'x' })).status, 404);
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
