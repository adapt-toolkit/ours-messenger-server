import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { projectHistoryPage } from '../src/conversation.ts';
import { startHarnessDaemon, until } from './harness.mjs';

const daemon = await startHarnessDaemon('shared-e2e');
try {
  const { OursClient } = daemon.sdk;
  const provision = new OursClient({ ...daemon.clientOptions, leaseToken: 'provision' });
  const peer = new OursClient({ ...daemon.clientOptions, leaseToken: 'peer' });

  const human = await provision.createIdentity({
    name: 'Human', type: 'application', bio: 'messenger identity', });
  await provision.releaseLease();
  const peerIdentity = await peer.createIdentity({
    name: 'Peer', type: 'agent', bio: 'sender', });
  const messenger = new OursClient({ ...daemon.clientOptions, leaseToken: 'messenger' });
  await messenger.chooseIdentity({ name: 'Human', force: false });
  assert.equal((await messenger.currentIdentity()).address, human.info.address);

  const sent = await peer.sendMessage({ contact: human.info.address, text: 'persisted outside the packet' });
  assert.equal(sent.sent, true);

  const page = await until('messenger history projection', async () => {
    const [history, summary] = await Promise.all([
      messenger.listHistory({ peer_cid: peerIdentity.info.principalCid, peer_identity: peerIdentity.info.name, limit: 10 }),
      messenger.getHistorySummary({ peer_cid: peerIdentity.info.principalCid, peer_identity: peerIdentity.info.name }),
    ]);
    const projected = projectHistoryPage('Peer', history, summary);
    return projected.messages.some((row) => row.text === 'persisted outside the packet') ? projected : undefined;
  });
  assert.equal(page.unread, 1);
  assert.equal((await messenger.listIncomingMessages()).length, 1,
    'history reads are non-consuming');

  const unread = await messenger.listIncomingMessages();
  const marked = await messenger.getMessages({ wire_ids: unread.map((row) => row.wire_id) });
  assert.equal(marked.messages.length, 1);
  assert.deepEqual(await messenger.listIncomingMessages(), []);

  const durable = await messenger.listHistory({ peer_cid: peerIdentity.info.principalCid, peer_identity: peerIdentity.info.name });
  assert.equal(durable.items.at(0)?.text, 'persisted outside the packet');
  assert.equal(durable.items.at(0)?.inbox_state, 'read');
  const directory = createHash('sha256').update(human.info.name).digest('hex');
  assert.equal(['history.sqlite3', 'history-postgresql.json'].some(name =>
    existsSync(join(daemon.stateDir, 'identities', directory, name))), true,
    'identity history retains either its SQLite database or PostgreSQL binding in the daemon state directory');

  await messenger.releaseLease();
  assert.equal((await peer.version()).stateDir, daemon.stateDir,
    'closing messenger releases its lease without stopping the shared daemon');
  await peer.releaseLease();
  console.log('shared-daemon-e2e OK — one daemon, selected identity, durable history, selective read');
} finally {
  await daemon.close();
}
