/**
 * Incoming channel webhooks (167 HOOKS H1): the parts with no database. The
 * token format, its hash, and the per-hook, per-workspace and per-IP limits.
 * See lib/channel-hooks.ts.
 */
import { createHash, randomBytes } from 'node:crypto';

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
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - tokens) / perMs / 1000)) };
  }

  private prune(now: number, limits: AllowanceLimits) {
    if (this.buckets.size < 10_000) return;
    const perMs = limits.perMinute / 60_000;
    for (const [key, bucket] of this.buckets) {
      if (bucket.tokens + (now - bucket.at) * perMs >= limits.burst) this.buckets.delete(key);
    }
  }
}
