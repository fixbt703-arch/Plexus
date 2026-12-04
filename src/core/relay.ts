import type { Event, VerifiedEvent } from 'nostr-tools/pure';
import type { ConnectionSnapshot } from '../types';
import { verifySignedEvent } from './crypto';

export interface NostrFilter {
  ids?: string[];
  kinds?: number[];
  authors?: string[];
  since?: number;
  until?: number;
  limit?: number;
  '#p'?: string[];
  '#d'?: string[];
}

export type RelayState = 'connecting' | 'open' | 'closed';
export type PublishResult = 'ok' | 'fail';

interface PendingPublish {
  event: VerifiedEvent;
  ok: number;
  fail: number;
  timer: ReturnType<typeof setTimeout>;
  resolvers: Array<(result: PublishResult) => void>;
}

const PUBLISH_TIMEOUT = 7000;
const OFFLINE_PUBLISH_TIMEOUT = 2500;
const MAX_RELAYS = 12;
const MAX_SEEN = 10_000;
const MAX_EVENT_BYTES = 140_000;

export function normalizeRelayUrl(value: string): string | null {
  const url = value.trim();
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

function relayKey(url: string): string {
  return url.trim();
}

export class RelayPool {
  private urls: string[] = [];
  private conns = new Map<string, RelayConn>();
  private filters: NostrFilter[] = [];
  private seen = new Set<string>();
  private pending = new Map<string, PendingPublish>();
  private started = false;
  private disposed = false;
  private onEvent: (event: VerifiedEvent, relay: string) => void;
  private onStatus: () => void;
  private onlineHandler = () => this.reconnectAll();

  constructor(options: {
    urls: string[];
    filters?: NostrFilter[];
    onEvent: (event: VerifiedEvent, relay: string) => void;
    onStatus?: () => void;
  }) {
    this.onEvent = options.onEvent;
    this.onStatus = options.onStatus ?? (() => {});
    this.filters = options.filters ?? [];
    this.urls = this.cleanUrls(options.urls);
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onlineHandler);
    }
  }

  private cleanUrls(urls: string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of urls) {
      const normalized = normalizeRelayUrl(raw);
      if (!normalized) continue;
      const key = relayKey(normalized);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(normalized);
      if (out.length >= MAX_RELAYS) break;
    }
    return out;
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    for (const url of this.urls) this.ensureConn(url);
    this.onStatus();
  }

  stop(): void {
    this.disposed = true;
    this.started = false;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onlineHandler);
    }
    for (const conn of this.conns.values()) conn.close();
    this.conns.clear();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      for (const resolve of pending.resolvers) resolve('fail');
    }
    this.pending.clear();
    this.onStatus();
  }

  setUrls(urls: string[]): void {
    const next = this.cleanUrls(urls);
    if (next.join('|') === this.urls.join('|')) return;
    const nextSet = new Set(next);
    for (const [key, conn] of this.conns) {
      if (!nextSet.has(key)) {
        conn.close();
        this.conns.delete(key);
      }
    }
    this.urls = next;
    if (this.started) {
      for (const url of next) this.ensureConn(url);
    }
    this.onStatus();
  }

  setFilters(filters: NostrFilter[]): void {
    this.filters = filters;
    if (!this.started) return;
    for (const conn of this.conns.values()) {
      if (conn.state === 'open') conn.resubscribe();
    }
    this.onStatus();
  }

  getUrls(): string[] {
    return [...this.urls];
  }

  private ensureConn(url: string): RelayConn {
    const key = relayKey(url);
    const existing = this.conns.get(key);
    if (existing) return existing;
    const conn = new RelayConn(this, url);
    this.conns.set(key, conn);
    if (this.started) conn.connect();
    return conn;
  }

  private reconnectAll(): void {
    if (!this.started) return;
    for (const conn of this.conns.values()) {
      if (conn.state === 'closed') conn.connect(true);
    }
  }

  getOpenCount(): number {
    let count = 0;
    for (const conn of this.conns.values()) if (conn.state === 'open') count++;
    return count;
  }

  snapshot(): ConnectionSnapshot {
    const relays: ConnectionSnapshot['relays'] = [];
    let connected = 0;
    let connecting = 0;
    for (const url of this.urls) {
      const conn = this.conns.get(url);
      const state = conn?.state ?? 'closed';
      if (state === 'open') connected++;
      if (state === 'connecting') connecting++;
      relays.push({ url, state });
    }
    return { total: this.urls.length, connected, connecting, relays };
  }

  publish(event: VerifiedEvent): Promise<PublishResult> {
    if (this.disposed) return Promise.resolve('fail');
    const existing = this.pending.get(event.id);
    if (existing) {
      return new Promise((resolve) => existing.resolvers.push(resolve));
    }
    const open = this.openConns();
    return new Promise((resolve) => {
      const pending: PendingPublish = {
        event,
        ok: 0,
        fail: 0,
        resolvers: [resolve],
        timer: setTimeout(
          () => this.settle(event.id, 'fail'),
          open.length ? PUBLISH_TIMEOUT : OFFLINE_PUBLISH_TIMEOUT,
        ),
      };
      this.pending.set(event.id, pending);
      for (const conn of open) conn.send(['EVENT', event]);
      if (!open.length) this.onStatus();
    });
  }

  private openConns(): RelayConn[] {
    const out: RelayConn[] = [];
    for (const conn of this.conns.values()) if (conn.state === 'open') out.push(conn);
    return out;
  }

  private settle(eventId: string, result: PublishResult): void {
    const pending = this.pending.get(eventId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(eventId);
    for (const resolve of pending.resolvers) resolve(result);
    pending.resolvers = [];
    this.onStatus();
  }

  handlePublishAck(eventId: string, accepted: boolean): void {
    const pending = this.pending.get(eventId);
    if (!pending) return;
    if (accepted) {
      pending.ok++;
      this.settle(eventId, 'ok');
      return;
    }
    pending.fail++;
    const open = this.getOpenCount();
    if (pending.ok === 0 && open > 0 && pending.fail >= open) {
      this.settle(eventId, 'fail');
    }
  }

  handleEvent(raw: unknown, relay: string): void {
    if (!raw || typeof raw !== 'object') return;
    const event = raw as Event;
    if (
      typeof event.id !== 'string' ||
      typeof event.pubkey !== 'string' ||
      typeof event.sig !== 'string' ||
      typeof event.content !== 'string' ||
      typeof event.kind !== 'number' ||
      typeof event.created_at !== 'number' ||
      !Array.isArray(event.tags)
    ) {
      return;
    }
    if (event.content.length > MAX_EVENT_BYTES) return;
    if (this.seen.has(event.id)) return;
    if (!verifySignedEvent(event)) return;
    this.seen.add(event.id);
    if (this.seen.size > MAX_SEEN) {
      const first = this.seen.values().next().value;
      if (typeof first === 'string') this.seen.delete(first);
    }
    try {
      this.onEvent(event, relay);
    } catch (error) {
      console.warn('[plexus] event handler failed', error);
    }
  }

  handleConnOpen(_conn: RelayConn): void {
    if (!this.pending.size) {
      this.onStatus();
      return;
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.timer = setTimeout(() => this.settle(pending.event.id, 'fail'), PUBLISH_TIMEOUT);
      try {
        _conn.send(['EVENT', pending.event]);
      } catch {
        /* ignore */
      }
    }
    this.onStatus();
  }

  handleConnStateChange(): void {
    this.onStatus();
  }

  getFilters(): NostrFilter[] {
    return this.filters;
  }
}

class RelayConn {
  state: RelayState = 'closed';
  private ws: WebSocket | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closedByUser = false;
  private readonly pool: RelayPool;
  private readonly url: string;

  constructor(pool: RelayPool, url: string) {
    this.pool = pool;
    this.url = url;
  }

  connect(immediate = false): void {
    if (this.closedByUser) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (immediate) this.attempt = 0;
    this.state = 'connecting';
    this.pool.handleConnStateChange();

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.state = 'closed';
      this.pool.handleConnStateChange();
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.state = 'open';
      this.attempt = 0;
      this.sendFilters();
      this.pool.handleConnOpen(this);
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      this.handleMessage(event.data);
    };
    ws.onerror = () => {
      /* the close handler drives reconnects */
    };
    ws.onclose = () => {
      const wasOpen = this.state === 'open';
      this.state = 'closed';
      this.ws = null;
      this.pool.handleConnStateChange();
      if (wasOpen || this.attempt > 0) this.scheduleReconnect();
      else this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.timer) return;
    this.attempt++;
    const base = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt - 1, 5));
    const delay = base + Math.floor(Math.random() * 500);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }

  private sendFilters(): void {
    const filters = this.pool.getFilters();
    filters.forEach((filter, index) => {
      this.send(['REQ', `plexus-${index}`, filter]);
    });
  }

  resubscribe(): void {
    const filters = this.pool.getFilters();
    filters.forEach((_filter, index) => {
      this.send(['CLOSE', `plexus-${index}`]);
    });
    this.sendFilters();
  }

  send(message: unknown[]): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(message));
    } catch {
      /* ignore */
    }
  }

  private handleMessage(data: string): void {
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!Array.isArray(message) || message.length < 2) return;
    const type = message[0];
    if (type === 'EVENT' && message.length >= 3) {
      this.pool.handleEvent(message[2], this.url);
      return;
    }
    if (type === 'OK' && message.length >= 3) {
      const id = message[1];
      if (typeof id === 'string') this.pool.handlePublishAck(id, message[2] === true);
      return;
    }
    if (type === 'AUTH' || type === 'NOTICE' || type === 'EOSE' || type === 'CLOSED') {
      return;
    }
  }

  close(): void {
    this.closedByUser = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.state = 'closed';
  }
}
