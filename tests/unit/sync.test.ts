import { describe, expect, it } from 'vitest';
import {
  KIND_DM,
  KIND_SYNC,
  SYNC_D_TAG,
  buildSelfCopyEvent,
  buildSyncEvent,
  parseWire,
  type WireSelf,
  type WireSync,
} from '../../src/core/protocol';
import { decryptFrom, generateKeyPair, verifySignedEvent } from '../../src/core/crypto';
import type { Identity } from '../../src/types';

function identity(): Identity {
  const keys = generateKeyPair();
  return { ...keys, name: 'Аня', color: 'violet', createdAt: Date.now() };
}

describe('device sync protocol', () => {
  it('encrypts an outgoing self-copy to the same account and parses it', () => {
    const alice = identity();
    const event = buildSelfCopyEvent(alice, 'b'.repeat(64), {
      id: 'message-1',
      text: 'Привет с ноутбука',
      ts: Date.now(),
      reply: 'old-message',
      name: 'Боб',
      color: 'blue',
    });
    expect(event.kind).toBe(KIND_DM);
    expect(event.tags).toEqual([['p', alice.pk]]);
    expect(event.content).not.toContain('ноутбука');
    expect(verifySignedEvent(event)).toBe(true);

    const plaintext = decryptFrom(alice.sk, alice.pk, event.content);
    expect(plaintext).toBeTruthy();
    const wire = parseWire(plaintext!) as WireSelf;
    expect(wire).toMatchObject({
      t: 'self',
      chatId: 'b'.repeat(64),
      peerName: 'Боб',
      message: { id: 'message-1', text: 'Привет с ноутбука', reply: 'old-message' },
    });
  });

  it('round-trips contacts and settings in a replaceable sync event', () => {
    const alice = identity();
    const payload: WireSync = {
      v: 1,
      t: 'sync',
      updatedAt: Date.now(),
      contacts: [
        { pk: 'c'.repeat(64), name: 'Кара', color: 'pink', addedAt: 123 },
      ],
      settings: { theme: 'dark', accent: 'ocean', presence: false },
    };
    const event = buildSyncEvent(alice, payload);
    expect(event.kind).toBe(KIND_SYNC);
    expect(event.tags).toEqual([['d', SYNC_D_TAG]]);
    expect(event.content).not.toContain('Кара');
    expect(decryptFrom(alice.sk, alice.pk, event.content)).toBeTruthy();
    const wire = parseWire(decryptFrom(alice.sk, alice.pk, event.content)!) as WireSync;
    expect(wire.t).toBe('sync');
    expect(wire.contacts[0]).toMatchObject({ name: 'Кара', color: 'pink' });
    expect(wire.settings).toMatchObject({ theme: 'dark', accent: 'ocean' });
  });

  it('decrypts the largest allowed contact sync payload', () => {
    const alice = identity();
    const contacts = Array.from({ length: 300 }, (_, index) => ({
      pk: index.toString(16).padStart(64, '0'),
      name: 'Я'.repeat(64),
      color: 'blue',
      addedAt: index,
    }));
    const event = buildSyncEvent(alice, {
      v: 1,
      t: 'sync',
      updatedAt: Date.now(),
      contacts,
      settings: { theme: 'dark' },
    });
    expect(event.content.length).toBeLessThan(150_000);
    const plaintext = decryptFrom(alice.sk, alice.pk, event.content);
    expect(plaintext).toBeTruthy();
    expect(parseWire(plaintext!)).toMatchObject({ t: 'sync' });
  });

  it('rejects malformed sync and self payloads', () => {
    expect(parseWire(JSON.stringify({ v: 1, t: 'self', chatId: 'nope' }))).toBeNull();
    expect(
      parseWire(
        JSON.stringify({
          v: 1,
          t: 'self',
          chatId: 'a'.repeat(64),
          message: { id: 'x', text: '', ts: Date.now() },
        }),
      ),
    ).toBeNull();
    expect(
      parseWire(JSON.stringify({ v: 1, t: 'sync', updatedAt: 1, contacts: [{ pk: 'bad' }] })),
    ).toBeNull();
    expect(parseWire(JSON.stringify({ v: 1, t: 'sync', updatedAt: 1, contacts: [] }))).not.toBeNull();
  });
});
