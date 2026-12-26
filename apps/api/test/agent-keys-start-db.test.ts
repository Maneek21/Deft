/**
 * What the server does with agent keys before it listens: a key ends with the
 * membership of the person who made it (lib/agent-keys-start.ts).
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-keys-start-db.test.ts
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { endLeftOverAgentKeysBeforeListen } from '../src/lib/agent-keys-start.js';
import { db } from '../src/lib/db.js';
import { DEFTY_SYSTEM_RUNTIME_KIND } from '../src/lib/defty-identity.js';
import { issuePersonalMcpToken, issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { _setPausedStartForTest } from '../src/lib/paused-start.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { agentWebhookRoutes, publicAgentWebhookRoutes } from '../src/routes/agent-webhooks.js';
import { apiKeyRoutes } from '../src/routes/api-keys.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
type Agent = { id: string; userId: string; name: string };
let ws: Workspace;
let owner = '', maya = '';

const outside = new Hono();
outside.route('/mcp', mcpServerV1Routes);
outside.route('/channel', agentChannelRoutes);
outside.route('/hook', publicAgentWebhookRoutes);

const rowsOf = async <T>(query: SQL) => (await db.execute(query)).rows as T[];
const one = async <T>(query: SQL) => (await rowsOf<T>(query))[0]!;

/** The app as this person sees it, with the role they have now. */
async function as(userId: string, method: string, path: string, body?: unknown) {
  const { role } = await one<{ role: string }>(sql`SELECT role FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${userId}`);
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ws.orgId, email: `${userId}@test.invalid`, name: 'Person', role, sid: `start-${userId}` } as never);
    await next();
  });
  for (const [at, routes] of [['agent-employees', agentEmployeeRoutes], ['api-keys', apiKeyRoutes], ['agent-webhooks', agentWebhookRoutes]] as const) app.route(`/api/${at}`, routes);
  const response = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return JSON.parse(text) as Record<string, any>;
}

async function use(raw: string) {
  const response = await outside.request('/mcp/tools/call', {
    method: 'POST', headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'task_query', arguments: {} }),
  });
  await response.text();
  return response.status;
}
const channelQuery = new URLSearchParams({
  protocol_version: 'deft.agent_channel.v2', adapter_version: '0.2.0-test', worker_id: 'worker',
  capabilities: 'single_flight_claims,renewable_leases,fencing_tokens,terminal_outcomes,identity_bound_mcp,wiki_memory_sync_v1,runtime_reconciliation_v1,runtime_attestation_v1',
});
async function connect(raw: string) {
  const response = await outside.request(`/channel/connect?${channelQuery}`, { headers: { authorization: `Bearer ${raw}` } });
  await response.text();
  return response.status;
}
async function call({ slug, key }: { slug: string; key: string }) {
  const body = JSON.stringify({ event: 'ping' });
  const response = await outside.request(`/hook/${slug}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-deft-webhook-signature': `sha256=${createHmac('sha256', key).update(body).digest('hex')}` }, body,
  });
  await response.text();
  return response.status < 300;
}

/** A key kept only on the agent's row, and in the list when it has a maker. */
async function olderKey(agent: Agent, maker?: string) {
  const raw = `deft_${randomBytes(24).toString('hex')}`, hash = await bcrypt.hash(raw, 4);
  await db.execute(sql`UPDATE agent_employees SET mcp_token_hash = ${hash} WHERE id = ${agent.id}`);
  if (maker) await db.execute(sql`INSERT INTO api_keys (id, org_id, agent_employee_id, name, key_hash, key_prefix, permissions, created_by)
    VALUES (${randomUUID()}, ${ws.orgId}, ${agent.id}, 'Key', ${hash}, 'deft_test', ARRAY['read:tasks'], ${maker})`);
  return raw;
}
/** One of each: a key, a key for the live connection and a webhook. */
async function keysBy(maker: string, agent: Agent) {
  const made = await as(maker, 'POST', `/api/agent-employees/${agent.id}/regenerate-token`, { mcp_app_scopes: [], mcp_resource_scopes: [] });
  const channel = await as(maker, 'POST', `/api/agent-employees/${agent.id}/regenerate-channel-token`, {});
  const hook = await as(maker, 'POST', '/api/agent-webhooks', { agent_employee_id: agent.id });
  return { key: made.api_key as string, channel: channel.channel_key as string, hook: { slug: hook.webhook.slug as string, key: hook.hmac_key as string } };
}
type Keys = Awaited<ReturnType<typeof keysBy>>;
const working = async (keys: Keys) => [await use(keys.key) === 200, await connect(keys.channel) === 200, await call(keys.hook)];
const ALL = [true, true, true], NONE = [false, false, false];

/** The two states a membership can have that end nothing by themselves in the database. */
const gone: Record<string, (person: string) => Promise<unknown>> = {
  removed: async (person) => {
    await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
    await db.execute(sql`UPDATE api_keys SET is_active = false WHERE org_id = ${ws.orgId} AND created_by = ${person}`);
  },
  'made a guest': (person) => db.execute(sql`UPDATE org_members SET role = 'guest' WHERE org_id = ${ws.orgId} AND user_id = ${person}`),
  'without a membership': (person) => db.execute(sql`DELETE FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${person}`),
};
const start = (options = {}) => endLeftOverAgentKeysBeforeListen({ orgIds: [ws.orgId], ...options });
const entries = () => rowsOf<{ entity_type: string; actor_type: string; metadata: any }>(sql`SELECT entity_type, actor_type, metadata FROM audit_log
  WHERE org_id = ${ws.orgId} AND action = 'agent_employee.keys_ended' ORDER BY created_at`);
/** Everything a start may change, times included. The use of a key is stamped by the key itself. */
const state = async () => JSON.stringify([
  await rowsOf(sql`SELECT id, revoked_at::text, updated_at::text, token_hash FROM mcp_tokens WHERE org_id = ${ws.orgId} ORDER BY id`),
  await rowsOf(sql`SELECT id, is_active, updated_at::text FROM api_keys WHERE org_id = ${ws.orgId} ORDER BY id`),
  await rowsOf(sql`SELECT id, is_active, revoked_at::text FROM agent_channel_tokens WHERE org_id = ${ws.orgId} ORDER BY id`),
  await rowsOf(sql`SELECT id, enabled, updated_at::text FROM agent_webhooks WHERE org_id = ${ws.orgId} ORDER BY id`),
  await rowsOf(sql`SELECT id, is_active, mcp_token_hash, created_by, updated_at::text FROM agent_employees WHERE org_id = ${ws.orgId} ORDER BY id`),
  await entries(),
]);

before(async () => {
  ws = await createAgentAccessWorkspace('Keys at start');
  owner = await ws.person('Olive', 'owner');
  maya = await ws.person('Maya', 'admin');
});
after(async () => {
  _setPausedStartForTest(false);
  await db.execute(sql`DELETE FROM agent_webhooks WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${ws.orgId})`);
  await db.execute(sql`DELETE FROM oauth_audit_events WHERE org_id = ${ws.orgId}`);
  await ws.drop();
});

test('the server awaits it before it listens', () => {
  const server = readFileSync(resolve(import.meta.dirname, '../src/server.ts'), 'utf8');
  const at = server.indexOf('await endLeftOverAgentKeysBeforeListen(');
  assert.ok(at > 0 && at < server.indexOf('serve({'));
});

for (const [how, leave] of Object.entries(gone)) {
  test(`${how}: the agent keys they made end, the agents stay on, and a new key works`, async () => {
    const lena = await ws.person('Lena', 'admin');
    const hers = await ws.agent(`Own ${how}`, lena), other = await ws.agent(`Other ${how}`, maya);
    const older = await ws.agent(`Older ${how}`, maya), olderOwn = await ws.agent(`Older own ${how}`, lena);
    const keys = [await keysBy(lena, hers), await keysBy(lena, other)];
    const oldKeys = [await olderKey(older, lena), await olderKey(olderOwn, lena)];
    const before = (await entries()).length;
    await leave(lena);
    // The state before the start: nothing has ended the keys of the live connection, the webhooks and the tokens.
    for (const made of keys) assert.deepEqual(await working(made), ALL);

    const lines: string[] = [], log = console.log;
    console.log = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
    try { assert.equal(await start(), 4); } finally { console.log = log; }
    assert.deepEqual(lines, ['[startup] Ended keys of 4 agent(s): the person who made them is no longer a member']);

    for (const made of keys) assert.deepEqual(await working(made), NONE);
    for (const raw of oldKeys) assert.equal(await use(raw), 401);
    const agents = [hers, other, older, olderOwn];
    const rows = await rowsOf<{ is_active: boolean; held: boolean }>(sql`SELECT is_active, mcp_token_hash IS NOT NULL AS held FROM agent_employees
      WHERE id IN (${sql.join(agents.map(agent => sql`${agent.id}`), sql`, `)})`);
    assert.deepEqual(rows, agents.map(() => ({ is_active: true, held: false })));
    const list = (await as(owner, 'GET', '/api/api-keys')) as unknown as Array<Record<string, any>>;
    const listed = list.filter((key) => agents.some((agent) => agent.id === key.agent_employee_id));
    assert.deepEqual(listed.map((key) => [key.is_active, key.agent_key]), agents.map(() => [false, true]));
    assert.equal((await as(owner, 'GET', `/api/agent-employees/${other.id}/developer`)).mcp_token_masked, null);

    const made = await entries();
    assert.equal(made.length, before + 1, 'one entry for the workspace');
    assert.deepEqual(made.at(-1), {
      entity_type: 'org', actor_type: 'system',
      metadata: { reason: 'maker_not_a_member', agent_employee_ids: agents.map((agent) => agent.id).sort(), maker_user_ids: [lena] },
    });

    const again = await state();
    assert.equal(await start(), 0);
    assert.equal(await state(), again, 'a second start changes nothing');
    assert.deepEqual(await working(await keysBy(maya, other)), ALL);
  });
}

test('every other key goes on working', async () => {
  const lena = await ws.person('Lena', 'admin'), guest = await ws.person('Gus', 'admin'), plain = await ws.person('Mo');
  const shared = await ws.agent('Shared', maya), unknown = await ws.agent('Unknown', maya), byAgent = await ws.agent('By an agent', maya);
  const unlisted = await ws.agent('Unlisted', lena), after = await ws.agent('After', lena), personal = await ws.agent('Personal', plain);
  // Lena's keys first, then Maya's in their place.
  const replaced = await olderKey(after, lena), current = await olderKey(after, maya);
  const hers = await keysBy(lena, shared), mine = await keysBy(maya, shared);
  const mayas = await keysBy(owner, personal);
  const { raw: members } = await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: personal.id, createdBy: plain, bcryptRounds: 4 });
  const { raw: noMaker } = await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: unknown.id, bcryptRounds: 4 });
  const { raw: agentMade } = await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: byAgent.id, createdBy: shared.userId, bcryptRounds: 4 });
  const noList = await olderKey(unlisted);
  const own = await issuePersonalMcpToken({ orgId: ws.orgId, userId: guest, createdBy: guest, scopes: ['read:workspace', 'read:tasks'], name: 'Gus' });
  // An agent that has left, and a person who left and came back.
  const formerAgent = await ws.agent('Former agent', maya), back = await ws.agent('Back', maya), ben = await ws.person('Ben', 'admin');
  const { raw: formerMade } = await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: byAgent.id, createdBy: formerAgent.userId, bcryptRounds: 4 });
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${formerAgent.userId}`);
  const bens = await keysBy(ben, back);
  await gone.removed!(ben);
  await db.execute(sql`UPDATE org_members SET is_active = true, role = 'member' WHERE org_id = ${ws.orgId} AND user_id = ${ben}`);
  await gone.removed!(lena);
  await gone['made a guest']!(guest);
  // Another workspace, where Lena is still an admin.
  const elsewhere = await createAgentAccessWorkspace('Elsewhere');
  try {
    const boss = await elsewhere.person('Boss', 'owner'), far = await elsewhere.agent('Far', boss);
    await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${elsewhere.orgId}, ${lena}, 'admin', true)`);
    const { raw: there } = await issueScopedEmployeeMcpToken({ orgId: elsewhere.orgId, employeeId: far.id, createdBy: lena, bcryptRounds: 4 });
    const others = async () => [await use(current), await use(members), await use(noMaker), await use(agentMade), await use(noList), await use(own.raw), await use(there), await use(formerMade)];
    const before = await others();
    assert.deepEqual(before, [200, 200, 200, 200, 200, 200, 200, 200]);
    await start({ orgIds: [ws.orgId, elsewhere.orgId] });
    assert.deepEqual(await others(), before);
    assert.deepEqual([await working(mine), await working(mayas), await working(bens)], [ALL, ALL, ALL]);
    assert.deepEqual([await working(hers), await use(replaced)], [NONE, 401]);
  } finally {
    await elsewhere.drop();
  }
});

test('each kind of key is found by itself', async () => {
  const guest = await ws.person('Gia', 'admin');
  const agents = await Promise.all(['token', 'list', 'channel', 'webhook', 'older in the list', 'older with a token'].map((name) => ws.agent(`Only ${name}`, maya)));
  const [token, list, channel, webhook, older, olderToken] = agents as [Agent, Agent, Agent, Agent, Agent, Agent];
  await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: token.id, createdBy: guest, bcryptRounds: 4 });
  await db.execute(sql`UPDATE agent_employees SET mcp_token_hash = NULL WHERE id = ${token.id}`);
  await db.execute(sql`INSERT INTO api_keys (id, org_id, agent_employee_id, name, key_hash, key_prefix, permissions, created_by)
    VALUES (${randomUUID()}, ${ws.orgId}, ${list.id}, 'Key', 'none', 'deft_test', ARRAY['read:tasks'], ${guest})`);
  await as(guest, 'POST', `/api/agent-employees/${channel.id}/regenerate-channel-token`, {});
  await as(guest, 'POST', '/api/agent-webhooks', { agent_employee_id: webhook.id });
  await olderKey(older, guest);
  await db.execute(sql`UPDATE api_keys SET is_active = false WHERE agent_employee_id = ${older.id}`);
  await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: olderToken.id, createdBy: guest, bcryptRounds: 4 });
  await db.execute(sql`UPDATE mcp_tokens SET revoked_at = now() WHERE agent_employee_id = ${olderToken.id}`);
  await gone['made a guest']!(guest);
  assert.equal(await start(), agents.length);
  assert.deepEqual((await entries()).at(-1)!.metadata.agent_employee_ids, agents.map((agent) => agent.id).sort());
  assert.equal(await start(), 0);
});

test('a key replaced while the start waits is not reported', async () => {
  const lena = await ws.person('Lena', 'admin');
  const agent = await ws.agent('Swap', maya);
  await olderKey(agent, lena);
  await gone.removed!(lena);
  const before = (await entries()).length;
  let waiting: Promise<number> | undefined;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM agent_employees WHERE id = ${agent.id} FOR UPDATE`);
    waiting = start();
    for (let n = 0; ; n += 1) {
      const { count } = await one<{ count: number }>(sql`SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%agent_employees%'`);
      if (count > 0) break;
      assert.ok(n < 100, 'the start waits for the agent');
      await new Promise((done) => setTimeout(done, 50));
    }
    await tx.execute(sql`UPDATE agent_employees SET mcp_token_hash = ${await bcrypt.hash('another key', 4)} WHERE id = ${agent.id}`);
  });
  assert.equal(await waiting, 0);
  assert.equal((await entries()).length, before);
});

test('two servers starting at once end the keys once', async () => {
  const lena = await ws.person('Lena', 'admin'), kai = await ws.person('Kai', 'admin');
  const agents = [await ws.agent('Twin', maya), await ws.agent('Twin two', maya)];
  const keys = [await keysBy(lena, agents[0]!), await keysBy(kai, agents[1]!)];
  await gone.removed!(lena);
  await gone['made a guest']!(kai);
  const before = (await entries()).length;
  assert.deepEqual((await Promise.all([start(), start(), start()])).sort(), [0, 0, 2]);
  assert.equal((await entries()).length, before + 1);
  for (const made of keys) assert.deepEqual(await working(made), NONE);
});

test('it ends all of them or none, and the server does not listen meanwhile', async () => {
  const lena = await ws.person('Lena', 'admin');
  const agent = await ws.agent('Held', maya);
  const keys = await keysBy(lena, agent);
  await gone.removed!(lena);
  const before = await state();
  const { warn, error } = console, lines: string[] = [];
  console.warn = console.error = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
  let listened = false;
  const blocked = (options = {}) => start({ tries: 2, lockWaitMs: 200, ...options }).then(() => { listened = true; });
  const refused = { message: 'The check of agent keys could not finish' };
  try {
    // Somebody else holds the agent.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM agent_employees WHERE id = ${agent.id} FOR UPDATE`);
      await assert.rejects(blocked(), refused);
      // Longer than it may take in all.
      await assert.rejects(blocked({ tries: 1, lockWaitMs: 1500, limitMs: 300 }), refused);
      await new Promise((done) => setTimeout(done, 1500));
    });
    assert.equal(await state(), before);
    // The last of the four kinds can't be written.
    const name = `refuse_${randomUUID().replaceAll('-', '')}`;
    await db.execute(sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`));
    try {
      await db.execute(sql.raw(`CREATE TRIGGER ${name} BEFORE UPDATE ON agent_webhooks FOR EACH ROW WHEN (OLD.agent_employee_id = '${agent.id}') EXECUTE FUNCTION ${name}()`));
      await assert.rejects(blocked(), refused);
    } finally {
      await db.execute(sql.raw(`DROP FUNCTION ${name}() CASCADE`));
    }
    assert.equal(await state(), before);
  } finally {
    Object.assign(console, { warn, error });
  }
  assert.equal(listened, false);
  assert.deepEqual(new Set(lines), new Set([
    '[startup] The check of agent keys failed (attempt 1); trying again',
    '[startup] The check of agent keys could not finish, so the server does not listen. See that the database answers and nothing holds a long lock, then start again.',
  ]));
  assert.equal(await start(), 1);
  assert.deepEqual(await working(keys), NONE);
});

test('a paused start writes nothing, and the next normal one ends them', async () => {
  const lena = await ws.person('Lena', 'admin');
  const agent = await ws.agent('Paused start', maya);
  const keys = await keysBy(lena, agent);
  await gone['made a guest']!(lena);
  const before = await state();
  _setPausedStartForTest(true);
  try { assert.equal(await start(), 0); } finally { _setPausedStartForTest(false); }
  assert.equal(await state(), before);
  assert.equal(await start(), 1);
  assert.deepEqual(await working(keys), NONE);
});

/** Until somebody waits for a lock. */
async function somebodyWaits() {
  for (let n = 0; ; n += 1) {
    const { count } = await one<{ count: number }>(sql`SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (count > 0) return;
    assert.ok(n < 100, 'the start waits');
    await new Promise((done) => setTimeout(done, 50));
  }
}

test('nothing is ended after the time is over, also when the lock is free again then', async () => {
  const lena = await ws.person('Lena', 'admin');
  const agent = await ws.agent('Too late', maya);
  const keys = await keysBy(lena, agent);
  await gone.removed!(lena);
  const before = await state();
  const { warn, error } = console, lines: string[] = [];
  console.warn = console.error = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM agent_employees WHERE id = ${agent.id} FOR UPDATE`);
      // Gives up for good while it still waits for the agent.
      await assert.rejects(start({ tries: 4, lockWaitMs: 20_000, limitMs: 500 }), { message: 'The check of agent keys could not finish' });
    });
    await new Promise((done) => setTimeout(done, 2500));
  } finally {
    Object.assign(console, { warn, error });
  }
  assert.equal(await state(), before);
  assert.equal(lines.length, 1, 'it does not try again either');
  assert.deepEqual(await working(keys), ALL);
  assert.equal(await start(), 1);
});

test('an empty list of workspaces ends nothing', async () => {
  const lena = await ws.person('Lena', 'admin');
  const keys = await keysBy(lena, await ws.agent('Not named', maya));
  await gone.removed!(lena);
  const before = await state();
  assert.equal(await start({ orgIds: [] }), 0);
  assert.equal(await state(), before);
  assert.deepEqual(await working(keys), ALL);
  assert.equal(await start(), 1);
});

test("a guest's own key stays, and so does an older key of the built-in assistant", async () => {
  const gus = await ws.person('Gus', 'admin');
  const own = randomUUID(), assistant = await ws.agent('Assistant', maya);
  await db.execute(sql`INSERT INTO api_keys (id, org_id, name, key_hash, key_prefix, permissions, created_by)
    VALUES (${own}, ${ws.orgId}, 'Own', ${await bcrypt.hash('own key', 4)}, 'deft_own', ARRAY['read:tasks'], ${gus})`);
  await olderKey(assistant, gus);
  await db.execute(sql`UPDATE api_keys SET is_active = false WHERE agent_employee_id = ${assistant.id}`);
  await db.execute(sql`UPDATE agent_employees SET runtime_kind = ${DEFTY_SYSTEM_RUNTIME_KIND} WHERE id = ${assistant.id}`);
  const { runtime_kind: kind, mcp_token_hash: hash } = await one<{ runtime_kind: string; mcp_token_hash: string }>(sql`SELECT runtime_kind, mcp_token_hash FROM agent_employees WHERE id = ${assistant.id}`);
  assert.equal(kind, DEFTY_SYSTEM_RUNTIME_KIND);
  await gone['made a guest']!(gus);
  const before = await state();
  assert.equal(await start(), 0);
  assert.equal(await state(), before);
  assert.ok(hash);
  assert.deepEqual(await one(sql`SELECT is_active FROM api_keys WHERE id = ${own}`), { is_active: true });
});

test('someone who is back while the start waits keeps their keys', async () => {
  const lena = await ws.person('Lena', 'admin');
  const keys = await keysBy(lena, await ws.agent('Back in time', maya));
  await gone['made a guest']!(lena);
  let waiting: Promise<number> | undefined;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${lena} FOR UPDATE`);
    await tx.execute(sql`UPDATE org_members SET role = 'admin' WHERE org_id = ${ws.orgId} AND user_id = ${lena}`);
    waiting = start();
    await somebodyWaits();
  });
  assert.equal(await waiting, 0);
  assert.deepEqual(await working(keys), ALL);
});
