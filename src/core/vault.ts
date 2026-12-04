/**
 * Password-encrypted key vault + local TOTP (RFC 6238).
 *
 * The vault stores the Nostr secret key and an optional TOTP secret in a single
 * AES-256-GCM ciphertext whose key is derived from the password with
 * PBKDF2-SHA256. Everything here relies only on Web Crypto
 * (`globalThis.crypto.subtle`), so it runs in Chrome/Electron and Node.
 */

export interface VaultBlob {
  v: 1;
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt: string; // base64url, 16 bytes
  iv: string; // base64url, 12 bytes
  data: string; // base64url AES-256-GCM ciphertext of JSON {sk:string, totpSecret:string|null}
  createdAt: number;
}

export interface VaultContents {
  sk: string;
  totpSecret: string | null;
}

const VAULT_VERSION = 1 as const;
const VAULT_KDF = 'PBKDF2-SHA256' as const;
const DEFAULT_ITERATIONS = 210_000;
const MIN_ITERATIONS = 50_000;
const MAX_ITERATIONS = 1_000_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const GCM_TAG_BITS = 128;
const MAX_CIPHERTEXT_BYTES = 4 * 1024 * 1024;
const RECOVERY_DOMAIN = 'plexus-recovery-v1:';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const HEX_64 = /^[0-9a-f]{64}$/i;
const UNLOCK_ERROR = 'Unable to unlock vault: wrong password or corrupted data';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const VAULT_AAD = encoder.encode('plexus-vault-v1');

function utf8(value: string): Uint8Array {
  return encoder.encode(value);
}

/**
 * The DOM Web Crypto typings reject views backed by `ArrayBufferLike`; every
 * buffer in this module is a plain `ArrayBuffer`, so this narrowing is safe.
 */
function bufferSource(bytes: Uint8Array): BufferSource {
  return bytes as unknown as BufferSource;
}

function getCrypto(): Crypto {
  const webCrypto = globalThis.crypto;
  if (!webCrypto || typeof webCrypto.getRandomValues !== 'function') {
    throw new Error('Web Crypto is not available in this environment');
  }
  return webCrypto;
}

function getSubtle(): SubtleCrypto {
  const subtle = getCrypto().subtle;
  if (!subtle) throw new Error('Web Crypto is not available in this environment');
  return subtle;
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  getCrypto().getRandomValues(bytes);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

import { publicKeyFromSecret } from './crypto';

/** Base64url without padding. Chunked so large payloads never hit the argument limit. */
function bytesToBase64url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length);
    for (let i = offset; i < end; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlToBytes(value: string): Uint8Array {
  if (typeof value !== 'string') throw new Error('Invalid base64url data');
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(trimmed)) throw new Error('Invalid base64url data');
  const unpadded = trimmed.replace(/=+$/, '');
  if (unpadded.length % 4 === 1) throw new Error('Invalid base64url data');
  const padded = unpadded.replace(/-/g, '+').replace(/_/g, '/');
  const withPadding = padded + '='.repeat((4 - (padded.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(withPadding);
  } catch {
    throw new Error('Invalid base64url data');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function validateSecretKey(sk: string): string {
  if (typeof sk !== 'string') throw new Error('Invalid secret key: expected 64 hex characters');
  const trimmed = sk.trim();
  if (!HEX_64.test(trimmed)) throw new Error('Invalid secret key: expected 64 hex characters');
  try {
    publicKeyFromSecret(trimmed);
  } catch {
    throw new Error('Invalid secret key: scalar is outside the secp256k1 range');
  }
  return trimmed;
}

function validatePassword(password: string): void {
  if (typeof password !== 'string' || password.length < 6) {
    throw new Error('Password must be at least 6 characters');
  }
}

function normalizeIterations(value: number | undefined): number {
  if (value === undefined) return DEFAULT_ITERATIONS;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('Vault iteration count must be a finite number');
  }
  return Math.min(MAX_ITERATIONS, Math.max(MIN_ITERATIONS, Math.floor(value)));
}

function normalizeTotpSecret(totpSecret: string | null | undefined): string | null {
  if (totpSecret === null || totpSecret === undefined) return null;
  if (typeof totpSecret !== 'string') throw new Error('Invalid TOTP secret');
  const bytes = base32Decode(totpSecret);
  if (bytes.length === 0) throw new Error('Invalid TOTP secret: empty value');
  return base32Encode(bytes);
}

async function deriveVaultKey(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const passwordKey = await subtle.importKey(
    'raw',
    bufferSource(utf8(password)),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: bufferSource(salt), iterations, hash: 'SHA-256' },
    passwordKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

interface ParsedVaultBlob {
  iterations: number;
  salt: Uint8Array;
  iv: Uint8Array;
  data: Uint8Array;
}

function parseVaultBlob(blob: VaultBlob): ParsedVaultBlob {
  if (blob === null || typeof blob !== 'object') throw new Error('Invalid vault blob');
  const raw = blob as unknown as Record<string, unknown>;
  if (raw.v !== VAULT_VERSION) throw new Error('Unsupported vault version');
  if (raw.kdf !== VAULT_KDF) throw new Error('Unsupported vault KDF');
  if (
    typeof raw.iterations !== 'number' ||
    !Number.isInteger(raw.iterations) ||
    raw.iterations < MIN_ITERATIONS ||
    raw.iterations > MAX_ITERATIONS
  ) {
    throw new Error('Invalid vault iteration count');
  }
  if (
    typeof raw.createdAt !== 'number' ||
    !Number.isFinite(raw.createdAt) ||
    raw.createdAt < 0
  ) {
    throw new Error('Invalid vault creation timestamp');
  }
  if (typeof raw.salt !== 'string' || typeof raw.iv !== 'string' || typeof raw.data !== 'string') {
    throw new Error('Invalid vault blob fields');
  }

  const salt = base64urlToBytes(raw.salt);
  if (salt.length !== SALT_BYTES) throw new Error('Invalid vault salt length');
  const iv = base64urlToBytes(raw.iv);
  if (iv.length !== IV_BYTES) throw new Error('Invalid vault IV length');
  const data = base64urlToBytes(raw.data);
  if (data.length < GCM_TAG_BITS / 8 || data.length > MAX_CIPHERTEXT_BYTES) {
    throw new Error('Invalid vault ciphertext length');
  }

  return { iterations: raw.iterations, salt, iv, data };
}

function parseVaultContents(value: unknown): VaultContents {
  if (value === null || typeof value !== 'object') throw new Error(UNLOCK_ERROR);
  const raw = value as Record<string, unknown>;
  if (typeof raw.sk !== 'string' || !HEX_64.test(raw.sk)) throw new Error(UNLOCK_ERROR);
  try {
    publicKeyFromSecret(raw.sk);
  } catch {
    throw new Error(UNLOCK_ERROR);
  }
  if (raw.totpSecret === null) return { sk: raw.sk, totpSecret: null };
  if (typeof raw.totpSecret !== 'string') throw new Error(UNLOCK_ERROR);
  try {
    if (base32Decode(raw.totpSecret).length === 0) throw new Error(UNLOCK_ERROR);
  } catch {
    throw new Error(UNLOCK_ERROR);
  }
  return { sk: raw.sk, totpSecret: raw.totpSecret };
}

export async function createVault(
  sk: string,
  password: string,
  totpSecret: string | null,
  iterations?: number,
): Promise<VaultBlob> {
  const secretKey = validateSecretKey(sk);
  validatePassword(password);
  const normalizedTotp = normalizeTotpSecret(totpSecret);
  const resolvedIterations = normalizeIterations(iterations);

  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = await deriveVaultKey(password, salt, resolvedIterations);
  const payload = JSON.stringify({ sk: secretKey, totpSecret: normalizedTotp });
  const ciphertext = new Uint8Array(
    await getSubtle().encrypt(
      {
        name: 'AES-GCM',
        iv: bufferSource(iv),
        additionalData: bufferSource(VAULT_AAD),
        tagLength: GCM_TAG_BITS,
      },
      key,
      bufferSource(utf8(payload)),
    ),
  );

  return {
    v: VAULT_VERSION,
    kdf: VAULT_KDF,
    iterations: resolvedIterations,
    salt: bytesToBase64url(salt),
    iv: bytesToBase64url(iv),
    data: bytesToBase64url(ciphertext),
    createdAt: Date.now(),
  };
}

export async function unlockVault(blob: VaultBlob, password: string): Promise<VaultContents> {
  const parsed = parseVaultBlob(blob);
  if (typeof password !== 'string') throw new Error(UNLOCK_ERROR);

  let plaintext: Uint8Array;
  try {
    const key = await deriveVaultKey(password, parsed.salt, parsed.iterations);
    const decrypted = await getSubtle().decrypt(
      {
        name: 'AES-GCM',
        iv: bufferSource(parsed.iv),
        additionalData: bufferSource(VAULT_AAD),
        tagLength: GCM_TAG_BITS,
      },
      key,
      bufferSource(parsed.data),
    );
    plaintext = new Uint8Array(decrypted);
  } catch {
    throw new Error(UNLOCK_ERROR);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(decoder.decode(plaintext));
  } catch {
    throw new Error(UNLOCK_ERROR);
  }
  return parseVaultContents(parsedJson);
}

export async function changeVaultPassword(
  blob: VaultBlob,
  oldPassword: string,
  newPassword: string,
): Promise<VaultBlob> {
  const contents = await unlockVault(blob, oldPassword);
  return createVault(contents.sk, newPassword, contents.totpSecret, blob.iterations);
}

export function generateTotpSecret(bytes = 20): string {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 1024) {
    throw new Error('TOTP secret size must be an integer between 1 and 1024 bytes');
  }
  return base32Encode(randomBytes(bytes));
}

export function base32Encode(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) throw new Error('Invalid base32 input');
  let output = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) output += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return output;
}

export function base32Decode(value: string): Uint8Array {
  if (typeof value !== 'string') throw new Error('Invalid base32 string');
  const compact = value.toUpperCase().replace(/[\s-]/g, '');
  const normalized = compact.replace(/=+$/, '');
  if (normalized.length === 0) return new Uint8Array(0);
  if (!/^[A-Z2-7]+$/.test(normalized)) throw new Error('Invalid base32 string');
  const remainder = normalized.length % 8;
  if (remainder === 1 || remainder === 3 || remainder === 6) {
    throw new Error('Invalid base32 length');
  }

  const output = new Uint8Array(Math.floor((normalized.length * 5) / 8));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (const char of normalized) {
    buffer = (buffer << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output[index++] = (buffer >>> bits) & 0xff;
    }
    buffer &= (1 << bits) - 1;
  }
  return output;
}

function counterToBytes(counter: number): Uint8Array {
  const bytes = new Uint8Array(8);
  let value = counter;
  for (let i = 7; i >= 0; i--) {
    bytes[i] = value % 256;
    value = Math.floor(value / 256);
  }
  return bytes;
}

function dynamicTruncate(signature: Uint8Array, digits: number): string {
  const offset = signature[signature.length - 1] & 0x0f;
  const binary =
    (signature[offset] & 0x7f) * 0x1000000 +
    ((signature[offset + 1] & 0xff) << 16) +
    ((signature[offset + 2] & 0xff) << 8) +
    (signature[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export async function totpCode(
  secret: string,
  timestampMs = Date.now(),
  digits = 6,
  periodSeconds = 30,
): Promise<string> {
  const secretBytes = base32Decode(secret);
  if (secretBytes.length === 0) throw new Error('Invalid TOTP secret: empty value');
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs < 0) {
    throw new Error('Invalid TOTP timestamp');
  }
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) {
    throw new Error('TOTP digits must be an integer between 6 and 8');
  }
  if (
    typeof periodSeconds !== 'number' ||
    !Number.isFinite(periodSeconds) ||
    periodSeconds <= 0 ||
    periodSeconds > 3600
  ) {
    throw new Error('Invalid TOTP period');
  }

  const counter = Math.floor(timestampMs / 1000 / periodSeconds);
  if (!Number.isSafeInteger(counter)) throw new Error('Invalid TOTP timestamp');
  const subtle = getSubtle();
  const key = await subtle.importKey(
    'raw',
    bufferSource(secretBytes),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await subtle.sign('HMAC', key, bufferSource(counterToBytes(counter))),
  );
  return dynamicTruncate(signature, digits);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyTotp(
  secret: string,
  code: string,
  timestampMs = Date.now(),
  window = 1,
): Promise<boolean> {
  if (typeof code !== 'string') return false;
  const candidate = code.trim();
  if (!/^\d{6,8}$/.test(candidate)) return false;
  if (!Number.isInteger(window) || window < 0 || window > 10) return false;
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) return false;

  const digits = candidate.length;
  let matched = 0;
  for (let offset = -window; offset <= window; offset++) {
    const shifted = timestampMs + offset * 30_000;
    if (shifted < 0) continue;
    const expected = await totpCode(secret, shifted, digits, 30);
    matched |= constantTimeEqual(expected, candidate) ? 1 : 0;
  }
  return matched === 1;
}

export function otpauthUri(secret: string, accountName: string, issuer = 'Plexus'): string {
  const resolvedIssuer = issuer.trim() || 'Plexus';
  const name = accountName.trim();
  if (!name) throw new Error('Account name is required for otpauth URI');
  const canonicalSecret = base32Encode(base32Decode(secret));
  if (!canonicalSecret) throw new Error('Invalid TOTP secret: empty value');

  const label = encodeURIComponent(`${resolvedIssuer}:${name}`);
  const issuerParam = encodeURIComponent(resolvedIssuer);
  return (
    `otpauth://totp/${label}?secret=${canonicalSecret}` +
    `&issuer=${issuerParam}&algorithm=SHA1&digits=6&period=30`
  );
}

export function makeRecoveryCode(groups = 4, groupLength = 4): string {
  if (!Number.isInteger(groups) || groups < 1 || groups > 16) {
    throw new Error('Recovery code group count must be an integer between 1 and 16');
  }
  if (!Number.isInteger(groupLength) || groupLength < 1 || groupLength > 16) {
    throw new Error('Recovery code group length must be an integer between 1 and 16');
  }

  const total = groups * groupLength;
  const random = randomBytes(total);
  const chars: string[] = [];
  for (let i = 0; i < total; i++) chars.push(BASE32_ALPHABET[random[i] % 32]);

  const parts: string[] = [];
  for (let group = 0; group < groups; group++) {
    parts.push(chars.slice(group * groupLength, (group + 1) * groupLength).join(''));
  }
  return parts.join('-');
}

export function normalizeRecoveryCode(value: string): string {
  if (typeof value !== 'string') return '';
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export async function hashRecoveryCode(value: string): Promise<string> {
  const normalized = normalizeRecoveryCode(value);
  if (!normalized) throw new Error('Recovery code is empty');
  const digest = new Uint8Array(
    await getSubtle().digest(
      'SHA-256',
      bufferSource(utf8(`${RECOVERY_DOMAIN}${normalized}`)),
    ),
  );
  return bytesToHex(digest);
}

export async function verifyRecoveryCode(value: string, hashHex: string): Promise<boolean> {
  if (typeof hashHex !== 'string' || !HEX_64.test(hashHex)) return false;
  const normalized = normalizeRecoveryCode(value);
  if (!normalized) return false;
  const actual = await hashRecoveryCode(normalized);
  return constantTimeEqual(actual, hashHex.toLowerCase());
}
