import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RELAYS, Store, sanitizeRelays } from '../../src/core/store';
import { generateKeyPair } from '../../src/core/crypto';
import type { Message } from '../../src/types';

class MemoryStorage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
}

beforeEach(() => {
  vi.stubGlobal('localStorage', new MemoryStorage());
});

function message(chatId: string, id: string, ts: number, dir: 'in' | 'out' = 'out'): Message {
  return { id, chatId, dir, text: `text ${id}`, ts, status: dir === 'out' ? 'sending' : 'read' };
}

describe('store', () => {
  it('creates and reloads an identity', () => {
    const store = new Store();
    const identity = store.createIdentity('Аня', 'violet');
    expect(identity.pk).toMatch(/^[0-9a-f]{64}$/);
    expect(store.identity?.name).toBe('Аня');

    const reloaded = new Store();
    reloaded.load();
    expect(reloaded.identity).toMatchObject({ pk: identity.pk, name: 'Аня', color: 'violet' });
  });

  it('imports a valid nsec and rejects a broken one', () => {
    const { sk, pk } = generateKeyPair();
    const store = new Store();
    expect(store.importIdentity('nope', 'X', 'blue')).toBeNull();
    const imported = store.importIdentity(sk, 'Импорт', 'green');
    expect(imported?.pk).toBe(pk);
  });

  it('persists contacts, messages, unread counts and drafts', () => {
    const store = new Store();
    store.createIdentity('Аня', 'blue');
    const bob = generateKeyPair();
    store.addContact(bob.pk, 'Боб', 'green');
    store.addMessage(message(bob.pk, 'm1', 1000, 'in'));
    store.incrementUnread(bob.pk);
    store.setDraft(bob.pk, 'черновик');
    store.saveDrafts();

    const reloaded = new Store();
    reloaded.load();
    expect(reloaded.getContact(bob.pk)?.name).toBe('Боб');
    expect(reloaded.getMessages(bob.pk)).toHaveLength(1);
    expect(reloaded.getUnread(bob.pk)).toBe(1);
    expect(reloaded.getDraft(bob.pk)).toBe('черновик');
  });

  it('keeps messages sorted and deduplicated', () => {
    const store = new Store();
    store.createIdentity('Аня', 'blue');
    const bob = generateKeyPair();
    store.addContact(bob.pk, 'Боб', 'blue');
    store.addMessage(message(bob.pk, 'late', 3000));
    store.addMessage(message(bob.pk, 'early', 1000));
    store.addMessage(message(bob.pk, 'middle', 2000));
    expect(store.addMessage(message(bob.pk, 'middle', 2000))).toBe(false);
    expect(store.getMessages(bob.pk).map((m) => m.id)).toEqual(['early', 'middle', 'late']);
    expect(store.getLastMessage(bob.pk)?.id).toBe('late');
  });

  it('never downgrades delivery status', () => {
    const store = new Store();
    store.createIdentity('Аня', 'blue');
    const bob = generateKeyPair();
    store.addContact(bob.pk, 'Боб', 'blue');
    store.addMessage(message(bob.pk, 'm1', 1000));
    expect(store.setMessageStatus(bob.pk, 'm1', 'read')).toBe(true);
    expect(store.setMessageStatus(bob.pk, 'm1', 'sent')).toBe(false);
    expect(store.getMessage(bob.pk, 'm1')?.status).toBe('read');
  });

  it('sorts chats by latest message', () => {
    const store = new Store();
    store.createIdentity('Аня', 'blue');
    const bob = generateKeyPair();
    const cara = generateKeyPair();
    store.addContact(bob.pk, 'Боб', 'blue');
    store.addContact(cara.pk, 'Кара', 'pink');
    store.addMessage(message(bob.pk, 'b1', 1000));
    store.addMessage(message(cara.pk, 'c1', 5000));
    expect(store.chatList().map((c) => c.name)).toEqual(['Кара', 'Боб']);
  });

  it('removes contact data completely', () => {
    const store = new Store();
    store.createIdentity('Аня', 'blue');
    const bob = generateKeyPair();
    store.addContact(bob.pk, 'Боб', 'blue');
    store.addMessage(message(bob.pk, 'm1', 1000));
    store.incrementUnread(bob.pk);
    store.removeContact(bob.pk);
    expect(store.getContact(bob.pk)).toBeUndefined();
    expect(store.getMessages(bob.pk)).toEqual([]);
    expect(store.getUnread(bob.pk)).toBe(0);
    expect(localStorage.getItem(`plexus.v1.msgs.${bob.pk}`)).toBeNull();
  });

  it('sanitizes relay lists', () => {
    expect(sanitizeRelays([])).toEqual(DEFAULT_RELAYS);
    expect(sanitizeRelays(['http://example.com'])).toEqual(DEFAULT_RELAYS);
    expect(sanitizeRelays(['wss://a.example', 'wss://a.example', 'ws://b.example'])).toEqual([
      'wss://a.example',
      'ws://b.example',
    ]);
    const many = Array.from({ length: 30 }, (_, i) => `wss://r${i}.example`);
    expect(sanitizeRelays(many)).toHaveLength(12);
  });

  it('resets all local data', () => {
    const store = new Store();
    store.createIdentity('Аня', 'blue');
    const bob = generateKeyPair();
    store.addContact(bob.pk, 'Боб', 'blue');
    store.resetAll();
    expect(store.identity).toBeNull();
    expect(store.contacts.size).toBe(0);
    expect(localStorage.length).toBe(0);
  });
});
