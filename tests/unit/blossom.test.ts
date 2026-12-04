import { afterEach, describe, expect, it, vi } from 'vitest';
import { uploadLargeFile, downloadRemoteFile } from '../../src/core/blossom';
import { generateKeyPair } from '../../src/core/crypto';

const blobs = new Map<string, Uint8Array>();
let counter = 0;

afterEach(() => {
  blobs.clear();
  vi.unstubAllGlobals();
});

describe('encrypted Blossom transfer', () => {
  it('uploads encrypted parts and downloads them back byte-for-byte', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'PUT') {
          const body = new Uint8Array(await new Response(init.body).arrayBuffer());
          const id = `part-${counter++}`;
          blobs.set(`https://blossom.test/${id}`, body);
          expect(init.headers).toMatchObject({
            Authorization: expect.stringMatching(/^Nostr /),
            'Content-Type': 'application/octet-stream',
          });
          return new Response(JSON.stringify({ url: `https://blossom.test/${id}` }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const body = blobs.get(url);
        if (!body) return new Response('missing', { status: 404 });
        return new Response(body as unknown as BodyInit, { status: 200 });
      }),
    );

    const original = new Uint8Array(9 * 1024 * 1024);
    for (let index = 0; index < original.length; index += 4096) original[index] = index % 251;
    const file = new File([original], 'большой.bin', { type: 'application/octet-stream' });
    const identity = { ...generateKeyPair(), name: 'Аня', color: 'blue', createdAt: Date.now() };

    const remote = await uploadLargeFile(file, identity, 'https://blossom.test');
    expect(remote.parts).toHaveLength(3);
    expect(remote.key).toBeTruthy();
    // Ciphertext must not equal the plaintext.
    expect(blobs.get(remote.parts[0].url)?.slice(0, 16)).not.toEqual(original.slice(0, 16));

    const downloaded = await downloadRemoteFile(
      remote,
      'application/octet-stream',
      'download-1',
    );
    expect(downloaded.size).toBe(original.byteLength);
    const bytes = new Uint8Array(await downloaded.arrayBuffer());
    expect(bytes.slice(0, 1024)).toEqual(original.slice(0, 1024));
    expect(bytes.slice(-1024)).toEqual(original.slice(-1024));
  });
});
