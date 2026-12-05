/**
 * Anthropic model ids used at call time.
 *
 * Anthropic retired Claude Sonnet 4 (`claude-sonnet-4-20250514`) on
 * 15 June 2026; the Messages API answers 404 for it. Workspaces may still
 * have it saved as a task route, and older installs may name it in config.
 * Saved settings are left as they are: every path that sends an Anthropic
 * model name passes it through `anthropicModelForCall`, which swaps a retired
 * Sonnet 4 id for the current Sonnet.
 */

/** Default Anthropic model for the `reason` task (Defty, plans, tool use). */
export const DEFAULT_ANTHROPIC_REASON_MODEL = 'claude-sonnet-5-5';

/** Retired Sonnet 4 ids (dated id and its aliases), matched exactly after trim and lower-case. */
const RETIRED_SONNET_4_IDS = new Set(['claude-sonnet-4-20250514', 'claude-sonnet-4-0', 'claude-sonnet-4']);

/** The Anthropic model id to send: the configured id, or the current Sonnet in place of a retired Sonnet 4 id. */
export function anthropicModelForCall(model: string): string {
  return RETIRED_SONNET_4_IDS.has(model.trim().toLowerCase()) ? DEFAULT_ANTHROPIC_REASON_MODEL : model;
}
