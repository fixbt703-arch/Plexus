import type { Event } from 'nostr-tools/pure';
import type {
  AppUpdate,
  ConnectionSnapshot,
  Contact,
  AttachmentMeta,
  GroupInfo,
  IncomingNotice,
  Message,
  MessageStatus,
  Settings,
} from '../types';
import { decryptFrom } from './crypto';
import { makeInvite, parseInvite, type InviteInfo } from './invite';
import {
  KIND_CALL,
  KIND_DM,
  KIND_PRESENCE,
  KIND_SYNC,
  KIND_USERNAME,
  USERNAME_D_PREFIX,
  KIND_TYPING,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_CHUNKS,
  MAX_MESSAGE_LENGTH,
  MEDIA_CHUNK_SIZE,
  SYNC_D_TAG,
  buildAckEvent,
  buildChunkEvent,
  buildDeleteEvent,
  buildEvent,
  buildMessageEvent,
  buildPresenceEvent,
  buildGroupEvent,
  buildGroupInviteEvent,
  buildSelfCopyEvent,
  buildSyncEvent,
  buildTypingEvent,
  buildUsernameEvent,
  parseGroupPayload,
  parseUsernameRecord,
  parseWire,
  type GroupMessageWire,
  type WireGroupInvite,
  type WireGroupUpdate,
  type AckState,
  type Wire,
  type WireCall,
  type WireChunk,
  type WireMessage,
  type WireProfile,
  type WireSelf,
  type WireSync,
  type UsernameLookup,
} from './protocol';
import { RelayPool, type NostrFilter } from './relay';
import { ACCENT_PALETTES, Store } from './store';
import { createGroupId, createGroupKey, decryptGroupPayload, encryptGroupPayload } from './group';
import { base64ToBytes, bytesToBase64, putChunk, storeBlob } from './media';
import { CallManager, type CallSnapshot } from './calls';
import { GroupCallManager, type GroupCallSnapshot } from './groupCall';
import { loadJSON, saveJSON, shortKey, throttle, uid } from './utils';

const PRESENCE_INTERVAL = 25_000;
const PRESENCE_FRESH_MS = 70_000;
const TYPING_TTL_MS = 5000;
const ACK_FLUSH_MS = 450;
const MAX_CONTACTS_PRESENCE = 60;
const SYNC_INTERVAL = 25_000;
const SYNC_BOOT_DELAY = 3200;
const SYNC_DEBOUNCE = 1400;

interface MessengerOptions {
  onUpdate?: (update: AppUpdate) => void;
  onIncoming?: (notice: IncomingNotice) => void;
  onCall?: (snapshot: CallSnapshot | null) => void;
  onGroupCall?: (snapshot: GroupCallSnapshot | null) => void;
}

export class Messenger {
  readonly store: Store;
  private options: MessengerOptions;
  private pool: RelayPool | null = null;
  private calls: CallManager | null = null;
  private groupCalls: GroupCallManager | null = null;
  private activeChat: string | null = null;
  private visible = true;
  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  private typingSentAt = new Map<string, number>();
  private typingUntil = new Map<string, number>();
  private ackQueue = new Map<string, Map<string, AckState>>();
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private lastConnected = 0;
  private saveSeenThrottled = throttle(() => this.store.saveContacts(), 60_000);
  private disposed = false;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private syncLoop: ReturnType<typeof setInterval> | null = null;
  private syncUpdatedAt = 0;
  private syncHash = '';
  private syncBootAt = 0;
  private pendingGroupEvents = new Map<string, Event[]>();

  constructor(store: Store, options: MessengerOptions = {}) {
    this.store = store;
    this.options = options;
    this.visible = typeof document === 'undefined' ? true : !document.hidden;
  }

  start(): void {
    const identity = this.store.identity;
    if (!identity || this.pool) return;
    const pk = identity.pk;
    this.syncUpdatedAt = loadJSON<number>('sync.updatedAt', 0);
    this.syncBootAt = Date.now();
    const filters: NostrFilter[] = [
      { kinds: [KIND_DM], '#p': [pk], limit: 400 },
      {
        kinds: [KIND_DM, KIND_CALL, KIND_PRESENCE, KIND_TYPING],
        '#p': [pk],
        since: Math.floor(Date.now() / 1000),
      },
      { kinds: [KIND_SYNC], authors: [pk], '#d': [SYNC_D_TAG], limit: 1 },
    ];
    this.pool = new RelayPool({
      urls: this.store.settings.relays,
      filters,
      onEvent: (event) => this.handleEvent(event),
      onStatus: () => this.handleNetworkStatus(),
    });
    this.pool.start();
    this.calls = new CallManager({
      send: (peer, wire) => this.sendCallWire(peer, wire),
      iceServers: () => this.iceServers(),
      onUpdate: (snapshot) => this.options.onCall?.(snapshot),
    });
    this.calls.setIdentity(identity);
    this.groupCalls = new GroupCallManager({
      send: (peer, wire) => this.sendCallWire(peer, wire),
      iceServers: () => this.iceServers(),
      onUpdate: (snapshot) => this.options.onGroupCall?.(snapshot),
    });
    this.groupCalls.setIdentity(identity);
    this.startPresenceLoop();
    this.startSyncLoop();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibility);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleOnline);
    }
    this.announcePresence();
    this.emit({ type: 'connection' });
  }

  shutdown(): void {
    this.disposed = true;
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    this.presenceTimer = null;
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    if (this.syncLoop) clearInterval(this.syncLoop);
    this.syncLoop = null;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibility);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleOnline);
    }
    this.calls?.dispose();
    this.calls = null;
    this.groupCalls?.dispose();
    this.groupCalls = null;
    this.pool?.stop();
    this.pool = null;
  }

  restartNetwork(relays: string[]): void {
    this.store.setSettings({ relays });
    // setSettings sanitizes the list (and falls back to defaults if it is empty),
    // so always give the connection pool the effective list.
    const effective = this.store.settings.relays;
    if (!this.pool) {
      this.start();
    } else {
      this.pool.setUrls(effective);
    }
    this.emit({ type: 'network' });
    this.emit({ type: 'connection' });
  }

  getConnection(): ConnectionSnapshot {
    if (!this.pool) {
      return {
        total: this.store.settings.relays.length,
        connected: 0,
        connecting: 0,
        relays: this.store.settings.relays.map((url) => ({ url, state: 'closed' as const })),
      };
    }
    return this.pool.snapshot();
  }

  getInvite(): string {
    if (!this.store.identity) return '';
    return makeInvite(this.store.identity);
  }

  addContactFromInvite(info: InviteInfo): { contact?: Contact; error?: string } {
    const identity = this.store.identity;
    if (!identity) return { error: 'Нет профиля' };
    if (info.pk === identity.pk) return { error: 'Это ваш собственный код' };
    const contact = this.store.addContact(info.pk, info.name || 'Друг', info.color);
    this.emit({ type: 'contacts' });
    this.sendPresence(contact.pk);
    this.sendProfile(contact.pk);
    this.scheduleSync();
    return { contact };
  }

  addContactByCode(raw: string): { contact?: Contact; error?: string } {
    const parsed = parseInvite(raw);
    if (!parsed) return { error: 'Не похоже на код приглашения Plexus' };
    return this.addContactFromInvite(parsed);
  }

  setActiveChat(chatId: string | null): void {
    this.activeChat = chatId;
    if (!chatId) return;
    this.sendPresence(chatId);
    if (this.visible) this.markChatRead(chatId);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) {
      if (this.activeChat) this.markChatRead(this.activeChat);
      this.announcePresence();
      this.retryFailed();
    }
  }

  isOnline(chatId: string): boolean {
    if (!this.store.settings.presence) return false;
    const contact = this.store.getContact(chatId);
    if (!contact?.lastSeen) return false;
    return Date.now() - contact.lastSeen < PRESENCE_FRESH_MS;
  }

  isTyping(chatId: string): boolean {
    const until = this.typingUntil.get(chatId);
    return Boolean(until && until > Date.now());
  }

  sendText(chatId: string, rawText: string, replyTo?: string): Message | null {
    const identity = this.store.identity;
    if (!identity) return null;
    const contact = this.store.getContact(chatId);
    if (!contact) return null;
    if (contact.group) return this.sendGroupText(contact, rawText, replyTo);
    const text = rawText.replace(/\r\n/g, '\n').trim();
    if (!text) return null;
    if (text.length > MAX_MESSAGE_LENGTH) return null;

    const message: Message = {
      id: uid(),
      chatId,
      dir: 'out',
      text,
      ts: Date.now(),
      status: 'sending',
      replyTo,
    };
    this.store.addMessage(message);
    this.emit({ type: 'messages', chatId });
    this.emit({ type: 'contacts' });
    void this.transmit(chatId, message);
    return message;
  }

  startCall(peer: string, media: 'audio' | 'video'): Promise<boolean> {
    const contact = this.store.getContact(peer);
    if (!contact) return Promise.resolve(false);
    if (contact.group) return this.startGroupCall(contact, media);
    if (this.groupCalls?.snapshot()) return Promise.resolve(false);
    return this.calls?.start(peer, media) ?? Promise.resolve(false);
  }

  startGroupCall(contact: Contact, media: 'audio' | 'video'): Promise<boolean> {
    const group = contact.group;
    if (!group || !this.groupCalls) return Promise.resolve(false);
    if (this.calls?.snapshot()) return Promise.resolve(false);
    const self = this.store.identity;
    const names = group.members.map((pk) => ({
      pk,
      name:
        pk === self?.pk
          ? self.name
          : this.store.getContact(pk)?.name || 'Участник',
    }));
    return this.groupCalls.start(group.id, group.name, group.members, names, media);
  }

  acceptGroupCall(): Promise<void> {
    return this.groupCalls?.accept() ?? Promise.resolve();
  }

  rejectGroupCall(): void {
    this.groupCalls?.reject();
  }

  leaveGroupCall(): void {
    this.groupCalls?.leave();
  }

  toggleGroupCallMute(): void {
    this.groupCalls?.toggleMute();
  }

  toggleGroupCallCamera(): void {
    this.groupCalls?.toggleCamera();
  }

  toggleGroupCallScreenShare(): Promise<void> {
    return this.groupCalls?.toggleScreenShare() ?? Promise.resolve();
  }

  getGroupCall(): GroupCallSnapshot | null {
    return this.groupCalls?.snapshot() ?? null;
  }

  private routeCallSignal(peer: string, wire: WireCall): void {
    if (wire.groupId) {
      const group = this.store.getGroup(wire.groupId)?.group;
      if (!group || !group.members.includes(peer)) return;
      if (this.calls?.snapshot()) {
        this.sendCallWire(peer, {
          v: 1,
          t: 'call',
          action: 'reject',
          callId: wire.callId,
          groupId: wire.groupId,
          reason: 'busy',
        });
        return;
      }
      const names = (wire.names ?? []).filter((item) => group.members.includes(item.pk));
      void this.groupCalls?.handleSignal(peer, {
        ...wire,
        groupName: group.name,
        members: group.members,
        names,
      });
      return;
    }
    if (wire.action === 'offer' && !this.store.getContact(peer)) return;
    if (this.groupCalls?.snapshot()) {
      this.sendCallWire(peer, {
        v: 1,
        t: 'call',
        action: 'reject',
        callId: wire.callId,
        reason: 'busy',
      });
      return;
    }
    void this.calls?.handleSignal(peer, wire);
  }

  acceptCall(): Promise<void> {
    return this.calls?.accept() ?? Promise.resolve();
  }

  rejectCall(): void {
    this.calls?.reject();
  }

  endCall(): void {
    this.calls?.hangup();
  }

  toggleCallMute(): void {
    this.calls?.toggleMute();
  }

  toggleCallCamera(): void {
    this.calls?.toggleCamera();
  }

  toggleScreenShare(): Promise<void> {
    return this.calls?.toggleScreenShare() ?? Promise.resolve();
  }

  getCall(): CallSnapshot | null {
    return this.calls?.snapshot() ?? null;
  }

  private iceServers(): RTCIceServer[] {
    const settings = this.store.settings;
    const servers: RTCIceServer[] = [
      { urls: ['stun:stun.l.google.com:19302', 'stun:global.stun.twilio.com:3478'] },
      {
        urls: [
          'turn:openrelay.metered.ca:80',
          'turn:openrelay.metered.ca:443',
          'turns:openrelay.metered.ca:443',
        ],
        username: 'openrelayproject',
        credential: 'openrelayproject',
      },
    ];
    if (settings.turnUrl) {
      servers.push({
        urls: settings.turnUrl,
        username: settings.turnUsername || undefined,
        credential: settings.turnCredential || undefined,
      });
    }
    return servers;
  }

  private sendCallWire(peer: string, wire: WireCall): void {
    const identity = this.store.identity;
    if (!identity || !this.pool) return;
    try {
      // Kind 4 is accepted by every relay; ephemeral call kinds are rejected by
      // some public relays, which made incoming calls silently disappear.
      const event = buildEvent(identity, peer, KIND_DM, wire);
      void this.pool.publish(event);
    } catch {
      /* call signaling is best-effort */
    }
  }

  createGroup(name: string, memberPks: string[], color = 'violet'): Contact | null {
    const identity = this.store.identity;
    if (!identity) return null;
    const title = name.replace(/\s+/g, ' ').trim().slice(0, 64);
    if (!title) return null;
    const members = Array.from(
      new Set(
        memberPks
          .filter((pk) => /^[0-9a-f]{64}$/i.test(pk))
          .map((pk) => pk.toLowerCase())
          .filter((pk) => pk !== identity.pk),
      ),
    ).slice(0, 50);
    if (!members.length) return null;
    const group: GroupInfo = {
      id: createGroupId(),
      name: title,
      color,
      key: createGroupKey(),
      members: [identity.pk, ...members],
      createdAt: Date.now(),
      createdBy: identity.pk,
    };
    const contact = this.store.addGroup(group);
    this.emit({ type: 'contacts' });
    for (const member of members) {
      try {
        const event = buildGroupInviteEvent(identity, member, group);
        void this.pool?.publish(event);
      } catch {
        /* ignore */
      }
    }
    return contact;
  }

  private sendGroupText(contact: Contact, rawText: string, replyTo?: string): Message | null {
    const group = contact.group;
    if (!group) return null;
    const text = rawText.replace(/\r\n/g, '\n').trim();
    if (!text || text.length > MAX_MESSAGE_LENGTH) return null;
    const message: Message = {
      id: uid(),
      chatId: contact.pk,
      dir: 'out',
      text,
      ts: Date.now(),
      status: 'sending',
      replyTo,
    };
    this.store.addMessage(message);
    this.emit({ type: 'messages', chatId: contact.pk });
    this.emit({ type: 'contacts' });
    void this.transmitGroup(contact, message);
    return message;
  }

  private async transmitGroup(contact: Contact, message: Message): Promise<void> {
    const identity = this.store.identity;
    const group = contact.group;
    if (!identity || !group) return;
    if (!this.pool) {
      this.store.setMessageStatus(contact.pk, message.id, 'failed');
      this.emit({ type: 'messages', chatId: contact.pk });
      return;
    }
    try {
      const payload: GroupMessageWire = {
        v: 1,
        t: 'gmsg',
        gid: group.id,
        id: message.id,
        text: message.text,
        ts: message.ts,
        reply: message.replyTo,
        sender: { pk: identity.pk, name: identity.name, color: identity.color },
      };
      const encrypted = await encryptGroupPayload(group.key, payload);
      const event = buildGroupEvent(
        identity,
        group.id,
        group.members.filter((pk) => pk !== identity.pk),
        encrypted,
      );
      const result = await this.pool.publish(event);
      if (this.disposed) return;
      this.store.setMessageStatus(contact.pk, message.id, result === 'ok' ? 'sent' : 'failed');
      this.emit({ type: 'messages', chatId: contact.pk });
    } catch {
      this.store.setMessageStatus(contact.pk, message.id, 'failed');
      this.emit({ type: 'messages', chatId: contact.pk });
    }
  }

  leaveGroup(chatId: string): void {
    const contact = this.store.getContact(chatId);
    if (!contact?.group) return;
    this.removeContact(chatId);
  }

  async sendAttachment(
    chatId: string,
    file: Blob,
    kind: AttachmentMeta['kind'],
    options: {
      name?: string;
      thumb?: string;
      width?: number;
      height?: number;
      duration?: number;
      caption?: string;
    } = {},
  ): Promise<Message | null> {
    const identity = this.store.identity;
    const contact = this.store.getContact(chatId);
    if (!identity || !contact || !this.pool) return null;
    if (contact.group) {
      return this.sendGroupAttachment(contact, file, kind, options);
    }
    if (!file.size || file.size > MAX_ATTACHMENT_BYTES) return null;
    const chunks = Math.ceil(file.size / MEDIA_CHUNK_SIZE);
    if (chunks < 1 || chunks > MAX_ATTACHMENT_CHUNKS) return null;
    const caption = (options.caption ?? '').replace(/\r\n/g, '\n').trim().slice(0, MAX_MESSAGE_LENGTH);
    const attachment: AttachmentMeta = {
      id: uid(),
      kind,
      name: (options.name || (file instanceof File ? file.name : '') || 'Файл').slice(0, 180),
      size: file.size,
      mime: file.type || 'application/octet-stream',
      chunks,
      thumb: options.thumb,
      width: options.width,
      height: options.height,
      duration: options.duration,
    };
    await storeBlob(attachment.id, file);
    const message: Message = {
      id: uid(),
      chatId,
      dir: 'out',
      text: caption,
      ts: Date.now(),
      status: 'sending',
      attachment,
    };
    this.store.addMessage(message);
    this.emit({ type: 'messages', chatId });
    this.emit({ type: 'contacts' });

    const wire: WireMessage = {
      v: 1,
      t: 'msg',
      id: message.id,
      text: caption,
      ts: message.ts,
      name: identity.name,
      color: identity.color,
      att: attachment,
    };
    let sent = false;
    try {
      const event = buildMessageEvent(identity, chatId, wire);
      sent = (await this.pool.publish(event)) === 'ok';
    } catch {
      sent = false;
    }
    if (!sent) {
      this.store.setMessageStatus(chatId, message.id, 'failed');
      this.emit({ type: 'messages', chatId });
      return message;
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    let next = 0;
    let chunkFailed = false;
    const worker = async (): Promise<void> => {
      while (next < chunks) {
        const index = next++;
        const chunk = bytes.subarray(index * MEDIA_CHUNK_SIZE, (index + 1) * MEDIA_CHUNK_SIZE);
        try {
          const event = buildChunkEvent(identity, chatId, {
            id: attachment.id,
            i: index,
            total: chunks,
            mime: attachment.mime,
            data: bytesToBase64(chunk),
          });
          const result = await this.pool?.publish(event);
          if (result !== 'ok') chunkFailed = true;
        } catch {
          chunkFailed = true;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, chunks) }, () => worker()));
    if (this.disposed) return message;
    this.store.setMessageStatus(chatId, message.id, chunkFailed ? 'failed' : 'sent');
    this.emit({ type: 'messages', chatId });
    return message;
  }

  private async sendGroupAttachment(
    contact: Contact,
    file: Blob,
    kind: AttachmentMeta['kind'],
    options: {
      name?: string;
      thumb?: string;
      width?: number;
      height?: number;
      duration?: number;
      caption?: string;
    },
  ): Promise<Message | null> {
    const identity = this.store.identity;
    const group = contact.group;
    const pool = this.pool;
    if (!identity || !group || !pool) return null;
    if (!file.size || file.size > MAX_ATTACHMENT_BYTES) return null;
    const chunks = Math.ceil(file.size / MEDIA_CHUNK_SIZE);
    if (chunks < 1 || chunks > MAX_ATTACHMENT_CHUNKS) return null;
    const caption = (options.caption ?? '').replace(/\r\n/g, '\n').trim().slice(0, MAX_MESSAGE_LENGTH);
    const attachment: AttachmentMeta = {
      id: uid(),
      kind,
      name: (options.name || (file instanceof File ? file.name : '') || 'Файл').slice(0, 180),
      size: file.size,
      mime: file.type || 'application/octet-stream',
      chunks,
      thumb: options.thumb,
      width: options.width,
      height: options.height,
      duration: options.duration,
    };
    await storeBlob(attachment.id, file);
    const message: Message = {
      id: uid(),
      chatId: contact.pk,
      dir: 'out',
      text: caption,
      ts: Date.now(),
      status: 'sending',
      attachment,
    };
    this.store.addMessage(message);
    this.emit({ type: 'messages', chatId: contact.pk });
    this.emit({ type: 'contacts' });

    const payload: GroupMessageWire = {
      v: 1,
      t: 'gmsg',
      gid: group.id,
      id: message.id,
      text: caption,
      ts: message.ts,
      att: attachment,
      sender: { pk: identity.pk, name: identity.name, color: identity.color },
    };
    try {
      const encrypted = await encryptGroupPayload(group.key, payload);
      const event = buildGroupEvent(
        identity,
        group.id,
        group.members.filter((pk) => pk !== identity.pk),
        encrypted,
      );
      const sent = (await pool.publish(event)) === 'ok';
      if (!sent) {
        this.store.setMessageStatus(contact.pk, message.id, 'failed');
        this.emit({ type: 'messages', chatId: contact.pk });
        return message;
      }
    } catch {
      this.store.setMessageStatus(contact.pk, message.id, 'failed');
      this.emit({ type: 'messages', chatId: contact.pk });
      return message;
    }

    const recipients = group.members.filter((pk) => pk !== identity.pk);
    const bytes = new Uint8Array(await file.arrayBuffer());
    let next = 0;
    let chunkFailed = false;
    const totalJobs = chunks * recipients.length;
    const worker = async (): Promise<void> => {
      while (next < totalJobs) {
        const job = next++;
        const index = Math.floor(job / Math.max(1, recipients.length));
        const peer = recipients[job % Math.max(1, recipients.length)];
        const chunk = bytes.subarray(index * MEDIA_CHUNK_SIZE, (index + 1) * MEDIA_CHUNK_SIZE);
        try {
          const event = buildChunkEvent(identity, peer, {
            id: attachment.id,
            i: index,
            total: chunks,
            mime: attachment.mime,
            data: bytesToBase64(chunk),
          });
          const result = await pool.publish(event);
          if (result !== 'ok') chunkFailed = true;
        } catch {
          chunkFailed = true;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(4, Math.max(1, totalJobs)) }, () => worker()),
    );
    if (this.disposed) return message;
    this.store.setMessageStatus(contact.pk, message.id, chunkFailed ? 'failed' : 'sent');
    this.emit({ type: 'messages', chatId: contact.pk });
    return message;
  }

  private async handleChunk(wire: WireChunk): Promise<void> {
    if (
      wire.total < 1 ||
      wire.total > MAX_ATTACHMENT_CHUNKS ||
      wire.i < 0 ||
      wire.i >= wire.total
    ) {
      return;
    }
    try {
      const bytes = base64ToBytes(wire.data);
      if (bytes.length > MEDIA_CHUNK_SIZE + 64) return;
      await putChunk(wire.id, wire.i, wire.total, wire.mime, bytes);
    } catch {
      /* ignore malformed chunk */
    }
  }

  retryMessage(chatId: string, id: string): void {
    const message = this.store.getMessage(chatId, id);
    if (!message || message.dir !== 'out' || message.attachment) return;
    if (this.store.getContact(chatId)?.group) return;
    if (message.status === 'read' || message.status === 'delivered') return;
    this.store.setMessageStatus(chatId, id, 'sending');
    this.emit({ type: 'messages', chatId });
    void this.transmit(chatId, message);
  }

  retryFailed(): void {
    const now = Date.now();
    for (const contact of this.store.contacts.values()) {
      if (contact.group) continue;
      for (const message of this.store.getMessages(contact.pk)) {
        if (message.dir !== 'out' || message.attachment) continue;
        const age = now - message.ts;
        const shouldRetry =
          (message.status === 'failed' && age > 1000) ||
          (message.status === 'sending' && age > 15_000);
        if (!shouldRetry) continue;
        this.store.setMessageStatus(contact.pk, message.id, 'sending');
        void this.transmit(contact.pk, message);
        this.emit({ type: 'messages', chatId: contact.pk });
      }
    }
  }

  deleteForEveryone(chatId: string, ids: string[]): void {
    if (!ids.length) return;
    if (this.store.deleteMessages(chatId, ids)) this.emit({ type: 'messages', chatId });
    if (this.store.getContact(chatId)?.group) return;
    const identity = this.store.identity;
    if (!identity || !this.pool) return;
    try {
      const event = buildDeleteEvent(identity, chatId, ids);
      void this.pool.publish(event);
    } catch {
      /* ignore */
    }
  }

  clearChat(chatId: string): void {
    this.store.clearMessages(chatId);
    this.emit({ type: 'messages', chatId });
    this.emit({ type: 'contacts' });
  }

  deleteLocal(chatId: string, ids: string[]): void {
    if (this.store.deleteMessages(chatId, ids)) {
      this.emit({ type: 'messages', chatId });
      this.emit({ type: 'contacts' });
    }
  }

  removeContact(chatId: string): void {
    if (this.activeChat === chatId) this.activeChat = null;
    this.typingUntil.delete(chatId);
    this.store.removeContact(chatId);
    this.emit({ type: 'contacts' });
    this.emit({ type: 'messages', chatId });
    this.scheduleSync();
  }

  sendTyping(chatId: string): void {
    if (!this.pool || !this.store.identity) return;
    if (this.store.getContact(chatId)?.group) return;
    if (!this.store.settings.typingIndicator) return;
    const last = this.typingSentAt.get(chatId) ?? 0;
    if (Date.now() - last < 2600) return;
    this.typingSentAt.set(chatId, Date.now());
    try {
      const event = buildTypingEvent(this.store.identity, chatId);
      void this.pool.publish(event);
    } catch {
      /* ignore */
    }
  }

  markChatRead(chatId: string): void {
    const unread = this.store.getUnread(chatId);
    const messages = this.store.getMessages(chatId);
    const incoming = messages.filter((m) => m.dir === 'in');
    if (unread > 0) {
      this.store.markRead(chatId);
      this.emit({ type: 'unread', chatId });
      this.emit({ type: 'contacts' });
    }
    if (this.store.getContact(chatId)?.group) return;
    if (!incoming.length || !this.store.settings.readReceipts) return;
    for (const message of incoming.slice(-100)) {
      this.queueAck(chatId, message.id, 'read');
    }
    this.scheduleAckFlush();
  }

  private async transmit(chatId: string, message: Message): Promise<void> {
    const identity = this.store.identity;
    if (!identity) return;
    if (!this.pool) {
      this.store.setMessageStatus(chatId, message.id, 'failed');
      this.emit({ type: 'messages', chatId });
      return;
    }
    const wire: WireMessage = {
      v: 1,
      t: 'msg',
      id: message.id,
      text: message.text,
      ts: message.ts,
      reply: message.replyTo,
      name: identity.name,
      color: identity.color,
    };
    let event;
    try {
      event = buildMessageEvent(identity, chatId, wire);
    } catch {
      this.store.setMessageStatus(chatId, message.id, 'failed');
      this.emit({ type: 'messages', chatId });
      return;
    }
    const result = await this.pool.publish(event);
    if (this.disposed) return;
    this.store.setMessageStatus(chatId, message.id, result === 'ok' ? 'sent' : 'failed');
    this.emit({ type: 'messages', chatId });
    if (result === 'ok' && this.store.settings.deviceSync) {
      void this.publishSelfCopy(chatId, message);
    }
  }

  private sendPresence(chatId: string): void {
    if (!this.pool || !this.store.identity || !this.store.settings.presence) return;
    try {
      const event = buildPresenceEvent(this.store.identity, chatId);
      void this.pool.publish(event);
    } catch {
      /* ignore */
    }
  }

  private announcePresence(): void {
    if (!this.visible || !this.store.settings.presence) return;
    let count = 0;
    for (const contact of this.store.contacts.values()) {
      if (contact.group) continue;
      if (count++ >= MAX_CONTACTS_PRESENCE) break;
      this.sendPresence(contact.pk);
    }
  }

  private startPresenceLoop(): void {
    if (this.presenceTimer) clearInterval(this.presenceTimer);
    this.presenceTimer = setInterval(() => {
      if (this.visible) this.announcePresence();
      this.emit({ type: 'presence', chatId: this.activeChat ?? '' });
    }, PRESENCE_INTERVAL);
  }

  private startSyncLoop(): void {
    if (this.syncLoop) clearInterval(this.syncLoop);
    this.syncLoop = setInterval(() => {
      if (this.pool && this.pool.getOpenCount() > 0) void this.publishSync();
    }, SYNC_INTERVAL);
  }

  /** Ask the sync loop to publish local contacts/settings soon. */
  scheduleSync(): void {
    if (!this.store.settings.deviceSync) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.publishSync();
    }, SYNC_DEBOUNCE);
  }

  private handleVisibility = (): void => {
    this.setVisible(!document.hidden);
  };

  private handleOnline = (): void => {
    this.retryFailed();
    this.announcePresence();
    this.scheduleSync();
  };

  private handleNetworkStatus(): void {
    const connected = this.pool?.getOpenCount() ?? 0;
    if (connected > 0 && this.lastConnected === 0) {
      this.retryFailed();
      this.announcePresence();
      this.scheduleSync();
      this.broadcastProfile();
      void this.publishUsername();
    }
    this.lastConnected = connected;
    this.emit({ type: 'connection' });
  }

  private handleEvent(event: Event): void {
    if (this.disposed) return;
    const identity = this.store.identity;
    if (!identity) return;
    if (event.pubkey === identity.pk) {
      const wire = this.decryptEvent(event);
      if (!wire) return;
      if (event.kind === KIND_SYNC && wire.t === 'sync') {
        this.applySync(wire);
      } else if (event.kind === KIND_DM && wire.t === 'self') {
        this.applySelfCopy(wire);
      }
      return;
    }

    if (event.kind === KIND_PRESENCE || event.kind === KIND_TYPING) {
      const wire = this.decryptEvent(event);
      if (!wire) return;
      if (wire.t === 'presence') {
        if (!this.store.getContact(event.pubkey)) return;
        this.store.touchContactSeen(event.pubkey, Date.now());
        this.saveSeenThrottled();
        this.emit({ type: 'presence', chatId: event.pubkey });
      } else if (wire.t === 'typing') {
        if (!this.store.getContact(event.pubkey)) return;
        this.store.touchContactSeen(event.pubkey, Date.now());
        this.saveSeenThrottled();
        this.typingUntil.set(event.pubkey, Date.now() + TYPING_TTL_MS);
        this.emit({ type: 'typing', chatId: event.pubkey });
        setTimeout(() => {
          this.emit({ type: 'typing', chatId: event.pubkey });
        }, TYPING_TTL_MS + 50);
      }
      return;
    }

    if (event.kind === KIND_CALL) {
      const wire = this.decryptEvent(event);
      if (!wire || wire.t !== 'call') return;
      if (
        (wire.action === 'invite' || wire.action === 'offer') &&
        Date.now() - event.created_at * 1000 > 120_000
      ) {
        return;
      }
      this.routeCallSignal(event.pubkey, wire);
      return;
    }

    if (event.kind !== KIND_DM) return;
    const groupTag = event.tags.find((tag) => tag[0] === 'g')?.[1];
    if (groupTag && /^[0-9a-f]{32}$/i.test(groupTag)) {
      const gid = groupTag.toLowerCase();
      if (!this.store.getGroup(gid)) {
        // The invite may still be in flight; keep the ciphertext briefly so a
        // fast first message is not lost.
        const queue = this.pendingGroupEvents.get(gid) ?? [];
        if (queue.length < 30) queue.push(event);
        this.pendingGroupEvents.set(gid, queue);
        window.setTimeout(() => this.pendingGroupEvents.delete(gid), 90_000);
        return;
      }
      void this.handleGroupEvent(event, gid);
      return;
    }
    const wire = this.decryptEvent(event);
    if (!wire) return;
    const peer = event.pubkey;

    if (wire.t === 'profile') {
      this.applyProfile(peer, wire);
      return;
    }
    if (wire.t === 'ginvite') {
      this.handleGroupInvite(wire, event);
      return;
    }
    if (wire.t === 'gupdate') {
      this.handleGroupUpdate(wire, event);
      return;
    }
    if (wire.t === 'call') {
      if (
        (wire.action === 'invite' || wire.action === 'offer') &&
        Date.now() - event.created_at * 1000 > 120_000
      ) {
        return;
      }
      this.routeCallSignal(peer, wire);
      return;
    }
    if (wire.t === 'chunk') {
      void this.handleChunk(wire);
      return;
    }
    if (wire.t === 'msg') {
      this.handleIncomingMessage(event, peer, wire);
      return;
    }
    if (wire.t === 'ack') {
      if (wire.ids.length) {
        const changed = this.store.setMessageStatusMany(peer, wire.ids, wire.s);
        if (changed) this.emit({ type: 'messages', chatId: peer });
      }
      return;
    }
    if (wire.t === 'delete') {
      if (this.store.deleteMessages(peer, wire.ids)) {
        this.emit({ type: 'messages', chatId: peer });
        this.emit({ type: 'contacts' });
      }
      return;
    }
    if (wire.t === 'presence') {
      if (!this.store.getContact(peer)) return;
      this.store.touchContactSeen(peer, Date.now());
      this.emit({ type: 'presence', chatId: peer });
    }
  }

  private applySelfCopy(wire: WireSelf): void {
    if (!this.store.settings.deviceSync) return;
    const peer = wire.chatId;
    let contact = this.store.getContact(peer);
    if (!contact) {
      contact = this.store.addContact(
        peer,
        wire.peerName || 'Собеседник',
        wire.peerColor || 'blue',
      );
      this.emit({ type: 'contacts' });
      this.scheduleSync();
    }
    if (this.store.hasMessage(peer, wire.message.id)) return;
    const message: Message = {
      id: wire.message.id,
      chatId: peer,
      dir: 'out',
      text: wire.message.text,
      ts: wire.message.ts,
      status: 'sent',
      replyTo: wire.message.reply,
      attachment: wire.message.att,
    };
    if (!this.store.addMessage(message)) return;
    this.emit({ type: 'messages', chatId: peer });
    this.emit({ type: 'contacts' });
  }

  private applySync(wire: WireSync): void {
    if (!this.store.settings.deviceSync) return;
    if (wire.updatedAt <= this.syncUpdatedAt) return;
    let contactsChanged = false;
    for (const remote of wire.contacts.slice(0, 300)) {
      const existing = this.store.getContact(remote.pk);
      if (!existing) {
        this.store.addContact(remote.pk, remote.name, remote.color);
        contactsChanged = true;
      } else if (!existing.name || existing.name === shortKey(remote.pk)) {
        this.store.addContact(remote.pk, remote.name, remote.color);
        contactsChanged = true;
      }
    }
    if (contactsChanged) {
      this.store.saveContacts();
      this.emit({ type: 'contacts' });
    }
    // A brand-new device may publish an empty sync before it has fetched the
    // account. Do not let that wipe appearance/privacy choices on an existing
    // device that already has contacts.
    const canApplySettings = wire.contacts.length > 0 || this.store.contacts.size === 0;
    const settings = canApplySettings ? this.pickSyncedSettings(wire.settings) : null;
    if (settings) {
      this.store.setSettings(settings);
      this.emit({ type: 'settings' });
    }
    this.syncUpdatedAt = wire.updatedAt;
    saveJSON('sync.updatedAt', this.syncUpdatedAt);
  }

  private pickSyncedSettings(input: Partial<Settings> | undefined): Partial<Settings> | null {
    if (!input) return null;
    const out: Partial<Settings> = {};
    if (input.theme === 'light' || input.theme === 'dark' || input.theme === 'system') {
      out.theme = input.theme;
    }
    if (typeof input.accent === 'string' && input.accent in ACCENT_PALETTES) {
      out.accent = input.accent;
    }
    if (input.fontSize === 'small' || input.fontSize === 'normal' || input.fontSize === 'large') {
      out.fontSize = input.fontSize;
    }
    if (input.density === 'cozy' || input.density === 'compact') out.density = input.density;
    if (
      input.wallpaper === 'aurora' ||
      input.wallpaper === 'plain' ||
      input.wallpaper === 'dots'
    ) {
      out.wallpaper = input.wallpaper;
    }
    const booleans: Array<
      'sound' | 'notifications' | 'messagePreviews' | 'readReceipts' | 'typingIndicator' | 'presence'
    > = [
      'sound',
      'notifications',
      'messagePreviews',
      'readReceipts',
      'typingIndicator',
      'presence',
    ];
    for (const key of booleans) {
      if (typeof input[key] === 'boolean') out[key] = input[key];
    }
    return Object.keys(out).length ? out : null;
  }

  private syncedSettings(): Partial<Settings> {
    const s = this.store.settings;
    return {
      theme: s.theme,
      accent: s.accent,
      fontSize: s.fontSize,
      density: s.density,
      wallpaper: s.wallpaper,
      sound: s.sound,
      notifications: s.notifications,
      messagePreviews: s.messagePreviews,
      readReceipts: s.readReceipts,
      typingIndicator: s.typingIndicator,
      presence: s.presence,
    };
  }

  private async publishSync(): Promise<void> {
    const identity = this.store.identity;
    if (!identity || !this.pool || !this.store.settings.deviceSync) return;
    if (Date.now() - this.syncBootAt < SYNC_BOOT_DELAY) {
      this.scheduleSync();
      return;
    }
    const contacts = Array.from(this.store.contacts.values())
      .filter((contact) => !contact.group)
      .slice(0, 300)
      .map((contact) => ({
        pk: contact.pk,
        name: contact.name,
        color: contact.color,
        addedAt: contact.addedAt,
      }));
    const settings = this.syncedSettings();
    const hash = JSON.stringify({ contacts, settings });
    if (hash === this.syncHash) return;
    const wire: WireSync = {
      v: 1,
      t: 'sync',
      updatedAt: Date.now(),
      contacts,
      settings,
    };
    try {
      const event = buildSyncEvent(identity, wire);
      const result = await this.pool.publish(event);
      if (result !== 'ok') return;
      this.syncHash = hash;
      this.syncUpdatedAt = wire.updatedAt;
      saveJSON('sync.updatedAt', wire.updatedAt);
    } catch {
      /* sync is best-effort */
    }
  }

  private async publishSelfCopy(chatId: string, message: Message): Promise<void> {
    const identity = this.store.identity;
    if (!identity || !this.pool || !this.store.settings.deviceSync) return;
    const contact = this.store.getContact(chatId);
    try {
      const event = buildSelfCopyEvent(identity, chatId, {
        id: message.id,
        text: message.text,
        ts: message.ts,
        reply: message.replyTo,
        name: contact?.name,
        color: contact?.color,
        att: message.attachment,
      });
      await this.pool.publish(event);
    } catch {
      /* best-effort */
    }
  }

  private handleIncomingMessage(event: Event, peer: string, wire: WireMessage): void {
    const existing = this.store.hasMessage(peer, wire.id);
    if (!existing) {
      let contact = this.store.getContact(peer);
      if (!contact) {
        contact = this.store.addContact(
          peer,
          wire.name || 'Собеседник',
          wire.color || 'blue',
        );
        this.emit({ type: 'contacts' });
        // Introduce ourselves so the sender immediately sees us as online.
        this.sendPresence(peer);
        this.sendProfile(peer);
        this.scheduleSync();
      }
      // Use the event time: a message fetched from relay backlog may be old,
      // and it should not make the sender look online right now.
      this.store.touchContactSeen(peer, Math.min(Date.now(), event.created_at * 1000));
      this.saveSeenThrottled();
      this.emit({ type: 'presence', chatId: peer });
      const ts = this.normalizeTimestamp(event, wire.ts);
      const message: Message = {
        id: wire.id,
        chatId: peer,
        dir: 'in',
        text: wire.text,
        ts,
        status: 'read',
        replyTo: wire.reply,
        authorName: wire.name,
        authorColor: wire.color,
        attachment: wire.att,
      };
      const added = this.store.addMessage(message);
      if (!added) return;
      this.typingUntil.delete(peer);
      const viewing = this.activeChat === peer && this.visible;
      if (!viewing) {
        this.store.incrementUnread(peer);
        this.emit({ type: 'unread', chatId: peer });
      } else {
        this.store.markRead(peer);
      }
      this.queueAck(
        peer,
        message.id,
        viewing && this.store.settings.readReceipts ? 'read' : 'delivered',
      );
      this.scheduleAckFlush();
      this.emit({ type: 'messages', chatId: peer });
      this.emit({ type: 'contacts' });
      this.options.onIncoming?.({
        chatId: peer,
        message,
        contact: this.store.getContact(peer) ?? contact,
      });
      return;
    }
    this.queueAck(
      peer,
      wire.id,
      this.activeChat === peer && this.visible && this.store.settings.readReceipts
        ? 'read'
        : 'delivered',
    );
    this.scheduleAckFlush();
  }

  updateProfile(): void {
    this.broadcastProfile();
  }

  private profileWire(): WireProfile | null {
    const identity = this.store.identity;
    if (!identity) return null;
    return {
      v: 1,
      t: 'profile',
      name: identity.name,
      color: identity.color,
      avatar: identity.avatar,
      about: identity.about,
      username: identity.username,
    };
  }

  private sendProfile(peer: string): void {
    const identity = this.store.identity;
    const wire = this.profileWire();
    if (!identity || !wire || !this.pool) return;
    try {
      void this.pool.publish(buildEvent(identity, peer, KIND_DM, wire));
    } catch {
      /* best effort */
    }
  }

  private broadcastProfile(): void {
    if (!this.pool) return;
    for (const contact of this.store.contacts.values()) {
      if (contact.group) continue;
      this.sendProfile(contact.pk);
    }
  }

  async lookupUsername(username: string): Promise<UsernameLookup | null> {
    const normalized = username.trim().toLowerCase().replace(/^@/, '');
    if (!/^[a-z0-9_]{3,20}$/.test(normalized)) return null;
    const d = `${USERNAME_D_PREFIX}${normalized}`;
    const urls = this.store.settings.relays;
    return new Promise((resolve) => {
      let settled = false;
      let pool: RelayPool | null = null;
      const finish = (result: UsernameLookup | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pool?.stop();
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), 4200);
      pool = new RelayPool({
        urls,
        filters: [{ kinds: [KIND_USERNAME], '#d': [d], limit: 1 }],
        onEvent: (event) => {
          if (event.kind !== KIND_USERNAME) return;
          if (!event.tags.some((tag) => tag[0] === 'd' && tag[1] === d)) return;
          const lookup = parseUsernameRecord(event.content, event.pubkey);
          if (lookup) finish(lookup);
        },
      });
      pool.start();
    });
  }

  async checkUsername(username: string): Promise<{ available: boolean; owner?: UsernameLookup }> {
    const lookup = await this.lookupUsername(username);
    if (!lookup) return { available: true };
    if (lookup.pk === this.store.identity?.pk) return { available: true, owner: lookup };
    return { available: false, owner: lookup };
  }

  async publishUsername(): Promise<boolean> {
    const identity = this.store.identity;
    if (!identity?.username || !this.pool) return false;
    const record = {
      v: 1 as const,
      t: 'username' as const,
      username: identity.username,
      name: identity.name,
      color: identity.color,
      about: identity.about,
      avatar: identity.avatar,
    };
    try {
      const result = await this.pool.publish(buildUsernameEvent(identity, record));
      return result === 'ok';
    } catch {
      return false;
    }
  }

  addContactFromProfile(lookup: UsernameLookup): Contact | null {
    const identity = this.store.identity;
    if (!identity || lookup.pk === identity.pk) return null;
    const contact = this.store.addContact(
      lookup.pk,
      lookup.record.name,
      lookup.record.color,
    );
    this.store.updateContactProfile(lookup.pk, {
      name: lookup.record.name,
      color: lookup.record.color,
      avatar: lookup.record.avatar,
      about: lookup.record.about,
      username: lookup.record.username,
    });
    this.emit({ type: 'contacts' });
    this.sendPresence(contact.pk);
    this.sendProfile(contact.pk);
    this.scheduleSync();
    return this.store.getContact(contact.pk) ?? contact;
  }

  private applyProfile(peer: string, wire: WireProfile): void {
    const contact = this.store.getContact(peer);
    if (!contact || contact.group) return;
    const changed = this.store.updateContactProfile(peer, {
      name: wire.name,
      color: wire.color,
      avatar: wire.avatar,
      about: wire.about,
      username: wire.username,
    });
    if (changed) {
      this.emit({ type: 'contacts' });
      this.emit({ type: 'presence', chatId: peer });
    }
  }

  updateGroup(
    contact: Contact,
    patch: {
      name?: string;
      description?: string;
      avatar?: string;
      memberPks?: string[];
    },
  ): boolean {
    const identity = this.store.identity;
    const group = contact.group;
    if (!identity || !group || group.createdBy !== identity.pk) return false;
    const requested = patch.memberPks
      ? patch.memberPks
          .filter((pk) => /^[0-9a-f]{64}$/i.test(pk))
          .map((pk) => pk.toLowerCase())
      : group.members.filter((pk) => pk !== identity.pk);
    const members = Array.from(new Set([identity.pk, ...requested])).slice(0, 50);
    const memberSetChanged =
      members.length !== group.members.length ||
      members.some((pk) => !group.members.includes(pk));
    const name = (patch.name ?? group.name).replace(/\s+/g, ' ').trim().slice(0, 64);
    if (!name) return false;
    const next: GroupInfo = {
      ...group,
      name,
      description:
        patch.description !== undefined
          ? patch.description.replace(/\s+/g, ' ').trim().slice(0, 300) || undefined
          : group.description,
      avatar:
        patch.avatar !== undefined
          ? patch.avatar.startsWith('data:image/') && patch.avatar.length <= 45_000
            ? patch.avatar
            : undefined
          : group.avatar,
      members,
      key: memberSetChanged ? createGroupKey() : group.key,
    };
    this.store.addGroup(next);
    this.emit({ type: 'contacts' });
    for (const member of members) {
      if (member === identity.pk) continue;
      try {
        const wire: WireGroupUpdate = { v: 1, t: 'gupdate', group: next };
        void this.pool?.publish(buildEvent(identity, member, KIND_DM, wire));
      } catch {
        /* best effort */
      }
    }
    return true;
  }

  private handleGroupUpdate(wire: WireGroupUpdate, event: Event): void {
    const identity = this.store.identity;
    const group = wire.group;
    if (!identity || !group.members.includes(identity.pk)) return;
    if (group.createdBy !== event.pubkey) return;
    const existing = this.store.getGroup(group.id)?.group;
    if (existing?.createdBy && existing.createdBy !== group.createdBy) return;
    this.store.addGroup(group);
    this.emit({ type: 'contacts' });
  }

  private handleGroupInvite(wire: WireGroupInvite, event: Event): void {
    const identity = this.store.identity;
    const group = wire.group;
    if (!identity || !group.members.includes(identity.pk)) return;
    if (group.createdBy && group.createdBy !== event.pubkey) return;
    if (this.store.getGroup(group.id)) return;
    this.store.addGroup(group);
    this.emit({ type: 'contacts' });
    const pending = this.pendingGroupEvents.get(group.id);
    if (pending?.length) {
      this.pendingGroupEvents.delete(group.id);
      for (const event of pending) void this.handleGroupEvent(event, group.id);
    }
  }

  private async handleGroupEvent(event: Event, gid: string): Promise<void> {
    const contact = this.store.getGroup(gid);
    const group = contact?.group;
    if (!contact || !group) return;
    if (!group.members.includes(event.pubkey)) return;
    const payload = await decryptGroupPayload(group.key, event.content);
    if (!payload) return;
    const wire = parseGroupPayload(JSON.stringify(payload));
    if (!wire || wire.gid !== gid || wire.sender.pk !== event.pubkey) return;
    if (this.store.hasMessage(contact.pk, wire.id)) return;
    const ts = this.normalizeTimestamp(event, wire.ts);
    const message: Message = {
      id: wire.id,
      chatId: contact.pk,
      dir: 'in',
      text: wire.text,
      ts,
      status: 'read',
      replyTo: wire.reply,
      authorName: wire.sender.name || 'Участник',
      authorColor: wire.sender.color || 'blue',
      attachment: wire.att,
    };
    if (!this.store.addMessage(message)) return;
    const viewing = this.activeChat === contact.pk && this.visible;
    if (!viewing) {
      this.store.incrementUnread(contact.pk);
      this.emit({ type: 'unread', chatId: contact.pk });
    } else {
      this.store.markRead(contact.pk);
    }
    this.emit({ type: 'messages', chatId: contact.pk });
    this.emit({ type: 'contacts' });
    this.options.onIncoming?.({ chatId: contact.pk, message, contact });
  }

  private normalizeTimestamp(event: Event, claimed: number): number {
    const eventTs = event.created_at * 1000;
    if (Math.abs(claimed - eventTs) < 5 * 60_000) return claimed;
    return eventTs;
  }

  private decryptEvent(event: Event): Wire | null {
    const identity = this.store.identity;
    if (!identity) return null;
    const plaintext = decryptFrom(identity.sk, event.pubkey, event.content);
    if (!plaintext) return null;
    return parseWire(plaintext);
  }

  private queueAck(chatId: string, id: string, state: AckState): void {
    let map = this.ackQueue.get(chatId);
    if (!map) {
      map = new Map();
      this.ackQueue.set(chatId, map);
    }
    const previous = map.get(id);
    if (previous === 'read') return;
    map.set(id, state);
  }

  private scheduleAckFlush(): void {
    if (this.ackTimer) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      this.flushAcks();
    }, ACK_FLUSH_MS);
  }

  private flushAcks(): void {
    if (!this.pool || !this.store.identity) {
      this.ackQueue.clear();
      return;
    }
    const identity = this.store.identity;
    for (const [chatId, map] of this.ackQueue) {
      const delivered: string[] = [];
      const read: string[] = [];
      for (const [id, state] of map) {
        if (state === 'read') read.push(id);
        else delivered.push(id);
      }
      try {
        if (delivered.length) void this.pool.publish(buildAckEvent(identity, chatId, 'delivered', delivered));
        if (read.length) void this.pool.publish(buildAckEvent(identity, chatId, 'read', read));
      } catch {
        /* ignore */
      }
    }
    this.ackQueue.clear();
  }

  private emit(update: AppUpdate): void {
    this.options.onUpdate?.(update);
  }
}
