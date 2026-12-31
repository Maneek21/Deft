import { APP_REMINDER_ACTION } from './app-reminder-action.js';
import { holdReminderApp, prepareAppReminderProposal, saveApprovedAppReminder } from './app-reminder-proposals.js';
import { mayRunApprovedAction } from './agent-personal-work.js';
import { personalActionRefusal } from './mcp-tools/personal-access.js';
import { writableTaskCondition } from './deleted-project.js';
import { clearAdditionalAssigneeForPrimary } from './task-additional-assignees.js';
import { emitCurrentMessageToSpaceViewers } from './agent-message-run-details.js';
import { createHash } from 'node:crypto';
import { isKnowledgePageTooLong, isTaskCommentTooLong, KNOWLEDGE_PAGE_TOO_LONG_ERROR, TASK_COMMENT_TOO_LONG_ERROR } from '@deft/shared';
import { knowledgeTextBy } from './defty-pictures.js';
import { z } from 'zod';
import { db, withDbAdvisoryLock } from './db.js';
import {
  tasks,
  projects,
  messages,
  spaces,
  spaceMembers,
  agentActions,
  taskActivity,
  taskComments,
  taskLabels,
  labels,
  taskRelationships,
  users,
  wikiPages,
  reminders,
  crossReferences,
  agentEmployees,
  moduleRecords,
} from '@deft/db/schema';
import { enqueue, QUEUE_NAMES } from './queues.js';
import { holdSeat, loadMessagesForReader } from './space-membership.js';
import { eq, and, sql, ilike, desc, inArray, or } from 'drizzle-orm';
import { labelNamedSql } from './guest-names.js';
import { peopleViewer } from './people-visibility.js';
import { emitOrgTaskEvent, getIO } from '../socket.js';
import { tellLinkChanged } from './task-blockers.js';
import { logAuditEvent } from './audit.js';
import { GUEST_ORG_MEMORY_CODE, GUEST_ORG_MEMORY_ERROR, isGuestMember } from './guest-org-memory.js';
import {
  getMCPToolsForAgent,
  parseMCPToolName,
} from './mcp-tools.js';
import { capabilityService } from './capability-service.js';
import { APP_RUN_LEGACY_MCP_CUTOVER_ENABLED } from './env.js';
import { assigneeRefusal, resolveAssignableAssigneeId, resolveAssigneeWithMatches } from './resolve-assignee.js';
import { addTaskLink, detectBlocksCycle } from './task-dependency.js';
import { dispatchAgentEmployeeTask } from './dispatch-agent-task.js';
import { buildTaskAssignmentRevisionMetadataSql } from './task-assignment-revision.js';
import { threadRootId } from './thread-root.js';
import { checkReplyStorm, STORM_THRESHOLD } from './storm-detector.js';
import { DEFTY_NAME } from './ensure-defty-membership.js';
import { assertScheduleRoom } from './workspace-limits.js';
import { resolveSpaceTarget } from './resolve-space-target.js';
import { startTaskRules } from './task-rules.js';
import { createTaskBundle, loadCommittedTaskBundleRows, summarizeCreatedTaskBundle } from './task-bundle.js';
import { bulkUpdateTasks, BulkTaskUpdateError } from './task-bulk-update.js';
import { isRecurrenceTerminalStatus, spawnNextRecurringTaskIfNeeded, type SpawnNextRecurringTaskResult } from './task-recurrence-service.js';
import { holdAccounts, runWithHeldAccounts, tasksStillOpen } from './task-held.js';
import { getProjectResolvedConfig } from './project-resolved-config.js';
import { allowedNextStatuses, isValidTransition } from './task-status-machine.js';
import { isTaskPriority, isTaskStatus, TASK_STATUS_MESSAGE } from './task-priority.js';
import { refusedMoveCopy } from './agent-approval-copy.js';
import {
  agentToolPolicyError,
  consumeAgentDailyActionBudget,
  getActiveAgentToolPolicy,
  isAgentToolDisabled,
  stoppedAgentMessage,
} from './agent-tool-policy.js';
import { HELD_AS_DESTRUCTIVE, endedProposal, getApprovalTier, isDestructiveAction, mandatoryApprovalTier, shouldAutoExecute, type ToolAnnotations } from './agent-approval.js';
import { validateNativeAgentMentionWrite } from './native-mention-agent-writes.js';
import { clientSafeErrorMessage } from './client-safe-error.js';
import { authorizeNativeActionTarget, proposedForAnotherSpace } from './agent-action-visibility.js';
import {
  createNoteDocument, logDeprecatedNoteTool, noteContentJson, noteToolError, omitExecutedToolContent,
  NOTE_TO_WIKI_ACTION, NOTE_TO_WIKI_REFUSAL, noteToWikiApprovedBy,
  promotableNoteDocument, readCanvasDocument, readNoteDocument, searchNoteDocuments, WRITE_CANVAS_RETIRED_ERROR,
} from './legacy-notes.js';
import { guestCanOpenDocument } from './document-edit-landing.js';
import { DOCUMENT_EDIT_ACTION, executeDocumentEditAction } from './document-suggestions.js';
import type { DirectDocumentEdit } from './document-suggestions.js';
import { CREATE_DOCUMENT_ACTION, createAgentDocument, documentEditActionParams, DocumentWriteStopped } from './agent-document-write-tools.js';
import {
  agentCommentActionParams, COMMENT_ON_DOCUMENT_ACTION, endRefusedComment, preparePendingComment, publishAgentComment,
  storePendingCommentInTx, type PendingAgentComment,
} from './document-comments.js';
import { executeWikiWriteAction, TERMINAL_REFUSAL_RESULT, wikiProposalTargetValues } from './wiki-proposal-target.js';
import {
  MODULE_OPERATION_REQUEST_SCHEMAS,
  ModuleIdSchema,
  ModuleIdempotencyKeySchema,
  ModuleMutationResultSchema,
  ModuleRecordResourceIdSchema,
  ModuleRecordTaskWriteRequestSchema,
  parseModuleRecordResourceId,
  type ModuleActor,
  type ModuleMutationResult,
} from '@deft/shared/modules';
import {
  archiveModuleRecord,
  createModuleRecord,
  deftyModuleActor,
  getModuleRecord,
  assertAgentModuleMutationPolicyWithExecutor,
  employeeModuleActor,
  humanModuleActor,
  moduleIdempotencyDigest,
  moduleMutationInputDigest,
  preflightModuleMutation,
  preflightModuleMutationWithExecutor,
  requireModuleInstallationWriteAccessWithExecutor,
  type ModuleDbExecutor,
  recoverModuleMutationByAgentActionId,
  sanitizeModuleActionParamsForHistory,
  untitledRecordName,
  updateModuleRecord,
} from './module-service.js';
import { assertNotGuestLookup } from './module-access-policy.js';
import {
  linkModuleRecordToTask,
  preflightModuleRecordTaskMutationWithExecutor,
  unlinkModuleRecordFromTask,
} from './module-task-links.js';
import { getActiveOrgMembership, requireActiveOrgMembership } from './org-membership.js';
import { generateReceipt } from './receipts.js';
import { visibleTaskCondition } from './task-visibility.js';
import { canAddTasksToProjectSql, visibleProjectSql } from './project-visibility.js';
import { PLAN_TASK_NEEDS_PROJECT, projectForTask, taskAddRefusal } from './resolve-project-target.js';
import { visibleWikiPageCondition } from './wiki-visibility.js';
import { resolveReadableRoom } from './retrieve-context.js';
import {
  employeeProjectAccessAllows,
  employeeProjectsSql,
  loadEmployeeProjectAccess,
} from './mcp-tools/employee-project-access.js';
import {
  MODULE_RECORD_BULK_CREATE_ACTION,
  ModuleRecordBulkCreateError,
  ModuleRecordBulkCreateParamsSchema,
  type ModuleRecordBulkCreateParams,
  executeModuleRecordBulkCreate,
  hasHumanMcpBulkProvenance,
  isModuleRecordBulkCreateAction,
  moduleBulkCreateInputDigest,
  preflightModuleRecordBulkCreate,
  sanitizeModuleBulkCreateParamsForHistory,
} from './module-record-bulk-create.js';
import {
  executeWorkspacePlanImport,
  WORKSPACE_PLAN_IMPORT_ACTION,
} from './workspace-plan-import.js';
import {
  DOCUMENT_SEND_ACTION,
  executeDocumentSend,
} from './document-send.js';

type ModuleEmployeeActionPolicy = {
  id: string;
  trustLevel: 'conservative' | 'standard' | 'autonomous';
  disabledTools: string[];
  unhealthy: boolean;
  unhealthyReason: string | null;
};

function assertModuleEmployeeActionPolicy(
  policy: ModuleEmployeeActionPolicy,
  action: ModuleGovernedRecordWriteAction,
): void {
  if (policy.unhealthy) {
    throw new Error(stoppedAgentMessage(policy.unhealthyReason));
  }
  if (isAgentToolDisabled(policy.disabledTools, action)) {
    throw new Error(`Tool '${action}' is disabled for this agent employee`);
  }
}

function employeeModuleActionActor(
  policy: ModuleEmployeeActionPolicy,
  orgId: string,
  action: ModuleGovernedRecordWriteAction,
  actionId?: string,
) {
  assertModuleEmployeeActionPolicy(policy, action);
  return employeeModuleActor({
    orgId,
    employeeId: policy.id,
    trustLevel: policy.trustLevel,
    source: 'mcp',
    ...(actionId ? { actionId } : {}),
  });
}

async function buildModuleActionActor(
  action: ModuleGovernedRecordWriteAction,
  orgId: string,
  userId: string,
  actionId?: string,
  agentEmployeeId?: string,
  principal?: HumanMcpPrincipal | null,
) {
  if (agentEmployeeId) {
    const policy = await getActiveAgentToolPolicy(orgId, agentEmployeeId);
    if (!policy) {
      throw new Error('Agent employee is inactive, deleted, or outside this organization');
    }
    return employeeModuleActionActor({
      id: policy.employeeId,
      trustLevel: policy.trustLevel,
      disabledTools: policy.disabledTools,
      unhealthy: policy.unhealthy,
      unhealthyReason: policy.unhealthyReason,
    }, orgId, action, actionId);
  }
  const membership = await requireActiveOrgMembership(orgId, userId);
  if (principal) {
    return humanModuleActor({
      orgId,
      userId,
      role: membership.role,
      source: 'mcp',
      scopes: ['write:modules'],
    });
  }
  return deftyModuleActor({
    orgId,
    userId,
    role: membership.role,
    ...(actionId ? { actionId } : {}),
  });
}

// Chat resolves its project before saving the card. Direct proposals and
// legacy MCP also pass through here, sometimes with only a project name.
async function pinTaskProposalProject(params: Record<string, any>, orgId: string, userId: string) {
  if (typeof params.resolved_project_id === 'string' && params.resolved_project_id.trim()) return;
  // Whether they may add a task to the one they name is said where it is made (taskAddRefusal).
  const named = [params.project_name, params.project_id].some((said) => typeof said === 'string' && said.trim() !== '');
  const { project } = await projectForTask(orgId, { id: params.project_id, name: params.project_name, may: named ? visibleProjectSql(userId) : canAddTasksToProjectSql(userId) });
  if (project) params.resolved_project_id = project.id;
}

export async function prepareCreateTaskRecordLink(
  action: string,
  params: Record<string, any>,
  orgId: string,
  userId: string,
  agentEmployeeId?: string | null,
): Promise<void> {
  if (action !== 'create_task') return;
  await pinTaskProposalProject(params, orgId, userId);
  await prepareTaskRecordLink(params, orgId, userId, agentEmployeeId);
}

/** A task created for an app record (create_task's link_record) is linked to
 * it by the same approval, in the executor. Refuse a record the requester
 * cannot see now, and keep its title for the approval card. */
async function prepareTaskRecordLink(
  params: Record<string, any>,
  orgId: string,
  userId: string,
  agentEmployeeId?: string | null,
): Promise<void> {
  delete params.link_record_title; // only ever the checked record's own title
  if (params.link_record === undefined || params.link_record === null || params.link_record === '') return;
  const raw = String(params.link_record).trim();
  const resourceId = ModuleRecordResourceIdSchema.parse(raw.startsWith('module_record:') ? raw : `module_record:${raw}`);
  const actor = await buildModuleTaskLinkActor(orgId, userId, agentEmployeeId ?? undefined);
  const record = await getModuleRecord(actor, parseModuleRecordResourceId(resourceId));
  // The requester's card names the record, so an employee's access never stands in for theirs.
  if (agentEmployeeId) await getModuleRecord(await buildModuleTaskLinkActor(orgId, userId), record.id);
  // Refuse now what the link at approval would refuse: write access, employee policy.
  await db.transaction(async (tx) => {
    await assertAgentModuleMutationPolicyWithExecutor(tx, actor, 'module_record_task_link');
    await requireModuleInstallationWriteAccessWithExecutor(tx, actor, { installationId: record.installation_id });
  });
  const [stored] = await db.select({ title: moduleRecords.search_title }).from(moduleRecords)
    .where(and(eq(moduleRecords.org_id, orgId), eq(moduleRecords.id, record.id))).limit(1);
  params.link_record = resourceId;
  params.link_record_title = stored?.title || untitledRecordName(record.id);
}

async function buildModuleTaskLinkActor(
  orgId: string,
  userId: string,
  agentEmployeeId?: string,
  actionId?: string,
): Promise<ModuleActor> {
  if (agentEmployeeId) {
    const policy = await getActiveAgentToolPolicy(orgId, agentEmployeeId);
    if (!policy) throw new Error('Agent employee is inactive, deleted, or outside this organization');
    return employeeModuleActor({
      orgId,
      employeeId: policy.employeeId,
      trustLevel: policy.trustLevel,
      source: 'runtime',
      ...(actionId ? { actionId } : {}),
    });
  }
  const membership = await requireActiveOrgMembership(orgId, userId);
  return deftyModuleActor({
    orgId,
    userId,
    role: membership.role,
    ...(actionId ? { actionId } : {}),
  });
}

async function buildModuleActionActorWithExecutor(
  executor: ModuleDbExecutor,
  action: ModuleGovernedRecordWriteAction,
  orgId: string,
  userId: string,
  actionId?: string,
  agentEmployeeId?: string,
  principal?: HumanMcpPrincipal | null,
) {
  if (!agentEmployeeId) {
    return buildModuleActionActor(action, orgId, userId, actionId, undefined, principal);
  }

  let query = executor
    .select({
      id: agentEmployees.id,
      trust_level: agentEmployees.trust_level,
      disabled_tools: agentEmployees.disabled_tools,
      unhealthy: agentEmployees.unhealthy,
      unhealthy_reason: agentEmployees.unhealthy_reason,
    })
    .from(agentEmployees)
    .where(and(
      eq(agentEmployees.id, agentEmployeeId),
      eq(agentEmployees.org_id, orgId),
      eq(agentEmployees.is_active, true),
      or(
        eq(agentEmployees.is_deleted, false),
        eq(agentEmployees.runtime_kind, 'defty_system'),
      ),
    ))
    .limit(1);
  if ('for' in query) {
    query = (query as typeof query & { for: (strength: 'update') => typeof query }).for('update');
  }
  const [policy] = await query;
  if (!policy) {
    throw new Error('Agent employee is inactive, deleted, or outside this organization');
  }
  return employeeModuleActionActor({
    id: policy.id,
    trustLevel: policy.trust_level,
    disabledTools: policy.disabled_tools ?? [],
    unhealthy: policy.unhealthy,
    unhealthyReason: policy.unhealthy_reason,
  }, orgId, action, actionId);
}

const MODULE_WRITE_ACTIONS = new Set([
  'module_record_create',
  'module_record_update',
  'module_record_archive',
] as const);

type ModuleWriteAction = 'module_record_create' | 'module_record_update' | 'module_record_archive';
type ModuleGovernedRecordWriteAction = ModuleWriteAction | typeof MODULE_RECORD_BULK_CREATE_ACTION;

const HUMAN_MCP_PRINCIPAL_KEY = '__deft_human_mcp_principal';
const BULK_RETRY_OF_ACTION_ID_KEY = '__deft_bulk_retry_of_action_id';
type HumanMcpPrincipal = { kind: 'human_mcp_v1'; client_id: string };

function humanMcpPrincipal(params: Record<string, unknown>): HumanMcpPrincipal | null {
  const value = params[HUMAN_MCP_PRINCIPAL_KEY];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const marker = value as Record<string, unknown>;
  const clientId = marker.client_id;
  return marker.kind === 'human_mcp_v1'
    && typeof clientId === 'string' && clientId.trim() && clientId.length <= 256
    ? { kind: 'human_mcp_v1', client_id: clientId }
    : null;
}

function stripHumanMcpPrincipal(params: Record<string, unknown>): Record<string, unknown> {
  const { [HUMAN_MCP_PRINCIPAL_KEY]: _principal, ...canonical } = params;
  return canonical;
}

function bulkRetryOfActionId(params: Record<string, unknown>): string | null {
  const value = params[BULK_RETRY_OF_ACTION_ID_KEY];
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
}

async function authoritativeBulkProposalParams(
  executor: ModuleDbExecutor,
  actor: ModuleActor,
  input: ModuleRecordBulkCreateParams,
  idempotencyDigest: string,
  inputDigest: string,
  principal: HumanMcpPrincipal | null,
  preserveAttachmentName: boolean,
): Promise<Record<string, unknown>> {
  // A proposal is a write. Resolve its display labels through the same live
  // write boundary so a write-only personal-MCP token never needs read scope.
  const installation = await requireModuleInstallationWriteAccessWithExecutor(
    executor,
    actor,
    { moduleId: input.module_id },
  );
  const collection = installation.manifest.collections.find((item) => item.key === input.collection_key);
  if (!collection) throw new Error('This record type is unavailable');
  return {
    module_id: input.module_id,
    module_name: installation.manifest.name,
    collection_key: input.collection_key,
    collection_name: collection.name,
    expected_manifest_digest: input.expected_manifest_digest,
    rows: input.rows,
    idempotency_key: input.idempotency_key,
    idempotency_digest: idempotencyDigest,
    input_digest: inputDigest,
    ...(preserveAttachmentName && input.source_file_name ? { source_file_name: input.source_file_name } : {}),
    ...(principal ? { [HUMAN_MCP_PRINCIPAL_KEY]: principal } : {}),
  };
}

/** Shared by the personal MCP adapter and approval executor. The client is
 * part of the retry domain, while the actor remains the actual human user. */
export function moduleBulkCreateActionIdempotencyDigest(params: {
  orgId: string;
  userId: string;
  agentEmployeeId?: string;
  clientId?: string;
  idempotencyKey: string;
}): string {
  return `sha256:${createHash('sha256')
    .update([
      params.orgId,
      params.agentEmployeeId ? 'agent_employee' : 'human',
      params.agentEmployeeId ?? params.userId,
      params.clientId ?? '',
      params.idempotencyKey,
    ].join('\u0000'))
    .digest('hex')}`;
}

const MODULE_TASK_LINK_WRITE_ACTIONS = new Set([
  'module_record_task_link',
  'module_record_task_unlink',
] as const);

export type ModuleTaskLinkWriteAction =
  | 'module_record_task_link'
  | 'module_record_task_unlink';

export function isModuleWriteAction(action: string): action is ModuleWriteAction {
  return MODULE_WRITE_ACTIONS.has(action as ModuleWriteAction);
}

export function normalizeAgentModuleBulkCreateParams(
  action: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (!isModuleRecordBulkCreateAction(action)) return params;
  const {
    source_message_id: _sourceMessageId,
    proposal_node_id: _proposalNodeId,
    proposal_depends_on: _proposalDependsOn,
    idempotency_digest: _idempotencyDigest,
    input_digest: _inputDigest,
    [BULK_RETRY_OF_ACTION_ID_KEY]: _retryOfActionId,
    ...canonical
  } = stripHumanMcpPrincipal(params);
  return ModuleRecordBulkCreateParamsSchema.parse(canonical) as Record<string, unknown>;
}

export async function preflightAgentModuleBulkCreateAction(
  action: string,
  params: Record<string, unknown>,
  orgId: string,
  userId: string,
  agentEmployeeId?: string,
  options?: { trustedHumanMcpPrincipal?: boolean },
): Promise<Record<string, unknown>> {
  if (!isModuleRecordBulkCreateAction(action)) return params;
  const normalized = normalizeAgentModuleBulkCreateParams(action, params);
  const actor = await buildModuleActionActor(
    MODULE_RECORD_BULK_CREATE_ACTION,
    orgId,
    userId,
    undefined,
    agentEmployeeId,
    options?.trustedHumanMcpPrincipal ? humanMcpPrincipal(params) : null,
  );
  await preflightModuleRecordBulkCreate(actor, normalized);
  return normalized;
}

export function isModuleTaskLinkWriteAction(
  action: string,
): action is ModuleTaskLinkWriteAction {
  return MODULE_TASK_LINK_WRITE_ACTIONS.has(action as ModuleTaskLinkWriteAction);
}

/**
 * Agent orchestration adds message/graph provenance to ordinary action params.
 * Module tool schemas are deliberately strict, and their provenance already has
 * dedicated agent_actions columns, so keep it outside the canonical tool input.
 */
export function normalizeAgentModuleActionParams(
  action: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (!isModuleWriteAction(action)) return params;
  const {
    source_message_id: _sourceMessageId,
    proposal_node_id: _proposalNodeId,
    proposal_depends_on: _proposalDependsOn,
    ...canonical
  } = params;
  return MODULE_OPERATION_REQUEST_SCHEMAS[action].parse(canonical) as Record<string, unknown>;
}

function stableModuleActionValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableModuleActionValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stableModuleActionValue(item)]),
    );
  }
  return value;
}

function moduleTaskLinkCanonicalInput(value: Record<string, unknown>): {
  resource_id: string;
  task_identifier: string;
} {
  return ModuleRecordTaskWriteRequestSchema.pick({ resource_id: true, task_identifier: true }).parse({
    resource_id: value.resource_id, task_identifier: value.task_identifier,
  });
}

function moduleTaskLinkInputDigest(value: Record<string, unknown>): string {
  return `sha256:${createHash('sha256')
    .update(JSON.stringify(stableModuleActionValue(moduleTaskLinkCanonicalInput(value))))
    .digest('hex')}`;
}

/** The digest of a stored action: the one kept when it ended, or that of the change it still holds. */
function storedTaskLinkInputDigest(stored: unknown): string {
  const params = stored && typeof stored === 'object' ? stored as Record<string, unknown> : {};
  return typeof params.input_digest === 'string' ? params.input_digest : moduleTaskLinkInputDigest(params);
}

export function normalizeAgentModuleTaskLinkParams(
  action: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (!isModuleTaskLinkWriteAction(action)) return params;
  const canonical = moduleTaskLinkCanonicalInput(params);
  const idempotencyKey = ModuleIdempotencyKeySchema.parse(
    typeof params.idempotency_key === 'string' ? params.idempotency_key.trim() : params.idempotency_key,
  );
  return { ...canonical, idempotency_key: idempotencyKey };
}

export function sanitizeModuleTaskLinkActionParamsForHistory(
  value: unknown,
): Record<string, unknown> {
  const params = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const sanitized: Record<string, unknown> = {};
  for (const key of ['resource_id', 'task_identifier', 'idempotency_digest', 'input_digest']) {
    if (typeof params[key] === 'string') sanitized[key] = params[key];
  }
  return sanitized;
}

export function terminalModuleTaskLinkActionParams(
  action: ModuleTaskLinkWriteAction,
  value: Record<string, unknown>,
  orgId: string,
  userId: string,
  agentEmployeeId?: string,
): Record<string, unknown> {
  const input = normalizeAgentModuleTaskLinkParams(action, value);
  const actor = agentModuleDigestActor(orgId, userId, agentEmployeeId);
  return {
    ...sanitizeModuleTaskLinkActionParamsForHistory(input),
    idempotency_digest: moduleIdempotencyDigest(actor, input.idempotency_key as string),
    input_digest: moduleTaskLinkInputDigest(input),
  };
}

export function sameModuleActionInput(left: unknown, right: unknown): boolean {
  return JSON.stringify(stableModuleActionValue(left)) === JSON.stringify(stableModuleActionValue(right));
}

export function agentModuleActionClaimKey(
  orgId: string,
  action: string,
  idempotencyDigest: string,
): string {
  return `agent-action:${orgId}:${action}:${idempotencyDigest}`;
}

export function agentModuleExecutionLockKey(
  orgId: string,
  action: string,
  idempotencyDigest: string,
): string {
  return `agent-module-execution:${orgId}:${action}:${idempotencyDigest}`;
}

/** Reject invalid or unauthorized module proposals before agent_actions stores
 * their parameters. The actual executor repeats the checks after approval. */
export async function preflightAgentModuleAction(
  action: string,
  params: Record<string, unknown>,
  orgId: string,
  userId: string,
  agentEmployeeId?: string,
  options?: { trustedHumanMcpPrincipal?: boolean },
): Promise<Record<string, unknown>> {
  if (isModuleTaskLinkWriteAction(action)) {
    return normalizeAgentModuleTaskLinkParams(action, params);
  }
  if (isModuleRecordBulkCreateAction(action)) {
    return preflightAgentModuleBulkCreateAction(action, params, orgId, userId, agentEmployeeId, options);
  }
  if (action === APP_REMINDER_ACTION) return prepareAppReminderProposal(params, { orgId, userId, agentEmployeeId });
  if (!isModuleWriteAction(action)) {
    return params;
  }
  const normalized = normalizeAgentModuleActionParams(action, params);
  const actor = await buildModuleActionActor(action, orgId, userId, undefined, agentEmployeeId);
  if (action === 'module_record_create') {
    const input = MODULE_OPERATION_REQUEST_SCHEMAS.module_record_create.parse(normalized);
    await preflightModuleMutation(actor, action, input);
    return normalized;
  }
  if (action === 'module_record_update') {
    const input = MODULE_OPERATION_REQUEST_SCHEMAS.module_record_update.parse(normalized);
    await preflightModuleMutation(actor, action, input);
    return normalized;
  }
  const input = MODULE_OPERATION_REQUEST_SCHEMAS.module_record_archive.parse(normalized);
  await preflightModuleMutation(actor, 'module_record_archive', input);
  return normalized;
}

export async function preflightAgentModuleActionWithExecutor(
  executor: ModuleDbExecutor,
  action: string,
  params: Record<string, unknown>,
  orgId: string,
  userId: string,
  agentEmployeeId?: string,
): Promise<Record<string, unknown>> {
  if (isModuleTaskLinkWriteAction(action)) {
    return normalizeAgentModuleTaskLinkParams(action, params);
  }
  if (!isModuleWriteAction(action)) return params;
  const normalized = normalizeAgentModuleActionParams(action, params);
  const actor = await buildModuleActionActorWithExecutor(
    executor,
    action,
    orgId,
    userId,
    undefined,
    agentEmployeeId,
  );
  const input = MODULE_OPERATION_REQUEST_SCHEMAS[action].parse(normalized);
  await preflightModuleMutationWithExecutor(executor, actor, action, input, true);
  return normalized;
}

export async function agentModuleActionIdempotencyDigest(
  action: string,
  params: Record<string, unknown>,
  orgId: string,
  userId: string,
  agentEmployeeId?: string,
): Promise<string | null> {
  if (
    (!isModuleWriteAction(action) && !isModuleTaskLinkWriteAction(action))
    || typeof params.idempotency_key !== 'string'
  ) return null;
  const actor = agentModuleDigestActor(orgId, userId, agentEmployeeId);
  return moduleIdempotencyDigest(actor, params.idempotency_key);
}

/** Build only the stable actor identity used by the idempotency digest. This
 * deliberately does not consult live employee or membership policy: retries
 * must still be able to find and reconcile an action whose mutation already
 * committed before the principal was paused or downgraded. New inserts are
 * separately preflighted immediately before persistence. */
function agentModuleDigestActor(
  orgId: string,
  userId: string,
  agentEmployeeId?: string,
): ModuleActor {
  return agentEmployeeId
    ? employeeModuleActor({
      orgId,
      employeeId: agentEmployeeId,
      trustLevel: 'conservative',
      source: 'mcp',
    })
    : deftyModuleActor({ orgId, userId, role: 'member' });
}

export async function claimModuleAgentAction(params: {
  action: ModuleWriteAction;
  input: Record<string, unknown>;
  orgId: string;
  userId: string;
  agentEmployeeId?: string;
  values: typeof agentActions.$inferInsert;
}): Promise<{ action: typeof agentActions.$inferSelect; reused: boolean }> {
  const idempotencyKey = params.input.idempotency_key;
  if (typeof idempotencyKey !== 'string') {
    throw new Error('App record changes require an idempotency key');
  }
  const actor = agentModuleDigestActor(params.orgId, params.userId, params.agentEmployeeId);
  const idempotencyDigest = moduleIdempotencyDigest(actor, idempotencyKey);

  return db.transaction(async (tx) => {
    const lockKey = agentModuleActionClaimKey(params.orgId, params.action, idempotencyDigest);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const actorScope = params.agentEmployeeId
      ? eq(agentActions.agent_employee_id, params.agentEmployeeId)
      : and(
        eq(agentActions.user_id, params.userId),
        sql`${agentActions.agent_employee_id} IS NULL`,
      );
    const [existing] = await tx
      .select()
      .from(agentActions)
      .where(and(
        eq(agentActions.org_id, params.orgId),
        eq(agentActions.action, params.action),
        actorScope,
        inArray(agentActions.approval_status, ['pending', 'approved']),
        or(
          sql`${agentActions.params}->>'idempotency_key' = ${idempotencyKey}`,
          sql`${agentActions.params}->>'idempotency_digest' = ${idempotencyDigest}`,
        ),
      ))
      .orderBy(desc(agentActions.created_at))
      .limit(1);
    if (existing) {
      const existingParams = existing.params && typeof existing.params === 'object'
        ? existing.params as Record<string, unknown>
        : {};
      if (
        existingParams.idempotency_key === idempotencyKey
        && !sameModuleActionInput(existingParams, params.input)
      ) {
        throw new Error('Idempotency key was already used for a different app record change');
      }
      const expectedInputDigest = moduleMutationInputDigest(
        params.action === 'module_record_create' ? 'create'
          : params.action === 'module_record_update' ? 'update'
            : 'archive',
        params.input,
      );
      if (
        existingParams.idempotency_digest === idempotencyDigest
        && typeof existingParams.input_digest === 'string'
        && existingParams.input_digest !== expectedInputDigest
      ) {
        throw new Error('Idempotency key was already used for a different app record change');
      }
      return { action: existing, reused: true };
    }


    // Only a genuinely new action reaches this point. Validate live module,
    // membership, employee-health and access policy before raw proposal values
    // are ever inserted. Existing retries skip this check only so they can
    // reconcile already-committed truth; they never perform a new mutation
    // without the executor's own policy check.
    const liveActor = await buildModuleActionActorWithExecutor(
      tx,
      params.action,
      params.orgId,
      params.userId,
      undefined,
      params.agentEmployeeId,
    );
    const mutationOperation = params.action === 'module_record_create'
      ? 'module_record_create'
      : params.action === 'module_record_update'
        ? 'module_record_update'
        : 'module_record_archive';
    const mutationInput = MODULE_OPERATION_REQUEST_SCHEMAS[params.action].parse(params.input);
    await preflightModuleMutationWithExecutor(
      tx,
      liveActor,
      mutationOperation,
      mutationInput,
      true,
    );

    // The employee row lock above is also the approval-policy linearization
    // point for a new direct action. Discovery may have seen Standard before
    // an admin downgraded the employee to Conservative. Recompute under the
    // lock and queue the same review payload when live trust no longer permits
    // auto-execution. A plan action keeps its already-reviewed provenance, and
    // existing pending rows returned above are never auto-promoted on upgrade.
    const approvalTier = params.values.approval_tier === 'auto'
      || params.values.approval_tier === 'quick'
      || params.values.approval_tier === 'full'
      ? params.values.approval_tier
      : getApprovalTier(params.action);
    const liveTrustRequiresReview = liveActor.kind === 'agent_employee'
      && params.values.approval_status === 'approved'
      && params.values.source !== 'plan'
      && !shouldAutoExecute(
        params.action,
        liveActor.trust_level,
        params.input,
        approvalTier,
      );
    const liveActionValues = liveTrustRequiresReview
      ? {
        ...params.values,
        approval_status: 'pending' as const,
        approved_at: null,
      }
      : params.values;

    let persistedParams = params.input;
    if (liveActionValues.approval_status === 'approved') {
      const terminalParams = sanitizeModuleActionParamsForHistory(params.action, params.input);
      terminalParams.idempotency_digest = idempotencyDigest;
      terminalParams.input_digest = moduleMutationInputDigest(
        params.action === 'module_record_create' ? 'create'
          : params.action === 'module_record_update' ? 'update'
            : 'archive',
        params.input,
      );
      persistedParams = terminalParams;
    }

    const [inserted] = await tx
      .insert(agentActions)
      .values({
        ...liveActionValues,
        org_id: params.orgId,
        user_id: params.userId,
        action: params.action,
        // Pending proposals retain their review payload. Direct approved
        // actions have the live input in memory already, so persist only a
        // digest-bearing terminal envelope from the first durable write. A
        // process death before execution therefore cannot strand module data
        // or a raw idempotency key in broad action history.
        params: persistedParams,
        ...(params.agentEmployeeId ? { agent_employee_id: params.agentEmployeeId } : {}),
      })
      .returning();
    if (!inserted) throw new Error('Failed to create module action log');
    return { action: inserted, reused: false };
  });
}

export function terminalModuleBulkCreateParams(
  value: Record<string, unknown>,
  orgId: string,
  userId: string,
  agentEmployeeId?: string,
  /** The person whose import this is, when the caller has verified the stored row; kept on the settled row. */
  trustedPrincipal?: HumanMcpPrincipal | null,
): Record<string, unknown> {
  const principal = humanMcpPrincipal(value);
  const retryOfActionId = bulkRetryOfActionId(value);
  if (!moduleBulkCreateParamsRunnable(value)) {
    // Already scrubbed (an older failure): keep what history keeps, never throw.
    return {
      ...sanitizeModuleBulkCreateParamsForHistory(value),
      ...(typeof value.idempotency_digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(value.idempotency_digest)
        ? { idempotency_digest: value.idempotency_digest } : {}),
      ...(retryOfActionId ? { [BULK_RETRY_OF_ACTION_ID_KEY]: retryOfActionId } : {}),
      ...(trustedPrincipal ? { [HUMAN_MCP_PRINCIPAL_KEY]: trustedPrincipal } : {}),
    };
  }
  const input = normalizeAgentModuleBulkCreateParams(MODULE_RECORD_BULK_CREATE_ACTION, value);
  const idempotencyKey = input.idempotency_key as string;
  return {
    ...sanitizeModuleBulkCreateParamsForHistory(input),
    idempotency_digest: moduleBulkCreateActionIdempotencyDigest({
      orgId,
      userId,
      ...(agentEmployeeId ? { agentEmployeeId } : {}),
      ...(principal ? { clientId: principal.client_id } : {}),
      idempotencyKey,
    }),
    input_digest: moduleBulkCreateInputDigest(input as ModuleRecordBulkCreateParams),
    ...(retryOfActionId ? { [BULK_RETRY_OF_ACTION_ID_KEY]: retryOfActionId } : {}),
    ...(trustedPrincipal ? { [HUMAN_MCP_PRINCIPAL_KEY]: trustedPrincipal } : {}),
  };
}

/**
 * What a bulk create or a task link keeps when its card ends without being carried out: rejected, expired or closed.
 * The digests of its key and content stay, so the same call hears how it ended; the key and the rows do not.
 * Null for any other action.
 */
export function endedModuleProposalParams(
  row: Pick<typeof agentActions.$inferSelect, 'action' | 'params' | 'org_id' | 'user_id' | 'agent_employee_id' | 'source'>,
): Record<string, unknown> | null {
  const params = row.params && typeof row.params === 'object' && !Array.isArray(row.params) ? row.params as Record<string, unknown> : {};
  const employeeId = row.agent_employee_id ?? undefined;
  if (isModuleRecordBulkCreateAction(row.action)) {
    return terminalModuleBulkCreateParams(params, row.org_id, row.user_id, employeeId, hasHumanMcpBulkProvenance(row) ? humanMcpPrincipal(params) : null);
  }
  if (!isModuleTaskLinkWriteAction(row.action)) return null;
  try {
    return terminalModuleTaskLinkActionParams(row.action, params, row.org_id, row.user_id, employeeId);
  } catch {
    // A stored link that no longer validates can still be ended.
    return sanitizeModuleTaskLinkActionParamsForHistory(params);
  }
}

/** Brings bulk creates and task links that were just ended in this transaction to that state. */
export async function keepEndedModuleProposalDigests(
  tx: Pick<typeof db, 'update'>,
  rows: ReadonlyArray<Parameters<typeof endedModuleProposalParams>[0] & { id: string }>,
): Promise<void> {
  for (const row of rows) {
    const params = endedModuleProposalParams(row);
    if (params) await tx.update(agentActions).set({ params }).where(and(eq(agentActions.id, row.id), eq(agentActions.org_id, row.org_id)));
  }
}

/**
 * Whether a stored bulk create still carries the rows and key it needs to run.
 * A settled one keeps only its history fields, so it never runs again.
 */
export function moduleBulkCreateParamsRunnable(params: unknown): boolean {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  try {
    normalizeAgentModuleBulkCreateParams(MODULE_RECORD_BULK_CREATE_ACTION, params as Record<string, unknown>);
    return true;
  } catch {
    return false;
  }
}

/** The digest of a stored batch: the one kept when it ended, or that of the rows it still holds. Null when it has neither. */
function storedBulkCreateInputDigest(stored: unknown): string | null {
  const params = stored && typeof stored === 'object' ? stored as Record<string, unknown> : {};
  if (typeof params.input_digest === 'string') return params.input_digest;
  return moduleBulkCreateParamsRunnable(params)
    ? moduleBulkCreateInputDigest(normalizeAgentModuleBulkCreateParams(MODULE_RECORD_BULK_CREATE_ACTION, params) as ModuleRecordBulkCreateParams)
    : null;
}

/** What is noted on a batch while it waits for a decision. */
const BULK_CREATE_QUEUE_NOTES = {
  first: 'Bulk create requires full human approval. No records have been created.',
  retry: 'Bulk create retry requires fresh human approval. No additional records have been created.',
  reused: 'Bulk create already requires human approval',
} as const;

/** Why a proposal ended. What was noted when it was queued says nothing about that. */
function endedReason(error: string | null): string | null {
  return !error || error.startsWith('Approval policy changed') || (Object.values(BULK_CREATE_QUEUE_NOTES) as string[]).includes(error)
    ? null : error;
}

/** One reviewed parent action owns a batch. Child record receipts remain
 * independently idempotent. A terminal partial failure is retained and an
 * exact resubmission creates a linked, newly reviewed retry attempt. */
export async function claimModuleBulkCreateAgentAction(params: {
  input: Record<string, unknown>;
  orgId: string;
  userId: string;
  agentEmployeeId?: string;
  values: typeof agentActions.$inferInsert;
}): Promise<{ action: typeof agentActions.$inferSelect; reused: boolean; retry?: boolean }> {
  const principal = humanMcpPrincipal(params.input);
  const input = normalizeAgentModuleBulkCreateParams(
    MODULE_RECORD_BULK_CREATE_ACTION,
    params.input,
  );
  const idempotencyKey = input.idempotency_key;
  if (typeof idempotencyKey !== 'string') throw new Error('Bulk creates require an idempotency key');
  const idempotencyDigest = moduleBulkCreateActionIdempotencyDigest({
    orgId: params.orgId,
    userId: params.userId,
    ...(params.agentEmployeeId ? { agentEmployeeId: params.agentEmployeeId } : {}),
    ...(principal ? { clientId: principal.client_id } : {}),
    idempotencyKey,
  });
  const inputDigest = moduleBulkCreateInputDigest(input as ModuleRecordBulkCreateParams);

  return db.transaction(async (tx) => {
    const lockKey = agentModuleActionClaimKey(
      params.orgId,
      MODULE_RECORD_BULK_CREATE_ACTION,
      idempotencyDigest,
    );
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const actorScope = params.agentEmployeeId
      ? eq(agentActions.agent_employee_id, params.agentEmployeeId)
      : and(eq(agentActions.user_id, params.userId), sql`${agentActions.agent_employee_id} IS NULL`);
    const idempotencyMatch = principal
      ? sql`${agentActions.params}->>'idempotency_digest' = ${idempotencyDigest}`
      : or(
        sql`${agentActions.params}->>'idempotency_key' = ${idempotencyKey}`,
        sql`${agentActions.params}->>'idempotency_digest' = ${idempotencyDigest}`,
      );
    const rows = (await tx.select().from(agentActions).where(and(
      eq(agentActions.org_id, params.orgId),
      eq(agentActions.action, MODULE_RECORD_BULK_CREATE_ACTION),
      actorScope,
      inArray(agentActions.approval_status, ['pending', 'approved', 'rejected', 'expired']),
      idempotencyMatch,
    )).orderBy(desc(agentActions.created_at)))
      // A batch of a personal connection is found by its own digest only, never by a key that Defty happens to share.
      .filter((row) => principal || !hasHumanMcpBulkProvenance(row))
      // A proposal that ended is only known to a call from the same place: the same step of a plan, or no plan.
      .filter((row) => row.approval_status === 'pending' || row.approval_status === 'approved'
        || (row.plan_id === (params.values.plan_id ?? null) && row.plan_step_id === (params.values.plan_step_id ?? null)));
    // A call of its own hears how its same batch ended, also when other content was refused under the key since.
    // Other content that waits or was approved under the key is a conflict; with neither, this is a new proposal.
    const ownCall = !params.values.plan_id && (!params.agentEmployeeId || params.values.source === 'mcp');
    const sameBatch = (row: (typeof rows)[number]) => storedBulkCreateInputDigest(row.params) === inputDigest;
    const existing = ownCall
      ? rows.find((row) => (row.approval_status === 'pending' || row.approval_status === 'approved') && !sameBatch(row)) ?? rows.find(sameBatch)
      : rows[0];
    if (existing) {
      const existingParams = existing.params && typeof existing.params === 'object'
        ? existing.params as Record<string, unknown>
        : {};
      if (!sameBatch(existing)) {
        throw new Error('Idempotency key was already used for a different batch of app records');
      }
      const partialResult = existing.result && typeof existing.result === 'object'
        ? existing.result as Record<string, unknown>
        : null;
      if (
        existing.approval_status === 'approved'
        && existing.executed_at
        && partialResult?.status === 'partial_failed'
      ) {
        // The caller resubmits the same bounded batch after a partial failure.
        // Preserve the failed parent and its immutable receipt; a fresh full
        // review governs this linked retry attempt.
        const actor = await buildModuleActionActor(
          MODULE_RECORD_BULK_CREATE_ACTION,
          params.orgId,
          params.userId,
          undefined,
          params.agentEmployeeId,
          principal,
        );
        await preflightModuleRecordBulkCreate(actor, input);
        const proposalParams = await authoritativeBulkProposalParams(
          tx,
          actor,
          input as ModuleRecordBulkCreateParams,
          idempotencyDigest,
          inputDigest,
          principal,
          params.values.source !== 'mcp',
        );
        const [retry] = await tx.insert(agentActions).values({
          ...params.values,
          org_id: params.orgId,
          user_id: params.userId,
          action: MODULE_RECORD_BULK_CREATE_ACTION,
          approval_tier: 'full',
          approval_status: 'pending',
          approved_at: null,
          params: { ...proposalParams, [BULK_RETRY_OF_ACTION_ID_KEY]: existing.id },
          ...(params.agentEmployeeId ? { agent_employee_id: params.agentEmployeeId } : {}),
        }).returning();
        if (!retry) throw new Error('Failed to create module bulk-create retry action log');
        return { action: retry, reused: false, retry: true };
      }
      return { action: existing, reused: true, retry: bulkRetryOfActionId(existingParams) !== null };
    }

    const actor = await buildModuleActionActor(
      MODULE_RECORD_BULK_CREATE_ACTION,
      params.orgId,
      params.userId,
      undefined,
      params.agentEmployeeId,
      principal,
    );
    await preflightModuleRecordBulkCreate(actor, input);
    const proposalParams = await authoritativeBulkProposalParams(
      tx,
      actor,
      input as ModuleRecordBulkCreateParams,
      idempotencyDigest,
      inputDigest,
      principal,
      params.values.source !== 'mcp',
    );
    const [inserted] = await tx.insert(agentActions).values({
      ...params.values,
      org_id: params.orgId,
      user_id: params.userId,
      action: MODULE_RECORD_BULK_CREATE_ACTION,
      // Batch creation is never auto-executed, including autonomous employees.
      approval_tier: 'full',
      approval_status: 'pending',
      approved_at: null,
      params: proposalParams,
      ...(params.agentEmployeeId ? { agent_employee_id: params.agentEmployeeId } : {}),
    }).returning();
    if (!inserted) throw new Error('Failed to create module bulk-create action log');
    return { action: inserted, reused: false };
  });
}

/**
 * Claim one durable action for a module-record/task edge mutation. The edge
 * itself is naturally unique, while this claim prevents a lost-response retry
 * from consuming another agent budget slot or creating another approval card
 * and signed receipt.
 */
export async function claimModuleTaskLinkAgentAction(params: {
  action: ModuleTaskLinkWriteAction;
  input: Record<string, unknown>;
  orgId: string;
  userId: string;
  agentEmployeeId?: string;
  values: typeof agentActions.$inferInsert;
}): Promise<{ action: typeof agentActions.$inferSelect; reused: boolean }> {
  const input = normalizeAgentModuleTaskLinkParams(params.action, params.input);
  const idempotencyKey = input.idempotency_key as string;
  const actor = agentModuleDigestActor(params.orgId, params.userId, params.agentEmployeeId);
  const idempotencyDigest = moduleIdempotencyDigest(actor, idempotencyKey);
  const inputDigest = moduleTaskLinkInputDigest(input);
  const liveActor = await buildModuleTaskLinkActor(
    params.orgId,
    params.userId,
    params.agentEmployeeId,
  );

  return db.transaction(async (tx) => {
    const lockKey = agentModuleActionClaimKey(params.orgId, params.action, idempotencyDigest);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const actorScope = params.agentEmployeeId
      ? eq(agentActions.agent_employee_id, params.agentEmployeeId)
      : and(
        eq(agentActions.user_id, params.userId),
        sql`${agentActions.agent_employee_id} IS NULL`,
      );
    const rows = await tx
      .select()
      .from(agentActions)
      .where(and(
        eq(agentActions.org_id, params.orgId),
        eq(agentActions.action, params.action),
        actorScope,
        inArray(agentActions.approval_status, ['pending', 'approved', 'rejected', 'expired']),
        or(
          sql`${agentActions.params}->>'idempotency_key' = ${idempotencyKey}`,
          sql`${agentActions.params}->>'idempotency_digest' = ${idempotencyDigest}`,
        ),
      ))
      .orderBy(desc(agentActions.created_at));
    // A call of its own hears how the same proposal ended; other content under the key is a new one.
    const existing = rows.find((row) => row.approval_status === 'pending' || row.approval_status === 'approved')
      ?? (!params.values.plan_id && (!params.agentEmployeeId || params.values.source === 'mcp')
        ? rows.find((row) => row.plan_id === null && storedTaskLinkInputDigest(row.params) === inputDigest) : undefined);
    if (existing) {
      if (storedTaskLinkInputDigest(existing.params) !== inputDigest) {
        throw new Error('Idempotency key was already used for a different task link change');
      }
      return { action: existing, reused: true };
    }

    const taskId = await resolveTaskIdentifier(input.task_identifier as string, params.orgId, tx);
    if (!taskId) throw new Error('Task not found');
    const employeePolicy = await preflightModuleRecordTaskMutationWithExecutor(
      tx,
      liveActor,
      taskId,
      input.resource_id as string,
      params.action,
    );

    const approvalTier = params.values.approval_tier === 'auto'
      || params.values.approval_tier === 'quick'
      || params.values.approval_tier === 'full'
      ? params.values.approval_tier
      : getApprovalTier(params.action);
    const liveTrustRequiresReview = employeePolicy !== null
      && params.values.approval_status === 'approved'
      && params.values.source !== 'plan'
      && !shouldAutoExecute(
        params.action,
        employeePolicy.trustLevel,
        input,
        approvalTier,
      );
    const liveActionValues = liveTrustRequiresReview
      ? {
        ...params.values,
        approval_status: 'pending' as const,
        approved_at: null,
      }
      : params.values;

    const persistedParams = liveActionValues.approval_status === 'approved'
      ? {
        ...sanitizeModuleTaskLinkActionParamsForHistory(input),
        idempotency_digest: idempotencyDigest,
        input_digest: inputDigest,
      }
      : input;
    const [inserted] = await tx
      .insert(agentActions)
      .values({
        ...liveActionValues,
        org_id: params.orgId,
        user_id: params.userId,
        action: params.action,
        params: persistedParams,
        ...(params.agentEmployeeId ? { agent_employee_id: params.agentEmployeeId } : {}),
      })
      .returning();
    if (!inserted) throw new Error('Failed to create module task-link action log');
    return { action: inserted, reused: false };
  });
}

function toModuleMutationResult(
  operationResult: { mutation: ModuleMutationResult },
): ModuleMutationResult {
  return ModuleMutationResultSchema.parse(operationResult.mutation);
}

async function terminalizeModuleActionFailure(params: {
  actionId: string;
  action: ModuleWriteAction;
  actionParams: Record<string, unknown>;
  orgId: string;
  userId: string;
  agentEmployeeId?: string;
  error: string;
}): Promise<void> {
  const terminalParams = sanitizeModuleActionParamsForHistory(params.action, params.actionParams);
  if (typeof params.actionParams.idempotency_key === 'string') {
    const actor = agentModuleDigestActor(
      params.orgId,
      params.userId,
      params.agentEmployeeId,
    );
    terminalParams.idempotency_digest = moduleIdempotencyDigest(
      actor,
      params.actionParams.idempotency_key,
    );
    terminalParams.input_digest = moduleMutationInputDigest(
      params.action === 'module_record_create' ? 'create'
        : params.action === 'module_record_update' ? 'update'
          : 'archive',
      params.actionParams,
    );
  }
  await db
    .update(agentActions)
    .set({
      result: null,
      after_state: null,
      error: params.error.slice(0, 2_000),
      params: terminalParams,
      executed_at: new Date(),
    })
    .where(and(
      eq(agentActions.id, params.actionId),
      eq(agentActions.org_id, params.orgId),
      eq(agentActions.approval_status, 'approved'),
      sql`${agentActions.executed_at} IS NULL`,
    ));
}

async function persistModuleMutationAction(
  actionId: string,
  action: 'module_record_create' | 'module_record_update' | 'module_record_archive',
  params: Record<string, unknown>,
  actor: ModuleActor,
  result: ModuleMutationResult,
): Promise<void> {
  // Deliberately persist only the shared minimal mutation result. Record data
  // belongs in module_records and must not be duplicated into broad action
  // history or signed receipts.
  const terminalParams = sanitizeModuleActionParamsForHistory(action, params);
  if (typeof params.idempotency_key === 'string') {
    terminalParams.idempotency_digest = moduleIdempotencyDigest(actor, params.idempotency_key);
    terminalParams.input_digest = moduleMutationInputDigest(
      action === 'module_record_create' ? 'create'
        : action === 'module_record_update' ? 'update'
          : 'archive',
      params,
    );
  }
  try {
    await db
      .update(agentActions)
      .set({
        result,
        error: null,
        params: terminalParams,
        after_state: {
          resource_id: result.resource_id,
          record_id: result.record_id,
          installation_id: result.installation_id,
          module_id: result.module_id,
          collection_key: result.collection_key,
          manifest_digest: result.manifest_digest,
          revision: result.revision,
          archived: result.archived,
          changed_fields: result.changed_fields,
          replayed: result.replayed,
        },
        executed_at: new Date(),
      })
      .where(and(
        eq(agentActions.id, actionId),
        eq(agentActions.org_id, actor.org_id),
        eq(agentActions.approval_status, 'approved'),
      ));
  } catch (error) {
    // ModuleService has already committed the record, audit row, and durable
    // mutation receipt. Never reinterpret a failure to stamp the broad action
    // history as a failed mutation. The same-key retry can recover the exact
    // PII-free outcome through module_mutation_receipts.agent_action_id.
    console.error('[agent-actions] module mutation committed but action history stamp failed');
  }
}

/**
 * Resolve a task identifier (either "PREFIX-N" shorthand or a raw uuid) to
 * the internal task uuid for the given org. Returns null if not found.
 */
/** Public project prefixes are uppercased 2–6 character strings; older
 * letter-only prefixes remain readable. Resolve exact prefixes, never titles. */
export function parseProjectTaskIdentifier(identifier: string): { prefix: string; number: number } | null {
  const separator = identifier.lastIndexOf('-');
  if (separator < 1) return null;
  const prefix = identifier.slice(0, separator), suffix = identifier.slice(separator + 1);
  if (!/^\d+$/.test(suffix) || prefix !== prefix.toUpperCase()
    || (!(prefix.length >= 2 && prefix.length <= 6) && !/^[A-Z]+$/.test(prefix))) return null;
  const number = Number(suffix);
  return Number.isSafeInteger(number) && number <= 2147483647 ? { prefix, number } : null;
}

export async function resolveTaskIdentifier(
  identifier: string,
  orgId: string,
  executor: Pick<typeof db, 'select'> = db,
): Promise<string | null> {
  const parsed = parseProjectTaskIdentifier(identifier);
  if (parsed) {
    const [proj] = await executor
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.org_id, orgId), eq(projects.prefix, parsed.prefix)))
      .limit(1);
    if (!proj) return null;
    const [t] = await executor
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.project_id, proj.id), eq(tasks.number, parsed.number), eq(tasks.org_id, orgId), writableTaskCondition()))
      .limit(1);
    return t?.id ?? null;
  }
  // Assume raw uuid — verify it exists in this org
  const [t] = await executor
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, identifier), eq(tasks.org_id, orgId), writableTaskCondition()))
    .limit(1);
  return t?.id ?? null;
}

const EMPLOYEE_TASK_WRITE_ACTIONS = new Set([
  'create_task',
  'update_task_status',
  'close_task',
  'reopen_task',
  'bulk_update_tasks',
  'assign_task',
  'comment_on_task',
  'set_due_date',
  'set_priority',
  'add_label',
  'add_dependency',
  'remove_dependency',
  'module_record_task_link',
  'module_record_task_unlink',
  'link_decision_to_tasks',
]);

function taskIdentifiersForEmployeeWrite(
  action: string,
  params: Record<string, any>,
): string[] {
  if (action === 'bulk_update_tasks') {
    return Array.isArray(params.task_identifiers)
      ? params.task_identifiers.filter((value: unknown): value is string => typeof value === 'string')
      : [];
  }
  if (action === 'add_dependency' || action === 'remove_dependency') {
    return [params.source_task_identifier, params.target_task_identifier]
      .filter((value): value is string => typeof value === 'string');
  }
  if (action === 'link_decision_to_tasks') {
    return Array.isArray(params.task_ids)
      ? params.task_ids.filter((value: unknown): value is string => typeof value === 'string')
      : [];
  }
  if (['update_task_status', 'close_task', 'reopen_task', 'assign_task'].includes(action)
      && typeof params.resolved_task_id === 'string' && params.resolved_task_id.trim()) {
    return [params.resolved_task_id];
  }
  return typeof params.task_identifier === 'string' ? [params.task_identifier] : [];
}

/**
 * Enforce the employee's current task boundary at the shared execution seam.
 * This deliberately runs both before direct action persistence and again when
 * an existing/approved action executes, so a queued action cannot outlive a
 * project-scope narrowing. Restricted-task visibility is evaluated as the
 * employee's shadow user, not as the human who may approve the action.
 */
async function employeeTaskWriteScopeError(
  action: string,
  params: Record<string, any>,
  orgId: string,
  agentEmployeeId: string | null,
  userId: string,
): Promise<string | null> {
  if (!agentEmployeeId || !EMPLOYEE_TASK_WRITE_ACTIONS.has(action)) return null;

  const access = await loadEmployeeProjectAccess({
    org_id: orgId,
    employee_id: agentEmployeeId,
  });
  if (!access.resolved) {
    return 'Agent employee is inactive, deleted, or outside this organization';
  }

  if (action === 'create_task') {
    const requestedProjectId = typeof params.resolved_project_id === 'string'
      ? params.resolved_project_id.trim()
      : '';
    if (!requestedProjectId) {
      const { project } = await projectForTask(orgId, {
        id: params.project_id, name: params.project_name, limit: employeeProjectsSql(access), here: canAddTasksToProjectSql(userId),
      });
      // Pinned, so the write uses the project checked.
      if (project) params.resolved_project_id = project.id;
      return project ? null : PLAN_TASK_NEEDS_PROJECT;
    }
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(
        eq(projects.org_id, orgId),
        eq(projects.id, requestedProjectId),
        eq(projects.is_archived, false),
        eq(projects.is_deleted, false),
      ))
      .limit(1);
    if (!project || !employeeProjectAccessAllows(access, project.id)) return 'Project not found';
    params.resolved_project_id = project.id;
    return null;
  }

  const identifiers = [...new Set(
    taskIdentifiersForEmployeeWrite(action, params)
      .map((identifier) => identifier.trim())
      .filter(Boolean),
  )];
  if (identifiers.length === 0) return 'Task not found';

  const resolvedTaskIds = await Promise.all(
    identifiers.map((identifier) => resolveTaskIdentifier(identifier, orgId)),
  );
  if (resolvedTaskIds.some((taskId) => !taskId)) return 'Task not found';
  const taskIds = [...new Set(resolvedTaskIds as string[])];
  const scopedTasks = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(projects, and(
      eq(projects.id, tasks.project_id),
      eq(projects.org_id, orgId),
    ))
    .where(and(
      eq(tasks.org_id, orgId),
      eq(tasks.is_deleted, false),
      eq(projects.is_deleted, false),
      inArray(tasks.id, taskIds),
      visibleTaskCondition(access.userId),
      ...(access.unrestricted ? [] : [inArray(tasks.project_id, access.projectIds)]),
    ));

  return scopedTasks.length === taskIds.length ? null : 'Task not found';
}

/** Native kinds whose task and decision targets the requester must see when they execute. */
const REQUESTER_TASK_WRITE_ACTIONS = new Set(
  [...EMPLOYEE_TASK_WRITE_ACTIONS].filter((action) => action !== 'create_task'),
);

/**
 * The acting user (the action's requester) must see every task the action
 * names, and the decision page of `link_decision_to_tasks`. A task that is
 * missing, deleted, in another organization or not visible gets one answer.
 * For update_task_status the checked id is pinned for the executor.
 */
async function requesterTaskWriteScopeError(
  action: string,
  params: Record<string, any>,
  orgId: string,
  userId: string,
  agentEmployeeId: string | null = null,
): Promise<string | null> {
  if (action === 'mark_decision_implemented') return requesterDecisionError(params, orgId, userId);
  if (action === 'link_decision_to_tasks') {
    // Task ids the requester cannot see are skipped exactly like unknown ids.
    const rawIds = Array.isArray(params.task_ids)
      ? params.task_ids.filter((value: unknown): value is string => typeof value === 'string')
      : [];
    const visible = rawIds.length === 0 ? [] : await db
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, orgId)))
      .where(and(
        eq(tasks.org_id, orgId),
        eq(tasks.is_deleted, false),
        eq(projects.is_deleted, false),
        inArray(tasks.id, rawIds),
        visibleTaskCondition(userId),
      ));
    params.requester_visible_task_ids = visible.map((task) => task.id);
    // With an employee, unknown ids already refuse the whole call; hidden ones answer the same.
    if (agentEmployeeId && new Set(visible.map((task) => task.id)).size !== new Set(rawIds).size) return 'Task not found';
    return requesterDecisionError(params, orgId, userId);
  }
  if (!REQUESTER_TASK_WRITE_ACTIONS.has(action)) return null;
  const identifiers = [...new Set(
    taskIdentifiersForEmployeeWrite(action, params)
      .map((identifier) => identifier.trim())
      .filter(Boolean),
  )];
  if (identifiers.length === 0) return 'Task not found';
  const resolvedTaskIds = await Promise.all(
    identifiers.map((identifier) => resolveTaskIdentifier(identifier, orgId)),
  );
  if (resolvedTaskIds.some((taskId) => !taskId)) return 'Task not found';
  const taskIds = [...new Set(resolvedTaskIds as string[])];
  const visibleTasks = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, orgId)))
    .where(and(
      eq(tasks.org_id, orgId),
      eq(tasks.is_deleted, false),
      eq(projects.is_deleted, false),
      inArray(tasks.id, taskIds),
      visibleTaskCondition(userId),
    ));
  if (visibleTasks.length !== taskIds.length) return 'Task not found';
  if (['update_task_status', 'close_task', 'reopen_task', 'assign_task'].includes(action) && taskIds.length === 1) {
    params.resolved_task_id = taskIds[0];
  }
  return null;
}

async function requesterDecisionError(
  params: Record<string, any>,
  orgId: string,
  userId: string,
): Promise<string | null> {
  const decisionId = typeof params.decision_id === 'string' ? params.decision_id : '';
  if (!decisionId) return null;
  const [decision] = await db
    .select({ id: wikiPages.id })
    .from(wikiPages)
    .where(and(
      eq(wikiPages.id, decisionId),
      eq(wikiPages.org_id, orgId),
      eq(wikiPages.is_deleted, false),
      visibleWikiPageCondition(userId, orgId),
    ))
    .limit(1);
  return decision ? null : 'Decision not found';
}

/**
 * Rebuild the current authorization boundary before a paused plan creates or
 * reuses a reviewed action. This returns the canonical input used by both the
 * persisted replay identity and the eventual executor.
 */
export async function preflightPlanActionInput(
  action: string,
  input: Record<string, any>,
  orgId: string,
  userId: string,
  agentEmployeeId?: string,
  options?: { replay?: boolean },
): Promise<Record<string, any>> {
  await requireActiveOrgMembership(orgId, userId);
  const policyError = await agentToolPolicyError(orgId, agentEmployeeId, action, { write: true, params: input });
  if (policyError) throw new Error(policyError);

  let params = normalizeAgentModuleActionParams(action, input) as Record<string, any>;
  params = normalizeAgentModuleBulkCreateParams(action, params) as Record<string, any>;
  params = normalizeAgentModuleTaskLinkParams(action, params) as Record<string, any>;

  const taskScopeError = await employeeTaskWriteScopeError(
    action,
    params,
    orgId,
    agentEmployeeId ?? null,
    userId,
  );
  if (taskScopeError) throw new Error(taskScopeError);
  // Keep the plan's request key based on the step input. The direct
  // proposal pins its project when it creates the approval, never on replay.
  if (action === 'create_task') await prepareTaskRecordLink(params, orgId, userId, agentEmployeeId);

  if (options?.replay && (isModuleWriteAction(action) || isModuleRecordBulkCreateAction(action))) {
    const actor = await buildModuleActionActor(
      action as ModuleGovernedRecordWriteAction,
      orgId,
      userId,
      undefined,
      agentEmployeeId,
    );
    assertNotGuestLookup(actor);
    const identifier = action === 'module_record_create' || isModuleRecordBulkCreateAction(action)
      ? { moduleId: ModuleIdSchema.parse(params.module_id) }
      : await (async () => {
        const recordId = z.string().min(1).parse(params.record_id);
        const [record] = await db
          .select({ installation_id: moduleRecords.installation_id })
          .from(moduleRecords)
          .where(and(eq(moduleRecords.id, recordId), eq(moduleRecords.org_id, orgId)))
          .limit(1);
        if (!record) throw new Error('Record not found');
        return { installationId: record.installation_id };
      })();
    // A completed update/archive has necessarily made its reviewed revision
    // stale. Replay rechecks live installation and actor authority without
    // attempting to validate the already-applied optimistic revision again.
    await db.transaction((tx) => requireModuleInstallationWriteAccessWithExecutor(tx, actor, identifier));
  } else if (action === APP_REMINDER_ACTION) {
    // A step that was approved has saved its reminder: read again, it is not a second one.
    params = await prepareAppReminderProposal(params, { orgId, userId, agentEmployeeId, replay: options?.replay });
  } else {
    params = await preflightAgentModuleAction(
      action,
      params,
      orgId,
      userId,
      agentEmployeeId,
    ) as Record<string, any>;
  }

  if (isModuleTaskLinkWriteAction(action)) {
    const parsed = ModuleRecordTaskWriteRequestSchema.parse(params);
    const taskId = await resolveTaskIdentifier(parsed.task_identifier, orgId);
    if (!taskId) throw new Error('Task not found');
    const actor = await buildModuleTaskLinkActor(orgId, userId, agentEmployeeId);
    await db.transaction((tx) => preflightModuleRecordTaskMutationWithExecutor(
      tx,
      actor,
      taskId,
      parsed.resource_id,
      action,
    ));
  }

  return params;
}

async function terminalizeModuleTaskLinkActionFailure(
  actionId: string,
  action: ModuleTaskLinkWriteAction,
  params: Record<string, unknown>,
  orgId: string,
  userId: string,
  agentEmployeeId: string | undefined,
  error: string,
): Promise<void> {
  const terminalParams = sanitizeModuleTaskLinkActionParamsForHistory(params);
  if (typeof params.idempotency_key === 'string' && params.idempotency_key.trim()) {
    const actor = agentModuleDigestActor(orgId, userId, agentEmployeeId);
    terminalParams.idempotency_digest = moduleIdempotencyDigest(
      actor,
      params.idempotency_key.trim(),
    );
    try {
      terminalParams.input_digest = moduleTaskLinkInputDigest(params);
    } catch {
      // Invalid request shapes are still terminalized without retaining the
      // raw retry key. There is no canonical input digest to assert for them.
    }
  }
  await db
    .update(agentActions)
    .set({
      error: error.slice(0, 2_000),
      result: null,
      params: terminalParams,
      executed_at: new Date(),
    })
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId)));
}

export async function executeAction(
  actionId: string,
  action: string,
  params: Record<string, any>,
  orgId: string,
  userId: string,
  options?: {
    /**
     * Task 3.3 — when set, every task_activity row written by this call
     * is attributed back to the specific agent employee that acted.
     */
    agentEmployeeId?: string;
    /** Set only by the approval resolver after it validates persisted MCP provenance. */
    trustedHumanMcpPrincipal?: boolean;
    /** Set only by the approval resolver: the claim token of the edit suggestion this approval claimed. */
    suggestionClaimToken?: string;
    /**
     * Set only by the chat exception's direct edit (M7, executeActionDirect
     * from lib/agent-runner.ts): the call's operations, which the action's
     * params never hold (rule C4), and the landing decided again inside the
     * write (fix round 1, I4).
     */
    documentEdit?: DirectDocumentEdit;
    /**
     * Set only by an approval's execution (executeClaimedApproval): who
     * approved this run. note_to_wiki publishes only under a known approval
     * (noteToWikiApprovedBy, lib/legacy-notes.ts).
     */
    approvedByUserId?: string | null;
  },
): Promise<{ success: boolean; result: any; error?: string }> {
  // write_canvas is retired (CONN-A1): a row queued before it was, approved
  // now, is refused before the space or its canvas document is read, and
  // writes nothing.
  if (action === 'write_canvas') return { success: false, result: null, error: WRITE_CANVAS_RETIRED_ERROR };
  const agentEmployeeId = options?.agentEmployeeId ?? null;
  try {
    if (agentEmployeeId && !await mayRunApprovedAction({
      id: actionId, org_id: orgId, agent_employee_id: agentEmployeeId,
    }, options?.approvedByUserId === undefined ? userId : options.approvedByUserId, options?.approvedByUserId === undefined)) {
      return { success: false, result: null, error: 'Only the owner of this personal agent can send it work.' };
    }
    const personalRefusal = agentEmployeeId ? await personalActionRefusal(orgId, actionId) : null;
    if (personalRefusal) {
      // Final for a new document and a comment: having the right back later does not bring them back.
      const ended = action === CREATE_DOCUMENT_ACTION || await endRefusedComment(orgId, actionId, action);
      return { success: false, result: ended ? { ...TERMINAL_REFUSAL_RESULT } : null, error: personalRefusal };
    }
    if (!options?.trustedHumanMcpPrincipal) {
      const referenceError = await validateNativeAgentMentionWrite(action, params, orgId, userId, agentEmployeeId ?? undefined);
      if (referenceError) return { success: false, result: null, error: referenceError };
    }
    const target = await authorizeNativeActionTarget(action, params, orgId, userId); if ('error' in target) return { success: false, result: action === 'wiki_write' ? { ...TERMINAL_REFUSAL_RESULT } : null, error: target.error }; params = target.params;
    // An old approval may contain only a name. The current set of matches
    // cannot establish which project was meant when that card was made.
    let recovered: Awaited<ReturnType<typeof loadCommittedTaskBundleRows>> = null;
    if (action === 'create_task' && !(typeof params.resolved_project_id === 'string' && params.resolved_project_id.trim())) {
      recovered = await loadCommittedTaskBundleRows(db, orgId, actionId);
      if (!recovered) {
        const error = typeof params.project_name === 'string' && params.project_name.trim()
          ? 'Please confirm the project in a new proposal.'
          : 'Project not found';
        return { success: false, result: null, error };
      }
      params = { ...params, resolved_project_id: recovered.parent.project_id };
    }
    const taskScopeError = await employeeTaskWriteScopeError(
      action,
      params,
      orgId,
      agentEmployeeId,
      userId,
    );
    if (taskScopeError) return { success: false, result: null, error: taskScopeError };
    const requesterTaskError = await requesterTaskWriteScopeError(action, params, orgId, userId, agentEmployeeId);
    if (requesterTaskError) {
      if (isModuleTaskLinkWriteAction(action)) {
        await terminalizeModuleTaskLinkActionFailure(
          actionId, action, params, orgId, userId, agentEmployeeId ?? undefined, requesterTaskError,
        );
      }
      return { success: false, result: null, error: requesterTaskError };
    }

    const policyError = await agentToolPolicyError(orgId, agentEmployeeId, action, { write: true, params });
    if (policyError) {
      if (isModuleWriteAction(action)) {
        await terminalizeModuleActionFailure({
          actionId,
          action,
          actionParams: params,
          orgId,
          userId,
          ...(agentEmployeeId ? { agentEmployeeId } : {}),
          error: policyError,
        });
      } else if (isModuleTaskLinkWriteAction(action)) {
        await terminalizeModuleTaskLinkActionFailure(
          actionId,
          action,
          params,
          orgId,
          userId,
          agentEmployeeId ?? undefined,
          policyError,
        );
      }
      return { success: false, result: null, error: policyError };
    }
    if (agentEmployeeId && !(APP_RUN_LEGACY_MCP_CUTOVER_ENABLED && action.startsWith('mcp__'))) {
      const budget = await consumeAgentDailyActionBudget(
        orgId,
        agentEmployeeId,
        {
          requireHealthy: isModuleWriteAction(action)
            || isModuleRecordBulkCreateAction(action)
            || isModuleTaskLinkWriteAction(action)
            || action === WORKSPACE_PLAN_IMPORT_ACTION
            || action === DOCUMENT_SEND_ACTION,
        },
      );
      if (!budget.allowed) {
        if (isModuleWriteAction(action)) {
          await terminalizeModuleActionFailure({
            actionId,
            action,
            actionParams: params,
            orgId,
            userId,
            agentEmployeeId,
            error: budget.error,
          });
        } else if (isModuleTaskLinkWriteAction(action)) {
          await terminalizeModuleTaskLinkActionFailure(
            actionId,
            action,
            params,
            orgId,
            userId,
            agentEmployeeId,
            budget.error,
          );
        } else {
          await db.update(agentActions).set({ error: budget.error }).where(eq(agentActions.id, actionId));
        }
        return { success: false, result: null, error: budget.error };
      }
    }

    // MCP tool execution — handle before the native action switch
    if (action.startsWith('mcp__')) {
      const { connectionSlug, toolName } = parseMCPToolName(action);
      const invocation = await capabilityService.invoke({
        org_id: orgId,
        actor: {
          user_id: userId,
          ...(agentEmployeeId ? { agent_employee_id: agentEmployeeId } : {}),
        },
        provider: {
          provider_kind: 'mcp',
          connection_slug: connectionSlug,
          operation_name: toolName,
        },
        input: params,
      }, {
        legacy_action_id: actionId,
        idempotency_key: `agent-action:${actionId}`,
      });
      if (!invocation.provider_call_attempted) {
        return { success: false, result: null, error: invocation.error };
      }
      const resultPayload = invocation.legacy_output;
      if (!invocation.provider_succeeded) {
        const error = invocation.error || 'MCP tool error';
        await db.update(agentActions).set({
          result: resultPayload as any,
          error,
        }).where(eq(agentActions.id, actionId));
        return { success: false, result: resultPayload, error };
      }
      // Update the action record with result
      await db.update(agentActions).set({
        executed_at: new Date(),
        result: resultPayload as any,
      }).where(eq(agentActions.id, actionId));
      return { success: true, result: resultPayload };
    }

    // Task 3.5 — close_task / reopen_task are thin wrappers over
    // update_task_status. Normalize to the canonical action here so the
    // existing case below handles the DB write, activity row, audit log,
    // and chat broadcast without duplication, while preserving their
    // documented shortcut semantics (close open tasks -> done; reopen
    // done/cancelled tasks -> todo).
    let statusShortcut: 'close_task' | 'reopen_task' | null = null;
    if (action === 'close_task') {
      statusShortcut = 'close_task';
      action = 'update_task_status';
      params = { task_identifier: params.task_identifier, resolved_task_id: params.resolved_task_id, new_status: 'done' };
    } else if (action === 'reopen_task') {
      statusShortcut = 'reopen_task';
      action = 'update_task_status';
      params = { task_identifier: params.task_identifier, resolved_task_id: params.resolved_task_id, new_status: 'todo' };
    }

    switch (action) {
      // An agent's document edit, approved by its asker: the claimed suggestion's
      // blocks, through the one writer (lib/document-suggestions.ts, M6); or the
      // chat exception's direct edit with the call's own operations (M7).
      case DOCUMENT_EDIT_ACTION:
        return executeDocumentEditAction({
          orgId, actionId, claimToken: options?.suggestionClaimToken, direct: options?.documentEdit,
        });

      // A document Defty or an agent creates (M7, lib/agent-document-write-tools.ts):
      // as the person who asked (Defty) or the agent itself; only references are kept.
      case CREATE_DOCUMENT_ACTION:
        return createAgentDocument({ orgId, actionId, creatorId: userId, agentEmployeeId, params });

      // An agent's comment (S1, lib/document-comments.ts): its thread was
      // stored hidden with the action; running the action shows it.
      case COMMENT_ON_DOCUMENT_ACTION:
        return publishAgentComment({ orgId, actionId, params });

      case DOCUMENT_SEND_ACTION: {
        let documentActorUserId = userId;
        if (!agentEmployeeId) {
          const [proposalAuthor] = await db.select({ user_id: messages.user_id })
            .from(agentActions)
            .innerJoin(messages, and(
              eq(messages.id, agentActions.message_id),
              eq(messages.org_id, agentActions.org_id),
            ))
            .where(and(
              eq(agentActions.id, actionId),
              eq(agentActions.org_id, orgId),
            ))
            .limit(1);
          documentActorUserId = proposalAuthor?.user_id ?? userId;
        }
        const result = await executeDocumentSend({
          actionId,
          actionParams: params,
          orgId,
          actorUserId: documentActorUserId,
          ...(agentEmployeeId ? { employeeId: agentEmployeeId } : { forUserId: userId }),
        });
        return { success: true, result };
      }

      case WORKSPACE_PLAN_IMPORT_ACTION: {
        const result = await executeWorkspacePlanImport({
          actionId,
          actionParams: params,
          orgId,
          userId,
          ...(agentEmployeeId ? { agentEmployeeId } : {}),
        });
        return { success: true, result };
      }

      case 'module_record_task_link': {
        const input = normalizeAgentModuleTaskLinkParams(action, params);
        const resourceId = ModuleRecordResourceIdSchema.parse(input.resource_id);
        const taskIdentifier = input.task_identifier as string;
        const taskId = await resolveTaskIdentifier(taskIdentifier, orgId);
        if (!taskId) throw new Error('Task not found');
        const actor = await buildModuleTaskLinkActor(
          orgId,
          userId,
          agentEmployeeId ?? undefined,
          actionId,
        );
        const linked = await linkModuleRecordToTask(actor, taskId, resourceId);
        // Keep broad agent history/receipts free of projected module values.
        // The human REST response may render the rich link, while Defty only
        // needs stable identities and the idempotent mutation outcome.
        const result = {
          resource_id: resourceId,
          task_id: taskId,
          edge_id: linked.link.edge_id,
          created: linked.created,
        };
        await db.update(agentActions).set({
          result,
          error: null,
          params: terminalModuleTaskLinkActionParams(
            action,
            input,
            orgId,
            userId,
            agentEmployeeId ?? undefined,
          ),
          executed_at: new Date(),
        }).where(eq(agentActions.id, actionId));
        return { success: true, result };
      }

      case 'module_record_task_unlink': {
        const input = normalizeAgentModuleTaskLinkParams(action, params);
        const resourceId = ModuleRecordResourceIdSchema.parse(input.resource_id);
        const taskIdentifier = input.task_identifier as string;
        const taskId = await resolveTaskIdentifier(taskIdentifier, orgId);
        if (!taskId) throw new Error('Task not found');
        const actor = await buildModuleTaskLinkActor(
          orgId,
          userId,
          agentEmployeeId ?? undefined,
          actionId,
        );
        const unlinked = await unlinkModuleRecordFromTask(
          actor,
          taskId,
          parseModuleRecordResourceId(resourceId),
        );
        const result = { resource_id: resourceId, task_id: taskId, ...unlinked };
        await db.update(agentActions).set({
          result,
          error: null,
          params: terminalModuleTaskLinkActionParams(
            action,
            input,
            orgId,
            userId,
            agentEmployeeId ?? undefined,
          ),
          executed_at: new Date(),
        }).where(eq(agentActions.id, actionId));
        return { success: true, result };
      }

      case 'module_record_create': {
        const input = MODULE_OPERATION_REQUEST_SCHEMAS.module_record_create.parse({
          ...params,
          idempotency_key: params.idempotency_key ?? `agent-action:${actionId}`,
        });
        const actor = await buildModuleActionActor(
          action,
          orgId,
          userId,
          actionId,
          agentEmployeeId ?? undefined,
        );
        const created = await createModuleRecord(actor, input);
        const result = toModuleMutationResult(created);
        await persistModuleMutationAction(actionId, 'module_record_create', params, actor, result);
        return { success: true, result };
      }

      case 'module_record_bulk_create': {
        const input = ModuleRecordBulkCreateParamsSchema.parse(
          normalizeAgentModuleBulkCreateParams(action, params),
        );
        // Child mutations deliberately omit agent_action_id: one parent action
        // owns many independently idempotent module receipts.
        const principal = options?.trustedHumanMcpPrincipal ? humanMcpPrincipal(params) : null;
        const actor = await buildModuleActionActor(
          MODULE_RECORD_BULK_CREATE_ACTION,
          orgId,
          userId,
          undefined,
          agentEmployeeId ?? undefined,
          principal,
        );
        const result = await executeModuleRecordBulkCreate(actor, input);
        await db.update(agentActions).set({
          result,
          error: null,
          params: terminalModuleBulkCreateParams(params, orgId, userId, agentEmployeeId ?? undefined, principal),
          after_state: result,
          executed_at: new Date(),
        }).where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId)));
        return { success: true, result };
      }

      case 'module_record_update': {
        const input = MODULE_OPERATION_REQUEST_SCHEMAS.module_record_update.parse({
          ...params,
          idempotency_key: params.idempotency_key ?? `agent-action:${actionId}`,
        });
        const actor = await buildModuleActionActor(
          action,
          orgId,
          userId,
          actionId,
          agentEmployeeId ?? undefined,
        );
        const updated = await updateModuleRecord(actor, input);
        const result = toModuleMutationResult(updated);
        await persistModuleMutationAction(actionId, 'module_record_update', params, actor, result);
        return { success: true, result };
      }

      case 'module_record_archive': {
        const input = MODULE_OPERATION_REQUEST_SCHEMAS.module_record_archive.parse({
          ...params,
          idempotency_key: params.idempotency_key ?? `agent-action:${actionId}`,
        });
        const actor = await buildModuleActionActor(
          action,
          orgId,
          userId,
          actionId,
          agentEmployeeId ?? undefined,
        );
        const archived = await archiveModuleRecord(actor, input);
        const result = toModuleMutationResult(archived);
        await persistModuleMutationAction(actionId, 'module_record_archive', params, actor, result);
        return { success: true, result };
      }

      case 'create_task': {
        const [project] = await db.select().from(projects)
          .where(and(eq(projects.org_id, orgId), eq(projects.id, params.resolved_project_id.trim()), visibleProjectSql(userId)))
          .limit(1);
        if (!project) return { success: false, result: null, error: 'Project not found' };
        const refusal = recovered ? null : await taskAddRefusal(orgId, userId, project.id);
        if (refusal) return { success: false, result: null, error: refusal.error };

        if (project.is_archived || project.is_deleted) {
          recovered ??= await loadCommittedTaskBundleRows(db, orgId, actionId);
          if (!recovered) return { success: false, result: null, error: 'Project not found' };
        }

        let assigneeId: string | null = null;
        if (!recovered && params.assignee_name) {
          const resolved = await resolveAssigneeWithMatches(params.assignee_name, orgId, { visibleTo: userId, approvedIn: actionId });
          if (!resolved.ok) {
            if (resolved.refusal) return { success: false, result: null, error: resolved.refusal };
            if (resolved.ambiguous) {
              return {
                success: false,
                result: null,
                error: `Ambiguous name "${params.assignee_name}". Matches: ${resolved.matches.map((m) => m.name).join(', ')}`,
              };
            }
            // Non-ambiguous miss: leave assignee null (matches legacy behavior).
          } else {
            assigneeId = resolved.value.id;
          }
        }

        // Smart priority detection if not explicitly set. A priority that is
        // set is checked by createTaskBundle (lib/task-priority.ts), so an
        // empty or unknown one is refused rather than replaced.
        let priority = params.priority ?? 'p2';
        if (params.priority === undefined || params.priority === null) {
          const lowerContent = (params.description || params.title || '').toLowerCase();
          if (lowerContent.match(/\b(urgent|asap|critical|blocker|emergency|p0)\b/)) {
            priority = 'p0';
          } else if (lowerContent.match(/\b(important|high priority|p1|needs attention|blocking)\b/)) {
            priority = 'p1';
          } else if (lowerContent.match(/\b(low priority|nice to have|when possible|p3|minor)\b/)) {
            priority = 'p3';
          }
        }

        // A link to a message stays only if the person can open it, or if it is the message this was asked in.
        const cited = typeof params.source_message_id === 'string' ? params.source_message_id.trim() : '';
        const [askedIn] = cited ? await db.select({ message_id: agentActions.message_id }).from(agentActions)
          .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId))).limit(1) : [];
        const linkKept = cited !== '' && (askedIn?.message_id === cited || (await loadMessagesForReader([cited], userId, orgId)).has(cited));

        const bundle = recovered
          ? summarizeCreatedTaskBundle({ ...recovered, reused: true }, project.prefix)
          : await createTaskBundle({
            orgId,
            projectId: project.id,
            projectPrefix: project.prefix,
            projectName: project.name,
            createdBy: userId,
            title: params.title,
            description: params.description,
            priority,
            assigneeId,
            dueDate: params.due_date ?? null,
            startDate: params.start_date ?? null,
            estimation: params.estimation ?? null,
            sourceMessageId: linkKept ? cited : null,
            actionId,
            actingAgentEmployeeId: agentEmployeeId,
            subtasks: Array.isArray(params.subtasks) ? params.subtasks : null,
          });
        if (bundle.allTasks.some((row) => row.project_id !== project.id)) {
          return { success: false, result: null, error: 'Project not found' };
        }
        const task = bundle.parent;

        // The approved task is linked to the app record it was created for,
        // with the same checks as module_record_task_link. A failed link keeps
        // the task; the result says so, and the link can be retried alone.
        let linkedRecord: { resource_id: string; title: unknown; edge_id?: string; error?: string } | null = null;
        if (typeof params.link_record === 'string' && params.link_record) {
          linkedRecord = { resource_id: params.link_record, title: params.link_record_title ?? null };
          try {
            const actor = await buildModuleTaskLinkActor(orgId, userId, agentEmployeeId ?? undefined, actionId);
            const linked = await linkModuleRecordToTask(actor, task.id, ModuleRecordResourceIdSchema.parse(params.link_record));
            linkedRecord.edge_id = linked.link.edge_id;
          } catch (linkError) {
            linkedRecord.error = linkError instanceof Error ? linkError.message : 'The link could not be made';
          }
        }

        await db
          .update(agentActions)
          .set({
            result: {
              task_id: task.id,
              number: task.number,
              prefix: project.prefix,
              subtasks: bundle.subtasks,
              ...(bundle.skipped_mention_names ? { skipped_mention_names: bundle.skipped_mention_names } : {}),
              ...(linkedRecord ? { linked_record: linkedRecord } : {}),
            },
            before_state: null,
            after_state: {
              id: task.id,
              title: task.title,
              status: task.status,
              priority: task.priority,
              assignee_id: task.assignee_id,
              project_id: task.project_id,
              number: task.number,
              subtasks: bundle.subtasks,
            },
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        const io = getIO();
        if (io) {
          for (const createdTask of bundle.allTasks) {
            io.to(`org:${orgId}`).emit('task:created', {
              ...createdTask,
              project_prefix: project.prefix,
              project_name: project.name,
            });
          }
        }

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'create_task',
          entityType: 'task',
          entityId: task.id,
          beforeState: null,
          afterState: {
            id: task.id,
            title: task.title,
            status: task.status,
            priority: task.priority,
            assignee_id: task.assignee_id,
            subtasks: bundle.subtasks,
          },
          metadata: { action_id: actionId, project: project.prefix, subtask_count: bundle.subtasks.length },
        });

        // If an assignee is an agent employee, wake them up to work the task.
        for (const createdTask of bundle.allTasks.filter((row) => row.assignee_id)) {
          await dispatchAgentEmployeeTask({
            taskId: createdTask.id,
            orgId,
            assigneeUserId: createdTask.assignee_id!,
            assignedBy: userId,
            dedupeKey: `agent-action:${actionId}:task-dispatch:${createdTask.id}:${createdTask.assignee_id}`,
            persistedRevision: true,
            ...(createdTask.assignment_revision_id
              ? { assignmentRevisionId: createdTask.assignment_revision_id }
              : {}),
          });
        }

        return {
          success: true,
          result: {
            task_id: task.id,
            identifier: task.identifier,
            title: params.title,
            subtasks: bundle.subtasks.map(({ assignment_revision_id: _rev, ...rest }) => rest),
            ...(bundle.skipped_mention_names ? { skipped_mention_names: bundle.skipped_mention_names } : {}),
            ...(linkedRecord ? { linked_record: linkedRecord } : {}),
          },
        };
      }

      case 'update_task_status': {
        const taskId = typeof params.resolved_task_id === 'string' && params.resolved_task_id.trim()
          ? params.resolved_task_id
          : await resolveTaskIdentifier(params.task_identifier, orgId);
        if (!taskId) return { success: false, result: null, error: 'Task not found' };
        const [existing] = await db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), writableTaskCondition()))
          .limit(1);
        if (!existing) return { success: false, result: null, error: 'Task not found' };
        if (!isTaskStatus(params.new_status)) {
          return { success: false, result: null, error: `Invalid status: ${TASK_STATUS_MESSAGE}` };
        }
        const resolvedConfig = await getProjectResolvedConfig(existing.project_id);
        let oldStatus = existing.status;
        let statusChanged = false;
        let lockedTaskFound = false;
        const invalidTransitionError: { value: string | null } = { value: null };
        let updatedTaskRow: typeof tasks.$inferSelect = existing;
        let nextTask: SpawnNextRecurringTaskResult | undefined;
        const recurrenceAssigneeId = isRecurrenceTerminalStatus(params.new_status) && existing.recurrence
          ? existing.assignee_id
          : null;
        await runWithHeldAccounts(
          (fn) => db.transaction(fn),
          [userId, recurrenceAssigneeId],
          async (tx, held, needAccounts) => {
            const lockQuery = tx
              .select()
              .from(tasks)
              .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), writableTaskCondition()));
            const [locked] = typeof (lockQuery as { for?: unknown }).for === 'function'
              // The next repeating task waits for its project below, and whoever holds that may be adding a subtask here.
              ? await (lockQuery as { for: (mode: 'no key update') => Promise<Array<typeof tasks.$inferSelect>> }).for('no key update')
              : await lockQuery;
            if (!locked || locked.is_deleted) return;
            if (isRecurrenceTerminalStatus(params.new_status) && locked.recurrence
              && locked.assignee_id && !held.has(locked.assignee_id)) {
              needAccounts([locked.assignee_id]);
            }
            const open = (await tasksStillOpen(tx, orgId, userId, [taskId])).get(taskId);
            if (!open || open.project_deleted) return;
          lockedTaskFound = true;
          oldStatus = locked.status;
          updatedTaskRow = locked;
          if (!statusShortcut && params.new_status === locked.status) return;
          const shortcutAllowed = (
            statusShortcut === 'close_task'
            && ['backlog', 'todo', 'in_progress', 'in_review'].includes(locked.status)
            && params.new_status === 'done'
          ) || (
            statusShortcut === 'reopen_task'
            && ['done', 'cancelled'].includes(locked.status)
            && params.new_status === 'todo'
          );
          if (statusShortcut ? !shortcutAllowed : !isValidTransition(locked.status, params.new_status, resolvedConfig)) {
            invalidTransitionError.value = options?.approvedByUserId !== undefined ? refusedMoveCopy(params.new_status)
              : `Invalid status transition from ${locked.status} to ${params.new_status}. Allowed: ${allowedNextStatuses(locked.status, resolvedConfig).join(', ')}`;
            return;
          }
          const [updated] = await tx
            .update(tasks)
            .set({ status: params.new_status })
            .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), writableTaskCondition()))
            .returning();
          if (!updated) {
            lockedTaskFound = false;
            return;
          }
          statusChanged = true;
          updatedTaskRow = updated;
          // Finishing a repeating task and making the next one: both, or neither.
          nextTask = await spawnNextRecurringTaskIfNeeded({
            task: updated,
            nextStatus: params.new_status,
            actorUserId: userId,
            finishedBy: { visibleTo: userId, approvedIn: actionId },
          }, tx);
          await startTaskRules(tx, {
            orgId, actorUserId: userId, changes: [{ taskId, start: 'task.status_changed', status: params.new_status }],
          });
          },
        );
        if (!lockedTaskFound) return { success: false, result: null, error: 'Task not found' };
        if (invalidTransitionError.value) return { success: false, result: null, error: invalidTransitionError.value };
        if (nextTask?.nextTaskId) emitOrgTaskEvent(orgId, 'task:created', { id: nextTask.nextTaskId, project_id: updatedTaskRow.project_id });
        if (statusChanged) {
          await db.insert(taskActivity).values({
            org_id: orgId,
            task_id: taskId,
            user_id: userId,
            action: 'status_changed',
            field: 'status',
            old_value: oldStatus,
            new_value: params.new_status,
            agent_action_id: actionId,
            acting_agent_employee_id: agentEmployeeId,
          });
        }

        await db
          .update(agentActions)
          .set({
            result: { task_id: taskId },
            before_state: { status: oldStatus, task_id: taskId },
            after_state: { status: params.new_status, task_id: taskId },
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        if (statusChanged) {
          getIO()?.to(`org:${orgId}`).emit('task:updated', {
            id: taskId,
            project_id: updatedTaskRow.project_id,
            changed_fields: ['status'],
          });
        }

        // Post system message in linked spaces only when status actually changed, where every reader can open the task
        if (statusChanged) {
          try {
            const { projectSpaces, messages: msgTable, users: usersTable } = await import('@deft/db/schema');
            const { roomsWhereAllSeeTask } = await import('./task-status-effects.js');
            const allSpaces = await db.select({ space_id: projectSpaces.space_id })
              .from(projectSpaces)
              .where(eq(projectSpaces.project_id, updatedTaskRow.project_id));
            const readable = await roomsWhereAllSeeTask(db, orgId, taskId, allSpaces.map((ls) => ls.space_id));
            const linkedSpaces = allSpaces.filter((ls) => readable.has(ls.space_id));

            if (linkedSpaces.length > 0) {
              // Get project prefix
              const [proj] = await db.select({ prefix: projects.prefix }).from(projects)
                .where(eq(projects.id, updatedTaskRow.project_id)).limit(1);
              const [actor] = await db.select({ name: usersTable.name }).from(usersTable)
                .where(eq(usersTable.id, userId)).limit(1);

              const statusLabels: Record<string, string> = {
                backlog: 'Backlog', todo: 'To Do', in_progress: 'In Progress',
                in_review: 'In Review', done: 'Done', cancelled: 'Cancelled',
              };
              const content = `\u2713 Deft moved ${proj?.prefix || ''}-${updatedTaskRow.number} to ${statusLabels[params.new_status] || params.new_status}`;

              for (const ls of linkedSpaces) {
                const [msg] = await db.insert(msgTable).values({
                  org_id: orgId,
                  space_id: ls.space_id,
                  user_id: userId,
                  content,
                }).returning();

                const io = getIO();
                if (io && msg) {
                  await emitCurrentMessageToSpaceViewers(io, ls.space_id, 'message:new', {
                    ...msg, user_name: actor?.name || DEFTY_NAME, user_avatar: null,
                  });
                }
              }
            }
          } catch (err) {
            console.error('Failed to post status change in chat:');
          }
        }

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'update_task_status',
          entityType: 'task',
          entityId: taskId,
          beforeState: { status: oldStatus },
          afterState: { status: params.new_status },
          metadata: { action_id: actionId },
        });

        return {
          success: true,
          result: { task_id: taskId, old_status: oldStatus, new_status: params.new_status },
        };
      }

      case 'bulk_update_tasks': {
        const identifiers = Array.isArray(params.task_identifiers)
          ? [...new Set(params.task_identifiers.filter((value: unknown): value is string => typeof value === 'string' && value.trim().length > 0))]
          : [];
        if (identifiers.length < 2 || identifiers.length > 50) {
          return { success: false, result: null, error: 'Bulk task updates require 2-50 exact task identifiers' };
        }
        const taskIds: string[] = [];
        for (const identifier of identifiers) {
          const taskId = await resolveTaskIdentifier(identifier, orgId);
          if (!taskId) return { success: false, result: null, error: `Task not found: ${identifier}` };
          taskIds.push(taskId);
        }

        const requested = params.updates && typeof params.updates === 'object' ? params.updates : {};
        const updates: Record<string, unknown> = {};
        for (const field of ['status', 'priority', 'due_date', 'start_date', 'estimation']) {
          if (requested[field] !== undefined) updates[field] = requested[field];
        }
        if (typeof requested.assignee_name === 'string') {
          const resolved = await resolveAssigneeWithMatches(requested.assignee_name, orgId, { visibleTo: userId, approvedIn: actionId });
          if (!resolved.ok) {
            if (resolved.refusal) return { success: false, result: null, error: resolved.refusal };
            const suffix = resolved.ambiguous ? ` Matches: ${resolved.matches.map((match) => match.name).join(', ')}` : '';
            return { success: false, result: null, error: `Could not resolve assignee "${requested.assignee_name}".${suffix}` };
          }
          updates.assignee_id = resolved.value.id;
        }

        const labelViewer = await peopleViewer(orgId, userId);
        for (const [namesField, idsField] of [['add_label_names', 'add_label_ids'], ['remove_label_names', 'remove_label_ids']] as const) {
          if (!Array.isArray(requested[namesField])) continue;
          const names = [...new Set(requested[namesField].filter((value: unknown): value is string => typeof value === 'string' && value.trim().length > 0))];
          const ids: string[] = [];
          for (const name of names) {
            const matches = await db.select({ id: labels.id, name: labels.name }).from(labels)
              .where(and(eq(labels.org_id, orgId), sql`lower(${labels.name}) = lower(${name})`, labelNamedSql(labelViewer)));
            if (matches.length !== 1) return { success: false, result: null, error: `Label must match exactly once: ${name}` };
            ids.push(matches[0]!.id);
          }
          updates[idsField] = ids;
        }

        try {
          const result = await bulkUpdateTasks({ task_ids: taskIds, updates } as any, {
            orgId,
            userId,
            agentActionId: actionId,
            agentEmployeeId,
          });
          await db.update(agentActions).set({
            result: { ...result, task_identifiers: identifiers },
            before_state: { task_ids: taskIds },
            after_state: { task_ids: result.updated_ids, fields: result.fields },
            executed_at: new Date(),
          }).where(eq(agentActions.id, actionId));
          await logAuditEvent({
            orgId,
            actorType: 'agent',
            actorId: userId,
            action: 'bulk_update_tasks',
            entityType: 'task_batch',
            entityId: actionId,
            beforeState: { task_ids: taskIds },
            afterState: { task_ids: result.updated_ids, updates },
            metadata: { action_id: actionId, agent_employee_id: agentEmployeeId },
          });
          return { success: true, result: { ...result, task_identifiers: identifiers } };
        } catch (err) {
          if (err instanceof BulkTaskUpdateError) return { success: false, result: null, error: `${err.code}: ${err.message}` };
          throw err;
        }
      }

      case 'assign_task': {
        const taskId = typeof params.resolved_task_id === 'string' && params.resolved_task_id.trim()
          ? params.resolved_task_id
          : await resolveTaskIdentifier(params.task_identifier, orgId);
        if (!taskId) return { success: false, result: null, error: 'Task not found' };
        const [existing] = await db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), writableTaskCondition()))
          .limit(1);
        if (!existing) return { success: false, result: null, error: 'Task not found' };

        const resolved = await resolveAssigneeWithMatches(params.assignee_name, orgId, {
          visibleTo: userId, approvedIn: actionId, keeps: existing.assignee_id,
        });
        if (!resolved.ok) {
          if (resolved.refusal) return { success: false, result: null, error: resolved.refusal };
          if (resolved.ambiguous) {
            return {
              success: false,
              result: null,
              error: `Ambiguous name "${params.assignee_name}". Matches: ${resolved.matches.map((m) => m.name).join(', ')}`,
            };
          }
          return { success: false, result: null, error: `User "${params.assignee_name}" not found in this org` };
        }
        const newAssigneeId = resolved.value.id;
        const newAssigneeName = resolved.value.name;

        let oldAssigneeId: string | null = existing.assignee_id;
        let assigneeChanged = false;
        let lockedTaskFound = false;
        let assigneeRefused = false;
        let nextAssignmentRevisionId: string | null = null;
        let removedAdditionalAssignee = false;
        await db.transaction(async (tx) => {
          await holdAccounts(tx, [userId, newAssigneeId]);
          const lockQuery = tx
            .select({ assignee_id: tasks.assignee_id })
            .from(tasks)
            .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), writableTaskCondition()));
          const [locked] = typeof (lockQuery as { for?: unknown }).for === 'function'
            ? await (lockQuery as { for: (mode: 'update') => Promise<Array<{ assignee_id: string | null }>> }).for('update')
            : await lockQuery;
          if (!locked) return;
          const open = (await tasksStillOpen(tx, orgId, userId, [taskId])).get(taskId);
          if (!open || open.project_deleted) return;
          lockedTaskFound = true;
          oldAssigneeId = locked.assignee_id;
          if (newAssigneeId === locked.assignee_id) {
            // Concurrent writer already assigned this exact owner: leave the
            // live revision and any queued work untouched.
            return;
          }
          if (!(await resolveAssignableAssigneeId(newAssigneeId, orgId, { visibleTo: userId, approvedIn: actionId }, tx))) {
            assigneeRefused = true;
            return;
          }
          assigneeChanged = true;
          nextAssignmentRevisionId = globalThis.crypto.randomUUID();
          const updated = await tx.update(tasks).set({
            assignee_id: newAssigneeId,
            metadata: buildTaskAssignmentRevisionMetadataSql(nextAssignmentRevisionId),
          }).where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), writableTaskCondition()))
            .returning({ id: tasks.id });
          if (updated.length === 0) {
            lockedTaskFound = false;
            assigneeChanged = false;
            return;
          }
          if (newAssigneeId) {
            const removed = await clearAdditionalAssigneeForPrimary(tx, orgId, taskId, newAssigneeId);
            removedAdditionalAssignee = removed.length > 0;
          }
          await startTaskRules(tx, { orgId, actorUserId: userId, changes: [{ taskId, start: 'task.assigned' }] });
        });
        if (assigneeRefused) {
          const { body } = await assigneeRefusal(newAssigneeId, orgId, { visibleTo: userId, approvedIn: actionId }, `User "${params.assignee_name}" not found in this org`);
          return { success: false, result: null, error: body.error };
        }
        if (!lockedTaskFound) return { success: false, result: null, error: 'Task not found' };

        // Resolve names for activity log
        let oldAssigneeName: string | null = null;
        if (oldAssigneeId) {
          const [oldUser] = await db.select({ name: users.name }).from(users)
            .where(eq(users.id, oldAssigneeId)).limit(1);
          oldAssigneeName = oldUser?.name || null;
        }

        if (assigneeChanged) {
          await db.insert(taskActivity).values({
            org_id: orgId,
            task_id: taskId,
            user_id: userId,
            action: 'field_changed',
            field: 'assignee',
            old_value: oldAssigneeName,
            new_value: newAssigneeName,
            agent_action_id: actionId,
            acting_agent_employee_id: agentEmployeeId,
          });
        }

        await db
          .update(agentActions)
          .set({
            result: { task_id: taskId, assignee_id: newAssigneeId },
            before_state: {
              assignee_id: oldAssigneeId,
              task_id: taskId,
              ...(removedAdditionalAssignee ? { removed_additional_assignee_id: newAssigneeId } : {}),
            },
            after_state: { assignee_id: newAssigneeId, task_id: taskId },
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        if (assigneeChanged) {
          const io = getIO();
          if (io) {
            io.to(`org:${orgId}`).emit('task:updated', {
              id: taskId,
              assignee_id: newAssigneeId,
              assignee_name: newAssigneeName,
            });
          }
        }

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'assign_task',
          entityType: 'task',
          entityId: taskId,
          beforeState: { assignee_id: oldAssigneeId },
          afterState: { assignee_id: newAssigneeId },
          metadata: { action_id: actionId, assignee_name: newAssigneeName },
        });

        // If new assignee is an agent employee, wake them up to work the task.
        if (newAssigneeId && assigneeChanged) {
          await dispatchAgentEmployeeTask({
            taskId,
            orgId,
            assigneeUserId: newAssigneeId,
            assignedBy: userId,
            ...(nextAssignmentRevisionId
              ? { assignmentRevisionId: nextAssignmentRevisionId, persistedRevision: true }
              : {}),
          });
        }

        return {
          success: true,
          result: {
            task_id: taskId,
            old_assignee: oldAssigneeName,
            new_assignee: newAssigneeName,
          },
        };
      }

      case 'post_message': {
        const resolvedSpace = await resolveSpaceTarget(orgId, {
          spaceId: params.space_id ?? params.resolved_space_id,
          spaceName: params.space_name,
        });
        if (resolvedSpace.status !== 'resolved') {
          return { success: false, result: null, error: resolvedSpace.message };
        }
        const space = resolvedSpace.space;

        const [msg] = await db.transaction(async (tx) => !(await holdSeat(tx, space.id, userId)) ? [] : tx
          .insert(messages)
          .values({
            org_id: orgId,
            space_id: space.id,
            user_id: userId,
            content: params.content,
          })
          .returning());
        if (!msg) return { success: false, result: null, error: `Space ${space.id} was not found or is archived.` };

        await db
          .update(agentActions)
          .set({
            result: { message_id: msg!.id, space_id: space.id },
            before_state: null,
            after_state: {
              message_id: msg!.id,
              space_id: space.id,
              content: params.content,
            },
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        const io = getIO();
        if (io) {
          await emitCurrentMessageToSpaceViewers(io, space.id, 'message:new', {
            ...msg,
            user_name: DEFTY_NAME,
            user_avatar: null,
          });
        }

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'post_message',
          entityType: 'message',
          entityId: msg!.id,
          beforeState: null,
          afterState: { message_id: msg!.id, space_id: space.id, content: params.content },
          metadata: { action_id: actionId, space_name: space.name },
        });

        return { success: true, result: { message_id: msg!.id, space: space.name } };
      }

      case 'add_knowledge': {
        const [proposal] = await db.select({ source: agentActions.source, before_state: agentActions.before_state }).from(agentActions)
          .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId))).limit(1);
        if (proposedForAnotherSpace(proposal?.before_state, params.resolved_space_id)) {
          return { success: false, result: null, error: `Another space is called "${params.space_name}" now. Ask for this again.` };
        }
        const text = await knowledgeTextBy({ orgId, employeeId: agentEmployeeId, source: proposal?.source }, (params.content as string) || (params.title as string) || '');
        if (isKnowledgePageTooLong(text)) return { success: false, result: null, error: KNOWLEDGE_PAGE_TOO_LONG_ERROR };
        const [space] = await db
          .select()
          .from(spaces)
          .where(and(eq(spaces.org_id, orgId), eq(spaces.id, String(params.resolved_space_id ?? ''))))
          .limit(1);
        if (!space) return { success: false, result: null, error: `Space "${params.space_name}" not found` };

        // Map legacy 4-type knowledge to wiki's 7-type taxonomy.
        const legacyToWiki: Record<string, string> = {
          decision: 'decision',
          resource: 'resource',
          action_item: 'procedure',
          note: 'fact',
        };
        const wikiType = (legacyToWiki[params.type as string] || 'fact') as
          'concept' | 'entity' | 'decision' | 'resource' | 'procedure' | 'preference' | 'fact';

        const title = params.title as string;
        const baseSlug = title.toLowerCase()
          .replace(/[^a-z0-9\s-]/g, '')
          .replace(/\s+/g, '-')
          .replace(/-+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 80) || 'knowledge';

        const [existingSlug] = await db.select({ id: wikiPages.id })
          .from(wikiPages)
          .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.slug, baseSlug)))
          .limit(1);
        const slug = existingSlug ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug;

        const [entry] = await db
          .insert(wikiPages)
          .values({
            org_id: orgId,
            scope: 'space',
            space_id: space.id,
            user_id: userId,
            type: wikiType,
            title,
            slug,
            content: text,
            confidence: 1.0,
          })
          .returning();

        await db
          .update(agentActions)
          .set({
            result: { knowledge_id: entry!.id, title, space: space.name },
            before_state: null,
            after_state: { id: entry!.id, type: wikiType, title, space_id: space.id },
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'add_knowledge',
          entityType: 'knowledge',
          entityId: entry!.id,
          beforeState: null,
          afterState: { type: wikiType, title, space: space.name },
          metadata: { action_id: actionId },
        });

        return { success: true, result: { knowledge_id: entry!.id, title, space: space.name } };
      }

      case 'wiki_write':
        // A wiki write applies only to the page revision it was proposed against.
        return await executeWikiWriteAction({ actionId, params, orgId, userId, employeeId: agentEmployeeId });

      case 'comment_on_task': {
        // Task 3.4 — add a comment to a task.
        const taskId = await resolveTaskIdentifier(params.task_identifier, orgId);
        if (!taskId) return { success: false, result: null, error: 'Task not found' };

        const content = typeof params.content === 'string' ? params.content.trim() : '';
        if (!content) {
          return { success: false, result: null, error: 'Comment content is required' };
        }
        if (isTaskCommentTooLong(content)) return { success: false, result: null, error: TASK_COMMENT_TOO_LONG_ERROR };

        const [comment] = await db
          .insert(taskComments)
          .values({
            org_id: orgId,
            task_id: taskId,
            user_id: userId,
            content,
          })
          .returning();

        await db.insert(taskActivity).values({
          org_id: orgId,
          task_id: taskId,
          user_id: userId,
          action: 'commented',
          agent_action_id: actionId,
          acting_agent_employee_id: agentEmployeeId,
        });

        await db
          .update(agentActions)
          .set({
            result: { comment_id: comment!.id, task_id: taskId },
            before_state: null,
            after_state: { comment_id: comment!.id, content },
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        const io = getIO();
        if (io) {
          io.to(`org:${orgId}`).emit('task:updated', {
            id: taskId,
            changed_fields: ['comments'],
          });
        }

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'comment_on_task',
          entityType: 'task',
          entityId: taskId,
          beforeState: null,
          afterState: { comment_id: comment!.id },
          metadata: { action_id: actionId },
        });

        return { success: true, result: { comment_id: comment!.id, task_id: taskId } };
      }

      case 'set_due_date': {
        // Task 3.4 — set/clear task due_date.
        const taskId = await resolveTaskIdentifier(params.task_identifier, orgId);
        if (!taskId) return { success: false, result: null, error: 'Task not found' };

        const [existing] = await db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId)))
          .limit(1);
        if (!existing) return { success: false, result: null, error: 'Task not found' };

        const oldDue = existing.due_date;
        let newDue: Date | null = null;
        if (params.due_date) {
          const parsed = new Date(params.due_date);
          if (isNaN(parsed.getTime())) {
            return { success: false, result: null, error: `Invalid due_date: ${params.due_date}` };
          }
          newDue = parsed;
        }

        const [updated] = await db.update(tasks).set({ due_date: newDue })
          .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), writableTaskCondition()))
          .returning({ id: tasks.id });
        if (!updated) return { success: false, result: null, error: 'Task not found' };

        await db.insert(taskActivity).values({
          org_id: orgId,
          task_id: taskId,
          user_id: userId,
          action: 'field_changed',
          field: 'due_date',
          old_value: oldDue ? oldDue.toISOString() : null,
          new_value: newDue ? newDue.toISOString() : null,
          agent_action_id: actionId,
          acting_agent_employee_id: agentEmployeeId,
        });

        await db
          .update(agentActions)
          .set({
            result: { task_id: taskId, due_date: newDue },
            before_state: { due_date: oldDue },
            after_state: { due_date: newDue },
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        const io = getIO();
        if (io) {
          io.to(`org:${orgId}`).emit('task:updated', {
            id: taskId,
            due_date: newDue,
          });
        }

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'set_due_date',
          entityType: 'task',
          entityId: taskId,
          beforeState: { due_date: oldDue },
          afterState: { due_date: newDue },
          metadata: { action_id: actionId },
        });

        return { success: true, result: { task_id: taskId, due_date: newDue } };
      }

      case 'set_priority': {
        // Task 3.4 — change task priority (p0..p3).
        const taskId = await resolveTaskIdentifier(params.task_identifier, orgId);
        if (!taskId) return { success: false, result: null, error: 'Task not found' };

        const priority = params.priority;
        if (!isTaskPriority(priority)) {
          return { success: false, result: null, error: `Invalid priority: ${priority}` };
        }

        const [existing] = await db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId)))
          .limit(1);
        if (!existing) return { success: false, result: null, error: 'Task not found' };

        const oldPriority = existing.priority;
        const [updated] = await db.update(tasks).set({ priority })
          .where(and(eq(tasks.id, taskId), eq(tasks.org_id, orgId), writableTaskCondition()))
          .returning({ id: tasks.id });
        if (!updated) return { success: false, result: null, error: 'Task not found' };

        await db.insert(taskActivity).values({
          org_id: orgId,
          task_id: taskId,
          user_id: userId,
          action: 'priority_changed',
          field: 'priority',
          old_value: oldPriority,
          new_value: priority,
          agent_action_id: actionId,
          acting_agent_employee_id: agentEmployeeId,
        });

        await db
          .update(agentActions)
          .set({
            result: { task_id: taskId, priority },
            before_state: { priority: oldPriority },
            after_state: { priority },
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        const io = getIO();
        if (io) {
          io.to(`org:${orgId}`).emit('task:updated', {
            id: taskId,
            priority,
          });
        }

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'set_priority',
          entityType: 'task',
          entityId: taskId,
          beforeState: { priority: oldPriority },
          afterState: { priority },
          metadata: { action_id: actionId },
        });

        return { success: true, result: { task_id: taskId, old_priority: oldPriority, new_priority: priority } };
      }

      case 'add_label': {
        // Task 3.4 — attach a label to a task. Label is resolved by name in
        // this org; if it doesn't exist yet we create it with a default color.
        // For a guest, one on none of their tasks counts as not there.
        const taskId = await resolveTaskIdentifier(params.task_identifier, orgId);
        if (!taskId) return { success: false, result: null, error: 'Task not found' };

        const labelName = typeof params.label_name === 'string' ? params.label_name.trim() : '';
        if (!labelName) {
          return { success: false, result: null, error: 'label_name is required' };
        }

        let [label] = await db
          .select()
          .from(labels)
          .where(and(eq(labels.org_id, orgId), sql`lower(${labels.name}) = lower(${labelName})`, labelNamedSql(await peopleViewer(orgId, userId))))
          .orderBy(labels.created_at, labels.id)
          .limit(1);

        if (!label) {
          const color = typeof params.color === 'string' ? params.color : '#94a3b8';
          [label] = await db
            .insert(labels)
            .values({ org_id: orgId, name: labelName, color })
            .returning();
        }

        // A label that is on the task already stays (primary key: task_id, label_id).
        await db.insert(taskLabels).values({ task_id: taskId, label_id: label!.id }).onConflictDoNothing();

        await db.insert(taskActivity).values({
          org_id: orgId,
          task_id: taskId,
          user_id: userId,
          action: 'field_changed',
          field: 'label',
          new_value: label!.name,
          agent_action_id: actionId,
          acting_agent_employee_id: agentEmployeeId,
        });

        await db
          .update(agentActions)
          .set({
            result: { task_id: taskId, label_id: label!.id, label_name: label!.name },
            before_state: null,
            after_state: { label_id: label!.id, name: label!.name },
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        const io = getIO();
        if (io) {
          io.to(`org:${orgId}`).emit('task:updated', {
            id: taskId,
            label_added: { id: label!.id, name: label!.name, color: label!.color },
          });
        }

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'add_label',
          entityType: 'task',
          entityId: taskId,
          beforeState: null,
          afterState: { label_id: label!.id, name: label!.name },
          metadata: { action_id: actionId },
        });

        return {
          success: true,
          result: { task_id: taskId, label_id: label!.id, label_name: label!.name },
        };
      }

      case 'add_dependency': {
        // Task 3.6 — add a task_relationships row with cycle guard.
        const sourceId = await resolveTaskIdentifier(params.source_task_identifier, orgId);
        const targetId = await resolveTaskIdentifier(params.target_task_identifier, orgId);
        if (!sourceId) return { success: false, result: null, error: 'Source task not found' };
        if (!targetId) return { success: false, result: null, error: 'Target task not found' };
        if (sourceId === targetId) {
          return { success: false, result: null, error: 'Cannot create dependency to self' };
        }

        const type = params.type;
        if (!['blocks', 'blocked_by', 'relates_to', 'duplicates'].includes(type)) {
          return { success: false, result: null, error: `Invalid type: ${type}` };
        }

        // Normalize blocked_by -> blocks by flipping direction.
        let srcId = sourceId;
        let tgtId = targetId;
        let normalizedType: 'blocks' | 'blocked_by' | 'relates_to' | 'duplicates' = type;
        if (type === 'blocked_by') {
          srcId = targetId;
          tgtId = sourceId;
          normalizedType = 'blocks';
        }

        // Cycle guard applies only to blocks edges (orderings).
        if (normalizedType === 'blocks') {
          const cycle = await detectBlocksCycle(srcId, tgtId, orgId);
          if (cycle) {
            return {
              success: false,
              result: null,
              error: 'Would create a circular dependency (cycle detected)',
            };
          }
        }

        const rel = await addTaskLink({ source_task_id: srcId, target_task_id: tgtId, type: normalizedType });
        if (!rel) return { success: false, result: null, error: 'Dependency already exists' };

        await db
          .update(agentActions)
          .set({
            result: { relationship_id: rel.id, source_task_id: srcId, target_task_id: tgtId, type: normalizedType },
            before_state: null,
            after_state: { id: rel.id, source_task_id: srcId, target_task_id: tgtId, type: normalizedType },
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        await tellLinkChanged(orgId, { source_task_id: srcId, target_task_id: tgtId, type: normalizedType }, 'dependency_added');

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'add_dependency',
          entityType: 'task',
          entityId: srcId,
          beforeState: null,
          afterState: { target: tgtId, type: normalizedType },
          metadata: { action_id: actionId },
        });

        return {
          success: true,
          result: { relationship_id: rel.id, source_task_id: srcId, target_task_id: tgtId, type: normalizedType },
        };
      }

      case 'remove_dependency': {
        // Task 3.6 — delete a task_relationships row (no cycle check needed).
        const sourceId = await resolveTaskIdentifier(params.source_task_identifier, orgId);
        const targetId = await resolveTaskIdentifier(params.target_task_identifier, orgId);
        if (!sourceId) return { success: false, result: null, error: 'Source task not found' };
        if (!targetId) return { success: false, result: null, error: 'Target task not found' };

        const type = params.type;
        if (!['blocks', 'blocked_by', 'relates_to', 'duplicates'].includes(type)) {
          return { success: false, result: null, error: `Invalid type: ${type}` };
        }

        let srcId = sourceId;
        let tgtId = targetId;
        let normalizedType: 'blocks' | 'blocked_by' | 'relates_to' | 'duplicates' = type;
        if (type === 'blocked_by') {
          srcId = targetId;
          tgtId = sourceId;
          normalizedType = 'blocks';
        }

        const deleted = await db
          .delete(taskRelationships)
          .where(
            and(
              eq(taskRelationships.source_task_id, srcId),
              eq(taskRelationships.target_task_id, tgtId),
              eq(taskRelationships.type, normalizedType),
            ),
          )
          .returning();

        if (deleted.length === 0) {
          return { success: false, result: null, error: 'Dependency not found' };
        }

        await db
          .update(agentActions)
          .set({
            result: { source_task_id: srcId, target_task_id: tgtId, type: normalizedType, removed: true },
            before_state: { source_task_id: srcId, target_task_id: tgtId, type: normalizedType },
            after_state: null,
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        await tellLinkChanged(orgId, { source_task_id: srcId, target_task_id: tgtId, type: normalizedType }, 'dependency_removed');

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'remove_dependency',
          entityType: 'task',
          entityId: srcId,
          beforeState: { target: tgtId, type: normalizedType },
          afterState: null,
          metadata: { action_id: actionId },
        });

        return {
          success: true,
          result: { source_task_id: srcId, target_task_id: tgtId, type: normalizedType, removed: true },
        };
      }

      case 'create_reminder': {
        // Block 0.5 — insert a reminder row, enqueue a durable scheduled
        // job that fires a notification at remind_at. Handler is idempotent
        // and the Postgres queue persists across restarts.
        const content =
          typeof params.content === 'string' ? params.content.trim() : '';
        const remindAtRaw = params.remind_at;
        if (!content) {
          return { success: false, result: null, error: 'content is required' };
        }
        if (typeof remindAtRaw !== 'string' || !remindAtRaw) {
          return { success: false, result: null, error: 'remind_at is required (ISO datetime)' };
        }
        const remindAt = new Date(remindAtRaw);
        if (isNaN(remindAt.getTime()) || remindAt.getTime() <= Date.now()) {
          return {
            success: false,
            result: null,
            error: 'remind_at must be a valid future ISO datetime',
          };
        }

        const inserted = await db.transaction(async (tx) => {
          await assertScheduleRoom(tx, orgId, 'reminders');
          const [created] = await tx
            .insert(reminders)
            .values({
              org_id: orgId,
              user_id: userId,
              message: content,
              remind_at: remindAt,
            })
            .returning();

          if (!created) throw new Error('Failed to create reminder');

          await enqueue(
            QUEUE_NAMES.SCHEDULED_JOBS,
            'reminder-fire',
            { reminderId: created.id },
            {
              delay: Math.max(0, remindAt.getTime() - Date.now()),
              orgId,
              dedupeKey: `reminder:${created.id}`,
              executor: tx,
            },
          );

          return created;
        });

        await db
          .update(agentActions)
          .set({
            result: { reminder_id: inserted.id, fire_at: remindAt.toISOString() },
            before_state: null,
            after_state: { reminder_id: inserted.id, content, fire_at: remindAt.toISOString() },
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'create_reminder',
          entityType: 'reminder',
          entityId: inserted.id,
          beforeState: null,
          afterState: { content, fire_at: remindAt.toISOString() },
          metadata: { action_id: actionId },
        });

        return {
          success: true,
          result: {
            reminder_id: inserted.id,
            fire_at: remindAt.toISOString(),
          },
        };
      }

      case APP_REMINDER_ACTION: {
        return await saveApprovedAppReminder(actionId, params, orgId, options?.approvedByUserId);
      }

      case 'link_decision_to_tasks': {
        // Block 2.6 — create cross-reference edges decision→task.
        const decisionId = typeof params.decision_id === 'string' ? params.decision_id : '';
        const taskIds = Array.isArray(params.task_ids) ? params.task_ids.filter((x: any) => typeof x === 'string') : [];
        const context = typeof params.context === 'string' ? params.context : null;
        if (!decisionId) return { success: false, result: null, error: 'decision_id is required' };
        if (taskIds.length === 0) return { success: false, result: null, error: 'task_ids must be a non-empty array' };

        const [decision] = await db
          .select({ id: wikiPages.id })
          .from(wikiPages)
          .where(and(
            eq(wikiPages.id, decisionId),
            eq(wikiPages.org_id, orgId),
            eq(wikiPages.type, 'decision'),
            eq(wikiPages.is_deleted, false),
          ))
          .limit(1);
        if (!decision) return { success: false, result: null, error: 'Decision not found' };

        // Filter taskIds to ones that exist in this org
        const { inArray } = await import('drizzle-orm');
        const validTasks = await db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(inArray(tasks.id, taskIds), eq(tasks.org_id, orgId), writableTaskCondition()));
        const requesterVisible = new Set<string>(
          Array.isArray(params.requester_visible_task_ids) ? params.requester_visible_task_ids : [],
        );
        const validTaskIdSet = new Set(validTasks.map((t) => t.id).filter((id) => requesterVisible.has(id)));

        const linked: string[] = [];
        for (const taskId of taskIds) {
          if (!validTaskIdSet.has(taskId)) continue;
          // Skip duplicates silently.
          const [existing] = await db
            .select({ id: crossReferences.id })
            .from(crossReferences)
            .where(and(
              eq(crossReferences.org_id, orgId),
              eq(crossReferences.source_type, 'decision'),
              eq(crossReferences.source_id, decisionId),
              eq(crossReferences.target_type, 'task'),
              eq(crossReferences.target_id, taskId),
            ))
            .limit(1);
          if (existing) { linked.push(taskId); continue; }
          await db.insert(crossReferences).values({
            org_id: orgId,
            source_type: 'decision',
            source_id: decisionId,
            target_type: 'task',
            target_id: taskId,
            context,
            created_by: userId,
          });
          linked.push(taskId);
        }

        await db
          .update(agentActions)
          .set({
            result: { decision_id: decisionId, linked_task_ids: linked } as any,
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        return {
          success: true,
          result: {
            decision_id: decisionId,
            linked_task_ids: linked,
            skipped: taskIds.filter((t: string) => !validTaskIdSet.has(t)),
          },
        };
      }

      case 'mark_decision_implemented': {
        // Block 2.6 — flag a wiki decision page as implemented via tag.
        // The legacy `decisions.implemented_at` column was retired with the
        // table drop (2026-05-12); we use the `implemented` tag + updated_at
        // as the durable record.
        const decisionId = typeof params.decision_id === 'string' ? params.decision_id : '';
        if (!decisionId) return { success: false, result: null, error: 'decision_id is required' };

        const [decision] = await db
          .select({ id: wikiPages.id, tags: wikiPages.tags, updated_at: wikiPages.updated_at, scope: wikiPages.scope })
          .from(wikiPages)
          .where(and(
            eq(wikiPages.id, decisionId),
            eq(wikiPages.org_id, orgId),
            eq(wikiPages.type, 'decision'),
            eq(wikiPages.is_deleted, false),
          ))
          .limit(1);
        if (!decision) return { success: false, result: null, error: 'Decision not found' };
        // W2-AI-001: a guest's request never writes team-wide (org) memory.
        if (decision.scope === 'org' && await isGuestMember(orgId, userId)) {
          return { success: false, result: { code: GUEST_ORG_MEMORY_CODE }, error: GUEST_ORG_MEMORY_ERROR };
        }

        const currentTags: string[] = decision.tags ?? [];
        if (currentTags.includes('implemented')) {
          const result = { decision_id: decisionId, implemented_at: decision.updated_at, already_implemented: true };
          await db.update(agentActions).set({ result, executed_at: new Date() }).where(eq(agentActions.id, actionId));
          return { success: true, result };
        }

        const now = new Date();
        await db
          .update(wikiPages)
          .set({ tags: [...currentTags, 'implemented'], updated_at: now })
          .where(eq(wikiPages.id, decisionId));

        await db
          .update(agentActions)
          .set({
            result: { decision_id: decisionId, implemented_at: now } as any,
            executed_at: now,
          })
          .where(eq(agentActions.id, actionId));

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'mark_decision_implemented',
          entityType: 'decision',
          entityId: decisionId,
          beforeState: null,
          afterState: { implemented_at: now.toISOString() } as any,
          metadata: { action_id: actionId },
        });

        return { success: true, result: { decision_id: decisionId, implemented_at: now } };
      }

      case 'read_canvas': {
        // Block 2.3 — read a space's shared canvas by space_name: its document
        // since the notes move (F15, lib/legacy-notes.ts), as the caller can
        // open it, content in Markdown.
        const spaceName = typeof params.space_name === 'string' ? params.space_name : '';
        if (!spaceName.trim()) return { success: false, result: null, error: 'space_name is required' };

        // B06: a canvas is readable only by members of its room (same rule as
        // GET /api/spaces/:id/canvas). The live dispatcher is executeToolCall;
        // both resolve the room through the one literal, unambiguous resolver.
        const resolvedRoom = await resolveReadableRoom({ orgId, userId, name: spaceName, includePublic: false });
        if (!resolvedRoom.room) {
          return {
            success: false,
            result: null,
            error: resolvedRoom.code === 'SPACE_AMBIGUOUS'
              ? `Space "${spaceName}" is ambiguous; choose a room from list_spaces.`
              : `Space "${spaceName}" not found`,
          };
        }
        const space = resolvedRoom.room;
        const canvas = await readCanvasDocument(orgId, userId, space.id);
        if (!canvas) {
          return { success: true, result: { space: space.name, canvas: null, exists: false } };
        }
        return { success: true, result: { space: space.name, canvas, exists: true } };
      }

      // write_canvas has no case: it is retired (CONN-A1), refused at the top
      // of executeAction before anything is read.

      case 'post_thread_reply': {
        // Block 2.2 — reply to an existing message in its thread.
        const parentId = typeof params.parent_message_id === 'string' ? params.parent_message_id : '';
        const content = typeof params.content === 'string' ? params.content.trim() : '';
        if (!parentId) return { success: false, result: null, error: 'parent_message_id is required' };
        if (!content) return { success: false, result: null, error: 'content is required' };

        const [parent] = await db
          .select({ id: messages.id, space_id: messages.space_id, org_id: messages.org_id })
          .from(messages)
          .where(and(eq(messages.id, parentId), eq(messages.org_id, orgId), eq(messages.is_deleted, false)))
          .limit(1);
        if (!parent) {
          return { success: false, result: null, error: 'Parent message not found in this org' };
        }

        // The reply goes in the thread that message is in.
        const rootId = await threadRootId(parent.id, orgId);

        // Phase 6 — reply-storm guard.
        const storm = await checkReplyStorm(userId, rootId);
        if (storm.tripped) {
          return {
            success: false,
            result: null,
            error: `STORM_DETECTED: agent exceeded ${STORM_THRESHOLD} replies in this thread within the rate-limit window; backing off`,
          };
        }

        const [msg] = await db.transaction(async (tx) => !(await holdSeat(tx, parent.space_id, userId)) ? [] : tx
          .insert(messages)
          .values({
            org_id: orgId,
            space_id: parent.space_id,
            user_id: userId,
            content,
            parent_id: rootId,
          })
          .returning());
        if (!msg) return { success: false, result: null, error: 'Parent message not found in this org' };

        await db
          .update(agentActions)
          .set({
            result: { message_id: msg!.id, parent_id: rootId, space_id: parent.space_id } as any,
            after_state: { message_id: msg!.id, parent_id: rootId, content } as any,
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        const io = getIO();
        if (io) {
          await emitCurrentMessageToSpaceViewers(io, parent.space_id, 'message:new', {
            ...msg,
            user_name: DEFTY_NAME,
            user_avatar: null,
          });
        }

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'post_thread_reply',
          entityType: 'message',
          entityId: msg!.id,
          beforeState: null,
          afterState: { message_id: msg!.id, parent_id: rootId, space_id: parent.space_id } as any,
          metadata: { action_id: actionId },
        });

        return { success: true, result: { message_id: msg!.id, parent_id: rootId } };
      }

      case 'search_notes': {
        // Block 2.1 — search the notes the user may see: documents since the
        // notes move (F15), as the access check lets them open them.
        const query = typeof params.query === 'string' ? params.query.trim() : '';
        const scope = ['mine', 'org', 'all'].includes(params.scope) ? params.scope : 'all';
        const limit = Math.min(Math.max(Number(params.limit) || 10, 1), 50);
        if (!query) {
          return { success: false, result: null, error: 'query is required' };
        }
        const rows = await searchNoteDocuments({ orgId, userId, query: query.slice(0, 200), scope, limit });
        return { success: true, result: { notes: rows, count: rows.length } };
      }

      case 'read_note': {
        const noteId = typeof params.note_id === 'string' ? params.note_id : '';
        if (!noteId) return { success: false, result: null, error: 'note_id is required' };
        const row = await readNoteDocument(orgId, userId, noteId);
        if (!row) {
          return { success: false, result: null, error: 'Note not found or not visible to caller' };
        }
        return {
          success: true,
          result: {
            id: row.id,
            document_id: row.id,
            title: row.title,
            content: row.content,
            content_format: row.content_format,
            updated_at: row.updated_at,
            url: row.url,
          },
        };
      }

      case 'create_note': {
        logDeprecatedNoteTool('create_note');
        // A document since the notes move (F15, lib/legacy-notes.ts): in the
        // creator's My drive, shared with the space (can view) for a space
        // note, or in Shared notes for an org note, as the move places notes.
        // The creator is the person who asked (Defty) or the agent itself.
        const title = typeof params.title === 'string' ? params.title.trim() : '';
        const content = typeof params.content === 'string' ? params.content : '';
        const visibility = ['private', 'org', 'space'].includes(params.visibility)
          ? params.visibility
          : 'private';
        const spaceId =
          typeof params.visibility_space_id === 'string' ? params.visibility_space_id : null;
        if (!title) {
          return { success: false, result: null, error: 'title is required' };
        }
        if (visibility === 'org') {
          const membership = await getActiveOrgMembership(orgId, userId);
          if (!membership || membership.role === 'guest') {
            return { success: false, result: { code: 'FORBIDDEN' }, error: 'Guests cannot create organization-wide notes.' };
          }
        }
        if (visibility === 'space' && !spaceId) {
          return { success: false, result: null, error: 'visibility_space_id is required when visibility=space' };
        }

        let document;
        try {
          document = await createNoteDocument({ orgId, userId, title, json: noteContentJson(content), visibility, spaceId });
        } catch (error) {
          const refusal = noteToolError(error);
          if (refusal) return { success: false, result: null, error: refusal };
          throw error;
        }

        // M7 fix round 5: references only. The title was draft text; the
        // document is named by its id, and each reader reads its title
        // through their own access to it (rule C4).
        await db
          .update(agentActions)
          .set({
            result: { note_id: document.id, document_id: document.id, url: `/d/${document.id}` } as any,
            after_state: { document_id: document.id, visibility } as any,
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));
        // The content is the document's now: history and run details keep no copy (B-I1).
        await omitExecutedToolContent({ orgId, actionId, documentId: document.id, content: params.content });

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'create_note',
          entityType: 'document',
          entityId: document.id,
          beforeState: null,
          afterState: { visibility } as any,
          metadata: { action_id: actionId },
        });

        return { success: true, result: { note_id: document.id, document_id: document.id, url: `/d/${document.id}` } };
      }

      case 'note_to_wiki': {
        // Until H3 ("Use in Knowledge"): a copy of the document's Markdown as
        // a workspace wiki page, for a document the caller may publish
        // (promotableDocumentSql, lib/legacy-notes.ts).
        // W2-AI-001: note_to_wiki always writes an org page; never for a guest's request.
        if (await isGuestMember(orgId, userId)) {
          return { success: false, result: { code: GUEST_ORG_MEMORY_CODE }, error: GUEST_ORG_MEMORY_ERROR };
        }
        const noteId = typeof params.note_id === 'string' ? params.note_id : '';
        const pageType = ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'].includes(
          params.type,
        )
          ? params.type
          : 'fact';
        if (!noteId) return { success: false, result: null, error: 'note_id is required' };

        // Checked now, as the requester, whenever the card was stored: a card
        // from before the rule was narrowed follows today's rule.
        const note = await promotableNoteDocument(orgId, userId, noteId);
        if (!note) {
          return { success: false, result: null, error: NOTE_TO_WIKI_REFUSAL };
        }
        // And only under an approval: the requester's own, or one given in
        // their place by a reviewer who can open the document themselves,
        // checked now. The same answer, so it tells nothing more.
        if (!(await noteToWikiApprovedBy(orgId, userId, options?.approvedByUserId, note.id))) {
          return { success: false, result: null, error: NOTE_TO_WIKI_REFUSAL };
        }

        if (isKnowledgePageTooLong(note.markdown)) return { success: false, result: null, error: KNOWLEDGE_PAGE_TOO_LONG_ERROR };

        // Build a unique slug from the title.
        const baseSlug = note.title.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 60) || 'untitled-note';
        let slug = baseSlug;
        let suffix = 1;
        // Collision loop (bounded)
        while (suffix < 50) {
          const [collision] = await db
            .select({ id: wikiPages.id })
            .from(wikiPages)
            .where(and(eq(wikiPages.org_id, orgId), eq(wikiPages.slug, slug)))
            .limit(1);
          if (!collision) break;
          suffix += 1;
          slug = `${baseSlug}-${suffix}`;
        }

        const [page] = await db
          .insert(wikiPages)
          .values({
            org_id: orgId,
            scope: 'org',
            user_id: userId,
            type: pageType as any,
            title: note.title,
            slug,
            content: note.markdown,
            confidence: 0.8,
          })
          .returning();

        await db
          .update(agentActions)
          .set({
            result: { wiki_page_id: page!.id, slug: page!.slug } as any,
            after_state: { wiki_page_id: page!.id, source_document_id: note.id } as any,
            executed_at: new Date(),
          })
          .where(eq(agentActions.id, actionId));

        await logAuditEvent({
          orgId,
          actorType: 'agent',
          actorId: userId,
          action: 'note_to_wiki',
          entityType: 'wiki_page',
          entityId: page!.id,
          beforeState: null,
          afterState: { title: note.title, slug, source_document_id: note.id } as any,
          metadata: { action_id: actionId },
        });

        return { success: true, result: { wiki_page_id: page!.id, slug: page!.slug, title: page!.title } };
      }

      default:
        return { success: false, result: null, error: `Unknown action: ${action}` };
    }
  } catch (err) {
    const msg = clientSafeErrorMessage(err, `agent action ${action}`);
    const partialBulkResult = err instanceof ModuleRecordBulkCreateError ? err.progress : null;
    if (isModuleWriteAction(action)) {
      await terminalizeModuleActionFailure({
        actionId,
        action,
        actionParams: params,
        orgId,
        userId,
        ...(agentEmployeeId ? { agentEmployeeId } : {}),
        error: msg,
      });
    } else if (isModuleTaskLinkWriteAction(action)) {
      await terminalizeModuleTaskLinkActionFailure(
        actionId,
        action,
        params,
        orgId,
        userId,
        agentEmployeeId ?? undefined,
        msg,
      );
    } else if (isModuleRecordBulkCreateAction(action)) {
      await db.update(agentActions).set({
        result: partialBulkResult,
        after_state: partialBulkResult,
        error: msg,
        params: terminalModuleBulkCreateParams(
          params,
          orgId,
          userId,
          agentEmployeeId ?? undefined,
          options?.trustedHumanMcpPrincipal ? humanMcpPrincipal(params) : null,
        ),
        executed_at: new Date(),
      }).where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId)));
    } else {
      await db.update(agentActions).set({ error: msg }).where(eq(agentActions.id, actionId));
    }
    return { success: false, result: partialBulkResult, error: msg };
  }
}

/**
 * Create an action record and execute it immediately (for auto-approved actions).
 * Unlike executeAction(), this creates the agentActions row as already approved.
 */
type ExecuteActionDirectOptions = {
  channelEventId?: string;
  runtimeRequestKey?: string;
  agentEmployeeId?: string;
  source?: string;
  mcpConnectionId?: string;
  planId?: string;
  planStepId?: string;
  messageId?: string;
  toolUseId?: string;
  /** Internal authenticated-adapter provenance, never accepted from action input. */
  humanMcpClientId?: string;
  /** Internal plan rail that can only add a human checkpoint. */
  forceApproval?: boolean;
  /** The chat exception's direct edit only (M7): edit_document's operations (never stored in params) and its recheck. */
  documentEdit?: DirectDocumentEdit;
};

type ExecuteActionDirectResult = {
  actionId: string;
  success: boolean;
  result: any;
  error?: string;
  requiresApproval?: boolean;
  approvalTier?: 'auto' | 'quick' | 'full';
  isRetry?: boolean;
};

/** Queue a reviewed batch on behalf of a personal MCP principal. The stored
 * metadata contains a bounded client identifier only; execution resolves the
 * member again and rebuilds a human actor instead of impersonating Defty. */
export async function proposeHumanModuleBulkCreate(params: {
  input: Record<string, unknown>;
  orgId: string;
  userId: string;
  clientId: string;
}): Promise<ExecuteActionDirectResult> {
  return executeActionDirect(
    MODULE_RECORD_BULK_CREATE_ACTION,
    params.input,
    params.orgId,
    params.userId,
    null,
    'full',
    { source: 'mcp', humanMcpClientId: params.clientId.slice(0, 256) },
  );
}

export async function executeActionDirect(
  action: string,
  params: Record<string, any>,
  orgId: string,
  userId: string,
  conversationId: string | null,
  approvalTier: 'auto' | 'quick' | 'full',
  options?: ExecuteActionDirectOptions,
): Promise<ExecuteActionDirectResult> {
  // write_canvas is retired (CONN-A1): refused before anything is read and
  // before an agent_actions row is written, as the other pre-insert refusals are.
  if (action === 'write_canvas') throw new Error(WRITE_CANVAS_RETIRED_ERROR);
  if (isModuleRecordBulkCreateAction(action)) {
    // Native model/action parameters cannot select a human authority. The
    // authenticated personal-MCP adapter is the only caller that can attach
    // the persisted marker through this internal execution option.
    params = stripHumanMcpPrincipal(params);
    if (
      options?.source === 'mcp'
      && !options.agentEmployeeId
      && typeof options.humanMcpClientId === 'string'
      && options.humanMcpClientId.trim()
    ) {
      params = {
        ...params,
        [HUMAN_MCP_PRINCIPAL_KEY]: {
          kind: 'human_mcp_v1',
          client_id: options.humanMcpClientId.slice(0, 256),
        },
      };
    }
  }
  if (isModuleTaskLinkWriteAction(action)) {
    params = normalizeAgentModuleTaskLinkParams(action, params) as Record<string, any>;
  }
  if (
    (isModuleWriteAction(action) || isModuleTaskLinkWriteAction(action) || isModuleRecordBulkCreateAction(action))
    && typeof params.idempotency_key === 'string'
  ) {
    const principal = humanMcpPrincipal(params);
    const lockDigest = isModuleRecordBulkCreateAction(action)
      ? moduleBulkCreateActionIdempotencyDigest({
        orgId, userId,
        ...(options?.agentEmployeeId ? { agentEmployeeId: options.agentEmployeeId } : {}),
        ...(principal ? { clientId: principal.client_id } : {}),
        idempotencyKey: params.idempotency_key,
      })
      : moduleIdempotencyDigest(
        agentModuleDigestActor(orgId, userId, options?.agentEmployeeId),
        params.idempotency_key,
      );
    return withDbAdvisoryLock(
      agentModuleExecutionLockKey(orgId, action, lockDigest),
      () => executeActionDirectLocked(
        action,
        params,
        orgId,
        userId,
        conversationId,
        approvalTier,
        options,
      ),
    );
  }
  return executeActionDirectLocked(
    action,
    params,
    orgId,
    userId,
    conversationId,
    approvalTier,
    options,
  );
}

async function executeActionDirectLocked(
  action: string,
  params: Record<string, any>,
  orgId: string,
  userId: string,
  conversationId: string | null,
  approvalTier: 'auto' | 'quick' | 'full',
  options?: ExecuteActionDirectOptions,
): Promise<ExecuteActionDirectResult> {
  // This is the common safety net for every direct execution path (streaming,
  // background runner, plans, and MCP). Invalid/disabled module writes must not
  // create even a pending agent_actions row containing record values.
  const humanPrincipal = humanMcpPrincipal(params);
  // An edit_document action stores only { document_id, summary, suggestion_id? } (M7, rule C4).
  if (action === DOCUMENT_EDIT_ACTION) params = documentEditActionParams(params);
  // A comment_on_document action stores { document_id, block_id?, comment_id }
  // (S1, rule C4): its thread is checked now and stored hidden with the action.
  // A refusal (a CommentRefusal: fixed text) is thrown before any row is written.
  let pendingComment: PendingAgentComment | null = null;
  if (action === COMMENT_ON_DOCUMENT_ACTION) {
    // An MCP request's key (fix round 1) goes on the thread too: a second thread for it fails as a unique violation.
    pendingComment = await preparePendingComment({
      orgId, askerId: userId, agentEmployeeId: options?.agentEmployeeId ?? null, params, requestKey: options?.runtimeRequestKey ?? null,
    });
    params = agentCommentActionParams(pendingComment);
  }
  params = normalizeAgentModuleActionParams(action, params) as Record<string, any>;
  params = normalizeAgentModuleBulkCreateParams(action, params) as Record<string, any>;
  params = normalizeAgentModuleTaskLinkParams(action, params) as Record<string, any>;
  if (humanPrincipal) params = { ...params, [HUMAN_MCP_PRINCIPAL_KEY]: humanPrincipal };
  // Whoever calls, and with whatever words: stored without the sentence of the
  // card and the app's name, its approval could never be carried out.
  if (action === APP_REMINDER_ACTION) params = await prepareAppReminderProposal(params, { orgId, userId, agentEmployeeId: options?.agentEmployeeId });

  const referenceError = await validateNativeAgentMentionWrite(action, params, orgId, userId, options?.agentEmployeeId);
  if (referenceError) throw new Error(referenceError);

  const taskScopeError = await employeeTaskWriteScopeError(
    action,
    params,
    orgId,
    options?.agentEmployeeId ?? null,
    userId,
  );
  if (taskScopeError) throw new Error(taskScopeError);
  await prepareCreateTaskRecordLink(action, params, orgId, userId, options?.agentEmployeeId);
  // A plan shows its steps in words only, so nobody could see which project was found.
  if (options?.source === 'plan' && action === 'create_task' && !params.resolved_project_id) throw new Error(PLAN_TASK_NEEDS_PROJECT);

  let effectiveApprovalTier = approvalTier;
  let effectiveMcpConnectionId = options?.mcpConnectionId;
  let requiresFreshApproval = options?.forceApproval === true;
  let executionBlockedError: string | null = null;

  // Re-resolve outbound MCP policy immediately before an auto/direct write.
  // Discovery can precede execution by an entire model turn (or by a saved
  // plan), so a connection owner may have raised the tier in the meantime.
  // In that race, persist a pending action at the stricter current tier and
  // do not execute it under the stale, weaker decision.
  let liveAnnotations: ToolAnnotations = null;
  if (action.startsWith('mcp__')) {
    const currentTool = (await getMCPToolsForAgent(orgId, options?.agentEmployeeId))
      .find((tool) => tool.name === action);
    if (!currentTool) {
      effectiveApprovalTier = 'full';
      executionBlockedError = `MCP tool '${action}' is unavailable, disabled, or could not be classified safely`;
    } else {
      const tierRank = { auto: 0, quick: 1, full: 2 } as const;
      effectiveMcpConnectionId = currentTool.connectionId;
      if (isDestructiveAction(action, params, currentTool.annotations)) { requiresFreshApproval = true; liveAnnotations = currentTool.annotations; }
      if (tierRank[currentTool.approvalTierMapped] > tierRank[approvalTier]) {
        effectiveApprovalTier = currentTool.approvalTierMapped;
        requiresFreshApproval = true;
      }
    }
  }

  if (options?.agentEmployeeId && options.source !== 'plan') {
    const employeePolicy = await getActiveAgentToolPolicy(orgId, options.agentEmployeeId);
    if (
      !employeePolicy
      || !shouldAutoExecute(action, employeePolicy.trustLevel, params, effectiveApprovalTier)
    ) {
      effectiveApprovalTier = employeePolicy ? effectiveApprovalTier : 'full';
      requiresFreshApproval = true;
    }
  }
  // note_to_wiki publishes to the whole workspace, so it never runs here,
  // whoever calls and whatever they decided: it is stored as a full-review
  // card for its requester and nothing is published (always-ask,
  // lib/agent-approval.ts). The callers gate it too; this holds for any new one.
  // The same for a reminder of an app, which only an owner or admin decides.
  if (action === NOTE_TO_WIKI_ACTION || action === APP_REMINDER_ACTION) requiresFreshApproval = true;
  // An agent's comment that a guest would read waits for a person, as its edit
  // there does (document-edit-landing.ts, rule 4a). publishAgentComment asks again.
  if (pendingComment && await guestCanOpenDocument(orgId, pendingComment.documentId)) requiresFreshApproval = true;
  if (requiresFreshApproval) effectiveApprovalTier = mandatoryApprovalTier(action, effectiveApprovalTier, params, liveAnnotations);

  const actionValues = {
    org_id: orgId,
    user_id: userId,
    conversation_id: conversationId,
    action,
    params,
    approval_tier: effectiveApprovalTier,
    ...(requiresFreshApproval && liveAnnotations ? { before_state: HELD_AS_DESTRUCTIVE } : {}),
    approval_status: requiresFreshApproval ? 'pending' as const : 'approved' as const,
    approved_at: requiresFreshApproval ? null : new Date(),
    ...(options?.agentEmployeeId ? { agent_employee_id: options.agentEmployeeId } : {}),
    ...(options?.source ? { source: options.source } : {}),
    ...(effectiveMcpConnectionId ? { mcp_connection_id: effectiveMcpConnectionId } : {}),
    ...(options?.planId ? { plan_id: options.planId } : {}),
    ...(options?.planStepId ? { plan_step_id: options.planStepId } : {}),
    ...(options?.messageId ? { message_id: options.messageId } : {}),
    ...(options?.toolUseId ? { tool_use_id: options.toolUseId } : {}),
    ...(options?.channelEventId ? { channel_event_id: options.channelEventId } : {}),
    ...(options?.runtimeRequestKey ? { runtime_request_key: options.runtimeRequestKey } : {}),
  };

  let actionRecord: typeof agentActions.$inferSelect;
  let reusedModuleAction = false;
  let reusedModuleTaskLinkAction = false;
  let reusedModuleBulkCreateAction = false;
  let retryModuleBulkCreateAction = false;
  if (isModuleWriteAction(action)) {
    const claimed = await claimModuleAgentAction({
      action,
      input: params,
      orgId,
      userId,
      ...(options?.agentEmployeeId ? { agentEmployeeId: options.agentEmployeeId } : {}),
      values: actionValues,
    });
    actionRecord = claimed.action;
    reusedModuleAction = claimed.reused;
  } else if (isModuleTaskLinkWriteAction(action)) {
    const claimed = await claimModuleTaskLinkAgentAction({
      action,
      input: params,
      orgId,
      userId,
      ...(options?.agentEmployeeId ? { agentEmployeeId: options.agentEmployeeId } : {}),
      values: actionValues,
    });
    actionRecord = claimed.action;
    reusedModuleTaskLinkAction = claimed.reused;
  } else if (isModuleRecordBulkCreateAction(action)) {
    const claimed = await claimModuleBulkCreateAgentAction({
      input: params, orgId, userId,
      ...(options?.agentEmployeeId ? { agentEmployeeId: options.agentEmployeeId } : {}),
      values: actionValues,
    });
    actionRecord = claimed.action;
    reusedModuleBulkCreateAction = claimed.reused;
    retryModuleBulkCreateAction = claimed.retry === true;
  } else if (pendingComment || (action === CREATE_DOCUMENT_ACTION && options?.agentEmployeeId)) {
    const comment = pendingComment;
    actionRecord = await db.transaction(async (tx) => {
      if (options?.agentEmployeeId) {
        // A stop that committed while preparing the document leaves no approval or hidden comment.
        const [agent] = await tx.select({ stopped: agentEmployees.unhealthy, reason: agentEmployees.unhealthy_reason,
          runtime: agentEmployees.runtime_kind }).from(agentEmployees)
          .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, options.agentEmployeeId))).limit(1).for('share');
        if (agent?.stopped && agent.runtime !== 'defty_system') throw new DocumentWriteStopped(stoppedAgentMessage(agent.reason));
      }
      const [inserted] = await tx.insert(agentActions).values(actionValues).returning();
      if (!inserted) throw new Error('Failed to create action log');
      if (comment) await storePendingCommentInTx(tx, orgId, inserted.id, comment);
      return inserted;
    });
  } else if (action === APP_REMINDER_ACTION) {
    actionRecord = await db.transaction(async (tx) => {
      await holdReminderApp(tx, String(params.module_id), { orgId, userId, agentEmployeeId: options?.agentEmployeeId });
      const [inserted] = await tx.insert(agentActions).values(actionValues).returning();
      if (!inserted) throw new Error('Failed to create action log');
      return inserted;
    });
  } else {
    const [inserted] = await db.insert(agentActions).values({ ...actionValues, ...await wikiProposalTargetValues(action, params, orgId, userId, db, options?.source === 'mcp_api' ? options.agentEmployeeId : null) }).returning();
    if (!inserted) throw new Error('Failed to create action log');
    actionRecord = inserted;
  }

  const reusedGovernedAction = reusedModuleAction
    || reusedModuleTaskLinkAction
    || reusedModuleBulkCreateAction;
  // A plan step, a forced approval, or a reuse of a plan step's action must
  // match its plan and step: another context never takes over (or reads the
  // result of) an action bound to a plan whose rooms it may not have (DFX3).
  if (
    (options?.forceApproval || options?.planId || actionRecord.plan_id)
    && reusedGovernedAction
    && (
      !options?.planId
      || !options.planStepId
      || actionRecord.plan_id !== options.planId
      || actionRecord.plan_step_id !== options.planStepId
    )
  ) {
    throw new Error('Idempotency key is already bound to a different approval context');
  }

  if (isModuleWriteAction(action) && actionRecord.approval_status === 'pending') {
    const error = reusedModuleAction
      ? actionRecord.error ?? 'Action already requires human approval'
      : `Approval policy changed to '${actionRecord.approval_tier}'; action queued for fresh review`;
    if (!reusedModuleAction) {
      await db
        .update(agentActions)
        .set({ error })
        .where(and(eq(agentActions.id, actionRecord.id), eq(agentActions.org_id, orgId)));
      try {
        const { syncApprovalToAttention } = await import('./attention.js');
        await syncApprovalToAttention(actionRecord);
      } catch (syncError) {
        console.warn('[agent-actions] Failed to surface re-gated module action in attention inbox');
      }
    }
    return {
      actionId: actionRecord.id,
      success: false,
      result: null,
      error,
      requiresApproval: true,
      approvalTier: actionRecord.approval_tier,
    };
  }
  if (isModuleTaskLinkWriteAction(action) && actionRecord.approval_status === 'pending') {
    const error = reusedModuleTaskLinkAction
      ? actionRecord.error ?? 'Action already requires human approval'
      : `Approval policy changed to '${actionRecord.approval_tier}'; action queued for fresh review`;
    if (!reusedModuleTaskLinkAction) {
      await db
        .update(agentActions)
        .set({ error })
        .where(and(eq(agentActions.id, actionRecord.id), eq(agentActions.org_id, orgId)));
      try {
        const { syncApprovalToAttention } = await import('./attention.js');
        await syncApprovalToAttention(actionRecord);
      } catch (syncError) {
        console.warn('[agent-actions] Failed to surface re-gated module task-link action');
      }
    }
    return {
      actionId: actionRecord.id,
      success: false,
      result: null,
      error,
      requiresApproval: true,
      approvalTier: actionRecord.approval_tier,
    };
  }
  if (isModuleRecordBulkCreateAction(action) && actionRecord.approval_status === 'pending') {
    const error = reusedModuleBulkCreateAction
      ? actionRecord.error ?? BULK_CREATE_QUEUE_NOTES.reused
      : retryModuleBulkCreateAction ? BULK_CREATE_QUEUE_NOTES.retry : BULK_CREATE_QUEUE_NOTES.first;
    if (!reusedModuleBulkCreateAction) {
      await db.update(agentActions).set({ error }).where(and(
        eq(agentActions.id, actionRecord.id), eq(agentActions.org_id, orgId),
      ));
      try {
        const { syncApprovalToAttention } = await import('./attention.js');
        await syncApprovalToAttention(actionRecord);
      } catch {
        // The durable action is still reviewable if attention sync is delayed.
      }
    }
    return {
      actionId: actionRecord.id,
      success: false,
      result: null,
      error,
      requiresApproval: true,
      approvalTier: 'full',
      ...(retryModuleBulkCreateAction ? { isRetry: true } : {}),
    };
  }
  if (reusedModuleAction && actionRecord.approval_status === 'approved') {
    requiresFreshApproval = false;
    effectiveApprovalTier = actionRecord.approval_tier;
    const receiptDecision = actionRecord.approved_by_user_id ? 'approved' : 'auto_executed';
    if (actionRecord.executed_at) {
      const storedMutation = ModuleMutationResultSchema.safeParse(actionRecord.result);
      const replayResult = storedMutation.success
        ? { ...storedMutation.data, replayed: true }
        : actionRecord.result;
      await generateReceipt({
        actionId: actionRecord.id,
        orgId,
        employeeId: options?.agentEmployeeId ?? null,
        proposer: options?.agentEmployeeId ? 'employee' : 'defty',
        proposerId: options?.agentEmployeeId ?? userId,
        approverId: actionRecord.approved_by_user_id ?? null,
        decision: receiptDecision,
        actionName: action,
        actionParams: sanitizeModuleActionParamsForHistory(action, params),
        resultJson: actionRecord.error ? null : actionRecord.result,
        ...(actionRecord.error
          ? { decisionReason: `execution failed: ${actionRecord.error}`.slice(0, 2_000) }
          : {}),
      });
      return {
        actionId: actionRecord.id,
        success: !actionRecord.error,
        result: replayResult,
        ...(actionRecord.error ? { error: actionRecord.error } : {}),
      };
    }


    const committed = await recoverModuleMutationByAgentActionId(orgId, actionRecord.id);
    if (committed) {
      const terminalParams = {
        ...sanitizeModuleActionParamsForHistory(action, params),
        idempotency_digest: committed.idempotencyDigest,
        input_digest: committed.inputDigest,
      };
      const [recoveredAction] = await db
        .update(agentActions)
        .set({
          result: committed.mutation,
          after_state: committed.mutation,
          error: null,
          params: terminalParams,
          executed_at: new Date(),
        })
        .where(and(
          eq(agentActions.id, actionRecord.id),
          eq(agentActions.org_id, orgId),
          eq(agentActions.approval_status, 'approved'),
          sql`${agentActions.executed_at} IS NULL`,
        ))
        .returning();
      const terminalAction = recoveredAction ?? actionRecord;
      await generateReceipt({
        actionId: actionRecord.id,
        orgId,
        employeeId: options?.agentEmployeeId ?? null,
        proposer: options?.agentEmployeeId ? 'employee' : 'defty',
        proposerId: options?.agentEmployeeId ?? userId,
        approverId: terminalAction.approved_by_user_id ?? null,
        decision: terminalAction.approved_by_user_id ? 'approved' : 'auto_executed',
        actionName: action,
        actionParams: terminalParams,
        resultJson: committed.mutation,
      });
      return {
        actionId: actionRecord.id,
        success: true,
        result: committed.mutation,
      };
    }
  }
  if (reusedModuleTaskLinkAction && actionRecord.approval_status === 'approved') {
    requiresFreshApproval = false;
    effectiveApprovalTier = actionRecord.approval_tier;
    if (actionRecord.executed_at) {
      const receiptDecision = actionRecord.approved_by_user_id ? 'approved' : 'auto_executed';
      await generateReceipt({
        actionId: actionRecord.id,
        orgId,
        employeeId: options?.agentEmployeeId ?? null,
        proposer: options?.agentEmployeeId ? 'employee' : 'defty',
        proposerId: options?.agentEmployeeId ?? userId,
        approverId: actionRecord.approved_by_user_id ?? null,
        decision: receiptDecision,
        actionName: action,
        actionParams: sanitizeModuleTaskLinkActionParamsForHistory(actionRecord.params),
        resultJson: actionRecord.error ? null : actionRecord.result,
        ...(actionRecord.error
          ? { decisionReason: `execution failed: ${actionRecord.error}`.slice(0, 2_000) }
          : {}),
      });
      return {
        actionId: actionRecord.id,
        success: !actionRecord.error,
        result: actionRecord.result,
        ...(actionRecord.error ? { error: actionRecord.error } : {}),
      };
    }
  }
  if (reusedModuleBulkCreateAction && actionRecord.approval_status === 'approved') {
    return {
      actionId: actionRecord.id,
      success: !actionRecord.error,
      result: actionRecord.result,
      ...(actionRecord.error ? { error: actionRecord.error } : {}),
    };
  }
  if (reusedModuleTaskLinkAction && (actionRecord.approval_status === 'rejected' || actionRecord.approval_status === 'expired')) {
    return { actionId: actionRecord.id, success: false, result: null, error: endedProposal(actionRecord.id, actionRecord.approval_status).error };
  }
  if (
    reusedModuleBulkCreateAction
    && (actionRecord.approval_status === 'rejected' || actionRecord.approval_status === 'expired')
  ) {
    return {
      actionId: actionRecord.id,
      success: false,
      result: actionRecord.result,
      error: options?.agentEmployeeId || !options?.planId
        ? endedProposal(actionRecord.id, actionRecord.approval_status).error
        : endedReason(actionRecord.error) ?? `Bulk create was ${actionRecord.approval_status}`,
    };
  }

  if (executionBlockedError) {
    await db.update(agentActions).set({ error: executionBlockedError }).where(eq(agentActions.id, actionRecord.id));
    return { actionId: actionRecord.id, success: false, result: null, error: executionBlockedError };
  }

  if (requiresFreshApproval) {
    const error = `Approval policy changed to '${effectiveApprovalTier}'; action queued for fresh review`;
    await db.update(agentActions).set({ error }).where(eq(agentActions.id, actionRecord.id));
    try {
      const { syncApprovalToAttention } = await import('./attention.js');
      await syncApprovalToAttention(actionRecord);
    } catch (syncError) {
      console.warn('[agent-actions] Failed to surface re-gated action in attention inbox');
    }
    return {
      actionId: actionRecord.id,
      success: false,
      result: null,
      error,
      requiresApproval: true,
      approvalTier: effectiveApprovalTier,
    };
  }

  const result = await executeAction(actionRecord.id, action, params, orgId, userId, {
    agentEmployeeId: options?.agentEmployeeId,
    ...(action === DOCUMENT_EDIT_ACTION && options?.documentEdit ? { documentEdit: options.documentEdit } : {}),
    trustedHumanMcpPrincipal: Boolean(
      isModuleRecordBulkCreateAction(action)
      && humanPrincipal
      && options?.source === 'mcp'
      && !options.agentEmployeeId,
    ),
  });

  if (isModuleWriteAction(action)) {
    const [terminalAction] = await db
      .select({
        approval_status: agentActions.approval_status,
        approved_by_user_id: agentActions.approved_by_user_id,
        error: agentActions.error,
      })
      .from(agentActions)
      .where(and(eq(agentActions.id, actionRecord.id), eq(agentActions.org_id, orgId)))
      .limit(1);
    if (!terminalAction || terminalAction.approval_status !== 'approved') {
      return {
        actionId: actionRecord.id,
        success: false,
        result: null,
        error: terminalAction?.error ?? 'The app record action ended before it finished',
      };
    }
    const reviewedBy = terminalAction.approved_by_user_id ?? null;
    await generateReceipt({
      actionId: actionRecord.id,
      orgId,
      employeeId: options?.agentEmployeeId ?? null,
      proposer: options?.agentEmployeeId ? 'employee' : 'defty',
      proposerId: options?.agentEmployeeId ?? userId,
      approverId: reviewedBy,
      decision: reviewedBy ? 'approved' : 'auto_executed',
      decisionReason: result.success ? null : `execution failed: ${result.error ?? 'unknown'}`.slice(0, 2_000),
      actionName: action,
      actionParams: sanitizeModuleActionParamsForHistory(action, params),
      resultJson: result.success ? result.result : null,
    });
  }
  if (isModuleTaskLinkWriteAction(action)) {
    const [terminalAction] = await db
      .select({
        approval_status: agentActions.approval_status,
        approved_by_user_id: agentActions.approved_by_user_id,
        params: agentActions.params,
        error: agentActions.error,
      })
      .from(agentActions)
      .where(and(eq(agentActions.id, actionRecord.id), eq(agentActions.org_id, orgId)))
      .limit(1);
    if (!terminalAction || terminalAction.approval_status !== 'approved') {
      return {
        actionId: actionRecord.id,
        success: false,
        result: null,
        error: terminalAction?.error ?? 'The task link action ended before it finished',
      };
    }
    const reviewedBy = terminalAction.approved_by_user_id ?? null;
    await generateReceipt({
      actionId: actionRecord.id,
      orgId,
      employeeId: options?.agentEmployeeId ?? null,
      proposer: options?.agentEmployeeId ? 'employee' : 'defty',
      proposerId: options?.agentEmployeeId ?? userId,
      approverId: reviewedBy,
      decision: reviewedBy ? 'approved' : 'auto_executed',
      decisionReason: result.success ? null : `execution failed: ${result.error ?? 'unknown'}`.slice(0, 2_000),
      actionName: action,
      actionParams: sanitizeModuleTaskLinkActionParamsForHistory(terminalAction.params),
      resultJson: result.success ? result.result : null,
    });
  }
  // C11: every other native action run here also leaves a receipt (none is written twice).
  if (!isModuleWriteAction(action) && !isModuleTaskLinkWriteAction(action) && !action.startsWith('mcp__')) {
    const { recordDirectActionReceipt } = await import('./direct-action-receipt.js');
    await recordDirectActionReceipt({ actionId: actionRecord.id, orgId, userId, action, agentEmployeeId: options?.agentEmployeeId ?? null, outcome: result });
  }

  return { actionId: actionRecord.id, ...result };
}
