export interface Identity {
  sk: string;
  pk: string;
  name: string;
  color: string;
  createdAt: number;
  avatar?: string;
  about?: string;
  username?: string;
}

export type MessageDirection = 'in' | 'out';
export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'failed';
export type AttachmentKind = 'image' | 'video' | 'voice' | 'file';

export interface RemotePart {
  url: string;
  iv: string;
  size: number;
}

export interface RemoteFile {
  server: string;
  key: string;
  parts: RemotePart[];
}

export interface AttachmentMeta {
  id: string;
  kind: AttachmentKind;
  name: string;
  size: number;
  mime: string;
  chunks: number;
  thumb?: string;
  width?: number;
  height?: number;
  duration?: number;
  /** Large files live on a public Blossom server, encrypted per part. */
  remote?: RemoteFile;
  /** Files above the public Blossom limit go directly between online peers. */
  transport?: 'relay' | 'blossom' | 'p2p';
}

export interface Message {
  id: string;
  chatId: string;
  dir: MessageDirection;
  text: string;
  ts: number;
  status: MessageStatus;
  replyTo?: string;
  authorPk?: string;
  authorName?: string;
  authorColor?: string;
  authorAvatar?: string;
  attachment?: AttachmentMeta;
}

export interface MemberProfile {
  name?: string;
  color?: string;
  avatar?: string;
  updatedAt?: number;
}

export interface GroupInfo {
  id: string;
  name: string;
  color: string;
  key: string;
  members: string[];
  createdAt: number;
  createdBy: string;
  description?: string;
  avatar?: string;
  revision?: number;
  updatedAt?: number;
  previousKeys?: string[];
  memberProfiles?: Record<string, MemberProfile>;
}

export interface Contact {
  pk: string;
  name: string;
  color: string;
  addedAt: number;
  lastSeen?: number;
  group?: GroupInfo;
  avatar?: string;
  about?: string;
  username?: string;
  profileUpdatedAt?: number;
}

export type CallMedia = 'audio' | 'video';

export interface CallCandidate {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export type ThemeMode = 'system' | 'light' | 'dark';
export type AccentId = 'indigo' | 'ocean' | 'emerald' | 'sunset' | 'rose' | 'graphite';
export type FontSize = 'small' | 'normal' | 'large';
export type Density = 'cozy' | 'compact';
export type Wallpaper = 'aurora' | 'plain' | 'dots';

export interface Settings {
  theme: ThemeMode;
  accent: AccentId;
  fontSize: FontSize;
  density: Density;
  wallpaper: Wallpaper;
  sound: boolean;
  notifications: boolean;
  messagePreviews: boolean;
  readReceipts: boolean;
  typingIndicator: boolean;
  presence: boolean;
  deviceSync: boolean;
  blossomServer: string;
  turnUrl: string;
  turnUsername: string;
  turnCredential: string;
  relays: string[];
}

export type AppUpdate =
  | { type: 'messages'; chatId: string; refresh?: boolean }
  | { type: 'contacts' }
  | { type: 'unread'; chatId?: string }
  | { type: 'connection' }
  | { type: 'typing'; chatId: string }
  | { type: 'presence'; chatId: string }
  | { type: 'settings' }
  | { type: 'network' };

export interface IncomingNotice {
  chatId: string;
  message: Message;
  contact: Contact;
}

export interface ConnectionSnapshot {
  total: number;
  connected: number;
  connecting: number;
  relays: Array<{ url: string; state: 'connecting' | 'open' | 'closed' }>;
}

export type UpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'none'
  | 'downloading'
  | 'ready'
  | 'error'
  | 'unsupported';

export interface UpdateStatus {
  state: UpdateState;
  version?: string;
  current?: string;
  percent?: number;
  received?: number;
  total?: number;
  notes?: string;
  page?: string;
  error?: string;
  manual?: boolean;
}

export interface DesktopBridge {
  platform: string;
  version: string;
  window: {
    minimize: () => Promise<void>;
    toggleMaximize: () => Promise<boolean>;
    close: () => Promise<void>;
    isMaximized: () => Promise<boolean>;
    onMaximized: (callback: (maximized: boolean) => void) => () => void;
  };
  notify: (title: string, body: string) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  appInfo: () => Promise<{ version: string; platform: string; electron: string }>;
  updates: {
    status: () => Promise<UpdateStatus>;
    check: () => Promise<UpdateStatus>;
    download: () => Promise<UpdateStatus>;
    install: () => Promise<boolean>;
    openPage: () => Promise<boolean>;
    onStatus: (callback: (status: UpdateStatus) => void) => () => void;
  };
}

declare global {
  interface Window {
    plexusDesktop?: DesktopBridge;
  }
}

