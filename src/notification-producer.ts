import type { OursClient } from '@ours.network/sdk';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { NotificationOutbox, contactId, contactTarget, contactIdentity, type ProducerConfig } from './notification-outbox.js';
import { projectPushEvent, type PushDeliveryOptions } from './push-delivery.js';
import { contactPeer, formatAddress, notificationPeer, parseAddress, samePeer } from './peer-address.js';
import { isStatusCommandMessage } from './status-service.js';
import type { PushAdmission, PushJob } from './push.js';

/** Durable event producer even when the user has no registered push devices. */
export class MessengerNotificationProducer {
  readonly outbox: NotificationOutbox;
  constructor(stateDir: string, config: ProducerConfig, private readonly identityKey: string,
    client: PushDeliveryOptions['client'] & Partial<Pick<OursClient, 'listContacts' | 'listIdentities'>>, warn: (message: string) => void) {
    // A notification conversation is one contact row: its address, never the shared principal CID.
    const owner = parseAddress(identityKey);
    const knownContact = async (value: string) => {
      const remote = parseAddress(value);
      if (!remote) return false;
      if (owner?.cid === remote.cid) {
        if (!client.listIdentities) return undefined;
        return (await client.listIdentities()).some((row) =>
          samePeer(remote, { cid: row.principalCid, agentId: row.id }));
      }
      if (!client.listContacts) return undefined;
      const view = await client.listContacts();
      const contacts = view.contacts.map(contactPeer);
      if (contacts.some((contact) => contact === null)) throw new Error('Contact inventory unavailable');
      return contacts.some((contact) => samePeer(contact, remote));
    };
    const key = createHash('sha256').update(identityKey).digest('hex');
    this.outbox = new NotificationOutbox(join(stateDir, `notification-outbox-${key}.json`), config, async (value, eventId) => {
      const record = value as { contact_address: string; wire_id: string; event: string; sender_name?: string };
      // A status command is pushed as its status (status target), never a second time as a raw chat message.
      if(record.event==='message_received' && client.getHistoryItem
        && isStatusCommandMessage(await client.getHistoryItem({ wire_id: record.wire_id }) as { message_kind?: string; body?: string } | null))return;
      const event = await projectPushEvent(client, { contactId: record.contact_address, wireId: record.wire_id,
        kind: record.event === 'message_received' ? 'message' : 'file', senderName: record.sender_name } as PushJob);
      const contact = event.target.contactId;
      if(await knownContact(contact)===false)return;
      return { eventId, title: event.title.slice(0, 160), body: event.body.slice(0, 512) || 'New message',
        target: { kind: 'contact', contactId: contact }, anchor: { kind: 'messenger-message', wireId: record.wire_id } };
    }, warn, async target=>{
      if(!contactTarget(target))return undefined;
      const known = await knownContact(target.contactId);
      return known === undefined ? undefined : !known;
    });
  }
  admit(record: Record<string, unknown>): PushAdmission {
    const sender = notificationPeer(record);
    if (!['message_received', 'file_received'].includes(String(record.event))
      || !sender
      || typeof record.wire_id !== 'string' || !record.wire_id.trim() || record.wire_id.length > 1024 || /[\x00-\x1f\x7f]/.test(record.wire_id)) return { status: 'no_targets' };
    const eventId = `${this.identityKey}:${record.wire_id}:${record.event}`;
    if (eventId.length > 512) return { status: 'no_targets' };
    const admitted = this.outbox.enqueue(eventId, {
      event: record.event, contact_address: formatAddress(sender), wire_id: record.wire_id,
      ...(typeof record.sender_name === 'string' ? { sender_name: record.sender_name.slice(0, 512) } : {}),
    });
    // Only a durably persisted entry is delivered; the recovery timer still covers failures.
    if (admitted) this.outbox.prompt();
    return { status: admitted ? 'queued' : 'saturated' };
  }
  /** Retire notification work for one exact address. */
  retireContact(address: string): void {
    if (!contactId(address)) throw new Error('Invalid notification contact');
    const canonical = contactIdentity(address);
    const target = {kind: 'contact' as const, contactId: canonical};
    this.outbox.retireTarget(target, (value, payload) =>
      payload?.target.kind === 'contact' ? contactIdentity(payload.target.contactId) === canonical
        : !!value && typeof value === 'object' && 'contact_address' in value && value.contact_address === canonical);
    void this.outbox.drain();
  }
  close(): Promise<void> { return this.outbox.close(); }
}
