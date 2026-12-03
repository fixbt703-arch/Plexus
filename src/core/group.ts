import { base64ToBytes, bytesToBase64 } from './media';

const keyCache = new Map<string, CryptoKey>();

function randomHex(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (value) => value.toString(16).padStart(2, '0')).join('');
}

export function createGroupId(): string {
  return randomHex(16);
}

export function createGroupKey(): string {
  return randomHex(32);
}

export function isGroupChatId(chatId: string): boolean {
  return chatId.startsWith('g:');
}

export function groupChatId(groupId: string): string {
  return `g:${groupId}`;
}

async function importKey(key: string): Promise<CryptoKey> {
  const cached = keyCache.get(key);
  if (cached) return cached;
  const raw = new Uint8Array(key.match(/.{2}/g)?.map((byte) => parseInt(byte, 16)) ?? []);
  const imported = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
  keyCache.set(key, imported);
  return imported;
}

export async function encryptGroupPayload(key: string, payload: unknown): Promise<string> {
  const cryptoKey = await importKey(key);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, plaintext);
  return `${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(ciphertext))}`;
}

export async function decryptGroupPayload(key: string, value: string): Promise<unknown | null> {
  const [ivPart, dataPart] = value.split('.');
  if (!ivPart || !dataPart) return null;
  try {
    const cryptoKey = await importKey(key);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(ivPart) as BufferSource },
      cryptoKey,
      base64ToBytes(dataPart) as BufferSource,
    );
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return null;
  }
}
