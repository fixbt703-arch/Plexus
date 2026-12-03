import { describe, expect, it } from 'vitest';
import {
  createGroupId,
  createGroupKey,
  decryptGroupPayload,
  encryptGroupPayload,
} from '../../src/core/group';
import {
  buildGroupEvent,
  buildGroupInviteEvent,
  parseGroupPayload,
  parseWire,
  type GroupMessageWire,
} from '../../src/core/protocol';
import { decryptFrom, generateKeyPair } from '../../src/core/crypto';
import type { GroupInfo, Identity } from '../../src/types';

function identity(name: string): Identity {
  const keys = generateKeyPair();
  return { ...keys, name, color: 'violet', createdAt: Date.now() };
}

describe('group chats', () => {
  it('encrypts and decrypts group messages with a shared key only', async () => {
    const key = createGroupKey();
    const payload: GroupMessageWire = {
      v: 1,
      t: 'gmsg',
      gid: createGroupId(),
      id: 'group-message-1',
      text: 'Привет группе',
      ts: Date.now(),
      sender: { pk: 'a'.repeat(64), name: 'Аня', color: 'violet' },
    };
    const encrypted = await encryptGroupPayload(key, payload);
    expect(encrypted).not.toContain('Привет');
    const decrypted = await decryptGroupPayload(key, encrypted);
    expect(parseGroupPayload(JSON.stringify(decrypted))).toMatchObject({
      t: 'gmsg',
      text: 'Привет группе',
      sender: { name: 'Аня' },
    });
    expect(await decryptGroupPayload(createGroupKey(), encrypted)).toBeNull();
  });

  it('signs one event for all members and keeps the ciphertext sealed', async () => {
    const author = identity('Аня');
    const bob = generateKeyPair().pk;
    const cara = generateKeyPair().pk;
    const key = createGroupKey();
    const gid = createGroupId();
    const payload: GroupMessageWire = {
      v: 1,
      t: 'gmsg',
      gid,
      id: 'group-message-2',
      text: 'Секрет',
      ts: Date.now(),
      sender: { pk: author.pk, name: author.name, color: author.color },
    };
    const content = await encryptGroupPayload(key, payload);
    const event = buildGroupEvent(author, gid, [bob, cara], content);
    expect(event.tags).toContainEqual(['g', gid]);
    expect(event.tags).toContainEqual(['p', bob]);
    expect(event.tags).toContainEqual(['p', cara]);
    expect(event.content).not.toContain('Секрет');
    expect(parseGroupPayload(JSON.stringify(await decryptGroupPayload(key, event.content)))).toMatchObject({
      gid,
      text: 'Секрет',
    });
  });

  it('delivers a group key and roster in an encrypted invite', () => {
    const author = identity('Аня');
    const bob = generateKeyPair();
    const group: GroupInfo = {
      id: createGroupId(),
      name: 'Команда',
      color: 'violet',
      key: createGroupKey(),
      members: [author.pk, bob.pk],
      createdAt: Date.now(),
      createdBy: author.pk,
    };
    const event = buildGroupInviteEvent(author, bob.pk, group);
    expect(event.content).not.toContain('Команда');
    const plaintext = decryptFrom(bob.sk, author.pk, event.content);
    expect(plaintext).toBeTruthy();
    const wire = parseWire(plaintext!) as { t: string; group: GroupInfo };
    expect(wire.t).toBe('ginvite');
    expect(wire.group.name).toBe('Команда');
    expect(wire.group.key).toBe(group.key);
    expect(wire.group.members).toContain(bob.pk);
  });
});
