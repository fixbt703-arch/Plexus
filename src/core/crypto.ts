import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type Event,
  type EventTemplate,
  type VerifiedEvent,
} from 'nostr-tools/pure';
import { nip19 } from 'nostr-tools';
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44';
import { isHex64 } from './utils';

export interface KeyPair {
  sk: string;
  pk: string;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function generateKeyPair(): KeyPair {
  const secret = generateSecretKey();
  const sk = bytesToHex(secret);
  return { sk, pk: getPublicKey(secret) };
}

export function publicKeyFromSecret(sk: string): string {
  return getPublicKey(hexToBytes(sk));
}

export function encodeNpub(pk: string): string {
  return nip19.npubEncode(pk);
}

export function encodeNsec(sk: string): string {
  return nip19.nsecEncode(hexToBytes(sk));
}

export function decodeNpub(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const decoded = nip19.decode(trimmed);
    if (decoded.type === 'npub' && isHex64(decoded.data)) return decoded.data.toLowerCase();
  } catch {
    /* ignore */
  }
  return null;
}

export function decodeNsec(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const decoded = nip19.decode(trimmed);
    if (decoded.type === 'nsec') {
      const hex = bytesToHex(decoded.data);
      if (isHex64(hex)) return hex;
    }
  } catch {
    /* ignore */
  }
  return null;
}

const conversationKeys = new Map<string, Uint8Array>();

function conversationKey(sk: string, peer: string): Uint8Array {
  const cacheKey = `${sk.slice(0, 16)}:${peer}`;
  const cached = conversationKeys.get(cacheKey);
  if (cached) return cached;
  const key = getConversationKey(hexToBytes(sk), peer);
  if (conversationKeys.size > 200) conversationKeys.clear();
  conversationKeys.set(cacheKey, key);
  return key;
}

/** NIP-44 v2 — authenticated encryption with a shared ECDH secret. */
export function encryptFor(sk: string, peer: string, plaintext: string): string {
  return encrypt(plaintext, conversationKey(sk, peer));
}

export function decryptFrom(sk: string, peer: string, payload: string): string | null {
  if (!payload || payload.length > 100_000) return null;
  try {
    return decrypt(payload, conversationKey(sk, peer));
  } catch {
    return null;
  }
}

export function signEvent(sk: string, template: EventTemplate): VerifiedEvent {
  return finalizeEvent(template, hexToBytes(sk));
}

export function verifySignedEvent(event: Event): event is VerifiedEvent {
  try {
    return verifyEvent(event);
  } catch {
    return false;
  }
}

export function wipeConversationKeys(): void {
  conversationKeys.clear();
}
