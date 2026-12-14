import { describe, expect, it } from 'vitest';
import {
  decryptSecret,
  deriveKey,
  encryptSecret,
  hashToken,
  humanCode,
  randomToken,
  safeEqual,
} from './index.js';

const key = deriveKey('x'.repeat(40));

describe('secret encryption', () => {
  it('round-trips', () => {
    const ct = encryptSecret(key, 'sk-test-123');
    expect(ct.startsWith('v1:')).toBe(true);
    expect(ct).not.toContain('sk-test-123');
    expect(decryptSecret(key, ct)).toBe('sk-test-123');
  });

  it('uses a fresh IV each time', () => {
    expect(encryptSecret(key, 'a')).not.toBe(encryptSecret(key, 'a'));
  });

  it('rejects tampered ciphertext and the wrong key', () => {
    const ct = encryptSecret(key, 'secret');
    const raw = Buffer.from(ct.slice(3), 'base64url');
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 1;
    expect(() => decryptSecret(key, `v1:${raw.toString('base64url')}`)).toThrow();
    expect(() => decryptSecret(deriveKey('y'.repeat(40)), ct)).toThrow();
    expect(() => decryptSecret(key, 'v0:abc')).toThrow(/unsupported/);
  });

  it('refuses a short key', () => {
    expect(() => deriveKey('short')).toThrow();
  });
});

describe('tokens', () => {
  it('generates 32-byte tokens and stable hashes', () => {
    const t = randomToken();
    expect(Buffer.from(t, 'base64url')).toHaveLength(32);
    expect(hashToken(t)).toBe(hashToken(t));
    expect(hashToken(t)).not.toBe(t);
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(humanCode()).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  });
});
