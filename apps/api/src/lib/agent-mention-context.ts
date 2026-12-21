import { and, eq, ne, or } from 'drizzle-orm';
import { agentEmployees, orgMembers, users } from '@deft/db/schema';
import { db } from './db.js';
import { canActorInvokeEmployee } from './agent-access-policy.js';
import { aliasesForAgent, type AgentMentionIdentity } from './agent-mention-normalization.js';
import { employeeNotPostingOnlyCondition } from './agent-posting-only.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { readAgentHandleAliases } from './mention-handle-routing.js';
import { plainHandles } from './conversation-text.js';
import { peopleViewer } from './people-visibility.js';
import { personVisibleSql } from './people-visibility-sql.js';

export async function loadOrgMentionCollisionContext(orgId: string, actorUserId: string, content: string) {
  const viewer = await peopleViewer(orgId, actorUserId);
  const visible = personVisibleSql(viewer, users.id);
  const [agentIdentities, humanNames] = await Promise.all([
    db
      .select({
        id: agentEmployees.id,
        userId: agentEmployees.user_id,
        createdBy: agentEmployees.created_by,
        name: agentEmployees.name,
        slug: agentEmployees.slug,
        heartbeatOverrides: agentEmployees.heartbeat_overrides,
      })
      .from(agentEmployees)
      .innerJoin(users, eq(agentEmployees.user_id, users.id))
      .where(and(
        eq(agentEmployees.org_id, orgId),
        // A paused agent still reserves its owner's handle. Dispatch checks activity.
        or(eq(agentEmployees.is_active, true), eq(agentEmployees.created_by, actorUserId)),
        eq(agentEmployees.is_deleted, false),
        ne(agentEmployees.runtime_kind, DEFTY_SYSTEM_RUNTIME_KIND),
        employeeNotPostingOnlyCondition(),
        visible,
      )),
    // Active human members of this org compete for the same token: a human
    // whose whole name is the token (including "Defty" or "Agent") makes it
    // ambiguous, so it stays plain instead of being hijacked by Defty or an employee.
    db
      .select({ name: users.name })
      .from(orgMembers)
      .innerJoin(users, eq(users.id, orgMembers.user_id))
      .where(and(
        eq(orgMembers.org_id, orgId),
        eq(orgMembers.is_active, true),
        eq(users.kind, 'human'),
        visible,
      )),
  ]);

  const tokens = new Set(plainHandles(content));
  const activeEmployees: AgentMentionIdentity[] = [];
  for (const agent of agentIdentities) {
    if (!agent.userId) continue;
    const identity = {
      userId: agent.userId,
      name: agent.name,
      slug: agent.slug,
      handleAliases: readAgentHandleAliases(agent.heartbeatOverrides),
      ownedBySender: agent.createdBy === actorUserId,
    };
    if (!aliasesForAgent(identity).some((alias) => tokens.has(alias))) continue;
    const mayUse = await canActorInvokeEmployee(orgId, {
      id: agent.id, created_by: agent.createdBy, heartbeat_overrides: agent.heartbeatOverrides,
    }, actorUserId);
    activeEmployees.push({ ...identity, mayUse });
  }
  const competingHumanNames = humanNames.map((human) => human.name);
  return { activeEmployees, competingHumanNames };
}
