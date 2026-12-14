import crypto from 'node:crypto';

/**
 * Secrets at rest are AES-256-GCM. The ciphertext format is versioned so the key can rotate:
 *   v1:<base64url(iv[12] | tag[16] | ciphertext)>
 * The key is derived from EVERLIT_SECRET_KEY with HKDF, so any long random string works.
 */
const VERSION = 'v1';

export function deriveKey(secret: string): Buffer {
  if (secret.length < 32) throw new Error('EVERLIT_SECRET_KEY must be at least 32 characters');
  return Buffer.from(crypto.hkdfSync('sha256', secret, 'everlit', 'secrets-v1', 32));
}

export function encryptSecret(key: Buffer, plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${VERSION}:${Buffer.concat([iv, tag, ct]).toString('base64url')}`;
}

export function decryptSecret(key: Buffer, value: string): string {
  const [version, body] = value.split(':', 2);
  if (version !== VERSION || !body) throw new Error('unsupported ciphertext format');
  const raw = Buffer.from(body, 'base64url');
  if (raw.length < 28) throw new Error('ciphertext too short');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ct = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/** 32 random bytes, base64url: device tokens, cookies, pairing secrets. */
export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** Tokens are stored only as SHA-256 hashes. */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** A short human-typeable code without ambiguous characters (pairing, Telegram link). */
export function humanCode(length = 8): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
}
