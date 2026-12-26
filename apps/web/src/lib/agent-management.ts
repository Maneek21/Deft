import { ownAgentKind } from './agent-bridge-setup';

/**
 * An agent that is or was an owner or admin is managed only by the workspace
 * owner (apps/api/src/lib/agent-management.ts). The API sends
 * `management` with each agent; the settings pages use it to disable the
 * controls a viewer may not use. The API decides again on every write.
 */
export type AgentManagement = { owner_only: boolean; can_manage: boolean };

export const OWNER_ONLY_AGENT_NOTE = 'Only the workspace owner can manage this agent, because it is or was an owner or admin.';

/**
 * Locks only what the owner-only rule locks: an agent that is not owner-only
 * shows its controls exactly as before (each route's own check decides), and
 * no `management` (an older API) shows them too. The API decides every write.
 */
export function canManageAgent(management: AgentManagement | null | undefined): boolean {
  return !management || !management.owner_only || management.can_manage;
}

/**
 * The viewer owns this agent and may not manage agents: they see its numbers
 * and nothing else of its usage page. The API decides the same for
 * GET /api/agent-employees/:id/usage.
 */
export function ownsWithoutManaging(agent: { management?: AgentManagement | null; access_profile?: { owner_user_id?: string | null } | null }, viewerId?: string): boolean {
  return agent.management?.can_manage === false && !agent.management.owner_only
    && viewerId !== undefined && agent.access_profile?.owner_user_id === viewerId;
}

export type PersonalAgentFacts = {
  runtime_kind?: string | null;
  owner_left?: boolean;
  /** A member's own Claude or Codex, connected in Personal AI connections. */
  personal_agent?: string | null;
  /** For a personal agent: whether the viewer is its owner. Some answers give this instead of the owner's id. */
  viewer_can_use?: boolean;
  access_profile?: { owner_user_id?: string | null } | null;
};

/**
 * What to say in place of the controls on someone else's personal agent (it runs on their own Claude Code or Codex);
 * null for every other agent, and when the page does not know whose it is. Other owners and admins may pause it,
 * cancel its waiting work and, once its owner has left, take it over. The API refuses them everything else.
 */
export function othersPersonalAgentNote(agent: PersonalAgentFacts, viewerId?: string): string | null {
  if (!ownAgentKind(agent.runtime_kind)) return null;
  if (agent.personal_agent) {
    if (agent.owner_left) return 'Its owner has left. You can delete it.';
    return agent.access_profile?.owner_user_id === viewerId ? null : 'Only its owner can use it and see what it does.';
  }
  if (agent.owner_left) return 'Its owner has left. Take over this agent to manage it.';
  const owner = agent.access_profile?.owner_user_id;
  const own = agent.viewer_can_use ?? (owner === undefined || owner === viewerId);
  return own ? null : 'Its owner manages this agent. Others can only pause it.';
}
