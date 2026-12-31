// In-memory store — fine for single-instance self-host. If we ever ship
// multi-instance, swap to the hono-rate-limiter Redis store.
import { rateLimiter } from 'hono-rate-limiter';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { createRateLimitClientKey } from '../lib/invite-client-ip.js';
import { channelHookLimits, isChannelHookIpStrike } from '../lib/channel-hook-core.js';

const isProduction = process.env.NODE_ENV === 'production';

function positiveIntFrom(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveIntFromEnv(name: string, fallback: number): number {
  return positiveIntFrom(process.env, name, fallback);
}

export interface OAuthPublicRateLimits {
  registerIp: number;
  registerGlobal: number;
  tokenIp: number;
  tokenGlobal: number;
}

export function resolveOAuthPublicRateLimits(
  env: Record<string, string | undefined> = process.env,
  prod: boolean = isProduction,
): OAuthPublicRateLimits {
  const legacyBase = positiveIntFrom(env, 'DEFT_OAUTH_PUBLIC_RATE_LIMIT_PER_MINUTE', 0);
  return {
    registerIp: positiveIntFrom(
      env,
      'DEFT_OAUTH_REGISTER_IP_RATE_LIMIT_PER_MINUTE',
      legacyBase > 0 ? legacyBase : (prod ? 10 : 120),
    ),
    registerGlobal: positiveIntFrom(
      env,
      'DEFT_OAUTH_REGISTER_GLOBAL_RATE_LIMIT_PER_MINUTE',
      legacyBase > 0 ? legacyBase : (prod ? 300 : 1200),
    ),
    tokenIp: positiveIntFrom(
      env,
      'DEFT_OAUTH_TOKEN_IP_RATE_LIMIT_PER_MINUTE',
      legacyBase > 0 ? legacyBase : (prod ? 120 : 1200),
    ),
    tokenGlobal: positiveIntFrom(
      env,
      'DEFT_OAUTH_TOKEN_GLOBAL_RATE_LIMIT_PER_MINUTE',
      legacyBase > 0 ? legacyBase : (prod ? 1200 : 3000),
    ),
  };
}

const AUTH_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_AUTH_RATE_LIMIT_PER_MINUTE',
  isProduction ? 10 : 120,
);
const INVITE_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_INVITE_RATE_LIMIT_PER_MINUTE',
  isProduction ? 10 : 120,
);
const APP_RUNTIME_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_APP_RUNTIME_RATE_LIMIT_PER_MINUTE',
  isProduction ? 90 : 600,
);
const LOGIN_IP_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_LOGIN_IP_RATE_LIMIT_PER_MINUTE',
  isProduction ? 120 : 600,
);
const AGENT_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_AGENT_RATE_LIMIT_PER_MINUTE',
  isProduction ? 30 : 300,
);
const AGENT_CHANNEL_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_AGENT_CHANNEL_RATE_LIMIT_PER_MINUTE',
  isProduction ? 180 : 600,
);
const AGENT_CHANNEL_FAILED_AUTH_IP_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_AGENT_CHANNEL_FAILED_AUTH_IP_RATE_LIMIT_PER_MINUTE',
  isProduction ? 60 : 600,
);
const MCP_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_MCP_RATE_LIMIT_PER_MINUTE',
  isProduction ? 120 : 600,
);
const MCP_FAILED_AUTH_IP_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_MCP_FAILED_AUTH_IP_RATE_LIMIT_PER_MINUTE',
  isProduction ? 60 : 600,
);
const UPLOAD_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_UPLOAD_RATE_LIMIT_PER_MINUTE',
  isProduction ? 20 : 120,
);
const ACCESS_REQUEST_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_ACCESS_REQUEST_RATE_LIMIT_PER_MINUTE',
  isProduction ? 10 : 600,
);
const DEFAULT_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_DEFAULT_RATE_LIMIT_PER_MINUTE',
  // The web app is a chatty SPA: a normal dashboard/chat/task sweep can issue
  // many protected reads before the user even sends a message. Keep auth,
  // upload, webhook, and agent-spend surfaces tighter, but give authenticated
  // app routes enough room for multi-user pilot/demo workflows.
  isProduction ? 600 : 2000,
);
const WEBHOOK_LIMIT_PER_MINUTE = positiveIntFromEnv(
  'DEFT_WEBHOOK_RATE_LIMIT_PER_MINUTE',
  isProduction ? 60 : 600,
);
const OAUTH_PUBLIC_LIMITS = resolveOAuthPublicRateLimits();

// General limiters use the same trusted-peer policy as invites.
const ipKey = createRateLimitClientKey();

async function userOrIpKey(c: Context): Promise<string> {
  const user = c.get('user') as { id?: string } | undefined;
  return user?.id || await ipKey(c);
}

function createAgentChannelKey(
  resolveIp: (c: Context) => string | Promise<string> = ipKey,
): (c: Context) => Promise<string> {
  return async (c: Context): Promise<string> => {
    const authorization = c.req.header('authorization')?.trim();
    if (authorization) {
      return `channel:${createHash('sha256').update(authorization).digest('hex').slice(0, 32)}`;
    }
    return `ip:${await resolveIp(c)}`;
  };
}

export function shouldBypassRateLimitForAudit(c: Context): boolean {
  if (process.env.NODE_ENV === 'production') return false;

  const expected = process.env.DEFT_AUDIT_BYPASS_TOKEN;
  if (!expected) return false;

  const provided = c.req.header('x-deft-audit-token');
  if (!provided) return false;

  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  if (expectedBuffer.length !== providedBuffer.length) return false;

  return timingSafeEqual(expectedBuffer, providedBuffer);
}

function withAuditBypass(limiter: MiddlewareHandler): MiddlewareHandler {
  return async (c, next) => {
    if (shouldBypassRateLimitForAudit(c)) {
      await next();
      return;
    }
    return limiter(c, next);
  };
}

// Per-IP for unauthenticated routes (signup, logout, reset-password,
// app-developer). Refresh has its own per-session limiter, forgot-password its own below.
// 10 requests / minute is enough for a human and brutal on a brute-forcer.
export const authLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: AUTH_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
  handler: (c) => c.json({
    error: 'Too many requests. Try again in a minute.',
    code: 'RATE_LIMITED',
  }, 429),
}));

// Asking for a password reset. Apart from authLimiter, so that these requests never use up the sign-ups, sign-outs
// and new passwords of others behind the same address. On a hosted workspace only ten an hour from one address are
// acted on (lib/password-reset-mail.ts).
export const forgotPasswordLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
  handler: (c) => c.json({
    error: 'Too many requests. Try again in a minute.',
    code: 'RATE_LIMITED',
  }, 429),
}));

// Without explicitly configured trusted proxies, use the socket peer.
export const inviteLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: INVITE_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
  handler: (c) => c.json({
    error: 'Too many requests. Try again in a minute.',
    code: 'RATE_LIMITED',
  }, 429),
}));

// A normal Runtime action performs repeated fenced payload reads before its
// durable result. Give it a separate client-address budget; never key
// unauthenticated traffic by nominated session IDs or credentials. Forwarded
// addresses count only from a configured trusted proxy (see ipKey).
export const appRuntimeLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: APP_RUNTIME_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
  handler: (c) => c.json({ error: 'Too many requests. Try again in a minute.', code: 'RATE_LIMITED' }, 429),
}));

// A whole office can reauthenticate after a restart from one NAT IP. Keep a
// broad IP ceiling here; login itself also applies a strict per-account guard.
export const loginIpLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: LOGIN_IP_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
  handler: (c) => c.json({ error: 'Too many login attempts. Try again in a minute.', code: 'RATE_LIMITED' }, 429),
}));

// Polling approvals and reading history must not consume the model-call budget.
export const agentReadLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: positiveIntFromEnv('DEFT_AGENT_READ_RATE_LIMIT_PER_MINUTE', DEFAULT_LIMIT_PER_MINUTE),
  standardHeaders: 'draft-7',
  keyGenerator: userOrIpKey,
  handler: (c) => c.json({ error: 'Too many agent reads.', code: 'AGENT_READ_RATE_LIMITED' }, 429),
}));

export const agentLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: AGENT_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  keyGenerator: userOrIpKey,
  handler: (c) => c.json({
    error: 'Agent rate limit hit. Pause for a minute or talk to your admin about quota.',
    code: 'AGENT_RATE_LIMITED',
  }, 429),
}));

export const agentRouteLimiter: MiddlewareHandler = (c, next) =>
  (c.req.method === 'GET' ? agentReadLimiter : agentLimiter)(c, next);

export interface AgentChannelRateLimiterOptions {
  limit?: number;
  failedAuthIpLimit?: number;
  maxConcurrentPerIp?: number;
  windowMs?: number;
  maxBuckets?: number;
  now?: () => number;
  resolveIp?: (c: Context) => string | Promise<string>;
}

// Agent Channel clients poll continuously and may share one office/NAT IP.
// Isolate each channel credential so one employee cannot exhaust another's
// budget, while capping failed auth responses (401) and concurrent in-flight
// requests per IP so rotating bogus credentials cannot bypass protection.
export function createAgentChannelRateLimiter(options: AgentChannelRateLimiterOptions = {}): MiddlewareHandler {
  const windowMs = resolvePositiveOption(options.windowMs, 60 * 1000);
  const clientLimit = resolvePositiveOption(options.limit, AGENT_CHANNEL_LIMIT_PER_MINUTE);
  const failedAuthIpLimit = resolvePositiveOption(options.failedAuthIpLimit, AGENT_CHANNEL_FAILED_AUTH_IP_LIMIT_PER_MINUTE);
  const maxConcurrentPerIp = resolvePositiveOption(options.maxConcurrentPerIp, isProduction ? 16 : 64);
  const maxBuckets = resolvePositiveOption(options.maxBuckets, 10_000);
  const now = options.now ?? Date.now;
  const resolveIp = options.resolveIp ?? ipKey;
  const keyGenerator = createAgentChannelKey(resolveIp);
  const failedByIp = new Map<string, FixedWindowBucket>();
  const inFlightByIp = new Map<string, number>();

  const clientLimiter = rateLimiter({
    windowMs,
    limit: clientLimit,
    standardHeaders: 'draft-7',
    keyGenerator,
    handler: (c) => c.json({
      error: 'Agent Channel rate limit hit. Retry shortly.',
      code: 'AGENT_CHANNEL_RATE_LIMITED',
    }, 429),
  });

  return withAuditBypass(async (c, next) => {
    const clientIp = await resolveIp(c);
    const currentNow = now();
    const existing = failedByIp.get(clientIp);
    if (existing) {
      if (currentNow < existing.windowStart || currentNow - existing.windowStart >= windowMs) {
        failedByIp.delete(clientIp);
      } else if (existing.count >= failedAuthIpLimit) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((existing.windowStart + windowMs - currentNow) / 1000))));
        return c.json({
          error: 'Agent Channel rate limit hit. Retry shortly.',
          code: 'AGENT_CHANNEL_RATE_LIMITED',
        }, 429);
      }
    }
    const activeForIp = inFlightByIp.get(clientIp) ?? 0;
    if (activeForIp >= maxConcurrentPerIp) {
      c.header('Retry-After', '1');
      return c.json({
        error: 'Agent Channel rate limit hit. Retry shortly.',
        code: 'AGENT_CHANNEL_RATE_LIMITED',
      }, 429);
    }
    inFlightByIp.set(clientIp, activeForIp + 1);
    try {
      const response = await clientLimiter(c, next);
      if (response instanceof Response) {
        return response;
      }
      if (c.res.status === 401) {
        incrementFixedWindowBucket(failedByIp, clientIp, now(), windowMs, maxBuckets);
      }
    } finally {
      const remaining = (inFlightByIp.get(clientIp) ?? 1) - 1;
      if (remaining <= 0) inFlightByIp.delete(clientIp);
      else inFlightByIp.set(clientIp, remaining);
    }
  });
}

export const agentChannelLimiter = createAgentChannelRateLimiter();

/**
 * Derive the per-client rate-limit key for MCP requests:
 * - Requests carrying a Bearer token are keyed by a SHA-256 hash of the bearer
 *   token so distinct users behind a shared cloud egress IP (e.g. ChatGPT or
 *   Anthropic connectors) do not trip each other's rate-limit budget.
 * - Unauthenticated requests (missing or non-Bearer Authorization header) are
 *   strictly keyed by the resolved client IP.
 */
export function createMcpRateLimitKey(
  resolveIp: (c: Context) => string | Promise<string> = ipKey,
): (c: Context) => Promise<string> {
  return async (c: Context): Promise<string> => {
    const authorization = c.req.header('authorization')?.trim();
    const bearerMatch = authorization ? /^Bearer\s+(.+)$/i.exec(authorization) : null;
    const token = bearerMatch?.[1]?.trim();
    if (token) {
      return `bearer:${createHash('sha256').update(token).digest('hex')}`;
    }
    return `ip:${await resolveIp(c)}`;
  };
}

export const mcpRateLimitKey = createMcpRateLimitKey();

export interface McpRateLimiterOptions {
  limit?: number;
  failedAuthIpLimit?: number;
  maxConcurrentPerIp?: number;
  windowMs?: number;
  maxBuckets?: number;
  now?: () => number;
  resolveIp?: (c: Context) => string | Promise<string>;
}

// Authenticated MCP requests carrying a Bearer token are keyed per hashed
// bearer token for shared-egress fairness, while unauthenticated requests
// remain strictly IP-keyed. Failed authentication responses (HTTP 401) AND
// concurrent in-flight requests are capped per IP before reaching auth so
// callers cannot bypass pre-auth brute-force / bcrypt CPU protection by
// rotating random bearer strings sequentially or concurrently.
export function createMcpRateLimiter(options: McpRateLimiterOptions = {}): MiddlewareHandler {
  const windowMs = resolvePositiveOption(options.windowMs, 60 * 1000);
  const clientLimit = resolvePositiveOption(options.limit, MCP_LIMIT_PER_MINUTE);
  const failedAuthIpLimit = resolvePositiveOption(options.failedAuthIpLimit, MCP_FAILED_AUTH_IP_LIMIT_PER_MINUTE);
  const maxConcurrentPerIp = resolvePositiveOption(options.maxConcurrentPerIp, isProduction ? 16 : 64);
  const maxBuckets = resolvePositiveOption(options.maxBuckets, 10_000);
  const now = options.now ?? Date.now;
  const resolveIp = options.resolveIp ?? ipKey;
  const keyGenerator = createMcpRateLimitKey(resolveIp);
  const failedByIp = new Map<string, FixedWindowBucket>();
  const inFlightByIp = new Map<string, number>();

  const clientLimiter = rateLimiter({
    windowMs,
    limit: clientLimit,
    standardHeaders: 'draft-7',
    keyGenerator,
    handler: (c) => c.json({
      error: 'MCP rate limit hit. Retry shortly.',
      code: 'MCP_RATE_LIMITED',
    }, 429),
  });

  return withAuditBypass(async (c, next) => {
    const clientIp = await resolveIp(c);
    const currentNow = now();
    const existing = failedByIp.get(clientIp);
    if (existing) {
      if (currentNow < existing.windowStart || currentNow - existing.windowStart >= windowMs) {
        failedByIp.delete(clientIp);
      } else if (existing.count >= failedAuthIpLimit) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((existing.windowStart + windowMs - currentNow) / 1000))));
        return c.json({
          error: 'MCP rate limit hit. Retry shortly.',
          code: 'MCP_RATE_LIMITED',
        }, 429);
      }
    }
    const activeForIp = inFlightByIp.get(clientIp) ?? 0;
    if (activeForIp >= maxConcurrentPerIp) {
      c.header('Retry-After', '1');
      return c.json({
        error: 'MCP rate limit hit. Retry shortly.',
        code: 'MCP_RATE_LIMITED',
      }, 429);
    }
    inFlightByIp.set(clientIp, activeForIp + 1);
    try {
      const response = await clientLimiter(c, next);
      if (response instanceof Response) {
        return response;
      }
      if (c.res.status === 401) {
        incrementFixedWindowBucket(failedByIp, clientIp, now(), windowMs, maxBuckets);
      }
    } finally {
      const remaining = (inFlightByIp.get(clientIp) ?? 1) - 1;
      if (remaining <= 0) inFlightByIp.delete(clientIp);
      else inFlightByIp.set(clientIp, remaining);
    }
  });
}

export const mcpLimiter = createMcpRateLimiter();

// Per-user for uploads. 20/min lets a normal user paste a doc with images;
// stops scripted abuse.
export const uploadLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: UPLOAD_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  keyGenerator: userOrIpKey,
  handler: (c) => c.json({
    error: 'Upload rate limit hit.',
    code: 'UPLOAD_RATE_LIMITED',
  }, 429),
}));

export function registerUploadLimits(app: Hono) {
  app.use('/api/upload/*', uploadLimiter);
  app.use('/api/workspace/logo', (c, next) => c.req.method === 'POST' ? uploadLimiter(c, next) : next());
  app.use('/api/documents/import', uploadLimiter);
  app.use('/api/documents/:id/export', uploadLimiter);
  app.use('/api/documents/:id/sheet/import-xlsx', uploadLimiter);
  app.use('/api/documents/:id/sheet/import-xlsx/preview', uploadLimiter);
  app.use('/api/documents/:id/sheet/export.xlsx', uploadLimiter);
  // Links to a copy of a document: each of these reads the document and its pictures and makes the copy.
  app.post('/api/documents/:id/outside-links/preview', uploadLimiter);
  app.post('/api/documents/:id/outside-links', uploadLimiter);
  app.put('/api/documents/:id/outside-links/:linkId/copy', uploadLimiter);
  // Hono's wildcard also matches the bare upload path. A second mount charges it twice.
  app.use('/api/drive-files/*', (c, next) => c.req.method === 'POST' ? uploadLimiter(c, next) : next());
  // Not the list of imports, nor an undo: neither sends a file.
  app.post('/api/task-imports', uploadLimiter);
  app.post('/api/task-imports/check', uploadLimiter);
}

// Per-user for asking for access to a document. The answer never says whether
// the document exists, so nobody needs many tries in a minute.
export const accessRequestLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: ACCESS_REQUEST_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  keyGenerator: userOrIpKey,
  handler: (c) => c.json({
    error: 'You have asked for access too many times. Try again in a minute.',
    code: 'RATE_LIMITED',
  }, 429),
}));

// Profile photos (routes/avatars.ts): as many a minute as other reads, counted on their own.
export const avatarLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: DEFAULT_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  keyGenerator: userOrIpKey,
  handler: (c) => c.json({ error: 'Too many requests.', code: 'RATE_LIMITED' }, 429),
}));

// Default — covers everything else. Per-user for authed, per-IP for public.
export const defaultLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: DEFAULT_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  keyGenerator: userOrIpKey,
  handler: (c) => c.json({
    error: 'Too many requests.',
    code: 'RATE_LIMITED',
  }, 429),
}));

// Per-IP for unauthenticated webhook dispatch surfaces. GitHub webhooks
// and per-agent public webhooks both can trigger agent runs that burn
// BYOK budget. 60/min/IP tolerates legitimate burst delivery from a
// shared egress IP while stopping single-IP abuse.
export const webhookLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: WEBHOOK_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
  handler: (c) => c.json({
    error: 'Webhook rate limit hit.',
    code: 'WEBHOOK_RATE_LIMITED',
  }, 429),
}));

// Incoming channel webhooks (routes/channel-hooks.ts), per IP and separate
// from webhookLimiter. Only failed lookups and raw bodies over the size
// limit count (the route marks them; see markChannelHookIpStrike), so a
// sender shared by many workspaces (an alerting service) never uses up one
// workspace's posts with another's; their volume is limited per hook and
// per workspace after the token check.
export const channelHookIpLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: () => channelHookLimits().ipPerMinute,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (c) => !isChannelHookIpStrike(c.req.raw),
  handler: (c) => {
    const retryAfter = Number(c.res.headers.get('Retry-After'));
    if (!c.res.headers.get('Retry-After')) c.header('Retry-After', '60');
    else if (!(retryAfter >= 1)) c.header('Retry-After', '1');
    return c.json({ error: 'Webhook rate limit hit.', code: 'RATE_LIMITED' }, 429);
  },
}));

type FixedWindowBucket = { windowStart: number; count: number };

export interface IcsFeedRateLimiterOptions {
  failedIpLimit?: number;
  tokenLimit?: number;
  windowMs?: number;
  maxBuckets?: number;
  now?: () => number;
  resolveIp?: (c: Context) => string | Promise<string>;
}

export interface IcsFeedRateLimiter {
  middleware: MiddlewareHandler;
  consumeValidToken: (c: Context, token: string) => Response | null;
}

function resolvePositiveOption(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function icsRateLimitResponse(c: Context, remainingMs: number): Response {
  c.header('Retry-After', String(Math.max(1, Math.ceil(remainingMs / 1000))));
  return c.json({
    error: 'Calendar feed rate limit hit. Retry shortly.',
    code: 'ICS_RATE_LIMITED',
  }, 429);
}

function incrementFixedWindowBucket(
  store: Map<string, FixedWindowBucket>,
  key: string,
  nowMs: number,
  windowMs: number,
  maxBuckets: number,
): FixedWindowBucket {
  const existing = store.get(key);
  if (existing && nowMs >= existing.windowStart && nowMs - existing.windowStart < windowMs) {
    existing.count += 1;
    return existing;
  }
  if (existing) store.delete(key);
  if (store.size >= maxBuckets) {
    for (const [entryKey, bucket] of store) {
      if (nowMs < bucket.windowStart || nowMs - bucket.windowStart >= windowMs) {
        store.delete(entryKey);
      } else {
        // Buckets are inserted in arrival order with windowStart = nowMs, so
        // stop at the first live bucket to keep saturated eviction O(1).
        break;
      }
    }
    if (store.size >= maxBuckets) {
      const oldestKey = store.keys().next().value;
      if (oldestKey !== undefined) store.delete(oldestKey);
    }
  }
  const fresh: FixedWindowBucket = { windowStart: nowMs, count: 1 };
  store.set(key, fresh);
  return fresh;
}

// Public ICS calendar feeds are often polled by shared calendar fetchers
// across many users from a handful of egress IPs.
// Count only failed lookups (404) per client IP so valid multi-user fetches
// from one shared IP are never throttled, and cap valid fetches per hashed
// feed token so one hot feed cannot flood database queries.
export function createIcsFeedRateLimiter(options: IcsFeedRateLimiterOptions = {}): IcsFeedRateLimiter {
  const prod = process.env.NODE_ENV === 'production';
  const failedIpLimit = resolvePositiveOption(
    options.failedIpLimit,
    positiveIntFromEnv('DEFT_ICS_FAILED_IP_RATE_LIMIT_PER_MINUTE', prod ? 60 : 600),
  );
  const tokenLimit = resolvePositiveOption(
    options.tokenLimit,
    positiveIntFromEnv('DEFT_ICS_TOKEN_RATE_LIMIT_PER_MINUTE', prod ? 30 : 300),
  );
  const windowMs = resolvePositiveOption(options.windowMs, 60 * 1000);
  const maxBuckets = resolvePositiveOption(options.maxBuckets, 4096);
  const now = options.now ?? Date.now;
  const resolveIp = options.resolveIp ?? createRateLimitClientKey();
  const failedByIp = new Map<string, FixedWindowBucket>();
  const byToken = new Map<string, FixedWindowBucket>();

  const middleware: MiddlewareHandler = async (c, next) => {
    if (shouldBypassRateLimitForAudit(c)) {
      await next();
      return;
    }
    const clientKey = await resolveIp(c);
    const currentNow = now();
    const existing = failedByIp.get(clientKey);
    if (existing) {
      if (currentNow < existing.windowStart || currentNow - existing.windowStart >= windowMs) {
        failedByIp.delete(clientKey);
      } else if (existing.count >= failedIpLimit) {
        return icsRateLimitResponse(c, existing.windowStart + windowMs - currentNow);
      }
    }
    await next();
    if (c.res.status === 404) {
      incrementFixedWindowBucket(failedByIp, clientKey, now(), windowMs, maxBuckets);
    }
  };

  const consumeValidToken = (c: Context, token: string): Response | null => {
    if (shouldBypassRateLimitForAudit(c)) return null;
    const tokenKey = createHash('sha256').update(token).digest('hex');
    const currentNow = now();
    const bucket = incrementFixedWindowBucket(byToken, tokenKey, currentNow, windowMs, maxBuckets);
    if (bucket.count > tokenLimit) {
      return icsRateLimitResponse(c, bucket.windowStart + windowMs - currentNow);
    }
    return null;
  };

  return { middleware, consumeValidToken };
}

export const icsFeedLimiter = createIcsFeedRateLimiter();

export interface FileLinkRateLimits {
  /** Every request to the open file-link routes, per client address. */
  address: MiddlewareHandler;
  /** The images of copies of documents, which one page asks for many of: ten times as many per client address, counted apart. */
  images: MiddlewareHandler;
  /** Counts a download, or an opening of a copy, of one link; a 429 when it has had too many this minute. */
  takeDownload: (c: Context, linkId: string) => Response | null;
}

// Download links for files in drives (routes/drive-file-links.ts), open to
// anyone. Addresses are kept in memory only, for the window.
export function createFileLinkRateLimits(options: {
  addressLimit?: number; linkLimit?: number; windowMs?: number; maxBuckets?: number; now?: () => number;
  resolveIp?: (c: Context) => string | Promise<string>;
} = {}): FileLinkRateLimits {
  const addressLimit = resolvePositiveOption(options.addressLimit, positiveIntFromEnv('DEFT_FILE_LINK_ADDRESS_RATE_LIMIT_PER_MINUTE', isProduction ? 60 : 600));
  const linkLimit = resolvePositiveOption(options.linkLimit, positiveIntFromEnv('DEFT_FILE_LINK_RATE_LIMIT_PER_MINUTE', isProduction ? 30 : 300));
  const windowMs = resolvePositiveOption(options.windowMs, 60 * 1000);
  const maxBuckets = resolvePositiveOption(options.maxBuckets, 10_000);
  const now = options.now ?? Date.now;
  const resolveIp = options.resolveIp ?? ipKey;
  const byAddress = new Map<string, FixedWindowBucket>();
  const byLink = new Map<string, FixedWindowBucket>();
  const imagesByAddress = new Map<string, FixedWindowBucket>();
  const take = (c: Context, store: Map<string, FixedWindowBucket>, key: string, limit: number): Response | null => {
    if (shouldBypassRateLimitForAudit(c)) return null;
    const at = now();
    const bucket = incrementFixedWindowBucket(store, key, at, windowMs, maxBuckets);
    if (bucket.count <= limit) return null;
    c.header('Retry-After', String(Math.max(1, Math.ceil((bucket.windowStart + windowMs - at) / 1000))));
    return c.json({ error: 'Too many requests. Try again in a minute.', code: 'RATE_LIMITED' }, 429);
  };
  return {
    address: async (c, next) => take(c, byAddress, await resolveIp(c), addressLimit) ?? next(),
    images: async (c, next) => take(c, imagesByAddress, await resolveIp(c), addressLimit * 10) ?? next(),
    takeDownload: (c, linkId) => take(c, byLink, linkId, linkLimit),
  };
}

export interface AuthRefreshRateLimits {
  sessionPerMinute: number;
  ipPerMinute: number;
}

// POST /api/auth/refresh is limited per signed-in session, not per address:
// a whole office behind one address opens Deft at the same time after its
// access tokens expire, and every browser refreshes once (the web client
// keeps one refresh in flight per browser). 10 a minute per session is far
// above that. The address ceiling only stops abuse: 300 a minute (5 a second)
// lets about 300 people behind one address all refresh in the same minute,
// while each refresh with a token that does not verify costs only a signature
// check, and a valid token is still held to its own session's budget.
// Requests a session's own limit refuses do not count towards the ceiling.
export function resolveAuthRefreshRateLimits(
  source: Record<string, string | undefined> = process.env,
): AuthRefreshRateLimits {
  const prod = source.NODE_ENV === 'production';
  return {
    sessionPerMinute: positiveIntFrom(source, 'DEFT_AUTH_REFRESH_SESSION_RATE_LIMIT_PER_MINUTE', prod ? 10 : 100),
    ipPerMinute: positiveIntFrom(source, 'DEFT_AUTH_REFRESH_IP_RATE_LIMIT_PER_MINUTE', prod ? 300 : 3000),
  };
}

export interface AuthRefreshRateLimiterOptions {
  sessionLimit?: number;
  ipLimit?: number;
  windowMs?: number;
  maxBuckets?: number;
  now?: () => number;
  resolveIp?: (c: Context) => string | Promise<string>;
  /** The bucket maps; keys are hashed session ids and client-address keys. */
  stores?: { session: Map<string, FixedWindowBucket>; ip: Map<string, FixedWindowBucket> };
}

// A refresh body is a JSON object holding a token of at most 8192 characters,
// so a larger body is refused: otherwise padding would hide the token from
// the session limit while the route (64 KB body limit) still refreshed.
const REFRESH_BODY_PEEK_MAX_BYTES = 16 * 1024;
const REFRESH_BODY_TOO_LARGE = Symbol('refresh body too large');

/**
 * The refresh token from a copy of the request body, reading at most
 * REFRESH_BODY_PEEK_MAX_BYTES. The request's own body stream is left
 * untouched for body limits and the route that run after this.
 */
async function peekRefreshToken(c: Context): Promise<unknown> {
  const declared = Number(c.req.header('content-length'));
  if (Number.isFinite(declared) && declared > REFRESH_BODY_PEEK_MAX_BYTES) return REFRESH_BODY_TOO_LARGE;
  try {
    const copy = c.req.raw.clone().body;
    if (!copy) return null;
    const reader = copy.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > REFRESH_BODY_PEEK_MAX_BYTES) return REFRESH_BODY_TOO_LARGE;
        chunks.push(value);
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const body = JSON.parse(new TextDecoder().decode(bytes)) as { refreshToken?: unknown } | null;
    return body?.refreshToken;
  } catch {
    return null;
  }
}

function authRefreshLimitResponse(c: Context, remainingMs: number): Response {
  c.header('Retry-After', String(Math.max(1, Math.ceil(remainingMs / 1000))));
  return c.json({ error: 'Too many requests. Try again shortly.', code: 'RATE_LIMITED' }, 429);
}

let cachedRefreshSessionRateLimitKey: ((token: unknown) => string | null) | null = null;
async function loadRefreshSessionRateLimitKey(): Promise<(token: unknown) => string | null> {
  if (!cachedRefreshSessionRateLimitKey) {
    cachedRefreshSessionRateLimitKey = (await import('../lib/refresh-session-key.js')).refreshSessionRateLimitKey;
  }
  return cachedRefreshSessionRateLimitKey;
}

export function createAuthRefreshRateLimiter(options: AuthRefreshRateLimiterOptions = {}): MiddlewareHandler {
  const defaults = resolveAuthRefreshRateLimits();
  const sessionLimit = resolvePositiveOption(options.sessionLimit, defaults.sessionPerMinute);
  const ipLimit = resolvePositiveOption(options.ipLimit, defaults.ipPerMinute);
  const windowMs = resolvePositiveOption(options.windowMs, 60 * 1000);
  const maxBuckets = resolvePositiveOption(options.maxBuckets, 10_000);
  const now = options.now ?? Date.now;
  const resolveIp = options.resolveIp ?? createRateLimitClientKey();
  const bySession = options.stores?.session ?? new Map<string, FixedWindowBucket>();
  const byIp = options.stores?.ip ?? new Map<string, FixedWindowBucket>();

  return async (c, next) => {
    if (shouldBypassRateLimitForAudit(c)) {
      await next();
      return;
    }
    const currentNow = now();
    const ipKey = `ip:${await resolveIp(c)}`;
    // Once the address is at its ceiling, refuse before reading the token.
    const ipSoFar = byIp.get(ipKey);
    if (ipSoFar && currentNow >= ipSoFar.windowStart && currentNow - ipSoFar.windowStart < windowMs && ipSoFar.count >= ipLimit) {
      return authRefreshLimitResponse(c, ipSoFar.windowStart + windowMs - currentNow);
    }
    const token = await peekRefreshToken(c);
    if (token === REFRESH_BODY_TOO_LARGE) {
      incrementFixedWindowBucket(byIp, ipKey, currentNow, windowMs, maxBuckets);
      return c.json({ error: 'Request body is too large', code: 'VALIDATION_ERROR' }, 413);
    }
    // Loaded once on first use: refresh-session-key imports lib/env.ts, which
    // validates production JWT secrets at module load and must not fail callers
    // that only import rate-limit.ts.
    const refreshSessionRateLimitKey = await loadRefreshSessionRateLimitKey();
    const sessionKey = refreshSessionRateLimitKey(token);
    if (sessionKey) {
      const sessionBucket = incrementFixedWindowBucket(bySession, sessionKey, currentNow, windowMs, maxBuckets);
      if (sessionBucket.count > sessionLimit) {
        return authRefreshLimitResponse(c, sessionBucket.windowStart + windowMs - currentNow);
      }
    }
    // Counted only now, so one session hammering refresh (already refused
    // above) cannot use up the address ceiling for everyone behind it.
    const ipBucket = incrementFixedWindowBucket(byIp, ipKey, currentNow, windowMs, maxBuckets);
    if (ipBucket.count > ipLimit) {
      return authRefreshLimitResponse(c, ipBucket.windowStart + windowMs - currentNow);
    }
    await next();
  };
}

export const authRefreshLimiter = createAuthRefreshRateLimiter();

const oauthLimitResponse = (c: Context) => c.json({
  error: 'temporarily_unavailable',
  error_description: 'OAuth request rate limit exceeded. Retry shortly.',
}, 429);

// DCR (/register) and token lifecycle (/token, /revoke) are intentionally
// public, so each endpoint group keeps its own per-IP and process-wide buckets.
// Isolating /register prevents noisy registration traffic from throttling
// /token refreshes or /revoke calls.
export const oauthRegisterIpLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: OAUTH_PUBLIC_LIMITS.registerIp,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
  handler: oauthLimitResponse,
}));

export const oauthRegisterGlobalLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: OAUTH_PUBLIC_LIMITS.registerGlobal,
  standardHeaders: 'draft-7',
  keyGenerator: () => 'oauth-register-global',
  handler: oauthLimitResponse,
}));

export const oauthTokenIpLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: OAUTH_PUBLIC_LIMITS.tokenIp,
  standardHeaders: 'draft-7',
  keyGenerator: ipKey,
  handler: oauthLimitResponse,
}));

export const oauthTokenGlobalLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: OAUTH_PUBLIC_LIMITS.tokenGlobal,
  standardHeaders: 'draft-7',
  keyGenerator: () => 'oauth-token-global',
  handler: oauthLimitResponse,
}));

// Ending sign-ins (routes/sign-ins.ts), per person: the list itself is not counted.
export const signInChangeLimiter = withAuditBypass(rateLimiter({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  keyGenerator: userOrIpKey,
  handler: (c) => c.json({ error: 'Too many requests. Try again in a minute.', code: 'RATE_LIMITED' }, 429),
}));
