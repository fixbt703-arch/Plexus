import { describe, expect, it } from 'vitest';
import { encodeNpub, generateKeyPair } from '../../src/core/crypto';
import { makeInvite, parseInvite } from '../../src/core/invite';

describe('invite codes', () => {
  it('round-trips profile data including Cyrillic and emoji', () => {
    const { pk } = generateKeyPair();
    const code = makeInvite({ pk, name: 'Аня 🦊', color: 'violet' });
    expect(code.startsWith('PLEXUS1.')).toBe(true);
    expect(code).not.toContain('Аня');
    expect(parseInvite(code)).toEqual({ pk, name: 'Аня 🦊', color: 'violet' });
  });

  it('finds a code inside a longer message', () => {
    const { pk } = generateKeyPair();
    const code = makeInvite({ pk, name: 'Боб', color: 'green' });
    const text = `Привет! Добавь меня в Plexus:\n${code}\nСпасибо`;
    expect(parseInvite(text)).toMatchObject({ pk, name: 'Боб', color: 'green' });
  });

  it('accepts npub and raw hex pubkeys', () => {
    const { pk } = generateKeyPair();
    expect(parseInvite(encodeNpub(pk))).toMatchObject({ pk });
    expect(parseInvite(pk.toUpperCase())).toMatchObject({ pk });
  });

  it('rejects garbage and malformed codes', () => {
    expect(parseInvite('')).toBeNull();
    expect(parseInvite('привет, как дела?')).toBeNull();
    expect(parseInvite('PLEXUS1.%%%%')).toBeNull();
    expect(parseInvite('PLEXUS1.' + btoa('{"p":"not-a-key"}').replace(/=+$/, ''))).toBeNull();
  });

  it('normalizes unknown colors', () => {
    const { pk } = generateKeyPair();
    expect(parseInvite(makeInvite({ pk, name: 'X', color: 'chartreuse' }))?.color).toBe('blue');
  });
});
