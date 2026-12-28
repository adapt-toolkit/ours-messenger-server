// Remote addresses. A peer is one agent of a peer principal: its permanent agent ID plus its principal
// CID, written `<agentId>@<principalCid>`. Several agents share one principal CID, so a CID alone never
// names a peer. Names are labels: they can change and repeat, and never select a peer here.

import { formatAddress as agentAddress, parseAddress as parseAgentAddress } from '@ours.network/sdk/agents';
import type { ContactRow } from '@ours.network/sdk';

export interface PeerAddress {
  readonly cid: string;
  readonly agentId: string;
}

/** A canonical peer from a principal CID and an agent ID, or null when either is malformed. */
export function peer(cid: unknown, agentId: unknown): PeerAddress | null {
  return typeof cid === 'string' && typeof agentId === 'string' ? parseAddress(`${agentId}@${cid}`) : null;
}

/** Parse `<agentId>@<principalCid>`, or null when the value is not an address. */
export function parseAddress(value: unknown): PeerAddress | null {
  const address = parseAgentAddress(value);
  return address && { cid: address.principalCid, agentId: address.agentId };
}

export function formatAddress(value: PeerAddress): string {
  return agentAddress(value.agentId, value.cid);
}

export function contactPeer(row: Pick<ContactRow, 'principalCid' | 'agentId'>): PeerAddress | null {
  return peer(row.principalCid, row.agentId);
}

/** The SDK selector for a browser `contact`: a full address, or else a contact name. */
export function contactSelector(contact: string): { address: string } | { contact: string } {
  const address = parseAddress(contact);
  return address ? { address: formatAddress(address) } : { contact };
}

/** A history/file row's peer. */
export function historyPeer(row: { readonly peer: { readonly id: string }; readonly peer_agent_id?: string }): PeerAddress | null {
  return peer(row.peer.id, row.peer_agent_id);
}

export function samePeer(a: PeerAddress | null | undefined, b: PeerAddress | null | undefined): boolean {
  return !!a && !!b && a.cid === b.cid && a.agentId === b.agentId;
}

/** An authenticated sender from the daemon notification stream. */
export function notificationPeer(record: Record<string, unknown>): PeerAddress | null {
  return peer(record.sender_id, record.sender_agent_id);
}
