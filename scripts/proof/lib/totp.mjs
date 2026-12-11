// RFC 6238 one-time codes for the made-up people's authenticator, read from
// the otpauth:// URL the server returns at enrolment. Node crypto only.
import { createHmac } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input) {
  const clean = String(input).toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('bad base32 secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function parseOtpauth(url) {
  const u = new URL(url);
  const p = u.searchParams;
  return {
    secret: p.get('secret'),
    digits: Number(p.get('digits') || 6),
    period: Number(p.get('period') || 30),
    algorithm: (p.get('algorithm') || 'SHA1').toLowerCase(),
  };
}

export function totp({ secret, digits = 6, period = 30, algorithm = 'sha1' }, at = Date.now()) {
  const counter = Math.floor(at / 1000 / period);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algorithm, base32Decode(secret)).update(buf).digest();
  const offset = h[h.length - 1] & 0x0f;
  const bin = ((h[offset] & 0x7f) << 24) | (h[offset + 1] << 16) | (h[offset + 2] << 8) | h[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

// A code that stays valid for at least `marginMs`: waits for the next window if
// the current one is about to close, so a typed code is never rejected as late.
export async function freshCode(params, marginMs = 6000) {
  const period = (params.period || 30) * 1000;
  const left = period - (Date.now() % period);
  if (left < marginMs) await new Promise((r) => setTimeout(r, left + 250));
  return totp(params);
}

// Servers usually refuse a code already used in the same window; wait for the next one.
export async function nextWindowCode(params) {
  const period = (params.period || 30) * 1000;
  await new Promise((r) => setTimeout(r, period - (Date.now() % period) + 250));
  return totp(params);
}
