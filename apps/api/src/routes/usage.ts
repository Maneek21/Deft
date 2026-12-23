// GET /api/usage: what each agent did and what Defty's answers used, for
// Settings, Usage. Owners and admins only, by their stored membership, which
// is checked before anything is counted. One agent's numbers, for its own
// page, are GET /api/agent-employees/:id/usage.
import { Hono } from 'hono';
import { deftyUsage, nextDailyReset, personRole, workspaceAgentUsage } from '../lib/agent-usage.js';

export const usageRoutes = new Hono();

usageRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    const role = await personRole(user.org_id, user.id);
    if (role !== 'owner' && role !== 'admin') {
      return c.json({ error: 'Only workspace owners and admins can see this page.', code: 'FORBIDDEN' }, 403);
    }
    // Each of the two asks one query at a time.
    const [agents, defty] = await Promise.all([workspaceAgentUsage(user.org_id, role), deftyUsage(user.org_id)]);
    return c.json({ agents, resets_at: nextDailyReset(), defty });
  } catch {
    console.error('[usage] reading the usage failed');
    return c.json({ error: 'Failed to read the usage', code: 'INTERNAL_ERROR' }, 500);
  }
});
