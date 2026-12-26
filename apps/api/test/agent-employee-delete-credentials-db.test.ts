/**
 * Deleting an agent employee revokes every credential tied to it: the
 * service API key made with it, its MCP tokens, its Agent Channel token and
 * its webhooks. A deleted employee's key answers 401, not 403.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';

const DATABASE_URL = process.env.DEFT_TEST_DATABASE_URL;
if (!DATABASE_URL || !/(?:test|ci|acceptance)/i.test(new URL(DATABASE_URL).pathname)) {
  throw new Error('Employee deletion proof requires a disposable DEFT_TEST_DATABASE_URL');
}

const ORG_ID = randomUUID();
const OWNER_ID = randomUUID();
let db: typeof import('../src/lib/db.js').db;
let closeDb: (() => Promise<void>) | undefined;
let agentEmployeeRoutes: typeof import('../src/routes/agent-employees.js').agentEmployeeRoutes;
let mcpServerRoutes: typeof import('../src/routes/mcp-server.js').mcpServerRoutes;
let resolveMcpPrincipal: typeof import('../src/lib/mcp-token.js').resolveMcpPrincipal;
let resolveAgentChannelBearer: typeof import('../src/lib/agent-channel.js').resolveAgentChannelBearer;
let sql: typeof import('drizzle-orm').sql;
const employeeUserIds: string[] = [];

before(async () => {
  process.env.DATABASE_URL = DATABASE_URL;
  ({ db, closeDb } = await import('../src/lib/db.js'));
  ({ agentEmployeeRoutes } = await import('../src/routes/agent-employees.js'));
  ({ mcpServerRoutes } = await import('../src/routes/mcp-server.js'));
  ({ resolveMcpPrincipal } = await import('../src/lib/mcp-token.js'));
  ({ resolveAgentChannelBearer } = await import('../src/lib/agent-channel.js'));
  ({ sql } = await import('drizzle-orm'));
  await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${ORG_ID}, 'Delete Org', ${'delete-' + ORG_ID.slice(0, 8)})`);
  await db.execute(sql`INSERT INTO users (id, email, name) VALUES (${OWNER_ID}, ${OWNER_ID + '@test.local'}, 'Delete Owner')`);
  await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ORG_ID}, ${OWNER_ID}, 'owner', true)`);
});

after(async () => {
  await db.execute(sql`DELETE FROM agent_webhooks WHERE org_id = ${ORG_ID}`);
  await db.execute(sql`DELETE FROM agent_channel_tokens WHERE org_id = ${ORG_ID}`);
  await db.execute(sql`DELETE FROM mcp_tokens WHERE org_id = ${ORG_ID}`);
  await db.execute(sql`DELETE FROM api_keys WHERE org_id = ${ORG_ID}`);
  await db.execute(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${ORG_ID})`);
  await db.execute(sql`DELETE FROM agent_actions WHERE org_id = ${ORG_ID}`);
  await db.execute(sql`DELETE FROM agent_employees WHERE org_id = ${ORG_ID}`);
  await db.execute(sql`DELETE FROM org_member_privilege_history WHERE org_id = ${ORG_ID}`).catch(() => undefined);
  await db.execute(sql`DELETE FROM org_members WHERE org_id = ${ORG_ID}`);
  for (const id of [OWNER_ID, ...employeeUserIds]) {
    await db.execute(sql`DELETE FROM users WHERE id = ${id}`);
  }
  await db.execute(sql`DELETE FROM orgs WHERE id = ${ORG_ID}`);
  await closeDb?.();
});

function app() {
  const hono = new Hono();
  hono.use('/api/*', async (c, next) => {
    c.set('user', { id: OWNER_ID, org_id: ORG_ID, email: OWNER_ID + '@test.local', role: 'owner' } as any);
    await next();
  });
  hono.route('/api/agent-employees', agentEmployeeRoutes);
  hono.route('/mcp', mcpServerRoutes);
  return hono;
}

async function statusOf(promise: Promise<unknown>): Promise<number | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (err) {
    return (err as { status?: number }).status ?? -1;
  }
}

test('deleting an agent employee revokes its service API key, MCP token, channel token and webhooks', async () => {
  const created = await app().request('/api/agent-employees', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Doomed Scout', role: 'custom', system_prompt: 'Scout things.' }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const body = await created.json() as { employee: { id: string }; user_id: string; api_key: string; channel_key: string };
  employeeUserIds.push(body.user_id);
  const employeeId = body.employee.id;

  // A webhook bound to the employee.
  const slug = 'del-' + randomUUID().slice(0, 12);
  await db.execute(sql`INSERT INTO agent_webhooks (id, org_id, agent_employee_id, slug, secret_hash, enabled, created_by)
    VALUES (${randomUUID()}, ${ORG_ID}, ${employeeId}, ${slug}, 'not-a-real-hash', true, ${OWNER_ID})`);

  // A service key not bound to the employee but created by the agent's own
  // account (possible only if the agent account was ever an admin).
  const bcrypt = (await import('bcryptjs')).default;
  const unboundRaw = `deft_${randomUUID().replace(/-/g, '')}`;
  await db.execute(sql`INSERT INTO api_keys (id, org_id, agent_employee_id, name, key_hash, key_prefix, permissions, created_by)
    VALUES (${randomUUID()}, ${ORG_ID}, NULL, 'agent-made key', ${await bcrypt.hash(unboundRaw, 4)}, ${unboundRaw.slice(0, 12)}, ${sql`ARRAY['read:tasks']::text[]`}, ${body.user_id})`);

  // Before deletion every credential works.
  const before = await app().request('/mcp/tools', { headers: { authorization: `Bearer ${body.api_key}` } });
  assert.equal(before.status, 200);
  assert.equal((await app().request('/mcp/tools', { headers: { authorization: `Bearer ${unboundRaw}` } })).status, 200);
  assert.equal(await statusOf(resolveMcpPrincipal(body.api_key)), 'ok');
  assert.equal(await statusOf(resolveAgentChannelBearer(body.channel_key)), 'ok');

  const deleted = await app().request(`/api/agent-employees/${employeeId}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200, await deleted.clone().text());

  // The service API key made with the employee: 401, and inactive in the list.
  const afterLegacy = await app().request('/mcp/tools', { headers: { authorization: `Bearer ${body.api_key}` } });
  assert.equal(afterLegacy.status, 401);
  const keys = await db.execute(sql`SELECT is_active FROM api_keys WHERE org_id = ${ORG_ID} AND agent_employee_id = ${employeeId}`);
  const keyRows = ((keys as any).rows ?? keys) as Array<{ is_active: boolean }>;
  assert.ok(keyRows.length >= 1);
  assert.ok(keyRows.every((row) => row.is_active === false), 'every service API key of the employee is inactive');

  // The MCP token on /api/mcp/v1: 401 (revoked), not 403 (employee unavailable).
  assert.equal(await statusOf(resolveMcpPrincipal(body.api_key)), 401);
  const tokens = await db.execute(sql`SELECT revoked_at FROM mcp_tokens WHERE org_id = ${ORG_ID} AND agent_employee_id = ${employeeId}`);
  const tokenRows = ((tokens as any).rows ?? tokens) as Array<{ revoked_at: Date | null }>;
  assert.ok(tokenRows.length >= 1);
  assert.ok(tokenRows.every((row) => row.revoked_at !== null), 'every MCP token of the employee is revoked');
  const employee = await db.execute(sql`SELECT mcp_token_hash FROM agent_employees WHERE id = ${employeeId}`);
  assert.equal((((employee as any).rows ?? employee) as Array<{ mcp_token_hash: string | null }>)[0]?.mcp_token_hash, null);

  // A key the agent's own account created: 401 too.
  assert.equal((await app().request('/mcp/tools', { headers: { authorization: `Bearer ${unboundRaw}` } })).status, 401);

  // The Agent Channel token: 401.
  assert.equal(await statusOf(resolveAgentChannelBearer(body.channel_key)), 401);

  // Its settings pages can say that it was removed, and make no new keys for it.
  for (const [method, page] of [['GET', 'developer'], ['POST', 'regenerate-token'], ['POST', 'regenerate-channel-token']] as const) {
    const answer = await app().request(`/api/agent-employees/${employeeId}/${page}`, { method });
    assert.deepEqual([answer.status, (await answer.json() as { code: string }).code], [404, 'AGENT_REMOVED'], page);
  }

  // The employee's webhooks are disabled.
  const hooks = await db.execute(sql`SELECT enabled FROM agent_webhooks WHERE org_id = ${ORG_ID} AND agent_employee_id = ${employeeId}`);
  assert.deepEqual((((hooks as any).rows ?? hooks) as Array<{ enabled: boolean }>).map((row) => row.enabled), [false]);
});

test('an agent can be connected as the superintendent', async () => {
  const created = await app().request('/api/agent-employees', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Harbour Lead', role: 'superintendent', system_prompt: 'Keep the harbour in order.' }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const body = await created.json() as { employee: { role: string }; user_id: string };
  employeeUserIds.push(body.user_id);
  assert.equal(body.employee.role, 'superintendent');
});
