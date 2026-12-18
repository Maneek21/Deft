/**
 * Independent runtime feature flags (kill-switches) for workspace agent and
 * personal MCP rollout controls.
 *
 * Every flag defaults to ON and is evaluated dynamically at call time so
 * workspace operators can disable any individual capability independently
 * without impacting other agent routes or ordinary human workspace flows.
 *
 * A flag is disabled only when its environment variable is explicitly set to
 * `'false'`, `'0'`, or `'off'` (case-insensitive, surrounding whitespace ignored).
 */

export type RolloutFlagEnv = Record<string, string | undefined>;

export const AGENT_ROLLOUT_FLAG_ENV_VARS = {
  mcp_compact_profiles: 'DEFT_MCP_COMPACT_PROFILES',
  handle_route_aliases: 'DEFT_HANDLE_ROUTE_ALIASES',
  agent_thread_follow: 'DEFT_AGENT_THREAD_FOLLOW',
  external_decision_cards: 'DEFT_EXTERNAL_DECISION_CARDS',
} as const;

export type AgentRolloutFlagsSnapshot = {
  mcp_compact_profiles: boolean;
  handle_route_aliases: boolean;
  agent_thread_follow: boolean;
  external_decision_cards: boolean;
};

const DISABLED_FLAG_VALUES = new Set(['false', '0', 'off']);

function isFlagEnabled(envKey: string, env: RolloutFlagEnv = process.env): boolean {
  const raw = env[envKey];
  if (typeof raw !== 'string') return true;
  const normalized = raw.trim().toLowerCase();
  return !DISABLED_FLAG_VALUES.has(normalized);
}

/**
 * Controls `?profile=core` and `?profile=work` catalog narrowing on Personal MCP.
 * When OFF, profile parameters degrade cleanly to `'full'` without expanding permissions.
 */
export function isMcpCompactProfilesEnabled(env: RolloutFlagEnv = process.env): boolean {
  return isFlagEnabled(AGENT_ROLLOUT_FLAG_ENV_VARS.mcp_compact_profiles, env);
}

/**
 * Controls workspace-level `@handle` model route aliases (`handle_routes`).
 * When OFF, workspace handle routes are skipped so `@claude`/`@chatgpt` behave as
 * unbound while explicit `@defty`, active agent employees, and human chat continue unchanged.
 */
export function isHandleRouteAliasesEnabled(env: RolloutFlagEnv = process.env): boolean {
  return isFlagEnabled(AGENT_ROLLOUT_FLAG_ENV_VARS.handle_route_aliases, env);
}

/**
 * Controls implicit single-employee thread follow-up wakes on unaddressed thread replies.
 * When OFF, implicit thread follow-up is suppressed while explicit `@mentions` continue unchanged.
 */
export function isAgentThreadFollowEnabled(env: RolloutFlagEnv = process.env): boolean {
  return isFlagEnabled(AGENT_ROLLOUT_FLAG_ENV_VARS.agent_thread_follow, env);
}

/**
 * Controls creation of new external decision proposal cards.
 * When OFF, new proposals are refused while existing in-flight decisions remain
 * visible, authorizable, reportable, verifiable, and settleable.
 */
export function isExternalDecisionCardsEnabled(env: RolloutFlagEnv = process.env): boolean {
  return isFlagEnabled(AGENT_ROLLOUT_FLAG_ENV_VARS.external_decision_cards, env);
}

/**
 * Safe, non-secret diagnostic snapshot of all four independent agent rollout flags.
 */
export function getAgentRolloutFlagsSnapshot(
  env: RolloutFlagEnv = process.env,
): AgentRolloutFlagsSnapshot {
  return {
    mcp_compact_profiles: isMcpCompactProfilesEnabled(env),
    handle_route_aliases: isHandleRouteAliasesEnabled(env),
    agent_thread_follow: isAgentThreadFollowEnabled(env),
    external_decision_cards: isExternalDecisionCardsEnabled(env),
  };
}
