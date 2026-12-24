import { and, eq, ne } from 'drizzle-orm';
import { agentEmployees, orgMembers, users } from '@deft/db/schema';
import { db } from './db.js';
import { currentEmployeeOwnerSql } from './agent-owner-rule.js';
import { canActorInvokeEmployee } from './agent-access-policy.js';
import { aliasesForAgent, humanMentionNames, type AgentMentionIdentity } from './agent-mention-normalization.js';
import { employeeNotPostingOnlyCondition } from './agent-posting-only.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from './defty-identity.js';
import { isPersonalAgent, personalAgentsOnFor, PERSONAL_PROGRAMS } from './personal-agent-rule.js';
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
    // Human names compete for the same token, including after a new member joins.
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
  // @claude and @codex: the sender's own first, then a shared one they may use,
  // else nobody, and the sender is told how to connect their own.
  const connectsOwn = !viewer.guest && PERSONAL_PROGRAMS.some((handle) => tokens.has(handle)) && await personalAgentsOnFor(orgId, db);
  for (const agent of agentIdentities) {
    if (!agent.userId) continue;
    const own = agent.ownerId === actorUserId;
    const personal = isPersonalAgent(agent.heartbeatOverrides);
    const identity: AgentMentionIdentity = {
      userId: agent.userId,
      name: agent.name,
      slug: agent.slug,
      handleAliases: readAgentHandleAliases(agent.heartbeatOverrides),
      ownedBySender: own,
      connectedAsOwn: personal && own,
      ...(personal && !own ? { withoutHandles: PERSONAL_PROGRAMS } : {}),
    };
    if (!aliasesForAgent(identity).some((alias) => tokens.has(alias))) continue;
    const mayUse = await canActorInvokeEmployee(orgId, {
      id: agent.id, created_by: agent.ownerId, heartbeat_overrides: agent.heartbeatOverrides,
    }, actorUserId);
    // A paused agent still answers to its handle for everyone allowed to
    // use it. Delivery can then explain why it cannot answer right now.
    if (agent.isActive === false && !mayUse) continue;
    activeEmployees.push({ ...identity, mayUse, ...(!mayUse && connectsOwn ? { withoutHandles: PERSONAL_PROGRAMS } : {}) });
  }
  const competingHumanNames = humanNames.flatMap((human) => humanMentionNames(human.name));
  return { activeEmployees, competingHumanNames, connectsOwn };
}
