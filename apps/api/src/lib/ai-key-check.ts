// Checks a workspace's AI provider key before it is saved, and remembers when
// a saved one is refused later.
//
// The key is sent only to the provider it belongs to, in a header, by a read
// that costs nothing. It is never logged, and no error from here carries it.

import { sql } from 'drizzle-orm';
import { orgs } from '@deft/db/schema';
import { isCustomAiProviderAddress, STANDARD_AI_PROVIDER_ADDRESSES } from './ai-provider-address.js';
import { db } from './db.js';
import { isHostedMode } from './hosted-mode.js';
import {
  decodeOrgAIConfig,
  KEYED_AI_PROVIDERS,
  storedKeyId,
  type KeyedAiProvider,
  type OrgAIConfigStored,
} from './org-ai-config.js';
import { assertNotPaused } from './paused-start.js';

export const AI_PROVIDER_LABELS: Record<KeyedAiProvider, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
};

/** The code of a save refused because of the key in it. */
export const AI_KEY_REFUSED = 'AI_KEY_REFUSED';

export type AiKeyCheck =
  | 'accepted'
  /** The provider said the key itself is wrong (401). */
  | 'refused'
  /** No clear answer: no reply in time, a busy or failing provider, a key without the right to this read (403), anything else. Never a refusal. */
  | 'unchecked'
  /** It has a space or a character no key has, so it cannot be sent at all. */
  | 'malformed';

/** Tests substitute provider replies and observe when a background clear settles. */
export const aiKeyCheckDeps: {
  fetch: typeof fetch;
  timeoutMs: number;
  clearRefusedWorkspaceKey: typeof clearRefusedWorkspaceKey;
} = {
  fetch: (input, init) => fetch(input, init),
  timeoutMs: 5_000,
  clearRefusedWorkspaceKey,
};

const CHECKS: Record<KeyedAiProvider, (key: string) => { url: string; headers: Record<string, string> }> = {
  anthropic: (key) => ({
    url: `${STANDARD_AI_PROVIDER_ADDRESSES.anthropic}/v1/models?limit=1`,
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
  }),
  openai: (key) => ({ url: `${STANDARD_AI_PROVIDER_ADDRESSES.openai}/models`, headers: { authorization: `Bearer ${key}` } }),
  // OpenRouter's model list is public, so it would accept any key. This one describes the key itself.
  openrouter: (key) => ({ url: `${STANDARD_AI_PROVIDER_ADDRESSES.openrouter}/key`, headers: { authorization: `Bearer ${key}` } }),
};

export async function checkAiKey(provider: KeyedAiProvider, key: string): Promise<AiKeyCheck> {
  if (!/^[\x21-\x7e]+$/.test(key)) return 'malformed';
  const { url, headers } = CHECKS[provider](key);
  try {
    assertNotPaused('the language model provider');
    const res = await aiKeyCheckDeps.fetch(url, {
      method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(aiKeyCheckDeps.timeoutMs),
    });
    if (res.status !== 401) {
      await res.body?.cancel().catch(() => undefined);
      return res.ok ? 'accepted' : 'unchecked';
    }
    // A restricted key can be fine for Defty and still not be allowed to make this read.
    // The 401 itself is the answer, so a body that cannot be read still refuses the key.
    const body = await res.text().catch(() => '');
    return /missing scopes|insufficient permissions/i.test(body) ? 'unchecked' : 'refused';
  } catch {
    return 'unchecked';
  }
}

/**
 * True when this workspace uses the provider at an address of its own, so its
 * key may belong to that server and must not be judged by (or sent to) the
 * standard one. Never true in hosted mode, which allows standard addresses only.
 */
export function usesCustomAiAddress(
  provider: KeyedAiProvider,
  config: { ai_models?: OrgAIConfigStored['ai_models']; embed?: { base_url?: string | null } },
): boolean {
  if (isHostedMode()) return false;
  if (Object.values(config.ai_models ?? {}).some((route) => route?.provider === provider && isCustomAiProviderAddress(provider, route.baseUrl))) return true;
  if (provider === 'openai') return isCustomAiProviderAddress('openai', config.embed?.base_url);
  return provider === 'anthropic' && isCustomAiProviderAddress('anthropic', process.env.ANTHROPIC_BASE_URL);
}

/** Why a key was not saved. */
export function aiKeyNotSavedMessage(provider: KeyedAiProvider, check: 'refused' | 'malformed'): string {
  const label = AI_PROVIDER_LABELS[provider];
  if (check === 'malformed') return `This is not a complete ${label} key: it has a space or a character that keys do not use. Copy it again and try once more.`;
  const refused = `${label} did not accept this key. Check it and try again.`;
  // Elsewhere the key may be for a server of their own, which Deft learns about from the model route.
  return isHostedMode() ? refused : `${refused} If it is for a server of your own, set that address in Settings, AI, Model routing first.`;
}

/** Said after a key was saved without a clear answer from its provider. */
export function aiKeyUncheckedMessage(provider: KeyedAiProvider): string {
  return `Your ${AI_PROVIDER_LABELS[provider]} key is saved, but it could not be checked yet. If Defty does not answer, check the key in Settings, AI.`;
}

/** What Defty says when the provider refuses the workspace's own key. */
export function aiKeyRefusedReply(provider: KeyedAiProvider): string {
  return `This workspace's ${AI_PROVIDER_LABELS[provider]} key was refused. An owner or admin can fix it in Settings, AI.`;
}

// ─── A saved key refused later ───
//
// The mark is `ai_config.refused_keys[provider]` (org-ai-config.ts). Both
// writes are single statements on that one field: they can never undo a change
// an admin is saving at the same time.

/**
 * Call when a provider refused `usedKey`. Returns true when that is this
 * workspace's own key (not one that came with the install), and marks it for
 * Settings, AI.
 */
export async function noteRefusedWorkspaceKey(orgId: string, provider: string, usedKey: string): Promise<boolean> {
  const keyed = KEYED_AI_PROVIDERS.find((candidate) => candidate === provider);
  if (!keyed) return false;
  try {
    const { rows } = await db.execute(sql`SELECT ai_config FROM ${orgs} WHERE id = ${orgId}`);
    const stored = (rows[0]?.ai_config ?? {}) as OrgAIConfigStored;
    const encrypted = stored.api_keys?.[keyed];
    if (!encrypted || decodeOrgAIConfig(stored).api_keys?.[keyed] !== usedKey) return false;
    await db.execute(sql`UPDATE ${orgs} SET ai_config = jsonb_set(ai_config, '{refused_keys}',
        coalesce(ai_config->'refused_keys', '{}'::jsonb) || jsonb_build_object(${keyed}::text, ${storedKeyId(encrypted)}::text))
      WHERE id = ${orgId} AND ai_config->'api_keys'->>${keyed}::text = ${encrypted}`);
    return true;
  } catch {
    console.warn('[ai-key] A refused key could not be noted');
    return false;
  }
}

/**
 * The provider answered `usedKey` again: take the mark off, but only when that
 * is still the stored key the mark names. An answer for a key that has since
 * been replaced says nothing about the new one. Writes only when there is a mark.
 */
export async function clearRefusedWorkspaceKey(orgId: string, provider: string, usedKey: string): Promise<void> {
  const keyed = KEYED_AI_PROVIDERS.find((candidate) => candidate === provider);
  if (!keyed) return;
  const { rows } = await db.execute(sql`SELECT ai_config FROM ${orgs}
    WHERE id = ${orgId} AND ai_config->'refused_keys'->${keyed}::text IS NOT NULL`);
  const stored = rows[0]?.ai_config as OrgAIConfigStored | undefined;
  const encrypted = stored?.api_keys?.[keyed];
  if (!stored || !encrypted || stored.refused_keys?.[keyed] !== storedKeyId(encrypted)
    || decodeOrgAIConfig(stored).api_keys?.[keyed] !== usedKey) return;
  await db.execute(sql`UPDATE ${orgs} SET ai_config = ai_config #- ARRAY['refused_keys', ${keyed}::text]
    WHERE id = ${orgId} AND ai_config->'api_keys'->>${keyed}::text = ${encrypted}
      AND ai_config->'refused_keys'->>${keyed}::text = ${storedKeyId(encrypted)}`);
}
