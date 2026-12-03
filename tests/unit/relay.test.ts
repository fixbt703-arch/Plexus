import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { RelayPool } from '../../src/core/relay';

interface TestRelay {
  wss: WebSocketServer;
  url: string;
  received: any[];
  close: () => Promise<void>;
}

async function startRelay(): Promise<TestRelay> {
  const received: any[] = [];
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const port = (wss.address() as AddressInfo).port;
  wss.on('connection', (socket: WsSocket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      if (message[0] === 'EVENT') {
        const event = message[1];
        received.push(event);
        socket.send(JSON.stringify(['OK', event.id, true, '']));
        for (const client of wss.clients) {
          client.send(JSON.stringify(['EVENT', 'plexus-0', event]));
        }
      } else if (message[0] === 'REQ') {
        socket.send(JSON.stringify(['EOSE', message[1]]));
      }
    });
  });
  return {
    wss,
    url: `ws://127.0.0.1:${port}`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      }),
  };
}

function waitFor(predicate: () => boolean, timeout = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeout) {
        clearInterval(timer);
        reject(new Error('timeout'));
      }
    }, 50);
  });
}

let relay: TestRelay | null = null;
let pool: RelayPool | null = null;

afterEach(async () => {
  pool?.stop();
  pool = null;
  await relay?.close();
  relay = null;
});

describe('relay pool', () => {
  it('connects, subscribes and publishes with an OK ack', async () => {
    relay = await startRelay();
    const secret = generateSecretKey();
    const pubkey = getPublicKey(secret);
    const receivedIds: string[] = [];
    pool = new RelayPool({
      urls: [relay.url],
      filters: [{ kinds: [4], '#p': [pubkey] }],
      onEvent: (event) => receivedIds.push(event.id),
    });
    pool.start();
    await waitFor(() => pool!.snapshot().connected === 1);

    const event = finalizeEvent(
      { kind: 4, created_at: Math.floor(Date.now() / 1000), tags: [['p', pubkey]], content: 'ciphertext' },
      secret,
    );
    const result = await pool.publish(event);
    expect(result).toBe('ok');
    expect(relay.received).toHaveLength(1);
    await waitFor(() => receivedIds.includes(event.id));
  });

  it('rejects invalid signatures from a relay', async () => {
    relay = await startRelay();
    const receivedIds: string[] = [];
    pool = new RelayPool({
      urls: [relay.url],
      filters: [{ kinds: [4] }],
      onEvent: (event) => receivedIds.push(event.id),
    });
    pool.start();
    await waitFor(() => pool!.snapshot().connected === 1);

    const socket = Array.from(relay.wss.clients)[0];
    socket.send(
      JSON.stringify([
        'EVENT',
        'plexus-0',
        {
          id: 'f'.repeat(64),
          pubkey: 'e'.repeat(64),
          created_at: Math.floor(Date.now() / 1000),
          kind: 4,
          tags: [],
          content: 'fake',
          sig: '0'.repeat(128),
        },
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(receivedIds).toHaveLength(0);
  });

  it('returns fail quickly when there are no relays available', async () => {
    const secret = generateSecretKey();
    pool = new RelayPool({
      urls: ['ws://127.0.0.1:1'],
      onEvent: () => {},
    });
    pool.start();
    const event = finalizeEvent(
      { kind: 4, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'x' },
      secret,
    );
    const started = Date.now();
    const result = await pool.publish(event);
    expect(result).toBe('fail');
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
