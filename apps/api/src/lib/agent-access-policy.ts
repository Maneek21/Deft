import { and, eq, inArray } from 'drizzle-orm';
import { orgMembers, teamMembers, teams } from '@deft/db/schema';
import { answersOnlyItsOwner } from './agent-personal-program.js';
import { db } from './db.js';
import { eligibleAgentOwner, ownerLeftMarker } from './agent-owner-rule.js';

export const OWNER_LEFT_MESSAGE = 'Its owner has left. Take it over first.';

export const AGENT_ACCESS_PRESETS = ['private', 'team', 'workspace'] as const;
export type AgentAccessPreset = (typeof AGENT_ACCESS_PRESETS)[number];

export type AgentAccessPolicy = {
  preset: AgentAccessPreset;
  allowed_user_ids?: string[];
  allowed_team_ids?: string[];
};

export type NormalizedAgentAccessPolicy = {
  preset: AgentAccessPreset;
  allowed_user_ids: string[];
  allowed_team_ids: string[];
};

export type ResolvedAgentAccessPolicy = NormalizedAgentAccessPolicy & {
  owner_left?: true;
  /** True when heartbeat_overrides.access_policy was absent and fell back to legacy 'workspace'. */
  is_default_legacy: boolean;
  /** True when the employee has no project_ids restriction (broad workspace project access). */
  legacy_broad_project_access: boolean;
  /** True when an explicit heartbeat_overrides.access_policy was malformed and failed closed to 'private'. */
  is_malformed_policy?: boolean;
};

export type AgentPickupMode = 'paused' | 'manual_pickup' | 'listener';

export type AgentOperatorProfile = {
  preset: AgentAccessPreset;
  owner_user_id: string | null;
  allowed_user_ids: string[];
  allowed_team_ids: string[];
  pickup_mode: AgentPickupMode;
  legacy_broad_project_access: boolean;
  last_verified_at: Date | string | null;
  invoke_summary: string;
  resource_summary: string;
};

export type AccessPresetSnapshot = {
  preset: AgentAccessPreset;
  allowed_user_ids: string[];
  allowed_team_ids: string[];
  project_ids: string[] | null;
  space_ids: string[] | null;
  legacy_broad_project_access: boolean;
};

export type AccessPresetTransitionPreview = {
  current: AccessPresetSnapshot;
  proposed: AccessPresetSnapshot;
  warnings: string[];
  changes_broad_project_access: boolean;
};

export type AgentAccessEmployeeShape = {
  created_by?: string | null;
  runtime_kind?: string | null;
  heartbeat_overrides?: unknown;
  project_ids?: readonly string[] | null;
  space_ids?: readonly string[] | null;
  is_active?: boolean | null;
  wake_mode?: string | null;
  last_verified_at?: Date | string | null;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isAgentAccessPreset(value: unknown): value is AgentAccessPreset {
  return value === 'private' || value === 'team' || value === 'workspace';
}

function normalizeStringIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function hasBroadProjectAccess(projectIds: readonly string[] | null | undefined): boolean {
  return !projectIds || projectIds.length === 0;
}

export function normalizeAgentAccessPolicy(policy: AgentAccessPolicy): NormalizedAgentAccessPolicy {
  const preset: AgentAccessPreset = isAgentAccessPreset(policy.preset) ? policy.preset : 'workspace';
  if (preset === 'workspace') {
    return {
      preset,
      allowed_user_ids: [],
      allowed_team_ids: [],
    };
  }
  if (preset === 'private') {
    return {
      preset,
      allowed_user_ids: normalizeStringIds(policy.allowed_user_ids),
      allowed_team_ids: [],
    };
  }
  return {
    preset,
    allowed_user_ids: normalizeStringIds(policy.allowed_user_ids),
    allowed_team_ids: normalizeStringIds(policy.allowed_team_ids),
  };
}

/**
 * Reads and normalizes `access_policy` stored under `agent_employees.heartbeat_overrides.access_policy`.
 * Legacy employees without an explicit `access_policy` default to `'workspace'` so existing team agents
 * never silently break, while flagging `legacy_broad_project_access` when `project_ids` is unset/empty.
 * Malformed explicit `access_policy` values fail closed to `'private'` with `is_malformed_policy: true`.
 */
export function readAgentAccessPolicy(
  employee: Pick<AgentAccessEmployeeShape, 'heartbeat_overrides' | 'project_ids'>,
): ResolvedAgentAccessPolicy {
  const policy = resolveAgentAccessPolicy(employee);
  return ownerLeftMarker(employee.heartbeat_overrides) ? { ...policy, owner_left: true } : policy;
}

function resolveAgentAccessPolicy(employee: AgentAccessEmployeeShape): ResolvedAgentAccessPolicy {
  const legacyBroad = hasBroadProjectAccess(employee.project_ids);
  const rawOverrides = employee.heartbeat_overrides;

  if (rawOverrides === undefined || rawOverrides === null) {
    return {
      preset: 'workspace',
      allowed_user_ids: [],
      allowed_team_ids: [],
      is_default_legacy: true,
      legacy_broad_project_access: legacyBroad,
    };
  }

  if (!isPlainRecord(rawOverrides)) {
    return {
      preset: 'private',
      allowed_user_ids: [],
      allowed_team_ids: [],
      is_default_legacy: false,
      legacy_broad_project_access: legacyBroad,
      is_malformed_policy: true,
    };
  }

  const rawPolicy = rawOverrides.access_policy;
  if (rawPolicy === undefined) {
    return {
      preset: 'workspace',
      allowed_user_ids: [],
      allowed_team_ids: [],
      is_default_legacy: true,
      legacy_broad_project_access: legacyBroad,
    };
  }

  if (!isPlainRecord(rawPolicy) || !isAgentAccessPreset(rawPolicy.preset)) {
    return {
      preset: 'private',
      allowed_user_ids: [],
      allowed_team_ids: [],
      is_default_legacy: false,
      legacy_broad_project_access: legacyBroad,
      is_malformed_policy: true,
    };
  }

  const normalized = normalizeAgentAccessPolicy({
    preset: rawPolicy.preset,
    allowed_user_ids: Array.isArray(rawPolicy.allowed_user_ids) ? (rawPolicy.allowed_user_ids as string[]) : undefined,
    allowed_team_ids: Array.isArray(rawPolicy.allowed_team_ids) ? (rawPolicy.allowed_team_ids as string[]) : undefined,
  });

  return {
    ...normalized,
    is_default_legacy: false,
    legacy_broad_project_access: legacyBroad,
  };
}

/**
 * Merges a normalized `access_policy` into an existing `heartbeat_overrides` JSONB object
 * without clobbering unrelated keys such as `checklist` or `cadence_minutes`.
 */
export function mergeAccessPolicyIntoHeartbeatOverrides(
  existingOverrides: unknown,
  policy: AgentAccessPolicy,
): Record<string, unknown> {
  const base = isPlainRecord(existingOverrides) ? { ...existingOverrides } : {};
  const normalized = normalizeAgentAccessPolicy(policy);
  return {
    ...base,
    access_policy: {
      preset: normalized.preset,
      allowed_user_ids: normalized.allowed_user_ids,
      allowed_team_ids: normalized.allowed_team_ids,
    },
  };
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function summarizeInvokeAccess(policy: ResolvedAgentAccessPolicy): string {
  if (policy.preset === 'private') {
    if (policy.allowed_user_ids.length > 0) {
      return `Only the owner and ${pluralize(policy.allowed_user_ids.length, 'other person', 'other people')}`;
    }
    return 'Only the owner';
  }
  if (policy.preset === 'team') {
    const teamCount = policy.allowed_team_ids.length;
    const userCount = policy.allowed_user_ids.length;
    if (teamCount > 0 && userCount > 0) {
      return `The owner, ${pluralize(teamCount, 'team', 'teams')} and ${pluralize(userCount, 'other person', 'other people')}`;
    }
    if (teamCount > 0) {
      return `The owner and ${pluralize(teamCount, 'team', 'teams')}`;
    }
    if (userCount > 0) {
      return `The owner and ${pluralize(userCount, 'other person', 'other people')}`;
    }
    return 'Only the owner';
  }
  return 'Everyone in the workspace';
}

function summarizeResourceAccess(employee: Pick<AgentAccessEmployeeShape, 'project_ids' | 'space_ids'>): string {
  const projectIds = employee.project_ids ?? null;
  const spaceIds = employee.space_ids ?? null;
  const projectSummary = hasBroadProjectAccess(projectIds)
    ? 'All projects'
    : pluralize(projectIds!.length, 'project', 'projects');
  const spaceSummary = !spaceIds || spaceIds.length === 0
    ? 'the chats it has joined'
    : pluralize(spaceIds.length, 'chat', 'chats');
  return `${projectSummary} and ${spaceSummary}`;
}

/**
 * Returns the unified operator / People profile summary for an agent employee.
 */
export function describeAgentOperatorProfile(employee: AgentAccessEmployeeShape): AgentOperatorProfile {
  const policy = readAgentAccessPolicy(employee);
  const pickup_mode: AgentPickupMode = !employee.is_active
    ? 'paused'
    : employee.wake_mode === 'manual'
      ? 'manual_pickup'
      : 'listener';

  return {
    preset: policy.preset,
    owner_user_id: employee.created_by ?? null,
    allowed_user_ids: policy.allowed_user_ids,
    allowed_team_ids: policy.allowed_team_ids,
    pickup_mode,
    legacy_broad_project_access: policy.legacy_broad_project_access,
    last_verified_at: employee.last_verified_at ?? null,
    invoke_summary: summarizeInvokeAccess(policy),
    resource_summary: summarizeResourceAccess(employee),
  };
}

/**
 * Pure invoke-ACL predicate.
 * - `private`: ONLY `ownerUserId` or explicitly listed `allowed_user_ids` may invoke.
 *   Room membership or admin/owner role NEVER grants silent invocation of another person's private agent.
 * - `team`: `ownerUserId`, explicitly listed `allowed_user_ids`, or any actor in `allowed_team_ids`.
 * - `workspace`: any active org member (subject to normal space/project visibility).
 */
export function canUserInvokeAgent(params: {
  policy: AgentAccessPolicy & { owner_left?: boolean };
  ownerUserId: string;
  actorUserId: string;
  actorTeamIds?: readonly string[];
  actorIsAdminOrOwner?: boolean;
}): boolean {
  const actorUserId = params.actorUserId?.trim();
  if (!actorUserId) return false;

  const ownerUserId = params.policy?.owner_left ? '' : params.ownerUserId?.trim() ?? '';
  const preset = params.policy?.preset;

  if (preset === 'private') {
    if (ownerUserId && actorUserId === ownerUserId) return true;
    const allowedUsers = normalizeStringIds(params.policy.allowed_user_ids);
    return allowedUsers.includes(actorUserId);
  }

  if (preset === 'team') {
    if (ownerUserId && actorUserId === ownerUserId) return true;
    const allowedUsers = normalizeStringIds(params.policy.allowed_user_ids);
    if (allowedUsers.includes(actorUserId)) return true;
    const allowedTeams = normalizeStringIds(params.policy.allowed_team_ids);
    if (allowedTeams.length === 0 || !params.actorTeamIds || params.actorTeamIds.length === 0) {
      return false;
    }
    const allowedTeamSet = new Set(allowedTeams);
    return params.actorTeamIds.some((teamId) => allowedTeamSet.has(teamId));
  }

  if (preset === 'workspace') {
    return true;
  }

  // Unknown preset fails closed.
  return false;
}

/**
 * Computes a diff preview for switching access presets (and optional `project_ids`).
 * Omitting `nextProjectIds` strictly preserves existing `project_ids` — switching presets
 * NEVER silently widens `project_ids` or `space_ids`.
 */
export function previewAccessPresetTransition(
  employee: Pick<AgentAccessEmployeeShape, 'heartbeat_overrides' | 'project_ids' | 'space_ids' | 'runtime_kind'>,
  nextPolicy: AgentAccessPolicy,
  nextProjectIds?: string[] | null,
): AccessPresetTransitionPreview {
  const currentPolicy = readAgentAccessPolicy(employee);
  const normalizedNext = normalizeAgentAccessPolicy(nextPolicy);

  const currentProjectIds = employee.project_ids ? [...employee.project_ids] : null;
  const currentSpaceIds = employee.space_ids ? [...employee.space_ids] : null;
  const proposedProjectIds = nextProjectIds === undefined
    ? (currentProjectIds ? [...currentProjectIds] : null)
    : nextProjectIds === null
      ? null
      : normalizeStringIds(nextProjectIds);

  const currentBroad = hasBroadProjectAccess(currentProjectIds);
  const proposedBroad = hasBroadProjectAccess(proposedProjectIds);
  const changes_broad_project_access = currentBroad !== proposedBroad;

  const warnings: string[] = [];

  if (!currentBroad && proposedBroad) {
    warnings.push('The agent will be able to work in every project.');
  }

  if (currentPolicy.preset !== 'workspace' && normalizedNext.preset === 'workspace') {
    warnings.push('Everyone in the workspace will be able to use this agent.');
  } else if (currentPolicy.preset === 'private' && normalizedNext.preset === 'team' && normalizedNext.allowed_team_ids.length > 0) {
    warnings.push('Everyone in the teams you chose will be able to use this agent.');
  }

  if (normalizedNext.preset === 'team' && normalizedNext.allowed_team_ids.length === 0 && normalizedNext.allowed_user_ids.length === 0) {
    warnings.push('No team or person is chosen, so only the owner will be able to use this agent.');
  }

  if (currentPolicy.preset === 'team' && normalizedNext.preset === 'private' && currentPolicy.allowed_team_ids.length > 0) {
    warnings.push('People who could use this agent through a team no longer will.');
  }

  if (
    (employee.runtime_kind === 'claude_code' || employee.runtime_kind === 'codex')
    && (normalizedNext.preset !== 'private' || normalizedNext.allowed_user_ids.length > 0)
  ) {
    warnings.push('A personal Claude or ChatGPT plan is for one person. Share this agent only if it runs on a company plan or on API keys.');
  }

  return {
    current: {
      preset: currentPolicy.preset,
      allowed_user_ids: currentPolicy.allowed_user_ids,
      allowed_team_ids: currentPolicy.allowed_team_ids,
      project_ids: currentProjectIds,
      space_ids: currentSpaceIds,
      legacy_broad_project_access: currentBroad,
    },
    proposed: {
      preset: normalizedNext.preset,
      allowed_user_ids: normalizedNext.allowed_user_ids,
      allowed_team_ids: normalizedNext.allowed_team_ids,
      project_ids: proposedProjectIds,
      space_ids: currentSpaceIds ? [...currentSpaceIds] : null,
      legacy_broad_project_access: proposedBroad,
    },
    warnings,
    changes_broad_project_access,
  };
}

/**
 * Whether nobody but its owner can ever use this agent, so there is no access to ask for: a person's own program
 * runs it, or it is a person's own Claude or Codex, which runs on their plan, and it was never shared.
 */
export function isOnlyForItsOwner(
  employee: Pick<AgentAccessEmployeeShape, 'runtime_kind' | 'heartbeat_overrides' | 'project_ids'>,
  runsPersonalProgram: boolean,
): boolean {
  if (runsPersonalProgram) return true;
  if (employee.runtime_kind !== 'claude_code' && employee.runtime_kind !== 'codex') return false;
  const policy = readAgentAccessPolicy(employee);
  return policy.preset === 'private' && policy.allowed_user_ids.length === 0;
}

/**
 * DB-backed invoke-ACL check for an employee, which fails closed on error: who it is shared with and, while a
 * person's own program is what runs it, only its owner.
 */
export async function canActorInvokeEmployee(
  orgId: string,
  employee: Pick<AgentAccessEmployeeShape, 'created_by' | 'heartbeat_overrides' | 'project_ids'> & { id: string },
  actorId: string,
): Promise<boolean> {
  const actorUserId = actorId?.trim();
  if (!orgId || !actorUserId) return false;
  if (!(await isSharedWithActor(orgId, employee, actorUserId))) return false;
  if (employee.created_by?.trim() === actorUserId) return true;
  try {
    return !(await answersOnlyItsOwner(orgId, employee.id));
  } catch {
    return false;
  }
}

/** Loads the actor's active team memberships when `policy.preset === 'team'` and fails closed on error. */
async function isSharedWithActor(
  orgId: string,
  employee: Pick<AgentAccessEmployeeShape, 'created_by' | 'heartbeat_overrides' | 'project_ids'>,
  actorUserId: string,
): Promise<boolean> {
  const policy = readAgentAccessPolicy(employee);
  let ownerUserId = employee.created_by?.trim() ?? '';
  if (policy.preset !== 'workspace' && !policy.owner_left && ownerUserId === actorUserId) {
    try {
      const [owner] = await db.select({ id: orgMembers.user_id }).from(orgMembers)
        .where(and(eligibleAgentOwner(orgId), eq(orgMembers.user_id, actorUserId))).limit(1);
      if (!owner) ownerUserId = '';
    } catch {
      return false;
    }
  }

  if (policy.preset === 'workspace' || policy.preset === 'private') {
    return canUserInvokeAgent({ policy, ownerUserId, actorUserId });
  }

  // The owner and explicitly allowed users need no team query.
  if (canUserInvokeAgent({ policy, ownerUserId, actorUserId })) {
    return true;
  }

  if (policy.allowed_team_ids.length === 0) {
    return false;
  }

  try {
    const memberships = await db
      .select({ team_id: teamMembers.team_id })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.team_id))
      .where(and(
        eq(teamMembers.org_id, orgId),
        eq(teamMembers.user_id, actorUserId),
        inArray(teamMembers.team_id, policy.allowed_team_ids),
        eq(teams.org_id, orgId),
        eq(teams.is_archived, false),
      ));
    const actorTeamIds = memberships.map((row) => row.team_id);
    return canUserInvokeAgent({ policy, ownerUserId, actorUserId, actorTeamIds });
  } catch {
    // Fail closed if team membership lookup throws.
    return false;
  }
}
