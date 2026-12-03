import type { Identity } from '../types';
import { decodeNpub } from './crypto';
import { isHex64, normalizeColor } from './utils';

export const INVITE_PREFIX = 'PLEXUS1.';

export interface InviteInfo {
  pk: string;
  name: string;
  color: string;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value: string): Uint8Array | null {
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function cleanName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}

/** Compact, copy-paste friendly invite: PLEXUS1.<base64url(json)>. */
export function makeInvite(identity: Pick<Identity, 'pk' | 'name' | 'color'>): string {
  const payload = JSON.stringify({
    p: identity.pk,
    n: cleanName(identity.name),
    c: normalizeColor(identity.color),
  });
  return INVITE_PREFIX + bytesToBase64Url(new TextEncoder().encode(payload));
}

export function parseInvite(raw: string): InviteInfo | null {
  if (typeof raw !== 'string') return null;
  const input = raw.trim();
  if (!input || input.length > 5000) return null;

  const match = input.match(/PLEXUS1\.([A-Za-z0-9_-]{8,2000})/i);
  if (match) {
    const bytes = base64UrlToBytes(match[1]);
    if (bytes) {
      try {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
        if (parsed && typeof parsed === 'object') {
          const data = parsed as Record<string, unknown>;
          if (typeof data.p === 'string' && isHex64(data.p)) {
            return {
              pk: data.p.toLowerCase(),
              name: cleanName(data.n),
              color: normalizeColor(typeof data.c === 'string' ? data.c : undefined),
            };
          }
        }
      } catch {
        /* fall through to other formats */
      }
    }
  }

  const npubMatch = input.match(/npub1[02-9ac-hj-np-z]{20,120}/i);
  if (npubMatch) {
    const pk = decodeNpub(npubMatch[0]);
    if (pk) return { pk, name: '', color: 'blue' };
  }

  const hexMatch = input.match(/\b[0-9a-f]{64}\b/i);
  if (hexMatch) {
    return { pk: hexMatch[0].toLowerCase(), name: '', color: 'blue' };
  }

  return null;
}

export function inviteMessage(identity: Identity): string {
  return `Привет! Я в Plexus — мессенджере без серверов. Добавь меня по коду:\n${makeInvite(identity)}`;
}
