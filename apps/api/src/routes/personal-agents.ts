import { Hono, type Context } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { agentChannelConnections } from '@deft/db/schema';
import { agentProgramStatuses } from '../lib/agent-program-status.js';
import { db } from '../lib/db.js';
import { getActiveOrgMembership } from '../lib/org-membership.js';
import { connectPersonalAgent, ownPersonalAgents, renewPersonalAgentKeys, setPersonalAgentsOn } from '../lib/personal-agents.js';
import { isPausedByAdmin, personalAgentProgram, personalAgentsOnFor, PERSONAL_PROGRAM_LABEL, PERSONAL_PROGRAMS } from '../lib/personal-agent-rule.js';
import type { AuthUser } from '../middleware/auth.js';
import { agentChannelEndpointUrl, mcpEndpointUrl } from './agent-employees.js';

/** A member's own Claude and Codex (lib/personal-agents.ts): connect, a new setup code, and the workspace switch. */
export const personalAgentRoutes = new Hono();

const connectSchema = z.strictObject({ program: z.enum(PERSONAL_PROGRAMS) });
const settingSchema = z.strictObject({ enabled: z.boolean() });

const invalid = (c: Context) => c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
const failed = (c: Context) => {
  console.error('[personal-agents] a request failed');
  return c.json({ error: 'Something went wrong. Try again.', code: 'INTERNAL_ERROR' }, 500);
};

async function ownAgents(user: AuthUser) {
  const agents = await ownPersonalAgents(user.org_id, user.id);
  if (agents.length === 0) return [];
  const connections = await db.select().from(agentChannelConnections).where(and(
    eq(agentChannelConnections.org_id, user.org_id), inArray(agentChannelConnections.agent_employee_id, agents.map((agent) => agent.id)),
  ));
  const connectionOf = new Map(connections.map((connection) => [connection.agent_employee_id, connection]));
  const statuses = await agentProgramStatuses(user.org_id, user.id, agents.map((employee) => ({
    // Its owner reaches it as @claude or @codex.
    employee: { ...employee, slug: personalAgentProgram(employee.heartbeat_overrides) ?? employee.slug }, ownerId: user.id, connection: connectionOf.get(employee.id),
  })));
  return agents.map((agent) => {
    const recovery = statuses.get(agent.id)?.recovery;
    return {
      id: agent.id, user_id: agent.user_id, name: agent.name, slug: agent.slug, program: personalAgentProgram(agent.heartbeat_overrides),
      is_active: agent.is_active, paused_by_admin: !agent.is_active && isPausedByAdmin(agent.heartbeat_overrides),
      status: recovery ? { state: recovery.state, title: recovery.title, detail: recovery.detail } : null,
      last_seen_at: connectionOf.get(agent.id)?.last_seen_at ?? null,
      daily_action_count: agent.daily_action_count, max_daily_actions: agent.max_daily_actions,
    };
  });
}

// GET /api/personal-agents: the caller's own, and whether they may connect one.
personalAgentRoutes.get('/', async (c) => {
  try {
    const user = c.get('user') as AuthUser;
    const membership = await getActiveOrgMembership(user.org_id, user.id);
    if (!membership) return c.json({ error: 'You are not a member of this workspace', code: 'FORBIDDEN' }, 403);
    const guest = membership.role === 'guest';
    return c.json({
      enabled: await personalAgentsOnFor(user.org_id, db),
      can_connect: !guest,
      can_change_setting: membership.role === 'owner' || membership.role === 'admin',
      programs: PERSONAL_PROGRAMS.map((id) => ({ id, name: PERSONAL_PROGRAM_LABEL[id] })),
      agents: guest ? [] : await ownAgents(user),
      mcp_url: mcpEndpointUrl(),
      channel_url: agentChannelEndpointUrl(),
    });
  } catch {
    return failed(c);
  }
});

// POST /api/personal-agents { program }: the keys are in this answer and nowhere else.
personalAgentRoutes.post('/', async (c) => {
  try {
    const user = c.get('user') as AuthUser;
    const body = connectSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return invalid(c);
    const made = await connectPersonalAgent(user.org_id, user.id, body.data.program);
    if (!made.ok) return c.json({ error: made.error, code: made.code }, made.status);
    c.header('Cache-Control', 'no-store');
    return c.json({ agent: (await ownAgents(user)).find((agent) => agent.id === made.id), keys: made.keys }, 201);
  } catch {
    return failed(c);
  }
});

// POST /api/personal-agents/:id/setup-code: two new keys; the old ones stop at once.
personalAgentRoutes.post('/:id/setup-code', async (c) => {
  try {
    const user = c.get('user') as AuthUser;
    const renewed = await renewPersonalAgentKeys(user.org_id, user.id, c.req.param('id'));
    if (!renewed.ok) return c.json({ error: renewed.error, code: renewed.code }, renewed.status);
    c.header('Cache-Control', 'no-store');
    return c.json({ keys: renewed.value });
  } catch {
    return failed(c);
  }
});

// PUT /api/personal-agents/setting { enabled }: owners and admins.
personalAgentRoutes.put('/setting', async (c) => {
  try {
    const user = c.get('user') as AuthUser;
    const body = settingSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return invalid(c);
    const result = await setPersonalAgentsOn(user.org_id, user.id, body.data.enabled);
    if (result === 'not_allowed') return c.json({ error: 'Only an owner or admin can change this.', code: 'FORBIDDEN' }, 403);
    if (result === 'unfinished') {
      return c.json({ error: 'Personal agents are still off: their old requests could not all be cancelled. Try again.', code: 'TRY_AGAIN' }, 503);
    }
    if (result === 'switched_off') {
      return c.json({ error: 'Personal agents were switched off meanwhile, so they stay off.', code: 'SWITCHED_OFF' }, 409);
    }
    return c.json({ enabled: body.data.enabled });
  } catch {
    return failed(c);
  }
});
