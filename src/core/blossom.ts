import type { Identity, RemoteFile, RemotePart } from '../types';
import { signEvent } from './crypto';
import { createLargeFileWriter } from './media';
import { RELAY_ATTACHMENT_BYTES, REMOTE_PART_BYTES } from './protocol';

export class BlossomError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlossomError';
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step));
  }
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function normalizeServer(server: string): string {
  const value = server.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]+$/i.test(value)) throw new BlossomError('Некорректный адрес Blossom-сервера.');
  return value;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function authorization(identity: Identity, hash: string): string {
  const event = signEvent(identity.sk, {
    kind: 24242,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['t', 'upload'],
      ['x', hash],
      ['expiration', String(Math.floor(Date.now() / 1000) + 300)],
    ],
    content: 'Upload',
  });
  return `Nostr ${toBase64(new TextEncoder().encode(JSON.stringify(event)))}`;
}

async function uploadPart(
  server: string,
  identity: Identity,
  encrypted: Uint8Array,
  mime: string,
  signal?: AbortSignal,
): Promise<{ url: string; sha: string }> {
  const hash = await sha256Hex(encrypted);
  const endpoint = `${server}/upload`;
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: 'PUT',
        headers: {
          Authorization: authorization(identity, hash),
          'Content-Type': mime,
          'X-Content-Type': mime,
          'X-Content-Length': String(encrypted.byteLength),
        },
        body: encrypted as unknown as BodyInit,
        signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new BlossomError(
          `Blossom отклонил файл: HTTP ${response.status}${text ? ` — ${text.slice(0, 140)}` : ''}`,
        );
      }
      const data = (await response.json().catch(() => null)) as
        | { url?: unknown; sha256?: unknown }
        | null;
      const rawUrl = typeof data?.url === 'string' ? data.url : '';
      const url = /^https?:\/\//i.test(rawUrl)
        ? rawUrl
        : new URL(rawUrl || `/${hash}`, `${server}/`).toString();
      return { url, sha: hash };
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw error;
      if (error instanceof BlossomError && error.message.includes('HTTP 4')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new BlossomError('Не удалось загрузить файл на Blossom-сервер.');
}

export async function uploadLargeFile(
  file: File,
  identity: Identity,
  server: string,
  onProgress?: (done: number, total: number) => void,
): Promise<RemoteFile> {
  if (file.size <= RELAY_ATTACHMENT_BYTES) {
    throw new BlossomError('Файл должен быть больше 8 МБ для Blossom-хранилища.');
  }
  const normalized = normalizeServer(server);
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
  const keyBytes = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  const parts: RemotePart[] = [];
  const total = Math.ceil(file.size / REMOTE_PART_BYTES);
  for (let index = 0; index < total; index++) {
    const start = index * REMOTE_PART_BYTES;
    const plain = new Uint8Array(await file.slice(start, start + REMOTE_PART_BYTES).arrayBuffer());
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain),
    );
    const uploaded = await uploadPart(normalized, identity, encrypted, 'application/octet-stream');
    parts.push({
      url: uploaded.url,
      iv: toBase64(iv),
      size: encrypted.byteLength,
    });
    onProgress?.(index + 1, total);
  }
  return {
    server: normalized,
    key: toBase64(keyBytes),
    parts,
  };
}

export async function downloadRemoteFile(
  remote: RemoteFile,
  mime: string,
  id: string,
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<File> {
  normalizeServer(remote.server);
  const key = await crypto.subtle.importKey(
    'raw',
    fromBase64(remote.key) as unknown as BufferSource,
    'AES-GCM',
    false,
    ['decrypt'],
  );
  const writer = await createLargeFileWriter(id, mime);
  const total = remote.parts.length;
  try {
    for (let index = 0; index < total; index++) {
      const part = remote.parts[index];
      let response: Response | null = null;
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          response = await fetch(part.url, { signal });
          if (response.ok) break;
          lastError = new BlossomError(`HTTP ${response.status}`);
        } catch (error) {
          lastError = error;
        }
        if (signal?.aborted) throw lastError;
        await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
      }
      if (!response?.ok) {
        throw lastError instanceof Error
          ? lastError
          : new BlossomError('Не удалось скачать часть файла.');
      }
      const encrypted = new Uint8Array(await response.arrayBuffer());
      if (encrypted.byteLength > part.size || encrypted.byteLength <= 16) {
        throw new BlossomError('Повреждённая часть файла.');
      }
      const plain = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: fromBase64(part.iv) as unknown as BufferSource },
          key,
          encrypted as unknown as BufferSource,
        ),
      );
      await writer.write(plain);
      onProgress?.(index + 1, total);
    }
    return await writer.close();
  } catch (error) {
    // Do not leave a half-written OPFS file behind.
    await writer.abort().catch(() => undefined);
    if (error instanceof Error) throw error;
    throw new BlossomError('Не удалось скачать файл.');
  }
}
