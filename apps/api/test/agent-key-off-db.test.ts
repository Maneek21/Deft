/**
 * Settings, Service API access: ending an agent's key ends it everywhere, and
 * for good. The list says whether a key still signs its agent in.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-key-off-db.test.ts
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../src/lib/db.js';
import { issuePersonalMcpToken, issueScopedEmployeeMcpToken, mcpTokenVerificationCacheForTests } from '../src/lib/mcp-token.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { apiKeyRoutes } from '../src/routes/api-keys.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { memberRoutes } from '../src/routes/members.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner = '', maya = '';
type Agent = { id: string; userId: string; name: string };
type Key = { id: string; raw: string };

const outside = new Hono();
outside.route('/mcp', mcpServerV1Routes);
outside.route('/channel', agentChannelRoutes);

/** The app as this person sees it. */
async function as(userId: string, method: string, path: string, body?: unknown) {
  const role = (await one<{ role: string }>(sql`SELECT role FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${userId}`)).role;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ws.orgId, email: `${userId}@test.invalid`, name: 'Person', role, sid: `keys-${userId}` } as never);
    await next();
  });
  app.onError((_error, c) => c.json({ error: 'failed', code: 'INTERNAL_ERROR' }, 500));
  for (const [at, routes] of [['agent-employees', agentEmployeeRoutes], ['api-keys', apiKeyRoutes], ['members', memberRoutes]] as const) app.route(`/api/${at}`, routes);
  const response = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}
async function ok(request: ReturnType<typeof as>) {
  const { status, body } = await request;
  assert.ok(status >= 200 && status < 300, `${status} ${JSON.stringify(body)}`);
  return body;
}
const rowsOf = async <T>(query: SQL) => (await db.execute(query)).rows as T[];
const one = async <T>(query: SQL) => (await rowsOf<T>(query))[0]!;

/** Calls Deft with this key, the way an agent does. */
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

/** "New key" on the agent's page. */
async function newKey(maker: string, agent: Agent): Promise<Key> {
  const made = await ok(as(maker, 'POST', `/api/agent-employees/${agent.id}/regenerate-token`, { mcp_app_scopes: [], mcp_resource_scopes: [] }));
  const row = await one<{ id: string }>(sql`SELECT k.id FROM api_keys k JOIN mcp_tokens t ON t.token_hash = k.key_hash WHERE t.id = ${made.mcp_token_id}`);
  return { id: row.id, raw: made.api_key };
}
async function listed(agent: Agent, hash: string, maker: string) {
  const id = randomUUID();
  await db.execute(sql`INSERT INTO api_keys (id, org_id, agent_employee_id, name, key_hash, key_prefix, permissions, created_by)
    VALUES (${id}, ${ws.orgId}, ${agent.id}, 'Key', ${hash}, 'deft_test', ARRAY['read:tasks'], ${maker})`);
  return id;
}
/** A key from before keys had their own table: its hash is on the agent's row. */
async function olderKey(agent: Agent, maker = maya): Promise<Key> {
  const raw = `deft_${randomBytes(24).toString('hex')}`, hash = await bcrypt.hash(raw, 4);
  await db.execute(sql`UPDATE agent_employees SET mcp_token_hash = ${hash} WHERE id = ${agent.id}`);
  return { id: await listed(agent, hash, maker), raw };
}
const shown = async (id: string, viewer = owner) =>
  ((await ok(as(viewer, 'GET', '/api/api-keys'))) as unknown as Array<Record<string, any>>).find((key) => key.id === id);
const end = (id: string, by = maya) => as(by, 'PUT', `/api/api-keys/${id}`, { is_active: false });
const ENDED = { code: 'AGENT_KEY_ENDED', error: "This key has ended. Make a new key on the agent's page." };
const FIXED = { code: 'AGENT_KEY_FIXED', error: "This key follows the agent's own access. Change the agent, or make a new key on its page." };

before(async () => {
  ws = await createAgentAccessWorkspace('Ending keys');
  owner = await ws.person('Olive', 'owner');
  maya = await ws.person('Maya', 'admin');
});
after(async () => {
  await db.execute(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${ws.orgId})`);
  await db.execute(sql`DELETE FROM oauth_audit_events WHERE org_id = ${ws.orgId}`);
  await ws.drop();
});

test('an ended key is refused at the next call, also when it was checked a moment ago', async () => {
  const agent = await ws.agent('Robin', maya);
  const key = await newKey(maya, agent);
  mcpTokenVerificationCacheForTests.clear();
  assert.deepEqual([await use(key.raw), await use(key.raw)], [200, 200]);
  assert.ok(mcpTokenVerificationCacheForTests.stats().hits > 0, 'the second call used the remembered check');
  const answer = await ok(end(key.id));
  assert.equal(await use(key.raw), 401);
  assert.deepEqual([answer.is_active, answer.agent_key, 'key_hash' in answer], [false, true, false]);
  const token = await one<{ version: number; revoked: boolean }>(sql`SELECT app_run_authorization_version AS version, revoked_at IS NOT NULL AS revoked FROM mcp_tokens WHERE agent_employee_id = ${agent.id}`);
  assert.deepEqual(token, { version: 2, revoked: true });
  await ok(end(key.id));
  assert.equal(await use(key.raw), 401, 'ending it twice changes nothing');
});

test('deleting an agent whose account a copy shares ends its own keys, and none of the copy\'s', async () => {
  const agent = await ws.agent('Wren', maya), copy = await ws.agent('Wren two', maya);
  await db.execute(sql`UPDATE agent_employees SET user_id = ${agent.userId} WHERE id = ${copy.id}`);
  const [key, kept] = [await newKey(maya, agent), await newKey(maya, copy)];
  assert.deepEqual([await use(key.raw), await use(kept.raw)], [200, 200]);
  await ok(as(maya, 'DELETE', `/api/agent-employees/${agent.id}`));
  assert.deepEqual([await use(key.raw), await use(kept.raw)], [401, 200]);
  assert.equal((await shown(kept.id))?.is_active, true);
  assert.notEqual((await shown(key.id))?.is_active, true, 'the list does not show it as on');
  assert.deepEqual(await rowsOf(sql`SELECT id FROM mcp_tokens WHERE agent_employee_id = ${agent.id} AND revoked_at IS NULL`), []);
});

test('a key someone made for another person\'s agent ends when they are removed', async () => {
  const pia = await ws.person('Pia', 'admin');
  const agent = await ws.agent('Lark', maya);
  const key = await newKey(pia, agent);
  assert.equal(await use(key.raw), 200);
  await ok(as(owner, 'DELETE', `/api/members/${pia}`));
  assert.equal(await use(key.raw), 401);
  assert.equal((await shown(key.id))?.is_active, false);
});

test('a deleted key is refused, and the agent shows no key', async () => {
  const lena = await ws.person('Lena', 'admin');
  const agent = await ws.agent('Kite', lena);
  const key = await newKey(maya, agent);
  assert.equal(await use(key.raw), 200);
  const state = async () => ({
    masked: (await ok(as(maya, 'GET', `/api/agent-employees/${agent.id}/developer`))).mcp_token_masked,
    ending: (await ok(as(owner, 'GET', `/api/members/${lena}/offboarding-preview`))).revoke_now.active_mcp_tokens,
  });
  assert.deepEqual(await state(), { masked: '********', ending: 1 });
  await ok(as(maya, 'DELETE', `/api/api-keys/${key.id}`));
  assert.equal(await use(key.raw), 401);
  assert.equal(await shown(key.id), undefined);
  assert.deepEqual(await state(), { masked: null, ending: 0 });
});

test('an older key is refused after it is ended or deleted', async () => {
  for (const how of ['ended', 'deleted']) {
    const agent = await ws.agent(`Elder ${how}`, maya);
    const key = await olderKey(agent);
    assert.deepEqual([await use(key.raw), await use(key.raw)], [200, 200]);
    const listedAs = (await shown(key.id))!;
    await ok(how === 'ended' ? end(key.id) : as(maya, 'DELETE', `/api/api-keys/${key.id}`));
    assert.equal(await use(key.raw), 401, how);
    assert.deepEqual([listedAs.is_active, listedAs.agent_key], [true, true]);
    const again = await as(maya, 'PUT', `/api/api-keys/${key.id}`, { is_active: true });
    assert.deepEqual([again.status, again.body.code], how === 'ended' ? [409, 'AGENT_KEY_ENDED'] : [404, 'NOT_FOUND']);
    assert.equal(await use(key.raw), 401, `${how}, for good`);
  }
});

test('an older key that has ended is still listed as a key of its agent, and is off', async () => {
  const ways: Record<string, (agent: Agent, key: Key, by: string) => Promise<unknown>> = {
    ended: (_agent, key) => ok(end(key.id)),
    replaced: (agent) => newKey(maya, agent),
    'taken over': (agent) => ok(as(maya, 'POST', `/api/agent-employees/${agent.id}/take-over`, {})),
    'its owner left': (_agent, _key, by) => ok(as(owner, 'DELETE', `/api/members/${by}`, {})),
    'its agent deleted': (agent) => ok(as(maya, 'DELETE', `/api/agent-employees/${agent.id}`)),
  };
  for (const [how, finish] of Object.entries(ways)) {
    const by = await ws.person('Lena', 'admin');
    const agent = await ws.agent(`Elder, ${how}`, by), other = await ws.agent(`Younger, ${how}`, maya);
    const key = await olderKey(agent), otherKey = await olderKey(other);
    if (how === 'taken over') await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${by}`);
    assert.deepEqual([await use(key.raw), await use(otherKey.raw)], [200, 200], how);
    await finish(agent, key, by);
    assert.deepEqual([await use(key.raw), await use(otherKey.raw)], [401, 200], how);
    const [row, otherRow] = [(await shown(key.id))!, (await shown(otherKey.id))!];
    assert.deepEqual([row.is_active, row.agent_key, otherRow.is_active, otherRow.agent_key], [false, true, true, true], how);
    const tokens = await rowsOf(sql`SELECT principal_kind, user_id, token_prefix, scopes, revoked_at IS NOT NULL AS revoked FROM mcp_tokens
      WHERE org_id = ${ws.orgId} AND token_hash = (SELECT key_hash FROM api_keys WHERE id = ${key.id})`);
    assert.deepEqual(tokens, [{ principal_kind: 'agent', user_id: null, token_prefix: '', scopes: [], revoked: true }], how);
    if (how !== 'ended' && how !== 'replaced') continue;
    const put = async (body: unknown) => { const { status, body: answer } = await as(maya, 'PUT', `/api/api-keys/${key.id}`, body); return [status, answer]; };
    assert.deepEqual(await put({ is_active: true }), [409, ENDED], how);
    assert.deepEqual(await put({ rate_limit_per_minute: 1 }), [409, FIXED], how);
  }
});

test('an older key that is off in the list signs nobody in, also when it was checked a moment ago', async () => {
  const agent = await connectedAgent('Plover', maya), other = await ws.agent('Dunlin', maya);
  const key = await olderKey(agent), otherKey = await olderKey(other);
  mcpTokenVerificationCacheForTests.clear();
  assert.deepEqual([await use(key.raw), await use(key.raw), await use(otherKey.raw)], [200, 200, 200]);
  assert.ok(mcpTokenVerificationCacheForTests.stats().hits > 0, 'the check is remembered');
  await db.execute(sql`UPDATE api_keys SET is_active = false WHERE id = ${key.id}`);
  assert.deepEqual([await use(key.raw), await use(otherKey.raw)], [401, 200]);
  mcpTokenVerificationCacheForTests.clear();
  assert.deepEqual([await use(key.raw), await use(otherKey.raw)], [401, 200]);
  assert.deepEqual([(await shown(key.id))!.is_active, (await shown(otherKey.id))!.is_active], [false, true]);
  const again = await as(maya, 'PUT', `/api/api-keys/${key.id}`, { is_active: true });
  assert.deepEqual([again.status, again.body], [409, ENDED]);
  assert.deepEqual(await pageOf(agent), { on: true, has: false, masked: null });
  await ok(as(maya, 'DELETE', `/api/api-keys/${key.id}`));
  assert.equal(await use(key.raw), 401, 'also when it is taken off the list');
  assert.equal(await use((await newKey(maya, agent)).raw), 200, 'a new key works');
  assert.deepEqual(await pageOf(agent), { on: true, has: true, masked: '********' });
});

test('an older key that is twice in the list is one key, and off when either is', async () => {
  const lena = await ws.person('Lena', 'admin');
  const agent = await ws.agent('Whimbrel', maya);
  const key = await olderKey(agent, lena);
  const { hash } = await one<{ hash: string }>(sql`SELECT key_hash AS hash FROM api_keys WHERE id = ${key.id}`);
  const again = await listed(agent, hash, lena);
  assert.deepEqual([await use(key.raw), await endingKeys(lena)], [200, 1]);
  await db.execute(sql`UPDATE api_keys SET is_active = false WHERE id = ${again}`);
  assert.deepEqual([await use(key.raw), await endingKeys(lena)], [401, 0]);
  assert.deepEqual([(await shown(key.id))!.is_active, (await shown(again))!.is_active], [false, false]);
});

test('a removal counts the key that is on, and not an older one it replaced', async () => {
  const lena = await ws.person('Lena', 'admin');
  const agent = await ws.agent('Swift', lena);
  await olderKey(agent);
  // The page shows the sum.
  const ending = async () => {
    const { active_mcp_tokens, active_api_keys } = (await ok(as(owner, 'GET', `/api/members/${lena}/offboarding-preview`))).revoke_now;
    return active_mcp_tokens + active_api_keys;
  };
  assert.equal(await ending(), 1);
  await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: agent.id, bcryptRounds: 4 });
  assert.equal(await ending(), 1);
});

test('ending one key leaves every other key alone', async () => {
  const agent = await ws.agent('Wren', maya), other = await ws.agent('Jay', maya);
  const first = await newKey(maya, agent), others = await newKey(maya, other);
  const second = await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: agent.id, bcryptRounds: 4 });
  const secondId = await listed(agent, second.tokenHash, maya);
  const channel = (await ok(as(maya, 'POST', `/api/agent-employees/${agent.id}/regenerate-channel-token`, {}))).channel_key;
  const person = await issuePersonalMcpToken({ orgId: ws.orgId, userId: maya, createdBy: maya, scopes: ['read:workspace', 'read:tasks'], name: 'Maya' });
  const alive = async () => [await use(second.raw), await use(others.raw), await use(person.raw), await connect(channel)];
  assert.equal(await use(first.raw), 200);
  assert.deepEqual(await alive(), [200, 200, 200, 200]);
  await ok(end(first.id));
  assert.equal(await use(first.raw), 401);
  assert.deepEqual(await alive(), [200, 200, 200, 200]);
  assert.equal((await shown(secondId))!.is_active, true);
  await ok(as(maya, 'DELETE', `/api/api-keys/${secondId}`));
  assert.deepEqual(await alive(), [401, 200, 200, 200]);
});

test('an ended key cannot be turned on again', async () => {
  const agent = await ws.agent('Finch', maya);
  const key = await newKey(maya, agent);
  assert.equal(await use(key.raw), 200);
  await ok(end(key.id));
  for (const body of [{ is_active: true }, { is_active: true, name: 'Back' }]) {
    const again = await as(maya, 'PUT', `/api/api-keys/${key.id}`, body);
    assert.deepEqual([again.status, again.body], [409, ENDED]);
  }
  assert.equal(await use(key.raw), 401);
  const replaced = await newKey(maya, agent), current = await newKey(maya, agent);
  const again = await as(maya, 'PUT', `/api/api-keys/${replaced.id}`, { is_active: true });
  assert.deepEqual([again.status, again.body], [409, ENDED]);
  assert.deepEqual([await use(key.raw), await use(replaced.raw), await use(current.raw)], [401, 401, 200]);
  assert.deepEqual([(await shown(replaced.id))!.is_active, (await shown(current.id))!.is_active], [false, true]);
  // A key that works may be told again that it is on.
  assert.equal((await ok(as(maya, 'PUT', `/api/api-keys/${current.id}`, { is_active: true }))).is_active, true);
});

test("an agent's key takes a new name and no limits of its own", async () => {
  const agent = await ws.agent('Tern', maya);
  const key = await newKey(maya, agent);
  assert.equal(await use(key.raw), 200);
  const row = () => one(sql`SELECT * FROM api_keys WHERE id = ${key.id}`);
  const before = await row();
  for (const field of [
    { expires_at: '2020-01-01' }, { expires_at: null }, { permissions: ['read:tasks'] }, { rate_limit_per_minute: 1 }, { rate_limit_per_day: 1 },
    { rate_limit_per_day: 1, is_active: false },
  ]) for (const body of [field, { ...field, name: 'Other' }]) {
    const refused = await as(maya, 'PUT', `/api/api-keys/${key.id}`, body);
    assert.deepEqual([refused.status, refused.body], [409, FIXED], JSON.stringify(body));
    assert.deepEqual(await row(), before);
  }
  assert.equal(await use(key.raw), 200);
  assert.equal((await ok(as(maya, 'PUT', `/api/api-keys/${key.id}`, { name: 'Other' }))).name, 'Other');
  assert.equal(await use(key.raw), 200);
});

test('the list says whether a key works, and a working key can be ended', async () => {
  const agent = await ws.agent('Swift', maya);
  const key = await newKey(maya, agent);
  await db.execute(sql`UPDATE api_keys SET is_active = false WHERE id = ${key.id}`);
  assert.equal(await use(key.raw), 200);
  const before = (await shown(key.id))!;
  await ok(end(key.id));
  assert.equal(await use(key.raw), 401);
  assert.deepEqual([before.is_active, before.agent_key, 'key_hash' in before], [true, true, false]);
  assert.equal((await shown(key.id))!.is_active, false);
});

test('the list of agents says which of them have a key that works, to those who may use them', async () => {
  const [robin, wren, lark] = [await ws.agent('Robin list', maya), await ws.agent('Wren list', maya), await ws.agent('Lark list', maya)];
  const [first, older] = [await newKey(maya, robin), await olderKey(wren)];
  const has = async (viewer: string, expand = '?expand=stats') => {
    const agents = (await ok(as(viewer, 'GET', `/api/agent-employees${expand}`))) as unknown as Array<Record<string, any>>;
    return [robin, wren, lark].map(({ id }) => agents.find((agent) => agent.id === id)?.has_key);
  };
  assert.deepEqual(await has(maya), [true, true, false]);
  await ok(end(first.id));
  await ok(end(older.id));
  assert.deepEqual(await has(maya), [false, false, false]);
  await newKey(maya, robin);
  assert.deepEqual(await has(maya), [true, false, false]);
  assert.deepEqual(await has(maya, ''), [undefined, undefined, undefined]);
});

test('a service key that signs no agent in keeps its switch and its limits', async () => {
  const agent = await ws.agent('Lark', maya);
  for (const agentId of [undefined, agent.id]) {
    const made = await ok(as(maya, 'POST', '/api/api-keys', { name: 'Script', permissions: ['read:tasks'], agent_employee_id: agentId }));
    const path = `/api/api-keys/${made.id}`;
    assert.equal((await ok(as(maya, 'PUT', path, { is_active: false }))).is_active, false);
    const on = await ok(as(maya, 'PUT', path, { is_active: true, rate_limit_per_minute: 5, permissions: ['read:messages'], expires_at: '2090-01-01' }));
    assert.deepEqual([on.is_active, on.agent_key, on.rate_limit_per_minute], [true, false, 5]);
    assert.equal((await shown(made.id))!.agent_key, false);
    await ok(as(maya, 'DELETE', path));
  }
});

test('ending a key and making a new one at the same moment leaves only the new one', async () => {
  const agent = await ws.agent('Heron', maya);
  let key = await newKey(maya, agent);
  for (let round = 0; round < 20; round += 1) {
    assert.equal(await use(key.raw), 200, `round ${round}`);
    const old = key;
    const [ended, made] = await Promise.all([end(old.id, round % 2 ? owner : maya), newKey(maya, agent)]);
    assert.equal(ended.status, 200, `round ${round}: ${JSON.stringify(ended.body)}`);
    assert.deepEqual([await use(old.raw), await use(made.raw)], [401, 200], `round ${round}`);
    key = made;
  }
});

test('ending a key while its maker is removed waits for no deadlock', async () => {
  for (let round = 0; round < 8; round += 1) {
    const lena = await ws.person('Lena', 'admin');
    const agent = await ws.agent(`Crane ${round}`, round % 2 ? lena : maya);
    const key = await newKey(lena, agent);
    const [ended, removed] = await Promise.all([end(key.id), as(owner, 'DELETE', `/api/members/${lena}`, {})]);
    assert.deepEqual([ended.status, removed.status], [200, 200], `round ${round}: ${JSON.stringify([ended.body, removed.body])}`);
    assert.equal(await use(key.raw), 401);
  }
});

test('a key is ended completely or not at all', async () => {
  const agent = await ws.agent('Stork', maya);
  const key = await newKey(maya, agent);
  const name = `refuse_${randomUUID().replaceAll('-', '')}`;
  await db.execute(sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`));
  try {
    await db.execute(sql.raw(`CREATE TRIGGER ${name} BEFORE UPDATE OR DELETE ON api_keys FOR EACH ROW WHEN (OLD.id = '${key.id}') EXECUTE FUNCTION ${name}()`));
    assert.equal((await end(key.id)).status, 500);
    assert.equal((await as(maya, 'DELETE', `/api/api-keys/${key.id}`)).status, 500);
    assert.equal(await use(key.raw), 200);
    assert.equal((await one<{ held: boolean }>(sql`SELECT mcp_token_hash IS NOT NULL AS held FROM agent_employees WHERE id = ${agent.id}`)).held, true);
  } finally {
    await db.execute(sql.raw(`DROP FUNCTION ${name}() CASCADE`));
  }
  await ok(end(key.id));
  assert.equal(await use(key.raw), 401);
});

test('the same people as before may end a key', async () => {
  const lena = await ws.person('Lena');
  const personal = await ws.agent('Own', lena), guarded = await ws.agent('Guarded', maya);
  const personalKey = await newKey(maya, personal), guardedKey = await newKey(maya, guarded);
  await db.execute(sql`UPDATE agent_employees SET runtime_kind = 'claude_code' WHERE id = ${personal.id}`);
  await db.execute(sql`UPDATE org_members SET role = 'admin' WHERE org_id = ${ws.orgId} AND user_id = ${guarded.userId}`);
  for (const [key, message] of [[personalKey, /can pause it/], [guardedKey, /Only the owner/]] as const) {
    for (const refused of [await end(key.id), await as(maya, 'DELETE', `/api/api-keys/${key.id}`)]) {
      assert.equal(refused.status, 403);
      assert.match(refused.body.error, message);
    }
    assert.equal(await use(key.raw), 200);
  }
  await ok(end(guardedKey.id, owner));
  assert.equal(await use(guardedKey.raw), 401);
});

test("a key can be ended while its agent is paused, deleted or without its owner", async () => {
  const paused = await ws.agent('Paused', maya), gone = await ws.agent('Gone', maya);
  const pausedKey = await newKey(maya, paused), goneKey = await newKey(maya, gone);
  await ok(as(maya, 'POST', `/api/agent-employees/${paused.id}/pause`, {}));
  assert.equal(await use(pausedKey.raw), 403);
  await ok(end(pausedKey.id));
  await ok(as(maya, 'POST', `/api/agent-employees/${paused.id}/resume`, {}));
  assert.equal(await use(pausedKey.raw), 401);

  await db.execute(sql`UPDATE agent_employees SET is_deleted = true, is_active = false WHERE id = ${gone.id}`);
  await ok(end(goneKey.id));
  assert.equal(await use(goneKey.raw), 401);

  const former = await ws.person('Former');
  const left = await ws.agent('Left', former);
  const leftKey = await newKey(maya, left);
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${former}`);
  assert.equal(await use(leftKey.raw), 200);
  const put = (body: unknown) => as(maya, 'PUT', `/api/api-keys/${leftKey.id}`, body);
  assert.equal((await put({ rate_limit_per_day: 2_000_000 })).body.code, 'OWNER_LEFT');
  assert.equal((await put({ rate_limit_per_day: 1 })).body.code, 'AGENT_KEY_FIXED');
  await ok(end(leftKey.id));
  assert.equal(await use(leftKey.raw), 401);
  assert.equal((await put({ is_active: true })).body.code, 'OWNER_LEFT');
});

/** An agent whose live connection has its own key. */
async function connectedAgent(name: string, createdBy: string) {
  const agent = await ws.agent(name, createdBy);
  await ok(as(maya, 'POST', `/api/agent-employees/${agent.id}/regenerate-channel-token`, {}));
  return agent;
}
/** The two changes that end the keys a person made. */
const departures: Record<string, (person: string) => ReturnType<typeof as>> = {
  removed: (person) => as(owner, 'DELETE', `/api/members/${person}`, {}),
  'made a guest': (person) => as(owner, 'PATCH', `/api/members/${person}`, { role: 'guest' }),
};
const pageOf = async (agent: Agent) => {
  const { is_active } = await ok(as(owner, 'GET', `/api/agent-employees/${agent.id}`));
  const { mcp_token_masked } = await ok(as(owner, 'GET', `/api/agent-employees/${agent.id}/developer`));
  const { checks } = (await as(owner, 'POST', `/api/agent-employees/${agent.id}/onboarding-preflight`, {})).body;
  return { on: is_active, has: checks.find((check: { key: string }) => check.key === 'deft_credentials').status === 'pass', masked: mcp_token_masked };
};
const endingKeys = async (person: string) => {
  const { active_mcp_tokens, active_api_keys } = (await ok(as(owner, 'GET', `/api/members/${person}/offboarding-preview`))).revoke_now;
  return active_mcp_tokens + active_api_keys;
};

for (const [how, leave] of Object.entries(departures)) {
  test(`${how}: an older key they made for somebody else's agent ends, and the agent stays on`, async () => {
    const lena = await ws.person('Lena', 'admin');
    const agent = await connectedAgent(`Plover ${how}`, maya);
    const key = await olderKey(agent, lena);
    assert.equal((await rowsOf(sql`SELECT 1 FROM mcp_tokens WHERE agent_employee_id = ${agent.id}`)).length, 0);
    mcpTokenVerificationCacheForTests.clear();
    assert.deepEqual([await use(key.raw), await use(key.raw)], [200, 200]);
    assert.ok(mcpTokenVerificationCacheForTests.stats().hits > 0, 'the check is remembered');
    assert.deepEqual(await pageOf(agent), { on: true, has: true, masked: '********' });
    const counted = await endingKeys(lena);
    await ok(leave(lena));
    assert.equal(await use(key.raw), 401);
    assert.deepEqual([(await shown(key.id))!.is_active, (await shown(key.id))!.agent_key], [false, true]);
    assert.deepEqual(await pageOf(agent), { on: true, has: false, masked: null });
    assert.equal(counted, 1, 'counted once');
  });

  test(`${how}: a key they made for somebody else's agent ends, and its page shows none`, async () => {
    const lena = await ws.person('Lena', 'admin');
    const agent = await connectedAgent(`Dunlin ${how}`, maya);
    const key = await newKey(lena, agent);
    assert.equal(await use(key.raw), 200);
    assert.equal(await endingKeys(lena), 1);
    await ok(leave(lena));
    assert.equal(await use(key.raw), 401);
    assert.deepEqual(await pageOf(agent), { on: true, has: false, masked: null });
  });

  test(`${how}: keys that somebody else made go on working`, async () => {
    const lena = await ws.person('Lena', 'admin');
    const older = await connectedAgent(`Knot ${how}`, maya), present = await connectedAgent(`Ruff ${how}`, maya);
    // Lena made a key for both agents first; Maya's replaced it.
    const [replacedOlder, replacedPresent] = [await olderKey(older, lena), await newKey(lena, present)];
    const olderOne = await olderKey(older, maya), presentOne = await newKey(maya, present);
    const beside = await connectedAgent(`Sanderling ${how}`, maya);
    const hers = await newKey(lena, beside);
    const { raw: other } = await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: beside.id, createdBy: maya, bcryptRounds: 4 });
    const elsewhere = await createAgentAccessWorkspace('Elsewhere');
    try {
      const boss = await elsewhere.person('Boss', 'owner');
      await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${elsewhere.orgId}, ${lena}, 'admin', true)`);
      const far = await elsewhere.agent('Far', boss);
      const raw = `deft_${randomBytes(24).toString('hex')}`, hash = await bcrypt.hash(raw, 4);
      await db.execute(sql`UPDATE agent_employees SET mcp_token_hash = ${hash} WHERE id = ${far.id}`);
      await db.execute(sql`INSERT INTO api_keys (id, org_id, agent_employee_id, name, key_hash, key_prefix, permissions, created_by)
        VALUES (${randomUUID()}, ${elsewhere.orgId}, ${far.id}, 'Key', ${hash}, 'deft_test', ARRAY['read:tasks'], ${lena})`);
      const working = async () => [await use(olderOne.raw), await use(presentOne.raw), await use(other), await use(raw)];
      assert.deepEqual(await working(), [200, 200, 200, 200]);
      await ok(leave(lena));
      assert.deepEqual(await working(), [200, 200, 200, 200]);
      assert.deepEqual([await use(replacedOlder.raw), await use(replacedPresent.raw), await use(hers.raw)], [401, 401, 401]);
      for (const agent of [older, present, beside]) assert.deepEqual(await pageOf(agent), { on: true, has: true, masked: '********' });
    } finally {
      await elsewhere.drop();
    }
  });

  test(`${how}: an older key that was off already is cleared from the agent`, async () => {
    const lena = await ws.person('Lena', 'admin');
    const agent = await connectedAgent(`Greenshank ${how}`, maya);
    const key = await olderKey(agent, lena);
    await db.execute(sql`UPDATE api_keys SET is_active = false WHERE id = ${key.id}`);
    assert.equal(await endingKeys(lena), 0);
    await ok(leave(lena));
    const row = await one<{ held: boolean; ended: number }>(sql`SELECT mcp_token_hash IS NOT NULL AS held,
      (SELECT count(*)::int FROM mcp_tokens WHERE agent_employee_id = ${agent.id} AND revoked_at IS NOT NULL) AS ended FROM agent_employees WHERE id = ${agent.id}`);
    assert.deepEqual([row, await use(key.raw)], [{ held: false, ended: 1 }, 401]);
  });

  test(`${how}: an agent keeps the key that somebody else made before theirs`, async () => {
    const lena = await ws.person('Lena', 'admin');
    const agent = await connectedAgent(`Turnstone ${how}`, maya);
    const first = await newKey(maya, agent);
    const { raw: hers } = await issueScopedEmployeeMcpToken({ orgId: ws.orgId, employeeId: agent.id, createdBy: lena, bcryptRounds: 4 });
    assert.deepEqual([await use(first.raw), await use(hers)], [200, 200]);
    await ok(leave(lena));
    assert.deepEqual([await use(first.raw), await use(hers)], [200, 401]);
    assert.deepEqual(await pageOf(agent), { on: true, has: true, masked: '********' });
  });

  test(`${how}: an older key of their own agent ends`, async () => {
    for (const inList of [true, false]) {
      const lena = await ws.person('Lena', 'admin');
      const agent = await connectedAgent(`Curlew ${how} ${inList}`, lena);
      const key = await olderKey(agent, lena);
      if (!inList) await db.execute(sql`DELETE FROM api_keys WHERE id = ${key.id}`);
      assert.equal(await use(key.raw), 200);
      assert.equal(await endingKeys(lena), 1);
      await ok(leave(lena));
      assert.equal(await use(key.raw), 401);
      assert.deepEqual(await pageOf(agent), { on: false, has: false, masked: null });
    }
  });

  test(`${how}: a key made or replaced at the same moment meets no deadlock`, async () => {
    for (let round = 0; round < 8; round += 1) {
      const lena = await ws.person('Lena', 'admin');
      const agents = [await connectedAgent(`Avocet ${how} ${round}`, maya), await connectedAgent(`Godwit ${how} ${round}`, maya)];
      const older = [await olderKey(agents[0]!, lena), await olderKey(agents[1]!, lena)];
      const make = (by: string, agent: Agent) => as(by, 'POST', `/api/agent-employees/${agent.id}/regenerate-token`, { mcp_app_scopes: [], mcp_resource_scopes: [] });
      const [left, hers, mine, ended] = await Promise.all([leave(lena), make(lena, agents[0]!), make(maya, agents[1]!), end(older[round % 2]!.id, owner)]);
      const answers = JSON.stringify([left, hers.status, mine.status, ended]);
      assert.deepEqual([left.status, mine.status, ended.status], [200, 200, 200], `round ${round}: ${answers}`);
      assert.ok([200, 403].includes(hers.status), `round ${round}: ${answers}`);
      assert.deepEqual([await use(older[0]!.raw), await use(older[1]!.raw), await use(mine.body.api_key)], [401, 401, 200], `round ${round}`);
      if (hers.status === 200) assert.equal(await use(hers.body.api_key), 401, `round ${round}`);
    }
  });
}
