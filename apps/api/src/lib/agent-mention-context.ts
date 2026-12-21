import { and, eq, ne } from 'drizzle-orm';
import { agentEmployees, orgMembers, users } from '@deft/db/schema';
import { db } from './db.js';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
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
        isActive: agentEmployees.is_active,
        ownerId: currentEmployeeOwnerSql(orgId),
        name: agentEmployees.name,
        slug: agentEmployees.slug,
        heartbeatOverrides: agentEmployees.heartbeat_overrides,
      })
      .from(agentEmployees)
      .innerJoin(users, eq(agentEmployees.user_id, users.id))
      .where(and(
        eq(agentEmployees.org_id, orgId),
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
      ownedBySender: agent.ownerId === actorUserId,
    };
    if (!aliasesForAgent(identity).some((alias) => tokens.has(alias))) continue;
    const mayUse = await canActorInvokeEmployee(orgId, {
      id: agent.id, created_by: agent.ownerId, heartbeat_overrides: agent.heartbeatOverrides,
    }, actorUserId);
    // A paused agent still answers to its handle for everyone allowed to
    // use it. Delivery can then explain why it cannot answer right now.
    if (agent.isActive === false && !mayUse) continue;
    activeEmployees.push({ ...identity, mayUse });
  }
  const competingHumanNames = humanNames.map((human) => human.name);
  return { activeEmployees, competingHumanNames };
}
