import { describe, expect, it } from 'vitest';
import {
  KIND_USERNAME,
  USERNAME_D_PREFIX,
  buildUsernameEvent,
  parseUsernameRecord,
} from '../../src/core/protocol';
import { generateKeyPair } from '../../src/core/crypto';
import type { Identity } from '../../src/types';

function identity(): Identity {
  const keys = generateKeyPair();
  return { ...keys, name: 'Аня', color: 'violet', createdAt: Date.now() };
}

describe('username registry', () => {
  it('publishes a signed replaceable record with a d tag', () => {
    const user = identity();
    const event = buildUsernameEvent(user, {
      v: 1,
      t: 'username',
      username: 'anya',
      name: 'Аня',
      color: 'violet',
      about: 'Люблю Plexus',
    });
    expect(event.kind).toBe(KIND_USERNAME);
    expect(event.tags).toContainEqual(['d', `${USERNAME_D_PREFIX}anya`]);
    expect(event.pubkey).toBe(user.pk);
    const parsed = parseUsernameRecord(event.content, event.pubkey);
    expect(parsed).toMatchObject({
      pk: user.pk,
      record: { username: 'anya', name: 'Аня', about: 'Люблю Plexus' },
    });
  });

  it('rejects a forged or malformed record', () => {
    expect(parseUsernameRecord('{"v":1,"t":"username","username":"x"}', 'a'.repeat(64))).toBeNull();
    expect(
      parseUsernameRecord(
        JSON.stringify({ v: 1, t: 'username', username: 'anya', name: 'Аня' }),
        'bad',
      ),
    ).toMatchObject({ pk: 'bad' });
  });
});
