import { describe, expect, it } from 'vitest';
import {
  KIND_CALL,
  buildEvent,
  isEphemeralKind,
  parseWire,
  type WireCall,
} from '../../src/core/protocol';
import { decryptFrom, generateKeyPair } from '../../src/core/crypto';
import type { Identity } from '../../src/types';

function identity(): Identity {
  const keys = generateKeyPair();
  return { ...keys, name: 'Аня', color: 'violet', createdAt: Date.now() };
}

const CALL_ID = 'a'.repeat(32);

describe('call signaling', () => {
  it('encrypts SDP and ICE candidates to the peer only', () => {
    const alice = identity();
    const bob = generateKeyPair();
    const offer: WireCall = {
      v: 1,
      t: 'call',
      action: 'offer',
      callId: CALL_ID,
      media: 'video',
      video: true,
      sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n',
      name: 'Аня',
    };
    const event = buildEvent(alice, bob.pk, KIND_CALL, offer);
    expect(event.kind).toBe(KIND_CALL);
    expect(isEphemeralKind(event.kind)).toBe(true);
    expect(event.content).not.toContain('v=0');
    const plaintext = decryptFrom(bob.sk, alice.pk, event.content);
    expect(plaintext).toBeTruthy();
    expect(parseWire(plaintext!)).toMatchObject({
      t: 'call',
      action: 'offer',
      callId: CALL_ID,
      media: 'video',
      video: true,
    });
  });

  it('accepts a candidate and rejects malformed call payloads', () => {
    const candidate = parseWire(
      JSON.stringify({
        v: 1,
        t: 'call',
        action: 'ice',
        callId: CALL_ID,
        candidate: {
          candidate: 'candidate:1 1 UDP 2130706431 192.168.1.2 54321 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      }),
    );
    expect(candidate).toMatchObject({
      t: 'call',
      action: 'ice',
      candidate: { sdpMLineIndex: 0 },
    });
    expect(
      parseWire(JSON.stringify({ v: 1, t: 'call', action: 'offer', callId: 'short' })),
    ).toBeNull();
    expect(
      parseWire(
        JSON.stringify({ v: 1, t: 'call', action: 'offer', callId: CALL_ID, sdp: '' }),
      ),
    ).toBeNull();
    expect(
      parseWire(
        JSON.stringify({ v: 1, t: 'call', action: 'ice', callId: CALL_ID, candidate: {} }),
      ),
    ).toBeNull();
  });

  it('parses a group invite with a bounded roster and member names', () => {
    const invite = parseWire(
      JSON.stringify({
        v: 1,
        t: 'call',
        action: 'invite',
        callId: CALL_ID,
        groupId: 'b'.repeat(32),
        groupName: 'Команда',
        members: ['c'.repeat(64), 'd'.repeat(64)],
        names: [{ pk: 'c'.repeat(64), name: 'Боб' }],
        media: 'video',
        video: true,
      }),
    );
    expect(invite).toMatchObject({
      action: 'invite',
      groupId: 'b'.repeat(32),
      groupName: 'Команда',
      video: true,
    });
    expect(
      parseWire(
        JSON.stringify({
          v: 1,
          t: 'call',
          action: 'invite',
          callId: CALL_ID,
          groupId: 'b'.repeat(32),
          members: ['bad'],
        }),
      ),
    ).toBeNull();
  });

  it('keeps end and reject reasons bounded', () => {
    const end = parseWire(
      JSON.stringify({
        v: 1,
        t: 'call',
        action: 'end',
        callId: CALL_ID,
        reason: 'hangup',
      }),
    );
    expect(end).toMatchObject({ action: 'end', reason: 'hangup' });
    const reject = parseWire(
      JSON.stringify({
        v: 1,
        t: 'call',
        action: 'reject',
        callId: CALL_ID,
        reason: 'busy',
      }),
    );
    expect(reject).toMatchObject({ action: 'reject', reason: 'busy' });
  });
});
