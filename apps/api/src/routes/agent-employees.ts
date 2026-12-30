import { refreshDeliveryLines } from '../lib/agent-delivery-line.js';
import { prepareEmployeeApiKey, prepareRotatedToken } from '../lib/agent-token-material.js';
import { publicApiBase } from '../lib/public-api-base.js';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { getTableColumns, eq, and, desc, sql, or, isNull, isNotNull, asc, gte, lt, inArray, not, notInArray } from 'drizzle-orm';
import { isGuestRole, peopleViewer, personVisibleSql, type PeopleViewer } from '../lib/people-visibility.js';
import crypto from 'node:crypto';
import { db } from '../lib/db.js';
import { heldDocumentScopesInTx, heldScopesInTx, isDocumentScope, readDocumentAccess, readRecordChangeAccess, setDocumentAccessInTx } from '../lib/agent-document-access.js';
import { AgentSetGrew, agentOwnerLeftSql, agentManagementView, manageAgent, manageAgents, managementFor, ownerOnlyAgentUsers, refuseAgentManagement, requireCurrentOwner, type AgentManagementRefusal, type AgentManagementTx, type ManagedAgent } from '../lib/agent-management.js';
import {
  TEAM_LOSES_IT,
  AGENT_ACCESS_PRESETS,
  canActorInvokeEmployee,
  describeAgentOperatorProfile,
  mergeAccessPolicyIntoHeartbeatOverrides,
  normalizeAgentAccessPolicy,
  previewAccessPresetTransition,
  readAgentAccessPolicy,
  type AgentAccessEmployeeShape,
  type AgentAccessPolicy,
} from '../lib/agent-access-policy.js';
import { sanitizeHandleAliases } from '../lib/mention-handle-routing.js';
import { isReservedAgentHandle } from '../lib/agent-mention-normalization.js';
import { agentNameSchema, baseSlugForName, NAME_TAKEN, workspaceAgentNames } from '../lib/agent-names.js';
import { POST_MESSAGES_ONLY_MARKER, isPostMessagesOnly, unknownReservedDisabledTool } from '../lib/agent-posting-only.js';
import { lockMembership, recordMembershipChange } from '../lib/membership-guard.js';
import { accessLossInTx } from '../lib/document-access-change.js';
import { changeAgentState, syncAgentAccountName } from '../lib/agent-state.js';
import { endDriveAccessOnDepartureInTx, finishDriveLosses } from '../lib/drives.js';
import { reviewableApprovalCountsByEmployee } from '../lib/pending-approval-audience.js';
import { hermesBundleAvailability, type HermesBundleAvailability } from '../lib/hermes-release.js';
import {
  EMPLOYEE_MCP_APP_SCOPES,
  EMPLOYEE_MCP_RESOURCE_SCOPES,
  employeeHasKey,
  employeeHasKeySql,
  issueScopedEmployeeMcpToken,
  recordOlderKeysEndedInTx,
  type EmployeeMcpAppScope,
  type EmployeeMcpResourceScope,
  type EmployeeMcpScope,
  type DbExecutor,
} from '../lib/mcp-token.js';
import {
  agentEmployees,
  agentEmployeeSkills,
  agentHeartbeatTurns,
  agentSessionTurns,
  users,
  orgMembers,
  spaceMembers,
  spaces,
  skills,
  agentActions,
  apiKeys,
  agentEmployeeTemplates,
  agentCertificationChallenges,
  agentMcpCallAudit,
  agentCooperativeLog,
  agentChannelConnections,
  agentChannelDeliveryAttempts,
  agentChannelEvents,
  agentChannelTokens,
  agentWebhooks,
  mcpTokens,
  projects,
  teams,
  mcpConnections,
  moduleInstallations,
  wikiMemorySyncs,
  wikiPages,
} from '@deft/db/schema';
import { contentVisibleActionIds } from '../lib/action-content.js';
import { redactReceiptContent, visibleReceiptActionSql } from '../lib/module-action-visibility.js';
import type { SkillAgentConfig } from '../lib/skill-config.js';
import {
  AGENT_CHANNEL_PROTOCOL_VERSION,
  AGENT_CHANNEL_CAPABILITIES,
  AGENT_CHANNEL_AUTONOMOUS_REQUIRED_RUNTIME_CAPABILITIES,
  DEFT_RELEASE_VERSION,
  issueAgentChannelToken,
  publishAgentChannelEvent,
} from '../lib/agent-channel.js';
import { markWorkIntentsExpiredForActions } from '../lib/work-intents.js';
import { terminalizePendingModuleActions } from '../lib/module-action-terminalization.js';
import { keepEndedModuleProposalDigests } from '../lib/agent-actions.js';
import { MODULE_WRITE_ACTION_NAMES } from '../lib/module-action-visibility.js';
import { summarizeAgentChannelLifecycle, summarizeAgentChannelMetrics } from '../lib/agent-channel-lifecycle.js';
import { accessAudienceChange } from '../lib/agent-access-audience.js';
import { loadAgentActivity, readableEventTextIds, readableRecordIds, sessionTurnContentVisibleSql } from '../lib/agent-activity.js';
import { describeAgentRuntimeRecovery, isOwnAgent } from '../lib/agent-runtime-recovery.js';
import { agentProgramStatuses } from '../lib/agent-program-status.js';
import { currentDailyUsage } from '../lib/agent-daily-limit.js';
import { nextDailyReset, oneAgentUsage, personRole } from '../lib/agent-usage.js';
import { agentDiagnosticsVisibleSql, agentForGuest, agentForViewer } from '../lib/agent-diagnostics.js';
import { personalEmployeeSql, personalProgramOf, resetPersonalProgram, takeOverFromEarlierProgram } from '../lib/agent-personal-program.js';
import { ensureAgentConversationSpace } from '../lib/ensure-agent-conversation-space.js';
import { evaluateAgentOnboardingPreflight } from '../lib/agent-onboarding-preflight.js';
import { currentAgentOwnerId, currentEmployeeOwnerSql, employeeOwnerSql } from '../lib/agent-owner-rule.js';
import { agentsWhoseOwnerLeft, takeOverAgent } from '../lib/agent-ownership.js';
import { stopSchedulesInTx, tellSchedulesStopped, whoSchedules, type StoppedSchedule } from '../lib/agent-schedules.js';
import { findPersonalAgent, FIXED_AGENT_REFUSAL, isPausedByAdmin, isPersonalAgent, PAUSED_BY_ADMIN_MESSAGE, personalAgentProgram } from '../lib/personal-agent-rule.js';
import { closeStoppedAgentWorkInTx, countRequestsStoppedBy, finishStoppedAgentWork, type StoppedAgentWork } from '../lib/agent-stopped-work.js';
import { ASKER_LOST_ACCESS_REASON, askerAuthoritySql } from '../lib/agent-channel-authority.js';
import { generateReceipt } from '../lib/receipts.js';
import { invalidatePlatformContextCacheFor } from '../lib/mcp-tools/context.js';
import { DOCUMENT_EDIT_ACTION, syncSuggestionsWithActions } from '../lib/document-suggestions.js';
import { isDraftTextAction, receiptForViewer, scrubDocumentDraftItems, settledDocumentDraftParamsSql } from '../lib/document-draft-params.js';
import { PROGRESS_STATUSES } from '../lib/mcp-tools/cooperative.js';
import {
  isCanonicalDeftyEmployee,
  isReservedDeftyEmployeeSlug,
  isReservedDeftyRuntimeKind,
  canonicalDeftyEmployeeCondition,
} from '../lib/defty-identity.js';

export const agentEmployeeRoutes = new Hono();

// A member's own Claude or Codex (lib/personal-agents.ts) is private. Decided
// here for every route of one agent, so a route added later is closed too:
// others see who owns it, how it is doing and, as an owner or admin, may
// pause, resume and delete it. Its owner reads it, and changes it only the
// same three ways; the rest is in Personal AI connections.
const PERSONAL_AGENT_STATES = new Set(['POST pause', 'POST resume', 'DELETE ']);
agentEmployeeRoutes.use('/:id/*', async (c, next) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const agent = await findPersonalAgent(user.org_id, id, db);
  if (!agent) return next();
  const rest = c.req.path.slice(c.req.path.indexOf(id) + id.length).replace(/^\/|\/$/g, '');
  const changesState = PERSONAL_AGENT_STATES.has(`${c.req.method} ${rest}`);
  const reads = c.req.method === 'GET' || c.req.method === 'HEAD';
  if (changesState || (reads && (rest === '' || agent.ownerId === user.id))) return next();
  return c.json({ error: reads ? 'Only its owner can see this.' : FIXED_AGENT_REFUSAL, code: 'PERSONAL_AGENT_PRIVATE' }, 403);
});

/** Pausing, resuming and deleting take an owner or admin, or the member whose own personal agent it is. The write checks again. */
async function mayChangeState(user: { id: string; org_id: string }, id: string): Promise<boolean> {
  const role = await getOrgRole(user.id, user.org_id);
  if (role === 'owner' || role === 'admin') return true;
  return role === 'member' && (await findPersonalAgent(user.org_id, id, db))?.ownerId === user.id;
}

/**
 * What anybody but its owner gets of a personal agent: whose it is, which
 * program and whether it runs. `counts` is for owners and admins. It names
 * what is sent, so a new column stays private until someone adds it here.
 */
const PERSONAL_AGENT_FIELDS = [
  'id', 'org_id', 'user_id', 'name', 'slug', 'avatar_url', 'runtime_kind', 'role', 'job_title', 'is_active', 'created_by', 'created_at',
  'personal_agent', 'can_have_schedules', 'management', 'owner_left', 'access_profile', 'program_status', 'program_access', 'viewer_can_use',
  'heartbeat_enabled', 'wake_mode', 'is_byoa',
];
const PERSONAL_AGENT_COUNTS = [
  'trust_level', 'unhealthy', 'daily_action_count', 'max_daily_actions', 'channel_status', 'channel_last_seen_at', 'last_mcp_call_at',
];
/** Null only without the mark, so an agent marked with a program this version does not know stays private too. */
const personalAgentMark = (overrides: unknown) => (isPersonalAgent(overrides) ? personalAgentProgram(overrides) ?? 'other' : null);
/** Whether the settings pages may speak of schedules (lib/agent-schedules.ts decides). */
const canHaveSchedules = (agent: { runtime_kind: string; heartbeat_overrides: unknown }) =>
  whoSchedules({ personal: isOwnAgent(agent.runtime_kind), personalAgent: isPersonalAgent(agent.heartbeat_overrides) }) !== 'nobody';
function personalAgentForOthers<T extends object>(row: T, viewer: { id: string; role?: string | null }): T {
  const full = row as Record<string, unknown>;
  if (!full.personal_agent || (full.access_profile as { owner_user_id?: string | null } | undefined)?.owner_user_id === viewer.id) return row;
  const counts = viewer.role === 'owner' || viewer.role === 'admin' ? PERSONAL_AGENT_COUNTS : [];
  return Object.fromEntries([...PERSONAL_AGENT_FIELDS, ...counts].filter((key) => key in full).map((key) => [key, full[key]])) as T;
}

/** A refusal from the agent-management choke point (lib/agent-management.ts). */
function managementRefused(c: Context, refusal: AgentManagementRefusal) {
  return c.json({ error: refusal.error, code: refusal.code }, refusal.status);
}

type EmployeeRowView<T> = Omit<T, 'mcp_token_hash' | 'system_prompt'> & { system_prompt?: string };

/**
 * An agent employee row as this viewer may see it. The MCP token hash never
 * leaves the server. The system prompt goes only to owners, admins and the
 * person who created the employee; everyone else gets the rest of the row.
 */
function employeeForViewer<T extends object>(row: T, viewer: { id: string; role?: string | null }, ownerLeft = false): EmployeeRowView<T> {
  const visible: Record<string, unknown> = { ...(row as unknown as Record<string, unknown>) };
  delete visible.mcp_token_hash;
  if (visible.heartbeat_overrides && typeof visible.heartbeat_overrides === 'object' && !Array.isArray(visible.heartbeat_overrides)) {
    const {
      owner_left: _internal, trigger_owners: _triggerOwners,
      heartbeat_owner: _heartbeatOwner, heartbeat_revision: _heartbeatRevision, personal_agent: _mark, paused_by_admin: _pausedBy, ...settings
    } = visible.heartbeat_overrides as Record<string, unknown>;
    visible.heartbeat_overrides = isOwnAgent((row as AgentAccessEmployeeShape).runtime_kind)
      ? mergeAccessPolicyIntoHeartbeatOverrides(settings, { preset: 'private' })
      : settings;
  }
  if (!canSeeEmployeePrompt(row, viewer, ownerLeft)) delete visible.system_prompt;
  return visible as unknown as EmployeeRowView<T>;
}

/** Owners, admins and the person who created the employee may see (or copy) its system prompt. */
function canSeeEmployeePrompt(row: object, viewer: { id: string; role?: string | null }, ownerLeft: boolean): boolean {
  return viewer.role === 'owner' || viewer.role === 'admin' || (!isGuestRole(viewer.role) && currentAgentOwnerId(row, ownerLeft) === viewer.id);
}

/**
 * On agent_employees: the viewer is told that there is this agent. A guest of one in a room of theirs that is not deleted;
 * anybody else also that it was removed. Defty's own row always says deleted, which keeps it out of the lists.
 */
const agentToldSql = (viewer: PeopleViewer) => and(
  personVisibleSql(viewer, agentEmployees.user_id),
  viewer.guest ? or(eq(agentEmployees.is_deleted, false), canonicalDeftyEmployeeCondition()) : undefined,
);

// ═══ TEMPLATES ═══

// GET /templates — pre-built role templates read from DB.
// The old in-memory ROLE_TEMPLATES array and DEFT_SELF_HOSTED guard are
// removed; the DB is the single source of truth for both cloud and
// self-hosted deployments.
agentEmployeeRoutes.get('/templates', async (c) => {
  const user = c.get('user');

  // A template saved from an agent has its name and description. The agent may
  // work in rooms a guest is not in, so a guest gets the built-in ones only.
  const { guest } = await peopleViewer(user.org_id, user.id);
  const builtIn = isNull(agentEmployeeTemplates.org_id);
  const rows = await db
    .select()
    .from(agentEmployeeTemplates)
    .where(guest ? builtIn : or(eq(agentEmployeeTemplates.org_id, user.org_id), builtIn))
    .orderBy(asc(agentEmployeeTemplates.source), asc(agentEmployeeTemplates.name));

  // An organisation template saved from an employee carries that employee's
  // prompt: only owners and admins see it. Built-in templates are public.
  const seesOrgPrompts = user.role === 'owner' || user.role === 'admin';
  const mapped = rows.map((t) => ({
    id: t.id,
    saved: t.org_id !== null,
    ...(t.org_id !== null && seesOrgPrompts ? { trust_level: t.default_trust_level } : {}),
    role: t.role,
    name: t.name,
    ...(t.org_id === null || seesOrgPrompts ? { system_prompt: t.soul_md } : {}),
    expertise_description: t.description,
    heartbeat_config: null as string | null,
  }));

  return c.json(mapped);
});

function employeeReadFields(user: { org_id: string; id: string; role?: string | null }) {
  // Managers keep the diagnostics they already see in settings. Personal
  // programs still withhold private usage from other viewers in the list.
  return {
    ...getTableColumns(agentEmployees), ...currentDailyUsage, ownerLeft: agentOwnerLeftSql(user.org_id),
    canUse: user.role === 'owner' || user.role === 'admin' ? sql<boolean>`true` : agentDiagnosticsVisibleSql(user.org_id, user.id),
  };
}

/** Names of the people who own these agents: active members this viewer may see. */
async function agentOwnerNames(viewer: PeopleViewer, orgId: string, employees: Array<{ created_by: string | null }>): Promise<Map<string, string>> {
  const ownerIds = [...new Set(employees.flatMap((employee) => employee.created_by ?? []))];
  if (ownerIds.length === 0) return new Map();
  const owners = await db
    .select({ id: users.id, name: users.name })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.is_active, true),
      inArray(orgMembers.user_id, ownerIds),
      personVisibleSql(viewer, orgMembers.user_id),
    ));
  return new Map(owners.map((owner) => [owner.id, owner.name]));
}

function namedAgentProfile(employee: AgentAccessEmployeeShape, ownerLeft: boolean, names: Map<string, string>) {
  const profile = describeAgentOperatorProfile(employee, ownerLeft);
  return { ...profile, owner_name: names.get(profile.owner_user_id ?? '') ?? null };
}

// GET / — list org's agent employees
// Phase 6.5 — supports `?expand=stats` to enrich each row with pending
// action counts, 24h session turn counts, last turn timestamp, and 24h
// avg latency. Chat reads the same program status without the extra stats.
// `?expand=sidebar` adds what the side menu and the task card show: the channel
// and the approvals this viewer may review. It reads no turns and no skills.
agentEmployeeRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    const expand = c.req.query('expand') ?? '';
    const wanted = expand.split(',').map(s => s.trim());
    const wantsStats = wanted.includes('stats');
    const wantsSidebar = wanted.includes('sidebar');
    // Agents are workspace participants: a guest sees only those they share
    // a space with (lib/people-visibility.ts).
    const viewer = await peopleViewer(user.org_id, user.id);

    const rows = await db
      .select({ ...employeeReadFields(user), ...(wantsStats && { has_key: employeeHasKeySql() }) })
      .from(agentEmployees)
      .where(
        and(
          eq(agentEmployees.org_id, user.org_id),
          eq(agentEmployees.is_deleted, false),
          personVisibleSql(viewer, agentEmployees.user_id),
        ),
      )
      .orderBy(desc(agentEmployees.created_at))
      // Whether the fleet page shows Pause, Resume and Delete to this viewer.
      .then(async (rows) => {
        const ownerOnly = rows.length > 0 ? await ownerOnlyAgentUsers(user.org_id) : new Set<string>();
        const ownerNames = await agentOwnerNames(viewer, user.org_id, rows);
        const manager = user.role === 'owner' || user.role === 'admin';
        return rows.map(({ ownerLeft, ...row }) => ({
          ...employeeForViewer(row, user, ownerLeft),
          personal_agent: personalAgentMark(row.heartbeat_overrides),
          can_have_schedules: canHaveSchedules(row),
          management: managementFor(user.role, ownerOnly.has(row.user_id)),
          ...(manager && { owner_left: ownerLeft }),
          access_profile: namedAgentProfile(row, ownerLeft, ownerNames),
        }));
      });

    if (!rows.length || (!wantsStats && !wantsSidebar && !rows.some(row => isOwnAgent(row.runtime_kind)))) return c.json(rows.map(agentForViewer).map((row) => agentForGuest(personalAgentForOthers(row, user), viewer)));

    const channelRows = await db
      .select({
        employee_id: agentChannelConnections.agent_employee_id,
        status: agentChannelConnections.status,
        last_seen_at: agentChannelConnections.last_seen_at,
        last_error: agentChannelConnections.last_error,
        metadata: agentChannelConnections.metadata,
      })
      .from(agentChannelConnections)
      .where(eq(agentChannelConnections.org_id, user.org_id));
    const channelMap = new Map(channelRows.map((row) => [row.employee_id, row]));
    const programs = await agentProgramStatuses(user.org_id, user.id, rows.map((employee) => ({
      employee, connection: channelMap.get(employee.id),
      ownerId: employee.access_profile.owner_user_id, ownerName: employee.access_profile.owner_name,
    })));
    const employees = rows.map(row => {
      const program = programs.get(row.id);
      if (!program) return row;
      return {
        ...row,
        program_status: program.recovery,
        program_access: program.access,
        viewer_can_use: program.viewerCanUse,
        // An owner or admin sees how much a personal agent does, not what.
        ...(!program.viewerCanUse && !(row.personal_agent && (user.role === 'owner' || user.role === 'admin')) && {
          daily_action_count: undefined, max_daily_actions: undefined,
          daily_cost_cents: undefined, daily_budget_cents: undefined,
        }),
      };
    });
    if (!wantsStats && !wantsSidebar) return c.json(employees.map(agentForViewer).map((row) => agentForGuest(personalAgentForOthers(row, user), viewer)));

    // Pending approvals of each employee that this viewer can review.
    const pendingMap = await reviewableApprovalCountsByEmployee(user);
    if (!wantsStats) {
      return c.json(employees.map((emp) => agentForViewer({
        ...emp,
        pending_action_count: pendingMap.get(emp.id) ?? 0,
        channel_status: channelMap.get(emp.id)?.status ?? null,
        channel_last_seen_at: channelMap.get(emp.id)?.last_seen_at ?? null,
      })).map((row) => agentForGuest(personalAgentForOthers(row, user), viewer)));
    }

    // 24h session turn stats: count, last_turn_at, avg latency.
    const turnStats = await db.execute(sql`
      SELECT
        employee_id,
        COUNT(*)::int AS cnt_24h,
        MAX(created_at) AS last_turn_at,
        AVG(latency_ms)::int AS avg_latency
      FROM agent_session_turns
      WHERE org_id = ${user.org_id}
        AND created_at > now() - interval '24 hours'
      GROUP BY employee_id
    `);
    const turnMap = new Map<
      string,
      { cnt_24h: number; last_turn_at: string | null; avg_latency: number | null }
    >();
    for (const r of ((turnStats as any).rows ?? turnStats) as any[]) {
      if (r.employee_id) {
        turnMap.set(r.employee_id, {
          cnt_24h: Number(r.cnt_24h ?? 0),
          last_turn_at: r.last_turn_at ?? null,
          avg_latency: r.avg_latency != null ? Number(r.avg_latency) : null,
        });
      }
    }

    // Also fetch last_turn_at overall (not just 24h) so the UI can still
    // show a "last turn" chip even for dormant employees.
    const lastTurnOverall = await db.execute(sql`
      SELECT employee_id, MAX(created_at) AS last_turn_at
      FROM agent_session_turns
      WHERE org_id = ${user.org_id}
      GROUP BY employee_id
    `);
    const lastTurnMap = new Map<string, string | null>();
    for (const r of ((lastTurnOverall as any).rows ?? lastTurnOverall) as any[]) {
      if (r.employee_id) lastTurnMap.set(r.employee_id, r.last_turn_at ?? null);
    }

    const skillStats = await db.execute(sql`
      SELECT
        aes.agent_employee_id AS employee_id,
        COUNT(*)::int AS installed_skill_count,
        BOOL_OR(s.slug = 'deft-workspace' AND s.is_deleted = false) AS has_workspace_skill
      FROM agent_employee_skills aes
      INNER JOIN skills s ON s.id = aes.skill_id
      INNER JOIN agent_employees ae ON ae.id = aes.agent_employee_id
      WHERE ae.org_id = ${user.org_id}
        AND ae.is_deleted = false
      GROUP BY aes.agent_employee_id
    `);
    const skillMap = new Map<string, { count: number; hasWorkspaceSkill: boolean }>();
    for (const row of ((skillStats as any).rows ?? skillStats) as any[]) {
      if (!row.employee_id) continue;
      skillMap.set(row.employee_id, {
        count: Number(row.installed_skill_count ?? 0),
        hasWorkspaceSkill: row.has_workspace_skill === true,
      });
    }

    // Runtime error text names no source (W2-FIX-006): every reader receives
    // the neutral channel state and whether an error is recorded.
    const enriched = employees.map((emp) => {
      const turn = turnMap.get(emp.id);
      const channel = channelMap.get(emp.id);
      const skill = skillMap.get(emp.id);
      return {
        ...emp,
        pending_action_count: pendingMap.get(emp.id) ?? 0,
        recent_turn_count_24h: turn?.cnt_24h ?? 0,
        last_turn_at: turn?.last_turn_at ?? lastTurnMap.get(emp.id) ?? null,
        avg_latency_ms_24h: turn?.avg_latency ?? null,
        channel_status: channel?.status ?? null,
        channel_last_seen_at: channel?.last_seen_at ?? null,
        // W2-FIX-006: the connection error copies a failed event's text and names
        // no source, so nobody receives it; whether one is recorded stays.
        channel_last_error: null,
        channel_has_error: Boolean(channel?.last_error),
        installed_skill_count: skill?.count ?? 0,
        required_workspace_skill_installed: skill?.hasWorkspaceSkill ?? false,
      };
    });

    return c.json(enriched.map(agentForViewer).map((row) => agentForGuest(personalAgentForOthers(row, user), viewer)));
  } catch (err) {
    console.error('Failed to list agent employees:');
    return c.json({ error: 'Failed to list agent employees', code: 'INTERNAL_ERROR' }, 500);
  }
});

// Phase 6.5 / Phase 10 — session inspector feed for an employee.
//
// Phase 6.5 shipped the first cut (last 20 turns, compact fields).
// Phase 10 extends this to:
//   - accept `?limit=<1..100>` (default 20)
//   - accept `?trigger_kind=` and `?result=` filters
//   - include the full `input_messages_json` + `tool_calls_json` so the
//     drawer can render a proper session inspector
// The UI is responsible for paginating by incrementing `limit`.
agentEmployeeRoutes.get('/:id/turns', async (c) => {
  try {
    const user = c.get('user');
    const id = c.req.param('id');

    // Scope check — the caller must share the employee's org and be allowed to see the employee.
    const viewer = await peopleViewer(user.org_id, user.id);
    const [existing] = await db
      .select({ id: agentEmployees.id, org_id: agentEmployees.org_id, slug: agentEmployees.slug, runtime_kind: agentEmployees.runtime_kind, is_byoa: agentEmployees.is_byoa })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, id),
        eq(agentEmployees.org_id, user.org_id),
        agentToldSql(viewer),
      ))
      .limit(1);
    if (!existing) {
      return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    }

    // Parse ?limit (1..100, default 20).
    const limitRaw = c.req.query('limit');
    let limit = 20;
    if (limitRaw !== undefined) {
      const n = parseInt(limitRaw, 10);
      if (!Number.isFinite(n) || n <= 0) {
        return c.json({ error: 'Invalid limit', code: 'VALIDATION_ERROR' }, 400);
      }
      limit = Math.min(n, 100);
    }

    const triggerKind = c.req.query('trigger_kind');
    const result = c.req.query('result');

    const conds = [eq(agentSessionTurns.employee_id, id)];
    if (triggerKind) conds.push(eq(agentSessionTurns.trigger_kind, triggerKind));
    if (result) {
      conds.push(
        eq(
          agentSessionTurns.result,
          result as 'success' | 'timeout' | 'error' | 'rejected_approval',
        ),
      );
    }

    const audience = sessionTurnContentVisibleSql({
      orgId: user.org_id,
      employeeId: id,
      readerId: user.id,
      defty: isCanonicalDeftyEmployee(existing),
      role: user.role,
    });
    // What the agent does, and when, is mostly for others than a guest: they get the turns they may read.
    if (viewer.guest) conds.push(eq(agentSessionTurns.org_id, user.org_id), audience);

    const turns = await db
      .select({
        id: agentSessionTurns.id,
        trigger_kind: agentSessionTurns.trigger_kind,
        triggering_message_id: agentSessionTurns.triggering_message_id,
        space_id: agentSessionTurns.space_id,
        input_messages_json: agentSessionTurns.input_messages_json,
        tool_calls_json: agentSessionTurns.tool_calls_json,
        raw_reply_text: agentSessionTurns.raw_reply_text,
        latency_ms: agentSessionTurns.latency_ms,
        model_name: agentSessionTurns.model_name,
        tokens_in: agentSessionTurns.tokens_in,
        tokens_out: agentSessionTurns.tokens_out,
        result: agentSessionTurns.result,
        error: agentSessionTurns.error,
        created_at: agentSessionTurns.created_at,
      })
      .from(agentSessionTurns)
      .where(and(...conds))
      .orderBy(desc(agentSessionTurns.created_at))
      .limit(limit);

    // Any member of the workspace but a guest sees that a turn happened. Its content (input messages,
    // tool calls, reply, error): for a Defty turn, the requester (the author
    // of the triggering message: the one link to the request that the server
    // itself records) while they can still read the space the request was
    // made in; for an employee turn, the employee source rule (current
    // employee access to the source and the reader's access to it). An
    // owner/admin also reads a Defty turn whose room they can read now, and
    // an employee turn with no source; never a Defty turn's text from a room
    // they cannot read (W2-FIX-005, lib/agent-activity.ts).
    let contentIds = new Set<string>();
    if (turns.length > 0) {
      contentIds = new Set((await db.select({ id: agentSessionTurns.id }).from(agentSessionTurns).where(and(
        inArray(agentSessionTurns.id, turns.map((turn) => turn.id)),
        eq(agentSessionTurns.org_id, user.org_id),
        audience,
      ))).map((row) => row.id));
    }
    const visibleTurns = turns.map((turn) => contentIds.has(turn.id)
      ? turn
      : { ...turn, input_messages_json: null, tool_calls_json: null, raw_reply_text: null, error: null, content_hidden: true as const });

    return c.json({ turns: visibleTurns, limit });
  } catch (err) {
    console.error('Failed to list employee turns:');
    return c.json({ error: 'Failed to list employee turns', code: 'INTERNAL_ERROR' }, 500);
  }
});

// Task 8.4 — heartbeat turn feed for the agent-employee detail page.
// Distinct from /turns (which covers chat + trigger session turns) because
// heartbeat outcomes use their own vocabulary (no_op, skipped_*, error).
agentEmployeeRoutes.get('/:id/heartbeats', async (c) => {
  try {
    const user = c.get('user');
    const id = c.req.param('id');

    const viewer = await peopleViewer(user.org_id, user.id);
    const [existing] = await db
      .select({ userId: agentEmployees.user_id })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, id),
        eq(agentEmployees.org_id, user.org_id),
        eq(agentEmployees.is_deleted, false),
        personVisibleSql(viewer, agentEmployees.user_id),
      ))
      .limit(1);
    if (!existing) {
      return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    }

    const role = await getOrgRole(user.id, user.org_id);
    const management = await agentManagementView({ userId: user.id, orgId: user.org_id, role }, existing.userId);
    if (!management.can_manage) {
      return c.json({ error: 'Only people who can manage this agent can see its usage.', code: 'FORBIDDEN' }, 403);
    }

    const limitRaw = c.req.query('limit');
    let limit = 50;
    if (limitRaw !== undefined) {
      const n = parseInt(limitRaw, 10);
      if (!Number.isFinite(n) || n <= 0) {
        return c.json({ error: 'Invalid limit', code: 'VALIDATION_ERROR' }, 400);
      }
      limit = Math.min(n, 200);
    }
    const outcome = c.req.query('outcome');

    const conds = [eq(agentHeartbeatTurns.org_id, user.org_id), eq(agentHeartbeatTurns.agent_employee_id, id)];
    if (outcome) conds.push(eq(agentHeartbeatTurns.outcome, outcome));

    const turns = await db
      .select({
        id: agentHeartbeatTurns.id,
        fired_at: agentHeartbeatTurns.fired_at,
        cadence_minutes: agentHeartbeatTurns.cadence_minutes,
        prompt_sha: agentHeartbeatTurns.prompt_sha,
        action_count: agentHeartbeatTurns.action_count,
        tokens_in: agentHeartbeatTurns.tokens_in,
        tokens_out: agentHeartbeatTurns.tokens_out,
        cost_cents: agentHeartbeatTurns.cost_cents,
        outcome: agentHeartbeatTurns.outcome,
        outcome_reason: agentHeartbeatTurns.outcome_reason,
        summary: agentHeartbeatTurns.summary,
      })
      .from(agentHeartbeatTurns)
      .where(and(...conds))
      .orderBy(desc(agentHeartbeatTurns.fired_at))
      .limit(limit);

    const [costSummary] = await db
      .select({
        total_cents: sql<number>`COALESCE(SUM(${agentHeartbeatTurns.cost_cents}), 0)::int`,
        total_actions: sql<number>`COALESCE(SUM(${agentHeartbeatTurns.action_count}), 0)::int`,
        turn_count: sql<number>`COUNT(*)::int`,
      })
      .from(agentHeartbeatTurns)
      .where(
        and(
          eq(agentHeartbeatTurns.org_id, user.org_id),
          eq(agentHeartbeatTurns.agent_employee_id, id),
          sql`${agentHeartbeatTurns.fired_at} > NOW() - INTERVAL '24 hours'`,
        ),
      );

    // A summary may include messages from rooms even a manager cannot read.
    return c.json({
      turns: turns.map((turn) => ({
        ...turn,
        summary: null,
        ...(turn.summary ? { summary_hidden: true as const } : {}),
      })),
      limit,
      cost_summary_24h: costSummary ?? { total_cents: 0, total_actions: 0, turn_count: 0 },
    });
  } catch (err) {
    console.error('Failed to list heartbeat turns:');
    return c.json({ error: 'Failed to list heartbeat turns', code: 'INTERNAL_ERROR' }, 500);
  }
});

// The agent's numbers of Settings, Usage, for its own page: for whoever may
// manage it, and for its owner, who may be a member. One that is for the
// workspace owner only is not for its own owner either.
agentEmployeeRoutes.get('/:id/usage', async (c) => {
  try {
    const user = c.get('user');
    const id = c.req.param('id');
    const viewer = await peopleViewer(user.org_id, user.id);
    const role = await personRole(user.org_id, user.id);
    const [agent] = await db.select({ userId: agentEmployees.user_id, ownerId: employeeOwnerSql(user.org_id) }).from(agentEmployees).where(and(
      eq(agentEmployees.id, id),
      eq(agentEmployees.org_id, user.org_id),
      eq(agentEmployees.is_deleted, false),
      personVisibleSql(viewer, agentEmployees.user_id),
    )).limit(1);
    if (!agent) return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    const management = await agentManagementView({ userId: user.id, orgId: user.org_id, role }, agent.userId);
    if (role === null || !(management.can_manage || (!management.owner_only && agent.ownerId === user.id))) {
      return c.json({ error: 'Only people who can manage this agent can see its usage.', code: 'FORBIDDEN' }, 403);
    }
    const usage = await oneAgentUsage(user.org_id, id);
    if (!usage) return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    return c.json({ agent: usage, resets_at: nextDailyReset() });
  } catch {
    console.error('Failed to read agent usage:');
    return c.json({ error: 'Failed to read the usage', code: 'INTERNAL_ERROR' }, 500);
  }
});

// Phase 10 — receipt proxy for a specific session turn. If the turn is linked
// to an `agent_actions` row (via `triggering_message_id` or a separate join)
// and that action has an `action_receipts` row, return the receipt envelope
// plus the verified flag. This lets the drawer surface a "View receipt"
// affordance without the UI probing two endpoints.
//
// Matching strategy: `agent_session_turns` does not directly reference
// `agent_actions`, but both carry `agent_employee_id` + a common time window.
// We match the most recent receipt for that employee where the receipt's
// `created_at` is within the turn window (±5s). Narrow enough for production
// and only ever returns a receipt the caller is entitled to see.
agentEmployeeRoutes.get('/:id/turns/:turn_id/receipt', async (c) => {
  try {
    const user = c.get('user');
    const id = c.req.param('id');
    const turnId = c.req.param('turn_id');

    const viewer = await peopleViewer(user.org_id, user.id);
    const [employee] = await db
      .select({ id: agentEmployees.id, org_id: agentEmployees.org_id })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, id),
        eq(agentEmployees.org_id, user.org_id),
        agentToldSql(viewer),
      ))
      .limit(1);
    if (!employee) {
      return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    }

    const [turn] = await db
      .select({
        id: agentSessionTurns.id,
        employee_id: agentSessionTurns.employee_id,
      })
      .from(agentSessionTurns)
      .where(and(eq(agentSessionTurns.id, turnId), eq(agentSessionTurns.org_id, user.org_id)))
      .limit(1);
    if (!turn || turn.employee_id !== id) {
      return c.json({ error: 'Turn not found', code: 'NOT_FOUND' }, 404);
    }

    // Find the most recent agent_actions row for this employee where the
    // receipt landed within a small window around the turn.
    // Filter by the same audience as the direct receipt route before LIMIT
    // so a newer hidden receipt never shadows a visible one.
    const rows = await db.execute(sql`
      SELECT r.*
      FROM action_receipts r
      JOIN agent_actions ON agent_actions.id = r.action_id AND agent_actions.org_id = r.org_id
      JOIN agent_session_turns turn ON turn.id = ${turn.id} AND turn.org_id = r.org_id
        AND turn.employee_id = agent_actions.agent_employee_id
      WHERE agent_actions.agent_employee_id = ${id}
        AND agent_actions.org_id = ${user.org_id}
        AND ${visibleReceiptActionSql(user)}
        AND r.created_at BETWEEN turn.created_at - interval '5 seconds'
                             AND turn.created_at + interval '30 seconds'
      ORDER BY r.created_at DESC
      LIMIT 1
    `);
    const row = ((rows as any).rows ?? rows)[0];
    if (!row) {
      return c.json({ error: 'No receipt for turn', code: 'NOT_FOUND' }, 404);
    }

    // Reuse the existing verify helper from Phase 7.
    const { verifyReceipt } = await import('../lib/receipts.js');
    const verified = await verifyReceipt(row as any);
    // M7 fix round 5: a draft tool's receipt names the document and sizes, whenever it was signed.
    // D-003 last, so it always wins: content the reader may not read is redacted.
    const contentVisible = await contentVisibleActionIds(user, [row.action_id]);
    return c.json({ receipt: redactReceiptContent(receiptForViewer(row), contentVisible.has(row.action_id)), verified, action_id: row.action_id });
  } catch (err) {
    console.error('Failed to fetch turn receipt:');
    return c.json({ error: 'Failed to fetch turn receipt', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /:id — single employee detail
agentEmployeeRoutes.get('/:id', async (c) => {
  try {
    const user = c.get('user');
    const id = c.req.param('id');
    // A deleted agent's pages say that it was removed (agentToldSql).
    const viewer = await peopleViewer(user.org_id, user.id);

    const [found] = await db
      .select(employeeReadFields(user))
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id), agentToldSql(viewer)))
      .limit(1);

    if (!found) {
      return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    }

    const { ownerLeft, ...employee } = found;
    // Whether the settings page shows management controls to this viewer.
    const management = await agentManagementView({ userId: user.id, orgId: user.org_id, role: user.role }, employee.user_id);
    const ownerNames = await agentOwnerNames(viewer, user.org_id, [employee]);
    return c.json(agentForGuest(personalAgentForOthers({
      ...agentForViewer(employeeForViewer(employee, user, ownerLeft)),
      personal_agent: personalAgentMark(employee.heartbeat_overrides),
      can_have_schedules: canHaveSchedules(employee),
      management,
      ...((user.role === 'owner' || user.role === 'admin') && { owner_left: ownerLeft }),
      access_profile: namedAgentProfile(employee, ownerLeft, ownerNames),
    }, user), viewer));
  } catch (err) {
    console.error('Failed to get agent employee:');
    return c.json({ error: 'Failed to get agent employee', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ CREATE ═══

const AGENT_EMPLOYEE_ROLES = [
  'project_manager',
  'engineering_lead',
  'executive_assistant',
  'product_designer',
  'qa_engineer',
  'customer_success',
  'community_manager',
  'cfo',
  'superintendent',
  'custom',
] as const;

const externalRuntimeKindSchema = z.string().trim().min(1).max(64).refine(
  (runtimeKind) => !isReservedDeftyRuntimeKind(runtimeKind),
  { message: 'defty_system is reserved for Deft internal use' },
);

const employeeMcpAppScopesSchema = z.array(z.enum(EMPLOYEE_MCP_APP_SCOPES))
  .max(EMPLOYEE_MCP_APP_SCOPES.length)
  .default([]);
const employeeMcpResourceScopesSchema = z.array(z.enum(EMPLOYEE_MCP_RESOURCE_SCOPES))
  .max(EMPLOYEE_MCP_RESOURCE_SCOPES.length)
  .default([]);

// The settings pages show the top-level error when a name is refused.
function invalidAgentInput(c: Context, error: z.ZodError) {
  const name = error.issues.find(issue => issue.path[0] === 'name');
  return c.json({ error: name?.message ?? 'Invalid input', code: 'VALIDATION_ERROR', details: error.flatten() }, 400);
}

const createSchema = z.object({
  name: agentNameSchema,
  role: z.enum(AGENT_EMPLOYEE_ROLES),
  runtime_kind: externalRuntimeKindSchema.optional(),
  job_title: z.string().min(1).max(120).optional(),
  wake_mode: z.enum(['manual', 'polling', 'webhook', 'external_chat']).default('manual'),
  system_prompt: z.string().min(1),
  expertise_description: z.string().optional(),
  connection_notes: z.string().max(2000).optional(),
  avatar_url: z.string().url().optional(),
  // native_tools dropped in Task 4.12 (skills primitive now owns per-employee
  // tool selection).
  mcp_connection_ids: z.array(z.string()).nullable().optional(),
  disabled_tools: z.array(z.string()).nullable().optional(),
  space_ids: z.array(z.string()).nullable().optional(),
  project_ids: z.array(z.string()).nullable().optional(),
  trust_level: z.enum(['conservative', 'standard', 'autonomous']).default('conservative'),
  max_daily_actions: z.number().int().positive().default(50),
  byoa_model_info: z.string().optional(),
  heartbeat_enabled: z.boolean().default(false),
  heartbeat_interval_min: z.number().int().min(5).max(1440).default(30),
  heartbeat_config: z.string().optional(),
  // Additive token capabilities. Omission intentionally preserves the
  // historical App-blind employee credential contract.
  mcp_app_scopes: employeeMcpAppScopesSchema,
  mcp_resource_scopes: employeeMcpResourceScopesSchema,
  access_preset: z.enum(['private', 'team', 'workspace']).optional(),
  access_policy: z.object({
    preset: z.enum(['private', 'team', 'workspace']),
    allowed_user_ids: z.array(z.string()).optional(),
    allowed_team_ids: z.array(z.string()).optional(),
  }).optional(),
  handle_aliases: z.array(z.string().trim().min(1).max(64)).max(10).optional(),
});

/**
 * Build the initial `heartbeat_overrides` JSON written atomically inside the
 * `POST /api/agent-employees` creation transaction.
 *
 * New employees always default explicitly to `preset: 'private'` so a failed
 * follow-up request or interrupted browser session can never leave a freshly
 * created agent workspace-invocable. Existing legacy employees without an
 * explicit `access_policy` remain unaffected.
 */
export function buildInitialEmployeeHeartbeatOverrides(input: {
  access_preset?: 'private' | 'team' | 'workspace';
  access_policy?: AgentAccessPolicy;
  handle_aliases?: string[];
}): Record<string, unknown> {
  const requestedPolicy: AgentAccessPolicy = input.access_policy ?? {
    preset: input.access_preset ?? 'private',
    allowed_user_ids: [],
    allowed_team_ids: [],
  };
  const normalizedPolicy = normalizeAgentAccessPolicy(requestedPolicy);
  const base = mergeAccessPolicyIntoHeartbeatOverrides(null, normalizedPolicy);
  const aliases = sanitizeHandleAliases(input.handle_aliases);
  if (aliases.length > 0) {
    return {
      ...base,
      handle_aliases: aliases,
    };
  }
  return base;
}

function roleToTitle(role: string): string {
  return role
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function uniqueEmployeeSlug(base: string, taken: (slug: string) => boolean): string {
  if (!taken(base)) return base;
  for (let attempt = 2; attempt <= 100; attempt++) {
    const candidate = `${base}-${attempt}`;
    if (!taken(candidate)) return candidate;
  }
  return `${base}-${crypto.randomUUID()}`;
}

export function mcpEndpointUrl(): string {
  return `${publicApiBase()}/api/mcp/v1`;
}

function hermesMcpEndpointUrl(): string {
  return `${publicApiBase()}/api/mcp/hermes/v1`;
}

export function agentChannelEndpointUrl(): string {
  return `${publicApiBase()}/api/agent-channel/v1`;
}

export const HERMES_INTEGRATION_VERSION = '0.5.1';

const CERTIFICATION_REQUIRED_TOOLS = [
  'platform_context',
  'task_query',
  'module_list',
  'ping_alive',
  'memory_write',
  'memory_recall',
  'record_conversation_turn',
  'record_decision',
] as const;

type RuntimeSetupCommand = {
  label: string;
  command: string;
  description: string;
};

type RuntimeSetup = {
  runtime_kind: string;
  tool_server_name: string | null;
  channel_protocol_version: string;
  channel_capabilities: string[];
  integration_version: string | null;
  integration_bundle_url: string | null;
  integration_bundle_status: HermesBundleAvailability['status'] | null;
  integration_bundle_detail: string | null;
  mcp_endpoint_url: string;
  channel_endpoint_url: string;
  tool_name_style: 'bare' | 'server_prefixed';
  tool_call_names: string[];
  setup_steps: string[];
  commands: RuntimeSetupCommand[];
  config_snippet: string | null;
  bridge_script: string | null;
  certification_prompt: string;
  troubleshooting: string[];
};

type CertificationStage = {
  key: string;
  label: string;
  status: 'pass' | 'pending';
  detail: string;
};

type CertificationChallengeEvidence = {
  seenTools: Set<string>;
  missingTools: string[];
  nonceSeen: boolean;
  auditCount: number;
  privateMemoryVerified: boolean;
  channelEventSeen: boolean;
  channelCompleted: boolean;
  channelReplyNonceSeen: boolean;
  singleDelivery: boolean;
  singleReply: boolean;
  runtimeSessionSeen: boolean;
  runtimeExecutionSeen: boolean;
  runtimeExecutionProof: CertificationExecutionProof;
  baseCompleted: boolean;
  restartDetected: boolean;
  restartProofEventSeen: boolean;
  restartProofPingSeen: boolean;
  restartProofNonceSeen: boolean;
  restartProofReplyNonceSeen: boolean;
  restartProofSingleReply: boolean;
  restartExecutionProof: CertificationExecutionProof;
  restartProofCompleted: boolean;
  completed: boolean;
};

type CertificationExecutionProof = 'supervised_terminal' | 'autonomous_source_reply' | null;

type CertificationReplyAttempt = {
  request_json: unknown;
  response_json: unknown;
  created_at: Date;
  updated_at: Date;
};

function certificationReplyContainsNonce(attempt: CertificationReplyAttempt, nonce: string): boolean {
  const response = attempt.response_json && typeof attempt.response_json === 'object'
    ? attempt.response_json as Record<string, unknown>
    : {};
  return typeof response.content === 'string'
    && response.content.toLocaleLowerCase().includes(nonce.toLocaleLowerCase());
}

function certificationReplyCommittedAt(attempt: CertificationReplyAttempt): Date | null {
  const response = attempt.response_json && typeof attempt.response_json === 'object'
    ? attempt.response_json as Record<string, unknown>
    : {};
  if (typeof response.created_at !== 'string') return null;
  const committedAt = new Date(response.created_at);
  return Number.isNaN(committedAt.getTime()) ? null : committedAt;
}

function certificationExecutionProof(
  event: {
    status: string;
    delivery_count: number;
    delivered_at: Date | null;
    acked_at: Date | null;
    completed_at: Date | null;
    claim_token: string | null;
    claim_owner: string | null;
    lease_expires_at: Date | null;
    runtime_session_key: string | null;
    work_outcome: string | null;
  } | null | undefined,
  replyAttempts: CertificationReplyAttempt[],
): CertificationExecutionProof {
  if (!event || event.delivery_count !== 1 || replyAttempts.length !== 1) return null;
  const replyCommittedAt = certificationReplyCommittedAt(replyAttempts[0]!);
  if (!replyCommittedAt) return null;
  const request = replyAttempts[0]?.request_json && typeof replyAttempts[0].request_json === 'object'
    ? replyAttempts[0].request_json as Record<string, unknown>
    : {};
  if (
    request.adapter_mode === 'supervised_runtime'
    && Boolean(event.delivered_at)
    && replyCommittedAt.getTime() >= event.delivered_at!.getTime()
    && event.status === 'completed'
    && event.work_outcome === 'completed'
    && Boolean(event.completed_at)
    && Boolean(event.runtime_session_key?.trim())
  ) return 'supervised_terminal';
  if (
    request.adapter_mode === 'autonomous_platform'
    && (
      (event.status === 'acknowledged' && !event.completed_at)
      || (event.status === 'completed' && Boolean(event.completed_at))
    )
    && Boolean(event.acked_at)
    && replyCommittedAt.getTime() >= event.acked_at!.getTime()
    && !event.work_outcome
    && !event.claim_token
    && !event.claim_owner
    && !event.lease_expires_at
  ) return 'autonomous_source_reply';
  return null;
}

function runtimeKindOf(employee: { runtime_kind?: string | null }): string {
  return employee.runtime_kind || 'custom_mcp';
}

function runtimeToolName(runtimeKind: string, tool: string): string {
  return runtimeKind === 'hermes' ? `mcp_deft_${tool}` : tool;
}

async function loadCertificationChallengeEvidence(params: {
  orgId: string;
  employeeId: string;
  runtimeKind?: string | null;
  challenge: {
    id: string;
    nonce: string;
    required_tools: string[];
    status: string;
    started_at: Date;
  };
}): Promise<CertificationChallengeEvidence> {
  const { orgId, employeeId, challenge } = params;
  const requiresRestartProof = params.runtimeKind === 'hermes';
  const [channelEvent] = await db
    .select({
      id: agentChannelEvents.id,
      status: agentChannelEvents.status,
      delivery_count: agentChannelEvents.delivery_count,
      created_at: agentChannelEvents.created_at,
      delivered_at: agentChannelEvents.delivered_at,
      acked_at: agentChannelEvents.acked_at,
      completed_at: agentChannelEvents.completed_at,
      claim_token: agentChannelEvents.claim_token,
      claim_owner: agentChannelEvents.claim_owner,
      lease_expires_at: agentChannelEvents.lease_expires_at,
      runtime_session_key: agentChannelEvents.runtime_session_key,
      work_outcome: agentChannelEvents.work_outcome,
      payload: agentChannelEvents.payload,
    })
    .from(agentChannelEvents)
    .where(and(
      eq(agentChannelEvents.org_id, orgId),
      eq(agentChannelEvents.agent_employee_id, employeeId),
      eq(agentChannelEvents.kind, 'certification.challenge'),
      eq(agentChannelEvents.source_kind, 'certification'),
      eq(agentChannelEvents.source_id, challenge.id),
      gte(agentChannelEvents.created_at, challenge.started_at),
    ))
    .orderBy(desc(agentChannelEvents.created_at))
    .limit(1);
  const replyRows = channelEvent
    ? await db
        .select({
          id: agentChannelDeliveryAttempts.id,
          request_json: agentChannelDeliveryAttempts.request_json,
          response_json: agentChannelDeliveryAttempts.response_json,
          created_at: agentChannelDeliveryAttempts.created_at,
          updated_at: agentChannelDeliveryAttempts.updated_at,
        })
        .from(agentChannelDeliveryAttempts)
        .where(and(
          eq(agentChannelDeliveryAttempts.org_id, orgId),
          eq(agentChannelDeliveryAttempts.agent_employee_id, employeeId),
          eq(agentChannelDeliveryAttempts.event_id, channelEvent.id),
          eq(agentChannelDeliveryAttempts.direction, 'inbound_reply'),
          eq(agentChannelDeliveryAttempts.status, 'completed'),
        ))
        .orderBy(asc(agentChannelDeliveryAttempts.created_at))
        .limit(2)
    : [];
  const singleReply = replyRows.length === 1;
  const channelReplyCommittedAt = singleReply
    ? certificationReplyCommittedAt(replyRows[0]!)
    : null;
  const channelReplyNonceSeen = singleReply
    && Boolean(channelReplyCommittedAt)
    && certificationReplyContainsNonce(replyRows[0]!, challenge.nonce);
  const evidenceStartedAt = channelEvent?.status === 'acknowledged' && channelEvent.acked_at
    ? channelEvent.acked_at
    : channelEvent?.delivered_at ?? challenge.started_at;
  const evidenceCompletedAt = channelReplyNonceSeen ? channelReplyCommittedAt : null;

  // Evidence must occur after the assignment reaches the runtime and, once a
  // qualifying reply exists, before that reply. This prevents old or later
  // unrelated MCP traffic from retroactively satisfying a certification turn.
  const auditRows = await db
    .select({
      tool_name: agentMcpCallAudit.tool_name,
      call_count: sql<number>`COUNT(*)::int`,
    })
    .from(agentMcpCallAudit)
    .where(and(
      eq(agentMcpCallAudit.org_id, orgId),
      eq(agentMcpCallAudit.employee_id, employeeId),
      eq(agentMcpCallAudit.success, true),
      gte(agentMcpCallAudit.created_at, evidenceStartedAt),
      evidenceCompletedAt ? lt(agentMcpCallAudit.created_at, evidenceCompletedAt) : undefined,
    ))
    .groupBy(agentMcpCallAudit.tool_name);
  const seenTools = new Set(auditRows.map((row) => row.tool_name));
  const memoryWriteCallCount = Number(
    auditRows.find((row) => row.tool_name === 'memory_write')?.call_count ?? 0,
  );
  const nonceRows = await db
    .select({ id: agentCooperativeLog.id })
    .from(agentCooperativeLog)
    .where(and(
      eq(agentCooperativeLog.org_id, orgId),
      eq(agentCooperativeLog.employee_id, employeeId),
      gte(agentCooperativeLog.created_at, evidenceStartedAt),
      evidenceCompletedAt ? lt(agentCooperativeLog.created_at, evidenceCompletedAt) : undefined,
      or(
        sql`${agentCooperativeLog.summary} ILIKE ${`%${challenge.nonce}%`}`,
        sql`COALESCE(${agentCooperativeLog.metadata}::text, '') ILIKE ${`%${challenge.nonce}%`}`,
      ),
    ))
    .limit(1);
  const missingTools = challenge.required_tools.filter((tool) => !seenTools.has(tool));
  const nonceSeen = nonceRows.length > 0;
  const privateMemoryRows = await db
    .select({ page_id: wikiPages.id })
    .from(wikiMemorySyncs)
    .innerJoin(wikiPages, and(
      eq(wikiPages.id, wikiMemorySyncs.page_id),
      eq(wikiPages.org_id, wikiMemorySyncs.org_id),
    ))
    .where(and(
      eq(wikiMemorySyncs.org_id, orgId),
      eq(wikiMemorySyncs.agent_employee_id, employeeId),
      eq(wikiMemorySyncs.idempotency_key, `certification:${challenge.nonce}`),
      eq(wikiPages.scope, 'user'),
      eq(wikiPages.agent_employee_id, employeeId),
      eq(wikiPages.is_deleted, false),
      or(
        sql`${wikiPages.title} ILIKE ${`%${challenge.nonce}%`}`,
        sql`${wikiPages.content} ILIKE ${`%${challenge.nonce}%`}`,
      ),
    ))
    .limit(1);
  const replayAuditRows = privateMemoryRows.length === 0 ? [] : await db
    .select({ id: agentMcpCallAudit.id })
    .from(agentMcpCallAudit)
    .where(and(
      eq(agentMcpCallAudit.org_id, orgId),
      eq(agentMcpCallAudit.employee_id, employeeId),
      eq(agentMcpCallAudit.tool_name, 'memory_write'),
      eq(agentMcpCallAudit.success, true),
      gte(agentMcpCallAudit.created_at, evidenceStartedAt),
      evidenceCompletedAt ? lt(agentMcpCallAudit.created_at, evidenceCompletedAt) : undefined,
      sql`COALESCE(${agentMcpCallAudit.metadata}->>'memory_replayed', 'false') = 'true'`,
      sql`${agentMcpCallAudit.metadata}->>'memory_page_id' = ${privateMemoryRows[0]?.page_id ?? ''}`,
    ))
    .limit(1);
  const privateMemoryVerified = memoryWriteCallCount >= 2
    && seenTools.has('memory_recall')
    && privateMemoryRows.length > 0
    && replayAuditRows.length > 0;

  const channelEventSeen = Boolean(channelEvent);
  const channelCompleted = (
    channelEvent?.status === 'completed'
    && channelEvent.work_outcome === 'completed'
  );
  const singleDelivery = channelEvent?.delivery_count === 1;
  const runtimeSessionSeen = Boolean(channelEvent?.runtime_session_key?.trim());
  const runtimeExecutionProof = certificationExecutionProof(channelEvent, replyRows);
  const runtimeExecutionSeen = runtimeExecutionProof !== null;
  const baseCompleted = (
    missingTools.length === 0
    && nonceSeen
    && privateMemoryVerified
    && channelEventSeen
    && channelReplyNonceSeen
    && singleDelivery
    && singleReply
    && runtimeExecutionSeen
  );
  const eventPayload = channelEvent?.payload && typeof channelEvent.payload === 'object'
    ? channelEvent.payload as Record<string, unknown>
    : {};
  const baselineRestartCount = Number(eventPayload.baseline_restart_count ?? 0);
  const [connection] = await db.select({ metadata: agentChannelConnections.metadata })
    .from(agentChannelConnections)
    .where(and(
      eq(agentChannelConnections.org_id, orgId),
      eq(agentChannelConnections.agent_employee_id, employeeId),
    )).limit(1);
  const connectionMetadata = (connection?.metadata ?? {}) as Record<string, unknown>;
  const currentRestartCount = Number(connectionMetadata.restart_count ?? 0);
  const lastRestartAt = typeof connectionMetadata.last_restart_at === 'string'
    ? new Date(connectionMetadata.last_restart_at)
    : null;
  const restartDetected = !requiresRestartProof || Boolean(
    evidenceCompletedAt
      && currentRestartCount > baselineRestartCount
      && lastRestartAt
      && !Number.isNaN(lastRestartAt.getTime())
      && lastRestartAt.getTime() >= evidenceCompletedAt.getTime()
  );
  const [restartProofEvent] = await db.select({
    id: agentChannelEvents.id,
    status: agentChannelEvents.status,
    delivery_count: agentChannelEvents.delivery_count,
    created_at: agentChannelEvents.created_at,
    delivered_at: agentChannelEvents.delivered_at,
    acked_at: agentChannelEvents.acked_at,
    completed_at: agentChannelEvents.completed_at,
    claim_token: agentChannelEvents.claim_token,
    claim_owner: agentChannelEvents.claim_owner,
    lease_expires_at: agentChannelEvents.lease_expires_at,
    runtime_session_key: agentChannelEvents.runtime_session_key,
    work_outcome: agentChannelEvents.work_outcome,
  }).from(agentChannelEvents).where(and(
    eq(agentChannelEvents.org_id, orgId),
    eq(agentChannelEvents.agent_employee_id, employeeId),
    eq(agentChannelEvents.kind, 'certification.restart_proof'),
    eq(agentChannelEvents.source_kind, 'certification'),
    eq(agentChannelEvents.source_id, challenge.id),
    gte(agentChannelEvents.created_at, challenge.started_at),
  )).orderBy(desc(agentChannelEvents.created_at)).limit(1);
  const restartProofReplies = restartProofEvent ? await db.select({
    id: agentChannelDeliveryAttempts.id,
    request_json: agentChannelDeliveryAttempts.request_json,
    response_json: agentChannelDeliveryAttempts.response_json,
    created_at: agentChannelDeliveryAttempts.created_at,
    updated_at: agentChannelDeliveryAttempts.updated_at,
  })
    .from(agentChannelDeliveryAttempts).where(and(
      eq(agentChannelDeliveryAttempts.org_id, orgId),
      eq(agentChannelDeliveryAttempts.agent_employee_id, employeeId),
      eq(agentChannelDeliveryAttempts.event_id, restartProofEvent.id),
      eq(agentChannelDeliveryAttempts.direction, 'inbound_reply'),
      eq(agentChannelDeliveryAttempts.status, 'completed'),
    ))
    .orderBy(asc(agentChannelDeliveryAttempts.created_at))
    .limit(2) : [];
  const restartProofSingleReply = !requiresRestartProof || restartProofReplies.length === 1;
  const restartProofReplyCommittedAt = requiresRestartProof && restartProofSingleReply
    ? certificationReplyCommittedAt(restartProofReplies[0]!)
    : null;
  const restartProofReplyNonceSeen = !requiresRestartProof || (
    restartProofSingleReply
    && Boolean(restartProofReplyCommittedAt)
    && certificationReplyContainsNonce(restartProofReplies[0]!, challenge.nonce)
  );
  const restartProofReplyAt = requiresRestartProof && restartProofReplyNonceSeen
    ? restartProofReplyCommittedAt
    : null;
  const restartProofPingRows = !requiresRestartProof
    ? []
    : restartProofEvent?.acked_at && restartProofReplyAt
      ? await db.select({ id: agentMcpCallAudit.id })
        .from(agentMcpCallAudit)
        .where(and(
          eq(agentMcpCallAudit.org_id, orgId),
          eq(agentMcpCallAudit.employee_id, employeeId),
          eq(agentMcpCallAudit.tool_name, 'ping_alive'),
          eq(agentMcpCallAudit.success, true),
          gte(agentMcpCallAudit.created_at, restartProofEvent.acked_at),
          lt(agentMcpCallAudit.created_at, restartProofReplyAt),
        ))
        .limit(1)
      : [];
  const restartProofNonceRows = !requiresRestartProof
    ? []
    : restartProofEvent?.acked_at && restartProofReplyAt
      ? await db.select({ id: agentCooperativeLog.id })
        .from(agentCooperativeLog)
        .where(and(
          eq(agentCooperativeLog.org_id, orgId),
          eq(agentCooperativeLog.employee_id, employeeId),
          eq(agentCooperativeLog.kind, 'decision'),
          gte(agentCooperativeLog.created_at, restartProofEvent.acked_at),
          lt(agentCooperativeLog.created_at, restartProofReplyAt),
          or(
            sql`${agentCooperativeLog.summary} ILIKE ${`%${challenge.nonce}%`}`,
            sql`COALESCE(${agentCooperativeLog.metadata}::text, '') ILIKE ${`%${challenge.nonce}%`}`,
          ),
        ))
        .limit(1)
      : [];
  const restartProofEventSeen = !requiresRestartProof || Boolean(restartProofEvent);
  const restartProofPingSeen = !requiresRestartProof || restartProofPingRows.length > 0;
  const restartProofNonceSeen = !requiresRestartProof || restartProofNonceRows.length > 0;
  const restartExecutionProof = !requiresRestartProof
    ? null
    : certificationExecutionProof(restartProofEvent, restartProofReplies);
  const restartProofCompleted = !requiresRestartProof || (
    restartExecutionProof !== null
    && restartProofPingSeen
    && restartProofNonceSeen
    && restartProofReplyNonceSeen
    && restartProofSingleReply
  );
  const completed = baseCompleted && restartDetected && restartProofCompleted;

  return {
    seenTools,
    missingTools,
    nonceSeen,
    auditCount: auditRows.length,
    privateMemoryVerified,
    channelEventSeen,
    channelCompleted,
    channelReplyNonceSeen,
    singleDelivery,
    singleReply,
    runtimeSessionSeen,
    runtimeExecutionSeen,
    runtimeExecutionProof,
    baseCompleted,
    restartDetected,
    restartProofEventSeen,
    restartProofPingSeen,
    restartProofNonceSeen,
    restartProofReplyNonceSeen,
    restartProofSingleReply,
    restartExecutionProof,
    restartProofCompleted,
    completed,
  };
}

function hermesLegacyMcpBridgeScript(): string {
  return `#!/usr/bin/env node
// LEGACY ROLLBACK ONLY. Disable deft-platform before using this stdio shim;
// never run the native and legacy Deft adapters for one employee at the same time.
import { stdin, stdout } from 'node:process';

const endpoint = process.env.DEFT_MCP_URL;
const token = process.env.DEFT_MCP_TOKEN;

if (!endpoint || !token) {
  console.error('DEFT_MCP_URL and DEFT_MCP_TOKEN are required.');
  process.exit(1);
}

let buffer = Buffer.alloc(0);
let replyMode = 'content-length';

stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  drain();
});

function drain() {
  while (buffer.length > 0) {
    const text = buffer.toString('utf8');
    const headerEnd = text.indexOf('\\r\\n\\r\\n');
    if (headerEnd !== -1) {
      const header = text.slice(0, headerEnd);
      const match = header.match(/Content-Length:\\s*(\\d+)/i);
      if (!match) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const start = Buffer.byteLength(text.slice(0, headerEnd + 4));
      if (buffer.length < start + length) return;
      replyMode = 'content-length';
      handleEnvelope(buffer.subarray(start, start + length).toString('utf8'));
      buffer = buffer.subarray(start + length);
      continue;
    }

    const newline = text.indexOf('\\n');
    if (newline === -1) return;
    const line = text.slice(0, newline).trim();
    buffer = buffer.subarray(Buffer.byteLength(text.slice(0, newline + 1)));
    if (line) {
      replyMode = 'line';
      handleEnvelope(line);
    }
  }
}

async function handleEnvelope(raw) {
  let envelope;
  try {
    envelope = JSON.parse(raw);
  } catch {
    return;
  }

  const isNotification = envelope.id === undefined || envelope.id === null;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: \`Bearer \${token}\`,
      },
      body: JSON.stringify(envelope),
    });
    const text = await res.text();
    if (isNotification) {
      return;
    }
    if (!text.trim()) {
      writeEnvelope({
        jsonrpc: '2.0',
        id: envelope.id,
        error: { code: -32000, message: \`Deft MCP returned HTTP \${res.status} with an empty body\` },
      });
      return;
    }
    writeEnvelope(JSON.parse(text));
  } catch (err) {
    if (isNotification) {
      return;
    }
    writeEnvelope({
      jsonrpc: '2.0',
      id: envelope.id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

function writeEnvelope(payload) {
  const body = JSON.stringify(payload);
  if (replyMode === 'line') {
    stdout.write(\`\${body}\\n\`);
    return;
  }
  stdout.write(\`Content-Length: \${Buffer.byteLength(body, 'utf8')}\\r\\n\\r\\n\${body}\`);
}
`;
}

function buildCertificationPrompt(
  employee: { name: string; slug: string; runtime_kind?: string | null },
  nonce: string,
): string {
  const runtimeKind = runtimeKindOf(employee);
  const toolNames = CERTIFICATION_REQUIRED_TOOLS.map((tool) => runtimeToolName(runtimeKind, tool));
  const prefixNote = runtimeKind === 'hermes'
    ? 'Hermes exposes Deft MCP tools to the model as mcp_deft_<tool>, so use the exact names below.'
    : 'Use the Deft MCP tools below.';

  return [
    `You are ${employee.name}, a BYOA employee in Deft.`,
    prefixNote,
    `Your employee identity ("${employee.slug}") is bound automatically by Deft from your MCP bearer token.`,
    `Call these tools now: ${toolNames.join(', ')}.`,
    `When ${runtimeToolName(runtimeKind, 'task_query')} returns a task, confirm it includes allowed_next_statuses; do not mutate the task.`,
    `When ${runtimeToolName(runtimeKind, 'module_list')} returns an enabled module, call ${runtimeToolName(runtimeKind, 'module_schema_get')} for it and inspect the exact create/update input schemas and collection examples; do not create or update a record. An empty module list is valid.`,
    `Use ${runtimeToolName(runtimeKind, 'memory_write')} to save a private certification memory whose title and body contain ${nonce}; use idempotency_key "certification:${nonce}".`,
    `Repeat the identical ${runtimeToolName(runtimeKind, 'memory_write')} call with the same idempotency key and confirm replayed is true.`,
    `Then call ${runtimeToolName(runtimeKind, 'memory_recall')} with query "${nonce}" and confirm the returned page has authority "deft_canonical".`,
    `Include this exact certification nonce in record_conversation_turn and record_decision: ${nonce}.`,
    `Your final reply must contain this exact nonce: ${nonce}.`,
    'Finish with a short natural-language summary. Do not prefix every future message with your own name.',
  ].join('\n');
}

export function buildRuntimeSetup(
  employee: { name: string; slug: string; runtime_kind?: string | null },
  nonce: string | null,
  bundle = hermesBundleAvailability(DEFT_RELEASE_VERSION),
): RuntimeSetup {
  const runtimeKind = runtimeKindOf(employee);
  const endpoint = runtimeKind === 'hermes' ? hermesMcpEndpointUrl() : mcpEndpointUrl();
  const channelEndpoint = agentChannelEndpointUrl();
  const certificationPrompt = buildCertificationPrompt(employee, nonce ?? '<challenge-nonce>');

  if (runtimeKind === 'hermes') {
    return {
      runtime_kind: runtimeKind,
      tool_server_name: 'deft',
      channel_protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
      channel_capabilities: [...AGENT_CHANNEL_CAPABILITIES],
      integration_version: HERMES_INTEGRATION_VERSION,
      integration_bundle_url: bundle.url,
      integration_bundle_status: bundle.status,
      integration_bundle_detail: bundle.detail,
      mcp_endpoint_url: endpoint,
      channel_endpoint_url: channelEndpoint,
      tool_name_style: 'server_prefixed',
      tool_call_names: CERTIFICATION_REQUIRED_TOOLS.map((tool) => runtimeToolName(runtimeKind, tool)),
      setup_steps: [
        bundle.url
          ? `Download and verify the Hermes integration bundle for Deft ${DEFT_RELEASE_VERSION}. ${bundle.detail}`
          : bundle.detail,
        'Install the bundled deft-platform, deft-employee, and deft-memory plugin directories into the active Hermes profile; do not copy them from another Deft checkout.',
        'Enable the three bundled plugins in the active Hermes config.yaml. deft-platform must be the only Agent Channel delivery adapter for this employee.',
        'The native adapter will auto-load the bundled deft-employee:runtime skill into each new Deft session; keep deft-employee enabled and restart old sessions after an integration upgrade.',
        'Replace the home_channel chat_id placeholders with an existing organization and space that this employee may access.',
        'Configure mcp_servers.deft as the direct HTTP Deft MCP endpoint with this employee\'s separate MCP bearer token; no stdio shim is required.',
        'Set the five employee-bound DEFT_CHANNEL_URL, DEFT_CHANNEL_TOKEN, DEFT_EMPLOYEE_SLUG, DEFT_MCP_URL, and DEFT_MCP_TOKEN variables, then run the bundled deft-platform readiness.py probe before starting Hermes.',
        'Enable the authenticated Hermes Responses API and start the Hermes gateway. The native plugin consumes Agent Channel work inside Hermes.',
        'Run hermes mcp test deft and verify the direct HTTP endpoint reports the Deft MCP tool list.',
        'Run a Hermes chat prompt that uses the model-visible mcp_deft_<tool> names.',
        'Use mcp_deft_memory_recall for Deft wiki context; mcp_deft_wiki_search is accepted as a compatibility alias.',
        'Rollback only: stop Hermes, disable deft-platform, rotate both employee credentials, and then use the matched legacy Node bridge. Never run native and legacy adapters together.',
      ],
      commands: [
        ...(bundle.url ? [{
          label: 'Download matched Deft integration',
          command: `curl -fL -o deft-hermes-integration-${DEFT_RELEASE_VERSION}.tar.gz ${bundle.url}`,
          description: bundle.detail,
        }] : []),
        {
          label: 'Probe native Deft readiness',
          command: 'python ./plugins/deft-platform/readiness.py',
          description: 'From the extracted bundle or Hermes profile root, verifies the employee-bound Agent Channel and direct HTTP MCP credentials before delivery starts.',
        },
        {
          label: 'List configured MCP servers',
          command: 'hermes mcp list',
          description: 'Confirms the deft server is configured and enabled.',
        },
        {
          label: 'Test Deft MCP discovery',
          command: 'hermes mcp test deft',
          description: 'Confirms Hermes can reach the direct HTTP Deft MCP endpoint and discover Deft tools.',
        },
        {
          label: 'Verify enabled tools',
          command: 'hermes tools list',
          description: 'Confirms the deft MCP tools are enabled for the CLI platform.',
        },
        {
          label: 'Start the Hermes API',
          command: 'hermes gateway run --force',
          description: 'Runs the authenticated Hermes Responses API and the enabled native deft-platform delivery adapter.',
        },
        {
          label: 'Open an interactive certification chat',
          command: 'hermes chat --cli --max-turns 20',
          description: 'Starts Hermes without embedding the prompt in an executable shell string. Paste the separate certification prompt into the chat.',
        },
      ],
      config_snippet: [
        'plugins:',
        '  enabled:',
        '    - deft-platform',
        '    - deft-employee',
        '    - deft-memory',
        '',
        'platforms:',
        '  deft:',
        '    enabled: true',
        '    home_channel:',
        '      platform: deft',
        '      chat_id: <organization-id>:<space-id>',
        '      name: Deft home',
        '    extra:',
        `      channel_url: ${channelEndpoint}`,
        '      token: <employee-agent-channel-token>',
        `      employee_slug: ${employee.slug}`,
        '',
        'mcp_servers:',
        '  deft:',
        `    url: ${endpoint}`,
        '    headers:',
        '      Authorization: Bearer <employee-mcp-token>',
        '    enabled: true',
        '',
        'memory:',
        '  provider: deft-memory',
        '',
        'display:',
        '  busy_input_mode: queue',
        '  busy_ack_enabled: false',
      ].join('\n'),
      bridge_script: hermesLegacyMcpBridgeScript(),
      certification_prompt: certificationPrompt,
      troubleshooting: [
        'If hermes mcp test deft passes but certification is pending, the model loop has not called Deft tools yet.',
        'Hermes tools/list may describe tools as deft:<tool>, but the model-visible tools are named mcp_deft_<tool>.',
        'Use names such as mcp_deft_ping_alive in the prompt; bare names may be ignored by Hermes.',
        'Use mcp_deft_memory_recall for wiki context; mcp_deft_wiki_search exists only for compatibility with older/native wording.',
        'If Hermes exits before tool calls with a provider/auth error, fix Hermes model credentials first.',
        'Avoid passing a toolset override that disables MCP tools for the run.',
        'DEFT_CHANNEL_URL and DEFT_CHANNEL_TOKEN alone do not wake Hermes; deft-platform must be enabled in the active profile and the Hermes gateway must be running.',
        `If deft-platform reports INCOMPATIBLE_CHANNEL, install the integration bundle for Deft ${DEFT_RELEASE_VERSION}; do not mix adapter versions.`,
        'If a channel reply appears twice, stop any legacy Agent Channel bridge or duplicate Hermes profile immediately. Only one adapter may consume work for an employee.',
        'The embedded Node stdio shim and bundled Node Agent Channel bridge are rollback-only. Stop Hermes and disable deft-platform before using them, and rotate both employee credentials during rollback.',
      ],
    };
  }

  if (isOwnAgent(runtimeKind)) {
    const isClaude = runtimeKind === 'claude_code';
    const program = isClaude ? 'Claude Code' : 'Codex';
    const subscriptionNote = `${employee.name} runs on its owner's own ${isClaude ? 'Claude' : 'ChatGPT'} plan, so it answers only its owner.`;
    return {
      runtime_kind: runtimeKind,
      tool_server_name: 'deft',
      channel_protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
      channel_capabilities: [...AGENT_CHANNEL_CAPABILITIES],
      integration_version: null,
      integration_bundle_url: null,
      integration_bundle_status: null,
      integration_bundle_detail: null,
      mcp_endpoint_url: endpoint,
      channel_endpoint_url: channelEndpoint,
      tool_name_style: 'bare',
      tool_call_names: [...CERTIFICATION_REQUIRED_TOOLS],
      setup_steps: [
        `Use a computer where ${program} is signed in. It needs Node.js 20 or newer.`,
        'Run the start command from this agent\'s Developer page in a terminal there.',
        'Paste the setup code from the same page when it asks. Next time, the same command starts without asking.',
        `Leave that window open: ${employee.name} answers while it runs.`,
        subscriptionNote,
      ],
      // The start command names a file the web app serves, so the Developer page writes it (lib/agent-bridge-setup.ts).
      commands: [],
      config_snippet: null,
      bridge_script: null,
      certification_prompt: certificationPrompt,
      troubleshooting: [
        'If Deft no longer accepts the setup code, make a new one on the Developer page, run the command again, and paste it. A new code stops the old one at once.',
        `If ${employee.name} says ${program} is not signed in, open ${program} on that computer and sign in again.`,
        `To remove ${employee.name} and its keys from a computer, run the same command there with --forget ${employee.slug} in place of the options after the address.`,
        subscriptionNote,
      ],
    };
  }

  return {
    runtime_kind: runtimeKind,
    tool_server_name: null,
    channel_protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
    channel_capabilities: [...AGENT_CHANNEL_CAPABILITIES],
    integration_version: null,
    integration_bundle_url: null,
    integration_bundle_status: null,
    integration_bundle_detail: null,
    mcp_endpoint_url: endpoint,
    channel_endpoint_url: channelEndpoint,
    tool_name_style: 'bare',
    tool_call_names: [...CERTIFICATION_REQUIRED_TOOLS],
    setup_steps: [
      'Connect the runtime to the Deft MCP endpoint with its bearer token.',
      'Connect the runtime to the Deft Agent Channel endpoint with its channel token for live message/task delivery.',
      'Deft binds your employee identity automatically from the employee MCP bearer token.',
      'Use memory_recall for Deft wiki context; wiki_search is accepted as a compatibility alias.',
      'Run certification before assigning real work.',
    ],
    commands: [],
    config_snippet: null,
    bridge_script: null,
    certification_prompt: certificationPrompt,
    troubleshooting: [
      'If the MCP endpoint is reachable but certification is pending, check whether the runtime actually called the required tools.',
      'If calls fail with authentication errors, verify you are using this employee\'s own MCP bearer token.',
      'Use memory_recall for wiki context; wiki_search exists only for compatibility with older/native wording.',
    ],
  };
}

function certificationInstructions(
  employee: { name: string; slug: string; runtime_kind?: string | null },
  nonce: string,
): string {
  const setup = buildRuntimeSetup(employee, nonce);
  const required = setup.tool_call_names.join(', ');
  return [
    `Connect the runtime to ${mcpEndpointUrl()} with its bearer token.`,
    `Deft automatically binds your employee identity ("${employee.slug}") from this employee's MCP bearer token.`,
    `Run these Deft MCP tools: ${required}.`,
    `Include this exact challenge nonce in record_conversation_turn and record_decision: ${nonce}.`,
    'For task_query, search for any active task or request a small list, and confirm returned tasks expose allowed_next_statuses. Do not mutate task state during certification.',
    'For module_list, request enabled modules. If one exists, call module_schema_get and inspect its create/update input schemas and collection examples. An empty list is valid; do not mutate module records during certification.',
    `For ping_alive, identify yourself naturally as ${employee.name}; do not prefix every future chat message with your name.`,
    runtimeKindOf(employee) === 'hermes'
      ? 'After the first assignment passes, restart the Hermes gateway once. Deft will send a fresh assignment to prove native deft-platform reconnect persistence.'
      : 'After the first assignment passes, restart the channel runtime once. Deft will send a fresh assignment to prove reconnect persistence.',
    ...setup.troubleshooting.map((line) => `Troubleshooting: ${line}`),
  ].join('\n');
}

function buildCertificationStages(params: {
  employee: { certification_status?: string | null; last_mcp_call_at?: Date | string | null; runtime_kind?: string | null };
  missingTools: string[];
  nonceSeen: boolean;
  auditCount: number;
  privateMemoryVerified: boolean;
  channelEventSeen: boolean;
  channelCompleted: boolean;
  channelReplyNonceSeen: boolean;
  singleDelivery: boolean;
  singleReply: boolean;
  runtimeSessionSeen: boolean;
  runtimeExecutionSeen: boolean;
  runtimeExecutionProof: CertificationExecutionProof;
  restartDetected: boolean;
  restartProofCompleted: boolean;
  completed: boolean;
}): CertificationStage[] {
  const runtimeKind = runtimeKindOf(params.employee);
  const hasToken = Boolean(params.employee.certification_status);
  const mcpReachable = params.auditCount > 0 || Boolean(params.employee.last_mcp_call_at);
  const toolsCalled = params.missingTools.length === 0;
  return [
    {
      key: 'token_issued',
      label: 'Token issued',
      status: hasToken ? 'pass' : 'pending',
      detail: hasToken ? 'Deft has issued an employee bearer token.' : 'Generate a token for this employee.',
    },
    {
      key: 'mcp_reachable',
      label: 'MCP reachable',
      status: mcpReachable ? 'pass' : 'pending',
      detail: mcpReachable
        ? 'Deft has seen this employee reach the MCP server.'
        : runtimeKind === 'hermes'
          ? 'Run hermes mcp test deft after configuring the direct HTTP Deft MCP server.'
          : 'Connect the runtime to the Deft MCP endpoint.',
    },
    {
      key: 'channel_delivered',
      label: 'Assignment delivered',
      status: params.channelEventSeen && params.singleDelivery ? 'pass' : 'pending',
      detail: params.channelEventSeen && params.singleDelivery
        ? 'The certification assignment was claimed exactly once through Agent Channel.'
        : 'Waiting for a compatible runtime to claim the certification assignment exactly once.',
    },
    {
      key: 'runtime_inference',
      label: 'Runtime reply verified',
      status: params.runtimeExecutionSeen ? 'pass' : 'pending',
      detail: params.runtimeExecutionProof === 'autonomous_source_reply'
        ? 'Hermes returned one authenticated native reply while transport acceptance remained nonterminal.'
        : params.runtimeExecutionSeen
          ? 'Hermes completed the assignment and reported a terminal supervised outcome.'
          : 'Waiting for Hermes to return a verifiable source-bound runtime reply.',
    },
    {
      key: 'required_tools_called',
      label: 'Required tools called',
      status: toolsCalled ? 'pass' : 'pending',
      detail: toolsCalled
        ? 'All required Deft certification tools have been called.'
        : `Missing: ${params.missingTools.join(', ')}`,
    },
    {
      key: 'cooperative_nonce_seen',
      label: 'Nonce recorded',
      status: params.nonceSeen ? 'pass' : 'pending',
      detail: params.nonceSeen
        ? 'The challenge nonce was recorded in the cooperative log.'
        : 'Call record_conversation_turn or record_decision with the challenge nonce.',
    },
    {
      key: 'private_memory_round_trip',
      label: 'Private memory round-trip',
      status: params.privateMemoryVerified ? 'pass' : 'pending',
      detail: params.privateMemoryVerified
        ? 'A nonce-bound private page exists and the retry-safe write was replayed before recall.'
        : 'Write the nonce-bound private memory twice with the same idempotency key, then recall it.',
    },
    {
      key: 'channel_reply_verified',
      label: 'Reply verified',
      status: params.channelReplyNonceSeen && params.singleReply ? 'pass' : 'pending',
      detail: params.channelReplyNonceSeen && params.singleReply
        ? 'The Agent Channel reply contains the one-time certification nonce.'
        : !params.singleReply
          ? 'Waiting for exactly one successful Agent Channel reply.'
          : 'Waiting for a nonce-bearing reply through Agent Channel.',
    },
    {
      key: 'runtime_restart_detected',
      label: 'Runtime restart detected',
      status: params.restartDetected ? 'pass' : 'pending',
      detail: params.restartDetected
        ? runtimeKind === 'hermes'
          ? 'The native deft-platform adapter reconnected with a new worker identity.'
          : 'The remote channel runtime reconnected with a new worker identity.'
        : runtimeKind === 'hermes'
          ? 'Restart the Hermes gateway once to prove native adapter recovery.'
          : 'Restart the channel runtime once to prove durable recovery.',
    },
    {
      key: 'post_restart_assignment',
      label: 'Post-restart assignment completed',
      status: params.restartProofCompleted ? 'pass' : 'pending',
      detail: params.restartProofCompleted
        ? 'Hermes claimed and completed fresh work after reconnecting.'
        : 'Waiting for Hermes to process the restart-proof assignment.',
    },
    {
      key: 'verified',
      label: 'Verified employee',
      status: params.completed ? 'pass' : 'pending',
      detail: params.completed
        ? 'This employee passed certification.'
        : runtimeKind === 'hermes'
          ? 'Hermes must call mcp_deft_* tools from the model loop before this turns green.'
          : 'Complete the missing stages to verify this employee.',
    },
  ];
}

function certificationFailureReason(params: {
  employee: { runtime_kind?: string | null; last_mcp_call_at?: Date | string | null };
  missingTools: string[];
  nonceSeen: boolean;
  auditCount: number;
  privateMemoryVerified: boolean;
  channelEventSeen: boolean;
  channelCompleted: boolean;
  channelReplyNonceSeen: boolean;
  singleDelivery: boolean;
  singleReply: boolean;
  runtimeSessionSeen: boolean;
  runtimeExecutionSeen: boolean;
  restartDetected: boolean;
  restartProofCompleted: boolean;
}): string | null {
  if (
    params.missingTools.length === 0
    && params.nonceSeen
    && params.privateMemoryVerified
    && params.channelEventSeen
    && params.channelReplyNonceSeen
    && params.singleDelivery
    && params.singleReply
    && params.runtimeExecutionSeen
    && params.restartDetected
    && params.restartProofCompleted
  ) return null;
  const runtimeKind = runtimeKindOf(params.employee);
  const mcpReachable = params.auditCount > 0 || Boolean(params.employee.last_mcp_call_at);
  if (!mcpReachable) {
    return runtimeKind === 'hermes'
      ? 'Hermes has not reached Deft MCP yet. Run `hermes mcp test deft` and check the direct HTTP MCP config.'
      : 'The runtime has not reached Deft MCP yet.';
  }
  if (!params.channelEventSeen) return 'The Hermes runtime has not claimed the Agent Channel certification assignment.';
  if (!params.singleDelivery) return 'The certification assignment was delivered more than once. Reset certification after fixing runtime stability.';
  if (!params.singleReply) return 'The certification assignment does not have exactly one successful Agent Channel reply.';
  if (!params.runtimeExecutionSeen) return 'Hermes has not completed a verifiable runtime turn for the certification assignment.';
  if (params.missingTools.length > 0) {
    return runtimeKind === 'hermes'
      ? `Hermes can reach Deft MCP, but its model loop has not called: ${params.missingTools.map((tool) => runtimeToolName('hermes', tool)).join(', ')}. Check model auth and use the mcp_deft_* tool names.`
      : `The runtime has not called: ${params.missingTools.join(', ')}.`;
  }
  if (!params.privateMemoryVerified) {
    return 'Certification did not verify a replay-safe employee-private memory page and recall round-trip.';
  }
  if (!params.channelReplyNonceSeen) return 'Hermes completed tool calls but did not reply through Agent Channel with the certification nonce.';
  if (!params.restartDetected) {
    return runtimeKind === 'hermes'
      ? 'Restart the Hermes gateway once so Deft can prove native deft-platform reconnect persistence.'
      : 'Restart the channel runtime once so Deft can prove reconnect persistence.';
  }
  if (!params.restartProofCompleted) {
    return runtimeKind === 'hermes'
      ? 'The native deft-platform adapter reconnected, but Hermes has not completed the post-restart proof assignment yet.'
      : 'The channel runtime reconnected, but it has not completed the post-restart proof assignment yet.';
  }
  return 'Required tools were called, but the challenge nonce was not recorded in the cooperative log.';
}

async function cancelPendingCertification(orgId: string, employeeId: string, reason: string, executor: Pick<typeof db, 'execute'> = db) {
  await executor.execute(sql`
    UPDATE agent_certification_challenges
    SET status = 'reset',
        failure_reason = ${reason},
        completed_at = now(),
        updated_at = now()
    WHERE org_id = ${orgId}
      AND employee_id = ${employeeId}
      AND status = 'pending'
  `);
  await executor.execute(sql`
    UPDATE agent_channel_events
    SET status = 'cancelled',
        completed_at = COALESCE(completed_at, now()),
        work_outcome = 'cancelled',
        outcome_detail = ${reason},
        outcome_at = now(),
        claim_owner = NULL,
        claim_token = NULL,
        claimed_at = NULL,
        lease_expires_at = NULL,
        updated_at = now()
    WHERE org_id = ${orgId}
      AND agent_employee_id = ${employeeId}
      AND source_kind = 'certification'
      AND status IN ('pending', 'delivered', 'acknowledged', 'running', 'approval_pending')
  `);
}

async function issueMcpToken({
  executor = db,
  prepared,
  orgId,
  employeeId,
  employeeName,
  createdBy,
  appScopes = [],
  resourceScopes = [],
  deactivateExisting = false,
}: {
  /** The choke point's transaction (lib/agent-management.ts), or a new connection. */
  executor?: DbExecutor;
  prepared?: Awaited<ReturnType<typeof prepareEmployeeApiKey>>;
  orgId: string;
  employeeId: string;
  employeeName: string;
  createdBy: string;
  appScopes?: readonly EmployeeMcpAppScope[];
  resourceScopes?: readonly EmployeeMcpResourceScope[];
  deactivateExisting?: boolean;
}): Promise<{ raw: string; tokenId: string; scopes: readonly EmployeeMcpScope[] }> {
  const key = prepared ?? await prepareEmployeeApiKey();
  const rawApiKey = key.raw;
  const keyPrefix = rawApiKey.slice(0, 12);

  const issued = await issueScopedEmployeeMcpToken({
    executor,
    orgId,
    employeeId,
    name: `${employeeName} MCP token`,
    createdBy,
    prepared: key,
    scopes: appScopes,
    resourceScopes,
    revokeExisting: deactivateExisting,
  });

  if (deactivateExisting) {
    await executor
      .update(apiKeys)
      .set({ is_active: false })
      .where(and(eq(apiKeys.org_id, orgId), eq(apiKeys.agent_employee_id, employeeId)));
  }

  await executor.insert(apiKeys).values({
    org_id: orgId,
    agent_employee_id: employeeId,
    name: `${employeeName} API Key`,
    key_hash: issued.tokenHash,
    key_prefix: keyPrefix,
    permissions: ['read:spaces', 'read:tasks', 'read:messages', 'read:members'],
    created_by: createdBy,
  });

  return { raw: rawApiKey, tokenId: issued.tokenId, scopes: issued.scopes };
}

async function installRequiredWorkspaceSkill(employeeId: string) {
  const [workspaceSkill] = await db
    .select({ id: skills.id, version: skills.version })
    .from(skills)
    .where(and(eq(skills.source, 'bundled'), isNull(skills.org_id),
      eq(skills.slug, 'deft-workspace'), eq(skills.is_deleted, false)))
    .limit(1);
  if (!workspaceSkill) {
    console.warn('[agent-employees] bundled deft-workspace skill is not seeded');
    return false;
  }
  await db
    .insert(agentEmployeeSkills)
    .values({
      agent_employee_id: employeeId,
      skill_id: workspaceSkill.id,
      installed_version: workspaceSkill.version,
    })
    .onConflictDoNothing();
  return true;
}

// A new schedule must not release previously queued prompts. The worker
// copies only the revision to a tick, never the owner's identity.
function resetAdapterSettings(overrides: unknown) {
  const settings = heartbeatSettings(overrides, null);
  delete settings.trigger_owners;
  return settings;
}

function heartbeatSettings(overrides: unknown, ownerId: string | null) {
  // A malformed access policy must stay private when its schedule is repaired.
  const settings: Record<string, unknown> = overrides == null ? {}
    : typeof overrides === 'object' && !Array.isArray(overrides) ? { ...overrides }
    : mergeAccessPolicyIntoHeartbeatOverrides(null, { preset: 'private' });
  if (ownerId) {
    settings.heartbeat_owner = ownerId;
    settings.heartbeat_revision = crypto.randomUUID();
  } else {
    delete settings.heartbeat_owner;
    delete settings.heartbeat_revision;
  }
  return settings;
}

agentEmployeeRoutes.post('/', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const currentUser = c.get('user');
    const body = await c.req.json();
    const parsed = createSchema.safeParse(body);

    if (!parsed.success) return invalidAgentInput(c, parsed.error);

    const data = parsed.data;
    checkPersonalAccess({ runtime_kind: data.runtime_kind, created_by: currentUser.id },
      data.access_policy ?? { preset: data.access_preset ?? 'private' });
    const disabledToolsError = disabledToolsSettingError(data.disabled_tools);
    if (disabledToolsError) {
      return c.json({ error: disabledToolsError, code: 'VALIDATION_ERROR' }, 400);
    }

    // The references are checked, and the agent, its membership, its channel
    // joins and its row are written, in one transaction.
    let created: { agentUser: typeof users.$inferSelect; employee: typeof agentEmployees.$inferSelect } | null;
    try {
      created = await db.transaction(async (tx) => {
        const invalidReference = await validateAgentTenantReferences({
          orgId: currentUser.org_id,
          actorUserId: currentUser.id,
          spaceIds: data.space_ids,
          projectIds: data.project_ids,
          mcpConnectionIds: data.mcp_connection_ids,
          executor: tx,
        });
        if (invalidReference) throw new SettingRefused(invalidReference);

        const names = await workspaceAgentNames(tx, currentUser.org_id);
        if (names.taken(data.name) || sanitizeHandleAliases(data.handle_aliases).some(names.taken)) return null;
        const slug = uniqueEmployeeSlug(baseSlugForName(data.name) || 'agent', names.slugTaken);

        // 1. Create user record with is_agent: true
        const title = data.job_title?.trim() || roleToTitle(data.role);
        const [agentUser] = await tx
          .insert(users)
          .values({
            name: data.name,
            is_agent: true,
            kind: 'agent',
            title,
            email_verified: true,
          })
          .returning();

        // 2. Create org_members record
        await tx.insert(orgMembers).values({
          org_id: currentUser.org_id,
          user_id: agentUser!.id,
          role: 'member',
        });

        // 3. Create space_members: the configured spaces, or all public spaces
        // when none are given. An explicit empty list stays empty, and so does a
        // "Post messages only" employee's list (lib/agent-posting-only.ts).
        let spaceIdsToJoin: string[] = [];
        if (Array.isArray(data.space_ids)) {
          spaceIdsToJoin = data.space_ids;
        } else if (!isPostMessagesOnly(data.disabled_tools)) {
          const publicSpaces = await tx
            .select({ id: spaces.id })
            .from(spaces)
            .where(and(
              eq(spaces.org_id, currentUser.org_id),
              eq(spaces.type, 'public'),
              eq(spaces.is_archived, false),
            ));
          spaceIdsToJoin = publicSpaces.map((s) => s.id);
        }

        for (const spaceId of spaceIdsToJoin) {
          await tx
            .insert(spaceMembers)
            .values({ space_id: spaceId, user_id: agentUser!.id })
            .onConflictDoNothing();
        }

        // 4. Create agent_employees record with explicit initial access_policy
        // (Private by default) persisted atomically inside the transaction.
        const initialHeartbeatOverrides = buildInitialEmployeeHeartbeatOverrides({
          access_preset: data.access_preset,
          access_policy: data.access_policy,
          handle_aliases: data.handle_aliases,
        });

        const [employee] = await tx
          .insert(agentEmployees)
          .values({
            org_id: currentUser.org_id,
            user_id: agentUser!.id,
            name: data.name,
            slug,
            role: data.role,
            runtime_kind: data.runtime_kind || 'custom_mcp',
            job_title: data.job_title?.trim() || null,
            wake_mode: data.wake_mode,
            avatar_url: data.avatar_url || null,
            system_prompt: data.system_prompt,
            expertise_description: data.expertise_description || null,
            connection_notes: data.connection_notes?.trim() || null,
            mcp_connection_ids: data.mcp_connection_ids ?? null,
            disabled_tools: data.disabled_tools ?? null,
            space_ids: spaceIdsToJoin.length > 0 ? spaceIdsToJoin : null,
            project_ids: data.project_ids ?? null,
            trust_level: data.trust_level,
            max_daily_actions: data.max_daily_actions,
            is_byoa: true,
            byoa_model_info: data.byoa_model_info || null,
            heartbeat_enabled: data.heartbeat_enabled,
            heartbeat_interval_min: data.heartbeat_interval_min,
            heartbeat_config: data.heartbeat_config || null,
            heartbeat_overrides: isOwnAgent(data.runtime_kind) && data.heartbeat_enabled
              ? heartbeatSettings(initialHeartbeatOverrides, currentUser.id) : initialHeartbeatOverrides,
            created_by: currentUser.id,
          })
          .returning();

        // Update the user record with the agent_employee_id back-reference
        await tx
          .update(users)
          .set({ agent_employee_id: employee!.id })
          .where(eq(users.id, agentUser!.id));
        return { agentUser: agentUser!, employee: employee! };
      });
    } catch (err) {
      if (err instanceof SettingRefused) return c.json({ error: err.message, code: 'VALIDATION_ERROR' }, 400);
      throw err;
    }
    if (!created) return managementRefused(c, NAME_TAKEN);
    const { agentUser, employee } = created;

    await installRequiredWorkspaceSkill(employee!.id);

    // 5. Always auto-generate the API key. Every agent in v1 is BYOA —
    // the token works against the standard MCP endpoint (/api/mcp/v1, auth
    // via agent_employees.mcp_token_hash). It is also stored in api_keys for
    // the old /mcp address, which is switched off (routes/mcp-retired.ts).
    //
    // The new agent's membership is already committed, so someone could
    // have promoted it since: its first keys go through the choke point too
    // (lib/agent-management.ts). If it is now owner-only, the agent stays
    // created without keys and the owner issues them.
    const firstKeys = await manageAgent({ userId: currentUser.id, changes: { createKeys: true }, orgId: currentUser.org_id, requiresOwner: true }, employee!.id, async (tx) => ({
      issuedMcpToken: await issueMcpToken({
        executor: tx,
        orgId: currentUser.org_id,
        employeeId: employee!.id,
        employeeName: data.name,
        createdBy: currentUser.id,
        appScopes: data.mcp_app_scopes,
        resourceScopes: data.mcp_resource_scopes,
      }),
      channelToken: await issueAgentChannelToken({
        executor: tx,
        orgId: currentUser.org_id,
        employeeId: employee!.id,
        employeeName: data.name,
        createdBy: currentUser.id,
        deactivateExisting: false,
      }),
    }));
    if (!firstKeys.ok) return managementRefused(c, firstKeys);
    const { issuedMcpToken, channelToken } = firstKeys.value;

    return c.json(
      {
        employee: employeeForViewer(employee!, currentUser),
        user_id: agentUser!.id,
        api_key: issuedMcpToken.raw,
        mcp_token_id: issuedMcpToken.tokenId,
        mcp_scopes: issuedMcpToken.scopes,
        canonical_mcp_url: mcpEndpointUrl(),
        channel_key: channelToken.raw,
        channel_endpoint_url: agentChannelEndpointUrl(),
      },
      201,
    );
  } catch (err) {
    if (err instanceof PersonalAgentOnly) return personalAgentRefused(c, err);
    console.error('Failed to create agent employee:');
    return c.json({ error: 'Failed to create agent employee', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ UPDATE ═══

const updateSchema = z.object({
  name: agentNameSchema.optional(),
  runtime_kind: externalRuntimeKindSchema.optional(),
  job_title: z.string().min(1).max(120).nullable().optional(),
  wake_mode: z.enum(['manual', 'polling', 'webhook', 'external_chat']).optional(),
  system_prompt: z.string().min(1).optional(),
  expertise_description: z.string().optional(),
  connection_notes: z.string().max(2000).nullable().optional(),
  avatar_url: z.string().url().nullable().optional(),
  // native_tools dropped in Task 4.12 (see createSchema note).
  mcp_connection_ids: z.array(z.string()).nullable().optional(),
  disabled_tools: z.array(z.string()).nullable().optional(),
  space_ids: z.array(z.string()).nullable().optional(),
  project_ids: z.array(z.string()).nullable().optional(),
  // trust_level is intentionally NOT part of the PUT schema — it must flow
  // through PATCH /:id which enforces owner/admin role gating. Allowing it
  // here would bypass the ConfirmDangerous gate in Settings → Agent.
  max_daily_actions: z.number().int().positive().optional(),
  byoa_model_info: z.string().nullable().optional(),
  heartbeat_enabled: z.boolean().optional(),
  heartbeat_interval_min: z.number().int().min(5).max(1440).optional(),
  heartbeat_config: z.string().nullable().optional(),
});

agentEmployeeRoutes.put('/:id', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');
    const body = await c.req.json();
    const parsed = updateSchema.safeParse(body);

    if (!parsed.success) return invalidAgentInput(c, parsed.error);

    const [existing] = await db
      .select()
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
      .limit(1);

    if (!existing) {
      return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    }

    const data = parsed.data;
    const disabledToolsError = disabledToolsSettingError(data.disabled_tools, existing);
    if (disabledToolsError) {
      return c.json({ error: disabledToolsError, code: 'VALIDATION_ERROR' }, 400);
    }
    const updates: Record<string, any> = {};

    if (data.name !== undefined) updates.name = data.name;
    if (data.runtime_kind !== undefined) updates.runtime_kind = data.runtime_kind;
    if (data.job_title !== undefined) updates.job_title = data.job_title;
    if (data.wake_mode !== undefined) updates.wake_mode = data.wake_mode;
    if (data.system_prompt !== undefined) updates.system_prompt = data.system_prompt;
    if (data.expertise_description !== undefined) updates.expertise_description = data.expertise_description;
    if (data.connection_notes !== undefined) updates.connection_notes = data.connection_notes;
    if (data.avatar_url !== undefined) updates.avatar_url = data.avatar_url;
    if (data.mcp_connection_ids !== undefined) updates.mcp_connection_ids = data.mcp_connection_ids;
    if (data.disabled_tools !== undefined) updates.disabled_tools = data.disabled_tools;
    if (data.space_ids !== undefined) updates.space_ids = data.space_ids;
    if (data.project_ids !== undefined) updates.project_ids = data.project_ids;
    // trust_level intentionally omitted here — see schema comment. Callers
    // must use PATCH /:id for trust changes (owner/admin only).
    if (data.max_daily_actions !== undefined) updates.max_daily_actions = data.max_daily_actions;
    if (data.byoa_model_info !== undefined) updates.byoa_model_info = data.byoa_model_info;
    if (data.heartbeat_enabled !== undefined) updates.heartbeat_enabled = data.heartbeat_enabled;
    if (data.heartbeat_interval_min !== undefined) updates.heartbeat_interval_min = data.heartbeat_interval_min;
    if (data.heartbeat_config !== undefined) updates.heartbeat_config = data.heartbeat_config;

    if (Object.keys(updates).length === 0) {
      return c.json(employeeForViewer(existing, user));
    }

    let managed: Awaited<ReturnType<typeof manageAgent<typeof agentEmployees.$inferSelect | undefined>>>;
    try {
      managed = await manageAgent({ userId: user.id, changes: updates, orgId: user.org_id, requiresOwner: false }, id, async (tx, agent) => {
        const personal = agent.personal || isOwnAgent(data.runtime_kind);
        const editsSchedule = data.heartbeat_interval_min !== undefined || data.heartbeat_config !== undefined;
        const savesHeartbeat = editsSchedule || data.heartbeat_enabled !== undefined;
        if (agent.ownerLeft || data.runtime_kind !== undefined || savesHeartbeat || (personal && data.system_prompt !== undefined)) {
          // Serialize both directions of a runtime change with sharing and token rotation.
          const [current] = await tx.select().from(agentEmployees)
            .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
            .for('no key update');
          if (!current) return undefined;
          const changesInstructions =
            (data.system_prompt !== undefined && data.system_prompt !== current.system_prompt) ||
            (data.heartbeat_config !== undefined && data.heartbeat_config !== current.heartbeat_config) ||
            (data.heartbeat_enabled && !current.heartbeat_enabled);
          // Only an owner's explicit save authorizes a legacy schedule. A
          // manager sending unchanged settings must not validate it for them.
          if (savesHeartbeat && (!personal || agent.ownedByActor || data.heartbeat_enabled === false)) {
            updates.heartbeat_overrides = heartbeatSettings(current.heartbeat_overrides,
              personal && (data.heartbeat_enabled ?? current.heartbeat_enabled) ? user.id : null);
          }
          if (data.runtime_kind !== undefined && data.runtime_kind !== current.runtime_kind) {
            if (isOwnAgent(current.runtime_kind) && !isOwnAgent(data.runtime_kind)) {
              throw new PersonalAgentOnly(current, agent.ownerLeft);
            }
            checkPersonalAccess({ ...current, runtime_kind: data.runtime_kind }, readAgentAccessPolicy(current), agent.ownerLeft);
          }
          if (agent.ownerLeft) {
            const adds = (next: string[] | null | undefined, previous: string[] | null) =>
              next?.some(value => !previous?.includes(value));
            if (changesInstructions ||
              (data.wake_mode !== undefined && data.wake_mode !== 'manual' && data.wake_mode !== current.wake_mode) ||
              (data.max_daily_actions !== undefined && data.max_daily_actions > current.max_daily_actions) ||
              (data.heartbeat_interval_min !== undefined && data.heartbeat_interval_min < current.heartbeat_interval_min) ||
              adds(data.space_ids, current.space_ids) ||
              (current.space_ids?.length && data.space_ids !== undefined && !data.space_ids?.length) ||
              adds(data.mcp_connection_ids, current.mcp_connection_ids) ||
              (current.project_ids?.length && data.project_ids !== undefined &&
                (!data.project_ids?.length || adds(data.project_ids, current.project_ids))) ||
              (data.disabled_tools !== undefined && adds(current.disabled_tools, data.disabled_tools ?? null))) {
              requireCurrentOwner(agent);
            }
          }
        }
        // The references are checked on the same transaction as the write.
        const invalidReference = await validateAgentTenantReferences({
          orgId: user.org_id,
          actorUserId: user.id,
          spaceIds: data.space_ids,
          projectIds: data.project_ids,
          mcpConnectionIds: data.mcp_connection_ids,
          executor: tx,
        });
        if (invalidReference) throw new SettingRefused(invalidReference);
        const [row] = await tx
          .update(agentEmployees)
          .set(updates)
          .where(eq(agentEmployees.id, id))
          .returning();
        // A "Post messages only" employee joins the channels newly listed for
        // it (each one checked above), so a listed private channel works. No
        // membership is ever removed here; leaving the list is enough to stop
        // its posts there.
        if (row && isPostMessagesOnly(row.disabled_tools) && data.space_ids) {
          for (const spaceId of new Set(data.space_ids)) {
            await tx.insert(spaceMembers).values({ space_id: spaceId, user_id: row.user_id }).onConflictDoNothing();
          }
        }
        if (row && data.project_ids !== undefined) await endWaitingCheckIns(tx, user.org_id, id);
        if (row && data.name !== undefined) await syncAgentAccountName(tx, row, agent.ownerLeft);
        if (row && data.job_title !== undefined) {
          await tx.update(users).set({ title: data.job_title ?? roleToTitle(row.role) }).where(eq(users.id, row.user_id));
        }
        return row;
      });
    } catch (err) {
      if (err instanceof SettingRefused) return c.json({ error: err.message, code: 'VALIDATION_ERROR' }, 400);
      throw err;
    }
    if (!managed.ok) return managementRefused(c, managed);
    if (data.project_ids !== undefined) {
      invalidatePlatformContextCacheFor(id);
    }
    // What waited for a higher limit goes out now, and the lines under those questions say so.
    if (data.name !== undefined || data.max_daily_actions !== undefined) await refreshDeliveryLines(user.org_id, { employeeId: id });
    return c.json(employeeForViewer(managed.value!, user));
  } catch (err) {
    if (err instanceof PersonalAgentOnly) return personalAgentRefused(c, err);
    console.error('Failed to update agent employee:');
    return c.json({ error: 'Failed to update agent employee', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ PATCH (Phase 10 — targeted field updates, gated by role) ═══

const patchSchema = z.object({
  trust_level: z.enum(['conservative', 'standard', 'autonomous']).optional(),
  /**
   * Task 8.3 — per-employee heartbeat cadence override. Persisted into
   * `agent_employees.heartbeat_interval_min` so the existing SQL due-filter
   * picks it up, AND mirrored into `heartbeat_overrides.cadence_minutes`
   * so the prompt + scheduler read the same source of truth.
   * Range: 5min .. 1440min. Admin-only.
   */
  heartbeat_cadence_minutes: z.number().int().min(5).max(1440).optional(),
  /**
   * Task 8.5 — "mark healthy" action. When true, clears the `unhealthy`
   * flag + `unhealthy_reason`. Owner/admin only. Exposed on the same
   * endpoint because it is the same audit surface (targeted role-gated
   * flips) as trust_level.
   */
  mark_healthy: z.boolean().optional(),
  /**
   * Block 0.3 — editable identity / behavior fields for the "edit agent"
   * flow. Deft-side config only. The agent's own markdown files (SOUL.md
   * etc.) live in the operator's BYOA runtime and are edited there.
   */
  name: agentNameSchema.optional(),
  avatar_url: z.string().url().nullable().optional(),
  starter_prompts: z.array(z.string().min(1).max(500)).max(6).optional(),
  expertise_description: z.string().max(500).nullable().optional(),
  max_daily_actions: z.number().int().min(1).max(1000).optional(),
  heartbeat_enabled: z.boolean().optional(),
});
/** The settings that only PUT stores. PATCH refuses them, so that nobody takes them for saved. */
const PUT_ONLY = Object.keys(updateSchema.shape).filter((name) => !(name in patchSchema.shape));

/** A check-in that waits lists tasks of the projects of before. The next one is made with those of now. */
async function endWaitingCheckIns(tx: Pick<typeof db, 'update'>, orgId: string, employeeId: string) {
  await tx.update(agentActions).set({ approval_status: 'expired', updated_at: new Date() }).where(and(eq(agentActions.org_id, orgId),
    eq(agentActions.agent_employee_id, employeeId), eq(agentActions.action, 'heartbeat_tick'), eq(agentActions.approval_status, 'pending')));
}

async function getOrgRole(userId: string, orgId: string): Promise<string | null> {
  const [m] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(and(
      eq(orgMembers.user_id, userId),
      eq(orgMembers.org_id, orgId),
      eq(orgMembers.is_active, true),
    ))
    .limit(1);
  return m?.role ?? null;
}

/**
 * May this person change an agent's settings? An owner or admin: yes. The
 * person who created it, while an active member and not a guest: what it is
 * called and says about itself, not the rest (`adminOnly`). Anyone else: no,
 * and someone who may not see the agent gets the answer for one that does not
 * exist. Returns the refusal, or null. With `lock` the person's own
 * membership stays as it is until the caller's transaction ends.
 */
async function agentSettingsRefusal(
  reader: Pick<typeof db, 'select'>, person: { id: string; org_id: string }, employeeId: string,
  { adminOnly, lock = false }: { adminOnly: boolean; lock?: boolean },
): Promise<AgentManagementRefusal | null> {
  const membership = reader.select({ role: orgMembers.role }).from(orgMembers).where(and(
    eq(orgMembers.user_id, person.id), eq(orgMembers.org_id, person.org_id), eq(orgMembers.is_active, true),
  )).limit(1);
  const [member] = await (lock ? membership.for('share') : membership);
  if (member?.role === 'owner' || member?.role === 'admin') return null;
  const viewer = { orgId: person.org_id, userId: person.id, guest: isGuestRole(member?.role) };
  const [agent] = await reader.select({ ownerId: currentEmployeeOwnerSql(person.org_id) }).from(agentEmployees).where(and(
    eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, person.org_id), agentToldSql(viewer),
  )).limit(1);
  if (!agent) return { status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' };
  if (!adminOnly && !viewer.guest && agent.ownerId === person.id) return null;
  return {
    status: 403, code: 'FORBIDDEN',
    error: adminOnly ? 'Only owners and admins can change this setting' : 'Only owners, admins or the person who created this agent can change it',
  };
}

/** What the settings pages of an agent that somebody removed are told, so they can say it. */
const REMOVED_AGENT = { error: 'This agent was removed from Deft.', code: 'AGENT_REMOVED' };

async function requireOwnerOrAdmin(c: Context): Promise<Response | null> {
  const user = c.get('user') as { id: string; org_id: string };
  const role = await getOrgRole(user.id, user.org_id);
  if (role === 'owner' || role === 'admin') return null;
  return c.json(
    {
      error: 'Only owners or admins can manage agent employees and runtime diagnostics',
      code: 'FORBIDDEN',
    },
    403,
  );
}

/** A refusal of a setting raised inside the transaction that writes it. */
class SettingRefused extends Error {}
class PersonalProgramRunning extends Error {}
class PersonalAgentOnly extends Error {
  readonly ownerId: string | null;
  readonly plan: string;
  constructor(employee: AgentAccessEmployeeShape, ownerLeft: boolean) {
    super('This agent answers only its owner.');
    this.ownerId = currentAgentOwnerId(employee, ownerLeft);
    this.plan = employee.runtime_kind === 'claude_code' ? 'Claude' : 'ChatGPT';
  }
}

function sharesAgent(policy: AgentAccessPolicy) {
  return policy.preset !== 'private' || !!policy.allowed_user_ids?.length || !!policy.allowed_team_ids?.length;
}

function checkPersonalAccess(employee: AgentAccessEmployeeShape, policy: AgentAccessPolicy, ownerLeft = false) {
  if (isOwnAgent(employee.runtime_kind) && sharesAgent(policy)) throw new PersonalAgentOnly(employee, ownerLeft);
}

async function personalAgentRefused(c: Context, { ownerId, plan }: PersonalAgentOnly) {
  const user = c.get('user');
  const names = ownerId && ownerId !== user.id
    ? await agentOwnerNames(await peopleViewer(user.org_id, user.id), user.org_id, [{ created_by: ownerId }]) : null;
  const owner = names?.get(ownerId ?? '') ?? 'its owner';
  const error = ownerId === user.id
    ? `Only you can use it, because it runs on your own ${plan} plan.`
    : `Only ${owner} can use it, because it runs on ${owner}’s own ${plan} plan.`;
  return c.json({ error, code: 'PERSONAL_PROGRAM_OWNER_ONLY' }, 409);
}

/**
 * The `disabled_tools` entries the server accepts: tool names, plus Deft's one
 * own setting, the "Post messages only" marker (lib/agent-posting-only.ts),
 * which is refused on Defty's own row.
 */
function disabledToolsSettingError(
  disabledTools: string[] | null | undefined,
  existing?: { slug: string; runtime_kind: string | null },
): string | null {
  if (unknownReservedDisabledTool(disabledTools)) {
    return `disabled_tools entries starting with "deft:" are reserved; only "${POST_MESSAGES_ONLY_MARKER}" is accepted`;
  }
  if (existing && isPostMessagesOnly(disabledTools)
    && (isReservedDeftyEmployeeSlug(existing.slug) || isReservedDeftyRuntimeKind(existing.runtime_kind ?? ''))) {
    return 'Defty cannot be set to post messages only';
  }
  return null;
}

const SPACE_REFERENCE_ERROR = 'Every space_id must be an active public channel, or a private channel you are a member of, in this organization';

/**
 * Checks the references an employee's settings name. A space must be an
 * active public or private channel of this workspace (never a DM), and a
 * private one only if the acting admin is a member of it, so saving an
 * employee never joins it to a room its admin can't see. Pass the
 * transaction that writes the settings as `executor`.
 */
/**
 * The ids, among the given ones, of channels this person may list for an
 * employee: active public channels of the workspace, and its active private
 * channels the person is a member of. DMs and archived channels never count.
 */
async function listableChannelIds(
  executor: Pick<typeof db, 'select'>,
  orgId: string,
  actorUserId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Set();
  const rows = await executor
    .select({ id: spaces.id, type: spaces.type })
    .from(spaces)
    .where(and(
      eq(spaces.org_id, orgId),
      eq(spaces.is_archived, false),
      inArray(spaces.id, unique),
      inArray(spaces.type, ['public', 'private']),
    ));
  const privateIds = rows.filter((row) => row.type === 'private').map((row) => row.id);
  const actorPrivate = privateIds.length === 0 ? [] : await executor
    .select({ space_id: spaceMembers.space_id })
    .from(spaceMembers)
    .where(and(
      eq(spaceMembers.user_id, actorUserId),
      inArray(spaceMembers.space_id, privateIds),
    ));
  const actorPrivateIds = new Set(actorPrivate.map((row) => row.space_id));
  return new Set(rows.filter((row) => row.type === 'public' || actorPrivateIds.has(row.id)).map((row) => row.id));
}

async function validateAgentTenantReferences(params: {
  orgId: string;
  actorUserId: string;
  spaceIds?: string[] | null;
  projectIds?: string[] | null;
  mcpConnectionIds?: string[] | null;
  executor?: Pick<typeof db, 'select'>;
}): Promise<string | null> {
  const executor = params.executor ?? db;
  const spaceIds = [...new Set(params.spaceIds ?? [])];
  if (spaceIds.length > 0) {
    const allowed = await listableChannelIds(executor, params.orgId, params.actorUserId, spaceIds);
    if (allowed.size !== spaceIds.length) return SPACE_REFERENCE_ERROR;
  }

  const projectIds = [...new Set(params.projectIds ?? [])];
  if (projectIds.length > 0) {
    const rows = await executor
      .select({ id: projects.id })
      .from(projects)
      .where(and(
        eq(projects.org_id, params.orgId),
        eq(projects.is_archived, false),
        eq(projects.is_deleted, false),
        inArray(projects.id, projectIds),
      ));
    if (rows.length !== projectIds.length) return 'Every project_id must reference an active project in this organization';
  }

  const mcpConnectionIds = [...new Set(params.mcpConnectionIds ?? [])];
  if (mcpConnectionIds.length > 0) {
    const rows = await executor
      .select({ id: mcpConnections.id })
      .from(mcpConnections)
      .where(and(
        eq(mcpConnections.org_id, params.orgId),
        eq(mcpConnections.is_active, true),
        inArray(mcpConnections.id, mcpConnectionIds),
      ));
    if (rows.length !== mcpConnectionIds.length) return 'Every mcp_connection_id must reference an active connection in this organization';
  }

  return null;
}

agentEmployeeRoutes.patch('/:id', async (c) => {
  try {
    const user = c.get('user');
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const parsed = patchSchema.safeParse(body);
    if (!parsed.success) return invalidAgentInput(c, parsed.error);
    const notHere = PUT_ONLY.filter((name) => Object.hasOwn(body, name));
    if (notHere.length) return c.json({ error: `PATCH does not change ${notHere.join(', ')}. Send it with PUT.`, code: 'VALIDATION_ERROR' }, 400);

    const [existing] = await db
      .select()
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
      .limit(1);
    if (!existing) {
      return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    }

    // What the agent may do, how often it wakes and whether it runs belong to
    // owners and admins; its creator may change the rest. Decided again under
    // the lock below.
    const adminOnly =
      parsed.data.trust_level !== undefined ||
      parsed.data.max_daily_actions !== undefined ||
      parsed.data.heartbeat_cadence_minutes !== undefined ||
      parsed.data.heartbeat_enabled !== undefined ||
      parsed.data.mark_healthy === true;
    const refusal = await agentSettingsRefusal(db, user, id, { adminOnly });
    if (refusal) return managementRefused(c, refusal);

    const updates: Record<string, any> = {};
    if (parsed.data.trust_level !== undefined) updates.trust_level = parsed.data.trust_level;

    // Task 8.3 — cadence override. Write both the top-level column (so the
    // heartbeat due-filter SQL picks it up) AND mirror into the overrides
    // blob (merged inside manageAgent on the locked row so concurrent
    // heartbeat_overrides updates such as access-preset are never clobbered).
    if (parsed.data.heartbeat_cadence_minutes !== undefined) {
      updates.heartbeat_interval_min = parsed.data.heartbeat_cadence_minutes;
    }

    // Block 0.3 — identity + behavior fields.
    if (parsed.data.name !== undefined) updates.name = parsed.data.name;
    if (parsed.data.avatar_url !== undefined) updates.avatar_url = parsed.data.avatar_url;
    if (parsed.data.starter_prompts !== undefined) updates.starter_prompts = parsed.data.starter_prompts;
    if (parsed.data.expertise_description !== undefined) updates.expertise_description = parsed.data.expertise_description;
    if (parsed.data.max_daily_actions !== undefined) updates.max_daily_actions = parsed.data.max_daily_actions;
    if (parsed.data.heartbeat_enabled !== undefined) updates.heartbeat_enabled = parsed.data.heartbeat_enabled;

    const managed = await changeAgentState({
      userId: user.id, changes: updates, orgId: user.org_id, memberAccess: adminOnly ? undefined : 'creator',
    }, id, parsed.data.mark_healthy ? 'healthy' : undefined, async (tx, agent) => {
      const refused = await agentSettingsRefusal(tx, user, id, { adminOnly, lock: true });
      if (refused) refuseAgentManagement(refused);
      if (agent.ownerLeft) {
        const [current] = await tx.select().from(agentEmployees)
          .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)));
        if (!current) return refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
        const rank = { conservative: 0, standard: 1, autonomous: 2 };
        const next = parsed.data;
        if ((next.heartbeat_enabled && !current.heartbeat_enabled) ||
          (next.heartbeat_cadence_minutes !== undefined && next.heartbeat_cadence_minutes < current.heartbeat_interval_min) ||
          (next.trust_level && rank[next.trust_level] > rank[current.trust_level]) ||
          (next.max_daily_actions !== undefined && next.max_daily_actions > current.max_daily_actions)) requireCurrentOwner(agent);
      }
      const txUpdates: Record<string, any> = { ...updates };
      if (parsed.data.heartbeat_cadence_minutes !== undefined || parsed.data.heartbeat_enabled !== undefined) {
        const [current] = await tx
          .select({ heartbeat_overrides: agentEmployees.heartbeat_overrides, heartbeat_enabled: agentEmployees.heartbeat_enabled })
          .from(agentEmployees)
          .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
          .limit(1);
        const settings = heartbeatSettings(current?.heartbeat_overrides,
          agent.personal && (parsed.data.heartbeat_enabled ?? current?.heartbeat_enabled) ? user.id : null);
        if (parsed.data.heartbeat_cadence_minutes !== undefined) settings.cadence_minutes = parsed.data.heartbeat_cadence_minutes;
        txUpdates.heartbeat_overrides = settings;
      }
      return txUpdates;
    });
    if (!managed.ok) return managementRefused(c, managed);
    const updated = managed.value;

    // Task 8.3 — kick the scheduler so the new cadence takes effect on
    // the next tick. Best-effort — if the cron is already pending this
    // is a no-op.
    if (parsed.data.heartbeat_cadence_minutes !== undefined) {
      try {
        const { rescheduleHeartbeat } = await import('../lib/job-scheduler.js');
        await rescheduleHeartbeat();
      } catch (err) {
        console.warn('[agent-employees] rescheduleHeartbeat failed:');
      }
    }

    return c.json(employeeForViewer(updated, user));
  } catch (err) {
    console.error('Failed to patch agent employee:');
    return c.json({ error: 'Failed to update', code: 'INTERNAL_ERROR' }, 500);
  }
});

agentEmployeeRoutes.post('/:id/action-budget/reset', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const employeeId = c.req.param('id');
    const now = new Date();
    const managedReset = await manageAgent({ userId: user.id, changes: { resetBudget: true }, orgId: user.org_id, requiresOwner: true }, employeeId, async (tx) => {
      const [employee] = await tx.select({
        id: agentEmployees.id,
        daily_action_count: currentDailyUsage.daily_action_count,
        max_daily_actions: agentEmployees.max_daily_actions,
      }).from(agentEmployees).where(and(
        eq(agentEmployees.id, employeeId),
        eq(agentEmployees.org_id, user.org_id),
        eq(agentEmployees.is_deleted, false),
      )).limit(1).for('update');
      if (!employee) return null;
      if (employee.daily_action_count === 0) {
        return { employee, actionId: null, previousCount: 0 };
      }

      await tx.update(agentEmployees).set({
        daily_action_count: 0,
        daily_action_reset_at: sql`clock_timestamp() AT TIME ZONE 'UTC'`,
        updated_at: now,
      }).where(and(
        eq(agentEmployees.id, employeeId),
        eq(agentEmployees.org_id, user.org_id),
      ));
      const result = {
        previous_count: employee.daily_action_count,
        daily_action_count: 0,
        max_daily_actions: employee.max_daily_actions,
      };
      const [action] = await tx.insert(agentActions).values({
        org_id: user.org_id,
        user_id: user.id,
        agent_employee_id: employeeId,
        source: 'user',
        action: 'action_budget_reset',
        params: { previous_count: employee.daily_action_count },
        approval_tier: 'full',
        approval_status: 'approved',
        approved_at: now,
        executed_at: now,
        result,
      }).returning({ id: agentActions.id });
      return {
        employee: { ...employee, daily_action_count: 0 },
        actionId: action!.id,
        previousCount: employee.daily_action_count,
      };
    });
    if (!managedReset.ok) return managementRefused(c, managedReset);
    const reset = managedReset.value;

    if (!reset) {
      return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    }
    if (reset.actionId) {
      await generateReceipt({
        actionId: reset.actionId,
        orgId: user.org_id,
        employeeId,
        proposer: 'user',
        proposerId: user.id,
        approverId: user.id,
        decision: 'approved',
        actionName: 'action_budget_reset',
        actionParams: { previous_count: reset.previousCount },
        resultJson: {
          daily_action_count: 0,
          max_daily_actions: reset.employee.max_daily_actions,
        },
      });
    }
    await refreshDeliveryLines(user.org_id, employeeId);

    return c.json({
      ok: true,
      daily_action_count: 0,
      max_daily_actions: reset.employee.max_daily_actions,
      action_id: reset.actionId,
    });
  } catch (err) {
    console.error('Failed to reset agent action budget:');
    return c.json({ error: 'Failed to reset action budget', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ REASSIGN TRIGGER (Task 4.15) ═══
//
// When `ensureSkillInstalled` returns `requires_user_decision` because a
// skill's `agent_config.triggers` collides with a trigger already claimed by
// a different employee in the org, the frontend surfaces a prompt:
// "Alex PM currently owns cron:standup. Reassign to Riya?"
//
// On confirmation the UI calls this endpoint with `{trigger_kind, skill_id}`
// and `:id` set to the NEW employee. We:
//   1. Require the caller has owner/admin on the org.
//   2. Remove the trigger kind from every other active employee's
//      `trigger_subscriptions` array in the same org.
//   3. Install the skill on the target employee (bundled/org skills only —
//      marketplace requires the separate approval path and would have been
//      caught earlier).
//   4. Append the trigger kind to the target's `trigger_subscriptions` (via
//      the skill's agent_config.triggers — which unions at read time).
//
// The transaction keeps the array mutations + the junction insert consistent
// so we don't end up with a trigger orphaned mid-reassign.
const reassignTriggerSchema = z.object({
  trigger_kind: z.string().min(1),
  skill_id: z.string().min(1),
});

agentEmployeeRoutes.post('/:id/reassign-trigger', async (c) => {
  try {
    const user = c.get('user');
    const targetEmployeeId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const parsed = reassignTriggerSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() },
        400,
      );
    }

    const { trigger_kind, skill_id } = parsed.data;

    // 1. Admin/owner gate — reassignment rewrites another agent's claims.
    const role = await getOrgRole(user.id, user.org_id);
    if (role !== 'owner' && role !== 'admin') {
      return c.json(
        { error: 'Only owners or admins can reassign triggers', code: 'FORBIDDEN' },
        403,
      );
    }

    // 2. Load + org-scope the target employee.
    const [target] = await db
      .select()
      .from(agentEmployees)
      .where(
        and(eq(agentEmployees.id, targetEmployeeId), eq(agentEmployees.org_id, user.org_id)),
      )
      .limit(1);
    if (!target) {
      return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    }

    // Only install skills whose instructions this workspace can manage, or a global bundle.
    const [skill] = await db
      .select()
      .from(skills)
      .where(and(eq(skills.id, skill_id), eq(skills.is_deleted, false),
        or(eq(skills.org_id, user.org_id), and(isNull(skills.org_id), inArray(skills.source, ['bundled', 'marketplace'])))))
      .limit(1);
    if (!skill) {
      return c.json({ error: 'Skill not found', code: 'NOT_FOUND' }, 404);
    }
    if (skill.source === 'marketplace') {
      return c.json(
        {
          error: 'Marketplace skills require a separate approval flow',
          code: 'MARKETPLACE_REQUIRES_APPROVAL',
        },
        400,
      );
    }

    const agentConfig = (skill.agent_config ?? {}) as SkillAgentConfig;
    const skillTriggers = agentConfig.triggers ?? [];
    if (!skillTriggers.includes(trigger_kind)) {
      return c.json(
        {
          error: `Skill does not declare trigger "${trigger_kind}"`,
          code: 'TRIGGER_NOT_IN_SKILL',
        },
        400,
      );
    }

    // 4. Reassign in a transaction: strip trigger_kind from every other
    //    active employee in this org, install skill on target, and union
    //    any remaining skill triggers into the target's inline column.
    const actor = { userId: user.id, changes: { trigger_subscriptions: trigger_kind }, orgId: user.org_id, startsWorkFor: targetEmployeeId };
    // Taking the trigger from a peer manages that peer too. Every agent
    // involved is locked and decided in one id-ordered pass (manageAgents),
    // so two reassignments with different targets cannot deadlock.
    const holders = async (reader: Pick<typeof db, 'select'>) => (await reader
      .select({
        id: agentEmployees.id,
        trigger_subscriptions: agentEmployees.trigger_subscriptions,
      })
      .from(agentEmployees)
      .where(
        and(
          eq(agentEmployees.org_id, user.org_id),
          eq(agentEmployees.is_active, true),
        ),
      ))
      .filter((peer) => peer.id !== targetEmployeeId && (peer.trigger_subscriptions ?? []).includes(trigger_kind));
    // A peer that took the trigger after this read makes the operation retry
    // with the larger set (AgentSetGrew), so locks are always taken in order.
    let expectedLosers = (await holders(db)).map((peer) => peer.id);
    for (let attempt = 1; ; attempt += 1) {
      try {
        const managedTarget = await manageAgents(actor, [targetEmployeeId, ...expectedLosers], async (tx, agents) => {
          const target = agents.find(agent => agent.employeeId === targetEmployeeId)!;
          // Strip the trigger from peers (inline column only — skill-owned
          // triggers would require uninstalling the skill, which is a separate
          // user flow), as they stand under the locks.
          const losing = (await holders(tx)).sort((a, b) => a.id.localeCompare(b.id));
          const unexpected = losing.filter((peer) => !expectedLosers.includes(peer.id)).map((peer) => peer.id);
          if (unexpected.length > 0) throw new AgentSetGrew([...expectedLosers, ...unexpected]);
          for (const peer of losing) {
            const claims = peer.trigger_subscriptions ?? [];
            const next = claims.filter((t) => t !== trigger_kind);
            await tx
              .update(agentEmployees)
              .set({
                trigger_subscriptions: next.length > 0 ? next : null,
                heartbeat_overrides: sql`${agentEmployees.heartbeat_overrides} #- array['trigger_owners', ${trigger_kind}]::text[]`,
              })
              .where(eq(agentEmployees.id, peer.id));
          }

          // Install skill on target (idempotent).
          await tx
            .insert(agentEmployeeSkills)
            .values({
              agent_employee_id: targetEmployeeId,
              skill_id: skill_id,
              installed_version: skill.version,
            })
            .onConflictDoNothing();

          // Merge skill.agent_config.triggers into the target's inline
          // `trigger_subscriptions` (set union). Read-time dedup already
          // collapses any overlap between the inline column and installed
          // skills, but writing through to the inline column keeps the
          // existing `= ANY(trigger_subscriptions)` cron dispatchers working
          // without needing them to consult skill config.
          const [current] = await tx.select({ trigger_subscriptions: agentEmployees.trigger_subscriptions })
            .from(agentEmployees).where(eq(agentEmployees.id, targetEmployeeId)).limit(1);
          const existingClaims = current?.trigger_subscriptions ?? [];
          // Installing a skill is not consent to send all of its work to a
          // personal program. Remember who explicitly chose this one kind.
          const additions = target.personal ? [trigger_kind] : skillTriggers;
          const mergedClaims = Array.from(new Set([...existingClaims, ...additions]));

          // capability_packs column was dropped (PR 4 C); pack membership is now
          // derived at runtime from installed skills' agent_config.capability_packs.
          const [updated] = await tx
            .update(agentEmployees)
            .set({
              trigger_subscriptions: mergedClaims,
              ...(target.personal && {
                heartbeat_overrides: sql`jsonb_set(coalesce(${agentEmployees.heartbeat_overrides}, '{}'::jsonb),
                  '{trigger_owners}', coalesce(${agentEmployees.heartbeat_overrides}->'trigger_owners', '{}'::jsonb)
                    || ${JSON.stringify({ [trigger_kind]: user.id })}::jsonb)`,
              }),
            })
            .where(eq(agentEmployees.id, targetEmployeeId))
            .returning();

          return updated!;
        });
        if (!managedTarget.ok) return managementRefused(c, managedTarget);
        const updatedTarget = managedTarget.value;

        return c.json({
          employee: employeeForViewer(updatedTarget, user),
          reassigned_trigger: trigger_kind,
          skill_id,
        });
      } catch (err) {
        if (!(err instanceof AgentSetGrew) || attempt >= 3) throw err;
        expectedLosers = err.employeeIds;
      }
    }
  } catch (err) {
    console.error('Failed to reassign trigger:');
    return c.json({ error: 'Failed to reassign trigger', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ DELETE (soft) ═══

/** A member deletes only their own personal agent, and not to get around an owner's or admin's pause. */
async function requireOwnRemoval(tx: AgentManagementTx, orgId: string, agent: ManagedAgent) {
  const own = agent.ownedByActor ? await findPersonalAgent(orgId, agent.employeeId, tx) : null;
  if (!own) return refuseAgentManagement({ status: 403, error: 'Only owners or admins can delete an employee', code: 'FORBIDDEN' });
  if (isPausedByAdmin(own.overrides)) return refuseAgentManagement({ status: 403, error: PAUSED_BY_ADMIN_MESSAGE, code: 'FORBIDDEN' });
}

agentEmployeeRoutes.delete('/:id', async (c) => {
  try {
    const user = c.get('user');
    const id = c.req.param('id');

    // Phase 10 — Settings page gates this behind ConfirmDangerous (user
    // types the slug). owner/admin only on the destructive path.
    if (!(await mayChangeState(user, id))) {
      return c.json(
        { error: 'Only owners or admins can delete an employee', code: 'FORBIDDEN' },
        403,
      );
    }

    const [existing] = await db
      .select()
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
      .limit(1);

    if (!existing) {
      return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    }

    // Soft-delete: is_deleted=true + deleted_at. List endpoints filter
    // is_deleted=false so the row disappears from the UI. The shadow user
    // is flipped out of is_agent so cross-references don't spuriously
    // render it as a real employee.
    // The agent's membership ends on the membership locked path
    // (lib/membership-guard.ts), under the choke point's locks.
    let stoppedSchedules: StoppedSchedule[] = [];
    const managed = await manageAgent({ userId: user.id, changes: { deleteAgent: true }, orgId: user.org_id, requiresOwner: false, retireAccount: true, memberAccess: 'creator' }, id, async (tx, agent) => {
      if (!agent.actorIsManager) await requireOwnRemoval(tx, user.org_id, agent);
      if (!agent.userId) return refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
      stoppedSchedules = await stopSchedulesInTx(tx, user.org_id, 'agent_gone', { employeeIds: [id] });
      // A clone shares its source's user (POST /:id/clone). While another
      // employee still names that user, the user stays in the workspace and
      // keeps its personal drive: only this employee goes. manageAgent holds
      // the user's account row, so two such deletions (and a sibling's pause
      // or resume) run one after the other and each sees the last.
      //
      // The shared user's access follows the employee users.agent_employee_id
      // names (lib/document-access.ts). When that is the one going, the user
      // is repointed to a surviving sibling, an active one first, then the
      // oldest, so the user and its drive stay reachable. An active heir
      // loses nothing; a paused one means no access until it is resumed, an
      // access loss without a freeze. The pointer's other readers follow the
      // same employee: the locked eligibility check (lib/drives.ts) and the
      // dispatch of tasks assigned to the user (lib/dispatch-agent-task.ts).
      const [heir] = await tx.select({ id: agentEmployees.id, is_active: agentEmployees.is_active }).from(agentEmployees)
        .where(and(
          eq(agentEmployees.org_id, user.org_id), eq(agentEmployees.user_id, agent.userId), eq(agentEmployees.is_deleted, false),
          sql`${agentEmployees.id} <> ${id}`,
        ))
        .orderBy(desc(agentEmployees.is_active), asc(agentEmployees.created_at), asc(agentEmployees.id))
        .limit(1);
      const endEmployee = async (account: string | null) => {
        const removedAt = new Date();
        await tx.select({ id: agentEmployees.id }).from(agentEmployees)
          .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id))).for('update');
        await recordOlderKeysEndedInTx(tx, { orgId: user.org_id, employeeIds: [id], at: removedAt });
        await tx
          .update(agentEmployees)
          .set({ is_active: false, is_deleted: true, deleted_at: removedAt, mcp_token_hash: null })
          .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)));
        // Every credential tied to the employee ends with it: its service API
        // keys, MCP tokens, Agent Channel tokens and webhooks. When its
        // `account` goes too, so does any key or token that holds. Its key then
        // answers 401 everywhere, like any revoked key. (Web sessions and
        // OAuth tokens need an active membership, which ends with the account.)
        await tx.update(apiKeys).set({ is_active: false, updated_at: removedAt })
          .where(and(eq(apiKeys.org_id, user.org_id), or(eq(apiKeys.agent_employee_id, id), account ? eq(apiKeys.created_by, account) : undefined), eq(apiKeys.is_active, true)));
        await tx.update(mcpTokens).set({ revoked_at: removedAt, updated_at: removedAt })
          .where(and(eq(mcpTokens.org_id, user.org_id), or(eq(mcpTokens.agent_employee_id, id), account ? eq(mcpTokens.user_id, account) : undefined), isNull(mcpTokens.revoked_at)));
        await tx.update(agentChannelTokens).set({ is_active: false, revoked_at: removedAt })
          .where(and(eq(agentChannelTokens.org_id, user.org_id), eq(agentChannelTokens.agent_employee_id, id), eq(agentChannelTokens.is_active, true)));
        await tx.update(agentWebhooks).set({ enabled: false, updated_at: removedAt })
          .where(and(eq(agentWebhooks.org_id, user.org_id), eq(agentWebhooks.agent_employee_id, id)));
      };
      if (heir) {
        await endEmployee(null);
        const [shared] = await tx.select({ agent_employee_id: users.agent_employee_id }).from(users).where(eq(users.id, agent.userId)).limit(1);
        if (shared?.agent_employee_id !== id) return [];
        await tx.update(users).set({ agent_employee_id: heir.id }).where(eq(users.id, agent.userId));
        return heir.is_active ? [] : [await accessLossInTx(tx, { orgId: user.org_id, userIds: [agent.userId] })];
      }
      const locked = await lockMembership(tx, { orgId: user.org_id, targetUserId: agent.userId });
      await recordMembershipChange(tx, { orgId: user.org_id, targetUserId: agent.userId, locked, change: { isActive: false } });
      await endEmployee(agent.userId);
      // Every personal agent starts with a direct message. One never used goes with it.
      if (agent.personalAgent) {
        await tx.update(spaces).set({ is_archived: true }).where(and(
          eq(spaces.org_id, user.org_id), eq(spaces.type, 'dm'),
          inArray(spaces.id, tx.select({ id: spaceMembers.space_id }).from(spaceMembers).where(eq(spaceMembers.user_id, agent.userId))),
          sql`not exists (select 1 from messages said where said.space_id = ${spaces.id})`,
        ));
      }
      await tx.update(users).set({ is_agent: false }).where(eq(users.id, agent.userId));
      await tx
        .update(orgMembers)
        .set({ is_active: false, updated_at: new Date() })
        .where(and(eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, agent.userId)));
      // Drives and documents (rules C3 and C5): the agent leaves the
      // workspace, through the same departure seam as a removed member, which
      // freezes its personal drive.
      return endDriveAccessOnDepartureInTx(tx, user.org_id, agent.userId, []);
    });
    if (!managed.ok) return managementRefused(c, managed);
    await refreshDeliveryLines(user.org_id, { employeeId: id });
    await tellSchedulesStopped(stoppedSchedules);
    await finishDriveLosses(managed.value);

    // Module proposals temporarily contain record values for review. Close
    // those through the module-aware terminal path before the legacy generic
    // expiry so deletion cannot strand raw values or idempotency keys.
    await terminalizePendingModuleActions({
      orgId: user.org_id,
      employeeId: id,
      reason: 'Agent employee removed',
      attentionResolution: 'employee_removed',
    });

    // Preserve the existing status-only lifecycle for non-module actions
    // (a document draft keeps no title or Markdown: M7 fix round 1, I3).
    const expiredActions = await db.transaction(async (tx) => {
      const rows = await tx
        .update(agentActions)
        .set({ approval_status: 'expired', params: settledDocumentDraftParamsSql() })
        .where(
          and(
            eq(agentActions.org_id, user.org_id),
            eq(agentActions.agent_employee_id, id),
            eq(agentActions.approval_status, 'pending'),
            notInArray(agentActions.action, [...MODULE_WRITE_ACTION_NAMES]),
          ),
        )
        .returning({ id: agentActions.id, action: agentActions.action, params: agentActions.params,
          org_id: agentActions.org_id, user_id: agentActions.user_id, agent_employee_id: agentActions.agent_employee_id, source: agentActions.source });
      // A bulk create and a task link keep digests only, as on rejection.
      await keepEndedModuleProposalDigests(tx, rows);
      await syncSuggestionsWithActions(tx, rows.filter(row => row.action === DOCUMENT_EDIT_ACTION).map(row => row.id), 'cancelled');
      // M7 fix round 3 (I3): an expired document draft's approval items name nothing, in this commit.
      await scrubDocumentDraftItems(tx, rows.filter((row) => isDraftTextAction(row.action)).map((row) => row.id));
      return rows.map(({ id: actionId, params }) => ({ id: actionId, params }));
    });
    await markWorkIntentsExpiredForActions({
      orgId: user.org_id,
      actions: expiredActions,
      reason: 'Agent employee removed',
    });

    // BYOA agents are long-running processes on the operator's own infra;
    // deleting the employee record revoked its credentials (above) and stops
    // Defty from dispatching to it.

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to delete agent employee:');
    return c.json({ error: 'Failed to delete agent employee', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ PAUSE ═══

agentEmployeeRoutes.post('/:id/pause', async (c) => {
  try {
    const user = c.get('user');
    const id = c.req.param('id');

    if (!(await mayChangeState(user, id))) {
      return c.json({ error: 'Only owners or admins can pause agent employees', code: 'FORBIDDEN' }, 403);
    }

    const managed = await changeAgentState({ userId: user.id, orgId: user.org_id, memberAccess: 'creator' }, id, 'paused');
    if (!managed.ok) return managementRefused(c, managed);
    return c.json({ success: true, is_active: false });
  } catch (err) {
    console.error('Failed to pause agent employee:');
    return c.json({ error: 'Failed to pause agent employee', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ RESUME ═══

agentEmployeeRoutes.post('/:id/resume', async (c) => {
  try {
    const user = c.get('user');
    const id = c.req.param('id');

    if (!(await mayChangeState(user, id))) {
      return c.json({ error: 'Only owners or admins can resume agent employees', code: 'FORBIDDEN' }, 403);
    }

    const managed = await changeAgentState({ userId: user.id, orgId: user.org_id, memberAccess: 'creator' }, id, 'active');
    if (!managed.ok) return managementRefused(c, managed);
    return c.json({ success: true, is_active: true });
  } catch (err) {
    console.error('Failed to resume agent employee:');
    return c.json({ error: 'Failed to resume agent employee', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ TAKE OVER ═══

// An owner or admin becomes the owner of an agent whose owner has left. It
// stays paused, with no key, until they resume it and make a new one.
agentEmployeeRoutes.post('/:id/take-over', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;
    const user = c.get('user');
    const managed = await takeOverAgent({ userId: user.id, orgId: user.org_id }, c.req.param('id'));
    if (!managed.ok) return managementRefused(c, managed);
    if (!managed.value.taken) {
      return c.json({ error: 'Its owner is still in this workspace', code: 'OWNER_ACTIVE' }, 409);
    }
    invalidatePlatformContextCacheFor(managed.agent.employeeId);
    await finishStoppedAgentWork(managed.value.stopped);
    await tellSchedulesStopped(managed.value.stoppedSchedules);
    await refreshDeliveryLines(user.org_id, { employeeId: c.req.param('id') });
    await finishDriveLosses(managed.value.documentLosses);
    return c.json({ success: true, is_active: false, rooms_left: managed.value.roomsLeft });
  } catch (err) {
    console.error('Failed to take over agent employee:');
    return c.json({ error: 'Failed to take over agent employee', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ═══ ACTIVITY ═══

agentEmployeeRoutes.get('/:id/activity', async (c) => {
  try {
    const user = c.get('user');
    const id = c.req.param('id');

    // Verify employee belongs to org and is visible to viewer
    const viewer = await peopleViewer(user.org_id, user.id);
    const [existing] = await db
      .select({ ownerId: currentEmployeeOwnerSql(user.org_id) })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, id),
        eq(agentEmployees.org_id, user.org_id),
        agentToldSql(viewer),
      ))
      .limit(1);

    if (!existing) {
      return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    }
    // What the agent does, and when, is mostly for others than this guest (agentForGuest).
    if (viewer.guest && existing.ownerId !== user.id) return c.json([]);

    const limit = Math.min(Math.max(Number.parseInt(c.req.query('limit') ?? '50', 10) || 50, 1), 100);
    return c.json(await loadAgentActivity({ orgId: user.org_id, employeeId: id, viewer: user, limit }));
  } catch (err) {
    console.error('Failed to get agent employee activity:');
    return c.json({ error: 'Failed to get activity', code: 'INTERNAL_ERROR' }, 500);
  }
});

agentEmployeeRoutes.post('/:id/channel-events/:eventId/retry', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const eventId = c.req.param('eventId');
  const role = await getOrgRole(user.id, user.org_id);
  if (role !== 'owner' && role !== 'admin') {
    return c.json({ error: 'Only owners or admins can retry deliveries', code: 'FORBIDDEN' }, 403);
  }

  const [event] = await db.select().from(agentChannelEvents).where(and(
    eq(agentChannelEvents.id, eventId),
    eq(agentChannelEvents.agent_employee_id, id),
    eq(agentChannelEvents.org_id, user.org_id),
  )).limit(1);
  if (!event) return c.json({ error: 'Channel event not found', code: 'NOT_FOUND' }, 404);
  if (event.status !== 'failed' && event.status !== 'cancelled') {
    return c.json({ error: 'Only failed or cancelled deliveries can be retried', code: 'INVALID_STATE' }, 409);
  }
  if (event.status === 'cancelled' && event.error === ASKER_LOST_ACCESS_REASON) {
    return c.json({ error: 'Stopped requests cannot be sent again', code: 'STOPPED_REQUEST' }, 409);
  }

  // Re-delivering an event wakes the agent: the choke point decides.
  const managed = await manageAgent({ userId: user.id, changes: { retry: true }, orgId: user.org_id, startsWorkFor: id }, id, (tx) => tx.update(agentChannelEvents).set({
    status: 'pending',
    delivered_at: null,
    acked_at: null,
    completed_at: null,
    failed_at: null,
    claim_owner: null,
    claim_token: null,
    claimed_at: null,
    lease_expires_at: null,
    work_outcome: null,
    outcome_detail: null,
    outcome_at: null,
    runtime_session_key: null,
    error: null,
    updated_at: new Date(),
  }).where(and(
    eq(agentChannelEvents.id, eventId),
    eq(agentChannelEvents.agent_employee_id, id),
    eq(agentChannelEvents.org_id, user.org_id),
    or(eq(agentChannelEvents.status, 'failed'), eq(agentChannelEvents.status, 'cancelled')),
    sql`${agentChannelEvents.error} is distinct from ${ASKER_LOST_ACCESS_REASON}`,
    askerAuthoritySql(agentChannelEvents.id),
  )).returning());
  if (!managed.ok) return managementRefused(c, managed);
  const [updated] = managed.value;
  if (!updated) {
    return c.json({ error: 'This request cannot be sent again', code: 'INVALID_STATE' }, 409);
  }
  if (updated.kind === 'message.created') await refreshDeliveryLines(user.org_id, { eventIds: [eventId], retry: true });
  return c.json({ event: updated });
});

agentEmployeeRoutes.post('/:id/channel-events/:eventId/cancel', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const eventId = c.req.param('eventId');
  const role = await getOrgRole(user.id, user.org_id);
  if (role !== 'owner' && role !== 'admin') {
    return c.json({ error: 'Only owners or admins can cancel deliveries', code: 'FORBIDDEN' }, 403);
  }

  const [event] = await db.select().from(agentChannelEvents).where(and(
    eq(agentChannelEvents.id, eventId),
    eq(agentChannelEvents.agent_employee_id, id),
    eq(agentChannelEvents.org_id, user.org_id),
  )).limit(1);
  if (!event) return c.json({ error: 'Channel event not found', code: 'NOT_FOUND' }, 404);
  if (['completed', 'failed', 'cancelled'].includes(event.status)) {
    return c.json({ error: 'Terminal deliveries cannot be cancelled', code: 'INVALID_STATE' }, 409);
  }

  const managed = await manageAgent({ userId: user.id, changes: { cancel: true }, orgId: user.org_id, requiresOwner: false }, id, (tx) => tx.update(agentChannelEvents).set({
    status: 'cancelled',
    error: 'Cancelled by an operator',
    failed_at: new Date(),
    lease_expires_at: null,
    work_outcome: 'cancelled',
    outcome_detail: 'Cancelled by an operator',
    outcome_at: new Date(),
    updated_at: new Date(),
  }).where(and(
    eq(agentChannelEvents.id, eventId),
    eq(agentChannelEvents.agent_employee_id, id),
    eq(agentChannelEvents.org_id, user.org_id),
    or(
      eq(agentChannelEvents.status, 'pending'),
      eq(agentChannelEvents.status, 'delivered'),
      eq(agentChannelEvents.status, 'acknowledged'),
      eq(agentChannelEvents.status, 'running'),
      eq(agentChannelEvents.status, 'approval_pending'),
    ),
  )).returning());
  if (!managed.ok) return managementRefused(c, managed);
  const [updated] = managed.value;
  if (!updated) {
    return c.json({ error: 'Delivery state changed before it could be cancelled', code: 'INVALID_STATE' }, 409);
  }
  if (updated.kind === 'message.created') await refreshDeliveryLines(user.org_id, { eventIds: [eventId] });
  return c.json({ event: updated });
});

// The legacy retry-provision endpoint and the agents.files.* RPC routes
// were removed in the v1 self-hosted reframe. All agents are BYOA —
// operators run them on their own infra and Deft does not control the
// agent's filesystem. A Defty-specific settings page (Defty's SOUL.md
// lives inside Deft) can come back as its own focused feature if needed.

const onboardingPreflightSchema = z.object({
  modules: z.array(z.object({
    module_id: z.string().trim().min(1).max(200),
    access: z.enum(['read', 'write']),
  }).strict()).max(50).default([]),
  hermes_toolsets: z.array(z.string().trim().min(1).max(64)).max(50).default([]),
  min_action_headroom: z.number().int().nonnegative().max(100_000).default(10),
  require_skills_api: z.boolean().default(true),
  required_model: z.string().trim().min(1).max(200).optional(),
}).strict();
type OnboardingPreflightRequirements = z.infer<typeof onboardingPreflightSchema>;

async function loadAgentOnboardingPreflight(
  orgId: string,
  employee: typeof agentEmployees.$inferSelect,
  requirements: OnboardingPreflightRequirements,
  /** Whether it has a key, when the caller asked that already. */
  hasKey?: boolean,
) {
  const [[connection], [channelToken]] = await Promise.all([
    db.select().from(agentChannelConnections)
      .where(and(eq(agentChannelConnections.agent_employee_id, employee.id), eq(agentChannelConnections.org_id, orgId))).limit(1),
    db.select({ id: agentChannelTokens.id }).from(agentChannelTokens).where(and(
      eq(agentChannelTokens.agent_employee_id, employee.id),
      eq(agentChannelTokens.org_id, orgId),
      eq(agentChannelTokens.is_active, true),
      isNull(agentChannelTokens.revoked_at),
    )).limit(1),
  ]);
  const installedModules = await db.select({
    module_id: moduleInstallations.module_id,
    access: moduleInstallations.agent_access,
    enabled: moduleInstallations.is_enabled,
  }).from(moduleInstallations).where(and(
    eq(moduleInstallations.org_id, orgId),
    eq(moduleInstallations.is_deleted, false),
  ));
  const metadata = connection?.metadata && typeof connection.metadata === 'object'
    ? connection.metadata as Record<string, unknown>
    : {};
  const attestation = metadata.runtime_attestation && typeof metadata.runtime_attestation === 'object'
    ? metadata.runtime_attestation as any
    : null;
  const adapterMode = typeof metadata.adapter_mode === 'string' ? metadata.adapter_mode : null;
  const runtimeCapabilities = Array.isArray(metadata.runtime_capabilities)
    ? metadata.runtime_capabilities.filter((value): value is string => typeof value === 'string')
    : [];
  return evaluateAgentOnboardingPreflight({
    employee: {
      active: employee.is_active && !employee.is_deleted,
      unhealthy: employee.unhealthy,
      has_mcp_token: hasKey ?? await employeeHasKey(orgId, employee.id),
      has_channel_token: Boolean(channelToken),
      trust_level: employee.trust_level,
      max_daily_actions: employee.max_daily_actions,
      daily_action_count: employee.daily_action_count,
    },
    connection: connection ? {
      status: connection.status,
      adapter_mode: adapterMode,
      runtime_capabilities: runtimeCapabilities,
      attestation,
    } : null,
    nativeRequiredCapabilities: AGENT_CHANNEL_AUTONOMOUS_REQUIRED_RUNTIME_CAPABILITIES,
    requirements,
    modules: installedModules as Array<{
      module_id: string;
      access: 'none' | 'read' | 'write';
      enabled: boolean;
    }>,
  });
}

agentEmployeeRoutes.post('/:id/onboarding-preflight', async (c) => {
  const authorizationError = await requireOwnerOrAdmin(c);
  if (authorizationError) return authorizationError;
  const user = c.get('user');
  const id = c.req.param('id');
  const parsed = onboardingPreflightSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
  }

  const [employee] = await db.select({ ...getTableColumns(agentEmployees), ...currentDailyUsage }).from(agentEmployees)
    .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id))).limit(1);
  if (!employee || employee.is_deleted) {
    return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
  }
  const result = await loadAgentOnboardingPreflight(user.org_id, employee, parsed.data);
  return c.json(result, result.ready ? 200 : 409);
});

// ─── GET /:id/developer  → BYOA connection credentials ───────────────
//
// Returns the MCP endpoint URL and a masked token placeholder so the
// operator can wire up Claude Desktop / Claude Code / a custom MCP
// client. The raw bearer token is *not* recoverable —
// `agent_employees.mcp_token_hash` is a bcrypt hash and the raw value
// is shown exactly once at issuance (POST / and POST
// /:id/regenerate-token). `mcp_token` is therefore always null; if a
// caller needs a fresh token, regenerate.
/** A milestone's status code: one of the fixed set cooperative.ts validates, or null. */
function recordStatusCode(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const status = (metadata as Record<string, unknown>).status;
  return typeof status === 'string' && PROGRESS_STATUSES.has(status) ? status : null;
}

agentEmployeeRoutes.get('/:id/developer', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');

    const [employee] = await db
      .select({ ...getTableColumns(agentEmployees), ...currentDailyUsage })
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
      .limit(1);
    if (!employee) return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    if (employee.is_deleted) return c.json(REMOVED_AGENT, 404);

    const [latestChallenge] = await db
      .select()
      .from(agentCertificationChallenges)
      .where(and(eq(agentCertificationChallenges.employee_id, id), eq(agentCertificationChallenges.org_id, user.org_id)))
      .orderBy(desc(agentCertificationChallenges.created_at))
      .limit(1);

    const recentMcpCalls = await db
      .select({
        id: agentMcpCallAudit.id,
        tool_name: agentMcpCallAudit.tool_name,
        success: agentMcpCallAudit.success,
        error: agentMcpCallAudit.error,
        metadata: agentMcpCallAudit.metadata,
        created_at: agentMcpCallAudit.created_at,
      })
      .from(agentMcpCallAudit)
      .where(and(eq(agentMcpCallAudit.employee_id, id), eq(agentMcpCallAudit.org_id, user.org_id)))
      .orderBy(desc(agentMcpCallAudit.created_at))
      .limit(25);

    const recentCooperativeLog = await db
      .select({
        id: agentCooperativeLog.id,
        kind: agentCooperativeLog.kind,
        summary: agentCooperativeLog.summary,
        metadata: agentCooperativeLog.metadata,
        session_turn_id: agentCooperativeLog.session_turn_id,
        created_at: agentCooperativeLog.created_at,
      })
      .from(agentCooperativeLog)
      .where(and(eq(agentCooperativeLog.employee_id, id), eq(agentCooperativeLog.org_id, user.org_id)))
      .orderBy(desc(agentCooperativeLog.created_at))
      .limit(10);

    const [channelConnection] = await db
      .select()
      .from(agentChannelConnections)
      .where(and(eq(agentChannelConnections.agent_employee_id, id), eq(agentChannelConnections.org_id, user.org_id)))
      .limit(1);
    const [activeChannelToken] = await db
      .select({
        id: agentChannelTokens.id,
        token_prefix: agentChannelTokens.token_prefix,
        last_used_at: agentChannelTokens.last_used_at,
        created_at: agentChannelTokens.created_at,
      })
      .from(agentChannelTokens)
      .where(and(
        eq(agentChannelTokens.agent_employee_id, id),
        eq(agentChannelTokens.org_id, user.org_id),
        eq(agentChannelTokens.is_active, true),
        isNull(agentChannelTokens.revoked_at),
      ))
      .orderBy(desc(agentChannelTokens.created_at))
      .limit(1);
    const channelQueueRows = await db.execute(sql`
      SELECT status, COUNT(*)::int AS count
      FROM agent_channel_events
      WHERE org_id = ${user.org_id}
        AND agent_employee_id = ${id}
      GROUP BY status
    `);
    const channelQueue = Object.fromEntries(
      ((channelQueueRows as any).rows ?? channelQueueRows).map((row: any) => [row.status, Number(row.count)]),
    ) as Record<string, number>;
    const recentChannelEvents = await db
      .select({
        id: agentChannelEvents.id,
        kind: agentChannelEvents.kind,
        status: agentChannelEvents.status,
        source_kind: agentChannelEvents.source_kind,
        source_id: agentChannelEvents.source_id,
        delivery_count: agentChannelEvents.delivery_count,
        claim_owner: agentChannelEvents.claim_owner,
        lease_expires_at: agentChannelEvents.lease_expires_at,
        work_outcome: agentChannelEvents.work_outcome,
        outcome_detail: agentChannelEvents.outcome_detail,
        outcome_at: agentChannelEvents.outcome_at,
        error: agentChannelEvents.error,
        delivered_at: agentChannelEvents.delivered_at,
        acked_at: agentChannelEvents.acked_at,
        completed_at: agentChannelEvents.completed_at,
        failed_at: agentChannelEvents.failed_at,
        created_at: agentChannelEvents.created_at,
        updated_at: agentChannelEvents.updated_at,
      })
      .from(agentChannelEvents)
      .where(and(eq(agentChannelEvents.agent_employee_id, id), eq(agentChannelEvents.org_id, user.org_id)))
      .orderBy(desc(agentChannelEvents.created_at))
      .limit(100);
    const activity = await loadAgentActivity({ orgId: user.org_id, employeeId: id, viewer: user, limit: 30 });
    // W2-FIX-006: even here (owners/admins), agent run text goes out only
    // with a source the viewer can read (lib/agent-activity.ts).
    const reader = { orgId: user.org_id, employeeId: id, viewer: user };
    const [eventText, recordText] = await Promise.all([
      readableEventTextIds(reader, recentChannelEvents.map((event) => event.id)),
      readableRecordIds(reader, recentCooperativeLog),
    ]);
    const visibleChannelEvents = recentChannelEvents.map((event) => eventText.has(event.id) ? event
      : { ...event, outcome_detail: null, error: null, ...(event.outcome_detail || event.error ? { details_hidden: true as const } : {}) });
    // A hidden record keeps its kind and, for a milestone, its status code
    // (one of a fixed set the server validates, cooperative.ts).
    const visibleCooperativeLog = recentCooperativeLog.map((record) => recordText.has(record.id) ? record : {
      ...record, summary: null, metadata: null, status: recordStatusCode(record.metadata), details_hidden: true as const,
    });

    const challengeEvidence = latestChallenge
      ? await loadCertificationChallengeEvidence({
          orgId: user.org_id,
          employeeId: id,
          runtimeKind: employee.runtime_kind,
          challenge: latestChallenge,
        })
      : null;
    const hasKey = await employeeHasKey(user.org_id, employee.id);
    const onboardingPreflight = runtimeKindOf(employee) === 'hermes'
      ? await loadAgentOnboardingPreflight(user.org_id, employee, {
          modules: [],
          hermes_toolsets: [],
          min_action_headroom: 10,
          require_skills_api: true,
        }, hasKey)
      : null;

    const ownerLeft = (await agentsWhoseOwnerLeft(user.org_id, [employee])).has(employee.id);
    const ownerId = currentAgentOwnerId(employee, ownerLeft);
    const ownerNames = ownerId && isOwnAgent(employee.runtime_kind) && ownerId !== user.id
      ? await agentOwnerNames(await peopleViewer(user.org_id, user.id), user.org_id, [employee]) : null;
    const program = (await agentProgramStatuses(user.org_id, user.id, [{
      employee, connection: channelConnection, ownerId, ownerName: ownerNames?.get(ownerId ?? ''),
    }])).get(id);
    const viewerCanUse = program?.viewerCanUse ?? await canActorInvokeEmployee(user.org_id, employee, user.id);

    return c.json({
      // Whether this tab shows key, certification and delivery controls to this viewer.
      management: await agentManagementView({ userId: user.id, orgId: user.org_id, role: user.role }, employee.user_id),
      employee: {
        id: employee.id,
        is_active: employee.is_active,
        owner_left: ownerLeft,
        slug: employee.slug,
        user_id: employee.user_id,
        name: employee.name,
        runtime_kind: employee.runtime_kind,
        can_have_schedules: canHaveSchedules(employee),
        job_title: employee.job_title,
        wake_mode: employee.wake_mode,
        certification_status: employee.certification_status,
        last_verified_at: employee.last_verified_at,
        last_mcp_call_at: employee.last_mcp_call_at,
        last_work_outcome_at: employee.last_work_outcome_at,
        connection_notes: employee.connection_notes,
        last_heartbeat_at: employee.last_heartbeat_at,
        is_byoa: employee.is_byoa,
        byoa_model_info: employee.byoa_model_info,
      },
      certification: latestChallenge
        ? {
            id: latestChallenge.id,
            status: challengeEvidence?.completed
              ? 'completed'
              : latestChallenge.status === 'completed' ? 'pending' : latestChallenge.status,
            nonce: latestChallenge.nonce,
            required_tools: latestChallenge.required_tools,
            failure_reason: latestChallenge.failure_reason,
            started_at: latestChallenge.started_at,
            completed_at: challengeEvidence?.completed ? latestChallenge.completed_at : null,
            instructions: certificationInstructions(employee, latestChallenge.nonce),
            stages: buildCertificationStages({
              employee,
              missingTools: challengeEvidence?.missingTools ?? [],
              nonceSeen: challengeEvidence?.nonceSeen ?? false,
              auditCount: challengeEvidence?.auditCount ?? 0,
              privateMemoryVerified: challengeEvidence?.privateMemoryVerified ?? false,
              channelEventSeen: challengeEvidence?.channelEventSeen ?? false,
              channelCompleted: challengeEvidence?.channelCompleted ?? false,
              channelReplyNonceSeen: challengeEvidence?.channelReplyNonceSeen ?? false,
              singleDelivery: challengeEvidence?.singleDelivery ?? false,
              singleReply: challengeEvidence?.singleReply ?? false,
              runtimeSessionSeen: challengeEvidence?.runtimeSessionSeen ?? false,
              runtimeExecutionSeen: challengeEvidence?.runtimeExecutionSeen ?? false,
              runtimeExecutionProof: challengeEvidence?.runtimeExecutionProof ?? null,
              restartDetected: challengeEvidence?.restartDetected ?? false,
              restartProofCompleted: challengeEvidence?.restartProofCompleted ?? false,
              completed: challengeEvidence?.completed ?? false,
            }),
          }
        : null,
      runtime_setup: buildRuntimeSetup(employee, latestChallenge?.nonce ?? null),
      onboarding_preflight: onboardingPreflight,
      diagnostics: {
        // A tool-call error names no source and can echo its arguments (W2-FIX-006).
        recent_mcp_calls: recentMcpCalls.map((call) => ({ ...call, error: null, has_error: Boolean(call.error), ...(call.error ? { details_hidden: true as const } : {}) })),
        recent_cooperative_log: visibleCooperativeLog,
        recent_channel_events: visibleChannelEvents.slice(0, 15).map((event) => ({
          ...event,
          lifecycle: summarizeAgentChannelLifecycle(event),
        })),
        activity,
      },
      mcp_endpoint_url: mcpEndpointUrl(),
      mcp_token_masked: hasKey ? '********' : null,
      mcp_token: null,
      // What its live MCP tokens let it do with workspace documents (VID-Q5; lib/agent-document-access.ts).
      document_access: await readDocumentAccess(db, user.org_id, employee.id),
      // "Can change records in apps" (write:modules).
      change_app_records: await readRecordChangeAccess(db, user.org_id, employee.id),
      channel_endpoint_url: agentChannelEndpointUrl(),
      channel_token_masked: activeChannelToken ? `${activeChannelToken.token_prefix}********` : null,
      channel_token: null,
      viewer_can_use: viewerCanUse,
      channel: {
        protocol_version: AGENT_CHANNEL_PROTOCOL_VERSION,
        connection: channelConnection ? { ...channelConnection, last_error: null, has_error: Boolean(channelConnection.last_error) } : null,
        token: activeChannelToken ?? null,
        queue: program && !viewerCanUse ? undefined : {
          pending: program?.pending ?? channelQueue.pending ?? 0,
          delivered: channelQueue.delivered ?? 0,
          acknowledged: channelQueue.acknowledged ?? 0,
          running: channelQueue.running ?? 0,
          approval_pending: channelQueue.approval_pending ?? 0,
          completed: channelQueue.completed ?? 0,
          failed: channelQueue.failed ?? 0,
          cancelled: channelQueue.cancelled ?? 0,
        },
        metrics: program && !viewerCanUse ? undefined : summarizeAgentChannelMetrics(recentChannelEvents),
        recovery: program?.recovery ?? describeAgentRuntimeRecovery({
          runtimeKind: employee.runtime_kind,
          name: employee.name,
          isActive: employee.is_active,
          unhealthy: employee.unhealthy,
          hasChannelToken: Boolean(activeChannelToken),
          connectionStatus: channelConnection?.status,
          lastSeenAt: channelConnection?.last_seen_at,
          failedDeliveries: channelQueue.failed ?? 0,
          pendingDeliveries: channelQueue.pending ?? 0,
          certificationStatus: employee.certification_status,
        }),
      },
    });
  } catch (err) {
    console.error('Failed to fetch developer credentials:');
    return c.json({ error: 'Failed', code: 'INTERNAL_ERROR' }, 500);
  }
});

const CHANNEL_TEST_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const CHANNEL_TEST_ACTIVE_STATUSES = ['pending', 'delivered', 'acknowledged', 'running'] as const;
const channelTestStartSchema = z.object({
  force: z.boolean().optional().default(false),
});

function isReusableChannelTestEvent(
  candidate: typeof agentChannelEvents.$inferSelect,
  operatorUserId: string,
  nowMs: number,
): { spaceId: string; nonce: string } | null {
  if (candidate.source_kind !== 'certification' || candidate.kind !== 'certification.challenge') {
    return null;
  }
  if (!CHANNEL_TEST_ACTIVE_STATUSES.includes(candidate.status as (typeof CHANNEL_TEST_ACTIVE_STATUSES)[number])) {
    return null;
  }
  if (typeof candidate.idempotency_key !== 'string' || !candidate.idempotency_key.startsWith('channel-certification:')) {
    return null;
  }
  const payload = candidate.payload && typeof candidate.payload === 'object'
    ? candidate.payload as Record<string, unknown>
    : {};
  const requestedBy =
    typeof payload.requested_by_user_id === 'string'
      ? payload.requested_by_user_id
      : typeof payload.operator_user_id === 'string'
        ? payload.operator_user_id
        : typeof candidate.actor_user_id === 'string'
          ? candidate.actor_user_id
          : null;
  if (requestedBy !== operatorUserId) return null;

  const expiresAtMs = payload.expires_at instanceof Date
    ? payload.expires_at.getTime()
    : typeof payload.expires_at === 'string'
      ? Date.parse(payload.expires_at)
      : Number.NaN;
  if (Number.isFinite(expiresAtMs)) {
    if (expiresAtMs <= nowMs) return null;
  } else {
    const createdAtMs = candidate.created_at instanceof Date
      ? candidate.created_at.getTime()
      : typeof candidate.created_at === 'string'
        ? Date.parse(candidate.created_at)
        : Number.NaN;
    if (!Number.isFinite(createdAtMs) || createdAtMs + CHANNEL_TEST_CHALLENGE_TTL_MS <= nowMs) {
      return null;
    }
  }

  const spaceId = typeof candidate.space_id === 'string' ? candidate.space_id.trim() : '';
  const nonce =
    (typeof payload.nonce === 'string' && payload.nonce.trim())
    || (typeof payload.expected_reply_contains === 'string' && payload.expected_reply_contains.trim())
    || '';
  if (!spaceId || !nonce) return null;
  return { spaceId, nonce };
}

async function findActiveChannelTestEvent(
  executor: Pick<typeof db, 'select'>,
  params: {
    orgId: string;
    employeeId: string;
    operatorUserId: string;
    agentUserId: string;
    nowMs: number;
  },
) {
  const candidates = await executor
    .select()
    .from(agentChannelEvents)
    .where(and(
      eq(agentChannelEvents.org_id, params.orgId),
      eq(agentChannelEvents.agent_employee_id, params.employeeId),
      eq(agentChannelEvents.source_kind, 'certification'),
      eq(agentChannelEvents.kind, 'certification.challenge'),
      inArray(agentChannelEvents.status, [...CHANNEL_TEST_ACTIVE_STATUSES]),
      isNotNull(agentChannelEvents.space_id),
      sql`${agentChannelEvents.idempotency_key} LIKE 'channel-certification:%'`,
      sql`(
        ${agentChannelEvents.payload}->>'requested_by_user_id' = ${params.operatorUserId}
        OR ${agentChannelEvents.payload}->>'operator_user_id' = ${params.operatorUserId}
        OR (
          ${agentChannelEvents.payload}->>'requested_by_user_id' IS NULL
          AND ${agentChannelEvents.payload}->>'operator_user_id' IS NULL
          AND ${agentChannelEvents.actor_user_id} = ${params.operatorUserId}
        )
      )`,
      sql`EXISTS (
        SELECT 1 FROM ${spaces} s
        WHERE s.id = ${agentChannelEvents.space_id}
          AND s.org_id = ${params.orgId}
          AND s.type = 'agent_conversation'
          AND s.is_archived = false
          AND EXISTS (
            SELECT 1 FROM ${spaceMembers} sm
            WHERE sm.space_id = s.id
              AND sm.user_id = ${params.operatorUserId}
          )
          AND EXISTS (
            SELECT 1 FROM ${spaceMembers} sm
            WHERE sm.space_id = s.id
              AND sm.user_id = ${params.agentUserId}
          )
          AND NOT EXISTS (
            SELECT 1 FROM ${spaceMembers} sm
            WHERE sm.space_id = s.id
              AND sm.user_id NOT IN (${params.operatorUserId}, ${params.agentUserId})
          )
      )`,
    ))
    .orderBy(desc(agentChannelEvents.created_at))
    .limit(20);

  for (const candidate of candidates) {
    const reusable = isReusableChannelTestEvent(candidate, params.operatorUserId, params.nowMs);
    if (reusable) {
      return { event: candidate, spaceId: reusable.spaceId, nonce: reusable.nonce };
    }
  }
  return null;
}

async function findExistingPrivateChannelTestSpace(
  executor: Pick<typeof db, 'select'>,
  params: {
    orgId: string;
    operatorUserId: string;
    agentUserId: string;
    title: string;
  },
) {
  const [existing] = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(
      eq(spaces.org_id, params.orgId),
      eq(spaces.type, 'agent_conversation'),
      eq(spaces.is_archived, false),
      eq(spaces.created_by, params.operatorUserId),
      or(
        eq(spaces.name, params.title),
        sql`${spaces.name} LIKE '% channel test'`,
      ),
      sql`EXISTS (
        SELECT 1 FROM ${spaceMembers} sm
        WHERE sm.space_id = ${spaces.id}
          AND sm.user_id = ${params.operatorUserId}
      )`,
      sql`EXISTS (
        SELECT 1 FROM ${spaceMembers} sm
        WHERE sm.space_id = ${spaces.id}
          AND sm.user_id = ${params.agentUserId}
      )`,
      sql`NOT EXISTS (
        SELECT 1 FROM ${spaceMembers} sm
        WHERE sm.space_id = ${spaces.id}
          AND sm.user_id NOT IN (${params.operatorUserId}, ${params.agentUserId})
      )`,
    ))
    .orderBy(desc(spaces.created_at))
    .limit(1);
  return existing ?? null;
}

agentEmployeeRoutes.post('/:id/channel-test/start', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');

    const rawBody = await c.req.json().catch(() => ({}));
    const parsedBody = channelTestStartSchema.safeParse(rawBody && typeof rawBody === 'object' ? rawBody : {});
    if (!parsedBody.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsedBody.error.flatten() }, 400);
    }
    const force = parsedBody.data.force;

    const [employee] = await db
      .select()
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
      .limit(1);
    if (!employee) return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);

    const channelTestTitle = `${employee.name} channel test`;
    // A test event wakes the agent: the choke point decides, and the reply
    // lands in a reusable private conversation scoped to the initiating
    // operator and this employee so /api/agent-channel/v1/reply has a real destination.
    const managed = await manageAgent({
      userId: user.id, changes: { channelTest: true }, orgId: user.org_id, startsWorkFor: employee.id,
    }, employee.id, async (tx, agent) => {
      if (!agent.userId) return refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
      const nowMs = Date.now();
      if (!force) {
        const existingChallenge = await findActiveChannelTestEvent(tx, {
          orgId: user.org_id,
          employeeId: employee.id,
          operatorUserId: user.id,
          agentUserId: agent.userId,
          nowMs,
        });
        if (existingChallenge) {
          return {
            event: existingChallenge.event,
            created: false,
            reused: true as const,
            nonce: existingChallenge.nonce,
            conversationId: existingChallenge.spaceId,
          };
        }
      }

      const existingSpace = await findExistingPrivateChannelTestSpace(tx, {
        orgId: user.org_id,
        operatorUserId: user.id,
        agentUserId: agent.userId,
        title: channelTestTitle,
      });
      const conversationId = existingSpace?.id ?? crypto.randomUUID();
      if (!existingSpace) {
        await ensureAgentConversationSpace({
          executor: tx,
          orgId: user.org_id,
          userId: user.id,
          agentUserId: agent.userId,
          conversationId,
          title: channelTestTitle,
        });
      }

      const nonce = `deft-channel-${employee.slug}-${crypto.randomBytes(4).toString('hex')}`;
      const expiresAt = new Date(nowMs + CHANNEL_TEST_CHALLENGE_TTL_MS).toISOString();
      const published = await publishAgentChannelEvent({
        executor: tx,
        orgId: user.org_id,
        employeeId: employee.id,
        kind: 'certification.challenge',
        sourceKind: 'certification',
        sourceId: conversationId,
        spaceId: conversationId,
        actorUserId: user.id,
        idempotencyKey: `channel-certification:${nonce}`,
        payload: {
          nonce,
          employee_slug: employee.slug,
          is_dm: true,
          parent_id: null,
          space_id: conversationId,
          requested_by_user_id: user.id,
          expires_at: expiresAt,
          instruction: 'Acknowledge this event, then reply through /api/agent-channel/v1/reply with the nonce in the message.',
          expected_reply_contains: nonce,
        },
      });
      return {
        event: published.event,
        created: published.created,
        reused: false as const,
        nonce,
        conversationId,
      };
    });
    if (!managed.ok) return managementRefused(c, managed);
    const { event, created, reused, nonce, conversationId } = managed.value;

    return c.json({
      ok: true,
      created,
      reused,
      event_id: event?.id ?? null,
      event,
      nonce,
      conversation_id: conversationId,
      space_id: conversationId,
      channel_endpoint_url: agentChannelEndpointUrl(),
      instructions: [
        `Connect with Authorization: Bearer <channel-token> at ${agentChannelEndpointUrl()}.`,
        'GET /events to receive this challenge.',
        `POST /ack with event_id ${event?.id ?? '<event-id>'}.`,
        `POST /reply with the same event_id and content containing ${nonce}.`,
      ],
    }, reused ? 200 : 201);
  } catch (err) {
    console.error('Failed to start channel test:');
    return c.json({ error: 'Failed to start channel test', code: 'INTERNAL_ERROR' }, 500);
  }
});

agentEmployeeRoutes.post('/:id/certification/start', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');

    const [employee] = await db
      .select()
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
      .limit(1);
    if (!employee) return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);

    const preflightInput = onboardingPreflightSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!preflightInput.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: preflightInput.error.flatten() }, 400);
    }
    const preflight = runtimeKindOf(employee) === 'hermes'
      ? await loadAgentOnboardingPreflight(user.org_id, employee, preflightInput.data)
      : null;
    const [currentConnection] = await db.select({ metadata: agentChannelConnections.metadata })
      .from(agentChannelConnections)
      .where(and(eq(agentChannelConnections.agent_employee_id, employee.id), eq(agentChannelConnections.org_id, user.org_id)))
      .limit(1);
    const connectionMetadata = currentConnection?.metadata && typeof currentConnection.metadata === 'object'
      ? currentConnection.metadata as Record<string, unknown>
      : {};
    const baselineRestartCount = Number.isInteger(connectionMetadata.restart_count)
      ? Number(connectionMetadata.restart_count)
      : 0;

    const nonce = `deft-cert-${employee.slug}-${crypto.randomBytes(6).toString('hex')}`;
    const started = await manageAgent({
      userId: user.id, changes: { certification: true }, orgId: user.org_id, startsWorkFor: employee.id,
    }, employee.id, async (tx, agent) => {
      if (!agent.userId) return refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
      if (preflight && !preflight.ready) return null;
      await cancelPendingCertification(user.org_id, employee.id, 'Superseded by a new certification challenge', tx);
      const [challenge] = await tx
        .insert(agentCertificationChallenges)
        .values({
          org_id: user.org_id,
          employee_id: employee.id,
          nonce,
          required_tools: [...CERTIFICATION_REQUIRED_TOOLS],
          status: 'pending',
        })
        .returning();
      if (!challenge) throw new Error('Certification challenge insert returned no row');

      await ensureAgentConversationSpace({
        executor: tx,
        orgId: user.org_id,
        userId: user.id,
        agentUserId: agent.userId,
        conversationId: challenge.id,
        title: `${employee.name} onboarding check`,
      });
      const { event: channelEvent } = await publishAgentChannelEvent({
        executor: tx,
        orgId: user.org_id,
        employeeId: employee.id,
        kind: 'certification.challenge',
        sourceKind: 'certification',
        sourceId: challenge.id,
        spaceId: challenge.id,
        actorUserId: user.id,
        idempotencyKey: `employee-certification:${challenge.id}`,
        payload: {
          nonce,
          employee_slug: employee.slug,
          is_dm: true,
          parent_id: null,
          certification_prompt: buildCertificationPrompt(employee, nonce),
          expected_reply_contains: nonce,
          onboarding_requirements: preflightInput.data,
          baseline_restart_count: baselineRestartCount,
        },
      });

      await tx
        .update(agentEmployees)
        .set({ certification_status: 'challenge_issued' })
        .where(and(eq(agentEmployees.id, employee.id), eq(agentEmployees.org_id, user.org_id)));
      return { challenge, channelEvent };
    });
    if (!started.ok) return managementRefused(c, started);
    if (!started.value) {
      return c.json({
        error: 'Hermes onboarding preflight failed. Resolve the failed checks before certification.',
        code: 'ONBOARDING_PREFLIGHT_FAILED',
        preflight,
      }, 409);
    }
    const { challenge, channelEvent } = started.value;

    return c.json({
      challenge,
      channel_event: channelEvent,
      conversation_id: challenge.id,
      instructions: certificationInstructions(employee, nonce),
      runtime_setup: buildRuntimeSetup(employee, nonce),
      preflight,
      mcp_endpoint_url: mcpEndpointUrl(),
    }, 201);
  } catch (err) {
    console.error('Failed to start agent certification:');
    return c.json({ error: 'Failed to start certification', code: 'INTERNAL_ERROR' }, 500);
  }
});

agentEmployeeRoutes.get('/:id/certification', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');

    const [employee] = await db
      .select()
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
      .limit(1);
    if (!employee) return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);

    const [challenge] = await db
      .select()
      .from(agentCertificationChallenges)
      .where(and(eq(agentCertificationChallenges.employee_id, id), eq(agentCertificationChallenges.org_id, user.org_id)))
      .orderBy(desc(agentCertificationChallenges.created_at))
      .limit(1);

    const challengeEvidence = challenge
      ? await loadCertificationChallengeEvidence({
          orgId: user.org_id,
          employeeId: id,
          runtimeKind: employee.runtime_kind,
          challenge,
        })
      : null;

    return c.json({
      employee: {
        id: employee.id,
        slug: employee.slug,
        runtime_kind: employee.runtime_kind,
        certification_status: employee.certification_status,
        last_verified_at: employee.last_verified_at,
        last_mcp_call_at: employee.last_mcp_call_at,
      },
      challenge: challenge
        ? {
            ...challenge,
            status: challengeEvidence?.completed
              ? 'completed'
              : challenge.status === 'completed' ? 'pending' : challenge.status,
            completed_at: challengeEvidence?.completed ? challenge.completed_at : null,
            instructions: certificationInstructions(employee, challenge.nonce),
            stages: buildCertificationStages({
              employee,
              missingTools: challengeEvidence?.missingTools ?? challenge.required_tools,
              nonceSeen: challengeEvidence?.nonceSeen ?? false,
              auditCount: challengeEvidence?.auditCount ?? 0,
              privateMemoryVerified: challengeEvidence?.privateMemoryVerified ?? false,
              channelEventSeen: challengeEvidence?.channelEventSeen ?? false,
              channelCompleted: challengeEvidence?.channelCompleted ?? false,
              channelReplyNonceSeen: challengeEvidence?.channelReplyNonceSeen ?? false,
              singleDelivery: challengeEvidence?.singleDelivery ?? false,
              singleReply: challengeEvidence?.singleReply ?? false,
              runtimeSessionSeen: challengeEvidence?.runtimeSessionSeen ?? false,
              runtimeExecutionSeen: challengeEvidence?.runtimeExecutionSeen ?? false,
              runtimeExecutionProof: challengeEvidence?.runtimeExecutionProof ?? null,
              restartDetected: challengeEvidence?.restartDetected ?? false,
              restartProofCompleted: challengeEvidence?.restartProofCompleted ?? false,
              completed: challengeEvidence?.completed ?? false,
            }),
          }
        : null,
      runtime_setup: buildRuntimeSetup(employee, challenge?.nonce ?? null),
    });
  } catch (err) {
    console.error('Failed to fetch agent certification:');
    return c.json({ error: 'Failed to fetch certification', code: 'INTERNAL_ERROR' }, 500);
  }
});

agentEmployeeRoutes.post('/:id/certification/check', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');

    const [employee] = await db
      .select()
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
      .limit(1);
    if (!employee) return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);

    const [challenge] = await db
      .select()
      .from(agentCertificationChallenges)
      .where(and(eq(agentCertificationChallenges.employee_id, id), eq(agentCertificationChallenges.org_id, user.org_id)))
      .orderBy(desc(agentCertificationChallenges.created_at))
      .limit(1);
    if (!challenge) {
      const allowed = await manageAgent({ userId: user.id, changes: { certification: true }, orgId: user.org_id, requiresOwner: true }, id, async () => undefined);
      if (!allowed.ok) return managementRefused(c, allowed);
      return c.json({ error: 'No certification challenge has been started', code: 'NO_CHALLENGE' }, 404);
    }

    const challengeEvidence = await loadCertificationChallengeEvidence({
      orgId: user.org_id,
      employeeId: id,
      runtimeKind: employee.runtime_kind,
      challenge,
    });
    const {
      seenTools,
      missingTools,
      nonceSeen: nonce_seen,
      auditCount,
      privateMemoryVerified,
      channelEventSeen,
      channelCompleted,
      channelReplyNonceSeen,
      singleDelivery,
      singleReply,
      runtimeSessionSeen,
      runtimeExecutionSeen,
      runtimeExecutionProof,
      baseCompleted,
      restartDetected,
      restartProofEventSeen,
      restartProofPingSeen,
      restartProofNonceSeen,
      restartProofReplyNonceSeen,
      restartProofSingleReply,
      restartExecutionProof,
      restartProofCompleted,
      completed,
    } = challengeEvidence;
    const stages = buildCertificationStages({
      employee,
      missingTools,
      nonceSeen: nonce_seen,
      auditCount,
      privateMemoryVerified,
      channelEventSeen,
      channelCompleted,
      channelReplyNonceSeen,
      singleDelivery,
      singleReply,
      runtimeSessionSeen,
      runtimeExecutionSeen,
      runtimeExecutionProof,
      restartDetected,
      restartProofCompleted,
      completed,
    });
    const failureReason = certificationFailureReason({
      employee,
      missingTools,
      nonceSeen: nonce_seen,
      auditCount,
      privateMemoryVerified,
      channelEventSeen,
      channelCompleted,
      channelReplyNonceSeen,
      singleDelivery,
      singleReply,
      runtimeSessionSeen,
      runtimeExecutionSeen,
      restartDetected,
      restartProofCompleted,
    });

    // Recording the result changes the agent's certification: the choke point decides.
    const recorded = await manageAgent({ userId: user.id, changes: { certification: true }, orgId: user.org_id, requiresOwner: true }, id, async (tx) => {
      if (baseCompleted && restartDetected && !restartProofEventSeen) {
        await publishAgentChannelEvent({
          executor: tx,
          orgId: user.org_id,
          employeeId: employee.id,
          kind: 'certification.restart_proof',
          sourceKind: 'certification',
          sourceId: challenge.id,
          spaceId: challenge.id,
          actorUserId: user.id,
          idempotencyKey: `employee-certification-restart:${challenge.id}`,
          payload: {
            nonce: challenge.nonce,
            employee_slug: employee.slug,
            is_dm: true,
            parent_id: null,
            certification_prompt: `This is the post-restart persistence check. Process this fresh assignment, call mcp_deft_ping_alive, record a decision containing the exact nonce ${challenge.nonce}, and reply with that exact nonce.`,
            expected_reply_contains: challenge.nonce,
          },
        });
      }
      if (completed && challenge.status !== 'completed') {
        const now = new Date();
        const [completedChallenge] = await tx
          .update(agentCertificationChallenges)
          .set({ status: 'completed', completed_at: now, failure_reason: null, updated_at: now })
          .where(and(
            eq(agentCertificationChallenges.id, challenge.id),
            eq(agentCertificationChallenges.org_id, user.org_id),
            eq(agentCertificationChallenges.status, 'pending'),
          ))
          .returning({ id: agentCertificationChallenges.id });
        if (completedChallenge) {
          await tx
            .update(agentEmployees)
            .set({ certification_status: 'verified', last_verified_at: now })
            .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)));
        }
      } else if (!completed) {
        const now = new Date();
        await tx
          .update(agentCertificationChallenges)
          .set({
            status: challenge.status === 'completed' ? 'pending' : challenge.status,
            completed_at: challenge.status === 'completed' ? null : challenge.completed_at,
            failure_reason: failureReason,
            updated_at: now,
          })
          .where(and(
            eq(agentCertificationChallenges.id, challenge.id),
            eq(agentCertificationChallenges.org_id, user.org_id),
          ));
        if (challenge.status === 'completed') {
          await tx
            .update(agentEmployees)
            .set({ certification_status: 'challenge_issued', last_verified_at: null, updated_at: now })
            .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)));
        }
      }
    });
    if (!recorded.ok) return managementRefused(c, recorded);

    return c.json({
      status: completed ? 'completed' : 'pending',
      completed,
      missing_tools: missingTools,
      nonce_seen,
      channel_event_seen: channelEventSeen,
      channel_completed: channelCompleted,
      channel_reply_nonce_seen: channelReplyNonceSeen,
      single_delivery: singleDelivery,
      single_reply: singleReply,
      runtime_session_seen: runtimeSessionSeen,
      runtime_execution_seen: runtimeExecutionSeen,
      runtime_execution_proof: runtimeExecutionProof,
      private_memory_verified: privateMemoryVerified,
      restart_detected: restartDetected,
      restart_proof_event_seen: restartProofEventSeen,
      restart_proof_ping_seen: restartProofPingSeen,
      restart_proof_nonce_seen: restartProofNonceSeen,
      restart_proof_reply_nonce_seen: restartProofReplyNonceSeen,
      restart_proof_single_reply: restartProofSingleReply,
      restart_execution_proof: restartExecutionProof,
      restart_proof_completed: restartProofCompleted,
      seen_tools: Array.from(seenTools),
      required_tools: challenge.required_tools,
      instructions: certificationInstructions(employee, challenge.nonce),
      stages,
      failure_reason: failureReason,
      runtime_setup: buildRuntimeSetup(employee, challenge.nonce),
    });
  } catch (err) {
    console.error('Failed to check agent certification:');
    return c.json({ error: 'Failed to check certification', code: 'INTERNAL_ERROR' }, 500);
  }
});

agentEmployeeRoutes.post('/:id/certification/reset', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');

    const [employee] = await db
      .select()
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
      .limit(1);
    if (!employee) return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);

    const managed = await manageAgent({ userId: user.id, changes: { resetCertification: true }, orgId: user.org_id, requiresOwner: false }, id, async (tx) => {
      await cancelPendingCertification(user.org_id, id, 'Reset by operator', tx);
      await tx
        .update(agentEmployees)
        .set({ certification_status: employee.last_mcp_call_at ? 'mcp_reachable' : 'token_issued' })
        .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)));
    });
    if (!managed.ok) return managementRefused(c, managed);

    return c.json({ ok: true });
  } catch (err) {
    console.error('Failed to reset agent certification:');
    return c.json({ error: 'Failed to reset certification', code: 'INTERNAL_ERROR' }, 500);
  }
});

const regenerateMcpTokenSchema = z.strictObject({
  mcp_app_scopes: employeeMcpAppScopesSchema,
  mcp_resource_scopes: employeeMcpResourceScopesSchema,
  // VID-Q5: true carries the document scopes the live tokens hold now over to the new token, read under the
  // issuance lock; any document scope in `mcp_resource_scopes` is then ignored. The Developer page sends it.
  keep_document_access: z.boolean().default(false),
  // True carries over every right the live tokens hold now, read under the same lock; the scopes in the request are
  // then ignored. The Developer page sends it, so a new key never loses a right without a word.
  keep_access: z.boolean().default(false),
});

/** Read after management authorization and keep the row locked through issuance. */
async function employeeForNewKey(tx: AgentManagementTx, orgId: string, id: string) {
  const [employee] = await tx.select({
    id: agentEmployees.id, name: agentEmployees.name, slug: agentEmployees.slug, is_deleted: agentEmployees.is_deleted,
  }).from(agentEmployees)
    .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, orgId)))
    .for('no key update');
  if (!employee) refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
  return employee.is_deleted ? null : { id: employee.id, name: employee.name, slug: employee.slug };
}

agentEmployeeRoutes.post('/:id/regenerate-token', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');
    const parsed = regenerateMcpTokenSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    // Keep bcrypt off the pool while concurrent rotations wait for the same account locks.
    const prepared = await prepareRotatedToken('mcp');
    const managed = await manageAgent({ userId: user.id, changes: { rotateToken: true }, orgId: user.org_id, requiresOwner: true }, id, async (tx) => {
      const employee = await employeeForNewKey(tx, user.org_id, id);
      if (!employee) return null;
      const kept = parsed.data.keep_access ? await heldScopesInTx(tx, user.org_id, employee.id) : null;
      const issuedMcpToken = await issueMcpToken({
        executor: tx,
        prepared,
        orgId: user.org_id,
        employeeId: employee.id,
        employeeName: employee.name,
        createdBy: user.id,
        appScopes: kept?.app ?? parsed.data.mcp_app_scopes,
        resourceScopes: kept?.resource ?? (parsed.data.keep_document_access
          ? [
            ...parsed.data.mcp_resource_scopes.filter((scope) => !isDocumentScope(scope)),
            ...await heldDocumentScopesInTx(tx, user.org_id, employee.id),
          ]
          : parsed.data.mcp_resource_scopes),
        deactivateExisting: true,
      });
      return { employee, issuedMcpToken };
    });
    if (!managed.ok) return managementRefused(c, managed);
    if (!managed.value) return c.json(REMOVED_AGENT, 404);
    const { employee, issuedMcpToken } = managed.value;

    return c.json({
      employee,
      mcp_endpoint_url: mcpEndpointUrl(),
      api_key: issuedMcpToken.raw,
      mcp_token_id: issuedMcpToken.tokenId,
      mcp_scopes: issuedMcpToken.scopes,
    });
  } catch (err) {
    console.error('Failed to regenerate agent employee token:');
    return c.json({ error: 'Failed to regenerate token', code: 'INTERNAL_ERROR' }, 500);
  }
});

const documentAccessSchema = z.strictObject({ read: z.boolean().optional(), write: z.boolean().optional(), change_app_records: z.boolean().optional() })
  .refine((change) => Object.values(change).some((value) => value !== undefined), 'Send read, write or change_app_records');

// PATCH /api/agent-employees/:id/document-access { read?, write?, change_app_records? }
// (VID-Q5): sets what the agent's live MCP tokens let it do with workspace
// documents (read:workspace, write:workspace; edit implies read, no read means no edit)
// and whether they change records in apps. At least one is sent; what is not sent
// stays exactly as the tokens hold it, read under the same lock. Owners and admins
// only, through the management choke point; the tokens keep working.
agentEmployeeRoutes.patch('/:id/document-access', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');
    const parsed = documentAccessSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const managed = await manageAgent({ userId: user.id, changes: { documentAccess: true }, orgId: user.org_id, requiresOwner: false }, id, async (tx, agent) => {
      const [employee] = await tx.select({ removed: agentEmployees.is_deleted }).from(agentEmployees)
        .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id))).for('update');
      if (!employee || employee.removed) return null;
      return {
        document_access: await setDocumentAccessInTx(tx, user.org_id, id, parsed.data, agent),
        change_app_records: await readRecordChangeAccess(tx, user.org_id, id),
      };
    });
    if (!managed.ok) return managementRefused(c, managed);
    if (!managed.value) return c.json(REMOVED_AGENT, 404);
    // With no live token there is nothing to change: `token: false` says so (the Developer page asks for a token first).
    return c.json(managed.value);
  } catch (err) {
    console.error('Failed to change agent document access:');
    return c.json({ error: 'Failed to change document access', code: 'INTERNAL_ERROR' }, 500);
  }
});

const accessPresetSchema = z.object({
  preset: z.enum(AGENT_ACCESS_PRESETS),
  allowed_user_ids: z.array(z.string().min(1)).optional(),
  allowed_team_ids: z.array(z.string().min(1)).optional(),
  project_ids: z.array(z.string().min(1)).nullable().optional(),
  dry_run: z.boolean().optional(),
});

async function validateAccessPresetReferences(params: {
  orgId: string;
  allowedUserIds?: string[];
  allowedTeamIds?: string[];
  projectIds?: string[] | null;
  executor?: Pick<typeof db, 'select'>;
}): Promise<string | null> {
  const executor = params.executor ?? db;

  const allowedUserIds = [...new Set(params.allowedUserIds ?? [])];
  if (allowedUserIds.length > 0) {
    const rows = await executor
      .select({ user_id: orgMembers.user_id })
      .from(orgMembers)
      .where(and(
        eq(orgMembers.org_id, params.orgId),
        eq(orgMembers.is_active, true),
        inArray(orgMembers.user_id, allowedUserIds),
      ));
    if (rows.length !== allowedUserIds.length) {
      return 'Every allowed_user_id must belong to an active member of this organization';
    }
  }

  const allowedTeamIds = [...new Set(params.allowedTeamIds ?? [])];
  if (allowedTeamIds.length > 0) {
    const rows = await executor
      .select({ id: teams.id })
      .from(teams)
      .where(and(
        eq(teams.org_id, params.orgId),
        eq(teams.is_archived, false),
        inArray(teams.id, allowedTeamIds),
      ));
    if (rows.length !== allowedTeamIds.length) {
      return 'Every allowed_team_id must reference an active team in this organization';
    }
  }

  const projectIds = [...new Set(params.projectIds ?? [])];
  if (projectIds.length > 0) {
    const rows = await executor
      .select({ id: projects.id })
      .from(projects)
      .where(and(
        eq(projects.org_id, params.orgId),
        eq(projects.is_archived, false),
        eq(projects.is_deleted, false),
        inArray(projects.id, projectIds),
      ));
    if (rows.length !== projectIds.length) {
      return 'Every project_id must reference an active project in this organization';
    }
  }

  return null;
}

// PUT /api/agent-employees/:id/access-preset — update shared agent invoke preset
// (private / team / workspace) with optional dry_run diff preview. Preserves
// existing heartbeat_overrides keys (checklist, cadence_minutes) and never
// silently widens project_ids or space_ids when omitted.
agentEmployeeRoutes.put('/:id/access-preset', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');
    const parsed = accessPresetSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const data = parsed.data;
    const nextPolicy: AgentAccessPolicy = {
      preset: data.preset,
      allowed_user_ids: data.allowed_user_ids,
      allowed_team_ids: data.allowed_team_ids,
    };

    if (data.dry_run) {
      // Who may not save it is told the same here, and nothing of who has the agent.
      const may = await manageAgent({ userId: user.id, changes: { accessPreset: true }, orgId: user.org_id, requiresOwner: false }, id, async (tx, agent) => {
        const [existing] = await tx
          .select()
          .from(agentEmployees)
          .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id), eq(agentEmployees.is_deleted, false)))
          .limit(1);
        if (!existing) {
          refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
        }
        const invalidReference = await validateAccessPresetReferences({
          orgId: user.org_id,
          allowedUserIds: data.allowed_user_ids,
          allowedTeamIds: data.allowed_team_ids,
          projectIds: data.project_ids,
          executor: tx,
        });
        if (invalidReference) throw new SettingRefused(invalidReference);
        checkPersonalAccess(existing, nextPolicy, agent.ownerLeft);
        const preview = previewAccessPresetTransition(existing, nextPolicy, data.project_ids);
        const requestsStopped = await countRequestsStoppedBy(
          tx, user.org_id, existing.id, mergeAccessPolicyIntoHeartbeatOverrides(existing.heartbeat_overrides, nextPolicy),
        );
        const audience = await accessAudienceChange(user.org_id, user.id, existing, nextPolicy, tx);
        const losesNobody = audience.loses.names.length + audience.loses.more === 0;
        return {
          ...preview, warnings: preview.warnings.filter((warning) => !losesNobody || warning !== TEAM_LOSES_IT), requests_stopped: requestsStopped, audience,
        };
      });
      if (!may.ok) return managementRefused(c, may);
      return c.json({ dry_run: true, preview: may.value });
    }

    let managed: Awaited<ReturnType<typeof manageAgent<{
      updated: typeof agentEmployees.$inferSelect;
      preview: ReturnType<typeof previewAccessPresetTransition>;
      stopped: StoppedAgentWork;
    }>>>;
    try {
      managed = await manageAgent({ userId: user.id, changes: { accessPreset: true }, orgId: user.org_id, requiresOwner: false }, id, async (tx, agent) => {
        const [current] = await tx
          .select()
          .from(agentEmployees)
          .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id), eq(agentEmployees.is_deleted, false)))
          .limit(1)
          .for('no key update');
        if (!current) {
          refuseAgentManagement({ status: 404, error: 'Agent employee not found', code: 'NOT_FOUND' });
        }

        const invalidReference = await validateAccessPresetReferences({
          orgId: user.org_id,
          allowedUserIds: data.allowed_user_ids,
          allowedTeamIds: data.allowed_team_ids,
          projectIds: data.project_ids,
          executor: tx,
        });
        if (invalidReference) throw new SettingRefused(invalidReference);

        checkPersonalAccess(current, nextPolicy, agent.ownerLeft);
        const sharing = sharesAgent(normalizeAgentAccessPolicy(nextPolicy));
        if (sharing) {
          const agent = { org_id: user.org_id, employee_id: id };
          const program = await personalProgramOf(agent, tx);
          if (program?.running) throw new PersonalProgramRunning();
          await resetPersonalProgram(tx, agent);
        }

        const preview = previewAccessPresetTransition(current, nextPolicy, data.project_ids);
        const { current: before, proposed: after } = preview;
        if ((before.preset !== 'workspace' && (
          after.preset === 'workspace' ||
          after.allowed_user_ids.some(person => !before.allowed_user_ids.includes(person)) ||
          (after.preset === 'team' && after.allowed_team_ids.some(team => before.preset !== 'team' || !before.allowed_team_ids.includes(team)))
        )) || (!before.legacy_broad_project_access && (
          after.legacy_broad_project_access || after.project_ids?.some(project => !before.project_ids?.includes(project))
        ))) requireCurrentOwner(agent);
        const mergedOverrides = mergeAccessPolicyIntoHeartbeatOverrides(current.heartbeat_overrides, nextPolicy);
        const updates: Partial<typeof agentEmployees.$inferInsert> = {
          heartbeat_overrides: sharing && agent.personal ? resetAdapterSettings(mergedOverrides) : mergedOverrides,
          ...(sharing && agent.personal ? { heartbeat_enabled: false } : {}),
        };
        if (data.project_ids !== undefined) {
          updates.project_ids = data.project_ids === null ? null : [...new Set(data.project_ids)];
        }

        const [updated] = await tx
          .update(agentEmployees)
          .set(updates)
          .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
          .returning();
        if (data.project_ids !== undefined) await endWaitingCheckIns(tx, user.org_id, id);
        const stopped = await closeStoppedAgentWorkInTx(tx, { orgId: user.org_id, employeeId: id });

        return {
          updated: updated ?? { ...current, ...updates },
          preview,
          stopped,
        };
      });
    } catch (err) {
      if (err instanceof PersonalProgramRunning) {
        return c.json({ error: 'Close the program running this agent before sharing it.', code: 'PERSONAL_PROGRAM_RUNNING' }, 409);
      }
      throw err;
    }

    if (!managed.ok) return managementRefused(c, managed);
    await finishStoppedAgentWork(managed.value.stopped);
    if (data.project_ids !== undefined) {
      invalidatePlatformContextCacheFor(id);
    }

    return c.json({
      ok: true,
      access_profile: describeAgentOperatorProfile(managed.value.updated, managed.agent.ownerLeft),
      preview: { ...managed.value.preview, requests_stopped: managed.value.stopped.requests },
    });
  } catch (err) {
    if (err instanceof SettingRefused) return c.json({ error: err.message, code: 'VALIDATION_ERROR' }, 400);
    if (err instanceof PersonalAgentOnly) return personalAgentRefused(c, err);
    console.error('Failed to update agent access preset:');
    return c.json({ error: 'Failed to update agent access preset', code: 'INTERNAL_ERROR' }, 500);
  }
});

agentEmployeeRoutes.post('/:id/regenerate-channel-token', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');

    // Keep bcrypt off the pool while concurrent rotations wait for the same account locks.
    const prepared = await prepareRotatedToken('channel');
    const managed = await manageAgent({ userId: user.id, changes: { rotateChannelToken: true }, orgId: user.org_id, requiresOwner: true }, id, async (tx, managedAgent) => {
      const employee = await employeeForNewKey(tx, user.org_id, id);
      if (!employee) return null;
      const channelToken = await issueAgentChannelToken({
        executor: tx,
        prepared,
        orgId: user.org_id,
        employeeId: employee.id,
        employeeName: employee.name,
        createdBy: user.id,
        deactivateExisting: true,
      });
      const agent = { org_id: user.org_id, employee_id: id };
      await takeOverFromEarlierProgram(tx, agent, null);
      await resetPersonalProgram(tx, agent);
      // A custom adapter can now be managed as shared. Its private tick
      // must not survive loss of the personal program marker.
      if (managedAgent.personal) {
        await tx.update(agentEmployees).set({
          heartbeat_enabled: false,
          heartbeat_overrides: sql`${agentEmployees.heartbeat_overrides} - 'heartbeat_owner' - 'heartbeat_revision' - 'trigger_owners'`,
        }).where(and(eq(agentEmployees.org_id, user.org_id), eq(agentEmployees.id, id),
          not(personalEmployeeSql())));
      }
      return { employee, channelToken };
    });
    if (!managed.ok) return managementRefused(c, managed);
    if (!managed.value) return c.json(REMOVED_AGENT, 404);
    const { employee, channelToken } = managed.value;

    return c.json({
      employee,
      channel_endpoint_url: agentChannelEndpointUrl(),
      channel_key: channelToken.raw,
      channel_token_prefix: channelToken.prefix,
    });
  } catch (err) {
    console.error('Failed to regenerate agent employee channel token:');
    return c.json({ error: 'Failed to regenerate channel token', code: 'INTERNAL_ERROR' }, 500);
  }
});

agentEmployeeRoutes.post('/:id/clone', async (c) => {
  try {
    const authorizationError = await requireOwnerOrAdmin(c);
    if (authorizationError) return authorizationError;

    const user = c.get('user');
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const cloneSchema = z.object({
      name: agentNameSchema.optional(),
      slug: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/).refine(
        (slug) => !isReservedAgentHandle(slug),
        { message: 'That handle is reserved. Choose another handle.' },
      ).optional(),
    });
    const parsed = cloneSchema.safeParse(body);
    if (!parsed.success) return invalidAgentInput(c, parsed.error);

    const [source] = await db
      .select()
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
      .limit(1);
    if (
      !source
      || isReservedDeftyEmployeeSlug(source.slug)
      || isReservedDeftyRuntimeKind(source.runtime_kind)
    ) {
      return c.json({ error: 'Agent employee not found', code: 'NOT_FOUND' }, 404);
    }

    const newId = crypto.randomUUID();
    // Cloning copies the source's configuration, so it is managing the
    // source (lib/agent-management.ts). Since M8 (the F4 consult's
    // carry-forward) a new clone gets its own user and membership, as a new
    // agent does (POST /, member role), never its source's: a document grant
    // to one agent then never reaches the other. It joins the source's
    // channels that this admin may list (not its DMs). Clones made before
    // share their source's user; document tools refuse them
    // (lib/mcp-tools/documents.ts).
    const managed = await manageAgent({ userId: user.id, changes: { clone: true }, orgId: user.org_id, requiresOwner: true }, id, async (tx) => {
      // The source as it is now, on this transaction: a change saved since
      // the read above (its tools or channels) is what the clone copies.
      const [live] = await tx
        .select()
        .from(agentEmployees)
        .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
        .limit(1);
      if (!live) throw new SettingRefused('Agent employee not found');
      const names = await workspaceAgentNames(tx, user.org_id);
      if (parsed.data.slug && names.taken(parsed.data.slug)) refuseAgentManagement(NAME_TAKEN);
      const candidate = uniqueEmployeeSlug(parsed.data.slug ?? `${live.slug}-copy`, names.slugTaken);
      let copy = `${live.name.trim()} (copy)`;
      for (let n = 2; !parsed.data.name && n <= 100 && names.taken(copy); n++) copy = `${live.name.trim()} (copy ${n})`;
      const newName = names.requireName(parsed.data.name ?? copy);
      const postingOnly = isPostMessagesOnly(live.disabled_tools);
      // A "Post messages only" clone gets the source's listed channels that
      // this admin may list (lib/agent-posting-only.ts), and joins only those.
      const listed = postingOnly
        ? [...await listableChannelIds(tx, user.org_id, user.id, live.space_ids ?? [])]
        : null;
      const [cloneUser] = await tx.insert(users).values({
        name: newName,
        is_agent: true,
        kind: 'agent',
        title: live.job_title?.trim() || roleToTitle(live.role),
        email_verified: true,
      }).returning({ id: users.id });
      await tx.insert(orgMembers).values({ org_id: source.org_id, user_id: cloneUser!.id, role: 'member' });
      // Any other clone joins the source's channels, also only those this admin
      // may list: never a private channel the admin is not in.
      const rooms = listed ?? [...await listableChannelIds(tx, user.org_id, user.id, (await tx
        .select({ id: spaceMembers.space_id })
        .from(spaceMembers)
        .where(eq(spaceMembers.user_id, live.user_id))).map((room) => room.id))];
      for (const spaceId of rooms) {
        await tx.insert(spaceMembers).values({ space_id: spaceId, user_id: cloneUser!.id }).onConflictDoNothing();
      }
      const [inserted] = await tx
        .insert(agentEmployees)
        .values({
          id: newId,
          org_id: live.org_id,
          user_id: cloneUser!.id,
          // A "Post messages only" clone keeps the listed channels this admin
          // may list; every clone keeps the source's switched-off tools and projects.
          space_ids: listed ?? (rooms.length > 0 ? rooms : null),
          project_ids: live.project_ids,
          disabled_tools: live.disabled_tools,
          name: newName,
          slug: candidate,
          role: live.role,
          runtime_kind: live.runtime_kind,
          is_byoa: true,
          job_title: live.job_title,
          wake_mode: live.wake_mode,
          avatar_url: live.avatar_url,
          system_prompt: live.system_prompt,
          expertise_description: live.expertise_description,
          connection_notes: live.connection_notes,
          starter_prompts: live.starter_prompts,
          trust_level: live.trust_level,
          max_daily_actions: live.max_daily_actions,
          // A personal copy starts without its source's authorization.
          heartbeat_enabled: isOwnAgent(live.runtime_kind) ? false : live.heartbeat_enabled,
          heartbeat_interval_min: live.heartbeat_interval_min,
          heartbeat_config: live.heartbeat_config,
          heartbeat_overrides: buildInitialEmployeeHeartbeatOverrides({}),
          daily_budget_cents: live.daily_budget_cents,
          trigger_subscriptions: live.trigger_subscriptions,
          // capability_packs column dropped (PR 4 C); not carried into the clone.
          created_by: user.id,
          // Intentionally NOT cloned: mcp_token_hash, daily_action_count/cost,
          // last_heartbeat_at. The clone is a fresh employee — its MCP token
          // must be issued separately.
        })
        .returning();
      await tx.update(users).set({ agent_employee_id: newId }).where(eq(users.id, cloneUser!.id));

      // Copy installed skills
      const sourceSkills = await tx
        .select()
        .from(agentEmployeeSkills)
        .where(eq(agentEmployeeSkills.agent_employee_id, id));
      if (sourceSkills.length > 0) {
        await tx.insert(agentEmployeeSkills).values(
          sourceSkills.map((s) => ({
            agent_employee_id: newId,
            skill_id: s.skill_id,
            installed_version: s.installed_version,
          })),
        );
      }
      return inserted;
    });
    if (!managed.ok) return managementRefused(c, managed);

    return c.json({ employee: employeeForViewer(managed.value!, user), cloned_from: id }, 201);
  } catch (err) {
    if (err instanceof SettingRefused) return c.json({ error: err.message, code: 'NOT_FOUND' }, 404);
    console.error('Failed to clone agent employee:');
    return c.json({ error: 'Failed to clone', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ─── Block 3.1 — POST /:id/save-as-template  ──────────────────────────
// Creates an agent_employee_templates row scoped to the caller's org.
// The wizard step 1 already queries templates; this just gives orgs a
// way to contribute their own entries.
agentEmployeeRoutes.post('/:id/save-as-template', async (c) => {
  try {
    const user = c.get('user');
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const saveSchema = z.object({
      slug: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/),
      name: agentNameSchema,
      description: z.string().min(1).max(1000),
      version: z.string().regex(/^\d+\.\d+\.\d+$/).default('1.0.0'),
    });
    const parsed = saveSchema.safeParse(body);
    if (!parsed.success) return invalidAgentInput(c, parsed.error);

    // The template copies the system prompt, so only someone who may see it can save one.
    const refusal = await agentSettingsRefusal(db, user, id, { adminOnly: false });
    if (refusal) return managementRefused(c, refusal);

    try {
      const managed = await manageAgent({ userId: user.id, changes: { saveTemplate: true }, orgId: user.org_id, memberAccess: 'creator', requiresOwner: false }, id, async (tx) => {
        const [source] = await tx
          .select()
          .from(agentEmployees)
          .where(and(eq(agentEmployees.id, id), eq(agentEmployees.org_id, user.org_id)))
          .limit(1);
        if (!source) refuseAgentManagement({ error: 'Agent employee not found', code: 'NOT_FOUND', status: 404 });
        const names = await workspaceAgentNames(tx, user.org_id, source);
        names.requireName(parsed.data.name);
        // Pull linked skills for defaults
        const joined = await tx
          .select({ slug: skills.slug })
          .from(agentEmployeeSkills)
          .innerJoin(skills, eq(skills.id, agentEmployeeSkills.skill_id))
          .where(eq(agentEmployeeSkills.agent_employee_id, id));

        const [inserted] = await tx
          .insert(agentEmployeeTemplates)
          .values({
            id: crypto.randomUUID(),
            org_id: user.org_id,
            slug: parsed.data.slug,
            name: parsed.data.name,
            description: parsed.data.description,
            version: parsed.data.version,
            role: source.role,
            // Bootstrap markdown: minimal stubs so the wizard can instantiate.
            soul_md: `# ${parsed.data.name}\n\n${source.system_prompt ?? ''}`,
            agents_md: '# AGENTS\nCall platform_context first.',
            user_md_template: `# USER\nOrg: {{org_name}}`,
            tools_md: '# TOOLS',
            default_tools: [],
            // capability_packs column dropped (PR 4 C); templates start with no
            // pre-set packs — the wizard lets the user configure them post-save.
            default_capability_packs: [],
            default_trust_level: source.trust_level,
            default_trigger_subscriptions: source.trigger_subscriptions ?? [],
            model_recommendation: 'anthropic/claude-sonnet-4-6',
            source: 'user',
            source_attribution: `Saved by ${user.email ?? user.id} from employee ${source.slug}`,
            is_public: false,
            created_by: user.id,
          })
          .returning();

        return { template: inserted, source_employee_id: id, linked_skill_slugs: joined.map((j) => j.slug) };
      });
      if (!managed.ok) return managementRefused(c, managed);
      return c.json(managed.value, 201);
    } catch (err) {
      const pgCode = (err as any)?.code ?? (err as any)?.cause?.code;
      if (pgCode === '23505') {
        return c.json({ error: 'A template with this slug already exists in your org', code: 'DUPLICATE_SLUG' }, 409);
      }
      throw err;
    }
  } catch (err) {
    console.error('Failed to save as template:');
    return c.json({ error: 'Failed to save as template', code: 'INTERNAL_ERROR' }, 500);
  }
});

