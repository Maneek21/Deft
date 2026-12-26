import { and, eq, inArray } from 'drizzle-orm';
import { agentEmployees, orgMembers, teamMembers, teams, users } from '@deft/db/schema';
import { canUserInvokeAgent, normalizeAgentAccessPolicy, readAgentAccessPolicy, type AgentAccessEmployeeShape, type AgentAccessPolicy } from './agent-access-policy.js';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { answersOnlyItsOwner } from './agent-personal-program.js';
import { db } from './db.js';
import { canSeePerson, peopleViewer, visiblePersonIds } from './people-visibility.js';

/** People by name, and how many more there are: past the first names, or not for this reader to see. */
export type AudiencePeople = { names: string[]; more: number };
export type AccessAudienceChange = { gains: AudiencePeople; loses: AudiencePeople };

const MAX_NAMES = 20;

/** Who could not use the agent and would, and who would lose it, were it shared by `next`: person by person, through teams too. */
export async function accessAudienceChange(
  orgId: string, readerId: string, employee: AgentAccessEmployeeShape & { id: string }, next: AgentAccessPolicy,
  executor: Pick<typeof db, 'select' | 'execute'> = db,
): Promise<AccessAudienceChange> {
  const before = readAgentAccessPolicy(employee);
  const after = normalizeAgentAccessPolicy(next);
  const teamIds = [...new Set([...before.allowed_team_ids, ...after.allowed_team_ids])];
  // One after the other: a transaction has one connection.
  const people = await executor.select({ id: users.id, name: users.name }).from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true), eq(users.kind, 'human'))).orderBy(users.name, users.id);
  const memberships = teamIds.length === 0 ? [] : await executor.select({ user: teamMembers.user_id, team: teamMembers.team_id }).from(teamMembers)
    .innerJoin(teams, and(eq(teams.id, teamMembers.team_id), eq(teams.org_id, orgId), eq(teams.is_archived, false)))
    .where(and(eq(teamMembers.org_id, orgId), inArray(teamMembers.team_id, teamIds)));
  const [row] = await executor.select({ owner: currentEmployeeOwnerSql(orgId) }).from(agentEmployees)
    .where(and(eq(agentEmployees.id, employee.id), eq(agentEmployees.org_id, orgId))).limit(1);
  const onlyOwner = await answersOnlyItsOwner(orgId, employee.id, executor);
  const visible = await visiblePersonIds(await peopleViewer(orgId, readerId, executor), executor);
  const teamsOf = new Map<string, string[]>();
  for (const { user, team } of memberships) teamsOf.set(user, [...(teamsOf.get(user) ?? []), team]);
  const uses = (policy: AgentAccessPolicy, actorUserId: string) =>
    canUserInvokeAgent({ policy, ownerUserId: '', actorUserId, actorTeamIds: teamsOf.get(actorUserId) });
  const changed = people.filter((person) => person.id !== row?.owner)
    // One running a personal program answers only its owner until it is shared, which ends that.
    .map((person) => ({ ...person, had: !onlyOwner && uses(before, person.id), has: uses(after, person.id) }));
  const told = (list: typeof changed): AudiencePeople => {
    const names = list.filter((person) => canSeePerson(visible, person.id)).slice(0, MAX_NAMES).map((person) => person.name);
    return { names, more: list.length - names.length };
  };
  return { gains: told(changed.filter((person) => person.has && !person.had)), loses: told(changed.filter((person) => person.had && !person.has)) };
}
