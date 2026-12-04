import type { Identity } from '../types';
import { isHex64, loadJSON, normalizeColor, removeStored, saveJSON } from './utils';
import {
  createVault,
  hashRecoveryCode,
  unlockVault,
  verifyRecoveryCode,
  verifyTotp,
  type VaultBlob,
} from './vault';

export interface LocalAccount {
  pk: string;
  name: string;
  color: string;
  avatar?: string;
  about?: string;
  username?: string;
  createdAt: number;
  protected: boolean;
  vault?: VaultBlob;
  recoveryHash?: string;
  lastLoginAt?: number;
}

const ACCOUNT_KEY = 'account.v2';
const LOCK_KEY = 'locked.v2';

function cleanName(value: unknown): string {
  if (typeof value !== 'string') return 'Пользователь';
  const name = value.replace(/\s+/g, ' ').trim().slice(0, 64);
  return name || 'Пользователь';
}

function validAvatar(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.startsWith('data:image/') &&
    value.length <= 45_000
    ? value
    : undefined;
}

function cleanAbout(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const about = value.replace(/\s+/g, ' ').trim().slice(0, 200);
  return about || undefined;
}

function cleanUsername(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const username = value.trim().toLowerCase().replace(/^@/, '');
  return /^[a-z0-9_]{3,20}$/.test(username) ? username : undefined;
}

function validVault(value: unknown): value is VaultBlob {
  if (!value || typeof value !== 'object') return false;
  const vault = value as Record<string, unknown>;
  return (
    vault.v === 1 &&
    vault.kdf === 'PBKDF2-SHA256' &&
    typeof vault.iterations === 'number' &&
    typeof vault.salt === 'string' &&
    typeof vault.iv === 'string' &&
    typeof vault.data === 'string' &&
    typeof vault.createdAt === 'number'
  );
}

export function loadAccount(): LocalAccount | null {
  const raw = loadJSON<Record<string, unknown> | null>(ACCOUNT_KEY, null);
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.pk !== 'string' || !isHex64(raw.pk)) return null;
  const protectedAccount = raw.protected === true;
  const vault = validVault(raw.vault) ? raw.vault : undefined;
  return {
    pk: raw.pk.toLowerCase(),
    name: cleanName(raw.name),
    color: normalizeColor(typeof raw.color === 'string' ? raw.color : undefined),
    avatar: validAvatar(raw.avatar),
    about: cleanAbout(raw.about),
    username: cleanUsername(raw.username),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    protected: protectedAccount,
    vault,
    recoveryHash: typeof raw.recoveryHash === 'string' ? raw.recoveryHash : undefined,
    lastLoginAt: typeof raw.lastLoginAt === 'number' ? raw.lastLoginAt : undefined,
  };
}

export function saveAccount(account: LocalAccount): boolean {
  return saveJSON(ACCOUNT_KEY, account);
}

export function clearAccount(): void {
  removeStored(ACCOUNT_KEY);
  removeStored(LOCK_KEY);
}

export function registerAccount(identity: Identity): LocalAccount {
  const existing = loadAccount();
  const account: LocalAccount = {
    pk: identity.pk,
    name: identity.name,
    color: identity.color,
    avatar: validAvatar(identity.avatar),
    about: cleanAbout(identity.about),
    username: cleanUsername(identity.username),
    createdAt: existing?.pk === identity.pk ? existing.createdAt : identity.createdAt || Date.now(),
    protected: existing?.pk === identity.pk ? existing.protected : false,
    vault: existing?.pk === identity.pk ? existing.vault : undefined,
    recoveryHash: existing?.pk === identity.pk ? existing.recoveryHash : undefined,
    lastLoginAt: Date.now(),
  };
  saveAccount(account);
  return account;
}

export function updateAccountProfile(identity: Identity): void {
  const account = loadAccount();
  if (!account || account.pk !== identity.pk) return;
  saveAccount({
    ...account,
    name: identity.name,
    color: identity.color,
    avatar: identity.avatar,
    about: identity.about,
    username: identity.username,
    lastLoginAt: Date.now(),
  });
}

export function markAccountLogin(): void {
  const account = loadAccount();
  if (account) saveAccount({ ...account, lastLoginAt: Date.now() });
}

export function isLocked(): boolean {
  return loadJSON<boolean>(LOCK_KEY, false) === true;
}

export function setLocked(locked: boolean): void {
  saveJSON(LOCK_KEY, locked);
}

export async function enableProtection(
  identity: Identity,
  password: string,
  totpSecret: string,
  recoveryCode: string,
): Promise<LocalAccount> {
  if (!isHex64(identity.sk)) throw new Error('Нет ключа для защиты');
  const vault = await createVault(identity.sk, password, totpSecret);
  const recoveryHash = await hashRecoveryCode(recoveryCode);
  const existing = loadAccount();
  const account: LocalAccount = {
    pk: identity.pk,
    name: identity.name,
    color: identity.color,
    avatar: validAvatar(identity.avatar),
    about: cleanAbout(identity.about),
    username: cleanUsername(identity.username),
    createdAt: existing?.pk === identity.pk ? existing.createdAt : identity.createdAt || Date.now(),
    protected: true,
    vault,
    recoveryHash,
    lastLoginAt: Date.now(),
  };
  if (!saveAccount(account)) throw new Error('Не удалось сохранить настройки 2FA');
  return account;
}

export interface UnlockResult {
  sk: string;
  mode: 'totp' | 'recovery';
}

export async function unlockWithPassword(
  account: LocalAccount,
  password: string,
  totpCode: string,
  recoveryCode = '',
): Promise<UnlockResult> {
  if (!account.protected || !account.vault) {
    throw new Error('2FA не настроена для этого аккаунта');
  }
  const contents = await unlockVault(account.vault, password);
  if (recoveryCode.trim()) {
    if (!account.recoveryHash) throw new Error('Код восстановления не настроен');
    const ok = await verifyRecoveryCode(recoveryCode, account.recoveryHash);
    if (!ok) throw new Error('Неверный код восстановления');
    return { sk: contents.sk, mode: 'recovery' };
  }
  if (!contents.totpSecret) throw new Error('TOTP-секрет отсутствует');
  const ok = await verifyTotp(contents.totpSecret, totpCode);
  if (!ok) throw new Error('Неверный код 2FA');
  return { sk: contents.sk, mode: 'totp' };
}

export async function disableProtection(account: LocalAccount, password: string): Promise<string> {
  if (!account.vault) throw new Error('2FA не настроена');
  const contents = await unlockVault(account.vault, password);
  if (
    !saveAccount({
      ...account,
      protected: false,
      vault: undefined,
      recoveryHash: undefined,
      lastLoginAt: Date.now(),
    })
  ) {
    throw new Error('Не удалось сохранить отключение 2FA');
  }
  return contents.sk;
}

export function resetProtection(account: LocalAccount): boolean {
  return saveAccount({
    ...account,
    protected: false,
    vault: undefined,
    recoveryHash: undefined,
    lastLoginAt: Date.now(),
  });
}
