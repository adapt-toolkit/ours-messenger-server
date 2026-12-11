// Remote addresses. A peer is one identity of a peer principal: its principal CID plus its identity
// name, written `name@<principal CID>`. Several identities share one principal CID, so a CID alone
// never names a peer. The address is parsed on the last `@`; the CID is 64 hex characters and is
// kept upper-case.

export interface PeerAddress {
  readonly cid: string;
  readonly name: string;
}

const CID = /^[A-Fa-f0-9]{64}$/;
const UNSAFE_NAME = /[\\/\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

/** A canonical peer from a principal CID and an identity name, or null when either is malformed. */
export function peer(cid: unknown, name: unknown): PeerAddress | null {
  if (typeof cid !== 'string' || !CID.test(cid) || typeof name !== 'string') return null;
  const length = [...name].length;
  if (length < 1 || length > 64 || name !== name.normalize('NFC') || UNSAFE_NAME.test(name) || name === '.' || name === '..') return null;
  return { cid: cid.toUpperCase(), name };
}

/** Parse `name@<principal CID>`, or null when the value is not an address. */
export function parseAddress(value: unknown): PeerAddress | null {
  if (typeof value !== 'string') return null;
  const at = value.lastIndexOf('@');
  return at < 1 ? null : peer(value.slice(at + 1), value.slice(0, at));
}

export function formatAddress(value: PeerAddress): string {
  return `${value.name}@${value.cid}`;
}

/**
 * The SDK contact-row fields Messenger reads: the remote identity name, its principal CID and,
 * when the row was renamed locally, the display name.
 */
export interface ContactRowAddress {
  readonly remote: string;
  readonly principalCid: string;
}

/** A contact row's peer address, or null for a malformed row. */
export function contactPeer(row: ContactRowAddress): PeerAddress | null {
  return peer(row.principalCid, row.remote);
}

/** A history/file row's peer: the peer principal CID (`peer.id`) plus the remote identity (`peer_identity`). */
export function historyPeer(row: { readonly peer: { readonly id: string }; readonly peer_identity?: string }): PeerAddress | null {
  return peer(row.peer.id, row.peer_identity);
}

export function samePeer(a: PeerAddress | null | undefined, b: PeerAddress | null | undefined): boolean {
  return !!a && !!b && a.cid === b.cid && a.name === b.name;
}

/** An authenticated sender from the daemon notification stream. */
export function notificationPeer(record: Record<string, unknown>): PeerAddress | null {
  return peer(record.sender_id, record.sender_identity);
}
