import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { agentEmployees, orgMembers, orgs, users } from '@deft/db/schema';
import { refuseAgentManagement, type AgentManagementTx } from './agent-management.js';
import { humanMentionNames, isReservedAgentHandle } from './agent-mention-normalization.js';
import { agentNameSkeleton, nameAsRead } from './display-name.js';
import { isPersonalAgent } from './personal-agent-rule.js';
import { readAgentHandleAliases } from './mention-handle-routing.js';

const nameKey = (name: string) => nameAsRead(name).replace(/^@+/, '');

export function baseSlugForName(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

export const agentNameSchema = z.string().trim().min(1, 'Give the agent a name.').max(100, 'Use 100 characters or fewer for the agent name.')
  .refine(name => !!nameKey(name) && !/[\p{Cc}\u2028-\u202e\u2066-\u2069]/u.test(name), 'Give the agent a visible name on one line.')
  .refine(name => !isReservedAgentHandle(name) && !isReservedAgentHandle(baseSlugForName(name)),
    'That name is reserved. Choose another name.');

export const NAME_TAKEN = {
  status: 409, code: 'NAME_TAKEN', error: 'That name or handle is already in use. Choose another name.',
} as const;

type Employee = Pick<typeof agentEmployees.$inferSelect, 'id' | 'user_id'>;

/** Serialize name choices within this workspace, including two agents renamed at
 * once. Read the names after taking the lock, on the same transaction as the write. */
export async function workspaceAgentNames(tx: AgentManagementTx, orgId: string, self?: Employee) {
  const [org] = await tx.select({ assistant: orgs.agent_name }).from(orgs).where(eq(orgs.id, orgId)).for('no key update');
  const names = new Set<string>();
  // Keep case-insensitive matches too. Greek capital nu looks like N, lowercase nu like v.
  function addName(name: string) {
    names.add(nameKey(name));
    names.add(agentNameSkeleton(name));
  }
  if (org?.assistant) addName(org.assistant);
  const members = await tx.select({
    id: users.id, kind: users.kind, name: users.name, employeeId: users.agent_employee_id,
  }).from(orgMembers).innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)));
  for (const member of members) {
    if (member.kind === 'agent' && (member.id === self?.user_id || member.employeeId === self?.id)) continue;
    const labels = member.kind === 'human' ? humanMentionNames(member.name) : [member.name];
    for (const label of labels) addName(label);
  }

  // Paused agents still answer to their handles. A deleted row only retains
  // its unique database slug, which must be skipped when allocating a new one.
  const slugs = new Set<string>();
  const agents = await tx.select({
    id: agentEmployees.id, name: agentEmployees.name, slug: agentEmployees.slug,
    overrides: agentEmployees.heartbeat_overrides, deleted: agentEmployees.is_deleted,
  }).from(agentEmployees).where(eq(agentEmployees.org_id, orgId));
  for (const agent of agents) {
    slugs.add(agent.slug);
    if (agent.deleted || agent.id === self?.id) continue;
    addName(agent.name);
    addName(agent.slug);
    // @claude and @codex mean everyone's own agent first, so they stay free for a shared one.
    if (isPersonalAgent(agent.overrides)) continue;
    for (const alias of readAgentHandleAliases(agent.overrides)) addName(alias);
  }
  const taken = (name: string) => names.has(nameKey(name)) || names.has(agentNameSkeleton(name));
  return {
    taken,
    slugTaken: (slug: string) => slugs.has(slug) || taken(slug) || isReservedAgentHandle(slug),
    // Also check names that come from stored data (takeover and automatic copies).
    requireName(raw: string) {
      const result = agentNameSchema.safeParse(raw);
      if (!result.success) return refuseAgentManagement({
        status: 409, code: 'INVALID_NAME', error: 'Choose a different name for this agent first.',
      });
      if (taken(result.data)) refuseAgentManagement(NAME_TAKEN);
      return result.data;
    },
  };
}
