/**
 * Independent runtime feature flags (kill-switches) for workspace agent and
 * personal MCP rollout controls.
 *
 * Flags are evaluated dynamically at call time so workspace operators can
 * toggle any individual capability independently without impacting other agent
 * routes or ordinary human workspace flows.
 *
 * - `DEFT_MCP_COMPACT_PROFILES` and `DEFT_AGENT_THREAD_FOLLOW` default to ON
 *   (`true`) and are disabled only when explicitly set to `'false'`, `'0'`, or
 *   `'off'` (case-insensitive, surrounding whitespace ignored).
 * - `DEFT_EXTERNAL_DECISION_CARDS` defaults to OFF (`false`) and is enabled
 *   only when explicitly set to `'true'`, `'1'`, or `'on'` (case-insensitive,
 *   surrounding whitespace ignored).
 */

export type RolloutFlagEnv = Record<string, string | undefined>;

export const AGENT_ROLLOUT_FLAG_ENV_VARS = {
  mcp_compact_profiles: 'DEFT_MCP_COMPACT_PROFILES',
  agent_thread_follow: 'DEFT_AGENT_THREAD_FOLLOW',
  external_decision_cards: 'DEFT_EXTERNAL_DECISION_CARDS',
} as const;

export type AgentRolloutFlagsSnapshot = {
  mcp_compact_profiles: boolean;
  agent_thread_follow: boolean;
  external_decision_cards: boolean;
};

const DISABLED_FLAG_VALUES = new Set(['false', '0', 'off']);
const ENABLED_FLAG_VALUES = new Set(['true', '1', 'on']);

function isFlagEnabledByDefault(envKey: string, env: RolloutFlagEnv = process.env): boolean {
  const raw = env[envKey];
  if (typeof raw !== 'string') return true;
  const normalized = raw.trim().toLowerCase();
  return !DISABLED_FLAG_VALUES.has(normalized);
}

function isFlagDisabledByDefault(envKey: string, env: RolloutFlagEnv = process.env): boolean {
  const raw = env[envKey];
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return ENABLED_FLAG_VALUES.has(normalized);
}

/**
 * Controls `?profile=core` and `?profile=work` catalog narrowing on Personal MCP.
 * Defaults to ON. When OFF, profile parameters degrade cleanly to `'full'`
 * without expanding permissions.
 */
export function isMcpCompactProfilesEnabled(env: RolloutFlagEnv = process.env): boolean {
  return isFlagEnabledByDefault(AGENT_ROLLOUT_FLAG_ENV_VARS.mcp_compact_profiles, env);
}

/**
 * Controls implicit single-employee thread follow-up wakes on unaddressed thread replies.
 * Defaults to ON. When OFF, implicit thread follow-up is suppressed while explicit
 * `@mentions` continue unchanged.
 */
export function isAgentThreadFollowEnabled(env: RolloutFlagEnv = process.env): boolean {
  return isFlagEnabledByDefault(AGENT_ROLLOUT_FLAG_ENV_VARS.agent_thread_follow, env);
}

/**
 * Controls creation of new external decision proposal cards.
 * Defaults to OFF (`false`) — enabled only when explicitly set to `'true'`,
 * `'1'`, or `'on'`. When OFF, new proposals are refused while existing
 * in-flight decisions remain visible, authorizable, reportable, verifiable,
 * and settleable.
 */
export function isExternalDecisionCardsEnabled(env: RolloutFlagEnv = process.env): boolean {
  return isFlagDisabledByDefault(AGENT_ROLLOUT_FLAG_ENV_VARS.external_decision_cards, env);
}

/**
 * Safe, non-secret diagnostic snapshot of all three independent agent rollout flags.
 */
export function getAgentRolloutFlagsSnapshot(
  env: RolloutFlagEnv = process.env,
): AgentRolloutFlagsSnapshot {
  return {
    mcp_compact_profiles: isMcpCompactProfilesEnabled(env),
    agent_thread_follow: isAgentThreadFollowEnabled(env),
    external_decision_cards: isExternalDecisionCardsEnabled(env),
  };
}
