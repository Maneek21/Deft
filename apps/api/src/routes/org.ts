import { writeAiConfig } from '../lib/personal-agent-rule.js';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { ModelRouteSchema } from '@deft/shared';
import { eq, and } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { orgMembers, orgs } from '@deft/db/schema';
import {
  decodeOrgAIConfig,
  selectReasonProvider,
  storedKeyId,
  KEYED_AI_PROVIDERS,
  type LLMProvider,
  type LLMTask,
  type OrgAIConfigMasked,
  type OrgAIConfigStored,
} from '../lib/org-ai-config.js';
import { resolveEmbedConfig, type StoredAIConfig } from '../lib/embed.js';
import { decrypt, encrypt } from '../lib/encryption.js';
import { env } from '../lib/env.js';
import { aiProviderAddress, environmentAiAddress, HOSTED_AI_ADDRESS_REFUSED, transcriptionProviderAllowed } from '../lib/ai-provider-address.js';
import { effectiveTranscriptionProvider } from '../lib/transcription.js';
import { isHostedMode } from '../lib/hosted-mode.js';
import {
  AI_KEY_REFUSED,
  aiKeyNotSavedMessage,
  aiKeyUncheckedMessage,
  checkAiKey,
  usesCustomAiAddress,
} from '../lib/ai-key-check.js';

export const orgRoutes = new Hono();

const PROVIDERS: readonly LLMProvider[] = ['anthropic', 'openai', 'openrouter', 'ollama'];
const TASKS: readonly LLMTask[] = ['classify', 'summarize', 'reason', 'extract'];

type StoredOrgAiConfig = OrgAIConfigStored & StoredAIConfig & {
  transcription?: { provider?: 'local' | 'openai' | 'deepgram' };
  [key: string]: unknown;
};

/** True when the caller's stored membership (never a supplied role) may change AI settings. */
async function canManageAiSettings(c: Context): Promise<boolean> {
  const user = c.get('user') as { id: string; org_id: string };
  const [m] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(and(eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, user.id)))
    .limit(1);
  return Boolean(m && (m.role === 'owner' || m.role === 'admin'));
}

async function requireAdmin(c: Context): Promise<true | Response> {
  if (!(await canManageAiSettings(c))) {
    return c.json({ error: 'Admin only', code: 'FORBIDDEN' }, 403);
  }
  return true;
}

async function readOrgAiConfig(orgId: string): Promise<StoredOrgAiConfig> {
  const [row] = await db.select({ ai_config: orgs.ai_config }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  return (row?.ai_config ?? {}) as StoredOrgAiConfig;
}

function safeDecryptKey(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    return decrypt(value);
  } catch {
    return null;
  }
}

function hasAnyAIProviderFromRuntime(cfg: ReturnType<typeof decodeOrgAIConfig>): boolean {
  if (cfg.api_keys && Object.values(cfg.api_keys).some((key) => Boolean(key?.trim()))) return true;
  if (cfg.ollama_url?.trim() && aiProviderAddress('ollama').allowed) return true;
  return Boolean(
    env.ANTHROPIC_API_KEY?.trim()
    || env.OPENAI_API_KEY?.trim()
    || env.OPENROUTER_API_KEY?.trim()
    || environmentAiAddress(process.env.OLLAMA_URL).trim(),
  );
}

function reasonReadinessFromRuntime(cfg: ReturnType<typeof decodeOrgAIConfig>) {
  return selectReasonProvider({
    route: cfg.ai_models?.reason,
    orgApiKeys: cfg.api_keys ?? {},
    envApiKeys: {
      anthropic: env.ANTHROPIC_API_KEY,
      openai: env.OPENAI_API_KEY,
      openrouter: env.OPENROUTER_API_KEY,
    },
    orgOllamaUrl: cfg.ollama_url,
    envOllamaUrl: environmentAiAddress(process.env.OLLAMA_URL) || null,
  });
}

function transcriptionConfigFromStored(stored: StoredOrgAiConfig): {
  provider: 'local' | 'openai' | 'deepgram';
  effective: 'local' | 'openai' | 'deepgram' | 'none';
} {
  const orgChoice = stored.transcription?.provider;
  return {
    provider: orgChoice ?? env.TRANSCRIPTION_PROVIDER,
    // Hosted mode: local Whisper is never used, so it is never reported as in use.
    effective: effectiveTranscriptionProvider(orgChoice),
  };
}

async function buildAiConfigResponse(orgId: string, stored: StoredOrgAiConfig, canManage: boolean) {
  const runtime = decodeOrgAIConfig(stored);
  const has_provider = hasAnyAIProviderFromRuntime(runtime);
  const reason_provider = reasonReadinessFromRuntime(runtime);
  if (!canManage) {
    return {
      can_manage: false,
      has_provider,
      has_reason_provider: reason_provider.ready,
      hosted: isHostedMode(),
    };
  }
  const { chatSortingStatus } = await import('../lib/llm.js');
  const api_keys: OrgAIConfigMasked['api_keys'] = {
    anthropic: { configured: false, mask: null },
    openai: { configured: false, mask: null },
    openrouter: { configured: false, mask: null },
    ollama: { configured: false, mask: null },
  };
  for (const p of PROVIDERS) {
    const enc = stored.api_keys?.[p];
    if (!enc) continue;
    const plain = safeDecryptKey(enc);
    api_keys[p] = {
      configured: Boolean(plain?.trim()),
      mask: plain?.trim() ? `…${plain.slice(-4)}` : null,
    };
  }
  const refused_keys = KEYED_AI_PROVIDERS.filter((provider) => {
    const encrypted = stored.api_keys?.[provider];
    if (!encrypted) return false;
    const id = storedKeyId(encrypted);
    const refusal = stored.refused_keys?.[provider];
    return typeof refusal === 'string' && refusal.split(':', 1)[0] === id;
  });
  const embedCfg = resolveEmbedConfig(stored);
  const masked: OrgAIConfigMasked = {
    chat_sorting: chatSortingStatus(orgId, runtime),
    api_keys,
    ai_models: stored.ai_models ?? {},
    ollama_url: stored.ollama_url ?? null,
    env_fallback: {
      anthropic: Boolean(env.ANTHROPIC_API_KEY?.trim()),
      openai: Boolean(env.OPENAI_API_KEY?.trim()),
      openrouter: Boolean(env.OPENROUTER_API_KEY?.trim()),
      ollama: aiProviderAddress('ollama').allowed
        && Boolean(stored.ollama_url?.trim() || process.env.OLLAMA_URL?.trim()),
    },
    refused_keys,
  };
  return {
    ...masked,
    can_manage: true,
    has_provider,
    has_reason_provider: reason_provider.ready,
    reason_provider,
    embed: {
      provider: embedCfg.provider,
      base_url: embedCfg.base_url,
      model: embedCfg.model,
      has_key: Boolean(embedCfg.api_key),
    },
    transcription: transcriptionConfigFromStored(stored),
    // Hosted cells refuse Ollama, custom AI addresses and local transcription;
    // the settings page hides those options when this is true.
    hosted: isHostedMode(),
  };
}

// GET /api/org/ai-config — masked config + a summary of usable providers.
// Only people who can change the AI settings see the configuration. Everyone
// else learns whether AI is usable and nothing more: no provider, no model,
// and never any part of a stored key.
orgRoutes.get('/ai-config', async (c) => {
  const user = c.get('user');
  const [canManage, stored] = await Promise.all([
    canManageAiSettings(c),
    readOrgAiConfig(user.org_id),
  ]);
  return c.json(await buildAiConfigResponse(user.org_id, stored, canManage));
});

const updateSchema = z.object({
  api_keys: z
    .object({
      anthropic: z.string().optional(),
      openai: z.string().optional(),
      openrouter: z.string().optional(),
      ollama: z.string().optional(),
    })
    .optional(),
  ai_models: z
    .object({
      classify: ModelRouteSchema.nullable().optional(),
      summarize: ModelRouteSchema.nullable().optional(),
      reason: ModelRouteSchema.nullable().optional(),
      extract: ModelRouteSchema.nullable().optional(),
    })
    .optional(),
  ollama_url: z.string().nullable().optional(),
  embed: z
    .object({
      provider: z.enum(['openai', 'off']).optional(),
      base_url: z.string().nullable().optional(),
      model: z.string().nullable().optional(),
    })
    .optional(),
  transcription: z
    .object({
      provider: z.enum(['local', 'openai', 'deepgram']).nullable().optional(),
    })
    .optional(),
});

/**
 * Hosted mode refuses Ollama and custom AI addresses at save time (the same
 * rule refuses them again where the provider is resolved for use). Returns
 * the reason for the first refused address, or null. Always null self-hosted.
 */
function refusedAiAddress(data: z.infer<typeof updateSchema>): string | null {
  const decisions: ReturnType<typeof aiProviderAddress>[] = [];
  if (typeof data.ollama_url === 'string' && data.ollama_url.trim()) {
    decisions.push(aiProviderAddress('ollama', data.ollama_url));
  }
  for (const t of TASKS) {
    const route = data.ai_models?.[t];
    if (route) decisions.push(aiProviderAddress(route.provider, route.baseUrl));
  }
  if (typeof data.embed?.base_url === 'string' && data.embed.base_url.trim()) {
    decisions.push(aiProviderAddress('openai', data.embed.base_url));
  }
  for (const decision of decisions) if (!decision.allowed) return decision.reason;
  if (data.transcription?.provider && !transcriptionProviderAllowed(data.transcription.provider)) {
    return 'Local transcription is not available on hosted Deft. Use OpenAI or Deepgram.';
  }
  return null;
}

type AiConfigForKeys = Parameters<typeof usesCustomAiAddress>[1];

/**
 * Asks each provider about the key being saved. A key the provider does not
 * accept refuses the whole request, before anything is written. A provider
 * that cannot answer never stops a save: the key is kept and `notice` says
 * it was not checked.
 */
async function checkNewAiKeys(
  stored: StoredOrgAiConfig,
  data: z.infer<typeof updateSchema>,
): Promise<{ refused: string | null; notice: string | null }> {
  const fresh = KEYED_AI_PROVIDERS.flatMap((provider) => {
    const key = data.api_keys?.[provider]?.trim();
    return key ? [{ provider, key }] : [];
  });
  if (fresh.length === 0) return { refused: null, notice: null };
  // Addresses as they will be once this request is saved.
  const storedForKeys = stored as AiConfigForKeys;
  const ai_models = { ...storedForKeys.ai_models };
  for (const task of TASKS) {
    const route = data.ai_models?.[task];
    if (route === null) delete ai_models[task];
    else if (route) ai_models[task] = route;
  }
  const embed = data.embed?.base_url === undefined ? storedForKeys.embed : { base_url: data.embed.base_url };
  // A key for an address of their own is not sent to the standard provider, so it stays unchecked.
  const results = await Promise.all(fresh.map(async ({ provider, key }) => ({
    provider,
    check: usesCustomAiAddress(provider, { ai_models, embed }) ? 'unchecked' as const : await checkAiKey(provider, key),
  })));
  for (const { provider, check } of results) {
    if (check === 'refused' || check === 'malformed') return { refused: aiKeyNotSavedMessage(provider, check), notice: null };
  }
  const unchecked = results.filter(({ check }) => check === 'unchecked').map(({ provider }) => aiKeyUncheckedMessage(provider));
  return { refused: null, notice: unchecked.join(' ') || null };
}

// PUT /api/org/ai-config — admin-only partial update
orgRoutes.put('/ai-config', async (c) => {
  const guard = await requireAdmin(c);
  if (guard !== true) return guard;

  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', detail: parsed.error.message }, 400);
  }
  // Checked before anything is written, so a refused request changes nothing.
  const refused = refusedAiAddress(parsed.data);
  if (refused) return c.json({ error: refused, code: HOSTED_AI_ADDRESS_REFUSED }, 400);

  const stored = await readOrgAiConfig(user.org_id);
  const keys = await checkNewAiKeys(stored, parsed.data);
  if (keys.refused) return c.json({ error: keys.refused, code: AI_KEY_REFUSED }, 400);

  const next: StoredOrgAiConfig = { ...stored };
  let apiKeysChanged = false;

  // Apply api_keys updates. Empty string = clear that provider.
  if (parsed.data.api_keys) {
    const api_keys = { ...(stored.api_keys ?? {}) };
    for (const p of PROVIDERS) {
      const v = parsed.data.api_keys[p];
      if (typeof v === 'string') {
        apiKeysChanged = true;
        if (v.trim().length > 0) {
          api_keys[p] = encrypt(v.trim());
        } else {
          delete api_keys[p];
        }
      }
    }
    next.api_keys = api_keys;
  }

  // Apply ai_models updates. null = clear that route.
  if (parsed.data.ai_models) {
    const ai_models = { ...(stored.ai_models ?? {}) };
    for (const t of TASKS) {
      const route = parsed.data.ai_models[t];
      if (route === undefined) continue; // not present in request — leave alone
      if (route) ai_models[t] = route;
      else delete ai_models[t];
    }
    next.ai_models = ai_models;
  }

  // Apply ollama_url
  if (parsed.data.ollama_url !== undefined) {
    if (parsed.data.ollama_url && parsed.data.ollama_url.trim().length > 0) {
      next.ollama_url = parsed.data.ollama_url.trim();
    } else {
      delete next.ollama_url;
    }
  }

  // Apply embed config
  if (parsed.data.embed) {
    const embed = { ...(stored.embed ?? {}) };
    if (parsed.data.embed.provider) embed.provider = parsed.data.embed.provider;
    if (parsed.data.embed.base_url === null) delete embed.base_url;
    else if (typeof parsed.data.embed.base_url === 'string' && parsed.data.embed.base_url.trim()) {
      embed.base_url = parsed.data.embed.base_url.trim();
    }
    if (parsed.data.embed.model === null) delete embed.model;
    else if (typeof parsed.data.embed.model === 'string' && parsed.data.embed.model.trim()) {
      embed.model = parsed.data.embed.model.trim();
    }
    next.embed = embed;
  }

  // Apply transcription config — null clears the override and falls back to env.
  if (parsed.data.transcription !== undefined) {
    if (parsed.data.transcription.provider == null) {
      delete next.transcription;
    } else {
      next.transcription = { provider: parsed.data.transcription.provider };
    }
  }

  await writeAiConfig(user.org_id, next, db);
  if (apiKeysChanged) {
    (await import('../lib/llm.js')).retrySmallModel(user.org_id);
  }

  return c.json({
    ...(await buildAiConfigResponse(user.org_id, next, true)),
    // Says a saved key could not be checked yet; null when there is nothing to say.
    key_notice: keys.notice,
  });
});
