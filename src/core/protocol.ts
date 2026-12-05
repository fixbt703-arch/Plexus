import type { VerifiedEvent } from 'nostr-tools/pure';
import type {
  AttachmentKind,
  AttachmentMeta,
  CallCandidate,
  CallMedia,
  GroupInfo,
  Identity,
  Settings,
} from '../types';
import { encryptFor, signEvent } from './crypto';
import { normalizeColor, safeTrim } from './utils';

export const PROTOCOL_VERSION = 1;
export const KIND_DM = 4;
export const KIND_PRESENCE = 20001;
export const KIND_TYPING = 20002;
export const KIND_CALL = 20003;
export const KIND_SYNC = 30078;
export const KIND_USERNAME = 30079;
export const USERNAME_D_PREFIX = 'plexus:user:';
export const SYNC_D_TAG = 'plexus:sync';
export const MAX_MESSAGE_LENGTH = 4096;
export const MEDIA_CHUNK_SIZE = 30_000;
/** Relay chunks stay small; files above this use encrypted Blossom storage. */
export const RELAY_ATTACHMENT_BYTES = 8 * 1024 * 1024;
/** Files at or above this size go directly over WebRTC instead of Blossom. */
export const DIRECT_TRANSFER_BYTES = 100 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024 * 1024;
export const MAX_ATTACHMENT_CHUNKS = 400;
export const REMOTE_PART_BYTES = 4 * 1024 * 1024;
export const MAX_REMOTE_PARTS = 400;

export type AckState = 'delivered' | 'read';

export interface WireMessage {
  v: 1;
  t: 'msg';
  id: string;
  text: string;
  ts: number;
  reply?: string;
  name?: string;
  color?: string;
  att?: AttachmentMeta;
}

export interface WireChunk {
  v: 1;
  t: 'chunk';
  id: string;
  i: number;
  total: number;
  mime: string;
  data: string;
}

export interface WireAck {
  v: 1;
  t: 'ack';
  s: AckState;
  ids: string[];
  ts: number;
}

export interface WireTyping {
  v: 1;
  t: 'typing';
  ts: number;
}

export interface WirePresence {
  v: 1;
  t: 'presence';
  ts: number;
  name?: string;
  color?: string;
}

export interface WireDelete {
  v: 1;
  t: 'delete';
  ids: string[];
  ts: number;
}

export interface WireSelf {
  v: 1;
  t: 'self';
  ts: number;
  chatId: string;
  peerName?: string;
  peerColor?: string;
  message: {
    id: string;
    text: string;
    ts: number;
    reply?: string;
    att?: AttachmentMeta;
  };
}

export interface SyncContact {
  pk: string;
  name: string;
  color: string;
  addedAt: number;
}

export interface WireSync {
  v: 1;
  t: 'sync';
  updatedAt: number;
  contacts: SyncContact[];
  settings?: Partial<Settings>;
}

export interface WireGroupInvite {
  v: 1;
  t: 'ginvite';
  group: GroupInfo;
}

export interface WireGroupUpdate {
  v: 1;
  t: 'gupdate';
  group: GroupInfo;
}

export interface UsernameRecord {
  v: 1;
  t: 'username';
  username: string;
  name: string;
  color: string;
  about?: string;
  avatar?: string;
}

export interface UsernameLookup {
  pk: string;
  record: UsernameRecord;
}

export interface WireProfile {
  v: 1;
  t: 'profile';
  name: string;
  color: string;
  avatar?: string;
  about?: string;
  username?: string;
  updatedAt?: number;
}

export interface WireTransfer {
  v: 1;
  t: 'xfer';
  action: 'invite' | 'accept' | 'decline' | 'offer' | 'answer' | 'ice' | 'cancel' | 'complete';
  transferId: string;
  attachmentId: string;
  sdp?: string;
  candidate?: CallCandidate;
  size?: number;
  name?: string;
  mime?: string;
  kind?: 'image' | 'video' | 'voice' | 'file';
}

export interface WireCall {
  v: 1;
  t: 'call';
  action: 'invite' | 'offer' | 'answer' | 'ice' | 'end' | 'leave' | 'reject' | 'restart';
  callId: string;
  media?: CallMedia;
  sdp?: string;
  candidate?: CallCandidate;
  reason?: string;
  name?: string;
  video?: boolean;
  screen?: boolean;
  groupId?: string;
  groupName?: string;
  members?: string[];
  names?: Array<{ pk: string; name: string }>;
}

export interface GroupMessageWire {
  v: 1;
  t: 'gmsg';
  gid: string;
  id: string;
  text: string;
  ts: number;
  reply?: string;
  att?: AttachmentMeta;
  sender: {
    pk: string;
    name?: string;
    color?: string;
    avatar?: string;
  };
}

export type Wire =
  | WireMessage
  | WireAck
  | WireTyping
  | WirePresence
  | WireDelete
  | WireSelf
  | WireSync
  | WireChunk
  | WireGroupInvite
  | WireGroupUpdate
  | WireCall
  | WireTransfer
  | WireProfile;

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const GROUP_ID_RE = /^[0-9a-f]{32}$/i;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

function validIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 500) return null;
  const out: string[] = [];
  for (const id of value) {
    if (!validId(id)) return null;
    out.push(id);
  }
  return out;
}

function parseAttachment(value: unknown): AttachmentMeta | null {
  if (!isObject(value)) return null;
  if (!validId(value.id)) return null;
  const kind = value.kind;
  if (kind !== 'image' && kind !== 'video' && kind !== 'voice' && kind !== 'file') return null;
  const name = safeTrim(value.name, 180) || 'Файл';
  if (typeof value.size !== 'number' || !Number.isFinite(value.size)) return null;
  if (value.size <= 0 || value.size > MAX_ATTACHMENT_BYTES) return null;
  const mime = safeTrim(value.mime, 100) || 'application/octet-stream';
  if (typeof value.chunks !== 'number' || !Number.isInteger(value.chunks)) return null;
  if (value.chunks < 1 || value.chunks > MAX_ATTACHMENT_CHUNKS) return null;
  const thumb =
    typeof value.thumb === 'string' &&
    value.thumb.startsWith('data:image/') &&
    value.thumb.length <= 40_000
      ? value.thumb
      : undefined;
  const finite = (input: unknown): number | undefined =>
    typeof input === 'number' && Number.isFinite(input) && input >= 0 ? Math.round(input) : undefined;
  let remote: AttachmentMeta['remote'];
  if (value.remote !== undefined) {
    if (
      !isObject(value.remote) ||
      typeof value.remote.server !== 'string' ||
      !/^https?:\/\//i.test(value.remote.server) ||
      value.remote.server.length > 300 ||
      typeof value.remote.key !== 'string' ||
      !/^[A-Za-z0-9+/=]{20,100}$/.test(value.remote.key) ||
      !Array.isArray(value.remote.parts) ||
      value.remote.parts.length !== value.chunks ||
      value.remote.parts.length > MAX_REMOTE_PARTS
    ) {
      return null;
    }
    const parts: Array<{ url: string; iv: string; size: number }> = [];
    for (const part of value.remote.parts) {
      if (
        !isObject(part) ||
        typeof part.url !== 'string' ||
        !/^https?:\/\//i.test(part.url) ||
        part.url.length > 2048 ||
        typeof part.iv !== 'string' ||
        !/^[A-Za-z0-9+/=]{12,40}$/.test(part.iv) ||
        typeof part.size !== 'number' ||
        !Number.isFinite(part.size) ||
        part.size <= 0 ||
        part.size > REMOTE_PART_BYTES + 64
      ) {
        return null;
      }
      parts.push({ url: part.url, iv: part.iv, size: Math.round(part.size) });
    }
    remote = {
      server: value.remote.server,
      key: value.remote.key,
      parts,
    };
  }
  const transport =
    value.transport === 'p2p' || value.transport === 'blossom' || value.transport === 'relay'
      ? value.transport
      : undefined;
  return {
    id: value.id,
    kind,
    name,
    size: Math.round(value.size),
    mime,
    chunks: value.chunks,
    thumb,
    width: finite(value.width),
    height: finite(value.height),
    duration: finite(value.duration),
    remote,
    transport,
  };
}

function validTs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return Date.now();
  const min = Date.UTC(2020, 0, 1);
  const max = Date.now() + 86_400_000;
  if (value < min || value > max) return Date.now();
  return Math.round(value);
}

/** Parse and validate an encrypted wire payload after decryption. */
export function parseWire(raw: string): Wire | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  if (data.v !== PROTOCOL_VERSION || typeof data.t !== 'string') return null;

  switch (data.t) {
    case 'msg': {
      if (!validId(data.id)) return null;
      if (typeof data.text !== 'string') return null;
      const text = data.text.trim();
      const att =
        data.att === undefined ? undefined : parseAttachment(data.att) ?? undefined;
      if (data.att !== undefined && !att) return null;
      if ((!text && !att) || text.length > MAX_MESSAGE_LENGTH) return null;
      const reply = validId(data.reply) ? data.reply : undefined;
      return {
        v: 1,
        t: 'msg',
        id: data.id,
        text,
        ts: validTs(data.ts),
        reply,
        name: safeTrim(data.name, 64) || undefined,
        color: typeof data.color === 'string' ? normalizeColor(data.color) : undefined,
        att,
      };
    }
    case 'ack': {
      if (data.s !== 'delivered' && data.s !== 'read') return null;
      const ids = validIds(data.ids);
      if (!ids) return null;
      return { v: 1, t: 'ack', s: data.s, ids, ts: validTs(data.ts) };
    }
    case 'typing':
      return { v: 1, t: 'typing', ts: validTs(data.ts) };
    case 'presence':
      return {
        v: 1,
        t: 'presence',
        ts: validTs(data.ts),
        name: safeTrim(data.name, 64) || undefined,
        color: typeof data.color === 'string' ? normalizeColor(data.color) : undefined,
      };
    case 'delete': {
      const ids = validIds(data.ids);
      if (!ids) return null;
      return { v: 1, t: 'delete', ids, ts: validTs(data.ts) };
    }
    case 'self': {
      if (typeof data.chatId !== 'string' || !HEX64_RE.test(data.chatId)) return null;
      if (!isObject(data.message)) return null;
      const message = data.message;
      if (!validId(message.id) || typeof message.text !== 'string') return null;
      const text = message.text.trim();
      const att =
        message.att === undefined ? undefined : parseAttachment(message.att) ?? undefined;
      if ((!text && !att) || text.length > MAX_MESSAGE_LENGTH) return null;
      return {
        v: 1,
        t: 'self',
        ts: validTs(data.ts),
        chatId: data.chatId.toLowerCase(),
        peerName: safeTrim(data.peerName, 64) || undefined,
        peerColor:
          typeof data.peerColor === 'string' ? normalizeColor(data.peerColor) : undefined,
        message: {
          id: message.id,
          text,
          ts: validTs(message.ts),
          reply: validId(message.reply) ? message.reply : undefined,
          att,
        },
      };
    }
    case 'chunk': {
      if (!validId(data.id)) return null;
      if (typeof data.i !== 'number' || !Number.isInteger(data.i) || data.i < 0) return null;
      if (typeof data.total !== 'number' || !Number.isInteger(data.total)) return null;
      if (data.total < 1 || data.total > MAX_ATTACHMENT_CHUNKS || data.i >= data.total) return null;
      if (typeof data.data !== 'string' || !data.data || data.data.length > 60_000) return null;
      if (!/^[A-Za-z0-9+/=]+$/.test(data.data)) return null;
      const mime = safeTrim(data.mime, 100) || 'application/octet-stream';
      return {
        v: 1,
        t: 'chunk',
        id: data.id,
        i: data.i,
        total: data.total,
        mime,
        data: data.data,
      };
    }
    case 'profile': {
      if (typeof data.name !== 'string') return null;
      const name = safeTrim(data.name, 64);
      if (!name) return null;
      const avatar =
        typeof data.avatar === 'string' &&
        data.avatar.startsWith('data:image/') &&
        data.avatar.length <= 45_000
          ? data.avatar
          : undefined;
      const about = safeTrim(data.about, 200) || undefined;
      const username = safeTrim(data.username, 20).toLowerCase();
      return {
        v: 1,
        t: 'profile',
        name,
        color: normalizeColor(typeof data.color === 'string' ? data.color : undefined),
        avatar,
        about,
        username: /^[a-z0-9_]{3,20}$/.test(username) ? username : undefined,
        updatedAt:
          typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt)
            ? Math.round(data.updatedAt)
            : undefined,
      };
    }
    case 'xfer': {
      if (
        typeof data.transferId !== 'string' ||
        !/^[A-Za-z0-9_-]{8,64}$/.test(data.transferId) ||
        typeof data.attachmentId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(data.attachmentId) ||
        ![
          'invite',
          'accept',
          'decline',
          'offer',
          'answer',
          'ice',
          'cancel',
          'complete',
        ].includes(String(data.action))
      ) {
        return null;
      }
      const sdp =
        typeof data.sdp === 'string' && data.sdp.length > 0 && data.sdp.length <= 40_000
          ? data.sdp
          : undefined;
      if ((data.action === 'offer' || data.action === 'answer') && !sdp) return null;
      let candidate: CallCandidate | undefined;
      if (data.action === 'ice') {
        if (!isObject(data.candidate) || typeof data.candidate.candidate !== 'string') return null;
        if (data.candidate.candidate.length > 2000) return null;
        candidate = {
          candidate: data.candidate.candidate,
          sdpMid: typeof data.candidate.sdpMid === 'string' ? data.candidate.sdpMid.slice(0, 100) : null,
          sdpMLineIndex:
            typeof data.candidate.sdpMLineIndex === 'number' ? data.candidate.sdpMLineIndex : null,
          usernameFragment:
            typeof data.candidate.usernameFragment === 'string'
              ? data.candidate.usernameFragment.slice(0, 200)
              : null,
        };
      }
      const size =
        typeof data.size === 'number' && Number.isFinite(data.size)
          ? Math.round(data.size)
          : undefined;
      if (size !== undefined && (size <= 0 || size > MAX_ATTACHMENT_BYTES)) return null;
      const kind =
        data.kind === 'image' || data.kind === 'video' || data.kind === 'voice' || data.kind === 'file'
          ? data.kind
          : undefined;
      return {
        v: 1,
        t: 'xfer',
        action: data.action as WireTransfer['action'],
        transferId: data.transferId,
        attachmentId: data.attachmentId,
        sdp,
        candidate,
        size,
        name: safeTrim(data.name, 180) || undefined,
        mime: safeTrim(data.mime, 100) || undefined,
        kind,
      };
    }
    case 'call': {
      if (typeof data.callId !== 'string' || !/^[0-9a-f]{32}$/i.test(data.callId)) return null;
      if (
        data.action !== 'invite' &&
        data.action !== 'offer' &&
        data.action !== 'answer' &&
        data.action !== 'ice' &&
        data.action !== 'end' &&
        data.action !== 'leave' &&
        data.action !== 'reject' &&
        data.action !== 'restart'
      ) {
        return null;
      }
      const media = data.media === 'video' ? 'video' : data.media === 'audio' ? 'audio' : undefined;
      const sdp =
        typeof data.sdp === 'string' && data.sdp.length > 0 && data.sdp.length <= 40_000
          ? data.sdp
          : undefined;
      if ((data.action === 'offer' || data.action === 'answer') && !sdp) return null;
      let candidate: CallCandidate | undefined;
      if (data.action === 'ice') {
        if (!isObject(data.candidate)) return null;
        if (
          typeof data.candidate.candidate !== 'string' ||
          data.candidate.candidate.length > 2000
        ) {
          return null;
        }
        candidate = {
          candidate: data.candidate.candidate,
          sdpMid:
            typeof data.candidate.sdpMid === 'string' ? data.candidate.sdpMid.slice(0, 100) : null,
          sdpMLineIndex:
            typeof data.candidate.sdpMLineIndex === 'number'
              ? data.candidate.sdpMLineIndex
              : null,
          usernameFragment:
            typeof data.candidate.usernameFragment === 'string'
              ? data.candidate.usernameFragment.slice(0, 200)
              : null,
        };
      }
      let members: string[] | undefined;
      if (data.members !== undefined) {
        if (!Array.isArray(data.members) || data.members.length > 50) return null;
        members = [];
        for (const member of data.members) {
          if (typeof member !== 'string' || !HEX64_RE.test(member)) return null;
          if (!members.includes(member.toLowerCase())) members.push(member.toLowerCase());
        }
      }
      let names: Array<{ pk: string; name: string }> | undefined;
      if (data.names !== undefined) {
        if (!Array.isArray(data.names) || data.names.length > 50) return null;
        names = [];
        for (const item of data.names) {
          if (!isObject(item)) return null;
          if (typeof item.pk !== 'string' || !HEX64_RE.test(item.pk)) return null;
          names.push({
            pk: item.pk.toLowerCase(),
            name: safeTrim(item.name, 64) || item.pk.slice(0, 8),
          });
        }
      }
      return {
        v: 1,
        t: 'call',
        action: data.action,
        callId: data.callId.toLowerCase(),
        media,
        sdp,
        candidate,
        reason: safeTrim(data.reason, 120) || undefined,
        name: safeTrim(data.name, 64) || undefined,
        video: data.video === true,
        screen: data.screen === true,
        groupId:
          typeof data.groupId === 'string' && GROUP_ID_RE.test(data.groupId)
            ? data.groupId.toLowerCase()
            : undefined,
        groupName: safeTrim(data.groupName, 64) || undefined,
        members,
        names,
      };
    }
    case 'ginvite':
    case 'gupdate': {
      if (!isObject(data.group)) return null;
      const g = data.group;
      if (typeof g.id !== 'string' || !GROUP_ID_RE.test(g.id)) return null;
      if (typeof g.key !== 'string' || !HEX64_RE.test(g.key)) return null;
      if (!Array.isArray(g.members) || !g.members.length || g.members.length > 200) return null;
      const members: string[] = [];
      for (const member of g.members) {
        if (typeof member !== 'string' || !HEX64_RE.test(member)) return null;
        members.push(member.toLowerCase());
      }
      return {
        v: 1,
        t: data.t as 'ginvite' | 'gupdate',
        group: {
          id: g.id.toLowerCase(),
          name: safeTrim(g.name, 64) || 'Группа',
          color: normalizeColor(typeof g.color === 'string' ? g.color : undefined),
          key: g.key.toLowerCase(),
          members: Array.from(new Set(members)),
          createdAt: validTs(g.createdAt),
          createdBy:
            typeof g.createdBy === 'string' && HEX64_RE.test(g.createdBy)
              ? g.createdBy.toLowerCase()
              : '',
          revision:
            typeof g.revision === 'number' &&
            Number.isFinite(g.revision) &&
            g.revision >= 0
              ? Math.floor(g.revision)
              : undefined,
          updatedAt:
            typeof g.updatedAt === 'number' && Number.isFinite(g.updatedAt)
              ? Math.round(g.updatedAt)
              : undefined,
          previousKeys: Array.isArray(g.previousKeys)
            ? Array.from(
                new Set(
                  g.previousKeys.filter(
                    (key): key is string => typeof key === 'string' && HEX64_RE.test(key),
                  ),
                ),
              )
                .slice(0, 3)
                .map((key) => key.toLowerCase())
            : undefined,
          description: safeTrim(g.description, 300) || undefined,
          avatar:
            typeof g.avatar === 'string' &&
            g.avatar.startsWith('data:image/') &&
            g.avatar.length <= 45_000
              ? g.avatar
              : undefined,
        },
      };
    }
    case 'sync': {
      if (typeof data.updatedAt !== 'number' || !Number.isFinite(data.updatedAt)) return null;
      if (!Array.isArray(data.contacts) || data.contacts.length > 1000) return null;
      const contacts: SyncContact[] = [];
      for (const item of data.contacts) {
        if (!isObject(item)) return null;
        if (typeof item.pk !== 'string' || !HEX64_RE.test(item.pk)) return null;
        const name = safeTrim(item.name, 64) || item.pk.slice(0, 8);
        contacts.push({
          pk: item.pk.toLowerCase(),
          name,
          color: normalizeColor(typeof item.color === 'string' ? item.color : undefined),
          addedAt:
            typeof item.addedAt === 'number' && Number.isFinite(item.addedAt)
              ? item.addedAt
              : Date.now(),
        });
      }
      const settings =
        isObject(data.settings) ? (data.settings as Partial<Settings>) : undefined;
      return {
        v: 1,
        t: 'sync',
        updatedAt: Math.round(data.updatedAt),
        contacts,
        settings,
      };
    }
    default:
      return null;
  }
}

function baseTemplate(peer: string, kind: number, content: string) {
  return {
    kind,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['p', peer]],
    content,
  };
}

export function buildEvent(identity: Identity, peer: string, kind: number, wire: Wire): VerifiedEvent {
  const content = encryptFor(identity.sk, peer, JSON.stringify(wire));
  return signEvent(identity.sk, baseTemplate(peer, kind, content));
}

export function buildMessageEvent(identity: Identity, peer: string, wire: WireMessage): VerifiedEvent {
  return buildEvent(identity, peer, KIND_DM, wire);
}

export function buildTransferEvent(
  identity: Identity,
  peer: string,
  wire: WireTransfer,
): VerifiedEvent {
  return buildEvent(identity, peer, KIND_DM, wire);
}

export function buildAckEvent(
  identity: Identity,
  peer: string,
  state: AckState,
  ids: string[],
): VerifiedEvent {
  const wire: WireAck = { v: 1, t: 'ack', s: state, ids, ts: Date.now() };
  return buildEvent(identity, peer, KIND_DM, wire);
}

export function buildTypingEvent(identity: Identity, peer: string): VerifiedEvent {
  const wire: WireTyping = { v: 1, t: 'typing', ts: Date.now() };
  return buildEvent(identity, peer, KIND_TYPING, wire);
}

export function buildPresenceEvent(identity: Identity, peer: string): VerifiedEvent {
  const wire: WirePresence = {
    v: 1,
    t: 'presence',
    ts: Date.now(),
    name: identity.name,
    color: identity.color,
  };
  return buildEvent(identity, peer, KIND_PRESENCE, wire);
}

export function buildDeleteEvent(identity: Identity, peer: string, ids: string[]): VerifiedEvent {
  const wire: WireDelete = { v: 1, t: 'delete', ids, ts: Date.now() };
  return buildEvent(identity, peer, KIND_DM, wire);
}

export function buildSelfCopyEvent(
  identity: Identity,
  chatId: string,
  message: {
    id: string;
    text: string;
    ts: number;
    reply?: string;
    name?: string;
    color?: string;
    att?: AttachmentMeta;
  },
): VerifiedEvent {
  const wire: WireSelf = {
    v: 1,
    t: 'self',
    ts: Date.now(),
    chatId,
    peerName: message.name,
    peerColor: message.color,
    message: {
      id: message.id,
      text: message.text,
      ts: message.ts,
      reply: message.reply,
      att: message.att,
    },
  };
  return buildEvent(identity, identity.pk, KIND_DM, wire);
}

export function buildChunkEvent(
  identity: Identity,
  peer: string,
  chunk: Omit<WireChunk, 'v' | 't'>,
): VerifiedEvent {
  const wire: WireChunk = { v: 1, t: 'chunk', ...chunk };
  return buildEvent(identity, peer, KIND_DM, wire);
}

export function parseGroupPayload(raw: string): GroupMessageWire | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  if (data.v !== PROTOCOL_VERSION || data.t !== 'gmsg') return null;
  if (typeof data.gid !== 'string' || !GROUP_ID_RE.test(data.gid)) return null;
  if (!validId(data.id)) return null;
  if (typeof data.text !== 'string') return null;
  const text = data.text.trim();
  const att = data.att === undefined ? undefined : parseAttachment(data.att) ?? undefined;
  if (data.att !== undefined && !att) return null;
  if ((!text && !att) || text.length > MAX_MESSAGE_LENGTH) return null;
  if (!isObject(data.sender)) return null;
  if (typeof data.sender.pk !== 'string' || !HEX64_RE.test(data.sender.pk)) return null;
  return {
    v: 1,
    t: 'gmsg',
    gid: data.gid.toLowerCase(),
    id: data.id,
    text,
    ts: validTs(data.ts),
    reply: validId(data.reply) ? data.reply : undefined,
    att,
    sender: {
      pk: data.sender.pk.toLowerCase(),
      name: safeTrim(data.sender.name, 64) || undefined,
      color: normalizeColor(typeof data.sender.color === 'string' ? data.sender.color : undefined),
      avatar:
        typeof data.sender.avatar === 'string' &&
        data.sender.avatar.startsWith('data:image/') &&
        data.sender.avatar.length <= 45_000
          ? data.sender.avatar
          : undefined,
    },
  };
}

export function buildGroupEvent(
  identity: Identity,
  gid: string,
  members: string[],
  content: string,
): VerifiedEvent {
  const tags: string[][] = [['g', gid]];
  for (const member of Array.from(new Set(members))) {
    if (HEX64_RE.test(member)) tags.push(['p', member.toLowerCase()]);
  }
  return signEvent(identity.sk, {
    kind: KIND_DM,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content,
  });
}

export function buildGroupInviteEvent(
  identity: Identity,
  member: string,
  group: GroupInfo,
): VerifiedEvent {
  const wire: WireGroupInvite = { v: 1, t: 'ginvite', group };
  return buildEvent(identity, member, KIND_DM, wire);
}

export function buildSyncEvent(identity: Identity, wire: WireSync): VerifiedEvent {
  const content = encryptFor(identity.sk, identity.pk, JSON.stringify(wire));
  return signEvent(identity.sk, {
    kind: KIND_SYNC,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['d', SYNC_D_TAG]],
    content,
  });
}

export function buildUsernameEvent(identity: Identity, record: UsernameRecord): VerifiedEvent {
  return signEvent(identity.sk, {
    kind: KIND_USERNAME,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['d', `${USERNAME_D_PREFIX}${record.username}`]],
    content: JSON.stringify(record),
  });
}

export function parseUsernameRecord(content: string, pubkey: string): UsernameLookup | null {
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  if (data.v !== 1 || data.t !== 'username') return null;
  const username = safeTrim(data.username, 20).toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(username)) return null;
  const name = safeTrim(data.name, 64) || username;
  const avatar =
    typeof data.avatar === 'string' &&
    data.avatar.startsWith('data:image/') &&
    data.avatar.length <= 45_000
      ? data.avatar
      : undefined;
  return {
    pk: pubkey.toLowerCase(),
    record: {
      v: 1,
      t: 'username',
      username,
      name,
      color: normalizeColor(typeof data.color === 'string' ? data.color : undefined),
      about: safeTrim(data.about, 200) || undefined,
      avatar,
    },
  };
}

export function isEphemeralKind(kind: number): boolean {
  return kind === KIND_PRESENCE || kind === KIND_TYPING || kind === KIND_CALL;
}
