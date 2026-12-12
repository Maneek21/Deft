import { Hono } from 'hono';
import { eq, and, inArray, or, sql } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { db } from '../lib/db.js';
import { documentTextParamsForViewer } from '../lib/document-draft-params.js';
import { apiKeys, agentEmployees, agentActions, orgMembers, spaceMembers, spaces } from '@deft/db/schema';
import { executeToolCall } from '../lib/agent-context.js';
import { shouldAutoExecute, getApprovalTier } from '../lib/agent-approval.js';
import { executeActionDirect, prepareCreateTaskRecordLink } from '../lib/agent-actions.js';
import { ACTION_TOOLS } from '../lib/agent-tools.js';
import { isAgentToolDisabled } from '../lib/agent-tool-policy.js';
import { isPostMessagesOnly } from '../lib/agent-posting-only.js';
import { sourceMessageRoomSql, visibleAgentActionSourceSql } from '../lib/module-action-visibility.js';
import { actionPlanRoomsReadableSql } from '../lib/plan-room-access.js';
import { visibleCaptureActionSql } from '../lib/agent-action-visibility.js';
import { resolveSpaceTargetFromRows } from '../lib/resolve-space-target.js';
import { noProjectForNewTask } from '../lib/mcp-tools/employee-project-access.js';
import { employeeCanAccessSpace } from '../lib/mcp-tools/employee-space-access.js';
import { messagePost } from '../lib/mcp-tools/writes.js';
import type { ToolContext, TrustLevel } from '../lib/mcp-tools/types.js';
import { chargeEmployeeChatPost, checkEmployeeChatPost, employeeChatPostToolError } from '../lib/employee-chat-post-guard.js';

export const mcpServerRoutes = new Hono();

// ═══ DEPRECATION (Path C Phase 3) ═══
//
// The /mcp surface pre-dates the standard MCP protocol endpoint at
// /api/mcp/v1. Every /mcp response now carries the RFC-8594 deprecation
// headers + a Link relation pointing at the replacement route so
// integrators see it in their HTTP client logs.
//
// Sunset date: 2026-07-19 (≈90 days from initial deprecation).
// Before sunset, Phase 4 deletes this file + route mount.
const SUNSET_DATE = 'Sun, 19 Jul 2026 00:00:00 GMT';
mcpServerRoutes.use('*', async (c, next) => {
  await next();
  c.res.headers.set('Deprecation', 'true');
  c.res.headers.set('Sunset', SUNSET_DATE);
  c.res.headers.set(
    'Link',
    '</api/mcp/v1>; rel="successor-version"; title="Standard MCP streamable-http endpoint"',
  );
});

// ═══ TOOL DEFINITIONS ═══

const READ_TOOLS = [
  { name: 'deft_search_tasks', description: 'Search tasks by query, status, assignee, project', permission: 'read' },
  { name: 'deft_get_task_detail', description: 'Get full detail of a specific task', permission: 'read' },
  { name: 'deft_search_messages', description: 'Search messages across spaces', permission: 'read' },
  { name: 'deft_search_knowledge', description: 'Search knowledge entries', permission: 'read' },
  { name: 'deft_wiki_search', description: 'Search wiki pages', permission: 'read' },
  { name: 'deft_wiki_read', description: 'Read a wiki page by slug or ID', permission: 'read' },
  { name: 'deft_get_project_progress', description: 'Get project progress summary', permission: 'read' },
  { name: 'deft_get_team_workload', description: 'Get team workload distribution', permission: 'read' },
] as const;

const WRITE_TOOLS = [
  { name: 'deft_create_task', description: 'Create a new task', permission: 'write' },
  { name: 'deft_update_task_status', description: 'Update a task status', permission: 'write' },
  { name: 'deft_assign_task', description: 'Assign a task to a user', permission: 'write' },
  { name: 'deft_post_message', description: 'Post a message to a space', permission: 'write' },
  { name: 'deft_add_knowledge', description: 'Add a knowledge entry', permission: 'write' },
  { name: 'deft_wiki_write', description: 'Create or update a wiki page', permission: 'write' },
] as const;

const ALL_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS];

// ═══ AUTHENTICATION ═══

type ApiKeyRecord = typeof apiKeys.$inferSelect;

async function authenticateApiKey(authorization: string | undefined): Promise<ApiKeyRecord | null> {
  if (!authorization?.startsWith('Bearer ')) return null;

  const token = authorization.slice(7);
  if (!token || token.length < 12) return null;

  const prefix = token.slice(0, 12);

  const [keyRecord] = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.key_prefix, prefix), eq(apiKeys.is_active, true)))
    .limit(1);

  if (!keyRecord) return null;

  const valid = await bcrypt.compare(token, keyRecord.key_hash);
  if (!valid) return null;

  // Check expiry
  if (keyRecord.expires_at && new Date(keyRecord.expires_at) < new Date()) {
    return null;
  }

  return keyRecord;
}

type ApiKeyActor = {
  userId: string;
  trustLevel: 'conservative' | 'standard' | 'autonomous';
  agentEmployeeId?: string;
  disabledTools: string[];
};

async function resolveActiveApiKeyActor(keyRecord: ApiKeyRecord): Promise<ApiKeyActor | null> {
  if (!keyRecord.agent_employee_id) {
    return { userId: keyRecord.created_by, trustLevel: 'conservative', disabledTools: [] };
  }

  const [employee] = await db
    .select({
      id: agentEmployees.id,
      user_id: agentEmployees.user_id,
      trust_level: agentEmployees.trust_level,
      disabled_tools: agentEmployees.disabled_tools,
    })
    .from(agentEmployees)
    .where(and(
      eq(agentEmployees.id, keyRecord.agent_employee_id),
      eq(agentEmployees.org_id, keyRecord.org_id),
      eq(agentEmployees.is_active, true),
      eq(agentEmployees.is_deleted, false),
    ))
    .limit(1);

  if (!employee) return null;
  return {
    userId: employee.user_id,
    trustLevel: employee.trust_level,
    agentEmployeeId: employee.id,
    disabledTools: employee.disabled_tools ?? [],
  };
}

// ═══ RATE LIMITING (in-memory) ═══

interface RateWindow {
  minuteCount: number;
  minuteWindowStart: number;
  dayCount: number;
  dayWindowStart: number;
}

const rateLimits = new Map<string, RateWindow>();

function checkRateLimit(keyId: string, perMinute: number, perDay: number): boolean {
  const now = Date.now();
  let window = rateLimits.get(keyId);

  if (!window) {
    window = { minuteCount: 0, minuteWindowStart: now, dayCount: 0, dayWindowStart: now };
    rateLimits.set(keyId, window);
  }

  // Reset minute window if expired
  if (now - window.minuteWindowStart > 60_000) {
    window.minuteCount = 0;
    window.minuteWindowStart = now;
  }

  // Reset day window if expired
  if (now - window.dayWindowStart > 86_400_000) {
    window.dayCount = 0;
    window.dayWindowStart = now;
  }

  if (window.minuteCount >= perMinute || window.dayCount >= perDay) {
    return false;
  }

  window.minuteCount++;
  window.dayCount++;
  return true;
}

// ═══ EMPLOYEE CHAT POST ═══

const LEGACY_POST_TARGET_UNAVAILABLE = 'Space was not found or is not accessible to this agent employee.';

type LegacyActionResult = { success: boolean; result: unknown; error?: string };

/**
 * `deft_post_message` for an agent-employee key: resolve the legacy
 * `space_name` / `space_id` target, then post through the MCP v1
 * `message_post` handler so membership, the approval exemption and every
 * shared guard rail are identical to MCP v1. This path has no dispatchTool,
 * so the shared guard charges the daily action slot here.
 */
async function legacyEmployeePostMessage(
  orgId: string,
  employeeId: string,
  trustLevel: TrustLevel,
  params: Record<string, any>,
): Promise<{ pending: string } | { result: LegacyActionResult }> {
  const fail = (error: string) => ({ result: { success: false, result: null, error } });
  const content = typeof params.content === 'string' ? params.content : '';
  if (!content.trim()) return fail('post_message requires content');

  const guard = await checkEmployeeChatPost({ orgId, employeeId, parentId: null, onUnhealthy: 'queue' });
  if (!guard.ok) return fail(employeeChatPostToolError(guard));

  // Resolve only among spaces this employee can access, so an inaccessible
  // match neither makes a name ambiguous nor is revealed by the response.
  const accessibleSpaces = await db
    .select({ id: spaces.id, name: spaces.name, type: spaces.type, is_archived: spaces.is_archived })
    .from(spaces)
    .where(and(
      eq(spaces.org_id, orgId),
      eq(spaces.is_archived, false),
      or(
        eq(spaces.type, 'public'),
        inArray(spaces.id, db.select({ id: spaceMembers.space_id }).from(spaceMembers)
          .where(eq(spaceMembers.user_id, guard.poster.userId))),
      ),
    ));
  const resolved = resolveSpaceTargetFromRows(accessibleSpaces, {
    spaceId: params.space_id ?? params.resolved_space_id,
    spaceName: params.space_name,
  });
  if (resolved.status !== 'resolved' || !(await employeeCanAccessSpace(employeeId, orgId, resolved.space.id))) {
    return fail(resolved.status === 'ambiguous'
      ? 'More than one space matches this name; pass space_id instead.'
      : LEGACY_POST_TARGET_UNAVAILABLE);
  }

  const charge = await chargeEmployeeChatPost(orgId, employeeId);
  if (!charge.ok) return fail(employeeChatPostToolError(charge));

  const ctx: ToolContext = {
    org_id: orgId,
    employee_id: employeeId,
    employee_slug: guard.poster.slug,
    trust_level: trustLevel,
  };
  const toolResult = await messagePost(
    { caller_employee_slug: guard.poster.slug, space_id: resolved.space.id, content },
    ctx,
  );
  const text = toolResult.content[0]?.text ?? '';
  if (toolResult.isError) return fail(text || 'post_message failed');
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return fail('post_message returned an unreadable result');
  }
  if (parsed.status === 'queued_for_approval' && typeof parsed.approval_id === 'string') {
    return { pending: parsed.approval_id };
  }
  return {
    result: {
      success: true,
      result: { message_id: parsed.id, space_id: resolved.space.id, space: resolved.space.name },
    },
  };
}

// ═══ ENDPOINTS ═══

// Permission matcher: accept either the bare verb ("read"/"write") OR any
// namespaced variant ("read:tasks"/"write:messages"). The BYOA wizard issues
// namespaced permissions by default, the earlier REST-integration flow used
// bare verbs. Both are valid; filter to tools whose verb matches.
function keyGrantsPermission(permissions: string[], toolPerm: string): boolean {
  for (const p of permissions) {
    if (p === toolPerm) return true;
    if (p.startsWith(`${toolPerm}:`)) return true;
  }
  return false;
}

// GET /tools — List available tools for this API key
mcpServerRoutes.get('/tools', async (c) => {
  const keyRecord = await authenticateApiKey(c.req.header('Authorization'));
  if (!keyRecord) {
    return c.json({ error: { code: 'unauthorized', message: 'Invalid or expired API key' } }, 401);
  }
  const actor = await resolveActiveApiKeyActor(keyRecord);
  if (!actor) {
    return c.json({ error: { code: 'forbidden', message: 'Agent employee is inactive or unavailable' } }, 403);
  }

  const tools = ALL_TOOLS.filter((tool) => (
    keyGrantsPermission(keyRecord.permissions, tool.permission)
    // The legacy route's tools are never Deft's exact posting tools, so a
    // "Post messages only" key lists none here (lib/agent-posting-only.ts).
    && !isAgentToolDisabled(actor.disabledTools, tool.name.replace(/^deft_/, ''), undefined, { source: 'external' })
  ));

  return c.json({ tools });
});

// POST /call — Execute a tool
mcpServerRoutes.post('/call', async (c) => {
  // 1. Authenticate
  const keyRecord = await authenticateApiKey(c.req.header('Authorization'));
  if (!keyRecord) {
    return c.json({ error: { code: 'unauthorized', message: 'Invalid or expired API key' } }, 401);
  }

  // 2. Rate limit
  if (!checkRateLimit(keyRecord.id, keyRecord.rate_limit_per_minute, keyRecord.rate_limit_per_day)) {
    return c.json({ error: { code: 'rate_limited', message: 'Rate limit exceeded', retry_after: 60 } }, 429);
  }

  // 3. Parse request
  const body = await c.req.json<{ tool: string; params: Record<string, any> }>();
  if (!body.tool || typeof body.tool !== 'string') {
    return c.json({ error: { code: 'bad_request', message: 'Missing or invalid tool name' } }, 400);
  }

  const toolDef = ALL_TOOLS.find((t) => t.name === body.tool);
  if (!toolDef) {
    return c.json({ error: { code: 'not_found', message: `Unknown tool: ${body.tool}` } }, 404);
  }

  // 4. Check permission — bare verb OR any namespaced variant.
  if (!keyGrantsPermission(keyRecord.permissions, toolDef.permission)) {
    return c.json({ error: { code: 'forbidden', message: 'Tool not permitted for this API key' } }, 403);
  }

  // Strip deft_ prefix to get the internal tool name
  const internalToolName = body.tool.replace(/^deft_/, '');
  const params = body.params ?? {};
  const orgId = keyRecord.org_id;

  // 5. Resolve agent employee for trust level. This repeats the check on
  // every endpoint so pausing/deleting an employee revokes its legacy key
  // immediately without waiting for token expiry.
  const actor = await resolveActiveApiKeyActor(keyRecord);
  if (!actor) {
    return c.json({ error: { code: 'forbidden', message: 'Agent employee is inactive or unavailable' } }, 403);
  }
  const { userId, trustLevel, agentEmployeeId } = actor;
  if (isAgentToolDisabled(actor.disabledTools, internalToolName, undefined, { source: 'external' })) {
    return c.json({ error: { code: 'forbidden', message: `Tool '${internalToolName}' is disabled for this agent employee` } }, 403);
  }

  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return c.json({ error: { code: 'bad_request', message: 'params must be an object' } }, 400);
  }
  // Guard only inputs dereferenced without a fallback on these read paths:
  // get_task_detail calls task_identifier.match(); search_knowledge calls
  // retrieveContext -> cleanQuery -> query.replace(). Empty strings are safe.
  // Other legacy handlers keep their own aliases, defaults and clean errors.
  if (internalToolName === 'get_task_detail' && typeof params.task_identifier !== 'string') {
    return c.json({ error: { code: 'bad_request', message: 'Missing or invalid parameter: task_identifier must be a string' } }, 400);
  }
  if (internalToolName === 'search_knowledge' && typeof params.query !== 'string') {
    return c.json({ error: { code: 'bad_request', message: 'Missing or invalid parameter: query must be a string' } }, 400);
  }

  let result: any;

  // 6a. An agent employee's own chat post takes the same path, rules and
  // guard rails as MCP v1 `message_post` (no approval while healthy at any
  // trust level; membership, storm detector, circuit breaker, daily cap).
  if (internalToolName === 'post_message' && agentEmployeeId) {
    const posted = await legacyEmployeePostMessage(orgId, agentEmployeeId, trustLevel, params);
    if ('pending' in posted) {
      return c.json({ status: 'pending_approval', action_id: posted.pending });
    }
    result = posted.result;
  } else if (ACTION_TOOLS.has(internalToolName)) {
    // Nobody is asked to approve a task that has no project to go to.
    const noProject = internalToolName === 'create_task' ? await noProjectForNewTask(orgId, userId, agentEmployeeId) : null;
    if (noProject) return c.json({ error: { code: 'bad_request', message: noProject } }, 400);
    if (shouldAutoExecute(internalToolName, trustLevel)) {
      const tier = getApprovalTier(internalToolName);
      const actionResult = await executeActionDirect(
        internalToolName,
        params,
        orgId,
        userId,
        null, // no conversation
        tier,
        { agentEmployeeId, source: 'mcp_api' },
      );
      result = actionResult;
    } else {
      // Create pending action for approval. A task for an App record gets the
      // same record and link checks (and checked title) as every other proposal.
      try {
        await prepareCreateTaskRecordLink(internalToolName, params, orgId, userId, agentEmployeeId);
      } catch {
        return c.json({ error: { code: 'bad_request', message: 'The task cannot be linked to that App record: it was not found, or linking to it is not allowed' } }, 400);
      }
      const tier = getApprovalTier(internalToolName);
      const [actionRecord] = await db
        .insert(agentActions)
        .values({
          org_id: orgId,
          user_id: userId,
          conversation_id: null,
          action: internalToolName,
          params, ...await (await import('../lib/wiki-proposal-target.js')).wikiProposalTargetValues(internalToolName, params, orgId, userId),
          approval_tier: tier,
          approval_status: 'pending',
          ...(agentEmployeeId ? { agent_employee_id: agentEmployeeId } : {}),
          source: 'mcp_api',
        })
        .returning();

      return c.json({ status: 'pending_approval', action_id: actionRecord!.id });
    }
  } else {
    // 7. Read tools — execute directly
    const toolResult = await executeToolCall(
      internalToolName,
      params,
      orgId,
      userId,
      undefined,
      agentEmployeeId,
    );
    result = toolResult.result;
  }

  // 8. Update usage stats
  await db
    .update(apiKeys)
    .set({
      last_used_at: new Date(),
      request_count: sql`${apiKeys.request_count} + 1`,
    })
    .where(eq(apiKeys.id, keyRecord.id));

  return c.json({ status: 'ok', result });
});

// GET /actions/:id/status — Poll action approval status
mcpServerRoutes.get('/actions/:id/status', async (c) => {
  const keyRecord = await authenticateApiKey(c.req.header('Authorization'));
  if (!keyRecord) {
    return c.json({ error: { code: 'unauthorized', message: 'Invalid or expired API key' } }, 401);
  }
  const actor = await resolveActiveApiKeyActor(keyRecord);
  if (!actor) {
    return c.json({ error: { code: 'forbidden', message: 'Agent employee is inactive or unavailable' } }, 403);
  }
  // "Post messages only" covers every key the employee has: no reads.
  if (isPostMessagesOnly(actor.disabledTools)) {
    return c.json({ error: { code: 'forbidden', message: 'This employee can only post messages' } }, 403);
  }

  const actionId = c.req.param('id');
  // A person's own key: owners/admins keep their action history as on the
  // web; a member or guest reads an action only while they can still read
  // the rooms it came from (check 13). The role is read in the same statement.
  const keepsHistory = sql`EXISTS (SELECT 1 FROM ${orgMembers}
    WHERE ${orgMembers.org_id} = ${keyRecord.org_id} AND ${orgMembers.user_id} = ${actor.userId}
      AND ${orgMembers.is_active} = true AND ${orgMembers.role} IN ('owner', 'admin'))`;
  const [action] = await db
    .select({
      id: agentActions.id,
      action: agentActions.action,
      approval_status: agentActions.approval_status,
      result: agentActions.result,
      error: agentActions.error,
      executed_at: agentActions.executed_at,
      created_at: agentActions.created_at,
    })
    .from(agentActions)
    .where(and(
      eq(agentActions.id, actionId),
      eq(agentActions.org_id, keyRecord.org_id),
      actor.agentEmployeeId
        ? eq(agentActions.agent_employee_id, actor.agentEmployeeId)
        : eq(agentActions.user_id, actor.userId),
      visibleAgentActionSourceSql({ userId: actor.userId, orgId: keyRecord.org_id }),
      actor.agentEmployeeId ? undefined : visibleCaptureActionSql({ id: actor.userId, org_id: keyRecord.org_id }),
      actor.agentEmployeeId ? undefined : or(keepsHistory, sourceMessageRoomSql(actor.userId, 'history')),
      // An employee's key: no step of a plan whose creator lost one of its
      // rooms (DFX3).
      actor.agentEmployeeId ? actionPlanRoomsReadableSql() : undefined,
    ))
    .limit(1);

  if (!action) {
    return c.json({ error: { code: 'not_found', message: 'Action not found' } }, 404);
  }

  // M7 fix round 5: a draft tool's result is shown as references (it names the document).
  return c.json(documentTextParamsForViewer(action, actor.userId));
});
