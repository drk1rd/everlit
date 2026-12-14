import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from './password.js';
import { RateLimiter } from './rate-limit.js';
import { base32Decode, base32Encode, otpauthUri, totpAt, verifyTotp } from './totp.js';

describe('TOTP', () => {
  // RFC 6238 appendix B, SHA-1, secret "12345678901234567890".
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  it('matches the RFC test vectors', () => {
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(totpAt(secret, 59_000)).toBe('287082');
    expect(totpAt(secret, 1_111_111_109_000)).toBe('081804');
    expect(totpAt(secret, 2_000_000_000_000)).toBe('279037');
    expect(base32Decode(secret).toString()).toBe('12345678901234567890');
  });
  it('accepts one step of drift and nothing else', () => {
    const t = 1_700_000_000_000;
    expect(verifyTotp(secret, totpAt(secret, t - 30_000), t)).toBe(true);
    expect(verifyTotp(secret, totpAt(secret, t - 90_000), t)).toBe(false);
    expect(verifyTotp(secret, 'abcdef', t)).toBe(false);
    expect(otpauthUri(secret, 'Sam')).toContain('secret=GEZDGNBV');
  });
});

describe('passwords', () => {
  it('hashes with a salt and verifies', async () => {
    const a = await hashPassword('correct horse battery');
    const b = await hashPassword('correct horse battery');
    expect(a).not.toBe(b);
    expect(a.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('correct horse battery', a)).toBe(true);
    expect(await verifyPassword('wrong', a)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
  });
});

describe('RateLimiter', () => {
  it('limits per key per window', () => {
    const r = new RateLimiter(2, 1000);
    expect([r.hit('a', 0), r.hit('a', 1), r.hit('a', 2), r.hit('b', 2)]).toEqual([
      true,
      true,
      false,
      true,
    ]);
    expect(r.hit('a', 1001)).toBe(true);
  });
});
