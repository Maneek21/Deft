import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scryptSync } from 'node:crypto';
import { env } from './env.js';

const ALGORITHM = 'aes-256-gcm';
const KEY_SALT = 'deft-salt';
const KEY_LENGTH = 32;
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;

const IV_HEX_PATTERN = /^[0-9a-fA-F]{32}$/;
const TAG_HEX_PATTERN = /^[0-9a-fA-F]{32}$/;
const CIPHERTEXT_HEX_PATTERN = /^[0-9a-fA-F]*$/;

// scrypt is deliberately slow, so the derived key is cached. The cache holds
// a single entry keyed by the secret it was derived from: if
// env.ENCRYPTION_KEY changes, the next call derives the matching key and
// replaces the entry.
let cachedKey: { secret: string; key: Buffer } | null = null;

function getKey(): Buffer {
  const secret = env.ENCRYPTION_KEY;
  if (cachedKey && cachedKey.secret === secret) return cachedKey.key;
  const key = scryptSync(secret, KEY_SALT, KEY_LENGTH);
  cachedKey = { secret, key };
  return key;
}

/** A key for one purpose alone, made out of ENCRYPTION_KEY: it neither encrypts anything nor gives that key away. */
export function derivedKey(purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', getKey(), '', purpose, KEY_LENGTH));
}

function invalidPayload(): Error {
  return new Error('Invalid encrypted payload');
}

export function encrypt(text: string): string {
  const key = getKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');
  return iv.toString('hex') + ':' + tag + ':' + encrypted;
}

export function decrypt(data: string): string {
  if (typeof data !== 'string') throw invalidPayload();
  const parts = data.split(':');
  if (parts.length !== 3) throw invalidPayload();
  const [ivHex, tagHex, encryptedHex] = parts as [string, string, string];

  // Buffer.from(..., 'hex') stops at the first non-hex character and drops a
  // trailing odd digit, so the raw strings are checked before decoding.
  if (!IV_HEX_PATTERN.test(ivHex)) throw invalidPayload();
  if (!TAG_HEX_PATTERN.test(tagHex)) throw invalidPayload();
  if (encryptedHex.length % 2 !== 0 || !CIPHERTEXT_HEX_PATTERN.test(encryptedHex)) {
    throw invalidPayload();
  }

  const key = getKey();
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAuthTag(tag);
  let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}
