import type {
  AccentId,
  AttachmentMeta,
  Contact,
  Density,
  GroupInfo,
  MemberProfile,
  FontSize,
  Identity,
  Message,
  MessageStatus,
  Settings,
  ThemeMode,
  Wallpaper,
} from '../types';
import { generateKeyPair, publicKeyFromSecret } from './crypto';
import { deleteMedia } from './media';
import {
  STORAGE_PREFIX,
  isHex64,
  normalizeColor,
  removeStored,
  saveJSON,
  loadJSON,
  shortKey,
} from './utils';

export const DEFAULT_RELAYS = [
  'wss://relay.primal.net',
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://relay.nostr.net',
];

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  accent: 'indigo',
  fontSize: 'normal',
  density: 'cozy',
  wallpaper: 'aurora',
  sound: true,
  notifications: false,
  messagePreviews: true,
  readReceipts: true,
  typingIndicator: true,
  presence: true,
  deviceSync: true,
  blossomServer: 'https://blossom.primal.net',
  turnUrl: '',
  turnUsername: '',
  turnCredential: '',
  relays: [...DEFAULT_RELAYS],
};

export const ACCENT_PALETTES: Record<AccentId, { name: string; from: string; to: string }> = {
  indigo: { name: 'Индиго', from: '#5b4bdb', to: '#a855f7' },
  ocean: { name: 'Океан', from: '#0369a1', to: '#06b6d4' },
  emerald: { name: 'Изумруд', from: '#047857', to: '#10b981' },
  sunset: { name: 'Закат', from: '#c2410c', to: '#f97316' },
  rose: { name: 'Роза', from: '#be123c', to: '#f43f5e' },
  graphite: { name: 'Графит', from: '#334155', to: '#64748b' },
};

const MAX_MESSAGES_PER_CHAT = 3000;
const STATUS_RANK: Record<MessageStatus, number> = {
  failed: 0,
  sending: 0,
  sent: 1,
  delivered: 2,
  read: 3,
};

export function sanitizeRelays(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_RELAYS];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const url = item.trim();
    if (!/^wss?:\/\/[^\s/]+/i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out.length ? out.slice(0, 12) : [...DEFAULT_RELAYS];
}

function cleanName(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const name = value.replace(/\s+/g, ' ').trim().slice(0, 64);
  return name || fallback;
}

function cleanAvatar(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.startsWith('data:image/') &&
    value.length <= 45_000
    ? value
    : undefined;
}

function cleanAbout(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.replace(/\s+/g, ' ').trim().slice(0, 200) || undefined;
}

function cleanUsername(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const username = value.trim().toLowerCase().replace(/^@/, '');
  return /^[a-z0-9_]{3,20}$/.test(username) ? username : undefined;
}

function validGroup(value: unknown): GroupInfo | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !/^[0-9a-f]{32}$/i.test(raw.id)) return null;
  if (typeof raw.key !== 'string' || !isHex64(raw.key)) return null;
  if (!Array.isArray(raw.members) || raw.members.length > 200) return null;
  const members = raw.members.filter((pk): pk is string => typeof pk === 'string' && isHex64(pk));
  if (!members.length) return null;
  const normalizedMembers = Array.from(new Set(members.map((pk) => pk.toLowerCase())));
  const memberProfiles: Record<string, MemberProfile> = {};
  if (raw.memberProfiles && typeof raw.memberProfiles === 'object' && !Array.isArray(raw.memberProfiles)) {
    for (const [pk, value] of Object.entries(raw.memberProfiles)) {
      const key = pk.toLowerCase();
      if (!isHex64(key) || !normalizedMembers.includes(key)) continue;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const profile = value as Record<string, unknown>;
      const name = typeof profile.name === 'string' ? cleanName(profile.name, '') : '';
      const color = normalizeColor(typeof profile.color === 'string' ? profile.color : undefined);
      const avatar = cleanAvatar(profile.avatar);
      const updatedAt =
        typeof profile.updatedAt === 'number' && Number.isFinite(profile.updatedAt)
          ? Math.round(profile.updatedAt)
          : undefined;
      if (!name && !color && !avatar && !updatedAt) continue;
      memberProfiles[key] = { name: name || undefined, color, avatar, updatedAt };
    }
  }
  return {
    id: raw.id.toLowerCase(),
    name: cleanName(raw.name, 'Группа'),
    color: normalizeColor(typeof raw.color === 'string' ? raw.color : undefined),
    key: raw.key.toLowerCase(),
    members: normalizedMembers,
    createdAt:
      typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
        ? raw.createdAt
        : Date.now(),
    createdBy:
      typeof raw.createdBy === 'string' && isHex64(raw.createdBy)
        ? raw.createdBy.toLowerCase()
        : '',
    description: cleanAbout(raw.description),
    avatar: cleanAvatar(raw.avatar),
    revision:
      typeof raw.revision === 'number' && Number.isFinite(raw.revision) && raw.revision >= 0
        ? Math.floor(raw.revision)
        : undefined,
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
        ? Math.round(raw.updatedAt)
        : undefined,
    previousKeys: Array.isArray(raw.previousKeys)
      ? Array.from(
          new Set(
            raw.previousKeys.filter(
              (key): key is string => typeof key === 'string' && isHex64(key),
            ),
          ),
        )
          .slice(0, 3)
          .map((key) => key.toLowerCase())
      : undefined,
    memberProfiles: Object.keys(memberProfiles).length ? memberProfiles : undefined,
  };
}

function validMessage(value: unknown, chatId: string): Message | null {
  if (!value || typeof value !== 'object') return null;
  const m = value as Record<string, unknown>;
  if (typeof m.id !== 'string' || !m.id) return null;
  if (typeof m.text !== 'string') return null;
  if (typeof m.ts !== 'number' || !Number.isFinite(m.ts)) return null;
  if (m.dir !== 'in' && m.dir !== 'out') return null;
  const status =
    m.status === 'sending' ||
    m.status === 'sent' ||
    m.status === 'delivered' ||
    m.status === 'read' ||
    m.status === 'failed'
      ? m.status
      : m.dir === 'in'
        ? 'read'
        : 'sent';
  return {
    id: m.id,
    chatId,
    dir: m.dir,
    text: m.text.slice(0, 4096),
    ts: m.ts,
    status,
    replyTo: typeof m.replyTo === 'string' ? m.replyTo : undefined,
    authorPk: typeof m.authorPk === 'string' && isHex64(m.authorPk) ? m.authorPk.toLowerCase() : undefined,
    authorName: typeof m.authorName === 'string' ? m.authorName : undefined,
    authorColor: typeof m.authorColor === 'string' ? m.authorColor : undefined,
    authorAvatar: cleanAvatar(m.authorAvatar),
    attachment:
      m.attachment && typeof m.attachment === 'object'
        ? (m.attachment as AttachmentMeta)
        : undefined,
  };
}

export class Store {
  identity: Identity | null = null;
  contacts = new Map<string, Contact>();
  messages = new Map<string, Message[]>();
  unread = new Map<string, number>();
  drafts = new Map<string, string>();
  settings: Settings = { ...DEFAULT_SETTINGS, relays: [...DEFAULT_RELAYS] };
  storageHealthy = true;
  /** When false, saveIdentity() never writes the secret key (2FA vault owns it). */
  persistSecret = true;
  private deletedChats = new Map<string, number>();
  private clearedChats = new Map<string, number>();
  private deletedMessages = new Map<string, Map<string, number>>();
  private leftGroups = new Map<string, number>();

  load(): void {
    this.loadIdentity();
    this.loadSettings();
    this.loadContacts();
    this.loadTombstones();
    this.loadUnread();
    this.loadDrafts();
    for (const pk of this.contacts.keys()) this.loadMessages(pk);
  }

  private loadIdentity(): void {
    const raw = loadJSON<Identity | null>('identity', null);
    if (!raw || typeof raw !== 'object') return;
    const name = cleanName(raw.name, 'Я');
    const color = normalizeColor(raw.color);
    const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : Date.now();
    if (typeof raw.sk === 'string' && isHex64(raw.sk)) {
      try {
        const pk = publicKeyFromSecret(raw.sk);
        if (typeof raw.pk !== 'string' || raw.pk.toLowerCase() !== pk) return;
        this.identity = {
          sk: raw.sk,
          pk,
          name,
          color,
          createdAt,
          avatar: cleanAvatar(raw.avatar),
          about: cleanAbout(raw.about),
          username: cleanUsername(raw.username),
        };
      } catch {
        this.identity = null;
      }
      return;
    }
    // Protected profiles keep the public metadata but never the secret key.
    if (typeof raw.pk === 'string' && isHex64(raw.pk)) {
      this.identity = {
        sk: '',
        pk: raw.pk.toLowerCase(),
        name,
        color,
        createdAt,
        avatar: cleanAvatar(raw.avatar),
        about: cleanAbout(raw.about),
        username: cleanUsername(raw.username),
      };
    }
  }

  hasSecret(): boolean {
    return Boolean(this.identity?.sk && isHex64(this.identity.sk));
  }

  private loadSettings(): void {
    const loaded = loadJSON<unknown>('settings', {});
    const raw =
      loaded && typeof loaded === 'object' && !Array.isArray(loaded)
        ? (loaded as Record<string, unknown>)
        : {};
    const theme: ThemeMode =
      raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'system' ? raw.theme : 'system';
    const accent: AccentId =
      typeof raw.accent === 'string' && raw.accent in ACCENT_PALETTES
        ? (raw.accent as AccentId)
        : 'indigo';
    const fontSize: FontSize =
      raw.fontSize === 'small' || raw.fontSize === 'large' ? raw.fontSize : 'normal';
    const density: Density = raw.density === 'compact' ? 'compact' : 'cozy';
    const wallpaper: Wallpaper =
      raw.wallpaper === 'plain' || raw.wallpaper === 'dots' ? raw.wallpaper : 'aurora';
    this.settings = {
      theme,
      accent,
      fontSize,
      density,
      wallpaper,
      sound: typeof raw.sound === 'boolean' ? raw.sound : true,
      notifications: typeof raw.notifications === 'boolean' ? raw.notifications : false,
      messagePreviews: typeof raw.messagePreviews === 'boolean' ? raw.messagePreviews : true,
      readReceipts: typeof raw.readReceipts === 'boolean' ? raw.readReceipts : true,
      typingIndicator: typeof raw.typingIndicator === 'boolean' ? raw.typingIndicator : true,
      presence: typeof raw.presence === 'boolean' ? raw.presence : true,
      deviceSync: typeof raw.deviceSync === 'boolean' ? raw.deviceSync : true,
      blossomServer:
        typeof raw.blossomServer === 'string' && /^https?:\/\/[^\s]+$/i.test(raw.blossomServer)
          ? raw.blossomServer.trim().replace(/\/+$/, '').slice(0, 300)
          : DEFAULT_SETTINGS.blossomServer,
      turnUrl:
        typeof raw.turnUrl === 'string' && /^turns?:[^\s]+$/i.test(raw.turnUrl.trim())
          ? raw.turnUrl.trim().slice(0, 300)
          : '',
      turnUsername: typeof raw.turnUsername === 'string' ? raw.turnUsername.slice(0, 200) : '',
      turnCredential: typeof raw.turnCredential === 'string' ? raw.turnCredential.slice(0, 200) : '',
      relays: sanitizeRelays(raw.relays),
    };
  }

  private loadContacts(): void {
    const raw = loadJSON<unknown[]>('contacts', []);
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const c = item as Record<string, unknown>;
      if (typeof c.pk !== 'string') continue;
      if (c.pk.startsWith('g:')) {
        const group = validGroup(c.group);
        if (!group || c.pk !== `g:${group.id}`) continue;
        this.contacts.set(c.pk, {
          pk: c.pk,
          name: group.name,
          color: group.color,
          addedAt: group.createdAt,
          avatar: group.avatar,
          group,
        });
        continue;
      }
      if (!isHex64(c.pk)) continue;
      const key = c.pk.toLowerCase();
      this.contacts.set(key, {
        pk: key,
        name: cleanName(c.name, shortKey(key)),
        color: normalizeColor(typeof c.color === 'string' ? c.color : undefined),
        addedAt: typeof c.addedAt === 'number' ? c.addedAt : Date.now(),
        lastSeen:
          typeof c.lastSeen === 'number' && Number.isFinite(c.lastSeen) ? c.lastSeen : undefined,
        avatar: cleanAvatar(c.avatar),
        about: cleanAbout(c.about),
        username: cleanUsername(c.username),
        profileUpdatedAt:
          typeof c.profileUpdatedAt === 'number' && Number.isFinite(c.profileUpdatedAt)
            ? c.profileUpdatedAt
            : undefined,
      });
    }
  }

  private loadTombstones(): void {
    const raw = loadJSON<Record<string, unknown> | null>('tombstones', null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const readMap = (value: unknown): Map<string, number> => {
      const out = new Map<string, number>();
      if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
      for (const [key, ts] of Object.entries(value)) {
        if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) out.set(key, ts);
      }
      return out;
    };
    this.deletedChats = readMap(raw.deletedChats);
    this.clearedChats = readMap(raw.clearedChats);
    this.leftGroups = readMap(raw.leftGroups);
    if (raw.deletedMessages && typeof raw.deletedMessages === 'object' && !Array.isArray(raw.deletedMessages)) {
      for (const [chatId, value] of Object.entries(raw.deletedMessages)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const ids = new Map<string, number>();
        for (const [id, ts] of Object.entries(value)) {
          if (typeof id === 'string' && typeof ts === 'number' && Number.isFinite(ts)) {
            ids.set(id, ts);
          }
        }
        if (ids.size) this.deletedMessages.set(chatId, ids);
      }
    }
  }

  private saveTombstones(): void {
    const deletedMessages: Record<string, Record<string, number>> = {};
    for (const [chatId, ids] of this.deletedMessages) {
      deletedMessages[chatId] = Object.fromEntries(ids);
    }
    saveJSON('tombstones', {
      deletedChats: Object.fromEntries(this.deletedChats),
      clearedChats: Object.fromEntries(this.clearedChats),
      deletedMessages,
      leftGroups: Object.fromEntries(this.leftGroups),
    });
  }

  markChatDeleted(chatId: string): void {
    this.deletedChats.set(chatId, Date.now());
    if (this.deletedChats.size > 500) {
      const oldest = this.deletedChats.keys().next().value;
      if (typeof oldest === 'string') this.deletedChats.delete(oldest);
    }
    this.saveTombstones();
  }

  markGroupLeft(groupId: string): void {
    this.leftGroups.set(groupId, Date.now());
    if (this.leftGroups.size > 200) {
      const oldest = this.leftGroups.keys().next().value;
      if (typeof oldest === 'string') this.leftGroups.delete(oldest);
    }
    this.saveTombstones();
  }

  isGroupInviteBlocked(groupId: string, eventTs: number): boolean {
    const leftAt = this.leftGroups.get(groupId) ?? 0;
    return leftAt > 0 && eventTs <= leftAt;
  }

  isChatReplayBlocked(chatId: string, eventTs: number): boolean {
    const deletedAt = this.deletedChats.get(chatId) ?? 0;
    const clearedAt = this.clearedChats.get(chatId) ?? 0;
    // Incoming event timestamps have one-second resolution. Allow the same
    // wall-clock second as the deletion; otherwise a fresh message sent right
    // after clearing would be silently lost forever.
    const deletedCutoff = deletedAt > 0 ? Math.floor(deletedAt / 1000) * 1000 : 0;
    const clearedCutoff = clearedAt > 0 ? Math.floor(clearedAt / 1000) * 1000 : 0;
    return (
      (deletedCutoff > 0 && eventTs < deletedCutoff) ||
      (clearedCutoff > 0 && eventTs < clearedCutoff)
    );
  }

  isMessageReplayBlocked(chatId: string, messageId: string): boolean {
    return this.deletedMessages.get(chatId)?.has(messageId) ?? false;
  }

  markMessageDeleted(chatId: string, id: string, persist = true): void {
    let ids = this.deletedMessages.get(chatId);
    if (!ids) {
      ids = new Map();
      this.deletedMessages.set(chatId, ids);
    }
    ids.set(id, Date.now());
    if (ids.size > 5000) {
      const oldest = ids.keys().next().value;
      if (typeof oldest === 'string') ids.delete(oldest);
    }
    if (persist) this.saveTombstones();
  }

  private loadUnread(): void {
    const loaded = loadJSON<unknown>('unread', {});
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) return;
    const raw = loaded as Record<string, unknown>;
    for (const [pk, count] of Object.entries(raw)) {
      if (!this.contacts.has(pk)) continue;
      if (typeof count === 'number' && count > 0) this.unread.set(pk, Math.floor(count));
    }
  }

  private loadDrafts(): void {
    const loaded = loadJSON<unknown>('drafts', {});
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) return;
    const raw = loaded as Record<string, unknown>;
    for (const [pk, text] of Object.entries(raw)) {
      if (!this.contacts.has(pk)) continue;
      if (typeof text === 'string' && text) this.drafts.set(pk, text.slice(0, 4096));
    }
  }

  private loadMessages(chatId: string): void {
    const raw = loadJSON<unknown[]>(`msgs.${chatId}`, []);
    if (!Array.isArray(raw)) return;
    const list: Message[] = [];
    for (const item of raw) {
      const msg = validMessage(item, chatId);
      if (msg) list.push(msg);
    }
    list.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
    this.messages.set(chatId, list.slice(-MAX_MESSAGES_PER_CHAT));
  }

  saveIdentity(): boolean {
    if (!this.identity) return false;
    return saveJSON('identity', this.persistSecret ? this.identity : { ...this.identity, sk: '' });
  }

  createIdentity(name: string, color: string): Identity {
    const keys = generateKeyPair();
    const identity: Identity = {
      sk: keys.sk,
      pk: keys.pk,
      name: cleanName(name, 'Я'),
      color: normalizeColor(color),
      createdAt: Date.now(),
    };
    this.identity = identity;
    this.saveIdentity();
    return identity;
  }

  importIdentity(sk: string, name: string, color: string): Identity | null {
    if (!isHex64(sk)) return null;
    try {
      const pk = publicKeyFromSecret(sk);
      const identity: Identity = {
        sk,
        pk,
        name: cleanName(name, 'Я'),
        color: normalizeColor(color),
        createdAt: Date.now(),
      };
      this.identity = identity;
      this.saveIdentity();
      return identity;
    } catch {
      return null;
    }
  }

  updateIdentity(patch: Partial<Pick<Identity, 'name' | 'color' | 'avatar' | 'about' | 'username'>>): void {
    if (!this.identity) return;
    if (typeof patch.name === 'string') this.identity.name = cleanName(patch.name, this.identity.name);
    if (typeof patch.color === 'string') this.identity.color = normalizeColor(patch.color);
    if (patch.avatar !== undefined) {
      this.identity.avatar = cleanAvatar(patch.avatar);
    }
    if (patch.about !== undefined) {
      this.identity.about = cleanAbout(patch.about);
    }
    if (patch.username !== undefined) {
      this.identity.username = cleanUsername(patch.username);
    }
    this.saveIdentity();
  }

  updateContactProfile(
    pk: string,
    patch: { name?: string; color?: string; avatar?: string; about?: string; username?: string },
  ): boolean {
    const contact = this.contacts.get(pk);
    if (!contact || contact.group) return false;
    let changed = false;
    if (patch.name) {
      const name = cleanName(patch.name, contact.name);
      if (name !== contact.name) {
        contact.name = name;
        changed = true;
      }
    }
    if (patch.color) {
      const color = normalizeColor(patch.color);
      if (color !== contact.color) {
        contact.color = color;
        changed = true;
      }
    }
    if (patch.avatar !== undefined) {
      const avatar = cleanAvatar(patch.avatar);
      if (avatar !== contact.avatar) {
        if (avatar) contact.avatar = avatar;
        else delete contact.avatar;
        changed = true;
      }
    }
    if (patch.about !== undefined) {
      const about = cleanAbout(patch.about);
      if (about !== contact.about) {
        if (about) contact.about = about;
        else delete contact.about;
        changed = true;
      }
    }
    if (patch.username !== undefined) {
      const username = cleanUsername(patch.username);
      if (username !== contact.username) {
        if (username) contact.username = username;
        else delete contact.username;
        changed = true;
      }
    }
    if (changed) this.saveContacts();
    return changed;
  }

  saveSettings(): void {
    saveJSON('settings', this.settings);
  }

  setSettings(patch: Partial<Settings>): void {
    if (patch.theme) this.settings.theme = patch.theme;
    if (patch.accent && patch.accent in ACCENT_PALETTES) this.settings.accent = patch.accent;
    if (patch.fontSize) this.settings.fontSize = patch.fontSize;
    if (patch.density) this.settings.density = patch.density;
    if (patch.wallpaper) this.settings.wallpaper = patch.wallpaper;
    if (typeof patch.sound === 'boolean') this.settings.sound = patch.sound;
    if (typeof patch.notifications === 'boolean') this.settings.notifications = patch.notifications;
    if (typeof patch.messagePreviews === 'boolean') this.settings.messagePreviews = patch.messagePreviews;
    if (typeof patch.readReceipts === 'boolean') this.settings.readReceipts = patch.readReceipts;
    if (typeof patch.typingIndicator === 'boolean') this.settings.typingIndicator = patch.typingIndicator;
    if (typeof patch.presence === 'boolean') this.settings.presence = patch.presence;
    if (typeof patch.deviceSync === 'boolean') this.settings.deviceSync = patch.deviceSync;
    if (typeof patch.turnUrl === 'string') {
      const value = patch.turnUrl.trim().slice(0, 300);
      this.settings.turnUrl = /^turns?:[^\s]+$/i.test(value) ? value : '';
    }
    if (typeof patch.turnUsername === 'string') this.settings.turnUsername = patch.turnUsername.slice(0, 200);
    if (typeof patch.turnCredential === 'string') {
      this.settings.turnCredential = patch.turnCredential.slice(0, 200);
    }
    if (patch.relays) this.settings.relays = sanitizeRelays(patch.relays);
    this.saveSettings();
  }

  saveContacts(): void {
    saveJSON('contacts', Array.from(this.contacts.values()));
  }

  addContact(pk: string, name: string, color: string): Contact {
    const key = pk.toLowerCase();
    const existing = this.contacts.get(key);
    if (existing) {
      if (name) existing.name = cleanName(name, existing.name);
      if (color) existing.color = normalizeColor(color);
      this.saveContacts();
      return existing;
    }
    const contact: Contact = {
      pk: key,
      name: cleanName(name, shortKey(key)),
      color: normalizeColor(color),
      addedAt: Date.now(),
    };
    this.contacts.set(key, contact);
    if (!this.messages.has(key)) this.messages.set(key, []);
    this.saveContacts();
    return contact;
  }

  addGroup(group: GroupInfo): Contact {
    const key = `g:${group.id}`;
    const contact: Contact = {
      pk: key,
      name: cleanName(group.name, 'Группа'),
      color: normalizeColor(group.color),
      addedAt: group.createdAt || Date.now(),
      avatar: group.avatar,
      group,
    };
    this.contacts.set(key, contact);
    if (!this.messages.has(key)) this.messages.set(key, []);
    this.saveContacts();
    return contact;
  }

  getGroup(groupId: string): Contact | undefined {
    return this.contacts.get(`g:${groupId}`);
  }

  updateGroupMemberProfile(groupId: string, pk: string, profile: MemberProfile): boolean {
    const group = this.getGroup(groupId)?.group;
    if (!group || !group.members.includes(pk)) return false;
    const previous = group.memberProfiles?.[pk] ?? {};
    if (
      profile.updatedAt !== undefined &&
      previous.updatedAt !== undefined &&
      profile.updatedAt <= previous.updatedAt
    ) {
      return false;
    }
    const name = profile.name !== undefined ? cleanName(profile.name, previous.name || '') : previous.name;
    const color =
      profile.color !== undefined
        ? normalizeColor(profile.color)
        : previous.color;
    const avatar =
      profile.avatar !== undefined ? cleanAvatar(profile.avatar) : previous.avatar;
    const updatedAt =
      profile.updatedAt !== undefined ? profile.updatedAt : previous.updatedAt;
    if (
      name === previous.name &&
      color === previous.color &&
      avatar === previous.avatar &&
      updatedAt === previous.updatedAt
    ) {
      return false;
    }
    group.memberProfiles = {
      ...(group.memberProfiles ?? {}),
      [pk]: { name: name || undefined, color, avatar, updatedAt },
    };
    this.saveContacts();
    return true;
  }

  updateMessageAuthors(chatId: string, pk: string, profile: MemberProfile): boolean {
    const list = this.messages.get(chatId);
    if (!list?.length) return false;
    let changed = false;
    for (const message of list) {
      if (message.authorPk !== pk) continue;
      if (profile.name && message.authorName !== profile.name) {
        message.authorName = profile.name;
        changed = true;
      }
      if (profile.color && message.authorColor !== profile.color) {
        message.authorColor = profile.color;
        changed = true;
      }
      if (profile.avatar !== undefined && message.authorAvatar !== profile.avatar) {
        message.authorAvatar = profile.avatar;
        changed = true;
      }
    }
    if (changed) this.persistMessages(chatId);
    return changed;
  }

  removeContact(pk: string): void {
    const contact = this.contacts.get(pk);
    if (contact?.group) this.markGroupLeft(contact.group.id);
    else this.markChatDeleted(pk);
    for (const message of this.messages.get(pk) ?? []) {
      this.markMessageDeleted(pk, message.id, false);
      if (message.attachment) void deleteMedia(message.attachment.id);
    }
    this.saveTombstones();
    this.contacts.delete(pk);
    this.messages.delete(pk);
    this.unread.delete(pk);
    this.drafts.delete(pk);
    removeStored(`msgs.${pk}`);
    this.saveContacts();
    this.saveUnread();
    this.saveDrafts();
  }

  getContact(pk: string): Contact | undefined {
    return this.contacts.get(pk);
  }

  touchContactSeen(pk: string, ts: number): void {
    const contact = this.contacts.get(pk);
    if (!contact) return;
    if (!contact.lastSeen || ts > contact.lastSeen) contact.lastSeen = ts;
  }

  private persistMessages(chatId: string): void {
    const list = this.messages.get(chatId) ?? [];
    let ok = saveJSON(`msgs.${chatId}`, list);
    if (!ok && list.length > 50) {
      const trimmed = list.slice(-Math.floor(list.length * 0.6));
      this.messages.set(chatId, trimmed);
      ok = saveJSON(`msgs.${chatId}`, trimmed);
    }
    if (!ok) this.storageHealthy = false;
  }

  addMessage(message: Message): boolean {
    const list = this.messages.get(message.chatId) ?? [];
    if (list.some((m) => m.id === message.id)) return false;
    let index = list.length;
    while (
      index > 0 &&
      (list[index - 1].ts > message.ts ||
        (list[index - 1].ts === message.ts &&
          list[index - 1].id.localeCompare(message.id) > 0))
    ) {
      index--;
    }
    list.splice(index, 0, message);
    if (list.length > MAX_MESSAGES_PER_CHAT) {
      list.splice(0, list.length - MAX_MESSAGES_PER_CHAT);
    }
    this.messages.set(message.chatId, list);
    this.persistMessages(message.chatId);
    return true;
  }

  hasMessage(chatId: string, id: string): boolean {
    return (this.messages.get(chatId) ?? []).some((m) => m.id === id);
  }

  getMessage(chatId: string, id: string): Message | undefined {
    return (this.messages.get(chatId) ?? []).find((m) => m.id === id);
  }

  getMessages(chatId: string): Message[] {
    return this.messages.get(chatId) ?? [];
  }

  getLastMessage(chatId: string): Message | undefined {
    const list = this.messages.get(chatId);
    return list && list.length ? list[list.length - 1] : undefined;
  }

  setMessageStatus(chatId: string, id: string, status: MessageStatus): boolean {
    const list = this.messages.get(chatId);
    if (!list) return false;
    const msg = list.find((m) => m.id === id);
    if (!msg) return false;
    if (STATUS_RANK[status] < STATUS_RANK[msg.status]) return false;
    if (msg.status === status) return false;
    msg.status = status;
    this.persistMessages(chatId);
    return true;
  }

  setMessageStatusMany(chatId: string, ids: string[], status: MessageStatus): boolean {
    let changed = false;
    const list = this.messages.get(chatId);
    if (!list) return false;
    for (const msg of list) {
      if (!ids.includes(msg.id)) continue;
      if (STATUS_RANK[status] >= STATUS_RANK[msg.status] && msg.status !== status) {
        msg.status = status;
        changed = true;
      }
    }
    if (changed) this.persistMessages(chatId);
    return changed;
  }

  deleteMessages(chatId: string, ids: string[]): boolean {
    const set = new Set(ids);
    // Record tombstones even if the message has not arrived yet: a delete
    // event can be delivered before the corresponding message from backlog.
    for (const id of set) this.markMessageDeleted(chatId, id, false);
    this.saveTombstones();
    const list = this.messages.get(chatId);
    if (!list) return false;
    const filtered = list.filter((m) => !set.has(m.id));
    if (filtered.length === list.length) return false;
    for (const message of list) {
      if (set.has(message.id) && message.attachment) void deleteMedia(message.attachment.id);
    }
    this.messages.set(chatId, filtered);
    this.persistMessages(chatId);
    return true;
  }

  clearMessages(chatId: string): void {
    for (const message of this.messages.get(chatId) ?? []) {
      this.markMessageDeleted(chatId, message.id, false);
      if (message.attachment) void deleteMedia(message.attachment.id);
    }
    this.clearedChats.set(chatId, Date.now());
    this.saveTombstones();
    this.messages.set(chatId, []);
    this.persistMessages(chatId);
    this.unread.set(chatId, 0);
    this.saveUnread();
  }

  incrementUnread(chatId: string): number {
    const next = (this.unread.get(chatId) ?? 0) + 1;
    this.unread.set(chatId, next);
    this.saveUnread();
    return next;
  }

  markRead(chatId: string): void {
    if ((this.unread.get(chatId) ?? 0) === 0) return;
    this.unread.set(chatId, 0);
    this.saveUnread();
  }

  getUnread(chatId: string): number {
    return this.unread.get(chatId) ?? 0;
  }

  getTotalUnread(): number {
    let total = 0;
    for (const value of this.unread.values()) total += value;
    return total;
  }

  saveUnread(): void {
    const obj: Record<string, number> = {};
    for (const [pk, count] of this.unread) if (count > 0) obj[pk] = count;
    saveJSON('unread', obj);
  }

  setDraft(chatId: string, text: string): void {
    if (text) this.drafts.set(chatId, text);
    else this.drafts.delete(chatId);
  }

  saveDrafts(): void {
    const obj: Record<string, string> = {};
    for (const [pk, text] of this.drafts) if (text) obj[pk] = text;
    saveJSON('drafts', obj);
  }

  getDraft(chatId: string): string {
    return this.drafts.get(chatId) ?? '';
  }

  chatList(): Contact[] {
    return Array.from(this.contacts.values()).sort((a, b) => {
      const la = this.getLastMessage(a.pk)?.ts ?? a.addedAt;
      const lb = this.getLastMessage(b.pk)?.ts ?? b.addedAt;
      if (lb !== la) return lb - la;
      return a.name.localeCompare(b.name, 'ru');
    });
  }

  resetAll(): void {
    try {
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith(STORAGE_PREFIX)) keys.push(key);
      }
      for (const key of keys) localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
    this.identity = null;
    this.contacts.clear();
    this.messages.clear();
    this.unread.clear();
    this.drafts.clear();
    this.deletedChats.clear();
    this.clearedChats.clear();
    this.deletedMessages.clear();
    this.leftGroups.clear();
    this.settings = { ...DEFAULT_SETTINGS, relays: [...DEFAULT_RELAYS] };
  }
}
