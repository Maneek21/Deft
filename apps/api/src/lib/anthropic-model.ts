/**
 * Anthropic model ids used at call time.
 *
 * Anthropic retired Claude Sonnet 4 (`claude-sonnet-4-20250514`) on
 * 15 June 2026 and Claude Sonnet 4.5 (`claude-sonnet-4-5-20250929`) on
 * 30 November 2026; the Messages API answers 404 for both. Workspaces may
 * still have one saved as a task route, and older installs may name one in
 * config. Saved settings are left as they are: every path that sends an
 * Anthropic model name passes it through `anthropicModelForCall`, which swaps
 * a retired Sonnet id for the current Sonnet.
 *
 * Retired Opus ids (for example `claude-opus-4-20250514`) are not remapped:
 * Opus is never a default here, and swapping a chosen Opus for Sonnet would
 * change the model a workspace picked on purpose.
 */

/** Default Anthropic model for the `reason` task (Defty, plans, tool use). */
export const DEFAULT_ANTHROPIC_REASON_MODEL = 'claude-sonnet-5-5';

/** Retired Sonnet 4 and 4.5 ids (dated ids and aliases), matched exactly after trim and lower-case. */
const RETIRED_SONNET_IDS = new Set([
  'claude-sonnet-4-20250514',
  'claude-sonnet-4-0',
  'claude-sonnet-4',
  'claude-sonnet-4-5-20250929',
  'claude-sonnet-4-5',
]);

/** The Anthropic model id to send: the configured id, or the current Sonnet in place of a retired Sonnet id. */
export function anthropicModelForCall(model: string): string {
  return RETIRED_SONNET_IDS.has(model.trim().toLowerCase()) ? DEFAULT_ANTHROPIC_REASON_MODEL : model;
}

/**
 * The `model` and, when it applies, `thinking` fields for a native Anthropic
 * Messages API request.
 *
 * Sonnet 5.5 runs adaptive thinking when a request sends no `thinking`, and
 * `max_tokens` caps thinking and answer text together, so our token budgets
 * (sized for Sonnet 4, which did not think) could be spent before any text.
 * `{ type: 'between_tools' }` keeps Sonnet 4's behaviour: no thinking before
 * the answer, only short notes between tool calls (returned as `thinking`
 * blocks). Only Sonnet 5.5 accepts it, only at effort `high` or below (we send
 * none, so the default `high` applies, or `low` for a connected app's question),
 * and with no other field inside `thinking`. Every other model gets no `thinking`
 * field at all.
 */
export function anthropicCallFields(configuredModel: string): { model: string; thinking?: { type: 'between_tools' } } {
  const model = anthropicModelForCall(configuredModel);
  return model === DEFAULT_ANTHROPIC_REASON_MODEL ? { model, thinking: { type: 'between_tools' } } : { model };
}

/** Retired Anthropic slugs on OpenRouter, mapped to the slug to send. Matched exactly after trim and lower-case. */
const RETIRED_OPENROUTER_SLUGS = new Map([['anthropic/claude-sonnet-4', 'anthropic/claude-sonnet-5.5']]);

/**
 * The OpenRouter model slug to send. `anthropic/claude-sonnet-4` is no longer
 * on OpenRouter's model list, so a saved route naming it is sent as
 * `anthropic/claude-sonnet-5.5`. Use only on the OpenRouter path; saved
 * settings are left as they are.
 */
export function openRouterModelForCall(model: string): string {
  return RETIRED_OPENROUTER_SLUGS.get(model.trim().toLowerCase()) ?? model;
}

/**
 * The model a call to `provider` actually sends for a configured `model`:
 * the Anthropic remap for `anthropic`, the OpenRouter remap for `openrouter`,
 * otherwise the configured model. Anything that binds, records or prices the
 * model (private approvals, message metadata, traces, cost) uses this, so it
 * names the model that receives the request, not the saved setting.
 */
export function modelForCall(provider: string, model: string): string {
  if (provider === 'anthropic') return anthropicModelForCall(model);
  if (provider === 'openrouter') return openRouterModelForCall(model);
  return model;
}
