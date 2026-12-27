// An agent proposes a reminder for a date field of an app
// (app-date-reminders.ts). It is only ever a proposal: whatever the agent's
// trust level, it waits for an owner or admin (OWNER_DECIDED_TOOLS in
// agent-approval.ts, actionReviewerSql in agent-action-requester.ts), and it is
// saved as theirs, under their rights at that moment. It carries the app's own
// words and names of people only, nothing of the room it was asked in, so an
// owner or admin reviews it without being in that room.
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { agentActions, agentEmployees, orgMembers, users } from '@deft/db/schema';
import { ModuleFieldKeySchema, ModuleIdSchema, ModuleKeySchema, type DeftModuleManifest } from '@deft/shared/modules';
import { asPseudoResult } from './agent-approval.js';
import { canBeTold, checkAppDateReminder, createAppDateReminder, type AppDateReminderInput } from './app-date-reminders.js';
import { APP_REMINDER_ACTION } from './app-reminder-action.js';
import { db } from './db.js';
import { ModuleError } from './module-errors.js';
import { deftyModuleActor, employeeModuleActor, humanModuleActor, requireModuleInstallationWriteAccessWithExecutor } from './module-service.js';
import { errorResult, type ToolContext, type ToolResult } from './mcp-tools/types.js';
import { raiseApprovalAttention } from './speed-inbox-refresh.js';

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

const refuse = (message: string): never => { throw new ModuleError(message, 'MODULE_VALIDATION_ERROR', 400); };

function readProposal(params: Record<string, unknown>): Proposal {
  return ProposalSchema.parse(Object.fromEntries(Object.entries(params).filter(([key, value]) => !SERVER_KEYS.includes(key) && value !== null)));
}

const toInput = (proposal: Proposal): AppDateReminderInput => ({
  collection_key: proposal.collection_key, date_field: proposal.date_field, days_before: proposal.days_before,
  recipient_field: proposal.person_field ?? null, recipient_user_id: proposal.person ?? null, stand_in_user_id: proposal.stand_in,
  skip_field: proposal.skip_field ?? null, skip_value: proposal.skip_value ?? null,
});

/** Who `named` is, by id or by their whole name, of the people who can be reminded. */
async function findPerson(orgId: string, named: string): Promise<{ id: string; name: string }> {
  const found = await db.select({ id: users.id, name: users.name }).from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), canBeTold, sql`(${users.id} = ${named} OR lower(${users.name}) = lower(${named}))`)).limit(3);
  const person = found.find(({ id }) => id === named) ?? (found.length === 1 ? found[0] : undefined);
  return person ?? refuse(found.length > 1 ? `Several people are called ${named}. Give the person’s id.` : `${named} is not somebody in this workspace who can be reminded.`);
}

/** "Vendors: 7 days before Renews on, remind the Owner. If there is none, remind Priya. Not when Status is Ended." */
function sentence(input: AppDateReminderInput, manifest: DeftModuleManifest, names: { person?: string; standIn: string }): string {
  const collection = manifest.collections.find(({ key }) => key === input.collection_key)!;
  const field = (key: string) => collection.fields.find((candidate) => candidate.key === key)!;
  const skip = input.skip_field === null ? null : field(input.skip_field);
  const value = skip?.type === 'single_select' ? skip.options.find((option) => option.value === input.skip_value)?.label : undefined;
  const when = input.days_before === 0 ? `on the day of ${field(input.date_field).label}`
    : `${input.days_before} ${input.days_before === 1 ? 'day' : 'days'} before ${field(input.date_field).label}`;
  return [
    `${collection.name}: ${when}, remind ${input.recipient_field === null ? names.person : `whoever is in ${field(input.recipient_field).label}`}.`,
    `If there is nobody, remind ${names.standIn}.`,
    ...(skip ? [`Not when ${skip.label} is ${value ?? input.skip_value}.`] : []),
  ].join(' ');
}

/** Checks a proposal as it would be saved, for an agent that may change this app, and adds what the card says. */
export async function prepareAppReminderProposal(params: Record<string, unknown>, by: { orgId: string; userId: string; agentEmployeeId?: string | null }): Promise<Record<string, unknown>> {
  const proposal = readProposal(params);
  if ((proposal.person_field === undefined) === (proposal.person === undefined)) refuse('Give person_field or person: one of the two.');
  const actor = by.agentEmployeeId
    ? employeeModuleActor({ orgId: by.orgId, employeeId: by.agentEmployeeId, trustLevel: 'conservative', source: 'mcp' })
    : deftyModuleActor({ orgId: by.orgId, userId: by.userId, role: await roleOf(by.orgId, by.userId) ?? 'guest' });
  const app = await db.transaction((tx) => requireModuleInstallationWriteAccessWithExecutor(tx, actor, { moduleId: proposal.module_id }));
  const person = proposal.person === undefined ? undefined : await findPerson(by.orgId, proposal.person);
  const standIn = await findPerson(by.orgId, proposal.stand_in);
  const settled: Proposal = { ...proposal, ...(person ? { person: person.id } : {}), stand_in: standIn.id };
  const input = toInput(settled);
  await checkAppDateReminder(db, by.orgId, input, app.manifest);
  return { ...settled, module_name: app.manifest.name, summary: sentence(input, app.manifest, { person: person?.name, standIn: standIn.name }) };
}

async function roleOf(orgId: string, userId: string) {
  const [member] = await db.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true))).limit(1);
  return member?.role;
}

/** Saves an approved proposal as the reminder of the owner or admin who approved it. */
export async function saveApprovedAppReminder(params: Record<string, unknown>, orgId: string, approvedBy: string | null | undefined): Promise<{ reminder_id: string }> {
  const proposal = readProposal(params);
  const role = approvedBy ? await roleOf(orgId, approvedBy) : undefined;
  if (!approvedBy || (role !== 'owner' && role !== 'admin')) throw new ModuleError('An owner or admin has to approve this reminder.', 'MODULE_ACCESS_DENIED', 403);
  const actor = humanModuleActor({ orgId, userId: approvedBy, role, source: 'rest' });
  const reminder = await createAppDateReminder(actor, { moduleId: proposal.module_id }, toInput(proposal));
  return { reminder_id: reminder.id };
}

/** The employees' tool. The same proposal, still waiting, is not made twice. */
export async function appReminderPropose(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  // As a change of the app's records (mcp-tools/modules.ts).
  if (ctx.scopes !== undefined && !ctx.scopes.includes('write:modules')) return errorResult('Missing MCP scope: write:modules');
  try {
    const [employee] = await db.select({ user_id: agentEmployees.user_id }).from(agentEmployees).where(and(eq(agentEmployees.id, ctx.employee_id),
      eq(agentEmployees.org_id, ctx.org_id), eq(agentEmployees.is_active, true), eq(agentEmployees.is_deleted, false))).limit(1);
    if (!employee) return errorResult('This agent is not active in the workspace.');
    const params = await prepareAppReminderProposal(args, { orgId: ctx.org_id, userId: employee.user_id, agentEmployeeId: ctx.employee_id });
    const id = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${APP_REMINDER_ACTION}:${ctx.org_id}:${ctx.employee_id}`}, 0))`);
      const [waiting] = await tx.select({ id: agentActions.id }).from(agentActions).where(and(eq(agentActions.org_id, ctx.org_id),
        eq(agentActions.agent_employee_id, ctx.employee_id), eq(agentActions.action, APP_REMINDER_ACTION), eq(agentActions.approval_status, 'pending'),
        sql`${agentActions.params} = ${JSON.stringify(params)}::jsonb`)).limit(1);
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
    if (error instanceof z.ZodError) return errorResult(`This reminder cannot be read: ${error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ')}`);
    if (error instanceof ModuleError) return errorResult(error.message);
    throw error;
  }
}
