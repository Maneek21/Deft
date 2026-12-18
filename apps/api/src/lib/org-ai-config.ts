// BYOK — per-org AI provider config.
//
// Single source of truth for resolving which AI provider key + model to use
// for a given org. Falls back to env vars when the org hasn't configured a
// provider, so existing self-hosted installs with ANTHROPIC_API_KEY in env
// keep working unchanged.
//
// Storage shape (in `orgs.ai_config` JSONB):
//   {
//     api_keys: { anthropic: "<encrypted>", openai: "<encrypted>", openrouter: "<encrypted>" },
//     ai_models: {
//       classify:  { provider: "anthropic", model: "claude-haiku-4-5-20251001" },
//       reason:    { provider: "anthropic", model: "claude-sonnet-5-5" },
//       summarize: { ... },
//       extract:   { ... }
//     },
//     ollama_url: "http://localhost:11434"
//   }
//
// Wire format expected by `llm()` (apps/api/src/lib/llm.ts):
//   { api_keys: { anthropic: "<plain>", ... }, ai_models: { ... } }
//
// `llm()` reads `orgConfig.api_keys[provider]` and `orgConfig.ai_models[task]`
// and falls back to env when missing — see `resolveApiKey` and `getModelConfig`
// in llm.ts.

import { eq } from 'drizzle-orm';
import { db } from './db.js';
import { orgs } from '@deft/db/schema';
import { encrypt, decrypt } from './encryption.js';
import { env } from './env.js';
import { DEFAULT_DEFTY_OPENAI_MODEL, type ModelRoute } from '@deft/shared';
import { aiProviderAddress, environmentAiAddress, isCustomAiProviderAddress } from './ai-provider-address.js';
import { DEFAULT_ANTHROPIC_REASON_MODEL } from './anthropic-model.js';

export type LLMProvider = 'anthropic' | 'openai' | 'openrouter' | 'ollama';
export type LLMTask = 'classify' | 'summarize' | 'reason' | 'extract';

/** The providers that take a key. */
export type KeyedAiProvider = Exclude<LLMProvider, 'ollama'>;
export const KEYED_AI_PROVIDERS: readonly KeyedAiProvider[] = ['anthropic', 'openai', 'openrouter'];

export const HANDLE_ROUTE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const RESERVED_HANDLE_ROUTE_NAMES: ReadonlySet<string> = new Set([
  'defty',
  'deft',
  'agent',
  'here',
  'all',
  'everyone',
  'channel',
]);

export function normalizeHandleRouteName(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateHandleRouteName(
  raw: string,
): { ok: true; handle: string } | { ok: false; reason: string } {
  const handle = normalizeHandleRouteName(raw);
  if (!handle || handle.length > 40 || !HANDLE_ROUTE_NAME_PATTERN.test(handle)) {
    return {
      ok: false,
      reason: `Handle "${raw}" must be 1-40 lowercase letters, digits, hyphens, or underscores starting with a letter or digit.`,
    };
  }
  if (RESERVED_HANDLE_ROUTE_NAMES.has(handle)) {
    return {
      ok: false,
      reason: `Handle "@${handle}" is reserved and cannot be configured as a workspace handle route.`,
    };
  }
  return { ok: true, handle };
}

export type { ModelRoute } from '@deft/shared';

export type OrgAIConfigStored = {
  api_keys?: Partial<Record<LLMProvider, string>>; // values are encrypted
  ai_models?: Partial<Record<LLMTask, ModelRoute>>;
  /** Optional admin-configured workspace handle routes (e.g., claude, chatgpt) routed through Defty. */
  handle_routes?: Record<string, ModelRoute>;
  ollama_url?: string;
  /** Stored key ID and refusal ID, separated by a colon. Older notices have only the key ID. */
  refused_keys?: Partial<Record<KeyedAiProvider, string>>;
};

export type OrgAIConfigRuntime = {
  api_keys?: Partial<Record<LLMProvider, string>>; // values are PLAIN
  ai_models?: Partial<Record<LLMTask, ModelRoute>>;
  handle_routes?: Record<string, ModelRoute>;
  ollama_url?: string;
};

export type OrgAIConfigMasked = {
  api_keys: Record<LLMProvider, { configured: boolean; mask: string | null }>;
  ai_models: Partial<Record<LLMTask, ModelRoute>>;
  handle_routes: Record<string, ModelRoute>;
  ollama_url: string | null;
  /** True when the env has a usable fallback for that provider. */
  env_fallback: Record<LLMProvider, boolean>;
  /** Providers that refused the stored key when Defty last used it. */
  refused_keys: KeyedAiProvider[];
};

const PROVIDERS: readonly LLMProvider[] = ['anthropic', 'openai', 'openrouter', 'ollama'];

/**
 * Names one stored key without using the key: the random number that
 * encryption.ts draws for each value it encrypts, which starts that value. A
 * key saved again, even the same one, gets another.
 */
export function storedKeyId(encrypted: string): string {
  return encrypted.split(':', 1)[0]!;
}

export type WorkspaceKeySnapshot = { id: string; refusal?: string };

function workspaceKeySnapshot(stored: OrgAIConfigStored, provider: KeyedAiProvider): WorkspaceKeySnapshot | undefined {
  const encrypted = stored.api_keys?.[provider];
  if (!encrypted) return;
  const id = storedKeyId(encrypted);
  const refusal = stored.refused_keys?.[provider];
  return { id, refusal: typeof refusal === 'string' && refusal.split(':', 1)[0] === id ? refusal : undefined };
}

function safeDecrypt(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    return decrypt(value);
  } catch {
    // Corrupt or wrong-key — log a warning rather than throw so AI calls
    // gracefully fall back to env keys instead of breaking the request.
    console.warn('[org-ai-config] Failed to decrypt stored API key — ignoring');
    return null;
  }
}

async function readStored(orgId: string): Promise<OrgAIConfigStored> {
  const [row] = await db.select({ ai_config: orgs.ai_config }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  return (row?.ai_config ?? {}) as OrgAIConfigStored;
}

async function writeStored(orgId: string, next: OrgAIConfigStored): Promise<void> {
  await db.update(orgs).set({ ai_config: next }).where(eq(orgs.id, orgId));
}

/**
 * Returns a runtime-ready config (decrypted keys) suitable for passing as
 * `orgConfig` to `llm()` in apps/api/src/lib/llm.ts. Org keys take precedence
 * over env vars; both are merged so the router can fall back to env when an
 * individual provider isn't configured on the org.
 */
export async function getOrgAIConfig(orgId: string): Promise<OrgAIConfigRuntime> {
  const stored = await readStored(orgId);
  return decodeOrgAIConfig(stored);
}

/** Pure decoding for callers that already hold the exact organization's row lock. */
export function decodeOrgAIConfig(stored: OrgAIConfigStored): OrgAIConfigRuntime {
  const api_keys: Partial<Record<LLMProvider, string>> = {};
  for (const p of PROVIDERS) {
    const decrypted = safeDecrypt(stored.api_keys?.[p]);
    if (decrypted?.trim()) api_keys[p] = decrypted.trim();
  }
  return {
    api_keys,
    ai_models: stored.ai_models,
    handle_routes: stored.handle_routes,
    ollama_url: stored.ollama_url,
  };
}

/**
 * Resolves the Anthropic API key for an org with the same precedence as
 * `resolveApiKey` in llm.ts: org config first, env fallback. Used by the
 * streaming agent loops (agent-runner.ts, agent-stream-loop.ts,
 * agent-followups.ts, agent.ts) that bypass `llm()` and call the Anthropic
 * SDK directly.
 *
 * Returns the empty string when nothing is configured, matching `env.ANTHROPIC_API_KEY`'s
 * empty-string default — callers that need to gate behavior should check
 * truthiness, not catch a thrown error.
 */
export async function resolveAnthropicApiKey(orgId: string | null | undefined): Promise<string> {
  if (orgId) {
    const cfg = await getOrgAIConfig(orgId).catch(() => null);
    if (cfg?.api_keys?.anthropic?.trim()) return cfg.api_keys.anthropic.trim();
  }
  return env.ANTHROPIC_API_KEY?.trim() || '';
}

/**
 * Returns the Anthropic model the org has chosen for a given task, falling
 * back to llm.ts defaults if unset. Useful for the streaming bypass sites
 * that hardcode `claude-haiku-4-5-20251001` / `claude-sonnet-5-5`.
 */
const HARDCODED_DEFAULTS: Record<LLMTask, string> = {
  classify: 'claude-haiku-4-5-20251001',
  summarize: 'claude-haiku-4-5-20251001',
  reason: DEFAULT_ANTHROPIC_REASON_MODEL,
  extract: 'claude-haiku-4-5-20251001',
};

const FALLBACK_REASON_MODELS: Record<LLMProvider, string> = {
  anthropic: HARDCODED_DEFAULTS.reason,
  openai: DEFAULT_DEFTY_OPENAI_MODEL,
  // OpenRouter's slug for claude-sonnet-5-5 (its public model list, 5 Dec 2026).
  openrouter: 'anthropic/claude-sonnet-5.5',
  ollama: 'llama3.1',
};

export async function resolveAnthropicModel(orgId: string | null | undefined, task: LLMTask): Promise<string> {
  if (orgId) {
    const cfg = await getOrgAIConfig(orgId).catch(() => null);
    const route = cfg?.ai_models?.[task];
    if (route?.provider === 'anthropic' && route.model) return route.model;
  }
  return HARDCODED_DEFAULTS[task];
}

const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

export type ResolvedReasonProvider = {
  provider: LLMProvider;
  model: string;
  /** The save and notice seen when this run selected a workspace setting. */
  workspaceKey?: WorkspaceKeySnapshot;
  /** Plain (decrypted) key. Empty string when none configured — callers must gate on truthiness. */
  apiKey: string;
  /** Set for openai/openrouter/ollama; undefined for anthropic (SDK default host). */
  baseUrl?: string;
  /** Provider/model-specific reasoning effort; Sol supports low through max. */
  reasoningEffort?: string;
};

export type ReasonProviderReadiness = {
  ready: boolean;
  provider: LLMProvider;
  model: string;
  source: 'org_route' | 'env_fallback' | 'org_key_fallback' | 'org_ollama_fallback' | 'none';
  reason?: string;
};

type ReasonProviderSelectionInput = {
  route?: ModelRoute;
  orgApiKeys?: Partial<Record<LLMProvider, string>>;
  envApiKeys?: Partial<Record<Exclude<LLMProvider, 'ollama'>, string>>;
  orgOllamaUrl?: string | null;
  envOllamaUrl?: string | null;
};

function hasOllamaConfigured(orgOllamaUrl?: string | null, envOllamaUrl?: string | null): boolean {
  return Boolean(orgOllamaUrl?.trim() || envOllamaUrl?.trim());
}

export function selectReasonProvider(input: ReasonProviderSelectionInput): ReasonProviderReadiness {
  const route = input.route;
  const orgApiKeys = input.orgApiKeys ?? {};
  const envApiKeys = input.envApiKeys ?? {};

  if (route) {
    // Hosted mode: only named providers at their standard addresses.
    const address = aiProviderAddress(route.provider, route.provider === 'ollama' ? route.baseUrl ?? input.orgOllamaUrl : route.baseUrl);
    if (!address.allowed) {
      return { ready: false, provider: route.provider, model: route.model, source: 'org_route', reason: address.reason };
    }
    if (route.provider === 'ollama') {
      const ready = hasOllamaConfigured(input.orgOllamaUrl, route.baseUrl ?? input.envOllamaUrl);
      return {
        ready,
        provider: 'ollama',
        model: route.model,
        source: 'org_route',
        reason: ready ? undefined : 'Ollama reason route is configured, but no Ollama URL is configured.',
      };
    }

    // A custom base URL only ever receives the workspace's own key; the
    // install's environment key is used for standard addresses only.
    if (isCustomAiProviderAddress(route.provider, route.baseUrl)) {
      const hasOrgKey = Boolean(orgApiKeys[route.provider]?.trim());
      const label = route.provider === 'openai' ? 'OpenAI' : route.provider === 'openrouter' ? 'OpenRouter' : 'Anthropic';
      return {
        ready: hasOrgKey,
        provider: route.provider,
        model: route.model,
        source: 'org_route',
        reason: hasOrgKey ? undefined : `This ${label} route uses a custom address, so it needs a workspace API key. Add one in Settings → AI.`,
      };
    }

    const hasKey = Boolean(orgApiKeys[route.provider]?.trim() || envApiKeys[route.provider]?.trim());
    return {
      ready: hasKey,
      provider: route.provider,
      model: route.model,
      source: 'org_route',
      reason: hasKey ? undefined : `${route.provider} reason route is configured, but no API key is available.`,
    };
  }

  for (const provider of ['openai', 'anthropic', 'openrouter'] as const) {
    if (orgApiKeys[provider]?.trim()) {
      return {
        ready: true,
        provider,
        model: FALLBACK_REASON_MODELS[provider],
        source: 'org_key_fallback',
      };
    }
  }

  for (const provider of ['openai', 'anthropic', 'openrouter'] as const) {
    if (envApiKeys[provider]?.trim()) {
      return {
        ready: true,
        provider,
        model: FALLBACK_REASON_MODELS[provider],
        source: 'env_fallback',
      };
    }
  }

  if (aiProviderAddress('ollama').allowed && hasOllamaConfigured(input.orgOllamaUrl, input.envOllamaUrl)) {
    return {
      ready: true,
      provider: 'ollama',
      model: FALLBACK_REASON_MODELS.ollama,
      source: input.orgOllamaUrl?.trim() ? 'org_ollama_fallback' : 'env_fallback',
    };
  }

  return {
    ready: false,
    provider: 'anthropic',
    model: HARDCODED_DEFAULTS.reason,
    source: 'none',
    reason: 'No usable reasoning provider is configured.',
  };
}

export type ResolvedHandleRouteProvider = ResolvedReasonProvider & ReasonProviderReadiness & {
  handle: string;
};

/**
 * Resolves the full provider context for the agent's reasoning loop (the
 * `reason` task). Unlike resolveAnthropicModel/resolveAnthropicApiKey — which
 * assume Anthropic — this honors whichever provider the org pinned for `reason`
 * (anthropic | openai | openrouter | ollama), with env fallback per provider.
 * When `routeOverride` is supplied (e.g. for an explicit workspace handle route),
 * resolves ONLY that route and fails closed (`apiKey: ''`) if that provider has
 * no usable credential or is refused — never falling back to another provider.
 * Used by the provider-agnostic agent loop (agent-llm.ts).
 */
export async function resolveReasonProvider(
  orgId: string | null | undefined,
  routeOverride?: ModelRoute,
): Promise<ResolvedReasonProvider> {
  const stored = orgId ? await readStored(orgId).catch(() => null) : null;
  const cfg = stored && decodeOrgAIConfig(stored);
  const resolved = resolveReasonProviderFromConfig(cfg, routeOverride);
  const { provider } = resolved;
  if (stored && provider !== 'ollama' && cfg?.api_keys?.[provider] && resolved.apiKey) {
    resolved.workspaceKey = workspaceKeySnapshot(stored, provider);
  }
  return resolved;
}

/**
 * Resolves an explicit workspace handle route (e.g. `@chatgpt` -> OpenAI) with
 * full readiness status. Always fails closed (`ready: false`, `apiKey: ''`,
 * `baseUrl: undefined`) when the configured provider lacks a usable credential
 * or is refused by `aiProviderAddress`, never silently substituting another provider.
 */
export async function resolveHandleRouteProvider(
  orgId: string | null | undefined,
  handle: string,
  route: ModelRoute,
): Promise<ResolvedHandleRouteProvider> {
  const stored = orgId ? await readStored(orgId).catch(() => null) : null;
  const cfg = stored ? decodeOrgAIConfig(stored) : null;
  const resolved = resolveReasonProviderFromConfig(cfg, route);
  const { provider } = resolved;
  if (stored && provider !== 'ollama' && cfg?.api_keys?.[provider] && resolved.apiKey) {
    resolved.workspaceKey = workspaceKeySnapshot(stored, provider);
  }
  const readiness = selectReasonProvider({
    route,
    orgApiKeys: cfg?.api_keys ?? {},
    envApiKeys: {
      anthropic: env.ANTHROPIC_API_KEY,
      openai: env.OPENAI_API_KEY,
      openrouter: env.OPENROUTER_API_KEY,
    },
    orgOllamaUrl: cfg?.ollama_url,
    envOllamaUrl: environmentAiAddress(process.env.OLLAMA_URL) || null,
  });
  return {
    ...resolved,
    ...readiness,
    apiKey: readiness.ready ? resolved.apiKey : '',
    baseUrl: readiness.ready ? resolved.baseUrl : undefined,
    handle: normalizeHandleRouteName(handle),
  };
}

/** No I/O: private destination admission supplies its locked configuration. */
export function resolveReasonProviderFromConfig(
  cfg: OrgAIConfigRuntime | null,
  routeOverride?: ModelRoute,
): ResolvedReasonProvider {
  const route = routeOverride ?? cfg?.ai_models?.reason;
  const apiKeys = cfg?.api_keys ?? {};
  const ollamaUrl = cfg?.ollama_url;

  const selected = selectReasonProvider({
    route,
    orgApiKeys: apiKeys,
    envApiKeys: {
      anthropic: env.ANTHROPIC_API_KEY,
      openai: env.OPENAI_API_KEY,
      openrouter: env.OPENROUTER_API_KEY,
    },
    orgOllamaUrl: ollamaUrl,
    envOllamaUrl: environmentAiAddress(process.env.OLLAMA_URL) || null,
  });
  const provider = selected.provider;
  const model = selected.model;

  let apiKey = apiKeys[provider]?.trim() ?? '';
  // A route with a custom base URL uses the workspace key only (empty when unset).
  const customRouteAddress = Boolean(route && route.provider === provider && isCustomAiProviderAddress(provider, route.baseUrl));
  if (!apiKey && !customRouteAddress) {
    switch (provider) {
      case 'anthropic':
        apiKey = env.ANTHROPIC_API_KEY?.trim() || '';
        break;
      case 'openai':
        apiKey = env.OPENAI_API_KEY?.trim() || '';
        break;
      case 'openrouter':
        apiKey = env.OPENROUTER_API_KEY?.trim() || '';
        break;
      case 'ollama':
        apiKey = ''; // local — no key needed
        break;
    }
  }

  let baseUrl = typeof route?.baseUrl === 'string' ? route.baseUrl.trim() || undefined : route?.baseUrl;
  if (baseUrl !== undefined && typeof baseUrl !== 'string') {
    if (routeOverride) {
      return { provider: routeOverride.provider, model: routeOverride.model, apiKey: '', baseUrl: undefined };
    }
    return { provider: 'anthropic', model: HARDCODED_DEFAULTS.reason, apiKey: '', baseUrl: undefined };
  }
  if (provider === 'openai' && !baseUrl) baseUrl = OPENAI_BASE_URL;
  if (provider === 'openrouter' && !baseUrl) baseUrl = OPENROUTER_BASE_URL;
  if (provider === 'ollama' && !baseUrl) {
    baseUrl = ollamaUrl?.trim() || environmentAiAddress(process.env.OLLAMA_URL).trim() || environmentAiAddress(env.OLLAMA_URL).trim() || undefined;
  }

  // The one place the reasoning provider and its address are chosen for use.
  // In hosted mode a stored Ollama or custom address (saved before the rule,
  // or restored from a backup) is never used: it resolves as "no provider".
  const address = aiProviderAddress(provider, baseUrl);
  if (!address.allowed) {
    if (routeOverride) {
      return { provider: routeOverride.provider, model: routeOverride.model, apiKey: '', baseUrl: undefined };
    }
    return { provider: 'anthropic', model: HARDCODED_DEFAULTS.reason, apiKey: '', baseUrl: undefined };
  }
  return { provider, model, apiKey, baseUrl: address.baseUrl, reasoningEffort: route?.reasoning_effort };
}

export async function resolveUsableReasonProvider(
  orgId: string | null | undefined,
  routeOverride?: ModelRoute,
): Promise<ResolvedReasonProvider & ReasonProviderReadiness> {
  const [resolved, readiness] = await Promise.all([
    resolveReasonProvider(orgId, routeOverride),
    getReasonProviderReadiness(orgId, routeOverride),
  ]);
  return {
    ...resolved,
    ...readiness,
  };
}

export async function hasUsableReasonProvider(orgId: string | null | undefined): Promise<boolean> {
  const readiness = await getReasonProviderReadiness(orgId);
  return readiness.ready;
}

export async function getReasonProviderReadiness(
  orgId: string | null | undefined,
  routeOverride?: ModelRoute,
): Promise<ReasonProviderReadiness> {
  let route: ModelRoute | undefined = routeOverride;
  let apiKeys: Partial<Record<LLMProvider, string>> = {};
  let ollamaUrl: string | undefined;

  if (orgId) {
    const cfg = await getOrgAIConfig(orgId).catch(() => null);
    if (!route) route = cfg?.ai_models?.reason;
    apiKeys = cfg?.api_keys ?? {};
    ollamaUrl = cfg?.ollama_url;
  }

  return selectReasonProvider({
    route,
    orgApiKeys: apiKeys,
    envApiKeys: {
      anthropic: env.ANTHROPIC_API_KEY,
      openai: env.OPENAI_API_KEY,
      openrouter: env.OPENROUTER_API_KEY,
    },
    orgOllamaUrl: ollamaUrl,
    envOllamaUrl: environmentAiAddress(process.env.OLLAMA_URL) || null,
  });
}

/**
 * Returns the masked, UI-safe view of an org's AI config. The actual key
 * material is never returned — only a presence flag and the last 4 chars
 * for confirmation that the right key is stored.
 */
export async function getOrgAIConfigMasked(orgId: string): Promise<OrgAIConfigMasked> {
  const stored = await readStored(orgId);
  const api_keys: OrgAIConfigMasked['api_keys'] = {
    anthropic: { configured: false, mask: null },
    openai: { configured: false, mask: null },
    openrouter: { configured: false, mask: null },
    ollama: { configured: false, mask: null },
  };
  for (const p of PROVIDERS) {
    const enc = stored.api_keys?.[p];
    if (!enc) continue;
    const plain = safeDecrypt(enc);
    api_keys[p] = {
      configured: Boolean(plain?.trim()),
      mask: plain?.trim() ? `…${plain.slice(-4)}` : null,
    };
  }
  return {
    api_keys,
    ai_models: stored.ai_models ?? {},
    handle_routes: stored.handle_routes ?? {},
    ollama_url: stored.ollama_url ?? null,
    env_fallback: {
      anthropic: Boolean(env.ANTHROPIC_API_KEY?.trim()),
      openai: Boolean(env.OPENAI_API_KEY?.trim()),
      openrouter: Boolean(env.OPENROUTER_API_KEY?.trim()),
      ollama: aiProviderAddress('ollama').allowed
        && Boolean(stored.ollama_url?.trim() || process.env.OLLAMA_URL?.trim()),
    },
    refused_keys: KEYED_AI_PROVIDERS.filter((provider) => workspaceKeySnapshot(stored, provider)?.refusal),
  };
}

/**
 * Stores or removes an encrypted provider API key on the org. Pass an empty
 * string to clear the key. Other providers' keys are left untouched.
 */
export async function setOrgAPIKey(orgId: string, provider: LLMProvider, key: string): Promise<void> {
  const stored = await readStored(orgId);
  const api_keys = { ...(stored.api_keys ?? {}) };
  if (key && key.trim().length > 0) {
    api_keys[provider] = encrypt(key.trim());
  } else {
    delete api_keys[provider];
  }
  await writeStored(orgId, { ...stored, api_keys });
}

/**
 * Sets which provider+model handles a given task. Pass `null` to clear and
 * fall back to llm.ts defaults.
 */
export async function setOrgModelRoute(orgId: string, task: LLMTask, route: ModelRoute | null): Promise<void> {
  const stored = await readStored(orgId);
  const ai_models = { ...(stored.ai_models ?? {}) };
  if (route) ai_models[task] = route;
  else delete ai_models[task];
  await writeStored(orgId, { ...stored, ai_models });
}

/**
 * Sets or clears an admin-configured workspace handle route (e.g. `claude`,
 * `chatgpt`) stored in `orgs.ai_config.handle_routes`. Normalizes the handle
 * to lowercase/trimmed and rejects reserved (`defty`/`deft`/`agent`),
 * broadcast (`here`/`all`/`everyone`/`channel`), or malformed handles.
 * Pass `null` to delete the handle route.
 */
export async function setOrgHandleRoute(orgId: string, handle: string, route: ModelRoute | null): Promise<void> {
  const validated = validateHandleRouteName(handle);
  if (!validated.ok) {
    throw new Error(validated.reason);
  }
  const stored = await readStored(orgId);
  const handle_routes = { ...(stored.handle_routes ?? {}) };
  if (route) handle_routes[validated.handle] = route;
  else delete handle_routes[validated.handle];
  await writeStored(orgId, { ...stored, handle_routes });
}

/**
 * Stores the org-specific Ollama base URL, or null to clear and use env default.
 */
export async function setOrgOllamaUrl(orgId: string, url: string | null): Promise<void> {
  const stored = await readStored(orgId);
  if (url && url.trim().length > 0) {
    await writeStored(orgId, { ...stored, ollama_url: url.trim() });
  } else {
    const next = { ...stored };
    delete next.ollama_url;
    await writeStored(orgId, next);
  }
}

/**
 * Returns true when the org (or env fallback) has at least one usable
 * AI provider configured. Used to drive the "AI is off — configure a key"
 * banner and to gate the `/setup-ai` redirect.
 */
export async function hasAnyAIProvider(orgId: string | null | undefined): Promise<boolean> {
  if (orgId) {
    const cfg = await getOrgAIConfig(orgId).catch(() => null);
    if (cfg?.api_keys && Object.values(cfg.api_keys).some((key) => Boolean(key?.trim()))) return true;
    if (cfg?.ollama_url?.trim() && aiProviderAddress('ollama').allowed) return true;
  }
  return Boolean(env.ANTHROPIC_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || env.OPENROUTER_API_KEY?.trim() || environmentAiAddress(process.env.OLLAMA_URL).trim());
}
