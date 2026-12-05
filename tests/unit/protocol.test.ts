import { describe, expect, it } from 'vitest';
import {
  buildAckEvent,
  buildDeleteEvent,
  buildMessageEvent,
  buildPresenceEvent,
  KIND_DM,
  KIND_PRESENCE,
  MAX_MESSAGE_LENGTH,
  parseWire,
  type WireMessage,
} from '../../src/core/protocol';
import { decryptFrom, generateKeyPair, verifySignedEvent } from '../../src/core/crypto';
import type { Identity } from '../../src/types';

function identity(name = 'Аня'): Identity {
  const keys = generateKeyPair();
  return { ...keys, name, color: 'blue', createdAt: Date.now() };
}

function messageWire(overrides: Partial<WireMessage> = {}): WireMessage {
  return {
    v: 1,
    t: 'msg',
    id: 'msg-1',
    text: 'Привет!',
    ts: Date.now(),
    name: 'Аня',
    color: 'blue',
    ...overrides,
  };
}

describe('protocol / encrypted events', () => {
  it('round-trips a direct message between two identities', () => {
    const alice = identity('Аня');
    const bob = identity('Боб');
    const event = buildMessageEvent(alice, bob.pk, messageWire());
    expect(event.kind).toBe(KIND_DM);
    expect(event.tags).toEqual([['p', bob.pk]]);
    expect(event.content).not.toContain('Привет');
    expect(verifySignedEvent(event)).toBe(true);

    const plaintext = decryptFrom(bob.sk, alice.pk, event.content);
    expect(plaintext).toBeTruthy();
    const wire = parseWire(plaintext!);
    expect(wire).toMatchObject({ t: 'msg', id: 'msg-1', text: 'Привет!' });
  });

  it('cannot be decrypted by a third party', () => {
    const alice = identity();
    const bob = identity();
    const eve = identity();
    const event = buildMessageEvent(alice, bob.pk, messageWire());
    expect(decryptFrom(eve.sk, alice.pk, event.content)).toBeNull();
    expect(decryptFrom(bob.sk, eve.pk, event.content)).toBeNull();
  });

  it('rejects tampered events', () => {
    const alice = identity();
    const bob = identity();
    const event = buildMessageEvent(alice, bob.pk, messageWire());
    // Deliberately rebuild the object: spreading would copy nostr-tools' cached
    // verification symbol and skip the real signature check.
    const tampered = {
      id: event.id,
      pubkey: event.pubkey,
      kind: event.kind,
      created_at: event.created_at,
      tags: event.tags,
      sig: event.sig,
      content: event.content.slice(0, -2) + 'AA',
    };
    expect(verifySignedEvent(tampered)).toBe(false);
  });

  it('round-trips acks, deletes and presence', () => {
    const alice = identity();
    const bob = identity();

    const ack = buildAckEvent(alice, bob.pk, 'read', ['m1', 'm2']);
    const ackWire = parseWire(decryptFrom(bob.sk, alice.pk, ack.content)!);
    expect(ackWire).toMatchObject({ t: 'ack', s: 'read', ids: ['m1', 'm2'] });

    const del = buildDeleteEvent(alice, bob.pk, ['m1']);
    expect(parseWire(decryptFrom(bob.sk, alice.pk, del.content)!)).toMatchObject({
      t: 'delete',
      ids: ['m1'],
    });

    const presence = buildPresenceEvent(alice, bob.pk);
    expect(presence.kind).toBe(KIND_PRESENCE);
    expect(parseWire(decryptFrom(bob.sk, alice.pk, presence.content)!)).toMatchObject({
      t: 'presence',
      name: 'Аня',
    });
  });
});

describe('protocol / validation', () => {
  it('rejects malformed payloads', () => {
    expect(parseWire('not json')).toBeNull();
    expect(parseWire('{}')).toBeNull();
    expect(parseWire(JSON.stringify({ v: 2, t: 'msg', id: 'a', text: 'x', ts: 1 }))).toBeNull();
    expect(parseWire(JSON.stringify({ v: 1, t: 'msg', id: '', text: 'x', ts: 1 }))).toBeNull();
    expect(parseWire(JSON.stringify({ v: 1, t: 'msg', id: 'a', text: '', ts: 1 }))).toBeNull();
    expect(parseWire(JSON.stringify({ v: 1, t: 'nope' }))).toBeNull();
    expect(parseWire(JSON.stringify({ v: 1, t: 'ack', s: 'read', ids: [] }))).toBeNull();
  });

  it('accepts a 10 GB attachment manifest and rejects broken parts', () => {
    const base = {
      v: 1,
      t: 'msg',
      id: 'big',
      text: '',
      ts: Date.now(),
      att: {
        id: 'att-big',
        kind: 'file',
        name: 'video.mp4',
        size: 10 * 1024 * 1024 * 1024,
        mime: 'video/mp4',
        chunks: 1,
        remote: {
          server: 'https://blossom.example',
          key: 'A'.repeat(44),
          parts: [{ url: 'https://blossom.example/part-1', iv: 'A'.repeat(16), size: 1024 }],
        },
      },
    };
    expect(parseWire(JSON.stringify(base))).toMatchObject({
      t: 'msg',
      att: { size: 10 * 1024 * 1024 * 1024, chunks: 1 },
    });
    expect(
      parseWire(
        JSON.stringify({
          ...base,
          att: { ...base.att, chunks: 2 },
        }),
      ),
    ).toBeNull();
    expect(
      parseWire(
        JSON.stringify({
          ...base,
          att: { ...base.att, size: 10 * 1024 * 1024 * 1024 + 1 },
        }),
      ),
    ).toBeNull();
  });

  it('enforces the message length limit', () => {
    const tooLong = 'x'.repeat(MAX_MESSAGE_LENGTH + 1);
    expect(parseWire(JSON.stringify({ v: 1, t: 'msg', id: 'a', text: tooLong, ts: Date.now() }))).toBeNull();
    const max = 'x'.repeat(MAX_MESSAGE_LENGTH);
    expect(parseWire(JSON.stringify({ v: 1, t: 'msg', id: 'a', text: max, ts: Date.now() }))).not.toBeNull();
  });

  it('trims text and drops invalid reply ids', () => {
    const wire = parseWire(
      JSON.stringify({ v: 1, t: 'msg', id: 'a', text: '  hi \n', ts: Date.now(), reply: 'bad id!' }),
    );
    expect(wire).toMatchObject({ t: 'msg', text: 'hi' });
    expect((wire as WireMessage).reply).toBeUndefined();
  });

  it('repairs absurd timestamps', () => {
    const wire = parseWire(JSON.stringify({ v: 1, t: 'typing', ts: 123 }));
    expect(wire?.t).toBe('typing');
    if (wire?.t === 'typing') expect(wire.ts).toBeGreaterThan(Date.now() - 5000);
  });
});
