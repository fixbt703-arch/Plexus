import type {
  AccentId,
  AttachmentMeta,
  Contact,
  Density,
  GroupInfo,
  FontSize,
  Identity,
  Message,
  MessageStatus,
  Settings,
  ThemeMode,
  Wallpaper,
} from '../types';
import { generateKeyPair, publicKeyFromSecret } from './crypto';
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
  return {
    id: raw.id.toLowerCase(),
    name: cleanName(raw.name, 'Группа'),
    color: normalizeColor(typeof raw.color === 'string' ? raw.color : undefined),
    key: raw.key.toLowerCase(),
    members: Array.from(new Set(members.map((pk) => pk.toLowerCase()))),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    createdBy: typeof raw.createdBy === 'string' && isHex64(raw.createdBy) ? raw.createdBy : '',
    description: cleanAbout(raw.description),
    avatar: cleanAvatar(raw.avatar),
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
    authorName: typeof m.authorName === 'string' ? m.authorName : undefined,
    authorColor: typeof m.authorColor === 'string' ? m.authorColor : undefined,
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

  load(): void {
    this.loadIdentity();
    this.loadSettings();
    this.loadContacts();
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
        if (typeof raw.pk !== 'string' || raw.pk !== pk) return;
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
    const raw = loadJSON<Record<string, unknown>>('settings', {});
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
      this.contacts.set(c.pk, {
        pk: c.pk.toLowerCase(),
        name: cleanName(c.name, shortKey(c.pk)),
        color: normalizeColor(typeof c.color === 'string' ? c.color : undefined),
        addedAt: typeof c.addedAt === 'number' ? c.addedAt : Date.now(),
        lastSeen: typeof c.lastSeen === 'number' ? c.lastSeen : undefined,
        avatar: cleanAvatar(c.avatar),
        about: cleanAbout(c.about),
        username: cleanUsername(c.username),
      });
    }
  }

  private loadUnread(): void {
    const raw = loadJSON<Record<string, unknown>>('unread', {});
    for (const [pk, count] of Object.entries(raw)) {
      if (!this.contacts.has(pk)) continue;
      if (typeof count === 'number' && count > 0) this.unread.set(pk, Math.floor(count));
    }
  }

  private loadDrafts(): void {
    const raw = loadJSON<Record<string, unknown>>('drafts', {});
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

  saveIdentity(): void {
    if (!this.identity) return;
    saveJSON('identity', this.persistSecret ? this.identity : { ...this.identity, sk: '' });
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
    const avatar = cleanAvatar(patch.avatar);
    if (avatar !== contact.avatar) {
      if (avatar) contact.avatar = avatar;
      else delete contact.avatar;
      changed = true;
    }
    const about = cleanAbout(patch.about);
    if (about !== contact.about) {
      if (about) contact.about = about;
      else delete contact.about;
      changed = true;
    }
    const username = cleanUsername(patch.username);
    if (username !== contact.username) {
      if (username) contact.username = username;
      else delete contact.username;
      changed = true;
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

  removeContact(pk: string): void {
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
    while (index > 0 && list[index - 1].ts > message.ts) index--;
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
    const list = this.messages.get(chatId);
    if (!list) return false;
    const set = new Set(ids);
    const filtered = list.filter((m) => !set.has(m.id));
    if (filtered.length === list.length) return false;
    this.messages.set(chatId, filtered);
    this.persistMessages(chatId);
    return true;
  }

  clearMessages(chatId: string): void {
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
    this.settings = { ...DEFAULT_SETTINGS, relays: [...DEFAULT_RELAYS] };
  }
}
