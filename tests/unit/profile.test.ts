import { describe, expect, it } from 'vitest';
import { parseWire } from '../../src/core/protocol';

describe('profile payloads', () => {
  it('accepts a name, username, bio and a bounded avatar', () => {
    const wire = parseWire(
      JSON.stringify({
        v: 1,
        t: 'profile',
        name: 'Аня',
        color: 'violet',
        username: 'anya',
        about: 'Люблю Plexus',
        avatar: 'data:image/jpeg;base64,AAAA',
      }),
    );
    expect(wire).toMatchObject({
      t: 'profile',
      name: 'Аня',
      username: 'anya',
      about: 'Люблю Plexus',
    });
  });

  it('rejects an invalid username and an oversized avatar', () => {
    expect(
      parseWire(
        JSON.stringify({
          v: 1,
          t: 'profile',
          name: 'Аня',
          username: 'плохой логин!',
        }),
      ),
    ).toMatchObject({ username: undefined });
    expect(
      parseWire(
        JSON.stringify({
          v: 1,
          t: 'profile',
          name: 'Аня',
          avatar: `data:image/png;base64,${'A'.repeat(50_000)}`,
        }),
      ),
    ).toMatchObject({ avatar: undefined });
  });
});
