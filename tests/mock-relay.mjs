#!/usr/bin/env node
/**
 * Minimal in-memory Nostr relay for deterministic end-to-end tests.
 * Supports EVENT / REQ / CLOSE, filter matching, storage and fan-out.
 */
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PLEXUS_RELAY_PORT || 7777);
const MAX_EVENTS = 5000;
const events = [];
const byId = new Map();

function matches(event, filter) {
  if (!filter || typeof filter !== 'object') return false;
  if (Array.isArray(filter.kinds) && !filter.kinds.includes(event.kind)) return false;
  if (Array.isArray(filter.authors) && !filter.authors.includes(event.pubkey)) return false;
  if (Array.isArray(filter.ids) && !filter.ids.includes(event.id)) return false;
  if (typeof filter.since === 'number' && event.created_at < filter.since) return false;
  if (typeof filter.until === 'number' && event.created_at > filter.until) return false;
  if (Array.isArray(filter['#p'])) {
    const hasPeer = event.tags.some((tag) => tag[0] === 'p' && filter['#p'].includes(tag[1]));
    if (!hasPeer) return false;
  }
  if (Array.isArray(filter['#e'])) {
    const hasEvent = event.tags.some((tag) => tag[0] === 'e' && filter['#e'].includes(tag[1]));
    if (!hasEvent) return false;
  }
  if (Array.isArray(filter['#d'])) {
    const hasDTag = event.tags.some((tag) => tag[0] === 'd' && filter['#d'].includes(tag[1]));
    if (!hasDTag) return false;
  }
  return true;
}

function store(event) {
  if (byId.has(event.id)) return false;
  byId.set(event.id, event);
  events.push(event);
  if (events.length > MAX_EVENTS) {
    const removed = events.shift();
    if (removed) byId.delete(removed.id);
  }
  return true;
}

const wss = new WebSocketServer({ port: PORT, host: '127.0.0.1' });

wss.on('connection', (socket) => {
  const subscriptions = new Map();

  const send = (payload) => {
    if (socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      /* ignore */
    }
  };

  socket.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!Array.isArray(message) || typeof message[0] !== 'string') return;

    if (message[0] === 'EVENT') {
      const event = message[1];
      if (
        !event ||
        typeof event.id !== 'string' ||
        typeof event.pubkey !== 'string' ||
        typeof event.sig !== 'string' ||
        typeof event.kind !== 'number' ||
        typeof event.created_at !== 'number' ||
        !Array.isArray(event.tags)
      ) {
        send(['OK', event?.id ?? '', false, 'invalid: bad event']);
        return;
      }
      if (event.content.length > 140_000) {
        send(['OK', event.id, false, 'invalid: too large']);
        return;
      }
      const fresh = store(event);
      send(['OK', event.id, true, fresh ? '' : 'duplicate: already have this event']);
      if (!fresh) return;
      for (const client of wss.clients) {
        if (client === socket) continue;
        if (client.readyState !== 1) continue;
        for (const filters of client.__plexusSubs?.values() ?? []) {
          if (filters.some((filter) => matches(event, filter))) {
            client.send(JSON.stringify(['EVENT', 'live', event]));
            break;
          }
        }
      }
      return;
    }

    if (message[0] === 'REQ') {
      const subId = message[1];
      if (typeof subId !== 'string') return;
      const filters = message.slice(2).filter((filter) => filter && typeof filter === 'object');
      subscriptions.set(subId, filters);
      socket.__plexusSubs = subscriptions;
      const seen = new Set();
      const limit = Math.min(
        500,
        filters.reduce((max, filter) => Math.max(max, Number(filter.limit) || 0), 0) || 500,
      );
      const matched = [];
      for (const event of events) {
        if (seen.has(event.id)) continue;
        if (filters.some((filter) => matches(event, filter))) {
          seen.add(event.id);
          matched.push(event);
        }
      }
      matched.sort((a, b) => b.created_at - a.created_at);
      for (const event of matched.slice(0, limit)) send(['EVENT', subId, event]);
      send(['EOSE', subId]);
      return;
    }

    if (message[0] === 'CLOSE') {
      if (typeof message[1] === 'string') subscriptions.delete(message[1]);
      return;
    }

    if (message[0] === 'AUTH') {
      return;
    }
  });

  socket.on('close', () => {
    subscriptions.clear();
  });
});

wss.on('listening', () => {
  console.log(`[mock-relay] listening on ws://127.0.0.1:${PORT}`);
});

process.on('SIGINT', () => {
  wss.close(() => process.exit(0));
});
process.on('SIGTERM', () => {
  wss.close(() => process.exit(0));
});

