import { personalAgentRowSql } from './personal-agent-rule.js';
import { writableTaskCondition } from './deleted-project.js';
import { logId } from './log-metadata.js';
/**
 * Multi-step plan execution engine.
 *
 * Plans are sequences of tool calls with:
 *   - Step references: $step.{stepId}.result.{fieldPath}
 *   - Conditional execution: eq, neq, gt, lt, contains, empty, not_empty
 *   - Dependency tracking: steps can depend on prior steps
 *   - Approval gating: write actions pause the plan unless auto-approved
 *   - Failure recovery: agent reasons about alternatives on step failure
 */

import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { canonicalCapabilityJson } from '@deft/shared';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { db, withDbAdvisoryLock } from './db.js';
import { agentActions, agentEmployees, agentPlans, orgs, tasks, messages } from '@deft/db/schema';
import { eq, and, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { planCreatorKeepsRoomsSql } from './plan-room-access.js';
import { lockPlanRoomAccess } from './room-access-lock.js';

export { planCreatorKeepsRoomsSql };
import { executeToolCall } from './agent-context.js';
import { AGENT_TOOL_REFUSED, refusedLookup } from './lookup-refusal.js';
import { shouldAutoExecute, getApprovalTier, isDestructiveAction } from './agent-approval.js';
import {
  endedModuleProposalParams,
  executeActionDirect,
  isModuleTaskLinkWriteAction,
  isModuleWriteAction,
  preflightPlanActionInput,
} from './agent-actions.js';
import { APPROVAL_INTERRUPTED_ERROR, isInterruptedApproval } from './agent-action-execution-lease.js';
import { planStepsForHistory } from './module-agent-history.js';
import { isModuleRecordBulkCreateAction } from './module-record-bulk-create.js';
import { ACTION_TOOLS } from './agent-tools.js';
import { runAgentQuery } from './agent-runner.js';
import { DOCUMENT_EDIT_ACTION } from './document-suggestions.js';
import { WRITE_CANVAS_RETIRED_ERROR } from './legacy-notes.js';
import { isTerminalRefusalResult } from './wiki-proposal-target.js';
import { documentToolCallForStorage, editDocumentInputForStorage, omittedText, storableRef, type OmittedText } from './document-audience.js';
import { noProjectForNewTask } from './mcp-tools/employee-project-access.js';
import { isDraftTextAction, scrubDocumentDraftItems, settledDocumentDraftParamsSql } from './document-draft-params.js';
import { isCanonicalDeftyEmployee } from './defty-identity.js';
import type { TrustLevel } from './agent-approval.js';
import { emitTaskAgentProgress } from '../socket.js';
import { getMCPToolsForAgent } from './mcp-tools.js';
import { personalChangeAllowed, PERSONAL_AGENT_REFUSAL } from './agent-management.js';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { personalEmployeeSql } from './agent-personal-program.js';
import { personalWorkAllowedSql } from './agent-personal-work.js';
import { agentToolPolicyError, getActiveAgentToolPolicy } from './agent-tool-policy.js';
import { answersAsDefty } from './defty-audience.js';
import { personMayGiveAgentWork } from './person-behind-agent.js';
import {
  CONNECTED_TOOL_UNAVAILABLE_ERROR,
  isConnectedToolName,
  isWorkspaceGuest,
} from './connected-tool-access.js';

// ─── Types ───

export interface PlanStep {
  id: string;
  /** Stamped by approve/resume, separately from caller-controlled result keys. */
  approved_by_user_id?: string;
  description: string;
  tool: string;
  params: Record<string, any>;
  depends_on?: string[];
  condition?: StepCondition;
  status?:
    | 'pending'
    | 'running'
    | 'completed'
    | 'failed'
    | 'skipped'
    | 'waiting_approval'
    /**
     * Task 3.9 — marked on every later step when fail_fast=true and an
     * earlier step fails. Stored as a plain string in the steps jsonb
     * array (step status is not a DB enum, so no migration needed).
     */
    | 'skipped_due_to_failure';
  result?: any;
  error?: string;
  /** Set when execution has already moved past this step's failure. */
  failure_passed?: true;
  /** M7 (rule C4): set once a document tool's step keeps references only (documentStepForStorage). */
  content_omitted?: true;
}

export interface StepCondition {
  field: string;
  operator: 'eq' | 'neq' | 'gt' | 'lt' | 'contains' | 'empty' | 'not_empty';
  value?: any;
}

type PlanContext = Record<string, { result: any }>;

type PlanEventType =
  | 'step:start'
  | 'step:complete'
  | 'step:skip'
  | 'step:fail'
  | 'plan:pause'
  | 'plan:complete'
  | 'plan:fail';

export type PlanEvent = {
  type: PlanEventType;
  stepId?: string;
  data?: any;
};

type PlanWriteResult = {
  actionId: string;
  success: boolean;
  result: any;
  error?: string;
  requiresApproval?: boolean;
  approvalTier?: 'auto' | 'quick' | 'full';
};

class PlanApprovalBoundaryError extends Error {}

/** A plan request the caller may not make; the message is safe to show. */
export class PlanAccessError extends Error {}

/**
 * CONN-A final review (I1, O-F2): a plan naming write_canvas is refused
 * because the tool is retired, not because of who asks. Only that fixed
 * refusal is recognized, by class and exact message, so the plan route and
 * Defty's create_plan can answer it as TOOL_RETIRED with its pointer to
 * edit_document; anything else stays as it was.
 */
export function retiredPlanToolRefusal(err: unknown): { error: string; code: 'TOOL_RETIRED' } | null {
  return err instanceof PlanAccessError && err.message === WRITE_CANVAS_RETIRED_ERROR
    ? { error: WRITE_CANVAS_RETIRED_ERROR, code: 'TOOL_RETIRED' }
    : null;
}

export const PLAN_EMPLOYEE_UNAVAILABLE_ERROR = 'Agent employee is not available';

/** A plan that is given to an agent runs as that agent (lib/plan-room-access.ts). A guest's plan runs as the guest. */
export const PLAN_EMPLOYEE_FOR_MEMBERS_ERROR = 'Plans are given to agents by workspace members';

/** Recorded on a plan stopped because its creator lost its conversation. Names no room. */
export const PLAN_ROOM_LOST_ERROR = 'The person who asked no longer has access to the conversation this plan came from';

/** Recorded on a plan whose job failed for good (lib/queues.ts). */
export const PLAN_GAVE_UP_ERROR = 'This plan stopped before it was done. Resume it to go on.';


// Binding is not generally an administrative operation. Preserve shared
// employee access and require both creator and operator on personal programs.
export async function assertPlanEmployeeBindable(
  orgId: string, employeeId: string | null | undefined, actorId: string, creatorId = actorId,
) {
  if (!employeeId) return;
  const [employee] = await db.select({
    personal: personalEmployeeSql(), owner: currentEmployeeOwnerSql(orgId), personalAgent: personalAgentRowSql,
  }).from(agentEmployees).where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employeeId)));
  if (!employee) throw new PlanAccessError(PLAN_EMPLOYEE_UNAVAILABLE_ERROR);
  // It answers its owner; it does not run plans.
  if (employee.personalAgent) throw new PlanAccessError(PERSONAL_AGENT_REFUSAL);
  if (!personalChangeAllowed({
    personal: employee.personal, ownerLeft: !employee.owner,
    ownedByActor: employee.owner === actorId && employee.owner === creatorId,
  }, { plan: true })) throw new PlanAccessError(PERSONAL_AGENT_REFUSAL);
  // The plan's maker may give this agent work, asked again at every use of a stored plan. Same answer as an unknown agent.
  if (!await personMayGiveAgentWork(orgId, creatorId, employeeId)) throw new PlanAccessError(PLAN_EMPLOYEE_UNAVAILABLE_ERROR);
}

function planWorkAllowedSql() {
  return sql<boolean>`(${agentPlans.agent_employee_id} is null or ${personalWorkAllowedSql({
    kind: 'plan', orgId: agentPlans.org_id, employeeId: agentPlans.agent_employee_id,
    planUser: agentPlans.user_id, steps: agentPlans.steps,
  })})`;
}

async function planMayRun(orgId: string, planId: string, executor: Pick<typeof db, 'select'> = db): Promise<boolean> {
  const [permitted] = await executor.select({ id: agentPlans.id }).from(agentPlans).where(and(
    eq(agentPlans.org_id, orgId), eq(agentPlans.id, planId), planWorkAllowedSql(),
  ));
  return permitted !== undefined;
}

export async function assertPlanMayRun(orgId: string, planId: string, executor: Pick<typeof db, 'select'> = db) {
  if (!await planMayRun(orgId, planId, executor)) throw new PlanAccessError(PERSONAL_AGENT_REFUSAL);
}

/**
 * M7: a document edit is made from chat, where its asker's request and
 * setting decide where it lands, never as a plan step: a step would store
 * its operations (document text) in the plan, and an approved plan would
 * apply them with no suggestion to review.
 */
export const PLAN_DOCUMENT_EDIT_ERROR = 'Document edits are made from chat, not as plan steps';

/**
 * S1: a comment is made from chat or by an employee's own call, never as a
 * plan step: a step would keep the comment's text in the plan (rule C4).
 */
export const PLAN_DOCUMENT_COMMENT_ERROR = 'Comments on documents are made from chat, not as plan steps';

/**
 * M7 fix round 5 (the controller's rule: a draft's text reaches only the
 * person who asked). A plan step that writes a document's text
 * (create_document, create_note, write_canvas) keeps that text on its
 * pending action, which an employee's queue (fetch_unread,
 * poll_pending_work) lists, and the employee's agent user would write it.
 * So a plan bound to an agent employee carries no such step unless its
 * creator is that employee's own user (or the employee is Defty's internal
 * one, which is Defty's path): refused when the plan is made, edited or
 * approved (code DRAFT_STEP_NOT_FOR_EMPLOYEE), and a plan stored before
 * stops at that step without queueing anything.
 */
export const PLAN_DRAFT_STEP_EMPLOYEE_ERROR = 'A step that writes a document\'s text runs for the person who asked, so it can\'t be handed to an agent employee. Ask Defty to make the document from chat.';

/** True when a draft step of `creatorId`'s plan would be handed to the bound employee (fix round 5). */
export async function draftStepsWouldReachEmployee(orgId: string, creatorId: string, agentEmployeeId: string | null | undefined): Promise<boolean> {
  if (!agentEmployeeId) return false;
  const [employee] = await db
    .select({ user_id: agentEmployees.user_id, slug: agentEmployees.slug, runtime_kind: agentEmployees.runtime_kind, is_byoa: agentEmployees.is_byoa })
    .from(agentEmployees)
    .where(and(eq(agentEmployees.id, agentEmployeeId), eq(agentEmployees.org_id, orgId)))
    .limit(1);
  if (!employee) return true;
  if (isCanonicalDeftyEmployee(employee)) return false;
  return employee.user_id !== creatorId;
}

// ─── Document content in plans (M7, rule C4) ───

/**
 * The document tools whose completed steps keep references only: the reads
 * (their results are Markdown, titles, snippets), and the writes (their
 * params are a document's text, their results name it).
 */
const DOCUMENT_STEP_TOOLS: ReadonlySet<string> = new Set([
  'read_document', 'search_documents', 'list_drive', 'read_note', 'search_notes', 'read_canvas',
  'create_document', 'create_note', 'write_canvas', 'note_to_wiki',
  // Never run as a step (PLAN_DOCUMENT_EDIT_ERROR), but a plan stored before shows no operations.
  DOCUMENT_EDIT_ACTION,
]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The string fields of `value` named in `keys`. */
function stringFields(value: unknown, keys: readonly string[]): Record<string, string> {
  if (!isPlainRecord(value)) return {};
  return Object.fromEntries(keys.flatMap((key) => (typeof value[key] === 'string' ? [[key, value[key] as string]] : [])));
}

/**
 * A document tool step's params and result as a plan keeps them once it has
 * run (rule C4): the reads keep their ids and `{ document_id, block_ids,
 * withheld }` (M3's documentToolCallForStorage, which also leaves out a
 * search's words); create_note and write_canvas keep their content as
 * `{ document_id, content_omitted, content_bytes }` (F15) and results that
 * name the document; create_document keeps where it went (M7); note_to_wiki
 * the page it made. Null for any other tool: its step is kept as it is.
 */
export function documentStepForStorage(tool: string, params: unknown, result: unknown): { params: unknown; result: unknown } | null {
  if (!DOCUMENT_STEP_TOOLS.has(tool)) return null;
  switch (tool) {
    case 'create_note':
    case 'write_canvas':
    case 'create_document':
      // Rebuilt (fix round 1): ids and references kept, every text field as its size.
      return {
        params: documentStepParamsForStorage(tool, params),
        result: stringFields(result, ['note_id', 'document_id', 'canvas_document_id', 'space', 'url', 'error']),
      };
    case 'note_to_wiki':
      return { params: documentStepParamsForStorage(tool, params), result: stringFields(result, ['wiki_page_id', 'slug', 'error']) };
    default: {
      const stored = documentToolCallForStorage(tool, params, result);
      return { params: stored.input, result: stored.result };
    }
  }
}

/**
 * A plan keeps no text read from a document in any step (fix round 1, I2). A
 * document tool step's params are its ids (an id or a
 * `$step.<id>.result.<field>` reference, nothing else) and, for the writes,
 * each text field (create_note's and write_canvas's title and content,
 * create_document's title and Markdown) is one of:
 * - a reference, resolved when the step runs from what an earlier step read
 *   as the creator. A read from an earlier run is read again then, as the
 *   creator, through the same access-checked read tool (fix round 2), so a
 *   resumed plan still runs;
 * - a literal written for the plan (fix round 2). It is kept like a pending
 *   draft: shown only to the plan's creator, who asked for it (fix round 3)
 *   (routes/agent-plans.ts), and left out once the step completes or the
 *   plan ends, when the step names what it made;
 * - `{ content_omitted, content_bytes }`, which can't run.
 * A step whose text is left out, or whose reference doesn't resolve, can't
 * run (PLAN_DOCUMENT_TEXT_ERROR). A search keeps its words until it runs:
 * they are the step's instruction, not a document's text.
 */
export const PLAN_DOCUMENT_TEXT_ERROR = 'This step\'s document text is no longer available, so it can\'t run. Ask Defty to make the document from chat.';

/** The document reads a step's references can name (their completed steps keep references only). */
const DOCUMENT_READ_STEP_TOOLS: ReadonlySet<string> = new Set([
  'read_document', 'search_documents', 'list_drive', 'read_note', 'search_notes', 'read_canvas',
]);

/** The reads a later run can make again from the ids their completed step keeps (a search keeps no words once run). */
const REREADABLE_STEP_TOOLS: ReadonlySet<string> = new Set(['read_document', 'read_note', 'read_canvas', 'list_drive']);

/** A plan that has ended: its steps keep no literal text either. */
const SETTLED_PLAN_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed']);

const STEP_REFERENCE_IN_TEXT = /\$step\.([^.\s]+)\.result\./g;

/** The step ids `value` names in `$step.<id>.result.…` references, at any depth. */
function referencedStepIds(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    for (const match of value.matchAll(STEP_REFERENCE_IN_TEXT)) found.add(match[1]!);
  } else if (Array.isArray(value)) {
    for (const item of value) referencedStepIds(item, found);
  } else if (isPlainRecord(value)) {
    for (const item of Object.values(value)) referencedStepIds(item, found);
  }
  return found;
}

/** The text fields of each document-writing step tool. */
const DOCUMENT_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  create_note: ['title', 'content'],
  create_document: ['title', 'markdown', 'columns', 'initial_rows'],
  write_canvas: ['title', 'content'],
};

const STEP_REFERENCE = /^\$step\.[^.\s]+\.result\.[^\s]+$/;

const isStepReference = (value: unknown): value is string => typeof value === 'string' && value.length <= 200 && STEP_REFERENCE.test(value);

/** An id, or a reference to one, as a step keeps it; anything else is dropped. */
function stepRef(value: unknown): string | null {
  return storableRef(value) ?? (isStepReference(value) ? value : null);
}

/**
 * A document tool step's params as a plan keeps them: ids, references, and no
 * text. With `literals` (a step not yet completed, of a plan that hasn't
 * ended, as the plan stores it and as its creator alone sees it: fix
 * round 2), a write's text field written for the plan is kept as written.
 */
export function documentStepParamsForStorage(tool: string, params: unknown, options: { literals?: boolean } = {}): Record<string, unknown> {
  const record = isPlainRecord(params) ? params : {};
  const refs = (...keys: string[]): Record<string, string> => Object.fromEntries(keys.flatMap((key): Array<[string, string]> => {
    const ref = stepRef(record[key]);
    return ref === null ? [] : [[key, ref]];
  }));
  const shortText = (key: string, max: number) => (typeof record[key] === 'string' ? { [key]: (record[key] as string).slice(0, max) } : {});
  // A text field is a reference, a literal (with `literals`), or its size: never anything else.
  const textFields: Record<string, string | OmittedText> = Object.fromEntries((DOCUMENT_TEXT_FIELDS[tool] ?? [])
    .flatMap((key): Array<[string, string | OmittedText]> => {
      const value = record[key];
      if (value === undefined) return [];
      if (typeof value === 'string' && (isStepReference(value) || options.literals === true)) return [[key, value]];
      return [[key, omittedText(value, null)]];
    }));
  switch (tool) {
    case 'read_document': return refs('document_id');
    case 'read_note': return refs('note_id');
    case 'read_canvas': return shortText('space_name', 200);
    case 'list_drive': return refs('drive_id', 'folder_id');
    case 'search_documents':
    case 'search_notes':
      return {
        ...shortText('query', 200), ...refs('drive_id'),
        ...(['mine', 'org', 'all'].includes(record.scope as string) ? { scope: record.scope } : {}),
        ...(typeof record.limit === 'number' && Number.isFinite(record.limit) ? { limit: record.limit } : {}),
      };
    case 'create_note':
      return {
        ...textFields, ...refs('visibility_space_id', 'source_message_id'),
        ...(['private', 'org', 'space'].includes(record.visibility as string) ? { visibility: record.visibility } : {}),
      };
    case 'write_canvas': return { ...textFields, ...shortText('space_name', 200), ...refs('source_message_id') };
    case 'create_document': return { ...textFields, ...refs('drive_id', 'folder_id', 'parent_document_id', 'source_message_id') };
    case 'note_to_wiki': return { ...refs('note_id'), ...shortText('type', 40) };
    case DOCUMENT_EDIT_ACTION: return editDocumentInputForStorage(record) as Record<string, unknown>;
    default: return record;
  }
}

// ─── The keys a plan and its steps keep (M5–M7 consult S-F2) ───

const STEP_STATUSES: ReadonlySet<string> = new Set(['pending', 'running', 'completed', 'failed', 'skipped', 'waiting_approval', 'skipped_due_to_failure']);
const CONDITION_OPERATORS: ReadonlySet<string> = new Set(['eq', 'neq', 'gt', 'lt', 'contains', 'empty', 'not_empty']);

/** A step id, and each id in a step's depends_on: a short plain token (consult confirm C5). */
const PLAN_STEP_ID = /^[A-Za-z0-9_-]{1,64}$/u;
export const PLAN_STEP_ID_ERROR = 'Each plan step id, and each id in depends_on, must be 1 to 64 letters, digits, dashes or underscores';
/** The most characters a step condition's value keeps (consult confirm C5). */
const CONDITION_VALUE_MAX_CHARS = 200;
/** What anyone but its creator reads for a document-touching plan's step error (consult confirm C5). */
export const NEUTRAL_STEP_ERROR = 'Step failed';

/**
 * A step's context entry as anyone but a document plan's creator reads it
 * (consult confirm 2, N2): its `error` and its result's `error` read "Step
 * failed", and `recovery` (the model's account of the failure) is dropped
 * from both. Everything else is kept.
 */
function neutralContextEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const neutral = (record: Record<string, unknown>): Record<string, unknown> => {
    const rest: Record<string, unknown> = { ...record };
    delete rest.recovery;
    return typeof rest.error === 'string' ? { ...rest, error: NEUTRAL_STEP_ERROR } : rest;
  };
  const out = neutral(entry);
  return isPlainRecord(out.result) ? { ...out, result: neutral(out.result) } : out;
}

/** True when every step is an object whose id, and each id it depends on, is id-shaped (consult confirm C5). */
function planStepIdsWellFormed(steps: unknown[]): boolean {
  return steps.every((step) => isPlainRecord(step)
    && typeof step.id === 'string' && PLAN_STEP_ID.test(step.id)
    && (step.depends_on == null || (Array.isArray(step.depends_on)
      && step.depends_on.every((id) => typeof id === 'string' && PLAN_STEP_ID.test(id)))));
}

/**
 * A condition's value as a step keeps it (consult confirm C5): text up to
 * 200 characters, a finite number, a boolean or null. Anything else is
 * dropped.
 */
function conditionValue(condition: Record<string, unknown>): { value?: unknown } {
  if (!('value' in condition)) return {};
  const { value } = condition;
  if (typeof value === 'string') return { value: value.slice(0, CONDITION_VALUE_MAX_CHARS) };
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return { value };
  return {};
}

/**
 * A step rebuilt from a fixed key list (consult S-F2): the caller's `id`,
 * `description`, `tool`, `params`, `depends_on` and `condition`, each only in
 * its own type (a condition's value capped, consult confirm C5), and only
 * for a `stored` step, the fields the executor and the routes write
 * (`status`, `result`, `error`, `content_omitted`, `failure_passed`, `approved_by_user_id`):
 * a caller sets none of them (consult confirm C5). Every other key is
 * dropped, so no text survives in a field nothing reviews. A step that isn't
 * an object is returned as it is.
 */
function allowlistedStep(step: unknown, system: 'caller' | 'stored'): unknown {
  if (!isPlainRecord(step)) return step;
  const out: Record<string, unknown> = {};
  if (typeof step.id === 'string') out.id = step.id;
  if (typeof step.description === 'string') out.description = step.description;
  if (typeof step.tool === 'string') out.tool = step.tool;
  out.params = isPlainRecord(step.params) ? step.params : {};
  if (Array.isArray(step.depends_on)) out.depends_on = step.depends_on.filter((id): id is string => typeof id === 'string');
  if (isPlainRecord(step.condition) && typeof step.condition.field === 'string' && CONDITION_OPERATORS.has(step.condition.operator as string)) {
    out.condition = { field: step.condition.field, operator: step.condition.operator, ...conditionValue(step.condition) };
  }
  if (system === 'stored') {
    if (typeof step.status === 'string' && STEP_STATUSES.has(step.status)) out.status = step.status;
    if (typeof step.error === 'string') out.error = step.error;
    if ('result' in step && step.result !== undefined) out.result = step.result;
    if (step.content_omitted === true) out.content_omitted = true;
    if (step.failure_passed === true) out.failure_passed = true;
    if (typeof step.approved_by_user_id === 'string') out.approved_by_user_id = step.approved_by_user_id;
  }
  return out;
}

/** True for a plan with a step that reads, searches, creates or edits a document, a note or a canvas (consult S-F2). */
export function planTouchesDocuments(steps: unknown): boolean {
  return Array.isArray(steps) && steps.some((step) => isPlainRecord(step) && typeof step.tool === 'string' && DOCUMENT_STEP_TOOLS.has(step.tool));
}

/** What anyone but its creator reads for a document-touching plan's title (consult S-F2). */
export function neutralPlanTitle(steps: unknown[]): string {
  return `Plan: ${steps.length} step${steps.length === 1 ? '' : 's'}`;
}

/** What anyone but its creator reads for a document-touching plan's step description (consult S-F2). */
export function neutralStepDescription(index: number, tool: unknown): string {
  return `Step ${index + 1}: ${typeof tool === 'string' ? tool : 'step'}`;
}

/**
 * Steps as a plan stores them (createPlanRow, PUT /api/agent-plans/:id):
 * each rebuilt from the fixed key list (consult S-F2; no result, no stored
 * mark, no approver of the caller's: only the executor and the routes set
 * those), and each document tool step's params through
 * documentStepParamsForStorage, keeping the literals written for the plan
 * (fix round 2).
 */
export function planStepsForStorage<S>(steps: S[]): S[] {
  return steps.map((raw) => {
    const step = allowlistedStep(raw, 'caller');
    if (!isPlainRecord(step) || typeof step.tool !== 'string' || !DOCUMENT_STEP_TOOLS.has(step.tool)) return step as S;
    return { ...step, params: documentStepParamsForStorage(step.tool, step.params, { literals: true }) } as S;
  });
}

/**
 * A create_plan call as a run keeps it (agent_blocks, the run's executed
 * actions: fix round 2): its title, description and steps only (consult
 * S-F2), each step from the fixed key list, its document steps without
 * their literal text, which only the plan itself keeps, for its creator
 * alone. A plan with a document step keeps no free text either: its title,
 * description and step descriptions are model-written and may be copied
 * from a document, and run details reach more people than its creator.
 */
export function createPlanInputForStorage(input: unknown): unknown {
  if (!isPlainRecord(input) || !Array.isArray(input.steps)) return input;
  const touches = planTouchesDocuments(input.steps);
  const steps = input.steps.map((raw: unknown, index: number) => {
    const step = allowlistedStep(raw, 'caller');
    if (!isPlainRecord(step)) return step;
    const params = typeof step.tool === 'string' && DOCUMENT_STEP_TOOLS.has(step.tool) ? documentStepParamsForStorage(step.tool, step.params)
      : step.tool === 'create_plan' ? createPlanInputForStorage(step.params) : step.params;
    return { ...step, params, ...(touches ? { description: neutralStepDescription(index, step.tool) } : {}) };
  });
  return {
    title: touches ? neutralPlanTitle(input.steps) : (typeof input.title === 'string' ? input.title : ''),
    ...(!touches && typeof input.description === 'string' ? { description: input.description } : {}),
    // Nor the values of a record: only the plan itself, which runs with them, has those.
    steps: planStepsForHistory(steps),
  };
}

/**
 * True when a document-writing step can't run from what the plan keeps: a
 * text field was left out (or isn't text), a reference didn't resolve to
 * text, or a literal still names a step of this plan it couldn't resolve.
 */
export function documentStepTextUnavailable(
  tool: string, stored: Record<string, unknown>, resolved: Record<string, unknown>, planStepIds: ReadonlySet<string> = new Set(),
): boolean {
  return (DOCUMENT_TEXT_FIELDS[tool] ?? []).some((key) => {
    const value = stored[key];
    if (value === undefined) return false;
    if (typeof value !== 'string' || typeof resolved[key] !== 'string') return true;
    return [...referencedStepIds(resolved[key])].some((stepId) => planStepIds.has(stepId));
  });
}

/** A completed read's result as a plan keeps it, rebuilt from the kept shape: ids, `withheld` and an error only. */
function keptReadResult(result: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(result)) return null;
  const kept: Record<string, unknown> = {};
  for (const key of ['document_id', 'drive_id', 'folder_id']) {
    if (key in result) kept[key] = result[key] === null ? null : storableRef(result[key]);
  }
  if (typeof result.withheld === 'boolean') kept.withheld = result.withheld;
  if (Array.isArray(result.block_ids)) kept.block_ids = result.block_ids.flatMap((id) => storableRef(id) ?? []);
  const listed = (rows: unknown, key: 'document_id' | 'drive_id') => (Array.isArray(rows) ? rows : [])
    .filter(isPlainRecord).map((row) => ({ [key]: storableRef(row[key]), withheld: row.withheld === true }));
  if (Array.isArray(result.documents)) kept.documents = listed(result.documents, 'document_id');
  if (Array.isArray(result.drives)) kept.drives = listed(result.drives, 'drive_id');
  for (const key of ['error', 'code']) if (typeof result[key] === 'string') kept[key] = (result[key] as string).slice(0, 300);
  return kept;
}

/**
 * A document tool step's result (or its context entry) as a plan keeps it:
 * a read's references, rebuilt from the kept shape when the step says it was
 * kept so (`kept`, which no marker can turn into text: keptReadResult keeps
 * ids only), and from the tool's own result otherwise.
 */
function documentStepResultForStorage(tool: string, params: unknown, result: unknown, kept: boolean): unknown {
  if (result === undefined) return undefined;
  const stored = documentStepForStorage(tool, params, result)!.result;
  if (!DOCUMENT_READ_STEP_TOOLS.has(tool)) return isPlainRecord(stored) ? stored : null;
  const ids = keptReadResult(result);
  if (kept || ids === null || !isPlainRecord(stored)) return ids;
  // The tool's own result (a row stored before the rules): its references, and any id it kept as one.
  return { ...ids, ...Object.fromEntries(Object.entries(stored).filter(([, value]) => value !== undefined)) };
}

/**
 * A plan as its payloads show it (routes/agent-plans.ts) and as its executor
 * reads it back: every document tool step, and its entry in the plan's
 * context, rebuilt from the allowlist for every status, whatever marks it
 * carries (fix round 2, I2), so a plan stored before the rules shows no
 * document text either:
 * - a completed step: its params and result as references
 *   (documentStepForStorage);
 * - any other step: documentStepParamsForStorage's params, keeping the
 *   literals written for the plan only with `literals` (its creator, and
 *   the executor) and only while the plan hasn't ended;
 * - each context entry of a document tool step: its result as references.
 */
export function planWithDocumentReferences<T extends { steps: unknown; context?: unknown; status?: unknown; title?: unknown; description?: unknown; error?: unknown }>(
  plan: T, options: { literals?: boolean; freeText?: boolean } = {},
): T {
  if (!Array.isArray(plan.steps)) return plan;
  const literals = options.literals === true && !SETTLED_PLAN_STATUSES.has(String(plan.status));
  // Consult S-F2: a plan with a document step shows its title, description
  // and step descriptions only to its creator (`freeText`, which the executor
  // and the creator's payloads pass); anyone else, a fallback admin included,
  // reads "Plan: N steps" and "Step N: {tool}".
  const neutral = options.freeText !== true && planTouchesDocuments(plan.steps);
  const context = isPlainRecord(plan.context) ? { ...plan.context } : plan.context;
  const steps = plan.steps.map((raw: unknown, index: number) => {
    // Consult S-F2: every step from the fixed key list, whatever was stored.
    const allowed = allowlistedStep(raw, 'stored');
    // Consult confirm C5: its error too (it may quote what a step read),
    // whenever it was stored.
    const step = neutral && isPlainRecord(allowed) ? {
      ...allowed, description: neutralStepDescription(index, allowed.tool),
      ...(typeof allowed.error === 'string' ? { error: NEUTRAL_STEP_ERROR } : {}),
    } : allowed;
    if (!isPlainRecord(step) || typeof step.tool !== 'string' || !DOCUMENT_STEP_TOOLS.has(step.tool)) return step;
    const tool = step.tool;
    const { content_omitted: marked, result, params, ...rest } = step;
    const completed = step.status === 'completed';
    const kept = completed && marked === true;
    // What the plan was made for (a text) is no step's result. Anything else a step left under its name is.
    const origin = isPlainRecord(context) && RESERVED_PLAN_CONTEXT_KEYS.has(String(step.id)) && typeof context[String(step.id)] === 'string';
    if (isPlainRecord(context) && typeof step.id === 'string' && step.id in context && !origin) {
      const entry = context[step.id];
      context[step.id] = { result: documentStepResultForStorage(tool, params, isPlainRecord(entry) ? entry.result : null, kept) ?? null };
    }
    const storedResult = documentStepResultForStorage(tool, params, result, kept);
    return {
      ...rest,
      params: completed ? documentStepForStorage(tool, params, null)!.params : documentStepParamsForStorage(tool, params, { literals }),
      ...(storedResult === undefined ? {} : { result: storedResult }),
      ...(completed ? { content_omitted: true } : {}),
    };
  });
  // Consult confirm 2 (N2): each step's context entry too, whatever its step's tool:
  // its errors read "Step failed" and its recovery text is dropped.
  if (neutral && isPlainRecord(context)) {
    for (const raw of plan.steps) {
      if (!isPlainRecord(raw) || typeof raw.id !== 'string' || !isPlainRecord(context[raw.id])) continue;
      context[raw.id] = neutralContextEntry(context[raw.id] as Record<string, unknown>);
    }
  }
  // Consult confirm C5: a plan error that repeats a step's error is that step's error.
  const stepErrors = new Set(plan.steps.map((raw: unknown) => (isPlainRecord(raw) && typeof raw.error === 'string' ? raw.error : null)));
  const copiesStepError = typeof plan.error === 'string' && stepErrors.has(plan.error);
  return {
    ...plan, steps, context,
    ...(neutral ? { title: neutralPlanTitle(plan.steps), description: null } : {}),
    ...(neutral && copiesStepError ? { error: NEUTRAL_STEP_ERROR } : {}),
  };
}

export const PLAN_CONNECTED_STEP_NEEDS_AGENT_ERROR = 'A step that uses a connected tool needs an agent. Choose the agent whose tool it is.';

/** Plans with connected steps are created and approved for workspace members, and given to the agent whose tools they use. */
export async function assertPlanStepsAllowedFor(orgId: string, userId: string, steps: unknown, agentEmployeeId?: string | null): Promise<void> {
  // Consult confirm C5: a step id names a context entry and a $step reference, so it is a plain token.
  if (Array.isArray(steps) && !planStepIdsWellFormed(steps)) throw new PlanAccessError(PLAN_STEP_ID_ERROR);
  if (Array.isArray(steps) && steps.some((step) => (step as { tool?: unknown } | null)?.tool === DOCUMENT_EDIT_ACTION)) {
    throw new PlanAccessError(PLAN_DOCUMENT_EDIT_ERROR);
  }
  if (Array.isArray(steps) && steps.some((step) => (step as { tool?: unknown } | null)?.tool === 'comment_on_document')) {
    throw new PlanAccessError(PLAN_DOCUMENT_COMMENT_ERROR);
  }
  // CONN-A1: write_canvas is retired; a canvas is changed with edit_document, from chat.
  if (Array.isArray(steps) && steps.some((step) => (step as { tool?: unknown } | null)?.tool === 'write_canvas')) {
    throw new PlanAccessError(WRITE_CANVAS_RETIRED_ERROR);
  }
  // M7 fix round 5: a draft step never goes to an employee that isn't the creator's own agent.
  if (Array.isArray(steps) && steps.some((step) => isDraftTextAction((step as { tool?: unknown } | null)?.tool))
    && await draftStepsWouldReachEmployee(orgId, userId, agentEmployeeId)) {
    throw new PlanAccessError(PLAN_DRAFT_STEP_EMPLOYEE_ERROR);
  }
  const hasConnectedStep = Array.isArray(steps)
    && steps.some((step) => isConnectedToolName((step as { tool?: unknown } | null)?.tool));
  if (hasConnectedStep && await isWorkspaceGuest(orgId, userId)) {
    throw new PlanAccessError(CONNECTED_TOOL_UNAVAILABLE_ERROR);
  }
  if (hasConnectedStep && steps.some((step) => isConnectedToolName((step as { tool?: unknown } | null)?.tool)
    && (step as { status?: unknown }).status !== 'completed') && await answersAsDefty(orgId, agentEmployeeId)) throw new PlanAccessError(PLAN_CONNECTED_STEP_NEEDS_AGENT_ERROR);
}

export function planStepRequestKey(
  planId: string,
  stepId: string,
  action: string,
  params: Record<string, any>,
): string {
  // create_task's link_record_title is the linked record's current name, for
  // the card only: a rename while review is pending is not a changed input.
  const { link_record_title: _displayOnly, ...reviewed } = params;
  const digest = createHash('sha256')
    .update(canonicalCapabilityJson({ action, params: reviewed }))
    .digest('hex');
  return `plan-step:${planId}:${stepId}:${digest}`;
}

async function executeReviewedPlanDependency(params: {
  planId: string;
  step: PlanStep;
  resolvedParams: Record<string, any>;
  orgId: string;
  userId: string;
  conversationId: string | null;
  agentEmployeeId: string | null;
  approvalTier: 'auto' | 'quick' | 'full';
}): Promise<PlanWriteResult> {
  const employeeScope = params.agentEmployeeId
    ? eq(agentActions.agent_employee_id, params.agentEmployeeId)
    : sql`${agentActions.agent_employee_id} IS NULL`;
  const priorActions = await db
    .select()
    .from(agentActions)
    .where(and(
      eq(agentActions.org_id, params.orgId),
      eq(agentActions.user_id, params.userId),
      eq(agentActions.plan_id, params.planId),
      eq(agentActions.plan_step_id, params.step.id),
      eq(agentActions.source, 'plan'),
      employeeScope,
    ))
    .limit(2);

  if (priorActions.length > 1) {
    throw new PlanApprovalBoundaryError(`Plan step '${params.step.id}' has multiple approval actions`);
  }
  const [prior] = priorActions;
  // The project of an agent's task was settled with its action, and stays what it was when others were added since.
  const settled = params.agentEmployeeId && params.step.tool === 'create_task'
    ? (prior?.params as Record<string, unknown> | undefined)?.resolved_project_id : undefined;
  let canonicalParams: Record<string, any>;
  try {
    canonicalParams = await preflightPlanActionInput(
      params.step.tool,
      typeof settled === 'string' ? { resolved_project_id: settled, ...params.resolvedParams } : params.resolvedParams,
      params.orgId,
      params.userId,
      params.agentEmployeeId ?? undefined,
      { replay: Boolean(prior) },
    );
  } catch (error) {
    throw new PlanApprovalBoundaryError((error as Error).message);
  }
  const requestKey = planStepRequestKey(
    params.planId,
    params.step.id,
    params.step.tool,
    canonicalParams,
  );
  if (prior) {
    if (prior.action !== params.step.tool || prior.runtime_request_key !== requestKey) {
      if (prior.approval_status === 'pending') {
        await db.transaction(async (tx) => {
          const expired = await tx
            .update(agentActions)
            .set({
              approval_status: 'expired',
              error: `Plan step '${params.step.id}' changed after review was requested`,
              updated_at: new Date(),
              params: endedModuleProposalParams(prior) ?? settledDocumentDraftParamsSql(),
            })
            .where(and(
              eq(agentActions.id, prior.id),
              eq(agentActions.org_id, params.orgId),
              eq(agentActions.approval_status, 'pending'),
            ))
            .returning({ id: agentActions.id });
          // M7 fix round 3 (I3): an expired document draft's approval items name nothing, in this commit.
          if (expired.length > 0 && isDraftTextAction(prior.action)) await scrubDocumentDraftItems(tx, [prior.id]);
        });
      }
      throw new PlanApprovalBoundaryError(
        `Plan step '${params.step.id}' input changed after review was requested`,
      );
    }
    if (prior.approval_status === 'pending') {
      return {
        actionId: prior.id,
        success: false,
        result: null,
        error: prior.error ?? 'Action requires human approval',
        requiresApproval: true,
        approvalTier: prior.approval_tier,
      };
    }
    if (prior.approval_status === 'approved' && prior.executed_at) {
      return {
        actionId: prior.id,
        success: prior.error === null,
        result: prior.result,
        ...(prior.error ? { error: prior.error } : {}),
      };
    }
    if (prior.approval_status === 'approved') {
      throw new PlanApprovalBoundaryError(
        `Plan step '${params.step.id}' is approved but its execution outcome is unavailable`,
      );
    }
    throw new PlanApprovalBoundaryError(
      `Plan step '${params.step.id}' approval was ${prior.approval_status}`,
    );
  }

  try {
    return await executeActionDirect(
      params.step.tool,
      canonicalParams,
      params.orgId,
      params.userId,
      params.conversationId,
      params.approvalTier,
      {
        agentEmployeeId: params.agentEmployeeId ?? undefined,
        source: 'plan',
        planId: params.planId,
        planStepId: params.step.id,
        runtimeRequestKey: requestKey,
        forceApproval: true,
      },
    );
  } catch (error) {
    throw new PlanApprovalBoundaryError((error as Error).message);
  }
}

type PlanStepRun = typeof agentActions.$inferSelect;
const runDone = (run: PlanStepRun) => Boolean(run.executed_at && !run.error);
const runRefusedForGood = (run: PlanStepRun) => Boolean(run.executed_at && run.error
  && (isTerminalRefusalResult(run.result) || run.error === CONNECTED_TOOL_UNAVAILABLE_ERROR));

/**
 * The steps of a plan that were approved or begun and keep that outcome (earlierRun, executeReviewedPlanDependency):
 * done, refused for good, or not known. With another tool or input they would never run. One that failed may be mended.
 */
export async function startedPlanSteps(executor: Pick<typeof db, 'select'>, orgId: string, userId: string, planId: string): Promise<Set<string>> {
  const runs = await executor.select().from(agentActions).where(and(
    eq(agentActions.org_id, orgId), eq(agentActions.user_id, userId), eq(agentActions.plan_id, planId),
    eq(agentActions.source, 'plan'), eq(agentActions.approval_status, 'approved'),
  ));
  return new Set(runs.filter((run) => run.plan_step_id && (runDone(run) || runRefusedForGood(run)
    || (!run.executed_at && !run.error) || run.error === APPROVAL_INTERRUPTED_ERROR || isInterruptedApproval(run))).map((run) => run.plan_step_id!));
}

/**
 * What the earlier runs of this step came to, with or without an approval of its own, when it needs none now: a step
 * that was done is not done again, and one that ended in a final refusal keeps that answer. Null when there was none,
 * when it was approved and has not begun, or when it failed and may be tried again. App records keep their own
 * idempotency key (executeActionDirect).
 */
async function earlierRun(orgId: string, userId: string, planId: string, step: PlanStep): Promise<PlanWriteResult | null> {
  if (isModuleWriteAction(step.tool) || isModuleTaskLinkWriteAction(step.tool) || isModuleRecordBulkCreateAction(step.tool)) return null;
  const runs = await db.select().from(agentActions).where(and(
    eq(agentActions.org_id, orgId), eq(agentActions.user_id, userId), eq(agentActions.plan_id, planId), eq(agentActions.plan_step_id, step.id),
    eq(agentActions.source, 'plan'), eq(agentActions.action, step.tool), eq(agentActions.approval_status, 'approved'),
  ));
  const done = runs.find(runDone);
  if (done) return { actionId: done.id, success: true, result: done.result };
  // Only a run that needed no approval begins as its row is written. An approval marks the row when it begins the step,
  // and until it ends the row can hold the text it waited with as its error.
  const outcomeUnknown = runs.some((run) => run.error === APPROVAL_INTERRUPTED_ERROR || isInterruptedApproval(run)
    || (!run.executed_at && !run.error && run.runtime_request_key === null));
  if (!outcomeUnknown) {
    const refused = runs.find(runRefusedForGood);
    return refused ? { actionId: refused.id, success: false, result: refused.result, error: refused.error! } : null;
  }
  throw new PlanApprovalBoundaryError(`Plan step '${step.id}' was started before and its outcome is not known. Check whether it was done before you go on with the rest.`);
}

/**
 * The job of a plan failed for good: a plan that is not over is paused and says so, instead of looking as if it still ran.
 * Not one that somebody resumed meanwhile, which has a job of its own, and not one whose worker is only slow: it still holds
 * the plan (executePlan) and writes the outcome itself. A step that had begun waits again; what it did is known (earlierRun). A run in
 * the name of anybody but its maker was refused, and changes nothing here either.
 */
export async function pauseGivenUpPlan(orgId: string, planId: string, userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    if (!await holdPlan(tx, orgId, planId)) return;
    await tx.update(agentPlans)
      .set({ status: 'paused', error: PLAN_GAVE_UP_ERROR, steps: begunStepsWaitAgainSql(), updated_at: new Date() })
      .where(and(eq(agentPlans.id, planId), eq(agentPlans.org_id, orgId), eq(agentPlans.user_id, userId), inArray(agentPlans.status, ['approved', 'executing']),
        sql`NOT EXISTS (SELECT 1 FROM job_queue WHERE queue = 'agent-jobs' AND name = 'plan-executor' AND status IN ('pending', 'running') AND data->>'planId' = ${planId})`));
  });
}

/** One worker at a time runs a plan, and holds this lock while it does. */
const planLockKey = (orgId: string, planId: string) => `agent-plan:${orgId}:${planId}`;

/** Takes that lock until the transaction ends. False when a worker has it. */
export async function holdPlan(tx: CoreDatabaseTransaction, orgId: string, planId: string): Promise<boolean> {
  const { rows: [lock] } = await tx.execute<{ free: boolean }>(sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${planLockKey(orgId, planId)}, 0)) AS free`);
  return lock?.free === true;
}

/** The steps of a stored plan that stops, with the one that was under way waiting again. */
function begunStepsWaitAgainSql() {
  return sql`(select coalesce(jsonb_agg(case when step ->> 'status' = 'running' then step || '{"status":"pending"}'::jsonb else step end order by place), '[]'::jsonb)
    from jsonb_array_elements(${agentPlans.steps}) with ordinality listed(step, place))`;
}

// Older plans only record which failures were passed through the cursor.
// Preserve that information before an edit or a progress write moves it.
export function stepsWithPassedFailures(steps: PlanStep[], cursor: number): PlanStep[] {
  return steps.map((step, i) => step?.status === 'failed' && i < cursor
    ? { ...step, failure_passed: true }
    : step);
}

function isSettledPlanStep(step: PlanStep): boolean {
  return step.status === 'completed' || step.status === 'skipped'
    || step.status === 'skipped_due_to_failure'
    || (step.status === 'failed' && step.failure_passed === true);
}

export function earliestUnfinishedStepIndex(steps: readonly PlanStep[]): number {
  const index = steps.findIndex((step) => !isSettledPlanStep(step));
  return index < 0 ? steps.length : index;
}

export async function executePlan(
  planId: string,
  orgId: string,
  userId: string,
  onEvent?: (event: PlanEvent) => void,
): Promise<void> {
  return withDbAdvisoryLock(
    planLockKey(orgId, planId),
    () => executePlanUnlocked(planId, orgId, userId, onEvent),
  );
}

// ─── Reference Resolution ───

/**
 * Replace $step.{stepId}.result.{fieldPath} references in params with actual
 * values from completed step results stored in context.
 */
export function resolveStepReferences(
  params: Record<string, any>,
  context: PlanContext,
): Record<string, any> {
  const resolved: Record<string, any> = {};
  for (const [key, value] of Object.entries(params)) {
    resolved[key] = resolveValue(value, context);
  }
  return resolved;
}

function resolveValue(value: any, context: PlanContext): any {
  if (typeof value === 'string') {
    // Full replacement: entire value is a reference
    const fullMatch = value.match(/^\$step\.([^.]+)\.result\.(.+)$/);
    if (fullMatch) {
      const [, stepId, fieldPath] = fullMatch;
      return getNestedValue(context[stepId!]?.result, fieldPath!);
    }
    // Inline replacement: references embedded in a larger string
    return value.replace(/\$step\.([^.]+)\.result\.([^\s}]+)/g, (_match, stepId, fieldPath) => {
      const val = getNestedValue(context[stepId]?.result, fieldPath);
      return val !== undefined ? String(val) : _match;
    });
  }
  if (Array.isArray(value)) {
    return value.map((v) => resolveValue(v, context));
  }
  if (value && typeof value === 'object') {
    return resolveStepReferences(value, context);
  }
  return value;
}

function getNestedValue(obj: any, path: string): any {
  if (obj === undefined || obj === null) return undefined;
  const parts = path.split('.');
  let current = obj;
  for (const part of parts) {
    if (current === undefined || current === null) return undefined;
    current = current[part];
  }
  return current;
}

// ─── Condition Evaluation ───

/**
 * Evaluate a step condition against the current plan context.
 * Returns true if the step should execute.
 */
export function evaluateCondition(
  condition: StepCondition,
  context: PlanContext,
): boolean {
  const fieldValue = resolveValue(condition.field, context);

  switch (condition.operator) {
    case 'eq':
      return fieldValue === condition.value;
    case 'neq':
      return fieldValue !== condition.value;
    case 'gt':
      return typeof fieldValue === 'number' && fieldValue > condition.value;
    case 'lt':
      return typeof fieldValue === 'number' && fieldValue < condition.value;
    case 'contains':
      if (typeof fieldValue === 'string') return fieldValue.includes(condition.value);
      if (Array.isArray(fieldValue)) return fieldValue.includes(condition.value);
      return false;
    case 'empty':
      return (
        fieldValue === undefined ||
        fieldValue === null ||
        fieldValue === '' ||
        (Array.isArray(fieldValue) && fieldValue.length === 0)
      );
    case 'not_empty':
      return (
        fieldValue !== undefined &&
        fieldValue !== null &&
        fieldValue !== '' &&
        !(Array.isArray(fieldValue) && fieldValue.length === 0)
      );
    default:
      return true;
  }
}

// ─── Plan Creation ───

export interface CreatePlanRowInput {
  org_id: string;
  user_id: string;
  conversation_id?: string | null;
  agent_employee_id?: string | null;
  /**
   * Task 3.2 — if the plan was created in response to a chat message,
   * this id threads through to every write-action step as
   * params.source_message_id so the created tasks/messages link back.
   */
  source_message_id?: string | null;
  /** 'api': made by a person through POST /api/agent-plans (DFX3 F2). */
  created_via?: 'api';
  title: string;
  description?: string | null;
  steps: PlanStep[];
  /**
   * Task 3.9 — stop on the first step failure and mark later steps
   * 'skipped_due_to_failure' instead of invoking the agent-recovery path.
   * Defaults to false.
   */
  fail_fast?: boolean;
  /**
   * Task 3.9 — when fail_fast is also true, reverse every successful
   * write-action step before stopping. Defaults to false.
   */
  rollback_on_fail?: boolean;
  /**
   * Task 3.10 — if the plan is bound to a task, every step-progress
   * event carries this id so the task-detail UI can render a live strip.
   */
  task_id?: string | null;
  /** The parent plan's task governs who reads steps without receiving progress events. */
  origin_task_id?: string;
}

/**
 * Persist a new plan as a draft.
 *
 * This is the single source of truth for plan creation — used by both the
 * REST POST handler and the create_plan tool case in executeToolCall.
 *
 * It does NOT approve or execute the plan.  Execution is a separate concern
 * handled by executePlan() after the user approves the plan.
 */
export async function createPlanRow(
  input: CreatePlanRowInput,
): Promise<{ plan_id: string; status: 'draft' }> {
  if (input.agent_employee_id != null) {
    // First, so the answer is the same for every agent id.
    if (await isWorkspaceGuest(input.org_id, input.user_id)) throw new PlanAccessError(PLAN_EMPLOYEE_FOR_MEMBERS_ERROR);
    if (!input.agent_employee_id || !await getActiveAgentToolPolicy(input.org_id, input.agent_employee_id)) {
      throw new PlanAccessError(PLAN_EMPLOYEE_UNAVAILABLE_ERROR);
    }
    await assertPlanEmployeeBindable(input.org_id, input.agent_employee_id, input.user_id);
  }
  await assertPlanStepsAllowedFor(input.org_id, input.user_id, input.steps, input.agent_employee_id);
  // Fix round 1 (I2): no document text is stored in any step, from creation on.
  const steps = planStepsForStorage(input.steps).map((step) => ({
    ...step,
    approved_by_user_id: undefined,
    status: 'pending' as const,
  }));

  const initialContext: Record<string, unknown> = {};
  if (input.source_message_id) initialContext.source_message_id = input.source_message_id;
  if (input.task_id) initialContext.task_id = input.task_id;
  if (input.origin_task_id) initialContext.origin_task_id = input.origin_task_id;
  // A person made it through the plan route (DFX3 F2: such a plan may name no room).
  if (input.created_via === 'api') initialContext.created_via = 'api';

  const [plan] = await db
    .insert(agentPlans)
    .values({
      org_id: input.org_id,
      user_id: input.user_id,
      agent_employee_id: input.agent_employee_id ?? null,
      conversation_id: input.conversation_id ?? null,
      title: input.title,
      description: input.description ?? null,
      steps,
      status: 'draft',
      current_step: 0,
      context: initialContext,
      fail_fast: input.fail_fast ?? false,
      rollback_on_fail: input.rollback_on_fail ?? false,
    })
    .returning({ id: agentPlans.id, status: agentPlans.status });

  return { plan_id: plan!.id, status: 'draft' };
}

// ─── Plan Execution ───

/**
 * Main plan execution loop.
 *
 * 1. Load plan from DB
 * 2. Load trust level
 * 3. For each step: check deps, evaluate conditions, execute or pause
 * 4. On failure: ask agent for alternative. If ESCALATE → pause.
 * 5. Store results in context for downstream step references.
 */
async function executePlanUnlocked(
  planId: string,
  orgId: string,
  userId: string,
  onEvent?: (event: PlanEvent) => void,
): Promise<void> {
  const scope = planScope(planId, orgId, userId);

  // 1. Load plan
  const [initialPlan] = await db
    .select()
    .from(agentPlans)
    .where(scope)
    .limit(1);

  if (!initialPlan) throw new Error(`Plan ${planId} not found`);
  if (initialPlan.status !== 'approved' && initialPlan.status !== 'executing') {
    // Duplicate queued workers are serialized by the plan lock. Once the
    // first has paused or finished, a follower has no remaining work.
    if (initialPlan.status === 'paused' || initialPlan.status === 'completed' || initialPlan.status === 'failed') return;
    throw new Error(`Plan ${planId} cannot be executed in status '${initialPlan.status}'`);
  }

  // 2. Load trust level
  let trustLevel: TrustLevel = 'standard';
  if (initialPlan.agent_employee_id) {
    const employeePolicy = await getActiveAgentToolPolicy(orgId, initialPlan.agent_employee_id);
    if (!employeePolicy || !await planMayRun(orgId, planId)) {
      // Trying again would change nothing, so it says why it waits (resuming asks the same again).
      const [paused] = await db.update(agentPlans)
        .set({ status: 'paused', error: PLAN_EMPLOYEE_UNAVAILABLE_ERROR, steps: begunStepsWaitAgainSql(), updated_at: new Date() })
        .where(and(scope, inArray(agentPlans.status, ['approved', 'executing'])))
        .returning({ id: agentPlans.id });
      if (paused) onEvent?.({ type: 'plan:pause', data: { reason: 'agent_unavailable' } });
      return;
    }
    trustLevel = employeePolicy.trustLevel;
  } else {
    const [org] = await db
      .select({ trust_level: orgs.trust_level })
      .from(orgs)
      .where(eq(orgs.id, orgId))
      .limit(1);
    if (org?.trust_level) {
      trustLevel = org.trust_level as TrustLevel;
    }
  }

  // 3. Claim plan into executing only while it is still approved or executing,
  // and work from the claimed row so steps and context are current.
  const [plan] = await db
    .update(agentPlans)
    .set({ status: 'executing', updated_at: new Date() })
    .where(and(scope, inArray(agentPlans.status, ['approved', 'executing'])))
    .returning();
  if (!plan) return;

  // Every document step and its context entry rebuilt from the allowlist,
  // whenever the plan was stored (I2); a step not yet run keeps the literals
  // written for it (fix round 2). The first progress write below stores it so.
  const rebuilt = planWithDocumentReferences({ steps: plan.steps, context: plan.context, status: plan.status }, { literals: true, freeText: true });
  const steps = stepsWithPassedFailures(rebuilt.steps as PlanStep[], plan.current_step ?? 0);
  const context: PlanContext = (rebuilt.context as PlanContext) ?? {};
  const planStepIds: ReadonlySet<string> = new Set(steps.map((candidate) => candidate.id));
  // M7 (rule C4): a document tool's full result, for this run's later steps
  // only. The plan row keeps its references (completeStep).
  const liveResults: PlanContext = {};
  const readableContext = (): PlanContext => ({ ...context, ...liveResults });
  // A step reads as the agent the plan is given to. Defty reads as the person who asks, also when the plan names its row.
  const asDefty = await answersAsDefty(orgId, plan.agent_employee_id);
  const readForStep = async (tool: string, params: Record<string, any>, origin?: Parameters<typeof executeToolCall>[6]) => {
    const refused = asDefty ? await agentToolPolicyError(orgId, plan.agent_employee_id, tool) : null;
    // A further plan is given to the same row, so that it follows the same settings.
    const agentId = asDefty && tool !== 'create_plan' ? undefined : plan.agent_employee_id ?? undefined;
    return refused ? { result: { error: refused, code: AGENT_TOOL_REFUSED } } : executeToolCall(
      tool, params, orgId, userId, plan.conversation_id ?? undefined, agentId, origin,
    );
  };
  // Fix round 2: a step naming a document read that completed in an earlier
  // run reads it again now, as the creator, through the same access-checked
  // read tool (the plan kept its ids only). A read that can't be made again
  // (a search keeps no words once run) leaves the reference unresolved.
  const readAgainFor = async (value: unknown): Promise<void> => {
    for (const stepId of referencedStepIds(value)) {
      if (liveResults[stepId]) continue;
      const source = steps.find((candidate) => candidate.id === stepId);
      if (!source || source.status !== 'completed' || !REREADABLE_STEP_TOOLS.has(source.tool)) continue;
      try {
        const { result } = await readForStep(source.tool, { ...source.params });
        liveResults[stepId] = { result };
      } catch {
        // Unresolved: a document write that needs it can't run (PLAN_DOCUMENT_TEXT_ERROR).
      }
    }
  };
  // A plan that ends keeps no literal either (fix round 2).
  // Stored: the creator's free text is kept (consult S-F2 projects it per viewer).
  const settledPlan = () => planWithDocumentReferences({ steps, context }, { freeText: true });
  const completeStep = (step: PlanStep, ranWith: Record<string, any>, result: unknown) => {
    step.status = 'completed';
    delete step.error;
    delete step.failure_passed;
    liveResults[step.id] = { result };
    const kept = documentStepForStorage(step.tool, ranWith, result);
    if (kept) {
      step.params = kept.params as Record<string, any>;
      step.result = kept.result;
      step.content_omitted = true;
      context[step.id] = { result: kept.result };
    } else {
      step.result = result;
      context[step.id] = { result };
    }
  };
  const connectedStepsRefused = steps.some((candidate) => isConnectedToolName(candidate.tool))
    && await isWorkspaceGuest(orgId, userId);
  // M7 fix round 5: a plan stored before the rule still never hands a draft step to an employee.
  const draftStepsRefused = steps.some((candidate) => isDraftTextAction(candidate.tool))
    && await draftStepsWouldReachEmployee(orgId, plan.user_id, plan.agent_employee_id);
  const startIdx = earliestUnfinishedStepIndex(steps);
  const failFast = plan.fail_fast === true;
  const rollbackOnFail = plan.rollback_on_fail === true;
  // Task 3.10 — if the plan is bound to a task, progress events carry the
  // task_id so the task-detail UI can render a live status strip.
  const origin = plan.context as Record<string, unknown> | null;
  const planTaskId = typeof origin?.task_id === 'string' ? origin.task_id : null;
  const originTaskId = typeof origin?.origin_task_id === 'string' ? origin.origin_task_id : planTaskId ?? undefined;
  const totalSteps = steps.length;
  // Readers of the task receive step position, description, and status;
  // non-reading org members receive ids and status only (emitTaskAgentProgress).
  const emitTaskProgress = (
    stepIndex: number,
    _stepDescription: string,
    status: 'started' | 'completed' | 'failed',
    _error?: string,
  ) => {
    if (!planTaskId) return;
    emitTaskAgentProgress(orgId, {
      task_id: planTaskId,
      agent_employee_id: plan.agent_employee_id ?? null,
      step_index: stepIndex,
      step_description: `Step ${stepIndex + 1} of ${totalSteps}`,
      status,
      total_steps: totalSteps,
    });
  };

  const updateIfExecuting = async (
    values: Partial<typeof agentPlans.$inferInsert>,
    event: PlanEvent,
  ): Promise<void> => {
    if (await updateExecutingPlan(planId, orgId, userId, values)) onEvent?.(event);
    else await emitCurrentExternalStop(planId, orgId, userId, onEvent, event.stepId);
  };

  for (let i = startIdx; i < steps.length; i++) {
    // Check if plan was paused or aborted externally
    const [currentPlan] = await db
      .select({ status: agentPlans.status })
      .from(agentPlans)
      .where(planScope(planId, orgId, userId))
      .limit(1);

    if (!currentPlan || currentPlan.status !== 'executing') {
      emitExternalStop(onEvent, currentPlan?.status);
      return;
    }

    const step = steps[i]!;
    // Keep step results separate from the plan's room and task references.
    if (RESERVED_PLAN_CONTEXT_KEYS.has(step.id)) {
      const reserved = `Plan step id '${step.id}' is reserved`;
      await updateIfExecuting(
        { status: 'paused', error: reserved },
        { type: 'plan:pause', stepId: step.id, data: { reason: 'approval_boundary_failed', error: reserved } },
      );
      return;
    }

    // A plan given to an agent looks at nothing more, its conditions included,
    // once its maker may not give the agent work. Asked again when the step starts.
    if (plan.agent_employee_id) {
      const mayGoOn = await claimPlanStep(planId, orgId, userId);
      if (mayGoOn !== 'ok') {
        emitClaimRefusal(onEvent, mayGoOn);
        return;
      }
    }

    // A newly inserted step can precede work that already finished.
    if (isSettledPlanStep(step)) continue;

    // CONN-A1 (fix round 1): a plan stored before write_canvas was retired
    // stops at that step whatever gates it. Its dependencies and condition
    // are not looked at: a condition would read again the documents it names,
    // and a false one (or an unmet dependency) would let the plan go on past
    // the step. It goes straight to the step's refusal in the try block below,
    // which pauses the plan as any approval boundary does.
    const retiredStep = step.tool === 'write_canvas';

    // Check dependencies
    if (!retiredStep && step.depends_on?.length) {
      const allDepsCompleted = step.depends_on.every((depId) => {
        const depStep = steps.find((s) => s.id === depId);
        return depStep?.status === 'completed' || depStep?.status === 'skipped';
      });
      if (!allDepsCompleted) {
        step.status = 'failed';
        step.error = 'Dependencies not met';
        step.failure_passed = true;
        if (!await updatePlanProgress(planId, orgId, userId, steps, context, i + 1)) {
          await emitCurrentExternalStop(planId, orgId, userId, onEvent, step.id);
          return;
        }
        onEvent?.({ type: 'step:fail', stepId: step.id, data: { error: step.error } });
        continue;
      }
    }

    // Evaluate condition
    if (!retiredStep && step.condition) {
      await readAgainFor(step.condition.field);
      const shouldRun = evaluateCondition(step.condition, readableContext());
      if (!shouldRun) {
        step.status = 'skipped';
        if (!await updatePlanProgress(planId, orgId, userId, steps, context, i + 1)) {
          await emitCurrentExternalStop(planId, orgId, userId, onEvent, step.id);
          return;
        }
        onEvent?.({ type: 'step:skip', stepId: step.id });
        continue;
      }
    }

    // Mark step running (announced only after the step's claim, below)
    const originalParams = step.params;
    step.status = 'running';
    if (!await updatePlanProgress(planId, orgId, userId, steps, context, i)) {
      await emitCurrentExternalStop(planId, orgId, userId, onEvent, step.id);
      return;
    }

    try {
      // CONN-A1: a plan stored before write_canvas was retired stops at that
      // step (`retiredStep` above), before anything it names is read again or written.
      if (retiredStep) throw new PlanApprovalBoundaryError(WRITE_CANVAS_RETIRED_ERROR);
      if (draftStepsRefused && isDraftTextAction(step.tool)) throw new PlanApprovalBoundaryError(PLAN_DRAFT_STEP_EMPLOYEE_ERROR);
      await readAgainFor(step.params);
      const resolvedParams = resolveStepReferences(step.params, readableContext());
      if (plan.agent_employee_id && (step.tool === 'document_send' || step.tool === 'workspace_plan_import')) {
        // These proposals are reviewed against their source message, which an
        // employee records through its own document_send / workspace_plan_import tools.
        throw new PlanApprovalBoundaryError(`'${step.tool}' is proposed by the employee's own tool with its source message, not as a plan step`);
      }
      if (connectedStepsRefused && isConnectedToolName(step.tool)) {
        throw new PlanApprovalBoundaryError(CONNECTED_TOOL_UNAVAILABLE_ERROR);
      }
      // M7: a plan made before the rule, or written around it, still never edits a document.
      if (step.tool === DOCUMENT_EDIT_ACTION) throw new PlanApprovalBoundaryError(PLAN_DOCUMENT_EDIT_ERROR);
      if (step.tool === 'comment_on_document') throw new PlanApprovalBoundaryError(PLAN_DOCUMENT_COMMENT_ERROR);
      const mcpToolPolicy = step.tool.startsWith('mcp__')
        ? (await getMCPToolsForAgent(orgId, plan.agent_employee_id ?? undefined))
          .find((tool) => tool.name === step.tool)
        : undefined;
      if (step.tool.startsWith('mcp__') && !mcpToolPolicy) {
        throw new Error(`MCP tool '${step.tool}' is unavailable or disabled`);
      }
      const isWriteAction = ACTION_TOOLS.has(step.tool)
        || Boolean(mcpToolPolicy && (
          mcpToolPolicy.isWrite
          || mcpToolPolicy.approvalTierMapped !== 'auto'
          || isDestructiveAction(mcpToolPolicy.name, resolvedParams, mcpToolPolicy.annotations)
        ));
      const approvalTierOverride = mcpToolPolicy?.approvalTierMapped;

    // Task 3.2 — if the plan was created in response to a chat message,
    // the triggering message id was stashed in context at createPlanRow
    // time. Thread it into every write-action step so created tasks etc
    // link back to the source message without the planner having to echo
    // it in every step's params.
    const planSourceMessageId =
      typeof (context as any)?.source_message_id === 'string'
        ? ((context as any).source_message_id as string)
        : null;
    if (isWriteAction && !isModuleWriteAction(step.tool) && planSourceMessageId && !resolvedParams.source_message_id) {
      resolvedParams.source_message_id = planSourceMessageId;
    }

      // A step that already has an approval row that was not approved
      // (pending, rejected, or expired, e.g. cancelled when its requester lost
      // the room: DFX2) is never run directly, whatever the tool's current
      // classification or the trust level: it keeps waiting or stops the plan.
      const [priorDecision] = await db.select({
        id: agentActions.id, status: agentActions.approval_status, key: agentActions.runtime_request_key,
        tier: agentActions.approval_tier, error: agentActions.error,
      }).from(agentActions).where(and(
        eq(agentActions.org_id, orgId),
        eq(agentActions.user_id, userId),
        eq(agentActions.plan_id, planId),
        eq(agentActions.plan_step_id, step.id),
        eq(agentActions.source, 'plan'),
        sql`${agentActions.approval_status} <> 'approved'`,
      )).limit(1);
      // A row queued by the direct path carries no request key; the reviewed
      // path would read that as changed input, so its state is honoured here.
      if (priorDecision && priorDecision.key === null && priorDecision.status !== 'pending') {
        throw new PlanApprovalBoundaryError(`Plan step '${step.id}' approval was ${priorDecision.status}`);
      }
      // Check 13: the step starts only while the plan is executing and its
      // creator still reads its rooms, checked under the creator's room-access
      // lock, so a loss cannot commit between this check and the start.
      const claim = await claimPlanStep(planId, orgId, userId);
      if (claim !== 'ok') {
        emitClaimRefusal(onEvent, claim);
        return;
      }
      onEvent?.({ type: 'step:start', stepId: step.id });
      emitTaskProgress(i, step.description, 'started');

      if (!isWriteAction && !priorDecision) {
        // Read-only tool — execute directly
        const { result } = await readForStep(
          step.tool,
          resolvedParams,
          // A child plan keeps the original task across generations. Only the parent streams progress to it.
          step.tool === 'create_plan'
            ? {
              sourceMessageId: planSourceMessageId ?? undefined,
              originTaskId,
              createdVia: origin?.created_via === 'api' ? 'api' : undefined,
            }
            : undefined,
        );
        if ((result as { error?: unknown } | null)?.error === CONNECTED_TOOL_UNAVAILABLE_ERROR) {
          throw new PlanApprovalBoundaryError(CONNECTED_TOOL_UNAVAILABLE_ERROR);
        }
        const refused = refusedLookup(result);
        if (refused) throw new Error(refused);
        completeStep(step, resolvedParams, result);
      } else {
        // Write action — check if it's a dependency and if it should auto-execute
        const isDependency = steps.some(
          (s, idx) => idx > i && s.depends_on?.includes(step.id),
        );
        const autoExec = shouldAutoExecute(step.tool, trustLevel, resolvedParams, approvalTierOverride, mcpToolPolicy?.annotations);
        // A destructive step always needs its own approval, even as a leaf
        // step of an approved plan; it goes through the reviewed path.
        const destructiveStep = isDestructiveAction(step.tool, resolvedParams, mcpToolPolicy?.annotations);

        const tier = getApprovalTier(step.tool, approvalTierOverride);
        // A document's text is a literal written for the plan or a reference
        // resolved as the creator now (I2, fix round 2), else the step can't run.
        if (!priorDecision && documentStepTextUnavailable(step.tool, step.params, resolvedParams, planStepIds)) {
          throw new PlanApprovalBoundaryError(PLAN_DOCUMENT_TEXT_ERROR);
        }
        // Nobody is asked to approve a task that has no project to go to, and
        // trying the step again cannot help. A step with an action row of its
        // own was already reviewed or run: its outcome stands.
        if (step.tool === 'create_task') {
          const [ownAction] = await db.select({ id: agentActions.id }).from(agentActions)
            .where(and(eq(agentActions.org_id, orgId), eq(agentActions.plan_id, planId), eq(agentActions.plan_step_id, step.id)))
            .limit(1);
          const noProject = ownAction ? null : await noProjectForNewTask(orgId, userId, plan.agent_employee_id);
          if (noProject) throw new PlanApprovalBoundaryError(noProject);
        }
        const runsDirectly = !priorDecision && (autoExec || (!isDependency && !destructiveStep));
        const execResult = priorDecision && priorDecision.key === null
          // Still pending (checked above): keep waiting on that row.
          ? { actionId: priorDecision.id, success: false, result: null, requiresApproval: true,
            error: priorDecision.error ?? 'Action requires human approval', approvalTier: priorDecision.tier }
          : runsDirectly
          ? await earlierRun(orgId, userId, planId, step) ?? await executeActionDirect(
            step.tool,
            resolvedParams,
            orgId,
            userId,
            plan.conversation_id,
            tier,
            {
              agentEmployeeId: plan.agent_employee_id ?? undefined,
              source: 'plan',
              planId,
              planStepId: step.id,
            },
          )
          : await executeReviewedPlanDependency({
            planId,
            step,
            resolvedParams,
            orgId,
            userId,
            conversationId: plan.conversation_id,
            agentEmployeeId: plan.agent_employee_id,
            approvalTier: tier,
          });

        // A failure is kept with its action, so that trying the step again is told apart from a step whose outcome is not known.
        if (runsDirectly && !execResult.success && !execResult.requiresApproval) {
          await db.update(agentActions).set({ error: execResult.error ?? 'Action execution failed' })
            .where(and(eq(agentActions.id, execResult.actionId), eq(agentActions.org_id, orgId), isNull(agentActions.error), isNull(agentActions.executed_at)));
        }

        if (execResult.success) {
          completeStep(step, resolvedParams, execResult.result);
        } else if (execResult.requiresApproval) {
          step.status = 'waiting_approval';
          step.error = execResult.error;
          const waitingOutcome = await recordWaitingApprovalProgress(planId, orgId, userId, steps, context, i, step);
          if (waitingOutcome === 'waiting') {
            onEvent?.({
              type: 'plan:pause',
              stepId: step.id,
              data: {
                reason: 'approval_required',
                tool: step.tool,
                action_id: execResult.actionId,
                approval_tier: execResult.approvalTier,
              },
            });
          } else {
            emitExternalStop(
              onEvent,
              waitingOutcome === 'paused' ? 'paused' : waitingOutcome === 'aborted' ? 'failed' : undefined,
              step.id,
            );
          }
          return;
        } else if (execResult.error === CONNECTED_TOOL_UNAVAILABLE_ERROR) {
          throw new PlanApprovalBoundaryError(CONNECTED_TOOL_UNAVAILABLE_ERROR);
        } else {
          throw new Error(execResult.error || 'Action execution failed');
        }
      }

      const progressOutcome = await recordCompletedStepProgress(planId, orgId, userId, steps, context, i, step, originalParams);
      onEvent?.({ type: 'step:complete', stepId: step.id, data: step.result });
      emitTaskProgress(i, step.description, 'completed');
      if (progressOutcome !== 'executing') {
        emitExternalStop(
          onEvent,
          progressOutcome === 'paused' ? 'paused' : progressOutcome === 'aborted' ? 'failed' : undefined,
        );
        return;
      }

    } catch (err) {
      const errorMsg = (err as Error).message;
      // DFX3: nothing more happens for a plan whose creator lost a room (no
      // progress, no recovery, no fail-fast rollback), even when the step
      // failed before its claim.
      const stillCurrent = await claimPlanStep(planId, orgId, userId).catch(() => 'stopped' as const);
      if (stillCurrent !== 'ok') {
        emitClaimRefusal(onEvent, stillCurrent, step.id);
        return;
      }
      emitTaskProgress(i, step.description, 'failed', errorMsg);

      if (err instanceof PlanApprovalBoundaryError) {
        step.status = 'failed';
        step.error = errorMsg;
        delete step.failure_passed;
        await updateIfExecuting(
          { steps, context, current_step: i, status: 'paused', error: errorMsg },
          { type: 'plan:pause', stepId: step.id, data: { reason: 'approval_boundary_failed', error: errorMsg } },
        );
        return;
      }

      // Task 3.9 — fail-fast mode short-circuits the recovery path, marks
      // every later step 'skipped_due_to_failure', and optionally rolls
      // back successful writes before stopping.
      if (failFast) {
        step.status = 'failed';
        step.error = errorMsg;
        for (let j = i + 1; j < steps.length; j++) {
          if (!isSettledPlanStep(steps[j]!)) steps[j]!.status = 'skipped_due_to_failure';
        }
        if (rollbackOnFail) {
          await rollbackCompletedSteps(steps.slice(0, i), orgId);
        }
        await updateIfExecuting(
          { ...settledPlan(), current_step: i, status: 'failed', error: errorMsg },
          { type: 'plan:fail', stepId: step.id, data: { reason: 'fail_fast', error: errorMsg, rolled_back: rollbackOnFail } },
        );
        return;
      }

      // Ask agent for alternative
      try {
        const orgRow = await db
          .select({ name: orgs.name })
          .from(orgs)
          .where(eq(orgs.id, orgId))
          .limit(1);

        const recovery = await runAgentQuery({
          content: `Step "${step.description}" using tool "${step.tool}" failed with error: ${errorMsg}. The plan is "${plan.title}". Should I try an alternative approach, skip this step, or escalate? If you have an alternative, explain what tool and params to use. If not, respond with ESCALATE.`,
          orgId,
          userId,
          orgName: orgRow[0]?.name ?? 'Unknown',
          mode: 'background',
          agentEmployeeId: plan.agent_employee_id ?? undefined,
          trustLevelOverride: trustLevel,
          // Only the text recommendation is used: no tool runs from here
          // (check 13: nothing runs for a creator who lost the plan's room).
          toolPolicy: 'none',
          // Nor is the answer, which can quote the step, kept as a note.
          durableNotes: false,
        });

        if (recovery.text.includes('ESCALATE')) {
          step.status = 'failed';
          step.error = errorMsg;
          delete step.failure_passed;
          await updateIfExecuting(
            { steps, context, current_step: i, status: 'paused' },
            { type: 'plan:pause', stepId: step.id, data: { reason: 'step_failed_escalated', error: errorMsg } },
          );
          return;
        }

        // Agent provided an alternative — mark step as failed but continue
        step.status = 'failed';
        step.error = errorMsg;
        step.failure_passed = true;
        context[step.id] = { result: { error: errorMsg, recovery: recovery.text } };
        if (!await updatePlanProgress(planId, orgId, userId, steps, context, i + 1)) {
          await emitCurrentExternalStop(planId, orgId, userId, onEvent, step.id);
          return;
        }
        onEvent?.({
          type: 'step:fail',
          stepId: step.id,
          data: { error: errorMsg, recovery: recovery.text },
        });
      } catch {
        // Recovery itself failed — pause the plan
        step.status = 'failed';
        step.error = errorMsg;
        delete step.failure_passed;
        await updateIfExecuting(
          { steps, context, current_step: i, status: 'paused' },
          { type: 'plan:pause', stepId: step.id, data: { reason: 'step_failed', error: errorMsg } },
        );
        return;
      }
    }
  }

  // A recovery response may let the loop inspect later steps, but it cannot
  // convert a failed or dependency-blocked step into a successful plan.
  const failedSteps = steps.filter(
    (step) => step.status === 'failed' || step.status === 'skipped_due_to_failure',
  );
  if (failedSteps.length > 0) {
    const error = `${failedSteps.length} plan step${failedSteps.length === 1 ? '' : 's'} failed`;
    await updateIfExecuting(
      { status: 'failed', ...settledPlan(), current_step: steps.length, error },
      { type: 'plan:fail', data: { reason: 'step_failures', error } },
    );
    return;
  }

  const incompleteSteps = steps.filter(
    (step) => step.status !== 'completed' && step.status !== 'skipped',
  );
  if (incompleteSteps.length > 0) {
    const error = `${incompleteSteps.length} plan step${incompleteSteps.length === 1 ? '' : 's'} remained incomplete`;
    await updateIfExecuting(
      { status: 'paused', context, error },
      { type: 'plan:pause', data: { reason: 'incomplete_steps', error } },
    );
    return;
  }

  // All applicable steps completed or were conditionally skipped.
  await updateIfExecuting(
    { status: 'completed', ...settledPlan(), current_step: steps.length, error: null },
    { type: 'plan:complete' },
  );
}

// ─── Helpers ───

/**
 * Task 3.9 — reverse successful write-action steps on fail-fast + rollback.
 *
 * Strategies per tool:
 *   - create_task       → soft-delete the created task (is_deleted = true)
 *   - post_message      → mark the created message deleted
 *   - update_task_*     → no safe reversal without a pre-state snapshot; log
 *                         a warning and skip
 *
 * Read-only steps are skipped. Non-completed steps are skipped. Errors during
 * rollback are logged but never thrown — the plan is already failing and
 * rollback is best-effort.
 */
async function rollbackCompletedSteps(
  completedSteps: PlanStep[],
  orgId: string,
): Promise<void> {
  // Walk backwards so later writes are undone before earlier ones — matches
  // the normal "last-in, first-out" rollback ordering.
  for (let i = completedSteps.length - 1; i >= 0; i--) {
    const step = completedSteps[i]!;
    if (step.status !== 'completed') continue;
    if (!ACTION_TOOLS.has(step.tool)) continue;

    try {
      switch (step.tool) {
        case 'create_task': {
          const createdId = step.result?.task_id ?? step.result?.id;
          if (!createdId) {
            console.warn(`[plan-rollback] create_task step ${logId(step.id)} has no task_id in result; skipping`
            );
            break;
          }
          await db
            .update(tasks)
            .set({ is_deleted: true, updated_at: new Date() })
            .where(and(eq(tasks.id, createdId), eq(tasks.org_id, orgId), writableTaskCondition()));
          break;
        }
        case 'post_message': {
          const msgId = step.result?.message_id ?? step.result?.id;
          if (!msgId) {
            console.warn(`[plan-rollback] post_message step ${logId(step.id)} has no message_id in result; skipping`
            );
            break;
          }
          await db
            .update(messages)
            .set({ is_deleted: true, updated_at: new Date() })
            .where(and(eq(messages.id, msgId), eq(messages.org_id, orgId)));
          break;
        }
        default:
          // update_task_status, assign_task, add_knowledge, wiki_write,
          // set_due_date, set_priority, add_label, close_task, reopen_task,
          // add_dependency, remove_dependency — none of these can be safely
          // reversed without a pre-state snapshot we don't currently capture.
          console.warn(`[plan-rollback] tool "<redacted>" has no safe reversal; leaving step ${logId(step.id)} as-is`
          );
      }
    } catch (err) {
      console.warn(`[plan-rollback] step ${logId(step.id)} (<redacted>) rollback failed:`
      );
    }
  }
}

/** Context keys that are not step results. */
const RESERVED_PLAN_CONTEXT_KEYS = new Set(['source_message_id', 'task_id', 'origin_task_id', 'created_via']);

/** Why a plan went no further, as its live event says it. */
const CLAIM_REFUSED = { room_lost: 'source_room_access_lost', agent_unavailable: 'agent_unavailable' } as const;

type ClaimPlanStepResult = 'ok' | 'paused' | 'aborted' | 'stopped' | keyof typeof CLAIM_REFUSED;

const planScope = (planId: string, orgId: string, userId: string): SQL =>
  and(eq(agentPlans.id, planId), eq(agentPlans.org_id, orgId), eq(agentPlans.user_id, userId))!;

async function updateExecutingPlan(
  planId: string,
  orgId: string,
  userId: string,
  values: Partial<typeof agentPlans.$inferInsert>,
): Promise<boolean> {
  const [updated] = await db
    .update(agentPlans)
    .set({ ...values, updated_at: new Date() })
    .where(and(planScope(planId, orgId, userId), eq(agentPlans.status, 'executing')))
    .returning({ id: agentPlans.id });
  return Boolean(updated);
}

function emitExternalStop(
  onEvent: ((event: PlanEvent) => void) | undefined,
  status: string | undefined,
  stepId?: string,
): void {
  if (status === 'paused') {
    onEvent?.({ type: 'plan:pause', ...(stepId ? { stepId } : {}), data: { reason: 'externally paused' } });
  } else if (status === 'failed') {
    onEvent?.({ type: 'plan:fail', ...(stepId ? { stepId } : {}), data: { reason: 'externally aborted' } });
  }
}

async function emitCurrentExternalStop(
  planId: string,
  orgId: string,
  userId: string,
  onEvent: ((event: PlanEvent) => void) | undefined,
  stepId?: string,
): Promise<void> {
  if (!onEvent) return;
  const [current] = await db
    .select({ status: agentPlans.status })
    .from(agentPlans)
    .where(planScope(planId, orgId, userId))
    .limit(1);
  emitExternalStop(onEvent, current?.status, stepId);
}

function emitClaimRefusal(
  onEvent: ((event: PlanEvent) => void) | undefined,
  result: Exclude<ClaimPlanStepResult, 'ok'>,
  stepId?: string,
): void {
  if (result === 'paused') emitExternalStop(onEvent, 'paused', stepId);
  else if (result === 'aborted') emitExternalStop(onEvent, 'failed', stepId);
  else if (result === 'room_lost' || result === 'agent_unavailable') {
    onEvent?.({ type: 'plan:pause', ...(stepId ? { stepId } : {}), data: { reason: CLAIM_REFUSED[result] } });
  }
}

/**
 * Check 13: whether the next step may start. Under the creator's room-access
 * lock (shared; lib/room-access-lock.ts) the plan is read afresh: it must
 * still be executing, and its creator must still read its rooms. A plan
 * whose creator lost a room, or may not give its agent work any more, is paused with the reason (only while still
 * executing, so an abort is never undone), and a step that had not begun waits again. A loss that commits after this
 * returns lets this step finish, as an approval made before a loss does.
 */
async function claimPlanStep(planId: string, orgId: string, userId: string): Promise<ClaimPlanStepResult> {
  const scope = planScope(planId, orgId, userId);
  const [given] = await db.select({ makerId: agentPlans.user_id, agentId: agentPlans.agent_employee_id }).from(agentPlans)
    .where(scope).limit(1);
  if (!given) return 'stopped';
  const mayGiveWork = !given.agentId || await personMayGiveAgentWork(orgId, given.makerId, given.agentId);
  return db.transaction(async (tx) => {
    const [owner] = await tx.select({ userId: agentPlans.user_id }).from(agentPlans)
      .where(scope).limit(1);
    if (!owner) return 'stopped';
    await lockPlanRoomAccess(tx, orgId, owner.userId, planId);
    const [current] = await tx
      .select({ status: agentPlans.status, mayRun: planWorkAllowedSql(), keepsRooms: sql<boolean>`${planCreatorKeepsRoomsSql()}` })
      .from(agentPlans)
      .where(scope)
      .limit(1);
    if (!current) return 'stopped';
    if (current.status !== 'executing') {
      if (current.status === 'paused') {
        // Reset an unstarted step marked running before the pause took effect.
        await tx.update(agentPlans)
          .set({ steps: begunStepsWaitAgainSql(), updated_at: new Date() })
          .where(and(scope, eq(agentPlans.status, 'paused')));
        return 'paused';
      }
      return current.status === 'failed' ? 'aborted' : 'stopped';
    }
    if (current.keepsRooms && current.mayRun && mayGiveWork) return 'ok';
    const [paused] = await tx.update(agentPlans)
      .set({
        status: 'paused', error: current.keepsRooms ? PLAN_EMPLOYEE_UNAVAILABLE_ERROR : PLAN_ROOM_LOST_ERROR, updated_at: new Date(),
        steps: begunStepsWaitAgainSql(),
      })
      .where(and(scope, eq(agentPlans.status, 'executing')))
      .returning({ id: agentPlans.id });
    if (paused) return current.keepsRooms ? 'agent_unavailable' : 'room_lost';
    const [latest] = await tx.select({ status: agentPlans.status }).from(agentPlans).where(scope).limit(1);
    return latest?.status === 'paused' ? 'paused' : latest?.status === 'failed' ? 'aborted' : 'stopped';
  });
}

function mergeCompletedStep(
  storedSteps: unknown,
  storedContext: unknown,
  completedStep: PlanStep,
  completedContextEntry: { result: any } | undefined,
  currentStep: number,
): { steps: PlanStep[]; context: PlanContext; current_step: number } | null {
  if (!Array.isArray(storedSteps)) return null;
  const stepIndex = storedSteps.findIndex((candidate) => isPlainRecord(candidate) && candidate.id === completedStep.id);
  if (stepIndex === -1 || storedSteps[stepIndex].tool !== completedStep.tool) return null;
  const nextSteps = stepsWithPassedFailures(storedSteps, currentStep).map((candidate, idx) => {
    if (idx !== stepIndex || !isPlainRecord(candidate)) return candidate as PlanStep;
    const merged: Record<string, unknown> = { ...candidate, status: 'completed' };
    delete merged.error;
    delete merged.failure_passed;
    if (completedStep.result !== undefined) merged.result = completedStep.result;
    if (completedStep.content_omitted === true) {
      merged.params = completedStep.params;
      merged.content_omitted = true;
    }
    return merged as unknown as PlanStep;
  });
  const nextContext: PlanContext = isPlainRecord(storedContext) ? { ...(storedContext as PlanContext) } : {};
  if (completedContextEntry !== undefined && !RESERVED_PLAN_CONTEXT_KEYS.has(completedStep.id)) {
    nextContext[completedStep.id] = completedContextEntry;
  }
  // Keep the cursor at the earliest unfinished step so a late completion
  // never jumps past new pending work inserted before it.
  return {
    steps: nextSteps,
    context: nextContext,
    current_step: earliestUnfinishedStepIndex(nextSteps),
  };
}

/**
 * Persist a step that has already completed. While executing, stores full run
 * progress; if the plan was paused, aborted, or resumed while this step ran,
 * merges only this step's completion without changing status or overwriting
 * later edits.
 */
async function recordCompletedStepProgress(
  planId: string,
  orgId: string,
  userId: string,
  steps: PlanStep[],
  context: PlanContext,
  stepIndex: number,
  completedStep: PlanStep,
  originalParams: PlanStep['params'],
): Promise<'executing' | 'paused' | 'aborted' | 'stopped'> {
  if (await updateExecutingPlan(planId, orgId, userId, { steps, context, current_step: stepIndex + 1 })) return 'executing';
  const scope = planScope(planId, orgId, userId);
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(agentPlans).where(scope).for('update');
    if (!current) return 'stopped';
    if (current.status === 'paused' || current.status === 'failed' || current.status === 'approved') {
      // A paused plan can be edited while the old step finishes. A new
      // instruction under the same id must not inherit the old result.
      const stored = Array.isArray(current.steps) && current.steps.find((s) => s?.id === completedStep.id);
      if (current.status !== 'failed' && (!stored || !isDeepStrictEqual(stored.params, originalParams))) {
        return current.status === 'paused' ? 'paused' : 'stopped';
      }
      const merged = mergeCompletedStep(current.steps, current.context, completedStep, context[completedStep.id], current.current_step);
      if (merged) {
        // Keep ended plans free of literal document text when merging progress.
        const toStore = current.status === 'failed'
          ? planWithDocumentReferences({ steps: merged.steps, context: merged.context }, { freeText: true })
          : { steps: merged.steps, context: merged.context };
        await tx.update(agentPlans)
          .set({ steps: toStore.steps, context: toStore.context, current_step: merged.current_step, updated_at: new Date() })
          .where(and(scope, eq(agentPlans.status, current.status)));
      }
      return current.status === 'paused' ? 'paused' : current.status === 'failed' ? 'aborted' : 'stopped';
    }
    return 'stopped';
  });
}

/**
 * Persist a step waiting for approval without reopening an aborted or settled
 * plan or overwriting concurrent edits to other steps while paused.
 */
async function recordWaitingApprovalProgress(
  planId: string,
  orgId: string,
  userId: string,
  steps: PlanStep[],
  context: PlanContext,
  stepIndex: number,
  waitingStep: PlanStep,
): Promise<'waiting' | 'paused' | 'aborted' | 'stopped'> {
  if (await updateExecutingPlan(planId, orgId, userId, { steps, context, current_step: stepIndex, status: 'paused' })) return 'waiting';
  const scope = planScope(planId, orgId, userId);
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(agentPlans).where(scope).for('update');
    if (!current) return 'stopped';
    if (current.status === 'paused' && Array.isArray(current.steps)) {
      const nextSteps = current.steps.map((candidate) => (
        isPlainRecord(candidate) && candidate.id === waitingStep.id
          && candidate.tool === waitingStep.tool && isDeepStrictEqual(candidate.params, waitingStep.params)
          ? { ...candidate, status: 'waiting_approval', ...(waitingStep.error ? { error: waitingStep.error } : {}) }
          : candidate
      ));
      await tx.update(agentPlans).set({ steps: nextSteps, updated_at: new Date() }).where(and(scope, eq(agentPlans.status, 'paused')));
      return 'paused';
    }
    return current.status === 'failed' ? 'aborted' : 'stopped';
  });
}

async function updatePlanProgress(
  planId: string,
  orgId: string,
  userId: string,
  steps: PlanStep[],
  context: PlanContext,
  currentStep: number,
): Promise<boolean> {
  return updateExecutingPlan(planId, orgId, userId, { steps, context, current_step: currentStep });
}
