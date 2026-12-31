// BYO-embedding-provider abstraction.
//
// Centralizes the "turn text into a 1536-dim vector" path. Every site that
// previously hit https://api.openai.com/v1/embeddings directly should call
// `embed()` instead. Returns null when no provider is configured — callers
// must already handle that (FTS-only fallback paths exist in
// retrieve-context.ts and embed-content.ts).
//
// Why pinned to 1536 dims: the schema's `vector(1536)` columns predate this
// abstraction. Allowing other dim counts would require either per-row dim
// metadata or schema migrations. Self-hosters who want fully-local
// embeddings can run an OpenAI-compatible server (LM Studio, vllm, llama.cpp
// server) that emits 1536-dim vectors and point `embed_base_url` at it.
//
// Storage shape (in `orgs.ai_config.embed`):
//   {
//     provider: "openai" | "off",
//     base_url: "https://api.openai.com/v1",  // overridable for local servers
//     model:    "text-embedding-3-small"
//   }

import { writeAiConfig } from './personal-agent-rule.js';
import { eq } from 'drizzle-orm';
import { db } from './db.js';
import { orgs } from '@deft/db/schema';
import { decrypt } from './encryption.js';
import { env } from './env.js';
import { aiProviderAddress, isCustomAiProviderAddress } from './ai-provider-address.js';
import { assertNotPaused, isPausedStart } from './paused-start.js';

export const EMBED_DIMS = 1536;

export type EmbedProvider = 'openai' | 'off';

export type EmbedConfig = {
  provider: EmbedProvider;
  base_url: string;
  model: string;
  /**
   * Resolved at call-time. The workspace's own OpenAI key first; the
   * environment key only when base_url is the standard OpenAI address.
   */
  api_key: string;
};

/** How long one embedding request may take while a person waits for a search. A workspace's own server gets the time below: it may be slow and still answer. */
export const EMBED_WAITING_TIMEOUT_MS = 5_000;
/** The same in a background job; shorter than the job timeout, so the job fails and is retried. */
export const EMBED_BACKGROUND_TIMEOUT_MS = 30_000;

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'text-embedding-3-small';

export type StoredAIConfig = {
  api_keys?: { openai?: string };
  embed?: {
    provider?: EmbedProvider;
    base_url?: string;
    model?: string;
  };
};

function safeDecrypt(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    return decrypt(value);
  } catch {
    return null;
  }
}

/**
 * Pure resolution of an org's stored embedding config (no I/O). A custom
 * base_url receives only the workspace's own OpenAI key, or no key at all
 * (local OpenAI-compatible servers often need none); the environment key is
 * used for the standard OpenAI address only.
 */
export function resolveEmbedConfig(stored: StoredAIConfig, envOpenAiKey: string | undefined = env.OPENAI_API_KEY): EmbedConfig {
  const rawBaseUrl = stored.embed?.base_url;
  if (rawBaseUrl !== undefined && rawBaseUrl !== null && typeof rawBaseUrl !== 'string') {
    return { provider: 'off', base_url: DEFAULT_BASE_URL, model: stored.embed?.model || DEFAULT_MODEL, api_key: '' };
  }
  let provider: EmbedProvider = stored.embed?.provider ?? 'openai';
  let base_url = ((typeof rawBaseUrl === 'string' ? rawBaseUrl.trim() : '') || DEFAULT_BASE_URL).replace(/\/+$/u, '');
  const model = stored.embed?.model || DEFAULT_MODEL;

  // Hosted mode: a stored custom embedding address is never used; embeddings
  // are off (FTS-only search) until it is cleared. Self-hosted: unchanged.
  // Fetches go to the address the rule returned, not the stored string.
  const address = aiProviderAddress('openai', base_url);
  if (!address.allowed) provider = 'off';
  else if (address.baseUrl) base_url = address.baseUrl;

  const orgKey = safeDecrypt(stored.api_keys?.openai)?.trim() || '';
  const api_key = isCustomAiProviderAddress('openai', base_url)
    ? orgKey
    : orgKey || envOpenAiKey?.trim() || '';

  return { provider, base_url, model, api_key };
}

async function loadOrgEmbedConfig(orgId: string | null | undefined): Promise<EmbedConfig> {
  let stored: StoredAIConfig = {};
  if (orgId) {
    const [row] = await db.select({ ai_config: orgs.ai_config }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
    stored = (row?.ai_config ?? {}) as StoredAIConfig;
  }
  return resolveEmbedConfig(stored);
}

/**
 * Embed `text` into a 1536-dim vector for the given org. Returns null when:
 *   - the org has set provider=off
 *   - no API key is available (org or env) AND the base_url is the standard
 *     OpenAI address (local OpenAI-compatible servers usually don't require a key)
 *
 * Throws on network/HTTP failure, or when the whole answer has not arrived
 * in time (its connection is then closed), so worker queues can retry. `waiting`:
 * a person waits for it. `timeoutMs` sets the time itself.
 * A caller's own `signal` stops the request in the same way, with its reason.
 */
export async function embed(
  text: string,
  orgId: string | null | undefined,
  { waiting = false, timeoutMs, signal }: { waiting?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<number[] | null> {
  assertNotPaused('the embedding provider');
  const cfg = await loadOrgEmbedConfig(orgId);

  if (cfg.provider === 'off') return null;

  // If pointing at the standard OpenAI address but no key is set, bail. For
  // self-hosted OpenAI-compatible servers, an empty key is fine — many don't
  // enforce auth — and the request is sent without an Authorization header.
  const isStandardOpenAI = !isCustomAiProviderAddress('openai', cfg.base_url);
  if (isStandardOpenAI && !cfg.api_key) return null;

  // Cap input to avoid token-limit errors. ~32k chars ≈ 8k tokens — safe for
  // text-embedding-3-small.
  const trimmed = text.slice(0, 32_000);

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.api_key) headers['Authorization'] = `Bearer ${cfg.api_key}`;

  const url = `${cfg.base_url.replace(/\/+$/u, '')}/embeddings`;
  const abort = new AbortController();
  const limitMs = timeoutMs ?? (waiting && isStandardOpenAI ? EMBED_WAITING_TIMEOUT_MS : EMBED_BACKGROUND_TIMEOUT_MS);
  const timer = setTimeout(() => abort.abort(), limitMs);
  let json: { data?: { embedding?: number[] }[] };
  try {
    const res = await globalThis.fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: cfg.model,
        input: trimmed,
        dimensions: EMBED_DIMS,
      }),
      signal: signal ? AbortSignal.any([abort.signal, signal]) : abort.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Embedding ${cfg.provider} ${res.status}: ${body.slice(0, 500)}`);
    }
    json = (await res.json()) as typeof json;
  } catch (err) {
    if (abort.signal.aborted) throw new Error(`Embedding ${cfg.provider} timed out after ${limitMs} ms`);
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const vec = json.data?.[0]?.embedding;
  if (!Array.isArray(vec)) {
    throw new Error('Embedding response missing data[0].embedding');
  }
  if (vec.length !== EMBED_DIMS) {
    throw new Error(`Embedding returned ${vec.length} dims, expected ${EMBED_DIMS}`);
  }
  if (vec.some((v) => !Number.isFinite(v))) {
    throw new Error('Embedding contains non-finite values');
  }

  return vec;
}

const QUERY_EMBED_CACHE_MAX = 256;
const QUERY_EMBED_CACHE_TTL_MS = 60_000;
const queryEmbedCache = new Map<string, { vec: number[]; expiresAt: number }>();
const queryEmbedInFlight = new Map<string, Promise<number[] | null>>();

/** Invalidates cached query embeddings for `orgId` (or all orgs when omitted). */
export function invalidateEmbedConfigCache(orgId?: string): void {
  if (orgId === undefined) {
    queryEmbedCache.clear();
    return;
  }
  const prefix = `${orgId}\0`;
  for (const key of queryEmbedCache.keys()) {
    if (key.startsWith(prefix)) queryEmbedCache.delete(key);
  }
}

function getCachedQueryEmbedding(key: string): number[] | null {
  const entry = queryEmbedCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    queryEmbedCache.delete(key);
    return null;
  }
  // Refresh LRU order.
  queryEmbedCache.delete(key);
  queryEmbedCache.set(key, entry);
  return entry.vec;
}

function setCachedQueryEmbedding(key: string, vec: number[]): void {
  if (queryEmbedCache.size >= QUERY_EMBED_CACHE_MAX && !queryEmbedCache.has(key)) {
    const oldest = queryEmbedCache.keys().next().value;
    if (oldest !== undefined) queryEmbedCache.delete(oldest);
  }
  queryEmbedCache.set(key, { vec, expiresAt: Date.now() + QUERY_EMBED_CACHE_TTL_MS });
}

/**
 * Quiet variant for query-time use, where a person waits. Returns null on any
 * failure, no answer in time included, so the caller
 * gracefully falls back to FTS-only ranking. Uses a bounded LRU cache and
 * in-flight request deduplication so concurrent or repeated identical queries
 * share a single provider round-trip.
 */
export async function embedQuiet(text: string, orgId: string | null | undefined): Promise<number[] | null> {
  // A paused start sends nothing outward: search falls back to full-text only.
  if (isPausedStart()) return null;
  const trimmed = text.slice(0, 32_000);
  const key = `${orgId ?? ''}\0${trimmed}`;
  const cached = getCachedQueryEmbedding(key);
  if (cached) return cached;
  const existing = queryEmbedInFlight.get(key);
  if (existing) return existing;
  const promise = (async () => {
    try {
      const vec = await embed(trimmed, orgId, { waiting: true });
      if (vec) setCachedQueryEmbedding(key, vec);
      return vec;
    } catch {
      console.warn('[embed] quiet failure — falling back:');
      return null;
    } finally {
      queryEmbedInFlight.delete(key);
    }
  })();
  queryEmbedInFlight.set(key, promise);
  return promise;
}

/**
 * UI-safe view of the embedding config. Used by /api/org/ai-config.
 */
export type EmbedConfigMasked = {
  provider: EmbedProvider;
  base_url: string;
  model: string;
  /** True when an OpenAI key usable for base_url (org, or env for the standard address) is set. */
  has_key: boolean;
};

export async function getEmbedConfigMasked(orgId: string): Promise<EmbedConfigMasked> {
  const cfg = await loadOrgEmbedConfig(orgId);
  return {
    provider: cfg.provider,
    base_url: cfg.base_url,
    model: cfg.model,
    has_key: Boolean(cfg.api_key),
  };
}

export async function setEmbedConfig(
  orgId: string,
  partial: { provider?: EmbedProvider; base_url?: string | null; model?: string | null },
): Promise<void> {
  const [row] = await db.select({ ai_config: orgs.ai_config }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  const stored = (row?.ai_config ?? {}) as StoredAIConfig;
  const next = { ...stored, embed: { ...(stored.embed ?? {}) } };

  if (partial.provider) next.embed.provider = partial.provider;
  if (partial.base_url === null) delete next.embed.base_url;
  else if (typeof partial.base_url === 'string' && partial.base_url.trim()) next.embed.base_url = partial.base_url.trim();
  if (partial.model === null) delete next.embed.model;
  else if (typeof partial.model === 'string' && partial.model.trim()) next.embed.model = partial.model.trim();

  await writeAiConfig(orgId, next, db);
  invalidateEmbedConfigCache(orgId);
}
