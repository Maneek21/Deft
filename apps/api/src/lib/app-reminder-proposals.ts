// An agent proposes a reminder for a date field of an app
// (app-date-reminders.ts). It is only ever a proposal: whatever the agent's
// trust level, it waits for an owner or admin (OWNER_DECIDED_TOOLS in
// agent-approval.ts, actionReviewerSql in agent-action-requester.ts), and it is
// saved as theirs, under their rights at that moment. It carries the app's own
// words and names of people only, nothing of the room it was asked in, so an
// owner or admin reviews it without being in that room.
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { agentActions, agentEmployees, orgMembers, users } from '@deft/db/schema';
import { ModuleFieldKeySchema, ModuleIdSchema, ModuleKeySchema } from '@deft/shared/modules';
import { asPseudoResult } from './agent-approval.js';
import { agentOwnership } from './agent-personal-program.js';
import { mayChangeRecords, NO_RECORD_CHANGES, WHERE_TO_ALLOW_CHANGES } from './agent-document-access.js';
import { canBeTold, changing, checkAppDateReminder, hasSameReminder, insertAppDateReminder, reminderNames, reminderSentence, type AppDateReminderInput } from './app-date-reminders.js';
import { APP_REMINDER_ACTION } from './app-reminder-action.js';
import { db } from './db.js';
import { canonicalDeftyEmployeeCondition } from './defty-identity.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { ModuleError } from './module-errors.js';
import { deftyModuleActor, employeeModuleActor, humanModuleActor, requireModuleInstallationWriteAccessWithExecutor, type ModuleInstallationView } from './module-service.js';
import { errorResult, type ToolContext, type ToolResult } from './mcp-tools/types.js';
import { raiseApprovalAttention } from './speed-inbox-refresh.js';
import { TERMINAL_REFUSAL_RESULT } from './wiki-proposal-target.js';

const PersonSchema = z.string().trim().min(1).max(200);
const ProposalSchema = z.strictObject({
  module_id: ModuleIdSchema,
  collection_key: ModuleKeySchema,
  date_field: ModuleFieldKeySchema,
  days_before: z.number().int().min(0).max(30),
  person_field: ModuleFieldKeySchema.optional(),
  person: PersonSchema.optional(),
  stand_in: PersonSchema,
  skip_field: ModuleFieldKeySchema.optional(),
  skip_value: z.string().min(1).max(200).optional(),
});
type Proposal = z.infer<typeof ProposalSchema>;
/** Keys the server adds to a proposal, dropped before it is read again. */
const SERVER_KEYS = ['summary', 'module_name', 'caller_employee_slug', 'source_message_id', 'proposal_node_id', 'proposal_depends_on', 'idempotency_key'];
/** Of those, what tells a request from another; it stays with the proposal and is none of its words. */
const REQUEST_KEYS = ['idempotency_key', 'proposal_node_id', 'proposal_depends_on'];

const refuse = (message: string): never => { throw new ModuleError(message, 'MODULE_VALIDATION_ERROR', 400); };

function readProposal(params: Record<string, unknown>): Proposal {
  return ProposalSchema.parse(Object.fromEntries(Object.entries(params).filter(([key, value]) => !SERVER_KEYS.includes(key) && value !== null)));
}

const toInput = (proposal: Proposal): AppDateReminderInput => ({
  collection_key: proposal.collection_key, date_field: proposal.date_field, days_before: proposal.days_before,
  recipient_field: proposal.person_field ?? null, recipient_user_id: proposal.person ?? null, stand_in_user_id: proposal.stand_in,
  skip_field: proposal.skip_field ?? null, skip_value: proposal.skip_value ?? null,
});

/** Who `named` is, by id, by email address or by their whole name, of the people who can be reminded. */
async function findPerson(orgId: string, named: string): Promise<string> {
  const found = await db.select({ id: users.id, email: users.email }).from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), canBeTold, sql`(${users.id} = ${named} OR lower(${users.email}) = lower(${named}) OR lower(${users.name}) = lower(${named}))`)).limit(3);
  const person = found.find(({ id, email }) => id === named || email?.toLowerCase() === named.toLowerCase()) ?? (found.length === 1 ? found[0] : undefined);
  return person?.id ?? refuse(found.length > 1 ? `Several people are called ${named}. Give the person’s email address.` : `${named} is not somebody in this workspace who can be reminded.`);
}

export const OWNER_CANNOT_APPROVE = 'Only this agent’s owner decides what it proposes, and only an owner or admin of the workspace can approve a reminder, '
  + 'so an owner or admin has to ask Defty for it or set it in Settings, Apps, Reminders.';

/** An agent that works for its owner alone (Claude Code, Codex), who is no owner or admin of the workspace, or is gone. */
async function ownerCannotApprove(tx: CoreDatabaseTransaction, orgId: string, employeeId: string): Promise<boolean> {
  const { personal, liveOwner } = agentOwnership('agent_employees');
  const [agent] = await tx.select({ personal, approver: orgMembers.user_id }).from(agentEmployees)
    .leftJoin(orgMembers, and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, liveOwner), inArray(orgMembers.role, ['owner', 'admin'])))
    .where(and(eq(agentEmployees.id, employeeId), eq(agentEmployees.org_id, orgId)));
  return agent?.personal === true && agent.approver === null;
}

/**
 * The app of a proposal, held, for an agent that may change it. Asked again in
 * the transaction that stores the proposal: an app that is switched off comes
 * before it, and nothing is stored, or after it, and closes what waits. An
 * agent whose keys may not change records puts up no card: it could not be
 * approved. Nor does one that no owner or admin could approve
 * (`ownerCannotApprove`). Not asked on a `replay`, which puts up none. Defty has no key.
 */
export async function holdReminderApp(tx: CoreDatabaseTransaction, moduleId: string, by: { orgId: string; userId: string; agentEmployeeId?: string | null; replay?: boolean }): Promise<ModuleInstallationView> {
  if (by.agentEmployeeId && !by.replay && !await mayChangeRecords(tx, by.orgId, by.agentEmployeeId)) throw new ModuleError(NO_RECORD_CHANGES, 'MODULE_SCOPE_REQUIRED', 403);
  if (by.agentEmployeeId && !by.replay && await ownerCannotApprove(tx, by.orgId, by.agentEmployeeId)) throw new ModuleError(OWNER_CANNOT_APPROVE, 'MODULE_ACCESS_DENIED', 403);
  const actor = by.agentEmployeeId
    ? employeeModuleActor({ orgId: by.orgId, employeeId: by.agentEmployeeId, trustLevel: 'conservative', source: 'mcp' })
    : deftyModuleActor({ orgId: by.orgId, userId: by.userId, role: await roleOf(tx, by.orgId, by.userId) ?? 'guest' });
  return requireModuleInstallationWriteAccessWithExecutor(tx, actor, { moduleId });
}

/** Checks a proposal as it would be saved, for an agent that may change this app, and adds what the card says. */
export async function prepareAppReminderProposal(params: Record<string, unknown>, by: { orgId: string; userId: string; agentEmployeeId?: string | null; replay?: boolean }): Promise<Record<string, unknown>> {
  const proposal = readProposal(params);
  if ((proposal.person_field === undefined) === (proposal.person === undefined)) refuse('Give person_field or person: one of the two.');
  const app = await db.transaction((tx) => holdReminderApp(tx, proposal.module_id, by));
  const settled: Proposal = { ...proposal, stand_in: await findPerson(by.orgId, proposal.stand_in),
    ...(proposal.person === undefined ? {} : { person: await findPerson(by.orgId, proposal.person) }) };
  const input = toInput(settled);
  await checkAppDateReminder(db, by.orgId, input, app.manifest);
  if (!by.replay && await hasSameReminder(db, by.orgId, app.id, input)) refuse(SAME);
  return { ...settled, ...await cardWords(db, by.orgId, app, input),
    ...Object.fromEntries(REQUEST_KEYS.filter((key) => params[key] !== undefined).map((key) => [key, params[key]])) };
}

const SAME = 'This app already has this reminder. An owner or admin finds it in Settings, Apps, Reminders.';

/** What the card says: the app and the whole reminder in one sentence. */
async function cardWords(reader: Pick<typeof db, 'select'>, orgId: string, app: ModuleInstallationView, input: AppDateReminderInput) {
  return { module_name: app.manifest.name, summary: reminderSentence(input, app.manifest, await reminderNames(reader, orgId)) };
}

/** What makes two prepared proposals the same, whatever request they came with. */
export const proposalWords = (params: Record<string, unknown>): string =>
  JSON.stringify(Object.fromEntries(Object.entries(params).filter(([key]) => !REQUEST_KEYS.includes(key)).sort(([a], [b]) => a < b ? -1 : 1)));

/** The same proposal waits already: `params` as prepared. */
export const sameProposalSql = (params: Record<string, unknown>) =>
  and(eq(agentActions.action, APP_REMINDER_ACTION), eq(agentActions.approval_status, 'pending'),
    sql`(${agentActions.params} - ${sql.param(REQUEST_KEYS)}::text[]) = ${proposalWords(params)}::jsonb`)!;

/** Why a proposal was not made, for the agent and for the person who asked. Null for a failure that says nothing to them. */
export function reminderRefusal(error: unknown): string | null {
  if (error instanceof z.ZodError) return `This reminder cannot be read: ${error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ')}`;
  return error instanceof ModuleError ? error.message : null;
}

async function roleOf(reader: Pick<typeof db, 'select'>, orgId: string, userId: string) {
  const [member] = await reader.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true))).limit(1);
  return member?.role;
}

const CHANGED = 'The app or a person’s name changed since this was proposed, so nothing was saved. Ask for the reminder again.';

const AGENT_CHANGED = 'The agent that proposed this was stopped, is no longer active, or may no longer change records in apps, so nothing was saved. '
  + `${WHERE_TO_ALLOW_CHANGES} Then ask for the reminder again.`;

/** Whether the agent that made a proposal could make it now. Defty's and a person's own can always. */
async function mayStillPropose(tx: CoreDatabaseTransaction, orgId: string, actionId: string): Promise<boolean> {
  const [{ by } = { by: null }] = await tx.select({ by: agentActions.agent_employee_id }).from(agentActions)
    .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId)));
  if (!by) return true;
  const active = await tx.select({ id: agentEmployees.id }).from(agentEmployees).where(and(eq(agentEmployees.id, by), eq(agentEmployees.org_id, orgId),
    or(canonicalDeftyEmployeeCondition(), and(eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false), eq(agentEmployees.unhealthy, false)))));
  return active.length > 0 && mayChangeRecords(tx, orgId, by);
}

/**
 * Saves an approved proposal as the reminder of the owner or admin who
 * approved it, with the action's result in one transaction, so neither is
 * there without the other. What the card said is made again first: when the
 * app or a name changed, or the app has this reminder by now, nothing is
 * saved and the approval has ended.
 */
export async function saveApprovedAppReminder(actionId: string, params: Record<string, unknown>, orgId: string, approvedBy: string | null | undefined):
Promise<{ success: true; result: { reminder_id: string } } | { success: false; result: typeof TERMINAL_REFUSAL_RESULT; error: string }> {
  const proposal = readProposal(params), input = toInput(proposal);
  const role = approvedBy ? await roleOf(db, orgId, approvedBy) : undefined;
  if (!approvedBy || (role !== 'owner' && role !== 'admin')) throw new ModuleError('An owner or admin has to approve this reminder.', 'MODULE_ACCESS_DENIED', 403);
  const actor = humanModuleActor({ orgId, userId: approvedBy, role, source: 'rest' });
  const end = (error: string) => ({ success: false as const, result: TERMINAL_REFUSAL_RESULT, error });
  return changing(actor, { moduleId: proposal.module_id }, async (tx: CoreDatabaseTransaction, app) => {
    if (!await mayStillPropose(tx, orgId, actionId)) return end(AGENT_CHANGED);
    try {
      await checkAppDateReminder(tx, orgId, input, app.manifest);
    } catch (error) {
      if (error instanceof ModuleError) return end(CHANGED);
      throw error;
    }
    const now = await cardWords(tx, orgId, app, input);
    if (now.summary !== params.summary || now.module_name !== params.module_name) return end(CHANGED);
    if (await hasSameReminder(tx, orgId, app.id, input)) return end(SAME);
    const result = { reminder_id: (await insertAppDateReminder(tx, actor, app, input)).id };
    const written = await tx.update(agentActions).set({ result, after_state: result, error: null, executed_at: new Date() })
      .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId), eq(agentActions.approval_status, 'approved'), isNull(agentActions.executed_at)))
      .returning({ id: agentActions.id });
    if (written.length === 0) throw new ModuleError('This proposal was decided already.', 'MODULE_VALIDATION_ERROR', 409);
    return { success: true as const, result };
  });
}

/** The employees' tool. The same proposal, still waiting, is not made twice. */
export async function appReminderPropose(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  // As a change of the app's records (mcp-tools/modules.ts).
  if (ctx.scopes !== undefined && !ctx.scopes.includes('write:modules')) return errorResult(NO_RECORD_CHANGES);
  try {
    const [employee] = await db.select({ user_id: agentEmployees.user_id }).from(agentEmployees).where(and(eq(agentEmployees.id, ctx.employee_id),
      eq(agentEmployees.org_id, ctx.org_id), eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false))).limit(1);
    if (!employee) return errorResult('This agent is not active in the workspace.');
    const params = await prepareAppReminderProposal(args, { orgId: ctx.org_id, userId: employee.user_id, agentEmployeeId: ctx.employee_id });
    const id = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${APP_REMINDER_ACTION}:${ctx.org_id}:${ctx.employee_id}`}, 0))`);
      await holdReminderApp(tx, String(params.module_id), { orgId: ctx.org_id, userId: employee.user_id, agentEmployeeId: ctx.employee_id });
      const [waiting] = await tx.select({ id: agentActions.id }).from(agentActions).where(and(eq(agentActions.org_id, ctx.org_id),
        eq(agentActions.agent_employee_id, ctx.employee_id), sameProposalSql(params))).limit(1);
      if (waiting) return waiting.id;
      // No message, room or delivery: those would let only their readers review it.
      const [made] = await tx.insert(agentActions).values({ org_id: ctx.org_id, user_id: employee.user_id, agent_employee_id: ctx.employee_id,
        runtime_request_key: ctx.runtime_request_key, source: 'mcp', action: APP_REMINDER_ACTION, params, approval_tier: 'full', approval_status: 'pending' })
        .returning({ id: agentActions.id });
      return made!.id;
    });
    await raiseApprovalAttention(ctx.org_id, id);
    return asPseudoResult(id, 'The reminder waits for an owner or admin. Nothing is set until one of them approves it.');
  } catch (error) {
    const reason = reminderRefusal(error);
    if (reason) return errorResult(reason);
    throw error;
  }
}
