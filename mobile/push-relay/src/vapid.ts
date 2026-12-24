import { verify } from 'node:crypto';
import { decodeBase64url } from './base64url.ts';
import { p256PublicKey } from './device.ts';

export type VapidResult = { ok: true } | { ok: false; status: 401 | 403; code: string };

const missing = (code: string): VapidResult => ({ ok: false, status: 401, code });
const wrong = (code: string): VapidResult => ({ ok: false, status: 403, code });
const MAX_AHEAD_S = 24 * 60 * 60;

function jsonObject(part: string | undefined): Record<string, unknown> | null {
  const bytes = decodeBase64url(part);
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The `t` and `k` of an `Authorization: vapid t=…, k=…` header (RFC 8292), each exactly once. */
function parameters(header: string | undefined): { t: string; k: string } | null {
  const rest = /^vapid +(.+)$/i.exec(header ?? '')?.[1];
  if (!rest) return null;
  const found = new Map<string, string>();
  for (const part of rest.split(',')) {
    const match = /^\s*([A-Za-z]+)\s*=\s*"?([A-Za-z0-9._-]+)"?\s*$/.exec(part);
    if (!match || found.has(match[1]!.toLowerCase())) return null;
    found.set(match[1]!.toLowerCase(), match[2]!);
  }
  const t = found.get('t');
  const k = found.get('k');
  return t && k ? { t, k } : null;
}

/**
 * Checks that the sender holds the private half of the key this device was sealed with. 401: no usable VAPID header.
 * 403: there is one, and it does not allow this send.
 */
export function checkVapid(
  header: string | undefined,
  expected: { audience: string; applicationServerKey: string; now: number },
): VapidResult {
  if (!header) return missing('VAPID_MISSING');
  const given = parameters(header);
  const parts = given?.t.split('.') ?? [];
  const head = jsonObject(parts[0]);
  const claims = jsonObject(parts[1]);
  const signature = decodeBase64url(parts[2]);
  if (!given || parts.length !== 3 || !head || !claims || !signature) return missing('VAPID_MALFORMED');
  if (head.alg !== 'ES256') return wrong('VAPID_ALGORITHM');
  if (given.k !== expected.applicationServerKey) return wrong('VAPID_KEY');
  const key = p256PublicKey(expected.applicationServerKey);
  if (!key || signature.length !== 64
    || !verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, signature)) {
    return wrong('VAPID_SIGNATURE');
  }
  if (claims.aud !== expected.audience) return wrong('VAPID_AUDIENCE');
  const nowS = expected.now / 1000;
  if (typeof claims.exp !== 'number' || !(claims.exp > nowS)) return wrong('VAPID_EXPIRED');
  if (claims.exp > nowS + MAX_AHEAD_S) return wrong('VAPID_EXPIRY_TOO_FAR');
  return { ok: true };
}
