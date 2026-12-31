import { eq } from 'drizzle-orm';
import { agentEmployees } from '@deft/db/schema';
import { db } from './db.js';
import { isCanonicalDeftyEmployee } from './defty-identity.js';
import { canSeePerson, isGuestRole, personVisibleSql, visiblePersonIds } from './people-visibility.js';

/*
 * Which agent asked for an action, told as people are
 * (people-visibility-sql.ts): owners, admins and members are told of each, a
 * guest of those they share a space with, and of Defty.
 *
 * `withContentVisible` and `listWithContent` (action-content.ts) apply it, so
 * every list of actions does. It works on the rows a list has read, so the
 * statements stay the same for everyone and only a guest's list asks more.
 */

type Viewer = { id: string; org_id: string; role?: string | null };

/** What an answer says of the agent, under the names the lists give it. */
const AGENT_FIELDS = ['agent_employee_id', 'agent_employee_name', 'employee_id', 'employee_name', 'employee_slug', 'employee_avatar'] as const;
/** Where an answer keeps the params of the action, and what those keep of the agent. */
const PARAMS_FIELDS = ['params', 'proposed_params', 'action_params_json'] as const;
const AGENT_PARAMS = ['caller_employee_slug', 'requested_by_agent', 'requested_by_employee_slug'] as const;

/** The agents this viewer is told of, by their employee id; null for a viewer who is told of each. */
export async function agentsToldTo(viewer: Viewer, executor: Pick<typeof db, 'select'> = db): Promise<ReadonlySet<string> | null> {
  if (!isGuestRole(viewer.role)) return null;
  const rows = await executor
    .select({
      id: agentEmployees.id,
      slug: agentEmployees.slug,
      runtime_kind: agentEmployees.runtime_kind,
      is_byoa: agentEmployees.is_byoa,
      shares_space: personVisibleSql({ orgId: viewer.org_id, userId: viewer.id, guest: true }, agentEmployees.user_id).mapWith(Boolean),
    })
    .from(agentEmployees)
    .where(eq(agentEmployees.org_id, viewer.org_id));
  return new Set(rows.filter((row) => row.shares_space || isCanonicalDeftyEmployee(row)).map((row) => row.id));
}

/** The row, without what it says of its agent unless that is one of `told`. A row that does not say which agent it is of is held back too. */
export function withAgentTold<T extends object>(row: T, told: ReadonlySet<string> | null): T {
  if (told === null) return row;
  const out = { ...row } as Record<string, unknown>;
  const agentId = out.agent_employee_id ?? out.employee_id;
  if (typeof agentId === 'string' && told.has(agentId)) return row;
  for (const field of AGENT_FIELDS) if (field in out) out[field] = null;
  for (const field of PARAMS_FIELDS) {
    const params = out[field];
    if (!params || typeof params !== 'object' || Array.isArray(params)) continue;
    const kept = { ...params } as Record<string, unknown>;
    for (const key of AGENT_PARAMS) delete kept[key];
    out[field] = kept;
  }
  return out as T;
}

type ReceiptPeople = { employee_id?: string | null; proposer?: string | null; proposer_id?: string | null; approver_id?: string | null };

/**
 * A receipt as `viewer` is told of its agent and of the people on it, and
 * whether they are told of its proposer and its approver.
 */
export async function receiptTold<T extends ReceiptPeople>(viewer: Viewer, receipt: T): Promise<{ receipt: T; proposer: boolean; approver: boolean }> {
  if (!isGuestRole(viewer.role)) return { receipt, proposer: true, approver: true };
  const [people, agents] = await Promise.all([
    visiblePersonIds({ orgId: viewer.org_id, userId: viewer.id, guest: true }), agentsToldTo(viewer),
  ]);
  const approver = !receipt.approver_id || canSeePerson(people, receipt.approver_id);
  const proposer = receipt.employee_id ? agents!.has(receipt.employee_id)
    : !receipt.proposer_id || receipt.proposer === 'defty' || canSeePerson(people, receipt.proposer_id);
  return {
    receipt: { ...withAgentTold(receipt, agents), ...(proposer ? {} : { proposer_id: null }), ...(approver ? {} : { approver_id: null }) },
    proposer, approver,
  };
}

/** The rows of a list as `viewer` is told of their agents. */
export async function withAgentsTold<T extends object>(viewer: Viewer, rows: readonly T[], executor?: Pick<typeof db, 'select'>): Promise<T[]> {
  if (rows.length === 0) return [];
  const told = await agentsToldTo(viewer, executor);
  return rows.map((row) => withAgentTold(row, told));
}
