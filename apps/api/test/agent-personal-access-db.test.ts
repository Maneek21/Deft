import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { db } from '../src/lib/db.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner: string, admin: string, member: string;
before(async () => {
  ws = await createAgentAccessWorkspace('Personal agents');
  owner = await ws.person('Maya', 'owner');
  admin = await ws.person('Abel', 'admin');
  member = await ws.person('Jo');
});
after(() => ws.drop());

function change(actor: string, id: string, setting: string, body?: object) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: ws.orgId, role: actor === owner ? 'owner' : 'admin' } as any);
    await next();
  });
  app.route('/agents', agentEmployeeRoutes);
  return app.request(`/agents/${id}/${setting}`, {
    method: body ? 'PUT' : 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });
}

for (const route of ['regenerate-token', 'regenerate-channel-token']) {
  test(`${route} checks who may manage a removed agent first`, async () => {
    const { id, userId } = await ws.agent('Scout', owner);
    await ws.run(sql`UPDATE org_members SET role = 'admin' WHERE org_id = ${ws.orgId} AND user_id = ${userId}`);
    await ws.run(sql`UPDATE agent_employees SET is_deleted = true WHERE id = ${id}`);
    const response = await change(admin, id, route);
    assert.deepEqual([response.status, (await response.json() as { code: string }).code], [403, 'FORBIDDEN']);
  });

  test(`${route} sees removal committed while waiting for the account lock`, async () => {
    const { id, userId } = await ws.agent('Robin', owner);
    let request!: Promise<Response>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM users WHERE id = ${userId} FOR NO KEY UPDATE`);
      request = Promise.resolve(change(owner, id, route));
      // Wait until management has read the employee and reached this same lock.
      for (let i = 0; i < 200; i++) {
        await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
        const waiting = await tx.execute(sql`SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
        if (waiting.rows.length) {
          await tx.execute(sql`UPDATE agent_employees SET is_deleted = true, is_active = false WHERE id = ${id}`);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail('Rotation never reached the account lock');
    });
    const response = await request;
    const active = await ws.run(sql`SELECT 1 FROM agent_channel_tokens WHERE agent_employee_id = ${id} AND is_active
      UNION ALL SELECT 1 FROM mcp_tokens WHERE agent_employee_id = ${id} AND revoked_at IS NULL`);
    assert.deepEqual([response.status, (await response.json() as { code: string }).code, active.rows.length], [404, 'AGENT_REMOVED', 0]);
  });
}
