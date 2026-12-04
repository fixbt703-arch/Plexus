import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Messenger } from '../../src/core/messenger';
import { Store } from '../../src/core/store';
import { generateKeyPair } from '../../src/core/crypto';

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

describe('empty sync protection', () => {
  it('does not let a fresh device erase established contacts or advance its cursor', () => {
    const store = new Store();
    store.createIdentity('Аня', 'blue');
    const bob = generateKeyPair();
    store.addContact(bob.pk, 'Боб', 'blue');
    const messenger = new Messenger(store);
    const internals = messenger as unknown as {
      syncUpdatedAt: number;
      applySync: (wire: {
        v: 1;
        t: 'sync';
        updatedAt: number;
        contacts: [];
        settings: Record<string, never>;
      }) => void;
    };
    internals.syncUpdatedAt = 1000;
    internals.applySync({
      v: 1,
      t: 'sync',
      updatedAt: Date.now() + 1000,
      contacts: [],
      settings: {},
    });
    expect(store.getContact(bob.pk)?.name).toBe('Боб');
    expect(internals.syncUpdatedAt).toBe(1000);
    messenger.shutdown();
  });
});
