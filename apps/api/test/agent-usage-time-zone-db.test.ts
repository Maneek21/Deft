/**
 * When an agent was last active or seen, on a database whose time zone is not
 * UTC. The session's zone (PGOPTIONS, read when the pool connects) stands in
 * for the database's own.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
const savedOptions = process.env.PGOPTIONS;
const MINUTE = 60_000;

let fx: DrivesFixture;
let id = '';
const q = (text: string, params: unknown[] = []) => fx.client.query(text, params);

before(async () => {
  if (options.skip) return;
  process.env.PGOPTIONS = '-c TimeZone=Asia/Kolkata';
  const { usageRoutes } = await import('../src/routes/usage.js');
  fx = await setupDrivesFixture('usage-zone', { routes: [{ path: '/api/usage', app: usageRoutes }] });
  id = (await q('SELECT id FROM agent_employees WHERE user_id = $1', [fx.people.agentUser])).rows[0].id;
});

after(async () => {
  if (fx) {
    for (const table of ['agent_actions', 'agent_channel_connections']) await q(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    await fx.teardown();
    const { closeDb } = await import('../src/lib/db.js');
    await closeDb();
  }
  if (savedOptions === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = savedOptions;
});

/** The minutes since the agent was last active, as the page would say it. */
async function minutesAgo() {
  const res = await fx.request(fx.people.owner, 'GET', '/api/usage');
  const body = await res.json() as { agents: Array<{ id: string; last_active_at: string }> };
  return Math.round((Date.now() - Date.parse(body.agents.find((agent) => agent.id === id)!.last_active_at)) / MINUTE);
}

test('the test runs in a time zone that is not UTC', options, async () => {
  const { db } = await import('../src/lib/db.js');
  assert.deepEqual((await db.execute('SHOW TimeZone')).rows, [{ TimeZone: 'Asia/Kolkata' }]);
});

test('an action, a call and a finished piece of work each say when the agent was last active', options, async () => {
  await q(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, source, params, approval_tier, approval_status, created_at)
    VALUES ($1, $2, $3, $4, 'task_create', 'mcp', '{}', 'quick', 'approved', now() - interval '50 minutes')`, [randomUUID(), fx.orgId, fx.people.agentUser, id]);
  assert.equal(await minutesAgo(), 50);
  // As a tool call writes it.
  await q(`UPDATE agent_employees SET last_mcp_call_at = now() - interval '40 minutes' WHERE id = $1`, [id]);
  assert.equal(await minutesAgo(), 40);
  await q('UPDATE agent_employees SET last_work_outcome_at = last_mcp_call_at WHERE id = $1', [id]);
  assert.equal(await minutesAgo(), 40);
  // As the channel writes it: by the app, in UTC.
  const { db } = await import('../src/lib/db.js');
  const { agentEmployees } = await import('@deft/db/schema');
  const { eq } = await import('drizzle-orm');
  await db.update(agentEmployees).set({ last_mcp_call_at: null, last_work_outcome_at: new Date(Date.now() - 30 * MINUTE) }).where(eq(agentEmployees.id, id));
  assert.equal(await minutesAgo(), 30);
});

test('a member’s own agent was last seen when its connection was', options, async () => {
  await q(`UPDATE agent_employees SET heartbeat_overrides = '{"personal_agent":"claude"}', created_by = $2 WHERE id = $1`, [id, fx.people.member]);
  await q(`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, status, last_seen_at) VALUES ($1, $2, $3, 'connected', clock_timestamp() - interval '20 minutes')`,
    [randomUUID(), fx.orgId, id]);
  assert.equal(await minutesAgo(), 20);
});
