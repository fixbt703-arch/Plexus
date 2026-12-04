import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  changeVaultPassword,
  createVault,
  generateTotpSecret,
  hashRecoveryCode,
  makeRecoveryCode,
  normalizeRecoveryCode,
  otpauthUri,
  totpCode,
  unlockVault,
  verifyRecoveryCode,
  verifyTotp,
  type VaultBlob,
} from '../../src/core/vault';

const SK = '0123456789abcdef'.repeat(4);
const PASSWORD = 'correct horse battery';
const FAST = 50_000;
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

function tamper(blob: VaultBlob, mutate: (bytes: Uint8Array) => void): VaultBlob {
  const bytes = Buffer.from(blob.data, 'base64url');
  mutate(bytes);
  return { ...blob, data: bytes.toString('base64url') };
}

describe('vault encryption', () => {
  it('round-trips the secret key and TOTP secret', async () => {
    const before = Date.now();
    const blob = await createVault(SK, PASSWORD, RFC_SECRET, FAST);

    expect(blob.v).toBe(1);
    expect(blob.kdf).toBe('PBKDF2-SHA256');
    expect(blob.iterations).toBe(FAST);
    expect(Buffer.from(blob.salt, 'base64url')).toHaveLength(16);
    expect(Buffer.from(blob.iv, 'base64url')).toHaveLength(12);
    expect(blob.createdAt).toBeGreaterThanOrEqual(before);

    await expect(unlockVault(blob, PASSWORD)).resolves.toEqual({
      sk: SK,
      totpSecret: RFC_SECRET,
    });
  });

  it('round-trips a large TOTP secret without base64 stack overflows', async () => {
    const secret = 'A'.repeat(200_000);
    const blob = await createVault(SK, PASSWORD, secret, FAST);

    expect(blob.data.length).toBeGreaterThan(200_000);
    await expect(unlockVault(blob, PASSWORD)).resolves.toEqual({ sk: SK, totpSecret: secret });
  });

  it('rejects secp256k1 scalars that cannot produce a public key', async () => {
    await expect(createVault('0'.repeat(64), PASSWORD, null, FAST)).rejects.toThrow(
      /secret key|scalar/i,
    );
    await expect(
      createVault('f'.repeat(64), PASSWORD, null, FAST),
    ).rejects.toThrow(/secret key|scalar/i);
  });

  it('rejects a wrong password without leaking it in the error', async () => {
    const blob = await createVault(SK, PASSWORD, null, FAST);
    const wrong = 'definitely-wrong-password';

    await expect(unlockVault(blob, wrong)).rejects.toThrow(/unlock/i);
    await expect(unlockVault(blob, 'bad')).rejects.toThrow(/unlock/i);
    try {
      await unlockVault(blob, wrong);
    } catch (error) {
      expect(String(error)).not.toContain(wrong);
      expect(String(error)).not.toContain(SK);
    }
  });

  it('rejects tampered ciphertext, IV and salt', async () => {
    const blob = await createVault(SK, PASSWORD, RFC_SECRET, FAST);
    const lastByte = tamper(blob, (bytes) => {
      bytes[bytes.length - 1] ^= 1;
    });
    await expect(unlockVault(lastByte, PASSWORD)).rejects.toThrow(/unlock/i);

    const firstByte = tamper(blob, (bytes) => {
      bytes[0] ^= 1;
    });
    await expect(unlockVault(firstByte, PASSWORD)).rejects.toThrow(/unlock/i);

    const otherIv = Buffer.alloc(12, 7).toString('base64url');
    await expect(unlockVault({ ...blob, iv: otherIv }, PASSWORD)).rejects.toThrow(/unlock/i);

    const otherSalt = Buffer.alloc(16, 9).toString('base64url');
    await expect(unlockVault({ ...blob, salt: otherSalt }, PASSWORD)).rejects.toThrow(/unlock/i);
  });

  it('rejects malformed base64, wrong lengths and invalid metadata', async () => {
    const blob = await createVault(SK, PASSWORD, null, FAST);
    const candidates = [
      { ...blob, data: 'not*base64' },
      { ...blob, data: '' },
      { ...blob, salt: Buffer.alloc(15).toString('base64url') },
      { ...blob, iv: Buffer.alloc(11).toString('base64url') },
      { ...blob, v: 2 },
      { ...blob, kdf: 'scrypt' },
      { ...blob, iterations: 49_999 },
      { ...blob, iterations: 1_000_001 },
      { ...blob, createdAt: Number.NaN },
    ] as unknown as VaultBlob[];

    expect(candidates).toHaveLength(9);
    for (const candidate of candidates) {
      await expect(unlockVault(candidate, PASSWORD)).rejects.toThrow();
    }
  });

  it('changes the password and invalidates the old one', async () => {
    const original = await createVault(SK, PASSWORD, RFC_SECRET, FAST);
    const updated = await changeVaultPassword(original, PASSWORD, 'brand new password');

    expect(updated.iterations).toBe(FAST);
    expect(updated.salt).not.toBe(original.salt);
    expect(updated.iv).not.toBe(original.iv);
    await expect(unlockVault(original, 'brand new password')).rejects.toThrow(/unlock/i);
    await expect(unlockVault(updated, PASSWORD)).rejects.toThrow(/unlock/i);
    await expect(unlockVault(updated, 'brand new password')).resolves.toEqual({
      sk: SK,
      totpSecret: RFC_SECRET,
    });
  });

  it('validates the secret key and password before encrypting', async () => {
    await expect(createVault('abc', PASSWORD, null, FAST)).rejects.toThrow(/secret key/i);
    await expect(createVault('f'.repeat(63), PASSWORD, null, FAST)).rejects.toThrow(
      /secret key/i,
    );
    await expect(createVault('g'.repeat(64), PASSWORD, null, FAST)).rejects.toThrow(
      /secret key/i,
    );
    await expect(createVault(SK, '12345', null, FAST)).rejects.toThrow(/password/i);
    await expect(createVault(SK, '', null, FAST)).rejects.toThrow(/password/i);
  });

  it('clamps iterations on creation and rejects out-of-range blobs on unlock', async () => {
    const low = await createVault(SK, PASSWORD, null, 1_000);
    expect(low.iterations).toBe(50_000);
    await expect(unlockVault(low, PASSWORD)).resolves.toEqual({ sk: SK, totpSecret: null });

    const high = await createVault(SK, PASSWORD, null, 5_000_000);
    expect(high.iterations).toBe(1_000_000);

    await expect(createVault(SK, PASSWORD, null, Number.NaN)).rejects.toThrow(/iteration/i);
  });
});

describe('base32', () => {
  it('round-trips arbitrary bytes, UTF-8 Cyrillic and large arrays', () => {
    const samples = [
      new Uint8Array(0),
      Uint8Array.from([0, 1, 2, 127, 128, 255]),
      new TextEncoder().encode('Привет, мир! 🦊'),
      Uint8Array.from({ length: 1024 }, (_, index) => (index * 37 + 11) & 0xff),
      crypto.getRandomValues(new Uint8Array(257)),
    ];

    for (const sample of samples) {
      const encoded = base32Encode(sample);
      expect(encoded).toMatch(/^[A-Z2-7]*$/);
      expect(base32Decode(encoded)).toEqual(sample);
    }
  });

  it('accepts lower case, spaces, hyphens and padding', () => {
    const expected = base32Decode(RFC_SECRET);
    expect(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq')).toEqual(expected);
    expect(base32Decode('GEZD-GNBV-GY3T-QOJQ-GEZD-GNBV-GY3T-QOJQ')).toEqual(expected);
    expect(base32Decode(`${RFC_SECRET}====`)).toEqual(expected);
  });

  it('rejects invalid base32 characters and lengths', () => {
    expect(() => base32Decode('0189')).toThrow(/base32/i);
    expect(() => base32Decode('A')).toThrow(/base32/i);
    expect(() => base32Decode('ABC')).toThrow(/base32/i);
    expect(() => base32Decode('ABC=DEF')).toThrow(/base32/i);
  });

  it('generates 20-byte base32 secrets by default', () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]+$/);
    expect(secret).not.toContain('=');
    expect(base32Decode(secret)).toHaveLength(20);
    expect(base32Decode(generateTotpSecret(10))).toHaveLength(10);
  });
});

describe('TOTP (RFC 6238)', () => {
  it('matches the SHA-1 reference vectors', async () => {
    expect(await totpCode(RFC_SECRET, 59_000)).toBe('287082');
    expect(await totpCode(RFC_SECRET, 59_000, 8)).toBe('94287082');

    const vectors: Array<[number, string]> = [
      [59_000, '287082'],
      [1_111_111_109_000, '081804'],
      [1_111_111_111_000, '050471'],
      [1_234_567_890_000, '005924'],
      [2_000_000_000_000, '279037'],
      [20_000_000_000_000, '353130'],
    ];
    for (const [timestamp, expected] of vectors) {
      expect(await totpCode(RFC_SECRET, timestamp)).toBe(expected);
    }
  });

  it('accepts adjacent periods inside the window and rejects outside it', async () => {
    const code = await totpCode(RFC_SECRET, 59_000);

    expect(await verifyTotp(RFC_SECRET, code, 59_000)).toBe(true);
    expect(await verifyTotp(RFC_SECRET, code, 89_000)).toBe(true);
    expect(await verifyTotp(RFC_SECRET, code, 29_000)).toBe(true);
    expect(await verifyTotp(RFC_SECRET, code, 119_000)).toBe(false);
    expect(await verifyTotp(RFC_SECRET, code, 89_000, 0)).toBe(false);
    expect(await verifyTotp(RFC_SECRET, code, 59_000, 2)).toBe(true);
  });

  it('rejects malformed, partial and wrong codes', async () => {
    const code = await totpCode(RFC_SECRET, 59_000);

    expect(await verifyTotp(RFC_SECRET, '287083', 59_000, 0)).toBe(false);
    expect(await verifyTotp(RFC_SECRET, 'abcdef', 59_000)).toBe(false);
    expect(await verifyTotp(RFC_SECRET, '', 59_000)).toBe(false);
    expect(await verifyTotp(RFC_SECRET, code.slice(0, 5), 59_000)).toBe(false);
    expect(await verifyTotp(RFC_SECRET, code, 59_000, -1)).toBe(false);
  });
});

describe('otpauth URI', () => {
  it('builds a properly URL-encoded URI', () => {
    const uri = otpauthUri(RFC_SECRET.toLowerCase(), 'Аня Ли');

    expect(uri).toBe(
      'otpauth://totp/Plexus%3A%D0%90%D0%BD%D1%8F%20%D0%9B%D0%B8' +
        `?secret=${RFC_SECRET}&issuer=Plexus&algorithm=SHA1&digits=6&period=30`,
    );
  });

  it('uses a custom issuer in both the label and the parameter', () => {
    const uri = otpauthUri(RFC_SECRET, 'bob@example.com', 'Acme Corp');

    expect(uri).toContain('/Acme%20Corp%3Abob%40example.com?');
    expect(uri).toContain('&issuer=Acme%20Corp&');
    expect(uri).not.toContain(' ');
  });
});

describe('recovery codes', () => {
  it('generates grouped base32 codes', () => {
    expect(makeRecoveryCode()).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
    expect(makeRecoveryCode(2, 8)).toMatch(/^[A-Z2-7]{8}-[A-Z2-7]{8}$/);
  });

  it('normalizes case and separators', () => {
    expect(normalizeRecoveryCode(' abcd-efgh 2345 ')).toBe('ABCDEFGH2345');
    expect(normalizeRecoveryCode('abcd efgh-2345')).toBe('ABCDEFGH2345');
    expect(normalizeRecoveryCode('')).toBe('');
  });

  it('hashes with the domain prefix and verifies', async () => {
    const code = makeRecoveryCode();
    const normalized = normalizeRecoveryCode(code);
    const expected = createHash('sha256')
      .update(`plexus-recovery-v1:${normalized}`)
      .digest('hex');
    const hash = await hashRecoveryCode(code);

    expect(hash).toBe(expected);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyRecoveryCode(code.toLowerCase(), hash)).toBe(true);
    expect(await verifyRecoveryCode(code.replace(/-/g, ' '), hash.toUpperCase())).toBe(true);
    expect(await verifyRecoveryCode('AAAA-BBBB-CCCC-DDDD', hash)).toBe(false);
    expect(await verifyRecoveryCode(code, 'not-a-hash')).toBe(false);
    expect(await verifyRecoveryCode('', hash)).toBe(false);
  });
});
