import { notSomebodyElsesAgentSql } from './agent-owner-rule.js';
import { agentUsageShownSql } from './agent-diagnostics.js';
import { AGENT_TOOL_REFUSED, INVALID_FILTER } from './lookup-refusal.js';
import { cutText } from './plain-text.js';
import { nameOrderSql } from './name-order.js';
import { signOffForAgent } from './task-sign-offs.js';
import { taskDescriptionText } from '@deft/shared/rich-text';
import { isConversationMessageSql, isNotHiddenMessageSql } from './thread-turns.js';
import { isKnowledgePageTooLong, KNOWLEDGE_PAGE_TOO_LONG_ERROR } from '@deft/shared';
import { knowledgeTextBy } from './defty-pictures.js';
import { executeNativeMentionRuntimeTool } from './native-mention-runtime-tools.js';
import { AGENT_ATTENTION_REFUSAL, AGENT_ATTENTION_TOOLS, NATIVE_MENTION_PERSON_TOOL_SCHEMAS } from './native-mention-agent-contract.js';
import { executeModuleReadOperation, isModuleReadOperation } from './module-read-operations.js';
import { executeRuntimeWorkflowTool, isRuntimeWorkflowTool } from './app-runtime-workflow-tools.js';
import { loadAuthorizedAppDiscovery } from './app-discovery.js';
import { db } from './db.js';
import { currentDailyUsage } from './agent-daily-limit.js';
import { latestPersonalMemoryIds, savePersonalMemory } from './personal-memory.js';
import {
  messages,
  users,
  tasks,
  taskAssignees,
  projects,
  taskComments,
  taskActivity,
  taskRelationships,
  spaces,
  spaceMembers,
  orgMembers,
  events,
  agentMemory,

  peopleExpertise,
  peopleInteractions,
  peoplePatterns,
  peopleRelationships,
  burnoutAlerts,
  wikiPages,
  wikiLinks,
  wikiPageVersions,
  wikiCitations,
  wikiOpsLog,
  agentEmployees,
  agentActions,
} from '@deft/db/schema';
import { getMCPToolsForAgent, parseMCPToolName } from './mcp-tools.js';
import { isDestructiveAction } from './agent-approval.js';
import { decisionState } from './wiki-low-confidence.js';
import { resolveVisibleWikiSlugs, visibleWikiPageCondition } from './wiki-visibility.js';
import { insertWikiPageWithRetry, newWikiPageBaseSlug } from './wiki-page-slug.js';
import { GUEST_ORG_MEMORY_CODE, GUEST_ORG_MEMORY_ERROR, isGuestMember, orgAgentMemoryReadableSql } from './guest-org-memory.js';
import { logDeprecatedNoteTool, readCanvasDocument, readNoteDocument, searchNoteDocuments, WRITE_CANVAS_RETIRED_ERROR } from './legacy-notes.js';
import { runDocumentReadTool } from './agent-document-tools.js';
import { deftyReader } from './document-agent-reads.js';
import { readSheetRangeForAgent } from './sheet-agent-tools.js';
import { holdDocumentToolResponse, type DocumentRef, type WithheldRef } from './document-audience.js';
import { guardedSpaceIdSql } from './wiki-provenance.js';
import { capabilityService } from './capability-service.js';
import { eq, and, ilike, asc, desc, sql, lt, gte, inArray, or, type SQL, type SQLWrapper } from 'drizzle-orm';
import { unionAll } from 'drizzle-orm/pg-core';
import { messageAuthorForAgents } from './message-author-for-agents.js';
import { resolveReadableRoom, retrieveContext, retrievedWikiAudienceCondition, startContextEmbedding, type ContextEmbedding } from './retrieve-context.js';
import { publicSpaceVisibleSql, readableSpaceSql } from './space-visibility.js';
import { escapeSearchLike } from './search-like.js';
import { messageSearchMatch } from './message-search-match.js';
import { isManager } from '../middleware/privacy-guard.js';
import { velocityCalculator, workloadAnalyzer, skillsGapAnalyzer } from '../services/team-analytics.js';
import { generateOneOnePrep } from '../services/oneone-prep.js';
import { createPlanRow } from './agent-plans.js';
import { resolveAssigneeWithMatches } from './resolve-assignee.js';
import { peopleViewer } from './people-visibility.js';
import { fullWorkspaceViewSql, sharedSpacePeopleSql } from './people-visibility-sql.js';
import { toldTaskActivitySql, toldTaskActivityValueSql, visibleTaskCondition } from './task-visibility.js';
import { visibleListedProjectSql, visibleProjectSql } from './project-visibility.js';
import { latestProjectUpdateText } from './project-updates.js';
import { allowedNextStatuses } from './task-status-machine.js';
import { isTaskStatus, TASK_STATUS_MESSAGE, taskPriorityError } from './task-priority.js';
import { getProjectResolvedConfig } from './project-resolved-config.js';
import {
  agentToolPolicyError,
  getActiveAgentToolPolicy,
} from './agent-tool-policy.js';
import {
  deftyModuleActor,
  employeeModuleActor,
} from './module-service.js';
import { requireActiveOrgMembership } from './org-membership.js';
import { withContentVisible } from './action-content.js';
import { redactActionContent, visibleModuleActionSql } from './module-action-visibility.js';
import { actionPlanRoomsReadableSql } from './plan-room-access.js';
import { visibleCaptureActionSql } from './agent-action-visibility.js';
import {
  actionInAgentProjectsSql,
  loadEmployeeProjectAccess,
  type EmployeeProjectAccess,
} from './mcp-tools/employee-project-access.js';
import {
  APP_ACTION_OPERATION_NAMES,
  executeAppActionOperation,
} from './app-action-operations.js';
import { buildNativeAppActionActor } from './agent-app-action-actor.js';
import { assertNobodyBehindAgent, personBehindAgent } from './person-behind-agent.js';
import { resolveNativeWikiReader, readNativeWiki, searchNativeWiki, writableNativeWikiPageCondition, wrongPageFilter } from './native-wiki-owner.js';
import { liveHumanCalendarEventCondition, liveEmployeeCalendarEventCondition } from './calendar-event-visibility.js';
import { withMeetingChannels } from './meeting-link.js';
import { DAYS_ROW_LIMIT, eventsOnDays } from './event-repeat.js';
import { calendarDayInZone, getDayBoundaries, overdueSql, resolveViewerTimezone } from './task-dates.js';
import { finishedDaysAsked, workloadByPerson, workloadDays } from './team-workload.js';
import { deftyMessageCitation, deftyMessageSourceLabel } from './defty-message-source.js';
import { canonicalDeftyEmployeeCondition } from './defty-identity.js';
import { documentTextParamsForViewer } from './document-draft-params.js';
import {
  AUDIENCE_HELD_READS, DOCUMENT_HELD_READS, SHARED_CONVERSATION_READ_UNAVAILABLE, SHARED_CONVERSATION_REFUSAL, SHARED_CONVERSATION_TOOLS,
  answersAsDefty, deftyConversationAudience, fullWorkspaceViewForAudienceSql, personVisibleToAudienceSql, projectVisibleToAudienceSql, roomReadableByAudience, roomReadableByAudienceSql,
  sharedAudience, taskVisibleToAudienceSql, type DeftyAudience,
} from './defty-audience.js';
import { compactAdditionalAssigneesByTask, type CompactAdditionalAssigneesActor } from './task-additional-assignees.js';

// Workspace-wide views of people and of the agent roster: a guest sees only
// the people who share a space with them, so Defty does not run these for one.
const GUEST_REFUSED_PEOPLE_TOOLS = new Set([
  'get_team_workload', 'get_user_activity', 'get_workload_balance', 'find_expert', 'get_team_dynamics',
  'get_team_performance', 'analyze_skills_gap', 'list_agent_employees', 'get_agent_economics',
]);

type Citation = { type: string; id: string; title: string; url?: string };

export async function buildModuleReadActor(
  orgId: string,
  userId: string,
  context?: {
    conversationId?: string;
    actionId?: string;
    agentEmployeeId?: string;
  },
) {
  // Defty reads as the person who asks, also under its own agent row.
  if (context?.agentEmployeeId && !(await answersAsDefty(orgId, context.agentEmployeeId))) {
    const policy = await getActiveAgentToolPolicy(orgId, context.agentEmployeeId);
    if (!policy) {
      throw new Error('Agent employee is inactive, deleted, or outside this organization');
    }
    return employeeModuleActor({
      orgId,
      employeeId: context.agentEmployeeId,
      trustLevel: policy.trustLevel,
      source: 'runtime',
      ...(context.actionId ? { actionId: context.actionId } : {}),
    });
  }
  const membership = await requireActiveOrgMembership(orgId, userId);
  return deftyModuleActor({
    orgId,
    userId,
    role: membership.role,
    ...(context?.conversationId ? { conversationId: context.conversationId } : {}),
    ...(context?.actionId ? { actionId: context.actionId } : {}),
  });
}

/** The records and actions of installed apps: for members, so not for a guest or somebody who left. */
const OF_AN_APP = /^(module|capability|app)_/;

// Activity includes replies. Exclude the hidden ids in the same time window
// via the partial index, without reading the contents of large work steps.
function visibleActivitySince(since: Date): SQL {
  return sql`${messages.created_at} >= ${sql.param(since, messages.created_at)}
    AND NOT EXISTS (SELECT 1 FROM messages step
      WHERE step.org_id = ${messages.org_id}
        AND step.created_at >= ${sql.param(since, messages.created_at)}
        AND step.created_at = ${messages.created_at}
        AND step.id = ${messages.id}
        AND step.metadata->'hidden' = 'true'::jsonb)`;
}

type PlanOrigin = { sourceMessageId?: string; originTaskId?: string; createdVia?: 'api' };

/**
 * Runs one of Defty's (or an employee's) tools. For Defty in a conversation
 * other people can read, the read is held to every reader (defty-audience.ts):
 * a tool outside SHARED_CONVERSATION_TOOLS is refused, and a held read
 * returns only what every reader can see, with `withheld` set when that left
 * something out. `audience` is the turn's readers, worked out once by the
 * caller; without it they are worked out here. For an employee's MCP read
 * (no conversation) it is who reads the answer of the request the employee
 * works on (mcp-tools/room-reads.ts), and the same checks hold the read.
 */
export async function executeToolCall(
  toolName: string,
  params: Record<string, any>,
  orgId: string,
  _userId: string,
  conversationId?: string,
  agentEmployeeId?: string,
  /** Set only by the plan executor for a plan's own create_plan step (DFX3). */
  planOrigin?: PlanOrigin,
  audience?: DeftyAudience | null,
  // `withheld`: a check held to the readers left something out, so the reply
  // ends with LEFT_OUT_LINE (#629). `withheldDocuments`: what a document tool
  // left out of `result` in a shared conversation (lib/document-audience.ts),
  // for the asker's private notice; `shown`: what `result` shows of documents
  // and drives, re-checked when the reply is written.
  // `sharedConversationRefused`: set only by the audience gate below (#642),
  // never from a tool's result. The runner hands the refusal back to the model
  // and posts the fixed refusal only when the turn read nothing (169).
): Promise<ToolCallResponse & { withheld?: boolean; sharedConversationRefused?: true }> {
  // write_canvas is retired (CONN-A1): no longer an action, a model's call
  // lands here and is answered before anything is read, the room and its
  // readers included, in every conversation.
  if (toolName === 'write_canvas') return { result: { error: WRITE_CANVAS_RETIRED_ERROR, code: 'TOOL_RETIRED' }, citations: [] };
  // An agent's own mentions, whoever's run this is: it reads them over its own connection only.
  if (AGENT_ATTENTION_TOOLS.has(toolName)) return { result: { error: AGENT_ATTENTION_REFUSAL, code: 'AGENT_OWN_MENTIONS' }, citations: [] };
  // A step of a plan that is given to an agent: its maker gets the result, so it shows what both of them may see.
  // Documents are read as the maker already, and held as before.
  const person = await personBehindAgent(orgId, _userId, agentEmployeeId);
  if (person) {
    if ((person.narrowReaderIds.length > 0 || !person.readerIds.length) && OF_AN_APP.test(toolName)) return { result: { error: 'Apps are open to workspace members.', code: 'NOT_AVAILABLE_TO_GUESTS' }, citations: [] };
    return executeToolCallFor(toolName, params, orgId, _userId, conversationId, agentEmployeeId, planOrigin, person, null);
  }
  if (agentEmployeeId && !conversationId && sharedAudience(audience)) {
    return executeToolCallFor(toolName, params, orgId, _userId, conversationId, agentEmployeeId, planOrigin, audience!, audience!);
  }
  const turnAudience = conversationId && await answersAsDefty(orgId, agentEmployeeId)
    ? (audience && audience.orgId === orgId && audience.conversationId === conversationId && audience.askerId === _userId
      ? audience
      : await deftyConversationAudience(orgId, conversationId, _userId))
    : null;
  const held = sharedAudience(turnAudience);
  if (!held) return executeToolCallFor(toolName, params, orgId, _userId, conversationId, agentEmployeeId, planOrigin, null, turnAudience);
  if (!SHARED_CONVERSATION_TOOLS.has(toolName)) {
    return { result: { error: SHARED_CONVERSATION_REFUSAL, code: SHARED_CONVERSATION_READ_UNAVAILABLE }, citations: [], sharedConversationRefused: true };
  }
  // Compare both reads at the same instant so a minute boundary cannot look like a withheld message.
  const searchTime = new Date();
  // Both reads search with the same query: its embedding is asked for once, by the first that needs it.
  let embedding: ContextEmbedding | null = null;
  const embeddingOnce: typeof startContextEmbedding = (search) => (embedding ??= startContextEmbedding(search));
  const response = await executeToolCallFor(toolName, params, orgId, _userId, conversationId, agentEmployeeId, planOrigin, held, held, searchTime, embeddingOnce);
  // A document read is held by the documents rule (lib/document-audience.ts:
  // shown only when every reader can open the document), which reports what
  // it held back. That is the signal: the asker's own read is not run again.
  // Review C1: the signal is explicit, so what leaves no withheld reference
  // counts too (read_canvas's room check, a drive name taken out).
  if (DOCUMENT_HELD_READS.has(toolName)) return response.withheld || response.withheldDocuments?.length ? { ...response, withheld: true } : response;
  if (!AUDIENCE_HELD_READS.has(toolName)) return response;
  // Did the readers' check leave anything out? The asker's own read is run
  // only to compare: its result never leaves this function.
  let withheld = false;
  try {
    const asker = await executeToolCallFor(toolName, params, orgId, _userId, conversationId, agentEmployeeId, planOrigin, null, turnAudience, searchTime, embeddingOnce);
    withheld = JSON.stringify(asker.result) !== JSON.stringify(response.result);
  } catch {
    withheld = false;
  }
  return withheld ? { ...response, withheld: true } : response;
}

/**
 * `withheld` here: the read held something back from the readers (a document
 * read's explicit left-out signal, review C1); `withheldDocuments` lists the
 * document and drive references it withheld.
 */
type ToolCallResponse = { result: any; citations: Citation[]; withheld?: boolean; withheldDocuments?: WithheldRef[]; shown?: DocumentRef[] };

async function executeToolCallFor(
  toolName: string,
  params: Record<string, any>,
  orgId: string,
  _userId: string,
  conversationId: string | undefined,
  agentEmployeeId: string | undefined,
  planOrigin: PlanOrigin | undefined,
  /** The readers of a shared conversation, or null: every read below is held to them. */
  audience: DeftyAudience | null,
  /**
   * The readers the document tools hold their results to (#629 merge, M-R1:
   * the same readers as every other read). The turn's audience for Defty,
   * shared or not; null for a run that isn't Defty's, whose document results
   * are still held, to the readers worked out by deftyConversationAudience.
   */
  documentAudience: DeftyAudience | null,
  searchTime = new Date(),
  embeddingFor = startContextEmbedding,
): Promise<ToolCallResponse> {
  const policyError = await agentToolPolicyError(orgId, agentEmployeeId, toolName);
  if (policyError) return { result: { error: policyError, code: AGENT_TOOL_REFUSED }, citations: [] };

  // A document tool's response, held to the conversation's readers before the
  // model sees it (lib/document-audience.ts): what not every reader can open
  // comes back as `{ id, withheld: true }`, or not at all in a list, and is listed in `withheldDocuments`;
  // `withheld` is set when the hold took anything out (review C1).
  const holdDocuments = async (response: { result: any; citations: Citation[] }): Promise<ToolCallResponse> => {
    const { withheld, leftOut, ...held } = await holdDocumentToolResponse({
      orgId, askerId: _userId, conversationId, toolName, response, audience: documentAudience,
    });
    return { ...held, withheldDocuments: withheld, ...(leftOut ? { withheld: true } : {}) };
  };

  // A list of documents, notes or drives. In a shared conversation its rows are the ones every reader can open, chosen
  // before the limit; the asker's own list is read only for the private notice of what was left out.
  const holdDocumentList = async (read: (readers?: DeftyAudience) => Promise<{ result: any; citations: Citation[] }>): Promise<ToolCallResponse> => {
    const own = await read();
    const ownHeld = await holdDocuments(own);
    const readers = documentAudience ?? (conversationId ? await deftyConversationAudience(orgId, conversationId, _userId) : null);
    if (!sharedAudience(readers) || own.result?.error || ownHeld.result?.withheld) return ownHeld;
    const room = await holdDocuments(await read(readers!));
    const rows = (result: any): number => (result.documents ?? result.notes ?? result.drives ?? []).length;
    // A page as long as the asker's own is not short of anything.
    const short = ownHeld.result.some_left_out === true && rows(room.result) < rows(own.result);
    return {
      ...room, result: short ? { ...room.result, some_left_out: true } : room.result,
      withheldDocuments: ownHeld.withheldDocuments, ...(ownHeld.withheld || room.withheld ? { withheld: true } : {}),
    };
  };

  const {AGENT_TOOLS,CALENDAR_READ_TOOLS}=await import('./agent-tools.js');
  if (!AGENT_TOOLS.some(tool=>tool.name===toolName) && !CALENDAR_READ_TOOLS.some(tool=>tool.name===toolName)) {
    const {installedToolSchemas,executeInstalledTool}=await import('./app-installed-tool-discovery.js');
    const caller={kind:'defty' as const,org_id:orgId,user_id:_userId,conversation_id:conversationId,employee_id:agentEmployeeId};
    const installed=await installedToolSchemas(caller).catch(()=>[]);
    if(installed.some(tool=>tool.name===toolName)) {
      try{return {result:await executeInstalledTool(toolName,params,caller),citations:[]};}
      catch{return {result:{error:'APP_INSTALLED_TOOL_UNAVAILABLE'},citations:[]};}
    }
  }

  if (isRuntimeWorkflowTool(toolName)) {
    try {
      await assertNobodyBehindAgent(orgId, _userId, agentEmployeeId);
      const actor = await buildModuleReadActor(orgId, _userId, { conversationId, agentEmployeeId });
      const result = await executeRuntimeWorkflowTool(toolName, params, actor);
      const batch = result && typeof result === 'object' && 'batch' in result ? result.batch : undefined;
      const reviewUrl = batch && typeof batch === 'object' && 'review_url' in batch ? batch.review_url : undefined;
      return { result, citations: typeof reviewUrl === 'string' ? [{ type: 'app_action_batch',
        id: batch && 'id' in batch ? String(batch.id) : 'batch', title: 'Review proposed App actions', url: reviewUrl }] : [] };
    } catch (error) {
      return { result: { error: 'App workflow unavailable or authorization changed.',
        code: error instanceof Error && 'code' in error ? error.code : 'APP_RUN_INPUT_INVALID' }, citations: [] };
    }
  }

  if(toolName==='app_runtime_action_request'){
    const {requestRuntimeActionForAgent}=await import('./app-experience-human-action-agent-tool.js');
    try{await assertNobodyBehindAgent(orgId,_userId,agentEmployeeId);return {result:await requestRuntimeActionForAgent(orgId,agentEmployeeId,params),citations:[]};}
    catch(error){return {result:{error:'Runtime action unavailable or requires different input.',code:error instanceof Error && 'code' in error?error.code:'APP_RUN_INPUT_INVALID'},citations:[]};}
  }

  if (NATIVE_MENTION_PERSON_TOOL_SCHEMAS.some(tool => tool.name === toolName)) {
    const result = await executeNativeMentionRuntimeTool(toolName, params, orgId, _userId, agentEmployeeId, audience);
    const items = 'items' in result && Array.isArray(result.items) ? result.items : [];
    const citations = items.filter(item => item.state === 'available' && item.href).map(item => ({
      type: item.ref.resource_type, id: item.ref.resource_id, title: item.label!, url: item.href!,
    }));
    return { result, citations };
  }

  // App operations already own approval, replay, budget, and receipt policy
  // through App Runs. Keep this adapter ahead of the generic native-agent
  // daily-action gate so an App request is never charged or reviewed twice.
  const appActionOperation = APP_ACTION_OPERATION_NAMES.find((name) => name === toolName);
  if (appActionOperation) {
    const actor = await buildNativeAppActionActor({
      orgId,
      userId: _userId,
      conversationId,
      agentEmployeeId,
    });
    // A run the person behind the agent may not see is refused with their own answer.
    if (appActionOperation === 'app_run_get' && await personBehindAgent(orgId, _userId, agentEmployeeId)) {
      await executeAppActionOperation({ actor: await buildNativeAppActionActor({ orgId, userId: _userId, conversationId }) }, appActionOperation, params);
    }
    return {
      result: await executeAppActionOperation({ actor }, appActionOperation, params),
      citations: [],
    };
  }

  // Native runners and the legacy /mcp endpoint both terminate here. Resolve
  // project scope from the live employee row inside each tool call so neither
  // surface can bypass a scope change by supplying (or caching) its own ids.
  // Overdue counts from the asker's own day (lib/task-dates.ts).
  const askersTimezone = () => resolveViewerTimezone({ userId: _userId, orgId });
  const askersToday = async () => calendarDayInZone(await askersTimezone());

  let employeeProjectAccessPromise: Promise<EmployeeProjectAccess> | null = null;
  const employeeProjectAccess = async (): Promise<EmployeeProjectAccess | null> => {
    if (!agentEmployeeId) return null;
    employeeProjectAccessPromise ??= loadEmployeeProjectAccess({
      org_id: orgId,
      employee_id: agentEmployeeId,
    });
    return employeeProjectAccessPromise;
  };

  // The People Graph (services/people-graph.ts) is built from tasks in every
  // project, so an employee limited to some projects cannot be given it.
  const peopleGraphRefusal = async (): Promise<{ result: any; citations: Citation[] } | null> => {
    const access = await employeeProjectAccess();
    if (access && (!access.resolved || !access.unrestricted)) {
      return { result: { error: 'The People Graph is unavailable for project-scoped employees', code: AGENT_TOOL_REFUSED }, citations: [] };
    }
    return null;
  };

  // The one task-read gate: every task row, title and count Defty reads here
  // passes it, held to the readers in a shared conversation.
  const taskReadConditions = async (): Promise<any[]> => {
    const conditions: any[] = [
      eq(projects.is_deleted, false),
      visibleTaskCondition(_userId),
      ...(audience ? [taskVisibleToAudienceSql(audience)] : []),
    ];
    const access = await employeeProjectAccess();
    if (!access) return conditions;
    if (!access.resolved) return [...conditions, sql`false`];
    if (!access.unrestricted) conditions.push(inArray(tasks.project_id, access.projectIds));
    return conditions;
  };

  const additionalAssigneesActor = async (): Promise<CompactAdditionalAssigneesActor> => {
    const access = await employeeProjectAccess();
    return {
      orgId,
      userId: _userId,
      audience,
      projectIds: !access ? null : !access.resolved ? [] : access.unrestricted ? null : access.projectIds,
    };
  };

  // What the history of a task tells the asker and everyone who reads the answer.
  const activityFullViews = [fullWorkspaceViewSql(_userId, sql`${orgId}`), fullWorkspaceViewForAudienceSql(audience)];
  const toldTaskActivity = toldTaskActivitySql(activityFullViews);
  const heldAudience = sharedAudience(audience);
  const toldTaskActivityValue = (value: SQLWrapper) => toldTaskActivityValueSql(value, {}, {
    orgId,
    fullViews: activityFullViews,
    readerIds: [_userId, ...(heldAudience ? heldAudience.readerIds : [])],
    seen: (personId) => sql`((${fullWorkspaceViewSql(_userId, sql`${orgId}`)} OR ${personId} = ${_userId}
      OR ${personId} IN (${sharedSpacePeopleSql({ orgId, userId: _userId })}))
      AND ${personVisibleToAudienceSql(audience, personId)})`,
  });

  // The one project-read gate: a guest asker sees only the projects
  // connected to what they can see (project-visibility.ts), held to every
  // reader in a shared conversation. `listed`: the query lists the projects of this workspace.
  const projectReadConditions = async (listed = false): Promise<any[]> => {
    const asker = listed ? visibleListedProjectSql(_userId, orgId) : visibleProjectSql(_userId);
    if (audience) {
      const held = projectVisibleToAudienceSql(audience);
      const access = await employeeProjectAccess();
      if (!access || (access.resolved && access.unrestricted)) return [asker, held];
      if (!access.resolved) return [sql`false`];
      return [asker, held, inArray(projects.id, access.projectIds)];
    }
    const access = await employeeProjectAccess();
    if (!access || (access.resolved && access.unrestricted)) return [asker];
    if (!access.resolved) return [sql`false`];
    return [asker, inArray(projects.id, access.projectIds)];
  };

  // Check daily action limit for agent employees
  if (agentEmployeeId) {
    const [emp] = await db.select({
      daily_action_count: currentDailyUsage.daily_action_count, max_daily_actions: agentEmployees.max_daily_actions,
    }).from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, agentEmployeeId),
        eq(agentEmployees.org_id, orgId),
        eq(agentEmployees.is_active, true),
        eq(agentEmployees.is_deleted, false),
      ))
      .limit(1);
    if (emp && emp.daily_action_count >= emp.max_daily_actions) {
      return {
        result: { error: `Daily action limit reached (${emp.daily_action_count}/${emp.max_daily_actions}). Please ask an admin to increase the limit or wait until tomorrow.`, code: AGENT_TOOL_REFUSED },
        citations: [],
      };
    }
  }

  const citations: Citation[] = [];

  // Route MCP tool calls through the provider-neutral execution seam.
  if (toolName.startsWith('mcp__')) {
    const { connectionSlug, toolName: actualToolName } = parseMCPToolName(toolName);
    // C04: this is the read path, and it fails closed. The provider is
    // reached only when the live projection positively resolves this exact
    // tool, on this connection, as a non-write, auto-tier, non-destructive
    // (for these params) operation. Writes go through executeActionDirect.
    //
    // 1. Execution-time resolution (connection active, assigned to the
    //    employee, tool enabled, not disabled by employee or override) and
    //    target validation happen inside the Capability Service's provider
    //    adapter with no provider call. A denial carries the exact legacy
    //    payload; an invalid target keeps its historical throw.
    const invocationRequest = {
      org_id: orgId,
      actor: {
        user_id: _userId,
        ...(agentEmployeeId ? { agent_employee_id: agentEmployeeId } : {}),
      },
      provider: {
        provider_kind: 'mcp' as const,
        connection_slug: connectionSlug,
        operation_name: actualToolName,
      },
      input: params,
    };
    const preflight = await capabilityService.preflight(invocationRequest);
    if (preflight.status !== 'resolved') {
      return { result: { ...preflight.legacy_output, code: 'MCP_TOOL_UNAVAILABLE' }, citations: [] };
    }
    // 2. Live classification of this exact tool on the resolved provider
    //    instance. Discovery failure or absence is not a read.
    const resolvedProviderId = preflight.resolved_provider.provider_instance_id;
    const liveTools = await getMCPToolsForAgent(orgId, agentEmployeeId).catch(() => null);
    const liveTool = liveTools?.find((candidate) => (
      candidate.name === toolName && candidate.connectionId === resolvedProviderId
    ));
    if (!liveTool) {
      return {
        result: {
          error: `MCP tool '${toolName}' could not be classified as a read right now; it was not invoked.`,
          code: 'MCP_TOOL_UNAVAILABLE',
        },
        citations: [],
      };
    }
    if (liveTool.isWrite || liveTool.approvalTierMapped !== 'auto' || isDestructiveAction(liveTool.name, params, liveTool.annotations)) {
      return {
        result: {
          error: `MCP tool '${toolName}' is not an auto-approved read right now; propose it as an action for approval instead.`,
          code: 'MCP_TOOL_REQUIRES_APPROVAL',
        },
        citations: [],
      };
    }
    const invocation = await capabilityService.invoke(invocationRequest);
    const resolvedProvider = invocation.provider.resolved_provider;
    const mcpCitations = resolvedProvider && invocation.provider_display_name !== undefined
      ? [{
          type: 'mcp',
          id: resolvedProvider.provider_instance_id,
          title: `${invocation.provider_display_name}: ${actualToolName}`,
        }]
      : [];

    return {
      result: invocation.legacy_output,
      citations: mcpCitations,
    };
  }

  if (isModuleReadOperation(toolName)) {
    const actor = await buildModuleReadActor(orgId, _userId, { conversationId, agentEmployeeId });
    const response = await executeModuleReadOperation(actor, toolName, params, await personBehindAgent(orgId, _userId, agentEmployeeId) ?? undefined);
    if (toolName !== 'module_list') return response;
    const modules = (response.result as { modules: import('@deft/shared/modules').ModuleSummary[] }).modules;
    try {
      return {
        ...response,
        result: {
          ...response.result as object,
          ...await loadAuthorizedAppDiscovery(actor, modules),
        },
      };
    } catch {
      return {
        ...response,
        result: {
          ...response.result as object,
          installed_apps: [],
          app_discovery: {
            status: 'unavailable',
            code: 'LOOKUP_FAILED',
            message: 'App discovery failed. Retry module_list before describing installed Apps.',
          },
        },
      };
    }
  }

  // Workspace-wide analytics about people: a guest sees only the people who
  // share a space with them, so Defty does not run these for one
  // (lib/people-visibility.ts).
  if (GUEST_REFUSED_PEOPLE_TOOLS.has(toolName) && (await peopleViewer(orgId, _userId)).guest) {
    return { result: { error: "This looks across the workspace's people, which a guest cannot see.", code: 'NOT_AVAILABLE_TO_GUESTS' }, citations: [] };
  }

  switch (toolName) {
    case 'search_members': {
      await requireActiveOrgMembership(orgId, _userId);
      if (typeof params.query !== 'string' || !params.query.trim() || params.query.length > 120) {
        return { result: { error: 'Provide one bounded member name or ID.', code: 'INVALID_MEMBER_QUERY' }, citations: [] };
      }
      // Asked by a guest, Defty finds only the people who share a space with
      // that guest (lib/people-visibility.ts).
      const resolved = await resolveAssigneeWithMatches(params.query, orgId, { visibleTo: _userId, lookup: true });
      return { result: resolved.ok ? { member: resolved.value } : {
        error: resolved.ambiguous ? 'Member name is ambiguous; ask which person.' : 'No active assignable member matched; ask for another name.',
        code: resolved.ambiguous ? 'MEMBER_AMBIGUOUS' : 'MEMBER_NOT_FOUND', matches: resolved.matches.slice(0, 20),
      }, citations: [] };
    }
    case 'list_spaces': {
      await requireActiveOrgMembership(orgId, _userId);
      const limit = Number.isInteger(params.limit) ? Math.max(1, Math.min(50, params.limit)) : 20;
      const offset = Number.isInteger(params.offset) ? Math.max(0, Math.min(10000, params.offset)) : 0;
      const rows = await db.select({ id: spaces.id, name: spaces.name, type: spaces.type })
        .from(spaces).leftJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, _userId)))
        .where(and(eq(spaces.org_id, orgId), eq(spaces.is_archived, false),
          or(publicSpaceVisibleSql(spaces.type, spaces.org_id, _userId), sql`${spaceMembers.id} IS NOT NULL`),
          typeof params.query === 'string' && params.query.trim() ? ilike(spaces.name, `%${escapeSearchLike(params.query.trim().slice(0, 120))}%`) : undefined))
        .orderBy(spaces.name, spaces.id).limit(limit).offset(offset);
      return { result: rows, citations: [] };
    }
    case 'search_messages': {
      await requireActiveOrgMembership(orgId, _userId);
      const query = typeof params.query === 'string' ? params.query.trim() : '';
      const limit = Number.isInteger(params.limit) ? Math.max(1, Math.min(50, params.limit)) : 10;
      if (!query && !params.space_id && !params.space_name) {
        return { result: { error: 'Provide keywords or a room from list_spaces.', code: 'QUERY_OR_SPACE_REQUIRED' }, citations: [] };
      }
      const conditions: any[] = [
        eq(messages.org_id, orgId),
        eq(messages.is_deleted, false),
        isConversationMessageSql(messages.metadata),
        isNotHiddenMessageSql(messages.metadata),
        query ? messageSearchMatch(query) : undefined,
        eq(spaces.is_archived, false),
        or(
          publicSpaceVisibleSql(spaces.type, spaces.org_id, _userId),
          sql`${spaceMembers.id} IS NOT NULL`,
        ),
        // In a shared conversation, only rooms every reader can read.
        ...(audience ? [roomReadableByAudienceSql(audience, messages.space_id, sql`${orgId}`)] : []),
      ];

      // Resolve only readable rooms, preferring exact names; never select an arbitrary partial match.
      if (params.space_id || params.space_name) {
        const rows = await db.select({ id: spaces.id, name: spaces.name }).from(spaces)
          .leftJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, _userId)))
          .where(and(eq(spaces.org_id, orgId), eq(spaces.is_archived, false),
            or(publicSpaceVisibleSql(spaces.type, spaces.org_id, _userId), sql`${spaceMembers.id} IS NOT NULL`),
            ...(audience ? [roomReadableByAudienceSql(audience, spaces.id, spaces.org_id)] : []),
            params.space_id ? eq(spaces.id, String(params.space_id)) : ilike(spaces.name, `%${escapeSearchLike(String(params.space_name))}%`)))
          .orderBy(desc(sql`lower(${spaces.name}) = ${String(params.space_name).toLowerCase()}`), nameOrderSql(spaces.name), spaces.id).limit(51);
        const exact = rows.filter(r => r.name.toLowerCase() === String(params.space_name).toLowerCase());
        const matches = exact.length ? exact : rows;
        if (matches.length !== 1) return { result: { error: matches.length ? 'Room name is ambiguous; choose a room from list_spaces.' : 'Readable room not found.',
          code: matches.length ? 'SPACE_AMBIGUOUS' : 'SPACE_NOT_FOUND', matches: matches.slice(0, 20) }, citations: [] };
        conditions.push(eq(messages.space_id, matches[0]!.id));
      }
      if (params.author_name) {
        const author = await resolveAssigneeWithMatches(String(params.author_name), orgId, { visibleTo: _userId, audience: audience ?? undefined, lookup: true });
        // People the asker can see are not always people every reader can: a shared conversation lists none.
        if (!author.ok) return { result: { error: 'Message author is missing or ambiguous.', code: author.ambiguous ? 'MEMBER_AMBIGUOUS' : 'MEMBER_NOT_FOUND', ...(audience ? {} : { matches: author.matches.slice(0, 20) }) }, citations: [] };
        conditions.push(eq(messages.user_id, author.value.id));
      }

      const results = await db
        .select({
          id: messages.id,
          content: messages.content,
          user_name: audience
            ? sql<string>`CASE WHEN ${personVisibleToAudienceSql(audience, users.id)} THEN ${messageAuthorForAgents} ELSE 'Someone' END`
            : messageAuthorForAgents,
          space_id: messages.space_id,
          created_at: messages.created_at,
        })
        .from(messages)
        .innerJoin(users, eq(messages.user_id, users.id))
        .innerJoin(
          spaces,
          and(eq(spaces.id, messages.space_id), eq(spaces.org_id, orgId)),
        )
        .leftJoin(
          spaceMembers,
          and(
            eq(spaceMembers.space_id, spaces.id),
            eq(spaceMembers.user_id, _userId),
          ),
        )
        .where(and(...conditions))
        .orderBy(desc(messages.created_at))
        .limit(limit);

      // Resolve space names
      const spaceIds = [...new Set(results.map((r) => r.space_id))];
      const spaceMap = new Map<string, string>();
      if (spaceIds.length > 0) {
        const spaceRows = await db
          .select({ id: spaces.id, name: spaces.name })
          .from(spaces)
          .where(inArray(spaces.id, spaceIds));
        spaceRows.forEach((s) => spaceMap.set(s.id, s.name));
      }

      const formatted = results.map(({ created_at, ...r }) => {
        const citation = deftyMessageCitation({ id: r.id, spaceId: r.space_id,
          author: r.user_name, createdAt: created_at });
        citations.push(citation);
        return {
          ...r,
          space_name: spaceMap.get(r.space_id) || 'unknown',
          source_url: citation.url,
          source_label: deftyMessageSourceLabel(r.user_name, created_at, searchTime),
        };
      });

      return { result: formatted, citations };
    }

    case 'search_tasks': {
      // A status or priority that does not exist is said, with the ones that do,
      // before anything is searched. An empty one is no filter, as before.
      if (params.status && !isTaskStatus(params.status)) {
        return { result: { error: TASK_STATUS_MESSAGE, code: INVALID_FILTER }, citations: [] };
      }
      const priorityError = taskPriorityError(params.priority || null);
      if (priorityError) {
        return { result: { error: priorityError, code: INVALID_FILTER }, citations: [] };
      }
      // Task 3.8 — consult retrieveContext for fuzzy/semantic hits first, then
      // merge with SQL-filtered (status/priority/assignee/etc.) results by id.
      // Semantic pass only runs when a query string is provided; structural-only
      // filters fall straight through to the SQL path below.
      const semanticIds: string[] = [];
      if (typeof params.query === 'string' && params.query.trim().length >= 2) {
        try {
          const ctx = await retrieveContext({
            query: params.query,
            org_id: orgId,
            user_id: _userId,
            conversation_id: conversationId,
            agent_employee_id: agentEmployeeId,
            types: ['tasks'],
            limit: 10,
            embedding: embeddingFor({ query: params.query, org_id: orgId, types: ['tasks'] }),
          });
          for (const row of ctx) {
            if (row.source_type === 'task') semanticIds.push(row.source_id);
          }
        } catch (err) {
          // Non-fatal: semantic search is a best-effort enhancement.
          console.warn('[search_tasks] retrieveContext failed, falling back to SQL-only:');
        }
      }

      const conditions: any[] = [
        eq(tasks.org_id, orgId),
        eq(tasks.is_deleted, false),
        ...(await taskReadConditions()),
      ];

      if (params.query) {
        // Search the advertised title/description sources and project name,
        // with optional semantic hits. Visibility still constrains the union.
        if (semanticIds.length) {
          conditions.push(
            or(
              or(ilike(tasks.title, `%${escapeSearchLike(String(params.query))}%`), ilike(tasks.description, `%${escapeSearchLike(String(params.query))}%`), ilike(projects.name, `%${escapeSearchLike(String(params.query))}%`)),
              inArray(tasks.id, semanticIds),
            ),
          );
        } else {
          conditions.push(or(ilike(tasks.title, `%${escapeSearchLike(String(params.query))}%`), ilike(tasks.description, `%${escapeSearchLike(String(params.query))}%`), ilike(projects.name, `%${escapeSearchLike(String(params.query))}%`)));
        }
      }
      if (params.status) {
        conditions.push(eq(tasks.status, params.status));
      }
      if (params.priority) {
        conditions.push(eq(tasks.priority, params.priority));
      }
      if (params.overdue) {
        conditions.push(overdueSql(await askersToday()));
        conditions.push(sql`${tasks.status} NOT IN ('done', 'cancelled')`);
      }
      if (params.assignee_name) {
        const resolved = await resolveAssigneeWithMatches(String(params.assignee_name), orgId, { visibleTo: _userId, lookup: true });
        if (!resolved.ok) return { result: { error: 'Assignee is missing or ambiguous.', code: resolved.ambiguous ? 'MEMBER_AMBIGUOUS' : 'MEMBER_NOT_FOUND', ...(audience ? {} : { matches: resolved.matches.slice(0, 20) }) }, citations: [] };
        conditions.push(eq(tasks.assignee_id, resolved.value.id));
      }
      if (params.project_name) {
        const rows = await db.select({ id: projects.id, name: projects.name }).from(projects)
          .where(and(eq(projects.org_id, orgId), eq(projects.is_deleted, false), ...(await projectReadConditions()),
            ilike(projects.name, `%${escapeSearchLike(String(params.project_name))}%`))).orderBy(desc(sql`lower(${projects.name}) = ${String(params.project_name).toLowerCase()}`), projects.name, projects.id).limit(51);
        const exact = rows.filter(r => r.name.toLowerCase() === String(params.project_name).toLowerCase());
        const matches = exact.length ? exact : rows;
        if (matches.length !== 1) return { result: { error: matches.length ? 'Project name is ambiguous; use list_projects.' : 'Readable project not found.',
          code: matches.length ? 'PROJECT_AMBIGUOUS' : 'PROJECT_NOT_FOUND', matches: matches.slice(0, 20) }, citations: [] };
        conditions.push(eq(tasks.project_id, matches[0]!.id));
      }

      const results = await db
        .select({
          id: tasks.id,
          number: tasks.number,
          title: tasks.title,
          status: tasks.status,
          priority: tasks.priority,
          due_date: tasks.due_date,
          assignee_name: users.name,
          project_name: projects.name,
          project_prefix: projects.prefix,
        })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .leftJoin(users, eq(tasks.assignee_id, users.id))
        .where(and(...conditions))
        .orderBy(desc(tasks.updated_at))
        .limit(20);

      results.forEach((t) => {
        citations.push({
          type: 'task',
          id: t.id,
          title: `${t.project_prefix}-${t.number} "${t.title}"`,
          url: `/tasks?task=${encodeURIComponent(`${t.project_prefix}-${t.number}`)}`,
        });
      });

      const additionalMap = await compactAdditionalAssigneesByTask(
        results.map((t) => t.id),
        await additionalAssigneesActor(),
      );
      return {
        result: results.map((t) => {
          const extra = additionalMap.get(t.id) ?? [];
          return {
            ...t,
            identifier: `${t.project_prefix}-${t.number}`,
            display_name: `${t.project_prefix}-${t.number} "${t.title}"`,
            ...(extra.length > 0 ? { additional_assignees: extra } : {}),
          };
        }),
        citations,
      };
    }

    case 'list_my_tasks': {
      // Task 3.7 — caller-scoped task list. Matches search_tasks shape but
      // fixes assignee to ctx.userId and pulls in additional assignees
      // via task_assignees so tasks that are only shared (not primary)
      // still surface.
      if (params.status && !isTaskStatus(params.status)) {
        return { result: { error: TASK_STATUS_MESSAGE, code: INVALID_FILTER }, citations: [] };
      }
      const statusFilter = params.status || null;
      const conditions: any[] = [
        eq(tasks.org_id, orgId),
        eq(tasks.is_deleted, false),
        ...(await taskReadConditions()),
        or(
          eq(tasks.assignee_id, _userId),
          sql`EXISTS (SELECT 1 FROM ${taskAssignees} WHERE ${taskAssignees.task_id} = ${tasks.id} AND ${taskAssignees.user_id} = ${_userId})`,
        ),
      ];
      if (statusFilter) {
        conditions.push(eq(tasks.status, statusFilter as any));
      } else {
        // Default: exclude done + cancelled.
        conditions.push(sql`${tasks.status} NOT IN ('done', 'cancelled')`);
      }

      const myResults = await db
        .select({
          id: tasks.id,
          number: tasks.number,
          title: tasks.title,
          status: tasks.status,
          priority: tasks.priority,
          due_date: tasks.due_date,
          assignee_name: users.name,
          project_name: projects.name,
          project_prefix: projects.prefix,
        })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .leftJoin(users, eq(tasks.assignee_id, users.id))
        .where(and(...conditions))
        .orderBy(desc(tasks.updated_at))
        .limit(50);

      myResults.forEach((t) => {
        citations.push({
          type: 'task',
          id: t.id,
          title: `${t.project_prefix}-${t.number} "${t.title}"`,
          url: `/tasks?task=${encodeURIComponent(`${t.project_prefix}-${t.number}`)}`,
        });
      });

      const additionalMap = await compactAdditionalAssigneesByTask(
        myResults.map((t) => t.id),
        await additionalAssigneesActor(),
      );
      return {
        result: myResults.map((t) => {
          const extra = additionalMap.get(t.id) ?? [];
          return {
            ...t,
            identifier: `${t.project_prefix}-${t.number}`,
            display_name: `${t.project_prefix}-${t.number} "${t.title}"`,
            ...(extra.length > 0 ? { additional_assignees: extra } : {}),
          };
        }),
        citations,
      };
    }

    case 'get_task_detail': {
      let taskId = params.task_identifier as string;
      const match = taskId.match(/^([A-Z][A-Z0-9]*)-(\d+)$/);

      if (match) {
        const [proj] = await db
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.org_id, orgId), eq(projects.prefix, match[1]!)))
          .limit(1);
        if (proj) {
          const [found] = await db
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.project_id, proj.id), eq(tasks.number, parseInt(match[2]!))))
            .limit(1);
          if (found) taskId = found.id;
        }
      }

      const [task] = await db
        .select({
          id: tasks.id,
          number: tasks.number,
          title: tasks.title,
          description: tasks.description,
          status: tasks.status,
          priority: tasks.priority,
          due_date: tasks.due_date,
          created_at: tasks.created_at,
          assignee_name: users.name,
          project_id: projects.id,
          project_name: projects.name,
          project_prefix: projects.prefix,
        })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .leftJoin(users, eq(tasks.assignee_id, users.id))
        .where(and(
          eq(tasks.id, taskId),
          eq(tasks.org_id, orgId),
          eq(tasks.is_deleted, false),
          ...(await taskReadConditions()),
        ))
        .limit(1);

      if (!task) return { result: { error: 'Task not found' }, citations: [] };

      // Recent comments
      const comments = await db
        .select({
          content: taskComments.content,
          user_name: users.name,
          created_at: taskComments.created_at,
        })
        .from(taskComments)
        .innerJoin(users, eq(taskComments.user_id, users.id))
        .where(and(
          eq(taskComments.task_id, taskId),
          eq(taskComments.is_deleted, false),
        ))
        .orderBy(desc(taskComments.created_at))
        .limit(5);

      // Recent activity
      const activity = await db
        .select({
          action: taskActivity.action,
          field: taskActivity.field,
          old_value: toldTaskActivityValue(taskActivity.old_value),
          new_value: toldTaskActivityValue(taskActivity.new_value),
          created_at: taskActivity.created_at,
        })
        .from(taskActivity)
        .where(and(eq(taskActivity.task_id, taskId), toldTaskActivity))
        .orderBy(desc(taskActivity.created_at))
        .limit(5);

      // Use the same live read boundary for children as for the parent.
      // Descriptions and old comments are not an authoritative subtask list.
      const subtasks = await db
        .select({
          id: tasks.id,
          number: tasks.number,
          title: tasks.title,
          status: tasks.status,
          due_date: tasks.due_date,
          assignee_name: users.name,
          project_prefix: projects.prefix,
        })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .leftJoin(users, eq(tasks.assignee_id, users.id))
        .where(and(
          eq(tasks.parent_task_id, task.id),
          eq(tasks.org_id, orgId),
          eq(tasks.is_deleted, false),
          ...(await taskReadConditions()),
        ))
        .orderBy(tasks.sort_order, tasks.number);

      const taskUrl = `/tasks?task=${encodeURIComponent(`${task.project_prefix}-${task.number}`)}`;
      citations.push({
        type: 'task',
        id: task.id,
        title: `${task.project_prefix}-${task.number}: ${task.title}`,
        url: taskUrl,
      });

      const additionalMap = await compactAdditionalAssigneesByTask(
        [task.id, ...subtasks.map((child) => child.id)],
        await additionalAssigneesActor(),
      );
      const resolvedConfig = await getProjectResolvedConfig(task.project_id);
      return {
        result: {
          ...task,
          description: task.description == null ? null : taskDescriptionText(task.description),
          url: taskUrl,
          additional_assignees: additionalMap.get(task.id) ?? [],
          subtasks: subtasks.map((child) => {
            const extra = additionalMap.get(child.id) ?? [];
            return {
              ...child,
              identifier: `${child.project_prefix}-${child.number}`,
              url: `/tasks?task=${encodeURIComponent(`${child.project_prefix}-${child.number}`)}`,
              ...(extra.length > 0 ? { additional_assignees: extra } : {}),
            };
          }),
          allowed_next_statuses: allowedNextStatuses(task.status, resolvedConfig),
          sign_off: await signOffForAgent(orgId, task.id),
          comments,
          activity,
        },
        citations,
      };
    }

    case 'check_calendar': {
      // The asker's day, start to end, where they are (lib/task-dates.ts).
      const tz = await askersTimezone();
      const today = calendarDayInZone(tz);
      const day = params.date ? String(params.date).slice(0, 10) : today;
      const bounds = getDayBoundaries(tz, (Date.parse(day) - Date.parse(today)) / 86_400_000);

      const days = { ...bounds, from: day, to: day };
      const conditions: any[] = [
        inArray(events.source, ['google_calendar', 'ics', 'native']),
        eq(events.event_type, 'calendar_event'),
        // An agent that reads for a person shows them only what is on their own calendar as well.
        liveHumanCalendarEventCondition(orgId, _userId),
        ...(agentEmployeeId && !await answersAsDefty(orgId, agentEmployeeId) ? [liveEmployeeCalendarEventCondition(orgId, agentEmployeeId)] : []),
      ];

      if (params.query) {
        conditions.push(ilike(events.title, `%${params.query}%`));
      }

      const read = (onDays: SQL) => db.select({
        title: events.title, url: events.url, timestamp: events.timestamp, source: events.source, metadata: events.metadata,
      }).from(events).where(and(...conditions, onDays)).orderBy(events.timestamp).limit(DAYS_ROW_LIMIT);
      const rows = (await eventsOnDays(days, (single, repeating) => unionAll(read(single), read(repeating)))).slice(0, 20);
      const results = await withMeetingChannels({ orgId, userId: _userId }, rows);

      results.forEach(e => citations.push({ type: 'event', id: e.url || '', title: e.title || 'Calendar event' }));
      return { result: results, citations };
    }

    case 'check_github_prs': {
      if ((await peopleViewer(orgId, _userId)).guest) {
        return { result: { error: "Pull requests are shown to the workspace's members.", code: 'NOT_AVAILABLE_TO_GUESTS' }, citations: [] };
      }
      // As every connected source: shown to the person who connected it.
      const conditions: any[] = [eq(events.source, 'github'), eq(events.org_id, orgId), eq(events.user_id, _userId)];
      if (params.state === 'open') conditions.push(eq(events.event_type, 'pr_opened'));
      if (params.state === 'merged') conditions.push(eq(events.event_type, 'pr_merged'));
      if (params.state === 'closed') conditions.push(eq(events.event_type, 'pr_closed'));
      if (params.repo) conditions.push(ilike(sql`${events.metadata}->>'repo'`, `%${params.repo}%`));

      const results = await db.select({
        title: events.title, url: events.url, actor: events.actor,
        event_type: events.event_type, timestamp: events.timestamp, metadata: events.metadata,
      }).from(events).where(and(...conditions)).orderBy(desc(events.timestamp)).limit(20);

      results.forEach(e => citations.push({ type: 'github', id: e.url || '', title: e.title || 'GitHub activity' }));
      return { result: results, citations };
    }

    case 'get_workspace_stats': {
      const timeRange = params.time_range as string;
      const metric = (params.metric as string) || 'all';
      const daysMap: Record<string, number> = { '7d': 7, '14d': 14, '30d': 30, '90d': 90 };
      const days = daysMap[timeRange] || 30;
      const since = new Date();
      since.setDate(since.getDate() - days);

      const stats: Record<string, any> = { time_range: timeRange };

      if (metric === 'tasks_completed' || metric === 'all') {
        const [row] = await db
          .select({ count: sql<number>`count(*)` })
          .from(tasks)
          .innerJoin(projects, eq(tasks.project_id, projects.id))
          .where(
            and(
              eq(tasks.org_id, orgId),
              eq(tasks.is_deleted, false),
              ...(await taskReadConditions()),
              eq(tasks.status, 'done'),
              gte(tasks.updated_at, since),
            ),
          );
        stats.tasks_completed = Number(row?.count ?? 0);
      }

      if (metric === 'tasks_created' || metric === 'all') {
        const [row] = await db
          .select({ count: sql<number>`count(*)` })
          .from(tasks)
          .innerJoin(projects, eq(tasks.project_id, projects.id))
          .where(
            and(
              eq(tasks.org_id, orgId),
              eq(tasks.is_deleted, false),
              ...(await taskReadConditions()),
              gte(tasks.created_at, since),
            ),
          );
        stats.tasks_created = Number(row?.count ?? 0);
      }

      // Message totals count only rooms the asker can read: a private room,
      // DM or group DM they are not in adds nothing.
      if (metric === 'messages_sent' || metric === 'all') {
        const [row] = await db
          .select({ count: sql<number>`count(*)` })
          .from(messages)
          .where(
            and(
              eq(messages.org_id, orgId),
              readableSpaceSql(_userId, messages.space_id, messages.org_id),
              eq(messages.is_deleted, false),
              visibleActivitySince(since),
            ),
          );
        stats.messages_sent = Number(row?.count ?? 0);
      }

      if (metric === 'active_users' || metric === 'all') {
        const [row] = await db
          .select({ count: sql<number>`count(distinct ${messages.user_id})` })
          .from(messages)
          .where(
            and(
              eq(messages.org_id, orgId),
              readableSpaceSql(_userId, messages.space_id, messages.org_id),
              eq(messages.is_deleted, false),
              visibleActivitySince(since),
            ),
          );
        stats.active_users = Number(row?.count ?? 0);
      }

      if (metric === 'all') {
        const tasksByStatus = await db
          .select({
            status: tasks.status,
            count: sql<number>`count(*)`,
          })
          .from(tasks)
          .innerJoin(projects, eq(tasks.project_id, projects.id))
          .where(
            and(
              eq(tasks.org_id, orgId),
              eq(tasks.is_deleted, false),
              ...(await taskReadConditions()),
              gte(tasks.created_at, since),
            ),
          )
          .groupBy(tasks.status);

        stats.tasks_by_status = Object.fromEntries(
          tasksByStatus.map((r) => [r.status, Number(r.count)]),
        );
      }

      return { result: stats, citations };
    }

    case 'get_team_workload': {
      const conditions: any[] = await taskReadConditions();

      const scopedProjectIds = Array.isArray(params.project_ids)
        ? [...new Set(params.project_ids.filter((value): value is string => typeof value === 'string' && value.length > 0))]
        : [];
      if (scopedProjectIds.length > 0) {
        conditions.push(inArray(tasks.project_id, scopedProjectIds));
      }

      if (params.project_name) {
        const [proj] = await db
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(eq(projects.org_id, orgId), visibleProjectSql(_userId), ilike(projects.name, `%${params.project_name}%`)),
          )
          .limit(1);
        if (proj) conditions.push(eq(tasks.project_id, proj.id));
      }

      const workload = await workloadByPerson(orgId, {
        readable: conditions, days: await workloadDays(orgId), finishedDays: finishedDaysAsked(params.days),
      });
      // Active people of the workspace, as on the Team card, and agents.
      const names = workload.size === 0 ? [] : await db.select({ id: users.id, name: users.name })
        .from(users)
        .leftJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, orgId)))
        .where(and(
          inArray(users.id, [...workload.keys()]),
          or(eq(orgMembers.is_active, true), eq(users.kind, 'agent'), eq(users.is_agent, true)),
        ));
      const result = names.map(({ id, name }) => {
        const { todo, in_progress, in_review, open, overdue, due_this_week, done } = workload.get(id)!;
        return { user_name: name, todo, in_progress, in_review, overdue, due_this_week, done, total: open + done };
      }).sort((a, b) => b.total - a.total || a.user_name.localeCompare(b.user_name));
      return { result, citations };
    }

    case 'list_projects': {
      const includeArchived = params.include_archived === true;
      const conditions: any[] = [
        eq(projects.org_id, orgId),
        eq(projects.is_deleted, false),
        ...(await projectReadConditions(true)),
      ];
      if (!includeArchived) {
        conditions.push(eq(projects.is_archived, false));
      }
      const rows = await db
        .select({
          id: projects.id,
          name: projects.name,
          prefix: projects.prefix,
          is_archived: projects.is_archived,
        })
        .from(projects)
        .where(and(...conditions))
        .orderBy(projects.name);
      return { result: rows, citations: [] };
    }

    case 'get_project_progress': {
      const projectConditions: any[] = [
        eq(projects.org_id, orgId),
        eq(projects.is_deleted, false),
        ...(await projectReadConditions()),
      ];
      if (typeof params.project_id === 'string' && params.project_id) {
        projectConditions.push(eq(projects.id, params.project_id));
      } else if (typeof params.project_identifier === 'string' && params.project_identifier) {
        projectConditions.push(eq(projects.prefix, params.project_identifier));
      } else if (typeof params.project_name === 'string' && params.project_name) {
        projectConditions.push(ilike(projects.name, `%${params.project_name}%`));
      } else {
        return { result: { error: 'Project not found' }, citations: [] };
      }
      const [project] = await db
        .select({ id: projects.id, name: projects.name, prefix: projects.prefix })
        .from(projects)
        .where(and(...projectConditions))
        .limit(1);

      if (!project) {
        return { result: { error: 'Project not found' }, citations: [] };
      }

      const tasksByStatus = await db
        .select({
          status: tasks.status,
          count: sql<number>`count(*)`,
        })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(
          and(
            eq(tasks.org_id, orgId),
            eq(tasks.project_id, project.id),
            eq(tasks.is_deleted, false),
            ...(await taskReadConditions()),
          ),
        )
        .groupBy(tasks.status);

      const byStatus = Object.fromEntries(
        tasksByStatus.map((r) => [r.status, Number(r.count)]),
      );
      const totalTasks = Object.values(byStatus).reduce((sum, c) => sum + c, 0);
      const doneTasks = byStatus['done'] || 0;
      const completionPct = totalTasks > 0 ? Math.round((doneTasks / totalTasks) * 100) : 0;

      // Count overdue tasks
      const [overdueRow] = await db
        .select({ count: sql<number>`count(*)` })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(
          and(
            eq(tasks.org_id, orgId),
            eq(tasks.project_id, project.id),
            eq(tasks.is_deleted, false),
            ...(await taskReadConditions()),
            overdueSql(await askersToday()),
            sql`${tasks.status} NOT IN ('done', 'cancelled')`,
          ),
        );
      const overdueCount = Number(overdueRow?.count ?? 0);

      // Recent activity for this project's tasks
      const recentActivity = await db
        .select({
          action: taskActivity.action,
          field: taskActivity.field,
          old_value: toldTaskActivityValue(taskActivity.old_value),
          new_value: toldTaskActivityValue(taskActivity.new_value),
          task_title: tasks.title,
          task_number: tasks.number,
          created_at: taskActivity.created_at,
        })
        .from(taskActivity)
        .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(
          and(
            eq(tasks.project_id, project.id),
            eq(tasks.org_id, orgId),
            eq(tasks.is_deleted, false),
            ...(await taskReadConditions()),
            toldTaskActivity,
          ),
        )
        .orderBy(desc(taskActivity.created_at))
        .limit(5);

      citations.push({
        type: 'project',
        id: project.id,
        title: project.name,
      });

      return {
        result: {
          project_name: project.name,
          total_tasks: totalTasks,
          completed: doneTasks,
          in_progress: byStatus['in_progress'] || 0,
          completion_pct: completionPct,
          overdue_count: overdueCount,
          by_status: byStatus,
          recent_activity: recentActivity.map((a) => ({
            task: `${project.prefix}-${a.task_number}: ${a.task_title}`,
            action: a.action,
            field: a.field,
            old_value: a.old_value,
            new_value: a.new_value,
            at: a.created_at,
          })),
          // Null too when the asker, or someone who reads the answer, may not read the updates of the project.
          // Defty reads as the asker; any other agent reads as itself.
          latest_update: await latestProjectUpdateText({ orgId, userId: _userId }, project.id,
            { audience, employeeId: await answersAsDefty(orgId, agentEmployeeId) ? undefined : agentEmployeeId }),
        },
        citations,
      };
    }

    case 'remember': {
      const { key, value, scope } = params;
      if (!key || !value || !scope) {
        return { result: { error: 'key, value, and scope are required' }, citations: [] };
      }

      // W2-AI-001: Defty stores only the asker's own memory. Org memory is
      // readable by every member, and text Defty reads (a wiki page, a
      // message) can ask it to copy the asker's private context there, so no
      // role (guests included) writes org memory through Defty. Team-wide
      // knowledge goes to the wiki, which is reviewed before it is written.
      if (scope === 'org') {
        return {
          result: {
            error: 'Defty does not save team-wide memory. Save it to your own memory (scope "user"), or propose a wiki page for the team.',
            code: 'ORG_MEMORY_NOT_ALLOWED',
          },
          citations: [],
        };
      }
      if (scope !== 'user' && scope !== 'conversation') {
        return { result: { error: 'scope must be "user" or "conversation"', code: 'INVALID_SCOPE' }, citations: [] };
      }

      // B07: a conversation memory without its conversation would be stored
      // with conversation_id NULL and leak into every later conversation.
      if (scope === 'conversation' && !conversationId) {
        return { result: { error: 'Conversation-scoped memory needs the current conversation.', code: 'CONVERSATION_REQUIRED' }, citations: [] };
      }
      if (scope === 'user') {
        await savePersonalMemory(db, orgId, _userId, key, value);
      } else {
        await db.insert(agentMemory)
          .values({ org_id: orgId, user_id: _userId, conversation_id: conversationId, scope, key, value })
          .onConflictDoUpdate({
            target: [agentMemory.user_id, agentMemory.conversation_id, agentMemory.key],
            set: { value, updated_at: new Date() },
          });
      }

      return {
        result: { stored: true, key, scope },
        citations: [],
      };
    }

    case 'recall': {
      // A06/B07: every memory read is scoped to the org the user asked from.
      // User and conversation memories also belong to the asking user, and
      // conversation memories only to the current conversation.
      const keyCondition = params.key ? [eq(agentMemory.key, params.key)] : [];
      const memoryColumns = { key: agentMemory.key, value: agentMemory.value, scope: agentMemory.scope };
      const readScope = (scope: 'user' | 'conversation' | 'org') => db
        .select(memoryColumns)
        .from(agentMemory)
        .where(and(
          eq(agentMemory.org_id, orgId),
          eq(agentMemory.scope, scope),
          // A guest (or unknown role) recalls no team-wide memory.
          ...(scope === 'org' ? [orgAgentMemoryReadableSql(_userId, orgId)] : [eq(agentMemory.user_id, _userId)]),
          scope === 'user' ? inArray(agentMemory.id, latestPersonalMemoryIds(db, orgId, _userId, params.key || undefined)) : undefined,
          ...(scope === 'conversation' ? [eq(agentMemory.conversation_id, conversationId!)] : []),
          ...keyCondition,
        ));

      if (params.scope === 'conversation' && !conversationId) {
        return { result: { error: 'Conversation-scoped memory needs the current conversation.', code: 'CONVERSATION_REQUIRED' }, citations: [] };
      }

      let memories;
      if (params.scope === 'conversation' || params.scope === 'user' || params.scope === 'org') {
        memories = await readScope(params.scope);
      } else {
        // No scope filter: user-scope + org-scope, plus this conversation's.
        memories = [
          ...await readScope('user'),
          ...(conversationId ? await readScope('conversation') : []),
          ...await readScope('org'),
        ];
      }

      return {
        result: memories,
        citations: [],
      };
    }

    case 'search_decisions': {
      // If no query, fall back to listing all org decisions ordered by created_at DESC.
      if (!params.query) {
        // B01: the listing path answers with the asker's wiki visibility,
        // the same predicates retrieveContext applies on the query path.
        const decisionConditions: any[] = [
          eq(wikiPages.org_id, orgId),
          eq(wikiPages.type, 'decision'),
          eq(wikiPages.is_deleted, false),
          visibleWikiPageCondition(_userId, orgId),
          retrievedWikiAudienceCondition(orgId, _userId, conversationId, agentEmployeeId),
        ];

        // space_name filter for empty-query path. Resolve only rooms the
        // asker can read, and never drop an unresolved filter (which would
        // broaden the listing to every decision in the org).
        if (params.space_name) {
          const resolvedRoom = await resolveReadableRoom({ orgId, userId: _userId, name: params.space_name, includePublic: true });
          if (!resolvedRoom.room) {
            return { result: { error: resolvedRoom.error, code: resolvedRoom.code }, citations: [] };
          }
          decisionConditions.push(eq(wikiPages.space_id, resolvedRoom.room.id));
        }

        const allDecisions = await db
          .select({
            id: wikiPages.id,
            title: wikiPages.title,
            content: wikiPages.content,
            confidence: wikiPages.confidence,
            tags: wikiPages.tags,
            space_id: wikiPages.space_id,
            created_at: wikiPages.created_at,
          })
          .from(wikiPages)
          .where(and(...decisionConditions))
          .orderBy(desc(wikiPages.created_at))
          .limit(20);

        allDecisions.forEach((d) => {
          citations.push({ type: 'decision', id: d.id, title: cutText(d.title, 80) });
        });

        const formatted = allDecisions.map((d) => ({
          id: d.id,
          decision: d.title,
          context: d.content,
          is_reversed: (d.tags ?? []).includes('reversed'),
          tags: d.tags,
          when: d.created_at,
        }));

        return { result: formatted, citations };
      }

      // Query provided — use retrieveContext for hybrid FTS + vector ranking.
      const contextResults = await retrieveContext({
        query: params.query,
        org_id: orgId,
        user_id: _userId,
        conversation_id: conversationId,
        agent_employee_id: agentEmployeeId,
        types: ['decisions'],
        limit: 20,
      });

      // Post-filter by space_name if provided.
      let filteredResults = contextResults;
      if (params.space_name) {
        // Same literal, asker-readable, unambiguous resolution as the listing
        // path; an unresolved filter is an error, never a dropped filter.
        const resolvedRoom = await resolveReadableRoom({ orgId, userId: _userId, name: params.space_name, includePublic: true });
        if (!resolvedRoom.room) {
          return { result: { error: resolvedRoom.error, code: resolvedRoom.code }, citations: [] };
        }
        const roomId = resolvedRoom.room.id;
        filteredResults = contextResults.filter(
          (r) => (r as any).space_id === roomId,
        );
      }

      // Re-fetch full fields (tags, confidence, created_at) for matched IDs.
      const matchedIds = filteredResults.map((r) => r.source_id);
      let fullRows: Array<{ id: string; title: string; content: string; confidence: number; tags: string[] | null; created_at: Date }> = [];
      if (matchedIds.length > 0) {
        fullRows = await db
          .select({
            id: wikiPages.id,
            title: wikiPages.title,
            content: wikiPages.content,
            confidence: wikiPages.confidence,
            tags: wikiPages.tags,
            created_at: wikiPages.created_at,
          })
          .from(wikiPages)
          .where(inArray(wikiPages.id, matchedIds));
      }

      // Preserve the ranking order from retrieveContext.
      const rowMap = new Map(fullRows.map((r) => [r.id, r]));
      const orderedRows = matchedIds
        .map((id) => rowMap.get(id))
        .filter((r): r is NonNullable<typeof r> => r !== undefined);

      orderedRows.forEach((d) => {
        citations.push({ type: 'decision', id: d.id, title: cutText(d.title, 80) });
      });

      const formatted = orderedRows.map((d) => ({
        id: d.id,
        decision: d.title,
        context: d.content,
        // Only the 'reversed' tag makes a decision reversed, not a low confidence
        is_reversed: (d.tags ?? []).includes('reversed'),
        tags: d.tags,
        when: d.created_at,
      }));

      return { result: formatted, citations };
    }

    case 'get_user_activity': {
      const days = params.days || 7;
      const since = new Date();
      since.setDate(since.getDate() - days);

      // Resolve user by name (case-insensitive)
      const [targetUser] = await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .innerJoin(orgMembers, eq(users.id, orgMembers.user_id))
        .where(
          and(eq(orgMembers.org_id, orgId), ilike(users.name, `%${params.user_name}%`)),
        )
        .limit(1);

      if (!targetUser) {
        return { result: { error: `User "${params.user_name}" not found` }, citations: [] };
      }

      // Recent task activity
      const recentTaskChanges = await db
        .select({
          action: taskActivity.action,
          field: taskActivity.field,
          old_value: toldTaskActivityValue(taskActivity.old_value),
          new_value: toldTaskActivityValue(taskActivity.new_value),
          task_title: tasks.title,
          task_number: tasks.number,
          project_prefix: projects.prefix,
          created_at: taskActivity.created_at,
        })
        .from(taskActivity)
        .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(
          and(
            eq(taskActivity.user_id, targetUser.id),
            eq(tasks.org_id, orgId),
            eq(tasks.is_deleted, false),
            ...(await taskReadConditions()),
            toldTaskActivity,
            gte(taskActivity.created_at, since),
          ),
        )
        .orderBy(desc(taskActivity.created_at))
        .limit(20);

      // Message counts by space, in rooms the asker can read only: a private
      // room, DM or group DM they are not in is neither counted nor named.
      const messageCounts = await db
        .select({
          space_name: spaces.name,
          count: sql<number>`count(*)`,
        })
        .from(messages)
        .innerJoin(spaces, eq(messages.space_id, spaces.id))
        .where(
          and(
            eq(messages.user_id, targetUser.id),
            eq(messages.org_id, orgId),
            readableSpaceSql(_userId, messages.space_id, messages.org_id),
            eq(messages.is_deleted, false),
            visibleActivitySince(since),
          ),
        )
        .groupBy(spaces.name);

      const messageCountsBySpace = Object.fromEntries(
        messageCounts.map((r) => [r.space_name, Number(r.count)]),
      );

      // Current tasks by status
      const currentTasksByStatus = await db
        .select({
          status: tasks.status,
          count: sql<number>`count(*)`,
        })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(
          and(
            eq(tasks.org_id, orgId),
            eq(tasks.assignee_id, targetUser.id),
            eq(tasks.is_deleted, false),
            ...(await taskReadConditions()),
          ),
        )
        .groupBy(tasks.status);

      const currentTasks = Object.fromEntries(
        currentTasksByStatus.map((r) => [r.status, Number(r.count)]),
      );

      citations.push({
        type: 'user',
        id: targetUser.id,
        title: targetUser.name,
      });

      return {
        result: {
          user_name: targetUser.name,
          recent_task_changes: recentTaskChanges.map((a) => ({
            task: `${a.project_prefix}-${a.task_number}: ${a.task_title}`,
            action: a.action,
            field: a.field,
            old_value: a.old_value,
            new_value: a.new_value,
            at: a.created_at,
          })),
          message_counts_by_space: messageCountsBySpace,
          current_tasks: currentTasks,
        },
        citations,
      };
    }

    case 'get_task_dependencies': {
      let taskId = params.task_identifier as string;
      const match = taskId.match(/^([A-Z]+)-(\d+)$/);

      if (match) {
        const [proj] = await db
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.org_id, orgId), eq(projects.prefix, match[1]!)))
          .limit(1);
        if (proj) {
          const [found] = await db
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.project_id, proj.id), eq(tasks.number, parseInt(match[2]!))))
            .limit(1);
          if (found) taskId = found.id;
        }
      }

      // Gate the anchor first. Without this check, a caller that knew an
      // out-of-scope task id could still enumerate every relationship attached
      // to it even when the related task happened to be visible.
      const [readableAnchor] = await db
        .select({ id: tasks.id })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(and(
          eq(tasks.id, taskId),
          eq(tasks.org_id, orgId),
          eq(tasks.is_deleted, false),
          ...(await taskReadConditions()),
        ))
        .limit(1);

      if (!readableAnchor) {
        return {
          result: { blocks: [], blocked_by: [], relates_to: [] },
          citations: [],
        };
      }

      // Get relationships where this task is source (it blocks others)
      const blocksRels = await db
        .select({
          rel_type: taskRelationships.type,
          target_task_id: taskRelationships.target_task_id,
          target_title: tasks.title,
          target_number: tasks.number,
          target_status: tasks.status,
          target_assignee: users.name,
          project_prefix: projects.prefix,
        })
        .from(taskRelationships)
        .innerJoin(tasks, eq(taskRelationships.target_task_id, tasks.id))
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .leftJoin(users, eq(tasks.assignee_id, users.id))
        .where(and(
          eq(taskRelationships.source_task_id, taskId),
          eq(tasks.org_id, orgId),
          eq(tasks.is_deleted, false),
          ...(await taskReadConditions()),
        ));

      // Get relationships where this task is target (it's blocked by others)
      const blockedByRels = await db
        .select({
          rel_type: taskRelationships.type,
          source_task_id: taskRelationships.source_task_id,
          source_title: tasks.title,
          source_number: tasks.number,
          source_status: tasks.status,
          source_assignee: users.name,
          project_prefix: projects.prefix,
        })
        .from(taskRelationships)
        .innerJoin(tasks, eq(taskRelationships.source_task_id, tasks.id))
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .leftJoin(users, eq(tasks.assignee_id, users.id))
        .where(and(
          eq(taskRelationships.target_task_id, taskId),
          eq(tasks.org_id, orgId),
          eq(tasks.is_deleted, false),
          ...(await taskReadConditions()),
        ));

      const blocks = blocksRels
        .filter((r) => r.rel_type === 'blocks')
        .map((r) => ({
          task: `${r.project_prefix}-${r.target_number}: ${r.target_title}`,
          status: r.target_status,
          assignee: r.target_assignee,
        }));

      const blocked_by = blockedByRels
        .filter((r) => r.rel_type === 'blocks')
        .map((r) => ({
          task: `${r.project_prefix}-${r.source_number}: ${r.source_title}`,
          status: r.source_status,
          assignee: r.source_assignee,
        }));

      const relates_to = [
        ...blocksRels
          .filter((r) => r.rel_type === 'relates_to')
          .map((r) => ({
            task: `${r.project_prefix}-${r.target_number}: ${r.target_title}`,
            status: r.target_status,
            assignee: r.target_assignee,
          })),
        ...blockedByRels
          .filter((r) => r.rel_type === 'relates_to')
          .map((r) => ({
            task: `${r.project_prefix}-${r.source_number}: ${r.source_title}`,
            status: r.source_status,
            assignee: r.source_assignee,
          })),
      ];

      // Add citations for related tasks
      for (const r of blocksRels) {
        citations.push({
          type: 'task',
          id: r.target_task_id,
          title: `${r.project_prefix}-${r.target_number}: ${r.target_title}`,
        });
      }
      for (const r of blockedByRels) {
        citations.push({
          type: 'task',
          id: r.source_task_id,
          title: `${r.project_prefix}-${r.source_number}: ${r.source_title}`,
        });
      }

      return {
        result: { blocks, blocked_by, relates_to },
        citations,
      };
    }

    case 'search_blockers': {
      const days = params.days || 7;
      const since = new Date();
      since.setDate(since.getDate() - days);

      const query = params.query as string;

      // Build search conditions — search for the query PLUS blocker-related keywords
      const blockerKeywords = ['blocked', 'stuck', 'waiting', "can't", 'blocker', 'dependency'];
      const keywordPatterns = [query, ...blockerKeywords];

      // Use OR logic: message matches the query or contains blocker keywords
      const searchConditions = keywordPatterns.map((kw) =>
        ilike(messages.content, `%${kw}%`),
      );

      const results = await db
        .select({
          id: messages.id,
          content: messages.content,
          user_name: messageAuthorForAgents,
          space_id: messages.space_id,
          created_at: messages.created_at,
        })
        .from(messages)
        .innerJoin(users, eq(messages.user_id, users.id))
        .innerJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, orgId)))
        .leftJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, _userId)))
        .where(
          and(
            eq(messages.org_id, orgId),
            eq(messages.is_deleted, false),
            isNotHiddenMessageSql(messages.metadata),
            eq(spaces.is_archived, false),
            or(publicSpaceVisibleSql(spaces.type, spaces.org_id, _userId), sql`${spaceMembers.id} IS NOT NULL`),
            gte(messages.created_at, since),
            or(...searchConditions),
          ),
        )
        .orderBy(desc(messages.created_at))
        .limit(15);

      // Resolve space names
      const spaceIds = [...new Set(results.map((r) => r.space_id))];
      const spaceMap = new Map<string, string>();
      if (spaceIds.length > 0) {
        const spaceRows = await db
          .select({ id: spaces.id, name: spaces.name })
          .from(spaces)
          .where(inArray(spaces.id, spaceIds));
        spaceRows.forEach((s) => spaceMap.set(s.id, s.name));
      }

      const formatted = results.map((r) => ({
        id: r.id,
        content: r.content,
        author: r.user_name,
        space: spaceMap.get(r.space_id) || 'unknown',
        space_id: r.space_id,
        timestamp: r.created_at,
      }));

      results.forEach((m) => {
        citations.push(deftyMessageCitation({ id: m.id, spaceId: m.space_id,
          author: m.user_name, createdAt: m.created_at }));
      });

      return { result: formatted, citations };
    }

    // ─── Knowledge Tools ───

    case 'search_knowledge': {
      const query = params.query as string;
      const limit = (params.limit as number) || 10;

      // Determine which wiki types to query based on params.type filter.
      // 'decision' → types:['decisions'], others → types:['wiki'] with optional
      // post-filter on metadata.type for resource / action_item / note.
      let retrieveTypes: Array<'wiki' | 'decisions'> = ['wiki', 'decisions'];
      let metadataTypeFilter: string | null = null;

      if (params.type) {
        switch (params.type) {
          case 'decision':
            retrieveTypes = ['decisions'];
            break;
          case 'resource':
            retrieveTypes = ['wiki'];
            metadataTypeFilter = 'resource';
            break;
          case 'action_item':
            // Closest wiki equivalent is 'procedure'
            retrieveTypes = ['wiki'];
            metadataTypeFilter = 'procedure';
            break;
          case 'note':
            retrieveTypes = ['wiki'];
            metadataTypeFilter = 'fact';
            break;
          default:
            retrieveTypes = ['wiki', 'decisions'];
        }
      }

      // Use retrieveContext for FTS + hybrid ranking.
      const contextResults = await retrieveContext({
        query,
        org_id: orgId,
        user_id: _userId,
        conversation_id: conversationId,
        agent_employee_id: agentEmployeeId,
        types: retrieveTypes,
        limit,
      });

      // Post-filter by metadata.type if a type mapping requires it.
      let filteredResults = contextResults;
      if (metadataTypeFilter) {
        filteredResults = contextResults.filter(
          (r) => r.metadata?.type === metadataTypeFilter,
        );
      }

      // Post-filter by space_name if provided — resolve only rooms the caller
      // can read under D-003 so hidden room names cannot be probed.
      if (params.space_name) {
        const resolvedRoom = await resolveReadableRoom({
          orgId,
          userId: _userId,
          name: params.space_name,
          includePublic: true,
        });
        if (!resolvedRoom.room) {
          return { result: { error: resolvedRoom.error, code: resolvedRoom.code }, citations: [] };
        }
        filteredResults = filteredResults.filter(
          (r) => (r.metadata?.space_id ?? (r as any).space_id) === resolvedRoom.room!.id,
        );
      }

      // Re-fetch full wiki_pages fields (guarded space_id, user_id, created_at, tags) for
      // matched IDs so we can return the expected response shape without leaking hidden rooms.
      const matchedIds = filteredResults.map((r) => r.source_id);
      let wikiRows: Array<{
        id: string;
        type: string;
        title: string;
        content: string;
        tags: string[] | null;
        space_id: string | null;
        user_id: string | null;
        created_at: Date;
      }> = [];
      if (matchedIds.length > 0) {
        wikiRows = await db
          .select({
            id: wikiPages.id,
            type: wikiPages.type,
            title: wikiPages.title,
            content: wikiPages.content,
            tags: wikiPages.tags,
            space_id: guardedSpaceIdSql(_userId, wikiPages.space_id, orgId),
            user_id: wikiPages.user_id,
            created_at: wikiPages.created_at,
          })
          .from(wikiPages)
          .where(and(eq(wikiPages.org_id, orgId), inArray(wikiPages.id, matchedIds)));
      }

      // Resolve space names only for space_ids that passed D-003 readableSpaceSql above.
      const wikiSpaceIds = [...new Set(wikiRows.map((r) => r.space_id).filter(Boolean))] as string[];
      const wikiSpaceMap = new Map<string, string>();
      if (wikiSpaceIds.length > 0) {
        const spaceRows = await db
          .select({ id: spaces.id, name: spaces.name })
          .from(spaces)
          .where(and(eq(spaces.org_id, orgId), inArray(spaces.id, wikiSpaceIds)));
        spaceRows.forEach((s) => wikiSpaceMap.set(s.id, s.name));
      }

      // Preserve ranking order from retrieveContext.
      const wikiRowMap = new Map(wikiRows.map((r) => [r.id, r]));
      const orderedRows = matchedIds
        .map((id) => wikiRowMap.get(id))
        .filter((r): r is NonNullable<typeof r> => r !== undefined);

      const formatted = orderedRows.map((r) => ({
        id: r.id,
        type: r.type,
        title: r.title,
        content: r.content,
        // metadata: expose tags as metadata for consistency; wiki pages don't have
        // a separate metadata JSON column, so we synthesize a minimal object.
        metadata: { tags: r.tags ?? [] },
        space: r.space_id ? (wikiSpaceMap.get(r.space_id) ?? null) : null,
        // author_name is not stored on wiki_pages directly; return null honestly
        // rather than synthesizing a false value.
        author: null as string | null,
        created_at: r.created_at,
      }));

      formatted.forEach((k) => {
        citations.push({ type: 'knowledge', id: k.id, title: `${k.type}: ${k.title}` });
      });

      return { result: formatted, citations };
    }

    // ─── Manager / Team Tools ───

    case 'get_team_health': {
      // A project-scoped employee gets the cards without the People Graph trend.
      const graphAllowed = !(await peopleGraphRefusal());
      const userIsManager = await isManager(_userId, orgId);

      // Get all org members
      const members = await db
        .select({ userId: orgMembers.user_id, name: users.name })
        .from(orgMembers)
        .innerJoin(users, eq(orgMembers.user_id, users.id))
        .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)));

      // If not a manager, only return the requesting user's own data
      const targetMembers = userIsManager
        ? (params.user_name
            ? members.filter((m) => m.name.toLowerCase().includes((params.user_name as string).toLowerCase()))
            : members)
        : members.filter((m) => m.userId === _userId);

      const healthCards: any[] = [];
      const result = userIsManager
        ? { cards: healthCards }
        : { note: 'Showing your own health data only (manager access required for team view)', cards: healthCards };
      if (!targetMembers.length) return { result, citations: [] };

      const memberIds = sql`${sql.param(targetMembers.map((member) => member.userId))}::text[]`;
      const now = new Date();
      const today = await askersToday();
      const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const taskRows = await db
        .select({
          userId: tasks.assignee_id,
          active: sql<number>`count(*)::int`,
          overdue: sql<number>`count(*) filter (where ${overdueSql(today)})::int`,
        })
        .from(tasks)
        .innerJoin(projects, eq(tasks.project_id, projects.id))
        .where(and(
          eq(tasks.org_id, orgId),
          sql`${tasks.assignee_id} = any(${memberIds})`,
          eq(tasks.is_deleted, false),
          ...(await taskReadConditions()),
          sql`${tasks.status} NOT IN ('done', 'cancelled')`,
        ))
        .groupBy(tasks.assignee_id);
      const tasksByMember = new Map(taskRows.map((row) => [row.userId, row]));

      // Count recent messages only in rooms the asker can read.
      const messageRows = await db
        .select({ userId: messages.user_id, count: sql<number>`count(*)::int` })
        .from(messages)
        .where(and(
          eq(messages.org_id, orgId),
          sql`${messages.user_id} = any(${memberIds})`,
          readableSpaceSql(_userId, messages.space_id, messages.org_id),
          eq(messages.is_deleted, false),
          visibleActivitySince(oneWeekAgo),
        ))
        .groupBy(messages.user_id);
      const messagesByMember = new Map(messageRows.map((row) => [row.userId, row.count]));

      // The graph has at most one activity trend per person in this workspace.
      const trends = !graphAllowed ? [] : await db
        .select({ userId: peoplePatterns.user_id, pattern_data: peoplePatterns.pattern_data })
        .from(peoplePatterns)
        .where(and(
          eq(peoplePatterns.org_id, orgId),
          sql`${peoplePatterns.user_id} = any(${memberIds})`,
          eq(peoplePatterns.pattern_type, 'activity_trend'),
        ));
      const trendsByMember = new Map(trends.map((row) => [row.userId, row.pattern_data]));

      for (const member of targetMembers) {
        const counts = tasksByMember.get(member.userId);
        const activeTasks = Number(counts?.active ?? 0);
        const overdueTasks = Number(counts?.overdue ?? 0);
        const messageCount = Number(messagesByMember.get(member.userId) ?? 0);

        // Determine health status
        let status: 'green' | 'yellow' | 'red' = 'green';
        let insight = 'On track';

        if (overdueTasks >= 3 || (activeTasks > 8 && overdueTasks > 0)) {
          status = 'red';
          insight = `${overdueTasks} overdue tasks, ${activeTasks} active — needs support`;
        } else if (overdueTasks > 0 || activeTasks > 6 || messageCount === 0) {
          status = 'yellow';
          if (overdueTasks > 0) insight = `${overdueTasks} overdue task(s)`;
          else if (activeTasks > 6) insight = `Heavy workload: ${activeTasks} active tasks`;
          else insight = 'Low engagement this week';
        } else {
          insight = `${activeTasks} active tasks, ${messageCount} messages this week`;
        }

        healthCards.push({
          user_id: member.userId,
          name: member.name,
          status,
          insight,
          active_tasks: activeTasks,
          overdue_tasks: overdueTasks,
          messages_7d: messageCount,
          activity_trend: trendsByMember.get(member.userId) ?? null,
        });
      }

      return { result, citations: [] };
    }

    case 'get_team_performance': {
      const projectName = params.project_name as string | undefined;
      let projectId: string | undefined;
      const access = await employeeProjectAccess();

      if (access && (!access.resolved || !access.unrestricted)) {
        if (!access.resolved) {
          return { result: { error: 'Agent employee project scope could not be resolved' }, citations: [] };
        }
        if (!projectName) {
          return {
            result: { error: 'A project_name within the employee project scope is required' },
            citations: [],
          };
        }
        const [project] = await db
          .select({ id: projects.id })
          .from(projects)
          .where(and(
            eq(projects.org_id, orgId),
            eq(projects.is_deleted, false),
            inArray(projects.id, access.projectIds),
            ilike(projects.name, `%${projectName}%`),
          ))
          .limit(1);
        if (!project) {
          return { result: { error: 'Project not found within employee project scope' }, citations: [] };
        }
        projectId = project.id;
      }

      if (!projectId && projectName) {
        const [proj] = await db
          .select({ id: projects.id })
          .from(projects)
          .where(and(
            eq(projects.org_id, orgId),
            eq(projects.is_deleted, false),
            visibleProjectSql(_userId),
            ilike(projects.name, `%${projectName}%`),
          ))
          .limit(1);
        if (!proj) {
          return { result: { error: 'Project not found' }, citations: [] };
        }
        projectId = proj.id;
      }

      // Only completions of tasks the caller may see (lib/task-visibility.ts).
      const velocity = await velocityCalculator(orgId, projectId, _userId);
      return { result: velocity, citations: [] };
    }

    case 'get_workload_balance': {
      const access = await employeeProjectAccess();
      if (access && (!access.resolved || !access.unrestricted)) {
        return {
          result: { error: 'Workload balance is unavailable for project-scoped employees', code: AGENT_TOOL_REFUSED },
          citations: [],
        };
      }
      const workload = await workloadAnalyzer(orgId, _userId);
      return { result: workload, citations: [] };
    }

    case 'prep_oneone': {
      // Check manager access
      const canPrep = await isManager(_userId, orgId);
      if (!canPrep) {
        return {
          result: { error: 'Manager role required. Only org owners and admins can generate 1:1 preps.', code: AGENT_TOOL_REFUSED },
          citations: [],
        };
      }

      const access = await employeeProjectAccess();
      if (access && (!access.resolved || !access.unrestricted)) {
        return {
          result: { error: '1:1 prep is unavailable for project-scoped employees', code: AGENT_TOOL_REFUSED },
          citations: [],
        };
      }

      // Resolve person by name, among active members only (as the manager
      // route does): a removed member's People Graph rows are no longer
      // rebuilt, so they may predate the graph's public-rooms-only rule.
      const personName = params.person as string;
      const [targetUser] = await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .innerJoin(orgMembers, eq(users.id, orgMembers.user_id))
        .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true), ilike(users.name, `%${personName}%`)))
        .limit(1);

      if (!targetUser) {
        return { result: { error: `User "${personName}" not found in this organization` }, citations: [] };
      }

      const prep = await generateOneOnePrep(_userId, targetUser.id, orgId);
      citations.push({ type: 'user', id: targetUser.id, title: targetUser.name });
      return { result: prep, citations };
    }

    case 'find_expert': {
      const graphRefused = await peopleGraphRefusal();
      if (graphRefused) return graphRefused;
      const topic = params.topic as string;
      const experts = await db
        .select({
          user_name: users.name,
          topic: peopleExpertise.topic,
          score: peopleExpertise.expertise_score,
          message_count: peopleExpertise.message_count,
          tasks_completed: peopleExpertise.tasks_completed_count,
        })
        .from(peopleExpertise)
        .innerJoin(users, eq(peopleExpertise.user_id, users.id))
        .where(and(
          eq(peopleExpertise.org_id, orgId),
          ilike(peopleExpertise.topic, `%${topic}%`),
        ))
        .orderBy(desc(peopleExpertise.expertise_score))
        .limit(5);

      if (experts.length === 0) {
        return { result: { message: `No experts found for "${topic}"`, experts: [] }, citations: [] };
      }

      experts.forEach((e) => {
        citations.push({ type: 'expertise', id: e.user_name, title: `${e.user_name} — ${e.topic}` });
      });

      return { result: { experts }, citations };
    }

    case 'get_team_dynamics': {
      const graphRefused = await peopleGraphRefusal();
      if (graphRefused) return graphRefused;
      // Get relationships
      const relationships = await db
        .select({
          user_a_id: peopleRelationships.user_a_id,
          user_b_id: peopleRelationships.user_b_id,
          relationship_type: peopleRelationships.relationship_type,
          strength: peopleRelationships.strength,
          direction: peopleRelationships.direction,
        })
        .from(peopleRelationships)
        .where(eq(peopleRelationships.org_id, orgId));

      // Get top interaction pairs
      const topPairs = await db
        .select({
          user_a_id: peopleInteractions.user_a_id,
          user_b_id: peopleInteractions.user_b_id,
          score: peopleInteractions.recency_weighted_score,
          interaction_count: peopleInteractions.interaction_count,
        })
        .from(peopleInteractions)
        .where(eq(peopleInteractions.org_id, orgId))
        .orderBy(desc(peopleInteractions.recency_weighted_score))
        .limit(10);

      // Resolve user names for all IDs
      const allUserIds = new Set<string>();
      relationships.forEach((r) => { allUserIds.add(r.user_a_id); allUserIds.add(r.user_b_id); });
      topPairs.forEach((p) => { allUserIds.add(p.user_a_id); allUserIds.add(p.user_b_id); });

      const nameMap = new Map<string, string>();
      if (allUserIds.size > 0) {
        const userRows = await db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, [...allUserIds]));
        userRows.forEach((u) => nameMap.set(u.id, u.name));
      }

      const collaborationClusters = topPairs.map((p) => ({
        person_a: nameMap.get(p.user_a_id) || p.user_a_id,
        person_b: nameMap.get(p.user_b_id) || p.user_b_id,
        score: p.score,
        interactions: Number(p.interaction_count),
      }));

      const tensions = relationships
        .filter((r) => r.relationship_type === 'tension')
        .map((r) => ({
          person_a: nameMap.get(r.user_a_id) || r.user_a_id,
          person_b: nameMap.get(r.user_b_id) || r.user_b_id,
          strength: r.strength,
        }));

      const mentoringPairs = relationships
        .filter((r) => r.relationship_type === 'mentor_mentee')
        .map((r) => ({
          mentor: r.direction === 'a_to_b' ? (nameMap.get(r.user_a_id) || r.user_a_id) : (nameMap.get(r.user_b_id) || r.user_b_id),
          mentee: r.direction === 'a_to_b' ? (nameMap.get(r.user_b_id) || r.user_b_id) : (nameMap.get(r.user_a_id) || r.user_a_id),
          strength: r.strength,
        }));

      const closeCollaborators = relationships
        .filter((r) => r.relationship_type === 'close_collaborator')
        .map((r) => ({
          person_a: nameMap.get(r.user_a_id) || r.user_a_id,
          person_b: nameMap.get(r.user_b_id) || r.user_b_id,
          strength: r.strength,
        }));

      return {
        result: {
          collaboration_clusters: collaborationClusters,
          close_collaborators: closeCollaborators,
          tensions,
          mentoring_pairs: mentoringPairs,
        },
        citations: [],
      };
    }

    case 'analyze_skills_gap': {
      const graphRefused = await peopleGraphRefusal();
      if (graphRefused) return graphRefused;
      const gaps = await skillsGapAnalyzer(orgId);
      return { result: gaps, citations: [] };
    }

    case 'get_burnout_risks': {
      // PRIVACY: Only return if user is admin/owner
      const canView = await isManager(_userId, orgId);
      if (!canView) {
        return {
          result: { error: 'Manager role required. Only org owners and admins can view burnout risk data.', code: AGENT_TOOL_REFUSED },
          citations: [],
        };
      }

      const alerts = await db
        .select({
          user_name: users.name,
          confidence: burnoutAlerts.confidence,
          status: burnoutAlerts.status,
          created_at: burnoutAlerts.created_at,
        })
        .from(burnoutAlerts)
        .innerJoin(users, eq(burnoutAlerts.user_id, users.id))
        .where(and(
          eq(burnoutAlerts.org_id, orgId),
          eq(burnoutAlerts.status, 'active'),
          // Each alert is built from what its one recipient can read
          // (services/burnout-detector.ts): only that recipient sees it.
          eq(burnoutAlerts.alerted_to, _userId),
        ));

      // Return alerts WITHOUT message content or detailed signals — only patterns
      const result = alerts.map((a) => ({
        person: a.user_name,
        confidence: a.confidence,
        status: a.status,
        detected_at: a.created_at,
      }));

      return {
        result: { alerts: result, count: result.length },
        citations: [],
      };
    }

    // ─── Wiki Tools ───

    case 'wiki_search': {
      const wrong = wrongPageFilter(params);
      if (wrong) return { result: { error: wrong }, citations: [] };
      const reader = await resolveNativeWikiReader({ orgId, userId: _userId,
        agentEmployeeId, conversationId, audience });
      const pages = reader ? await searchNativeWiki(reader, params, undefined, embeddingFor) : [];
      const citations: Citation[] = pages.map((p) => ({
        type: 'wiki',
        id: p.id,
        title: p.title,
      }));
      return { result: { pages, count: pages.length }, citations };
    }

    case 'wiki_read': {
      const { slug } = params;
      const reader = await resolveNativeWikiReader({ orgId, userId: _userId,
        agentEmployeeId, conversationId, audience });
      const read = reader && typeof slug === 'string' ? await readNativeWiki(reader, slug) : null;
      if (!read) {
        return { result: { error: `Wiki page "${slug}" not found` }, citations: [] };
      }
      return {
        result: {
          title: read.page.title,
          slug: read.page.slug,
          url: `/knowledge?slug=${encodeURIComponent(read.page.slug)}`,
          type: read.page.type,
          scope: read.page.scope,
          content: read.page.content,
          summary: read.page.summary,
          confidence: read.page.confidence,
          ...decisionState(read.page),
          version: read.page.version,
          updated_at: read.page.updated_at,
          linked_pages: read.linked_pages,
          backlinks: read.backlinks,
          // A page's sources are checked for the asker only: a shared conversation gets none.
          citations: audience ? [] : read.citations,
        },
        citations: [{ type: 'wiki', id: read.page.id, title: read.page.title, url: `/knowledge?slug=${encodeURIComponent(read.page.slug)}` }],
      };
    }

    case 'wiki_write': {
      if (!params || typeof params !== 'object' || Array.isArray(params)) return { result: { error: 'Invalid action target' }, citations: [] };
      const { slug: existingSlug, title, type: pageType, summary, related_slugs } = params;
      let content = params.content;
      const optionalText = (v: unknown) => v === undefined || v === null || typeof v === 'string';
      if (![existingSlug, title, content, pageType, summary].every(optionalText) || !(related_slugs === undefined
        || related_slugs === null || (Array.isArray(related_slugs) && related_slugs.every((s) => typeof s === 'string')))) {
        return { result: { error: 'Invalid action target' }, citations: [] };
      }
      const relatedSlugs: string[] = related_slugs ?? [];
      const notFound = (slug: string) => ({ result: { error: `Wiki page "${slug}" not found` }, citations: [] });
      const reader = await resolveNativeWikiReader({ orgId, userId: _userId, agentEmployeeId, conversationId, audience });
      const writable = reader ? writableNativeWikiPageCondition(reader) : undefined;

      if (existingSlug) {
        // UPDATE existing page
        if (!reader) return notFound(existingSlug);
        const [existing] = await db.select()
          .from(wikiPages)
          .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.slug, existingSlug), eq(wikiPages.is_deleted, false), writable))
          .limit(1);

        if (!existing) {
          return { result: { error: `Wiki page "${existingSlug}" not found` }, citations: [] };
        }
        const precheck = await resolveVisibleWikiSlugs(db, orgId, writable, relatedSlugs);
        if ('notFoundSlug' in precheck) return notFound(precheck.notFoundSlug);
        if (existing.scope === 'org' && await isGuestMember(orgId, reader.subjectUserId)) {
          return { result: { error: GUEST_ORG_MEMORY_ERROR, code: GUEST_ORG_MEMORY_CODE }, citations: [] };
        }

        if (isKnowledgePageTooLong(content, existing.content)) return { result: { error: KNOWLEDGE_PAGE_TOO_LONG_ERROR }, citations: [] };

        const updates: Record<string, any> = {};
        if (title) updates.title = title;
        if (summary) updates.summary = summary;
        if (pageType) updates.type = pageType;

        const outcome = await db.transaction(async (tx) => {
          const linked = await resolveVisibleWikiSlugs(tx, orgId, writable, relatedSlugs);
          if ('notFoundSlug' in linked) return linked;
          // Another save may have landed since the first read: compare with the locked row, and keep it in the history.
          const [current] = await tx.select({
            title: wikiPages.title, content: wikiPages.content, summary: wikiPages.summary, version: wikiPages.version,
          }).from(wikiPages)
            .where(and(eq(wikiPages.id, existing.id), eq(wikiPages.org_id, orgId), eq(wikiPages.is_deleted, false))).for('no key update');
          if (!current) return { notFoundSlug: existingSlug as string };
          if (content) content = await knowledgeTextBy({ orgId, employeeId: agentEmployeeId }, content, current.content);
          if (content && content !== current.content) {
            if (isKnowledgePageTooLong(content, current.content)) return { tooLong: true as const };
            updates.content = content;
            updates.previous_content = current.content;
          }
          if (updates.content || (title && title !== current.title)) {
            updates.version = current.version + 1;
            await tx.insert(wikiPageVersions).values({ page_id: existing.id, ...current, edited_by: reader.subjectUserId }).onConflictDoNothing();
          }
          if (Object.keys(updates).length > 0) await tx.update(wikiPages).set(updates).where(eq(wikiPages.id, existing.id));
          if (relatedSlugs.length > 0) {
            await tx.delete(wikiLinks).where(eq(wikiLinks.source_page_id, existing.id));
            for (const id of linked.ids.filter((id) => id !== existing.id)) {
              await tx.insert(wikiLinks).values({ org_id: orgId, source_page_id: existing.id, target_page_id: id }).onConflictDoNothing();
            }
          }
          await tx.insert(wikiOpsLog).values({ org_id: orgId, operation: 'update', page_id: existing.id,
            details: { updated_fields: Object.keys(updates), by_agent: true }, performed_by: reader.subjectUserId });
          return linked;
        });
        if ('tooLong' in outcome) return { result: { error: KNOWLEDGE_PAGE_TOO_LONG_ERROR }, citations: [] };
        if ('notFoundSlug' in outcome) return notFound(outcome.notFoundSlug);
        return { result: { success: true, slug: existingSlug, action: 'updated' }, citations: [] };
      } else {
        if (!title || !content || !pageType) {
          return { result: { error: 'title, content, and type are required to create a wiki page' }, citations: [] };
        }
        content = await knowledgeTextBy({ orgId, employeeId: agentEmployeeId }, content);
        if (isKnowledgePageTooLong(content)) return { result: { error: KNOWLEDGE_PAGE_TOO_LONG_ERROR }, citations: [] };
        if (relatedSlugs.length > 0 && !reader) return notFound(relatedSlugs[0]!);
        const precheck = await resolveVisibleWikiSlugs(db, orgId, writable, relatedSlugs);
        if ('notFoundSlug' in precheck) return notFound(precheck.notFoundSlug);
        if (!reader) return { result: { error: 'Active workspace membership is required to write wiki pages' }, citations: [] };
        if (await isGuestMember(orgId, reader.subjectUserId)) {
          return { result: { error: GUEST_ORG_MEMORY_ERROR, code: GUEST_ORG_MEMORY_CODE }, citations: [] };
        }

        const baseSlug = newWikiPageBaseSlug(title);

        const created = await db.transaction(async (tx) => {
          const linked = await resolveVisibleWikiSlugs(tx, orgId, writable, relatedSlugs);
          if ('notFoundSlug' in linked) return linked;
          const page = await insertWikiPageWithRetry(baseSlug, (slug) => tx.insert(wikiPages).values({
            org_id: orgId, scope: 'org', type: pageType, title, slug,
            summary: summary || null, content, confidence: 1.0,
          }).onConflictDoNothing({ target: [wikiPages.org_id, wikiPages.slug] }).returning());
          for (const id of linked.ids.filter((id) => id !== page.id)) {
            await tx.insert(wikiLinks).values({ org_id: orgId, source_page_id: page.id, target_page_id: id }).onConflictDoNothing();
          }
          await tx.insert(wikiOpsLog).values({ org_id: orgId, operation: 'create', page_id: page.id,
            details: { title, type: pageType, by_agent: true }, performed_by: reader.subjectUserId });
          return { slug: page.slug };
        });
        if ('notFoundSlug' in created) return notFound(created.notFoundSlug);
        return { result: { success: true, slug: created.slug, action: 'created' }, citations: [] };
      }
    }

    case 'wiki_suggest_update': {
      if (!params || typeof params !== 'object' || Array.isArray(params)) return { result: { error: 'Invalid action target' }, citations: [] };
      const { slug, suggested_content, reason } = params as { slug: string; suggested_content: string; reason: string };
      if (![slug, suggested_content, reason].every((v) => v == null || typeof v === 'string')) return { result: { error: 'Invalid action target' }, citations: [] };
      if (!slug || !suggested_content || !reason) return { result: { error: 'slug, suggested_content, and reason are required' }, citations: [] };

      // Verify page exists
      const reader = await resolveNativeWikiReader({ orgId, userId: _userId, agentEmployeeId, conversationId, audience });
      const [page] = reader ? await db.select({ id: wikiPages.id, title: wikiPages.title })
        .from(wikiPages)
        .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.slug, slug), eq(wikiPages.is_deleted, false), writableNativeWikiPageCondition(reader)))
        .limit(1) : [];

      if (!page || !reader) {
        return { result: { error: `Wiki page "${slug}" not found` }, citations: [] };
      }

      // Log the suggestion in ops log
      await db.insert(wikiOpsLog).values({
        org_id: orgId,
        operation: 'suggest_update',
        page_id: page.id,
        details: { suggested_content, reason, by_agent: true },
        performed_by: reader.subjectUserId,
      });

      return {
        result: { success: true, message: `Suggestion logged for "${page.title}". A team member will review it.` },
        citations: [{ type: 'wiki', id: page.id, title: page.title }],
      };
    }

    // ─── Superintendent Tools (read-only) ───

    case 'list_agent_employees': {
      const { status_filter } = params as { status_filter?: string };

      let query = db
        .select({
          id: agentEmployees.id,
          name: agentEmployees.name,
          slug: agentEmployees.slug,
          role: agentEmployees.role,
          is_active: agentEmployees.is_active,
          trust_level: agentEmployees.trust_level,
          daily_action_count: currentDailyUsage.daily_action_count,
          max_daily_actions: agentEmployees.max_daily_actions,
          is_byoa: agentEmployees.is_byoa,
          created_at: agentEmployees.created_at,
          updated_at: agentEmployees.updated_at,
          usage_shown: agentUsageShownSql(orgId, _userId, agentEmployeeId),
        })
        .from(agentEmployees)
        .where(and(
          eq(agentEmployees.org_id, orgId),
          or(eq(agentEmployees.is_deleted, false), canonicalDeftyEmployeeCondition()),
          status_filter === 'active' ? eq(agentEmployees.is_active, true)
            : status_filter === 'paused' ? eq(agentEmployees.is_active, false) : undefined,
          notSomebodyElsesAgentSql(orgId, _userId),
        ))
        .orderBy(desc(agentEmployees.created_at));

      const employees = await query;
      return {
        result: {
          employees: employees.map((e) => ({
            id: e.id,
            name: e.name,
            slug: e.slug,
            role: e.role,
            status: e.is_active ? 'active' : 'paused',
            ...(e.usage_shown && { trust_level: e.trust_level, daily_actions: `${e.daily_action_count}/${e.max_daily_actions}` }),
            is_byoa: e.is_byoa,
            created_at: e.created_at,
            updated_at: e.updated_at,
          })),
          total: employees.length,
        },
        citations: [],
      };
    }

    case 'get_agent_activity': {
      const { employee_id, limit: resultLimit } = params as { employee_id?: string; limit?: number };
      const maxResults = Math.min(resultLimit || 20, 100);

      const callerRole = agentEmployeeId
        ? 'member'
        : (await requireActiveOrgMembership(orgId, _userId)).role;
      const conditions = [
        eq(agentActions.org_id, orgId),
        visibleModuleActionSql(callerRole, agentEmployeeId
          ? { agentEmployeeId }
          : { userId: _userId, orgId }),
      ];
      // Capture params copy chat text; they follow every evidence message,
      // as on the web activity routes.
      if (!agentEmployeeId) conditions.push(visibleCaptureActionSql({ id: _userId, org_id: orgId }));
      // Read as an employee on a person's behalf (Defty or an employee
      // answering them, or a plan of theirs run as an employee): the result
      // reaches that person, so their own row rule applies too (check 13,
      // DFX3). A person no longer an active member reads nothing.
      // An employee's read also leaves out the steps of a plan whose creator
      // lost one of its rooms, as its queues do (DFX3): another member who
      // shares the employee does not read them either.
      // Nor what it did in projects it no longer works in.
      if (agentEmployeeId) conditions.push(actionPlanRoomsReadableSql(), actionInAgentProjectsSql(agentEmployeeId));
      // D-003: the content rule of the person the result reaches. A read as
      // an employee on a person's behalf takes that person's role; the
      // employee's own read (no person) keeps its row rule.
      let contentRole: string | undefined = agentEmployeeId ? undefined : callerRole;
      if (agentEmployeeId && _userId) {
        const [person] = await db.select({ kind: users.kind, role: orgMembers.role, active: orgMembers.is_active })
          .from(users)
          .leftJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, orgId)))
          .where(eq(users.id, _userId))
          .limit(1);
        if (person?.kind === 'human') {
          contentRole = person.role ?? undefined;
          // Their own row rule in full, as when they ask themselves: the content rule below relies on it.
          if (person.active) conditions.push(visibleModuleActionSql(contentRole, { userId: _userId, orgId }), visibleCaptureActionSql({ id: _userId, org_id: orgId }));
          else conditions.push(sql`false`);
        }
      }
      if (employee_id) {
        conditions.push(eq(agentActions.agent_employee_id, employee_id));
      }

      const rows = await db
        .select({
          id: agentActions.id,
          user_id: agentActions.user_id,
          action: agentActions.action,
          params: agentActions.params,
          approval_status: agentActions.approval_status,
          agent_employee_id: agentActions.agent_employee_id,
          source: agentActions.source,
          created_at: agentActions.created_at,
          executed_at: agentActions.executed_at,
          error: agentActions.error,
        })
        .from(agentActions)
        .where(and(...conditions))
        .orderBy(desc(agentActions.created_at))
        .limit(maxResults);
      // M7 fix round 4: the result reaches the person reading (and the model
      // repeats it), so a document draft's text is there only for the person
      // who asked for it; an owner or admin reading others' actions gets its size.
      // D-003 last, so it always wins: content from rooms or targets the
      // reader can't read is redacted (redactActionContent).
      // D-003: an owner/admin asking reads no content of actions from rooms or targets they cannot read.
      const read = contentRole ? await withContentVisible({ id: _userId, org_id: orgId, role: contentRole }, rows)
        : rows.map((row) => ({ ...row, content_visible: true }));
      const actions = read.map((row) => {
        const { user_id: _requester, ...shown } = redactActionContent(documentTextParamsForViewer(row, _userId, 'agent'));
        return shown;
      });

      return {
        result: {
          actions,
          total: actions.length,
        },
        citations: [],
      };
    }

    case 'get_agent_economics': {
      const employees = await db
        .select({
          id: agentEmployees.id,
          name: agentEmployees.name,
          role: agentEmployees.role,
          is_active: agentEmployees.is_active,
          daily_action_count: currentDailyUsage.daily_action_count,
          max_daily_actions: agentEmployees.max_daily_actions,
          is_byoa: agentEmployees.is_byoa,
          usage_shown: agentUsageShownSql(orgId, _userId, agentEmployeeId),
        })
        .from(agentEmployees)
        .where(and(eq(agentEmployees.org_id, orgId), or(eq(agentEmployees.is_deleted, false), canonicalDeftyEmployeeCondition()), notSomebodyElsesAgentSql(orgId, _userId)))
        .orderBy(asc(agentEmployees.name));
      const used = (e: typeof employees[number]) => (e.usage_shown ? e.daily_action_count : 0);
      employees.sort((a, b) => used(b) - used(a));

      return {
        result: {
          employees: employees.map((e) => ({
            id: e.id,
            name: e.name,
            role: e.role,
            is_active: e.is_active,
            ...(e.usage_shown && { daily_actions_used: e.daily_action_count, daily_actions_limit: e.max_daily_actions }),
            is_byoa: e.is_byoa,
          })),
          total_employees: employees.length,
          total_active: employees.filter((e) => e.is_active).length,
          total_daily_actions_used: employees.reduce((sum, e) => sum + used(e), 0),
        },
        citations: [],
      };
    }

    case 'create_plan': {
      const { title, description, steps } = params as {
        title?: string;
        description?: string;
        steps?: any[];
      };

      if (!title || !steps || !Array.isArray(steps)) {
        return {
          result: { error: 'create_plan requires title and steps' },
          citations: [],
        };
      }

      // Only the executor supplies the parent plan's message, task and API origin.
      const sourceMessageId = planOrigin?.sourceMessageId;
      const planResult = await createPlanRow({
        org_id: orgId,
        user_id: _userId,
        conversation_id: conversationId ?? null,
        agent_employee_id: agentEmployeeId ?? null,
        title,
        description: description ?? null,
        steps,
        ...(sourceMessageId ? { source_message_id: sourceMessageId } : {}),
        ...(planOrigin?.originTaskId ? { origin_task_id: planOrigin.originTaskId } : {}),
        ...(planOrigin?.createdVia === 'api' ? { created_via: 'api' as const } : {}),
      });

      return { result: planResult, citations: [] };
    }

    // B06/C12: advertised read tools that previously fell through to
    // "Unknown tool". Notes and canvases are documents now (F15,
    // lib/legacy-notes.ts): each read answers with the asker's access to the
    // document (lib/document-access.ts), and a canvas only for a room the
    // asker belongs to. Content comes back as Markdown.
    // In a shared conversation each of these is held to its audience, as the
    // document tools are (lib/document-audience.ts).
    case 'read_canvas': {
      // M7: an alias of read_document now (lib/legacy-notes.ts). Its pair
      // write_canvas is retired: executeToolCall answers it before any read.
      logDeprecatedNoteTool('read_canvas');
      await requireActiveOrgMembership(orgId, _userId);
      const spaceName = typeof params.space_name === 'string' ? params.space_name : '';
      if (!spaceName.trim()) return { result: { error: 'space_name is required', code: 'SPACE_REQUIRED' }, citations: [] };
      // The resolver owns every name normalization, so all read paths agree.
      const resolvedRoom = await resolveReadableRoom({ orgId, userId: _userId, name: spaceName, includePublic: false });
      if (!resolvedRoom.room) {
        return { result: { error: resolvedRoom.error, code: resolvedRoom.code }, citations: [] };
      }
      const room = resolvedRoom.room;
      // #629: in a shared conversation, a room not every reader can read is
      // not named (the "no canvas" answer below names it). The canvas itself
      // is a document, held by the documents rule like the others. The asker
      // can read this room, so its canvas was held back: say so (review C1).
      if (audience && !(await roomReadableByAudience(audience, room.id))) {
        return { result: { error: 'Readable room not found.', code: 'SPACE_NOT_FOUND' }, citations: [], withheld: true };
      }
      const canvas = await readCanvasDocument(orgId, _userId, room.id);
      if (!canvas) return { result: { space: room.name, canvas: null, exists: false }, citations: [] };
      return holdDocuments({
        result: { space: room.name, canvas, exists: true },
        citations: [{ type: 'document', id: canvas.id, title: cutText(`${room.name} canvas`, 80), url: canvas.url }],
      });
    }

    case 'search_notes': {
      logDeprecatedNoteTool('search_notes');
      await requireActiveOrgMembership(orgId, _userId);
      const query = typeof params.query === 'string' ? params.query.trim() : '';
      if (!query) return { result: { error: 'query is required', code: 'QUERY_REQUIRED' }, citations: [] };
      const scope = ['mine', 'org', 'all'].includes(params.scope) ? params.scope : 'all';
      const limit = Math.min(Math.max(Number(params.limit) || 10, 1), 50);
      return holdDocumentList(async (audience) => {
        const rows = await searchNoteDocuments({ orgId, userId: _userId, query: query.slice(0, 200), scope, limit, audience });
        return {
          result: { notes: rows, count: rows.length },
          citations: rows.map((row) => ({ type: 'document', id: row.id, title: cutText(row.title || 'Untitled', 80), url: row.url })),
        };
      });
    }

    case 'read_note': {
      logDeprecatedNoteTool('read_note');
      await requireActiveOrgMembership(orgId, _userId);
      const noteId = typeof params.note_id === 'string' ? params.note_id : '';
      if (!noteId) return { result: { error: 'note_id is required', code: 'NOTE_REQUIRED' }, citations: [] };
      const row = await readNoteDocument(orgId, _userId, noteId);
      if (!row) return { result: { error: 'Note not found or not visible to caller', code: 'NOTE_NOT_FOUND' }, citations: [] };
      return holdDocuments({
        result: { id: row.id, document_id: row.id, title: row.title, content: row.content, content_format: row.content_format,
          updated_at: row.updated_at, url: row.url },
        citations: [{ type: 'document', id: row.id, title: cutText(row.title || 'Untitled', 80), url: row.url }],
      });
    }

    // Documents (M3): read with the asker's access (lib/agent-document-tools.ts),
    // then held to a shared conversation's audience (lib/document-audience.ts).
    case 'search_documents':
    case 'list_drive':
      return holdDocumentList((audience) => runDocumentReadTool(toolName, params, orgId, _userId, audience, deftyReader(_userId, conversationId)));
    case 'read_document':
      return holdDocuments(await runDocumentReadTool(toolName, params, orgId, _userId, undefined, deftyReader(_userId, conversationId)));

    case 'read_sheet_range':
      return holdDocuments(await readSheetRangeForAgent(orgId, _userId, params));

    default:
      return { result: { error: `Unknown tool: ${toolName}` }, citations: [] };
  }
}
