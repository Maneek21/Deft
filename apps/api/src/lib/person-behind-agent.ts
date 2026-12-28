import { agentEmployees, orgMembers } from '@deft/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { canActorInvokeEmployee } from './agent-access-policy.js';
import { AppRunError } from './app-run-errors.js';
import { db } from './db.js';
import { NOT_ONE_ROOM, type DeftyAudience } from './defty-audience.js';
import { canonicalDeftyEmployeeCondition } from './defty-identity.js';

async function agentRow(orgId: string, agentEmployeeId: string) {
  const [employee] = await db.select({
    id: agentEmployees.id, user_id: agentEmployees.user_id, created_by: agentEmployees.created_by,
    runtime_kind: agentEmployees.runtime_kind, heartbeat_overrides: agentEmployees.heartbeat_overrides,
    project_ids: agentEmployees.project_ids, defty: sql<boolean>`${canonicalDeftyEmployeeCondition()}`,
  }).from(agentEmployees)
    .where(and(eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, agentEmployeeId))).limit(1);
  return employee;
}

/** Whether this person may give the agent work (Settings, Agents, Access). Defty works for everyone, and an agent may plan its own work. */
export async function personMayGiveAgentWork(orgId: string, personId: string, agentEmployeeId: string): Promise<boolean> {
  const employee = await agentRow(orgId, agentEmployeeId);
  return Boolean(employee && (employee.defty || employee.user_id === personId || await canActorInvokeEmployee(orgId, employee, personId)));
}

/**
 * The person a tool call is made for when it runs as an agent: the maker of a
 * plan that is given to that agent. Such a step sees only what the agent and
 * this person may both see, so its reads are held to this one reader. Null for
 * an agent at its own work (its calls carry its own user) and for Defty, which
 * reads as the person who asks.
 */
export async function personBehindAgent(
  orgId: string, userId: string, agentEmployeeId: string | null | undefined,
): Promise<DeftyAudience | null> {
  if (!agentEmployeeId) return null;
  const employee = await agentRow(orgId, agentEmployeeId);
  if (employee && (employee.defty || employee.user_id === userId)) return null;
  const [member] = await db.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true))).limit(1);
  return {
    orgId, conversationId: NOT_ONE_ROOM, askerId: userId, shared: true,
    readerIds: member ? [userId] : [],
    narrowReaderIds: member?.role === 'guest' ? [userId] : [],
    agentProjectScopes: [],
  };
}

/** An App's runtime actions, and the batches prepared for them, belong to the one person who connected them. */
export async function assertNobodyBehindAgent(
  orgId: string, userId: string, agentEmployeeId: string | null | undefined,
): Promise<void> {
  if (await personBehindAgent(orgId, userId, agentEmployeeId)) throw new AppRunError('APP_RUN_ACCESS_DENIED');
}
