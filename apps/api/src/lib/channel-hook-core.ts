/**
 * Incoming channel webhooks (167 HOOKS H1): the parts with no database. The
 * token format, its hash, and the per-hook, per-workspace and per-IP limits.
 * See lib/channel-hooks.ts.
 */
import { createHash, randomBytes } from 'node:crypto';
import { MAX_MESSAGE_CONTENT_LENGTH, MESSAGE_TOO_LONG_RESPONSE, SLACK_PAYLOAD_TEXT_MAX } from '@deft/shared';

export const HOOK_TOKEN_PREFIX = 'dhk_';

export function generateHookToken(): string {
  return `${HOOK_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function hashHookToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function hookTokenLast4(token: string): string {
  return token.slice(-4);
}

// ─── limits ───────────────────────────────────────────────────────────────

export type ChannelHookLimits = { ipPerMinute: number; hookPerMinute: number; hookBurst: number; orgPerMinute: number };

function positiveInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  const value = Number.parseInt(raw, 10);
  return value > 0 ? value : fallback;
}

/** Deployment defaults; each can be changed by setting. Read on every request. */
export function channelHookLimits(env: Record<string, string | undefined> = process.env): ChannelHookLimits {
  return {
    ipPerMinute: positiveInt(env, 'DEFT_CHANNEL_HOOK_IP_RATE_LIMIT_PER_MINUTE', 600),
    hookPerMinute: positiveInt(env, 'DEFT_CHANNEL_HOOK_RATE_LIMIT_PER_MINUTE', 60),
    hookBurst: positiveInt(env, 'DEFT_CHANNEL_HOOK_BURST', 20),
    orgPerMinute: positiveInt(env, 'DEFT_CHANNEL_HOOK_ORG_RATE_LIMIT_PER_MINUTE', 300),
  };
}

type AllowanceLimits = { perMinute: number; burst: number };
export type AllowanceAnswer = { ok: true } | { ok: false; retryAfterSeconds: number };

/** A token bucket per key, in process (Deft runs one app instance). */
export class HookAllowance {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly limits: AllowanceLimits, private readonly now: () => number = Date.now) {}

  take(key: string, limits: AllowanceLimits = this.limits): AllowanceAnswer {
    const now = this.now();
    const perMs = limits.perMinute / 60_000;
    const bucket = this.buckets.get(key) ?? { tokens: limits.burst, at: now };
    const tokens = Math.min(limits.burst, bucket.tokens + Math.max(0, now - bucket.at) * perMs);
    if (tokens >= 1) {
      this.buckets.set(key, { tokens: tokens - 1, at: now });
      this.prune(now, limits);
      return { ok: true };
    }
    this.buckets.set(key, { tokens, at: now });
    return this.refusal(tokens, perMs);
  }

  /** The answer take() would give, without taking anything. */
  peek(key: string, limits: AllowanceLimits = this.limits): AllowanceAnswer {
    const bucket = this.buckets.get(key);
    if (!bucket) return { ok: true };
    const perMs = limits.perMinute / 60_000;
    const tokens = Math.min(limits.burst, bucket.tokens + Math.max(0, this.now() - bucket.at) * perMs);
    return tokens >= 1 ? { ok: true } : this.refusal(tokens, perMs);
  }

  private refusal(tokens: number, perMs: number): AllowanceAnswer {
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - tokens) / perMs / 1000)) };
  }

  /** Full buckets are dropped once there are many; if every one is in use,
   * the oldest half goes, so the map stays bounded. */
  private prune(now: number, limits: AllowanceLimits) {
    if (this.buckets.size < 10_000) return;
    const perMs = limits.perMinute / 60_000;
    for (const [key, bucket] of this.buckets) {
      if (bucket.tokens + (now - bucket.at) * perMs >= limits.burst) this.buckets.delete(key);
    }
    if (this.buckets.size < 10_000) return;
    let drop = this.buckets.size / 2;
    for (const key of this.buckets.keys()) {
      if (drop-- <= 0) break;
      this.buckets.delete(key);
    }
  }
}

// ─── the per-IP count ─────────────────────────────────────────────────────

const ipStrikes = new WeakSet<Request>();

/** Marks a request the per-IP limit counts: a failed lookup (unknown id,
 * wrong token, revoked hook, gone channel) or a raw body over the size
 * limit. Everything after the token check is limited per hook and per
 * workspace instead, so a sender shared by many workspaces is never cut off
 * by one workspace's traffic. */
export function markChannelHookIpStrike(request: Request): void {
  ipStrikes.add(request);
}

export function isChannelHookIpStrike(request: Request): boolean {
  return ipStrikes.has(request);
}

// ─── converted text ───────────────────────────────────────────────────────

export type HookContentRefusal = { status: 400 | 413; error: string; code: string };

const NO_TEXT: HookContentRefusal = { status: 400, error: 'No text to post', code: 'NO_TEXT' };
const TEXT_TOO_LONG: HookContentRefusal = {
  status: 413,
  error: `Webhook text is too long (${SLACK_PAYLOAD_TEXT_MAX.toLocaleString('en-US')} characters max).`,
  code: 'MESSAGE_TOO_LONG',
};
const INVALID_TEXT: HookContentRefusal = { status: 400, error: 'The text holds a character that cannot be stored', code: 'INVALID_TEXT' };

/** Why converted text (null or empty: nothing to post) can't be posted, or
 * null when it can; `textTooLong` when the payload held more text than
 * SLACK_PAYLOAD_TEXT_MAX and was not converted. Judged before the post's
 * transaction opens. */
export function hookContentRefusal(content: string | null, textTooLong = false): HookContentRefusal | null {
  if (textTooLong) return TEXT_TOO_LONG;
  if (!content) return NO_TEXT;
  if (content.length > MAX_MESSAGE_CONTENT_LENGTH) return { status: 413, ...MESSAGE_TOO_LONG_RESPONSE };
  // A text column can't hold U+0000: the insert would fail as a server error.
  if (content.includes('\u0000')) return INVALID_TEXT;
  return null;
}

// ─── names ────────────────────────────────────────────────────────────────

export const HOOK_NAME_MAX = 80;

export type HookNameRefusal = { status: 400; error: string; code: string };

/** What a name reads as: compatibility forms folded (fullwidth letters),
 * invisible characters (format characters such as zero-width spaces and
 * direction marks, and the rest of Unicode's default-ignorable ones such as
 * variation selectors and fillers), the Braille blank and spaces dropped,
 * lowercased. Letters from other scripts that look alike are not folded. */
function nameAsRead(name: string): string {
  return name.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Z}\s\u2800]/gu, '').toLowerCase();
}

/** A name for a hook, or why not, given the names reserved for the
 * workspace's AI assistant (Defty and Deft always are). A name is compared
 * by what it reads as, so hidden characters can't make it pass for one. */
export function checkHookNameShape(raw: unknown, reserved: readonly string[]): { name: string } | HookNameRefusal {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || name.length > HOOK_NAME_MAX) {
    return { status: 400, error: `Give the webhook a name of 1 to ${HOOK_NAME_MAX} characters`, code: 'VALIDATION_ERROR' };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(name)) {
    return { status: 400, error: 'The name cannot hold line breaks or control characters', code: 'VALIDATION_ERROR' };
  }
  // Embeddings, overrides and isolates reorder the text shown around them.
  if (/[\u202a-\u202e\u2066-\u2069]/.test(name)) {
    return { status: 400, error: 'The name cannot hold text-direction controls', code: 'VALIDATION_ERROR' };
  }
  const read = nameAsRead(name);
  if (!read) return { status: 400, error: 'Give the webhook a name with visible characters', code: 'VALIDATION_ERROR' };
  const taken = new Set(['defty', 'deft', ...reserved].map(nameAsRead).filter(Boolean));
  if (taken.has(read)) {
    return { status: 400, error: 'That name belongs to the workspace\'s AI assistant. Choose another.', code: 'RESERVED_NAME' };
  }
  return { name };
}
