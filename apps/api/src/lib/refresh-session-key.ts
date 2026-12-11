import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from './env.js';

/**
 * The rate-limit key for the web session a refresh token belongs to, or null
 * when the token does not verify (wrong signature, expired, not a refresh
 * token). Only a verified session id is used, so a caller cannot invent
 * session ids to get fresh budgets, and the key is a hash: neither the token
 * nor the session id is stored in the limiter.
 */
export function refreshSessionRateLimitKey(token: unknown): string | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > 8192) return null;
  try {
    const payload = jwt.verify(token, env.JWT_REFRESH_SECRET, { algorithms: ['HS256'] });
    if (typeof payload !== 'object' || payload === null) return null;
    const { purpose, sid } = payload as { purpose?: unknown; sid?: unknown };
    if (purpose !== 'web-refresh' || typeof sid !== 'string' || sid.length === 0) return null;
    return `session:${createHash('sha256').update(`deft-refresh-session:${sid}`).digest('hex').slice(0, 32)}`;
  } catch {
    return null;
  }
}
