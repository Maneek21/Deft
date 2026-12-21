/**
 * When a person leaves the workspace, removed or deactivated, the agents they
 * own pause and every key ends for good, with the keys they made for other
 * people's agents. An owner or admin can take such an agent over, which opens
 * none of the former owner's private conversations.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/agent-owner-leaves-db.test.ts
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { manageAgent } from '../src/lib/agent-management.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { documentRoleFor, driveRoleFor } from '../src/lib/document-access.js';
import { ensurePersonalDrive } from '../src/lib/drives.js';
import { visibleTaskSql } from '../src/lib/task-visibility.js';
import { db } from '../src/lib/db.js';
import { sweepStoppedAgentWork } from '../src/lib/agent-stopped-work.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { agentWebhookRoutes, publicAgentWebhookRoutes } from '../src/routes/agent-webhooks.js';
import { apiKeyRoutes } from '../src/routes/api-keys.js';
import { mcpServerRoutes } from '../src/routes/mcp-server.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { memberRoutes } from '../src/routes/members.js';
import { messageRoutes } from '../src/routes/messages.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';

let ws: Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
let owner = '', maya = '';
type Agent = { id: string; userId: string; name: string };

const outside = new Hono();
outside.route('/channel', agentChannelRoutes);
outside.route('/mcp', mcpServerV1Routes);
outside.route('/keys', mcpServerRoutes);
outside.route('/hooks', publicAgentWebhookRoutes);

/** The app as this person sees it. */
async function as(userId: string, method: string, path: string, body?: unknown) {
  const role = (await rowsOf<{ role: string }>(sql`SELECT role FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${userId}`))[0]?.role;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: ws.orgId, email: `${userId}@test.invalid`, name: 'Person', role, sid: `leaves-${userId}` } as never);
    await next();
  });
  for (const [at, routes] of [['agent-employees', agentEmployeeRoutes], ['agent-webhooks', agentWebhookRoutes], ['api-keys', apiKeyRoutes], ['members', memberRoutes], ['messages', messageRoutes], ['spaces', spaceRoutes]] as const) app.route(`/api/${at}`, routes);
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
const isActive = async (agent: Agent) => (await one<{ is_active: boolean }>(sql`SELECT is_active FROM agent_employees WHERE id = ${agent.id}`)).is_active;

type Key = { kind: 'mcp' | 'api' | 'channel'; raw: string; name: string };
const compatibility = new URLSearchParams({
  protocol_version: 'deft.agent_channel.v2', adapter_version: '0.2.0-test', worker_id: 'worker',
  capabilities: 'single_flight_claims,renewable_leases,fencing_tokens,terminal_outcomes,identity_bound_mcp,wiki_memory_sync_v1,runtime_reconciliation_v1,runtime_attestation_v1',
});
/** Calls Deft with this key, the way an agent does. */
async function use(key: Key) {
  const headers = { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' };
  const response = key.kind === 'channel' ? await outside.request(`/channel/connect?${compatibility}`, { headers })
    : key.kind === 'api' ? await outside.request('/keys/tools', { headers })
      : await outside.request('/mcp/tools/call', { method: 'POST', headers, body: JSON.stringify({ name: 'task_query', arguments: {} }) });
  await response.text();
  return response.status;
}
async function expectAll(keys: Key[], working: boolean, when: string) {
  for (const key of keys) {
    const status = await use(key);
    if (working) assert.equal(status, 200, `${key.name} works ${when}`);
    else assert.equal(status, 401, `${key.name} is refused ${when} (${status})`);
  }
}
const mcpKey = async (maker: string, agent: Agent): Promise<Key> => ({ kind: 'mcp', name: `${agent.name}'s key`, raw: (await ok(as(maker, 'POST', `/api/agent-employees/${agent.id}/regenerate-token`, { mcp_app_scopes: [], mcp_resource_scopes: [] }))).api_key });
const channelKey = async (maker: string, agent: Agent): Promise<Key> => ({ kind: 'channel', name: `${agent.name}'s channel key`, raw: (await ok(as(maker, 'POST', `/api/agent-employees/${agent.id}/regenerate-channel-token`, {}))).channel_key });
async function apiKey(maker: string, agent: Agent | null): Promise<Key> {
  const made = await ok(as(maker, 'POST', '/api/api-keys', { name: 'Script', permissions: ['read:tasks'], ...(agent ? { agent_employee_id: agent.id } : {}) }));
  const raw = Object.values(made).find((value): value is string => typeof value === 'string' && /^deft_[0-9a-f]{32}$/.test(value));
  assert.ok(raw, JSON.stringify(Object.keys(made)));
  return { kind: 'api', name: `${agent?.name ?? 'the person'}'s API key`, raw };
}
/** A key from before keys had their own table: its hash is only on the agent's row. */
async function olderKey(agent: Agent): Promise<Key> {
  const raw = `deft_${randomBytes(24).toString('hex')}`;
  await db.execute(sql`UPDATE agent_employees SET mcp_token_hash = ${await bcrypt.hash(raw, 4)} WHERE id = ${agent.id}`);
  return { kind: 'mcp', name: `${agent.name}'s older key`, raw };
}

before(async () => {
  ws = await createAgentAccessWorkspace('Owner leaves');
  owner = await ws.person('Olive', 'owner');
  maya = await ws.person('Maya', 'admin');
});
after(async () => {
  await db.execute(sql`DELETE FROM agent_certification_challenges WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${ws.orgId})`);
  await db.execute(sql`DELETE FROM skills WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM invites WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM wiki_pages WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM agent_employee_templates WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM oauth_audit_events WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM document_shares WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM notes WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM agent_memory WHERE org_id = ${ws.orgId}`);
  const created = await rowsOf<{ id: string }>(sql`SELECT id FROM users WHERE email IS NULL AND kind = 'agent' AND agent_employee_id IN
    (SELECT id FROM agent_employees WHERE org_id = ${ws.orgId})`);
  await ws.drop();
  for (const { id } of created) await db.execute(sql`DELETE FROM users WHERE id = ${id}`);
});

test('removing a person pauses the agents they own and ends every key, for good, and touches no other agent', async () => {
  const lena = await ws.person('Lena', 'admin');
  const robin = await ws.agent('Robin', lena, { preset: 'workspace' });
  const elder = await ws.agent('Elder', lena);
  const kite = await ws.agent('Kite', maya, { preset: 'workspace' });
  const wren = await ws.agent('Wren', maya, { preset: 'workspace' });
  const defty = await ws.agent('Built in', lena);
  await db.execute(sql`UPDATE agent_employees SET runtime_kind = 'defty_system' WHERE id = ${defty.id}`);
  const ending = [
    await mcpKey(lena, robin), await apiKey(lena, robin), await channelKey(lena, robin), await olderKey(elder),
    // Keys she made for Maya's agent.
    await mcpKey(lena, kite), await channelKey(lena, kite),
  ];
  const staying = [await apiKey(maya, kite), await mcpKey(maya, wren), await channelKey(maya, wren)];
  const hook = await ok(as(lena, 'POST', '/api/agent-webhooks', { agent_employee_id: robin.id }));
  const wake = async () => (await outside.request(`/hooks/${hook.webhook.slug}`, {
    method: 'POST', body: '{}', headers: { 'x-deft-webhook-signature': `sha256=${createHmac('sha256', hook.hmac_key).update('{}').digest('hex')}` },
  })).status;
  await expectAll([...ending, ...staying], true, 'before');
  assert.ok((await wake()) < 300);
  assert.equal((await one<{ status: string }>(sql`SELECT status FROM agent_channel_connections WHERE agent_employee_id = ${robin.id}`)).status, 'connected');

  const { revoke_now: preview } = await ok(as(owner, 'GET', `/api/members/${lena}/offboarding-preview`));
  assert.deepEqual(preview.agents.map((agent: { name: string }) => agent.name), ['Elder', 'Robin']);
  assert.equal(preview.active_mcp_tokens + preview.active_api_keys + preview.active_channel_keys, ending.length, 'each key counted once');

  await ok(as(owner, 'DELETE', `/api/members/${lena}`, {}));
  assert.deepEqual([await isActive(robin), await isActive(elder)], [false, false]);
  assert.deepEqual([await isActive(kite), await isActive(wren), await isActive(defty)], [true, true, true]);
  await expectAll(ending, false, 'after');
  await expectAll(staying, true, 'after');
  assert.equal(await wake(), 410);
  assert.equal((await one<{ status: string }>(sql`SELECT status FROM agent_channel_connections WHERE agent_employee_id = ${robin.id}`)).status, 'disconnected');

  // Neither coming back nor resuming the agents revives a key.
  await db.execute(sql`UPDATE org_members SET is_active = true WHERE org_id = ${ws.orgId} AND user_id = ${lena}`);
  assert.equal(await isActive(robin), false, 'still paused');
  for (const agent of [robin, elder]) {
    const path = `/api/agent-employees/${agent.id}`;
    assert.equal((await as(owner, 'POST', `${path}/resume`)).body.code, 'OWNER_LEFT');
    await ok(as(owner, 'POST', `${path}/take-over`));
    await ok(as(owner, 'POST', `${path}/resume`));
  }
  await expectAll(ending, false, 'after they are resumed');
  assert.equal(await wake(), 410);
});

test('deactivating a person who had not signed in yet does the same; losing the admin role does not', async () => {
  const lena = await ws.person('Lena', 'admin');
  const robin = await ws.agent('Robin', lena);
  const key = await mcpKey(lena, robin);
  const inviteId = randomUUID();
  await db.execute(sql`INSERT INTO invites (id, org_id, email, token, invited_by) VALUES (${inviteId}, ${ws.orgId}, ${`${lena}@test.invalid`}, ${inviteId}, ${owner})`);
  await ok(as(owner, 'PATCH', `/api/members/${lena}`, { role: 'member' }));
  assert.equal(await isActive(robin), true);
  await expectAll([key], true, 'after the role change');
  await ok(as(owner, 'DELETE', `/api/members/invites/${inviteId}`));
  assert.equal(await isActive(robin), false);
  await expectAll([key], false, 'after the deactivation');
});

test('a key made at the very moment its maker is removed does not outlive them', async () => {
  for (let round = 0; round < 6; round += 1) {
    const lena = await ws.person('Lena', 'admin');
    const agent = await ws.agent('Robin', round % 2 === 0 ? lena : maya);
    const path = `/api/agent-employees/${agent.id}/regenerate-channel-token`;
    const [made, removed] = await Promise.all([as(lena, 'POST', path, {}), as(owner, 'DELETE', `/api/members/${lena}`, {})]);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.ok([200, 403].includes(made.status), `${made.status} ${JSON.stringify(made.body)}`);
    assert.equal((await rowsOf(sql`SELECT 1 FROM agent_channel_tokens WHERE created_by = ${lena} AND is_active = true`)).length, 0, `round ${round}`);
    assert.equal(await isActive(agent), round % 2 !== 0);
  }
});

test('removal waits for the agent before locking a request or its proposal', async () => {
  const departing = await ws.person('Leaver');
  const agent = await ws.agent('Jay', departing, { preset: 'workspace' });
  const room = await ws.room('private', [agent.userId, departing]);
  const message = await ws.say(room, departing);
  const request = randomUUID(), proposal = randomUUID();
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status)
    VALUES (${request}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${room}, ${departing}, ${request}, 'pending')`);
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, channel_event_id)
    VALUES (${proposal}, ${ws.orgId}, ${departing}, ${agent.id}, 'mcp', 'message_post', '{}'::jsonb, 'full', 'pending', ${request})`);
  let removal!: ReturnType<typeof as>;
  const unlocked = await db.transaction(async tx => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${agent.userId} FOR UPDATE`);
    removal = as(maya, 'DELETE', `/api/members/${departing}`, {});
    for (let i = 0; i < 100; i++) {
      const waiting = await tx.execute(sql`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
      if (waiting.rows.length) {
        const event = await tx.execute(sql`SELECT id FROM agent_channel_events WHERE id = ${request} FOR UPDATE SKIP LOCKED`);
        const action = await tx.execute(sql`SELECT id FROM agent_actions WHERE id = ${proposal} FOR UPDATE SKIP LOCKED`);
        return [event.rows.length, action.rows.length];
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return null;
  });
  await ok(removal);
  assert.deepEqual(unlocked, [1, 1], 'the account lock comes first');
});

test('an agent whose owner left before this release keeps running, and says so', async () => {
  const lena = await ws.person('Lena', 'admin');
  const robin = await ws.agent('Robin', lena, { preset: 'workspace' });
  const key = await mcpKey(lena, robin);
  const flags = async () => {
    const list = await ok(as(maya, 'GET', '/api/agent-employees')) as unknown as Array<{ id: string; owner_left: boolean }>;
    return [list.find((agent) => agent.id === robin.id)!.owner_left, (await ok(as(maya, 'GET', `/api/agent-employees/${robin.id}`))).owner_left];
  };
  assert.deepEqual(await flags(), [false, false]);
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${lena}`);
  await sweepStoppedAgentWork();
  assert.equal(await isActive(robin), true, 'nothing stops it by itself');
  await expectAll([key], true, 'meanwhile');
  assert.deepEqual(await flags(), [true, true]);

  // A settings edit must not be mistaken for a request to start it.
  await ok(as(maya, 'PATCH', `/api/agent-employees/${robin.id}`, { name: 'Robin edited' }));
  assert.equal(await isActive(robin), true);

  // Taking it over ends the key the former owner may still hold.
  await ok(as(maya, 'POST', `/api/agent-employees/${robin.id}/take-over`));
  assert.deepEqual(await flags(), [false, false]);
  assert.equal(await isActive(robin), false);
  await expectAll([key], false, 'after it is taken over');
});

test('taking over: admins only, only once its owner has left, by one person, and written down', async () => {
  const lena = await ws.person('Lena', 'admin'), sam = await ws.person('Sam');
  const robin = await ws.agent('Robin', lena, { preset: 'private' });
  const path = `/api/agent-employees/${robin.id}/take-over`;
  assert.deepEqual([(await as(maya, 'POST', path)).body.code, await isActive(robin)], ['OWNER_ACTIVE', true]);
  await ok(as(owner, 'DELETE', `/api/members/${lena}`, {}));
  assert.equal((await as(sam, 'POST', path)).status, 403);
  assert.equal((await as(lena, 'POST', path)).status, 403, 'nor the person who left');
  assert.equal((await as(maya, 'POST', `/api/agent-employees/${randomUUID()}/take-over`)).status, 404);

  // Both see the same old account before either can retire it.
  let attempts!: ReturnType<typeof as>[];
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${robin.userId} FOR UPDATE`);
    attempts = [as(maya, 'POST', path), as(owner, 'POST', path)];
    await waitForBlocked(tx, 2);
  });
  const both = await Promise.all(attempts);
  assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 409], 'two admins at once');
  assert.deepEqual(both.find(answer => answer.status === 409)?.body, { code: 'OWNER_ACTIVE', error: 'Its owner is still in this workspace' });
  const newOwner = both[0]!.status === 200 ? maya : owner;
  assert.deepEqual(await one(sql`SELECT created_by, is_active FROM agent_employees WHERE id = ${robin.id}`), { created_by: newOwner, is_active: false });
  assert.deepEqual(await rowsOf(sql`SELECT actor_id, before_state->>'owner_user_id' AS was, after_state->>'owner_user_id' AS now FROM audit_log WHERE action = 'agent_employee.take_over' AND entity_id = ${robin.id}`),
    [{ actor_id: newOwner, was: lena, now: newOwner }]);

  // Resuming and a new key are separate steps.
  await ok(as(newOwner, 'POST', `/api/agent-employees/${robin.id}/resume`));
  assert.deepEqual(await rowsOf(sql`SELECT 1 FROM mcp_tokens WHERE agent_employee_id = ${robin.id} AND revoked_at IS NULL`), []);
  await expectAll([await mcpKey(newOwner, robin)], true, 'once made');
});

test('taking over opens none of the former owner’s direct messages or private rooms', async () => {
  const lena = await ws.person('Lena', 'admin');
  const robin = await ws.agent('Robin', lena, { preset: 'workspace' });
  const dm = await ws.room('dm', [lena, robin.userId]);
  const hers = await ws.room('private', [lena, robin.userId]);
  const shared = await ws.room('private', [lena, maya, robin.userId]);
  const open = await ws.room('public', [lena, robin.userId]);
  const said: Record<string, string> = {};
  for (const room of [dm, hers, shared, open]) {
    const message = await ws.say(room, lena, said[room] = `quarterly-${randomUUID()}`);
    await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status, outcome_detail)
      VALUES (${randomUUID()}, ${ws.orgId}, ${robin.id}, 'message.created', 'message', ${message}, ${room}, ${lena}, ${randomUUID()}, 'completed', ${said[room]})`);
  }
  const before = JSON.stringify(await ok(as(lena, 'GET', `/api/agent-employees/${robin.id}/activity`)));
  for (const room of [dm, hers, shared]) assert.ok(before.includes(said[room]!));
  /** What the agent itself can read, with a key in hand. */
  const agentReads = async (key: Key) => {
    const headers = { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' };
    const response = await outside.request('/mcp/tools/call', { method: 'POST', headers, body: JSON.stringify({ name: 'messages_search', arguments: { query: 'quarterly', limit: 50 } }) });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return Object.keys(said).filter((room) => text.includes(said[room]!)).sort();
  };
  assert.deepEqual(await agentReads(await mcpKey(lena, robin)), [dm, hers, shared, open].sort());

  await ok(as(owner, 'DELETE', `/api/members/${lena}`, {}));
  assert.equal((await ok(as(maya, 'POST', `/api/agent-employees/${robin.id}/take-over`))).rooms_left, 2);
  await ok(as(maya, 'POST', `/api/agent-employees/${robin.id}/resume`));
  assert.deepEqual(await agentReads(await mcpKey(maya, robin)), [shared, open].sort(), 'the agent, with the new owner’s key');
  for (const room of [dm, hers]) assert.ok([403, 404].includes((await as(maya, 'GET', `/api/messages/${room}`)).status), 'nor the new owner in chat');
  assert.ok(JSON.stringify(await ok(as(maya, 'GET', `/api/messages/${shared}`))).includes(said[shared]!), 'who still reads the room they share');
  // What the agent was asked there stays private in its activity too.
  const activity = JSON.stringify(await ok(as(maya, 'GET', `/api/agent-employees/${robin.id}/activity`)));
  assert.ok(activity.includes(said[shared]!));
  for (const room of [dm, hers]) assert.ok(!activity.includes(said[room]!));
});

test('only admins see a missing owner, and starting or connecting must wait for takeover', async () => {
  const departing = await ws.person('Leaver');
  const member = await ws.person('Member');
  const agent = await ws.agent('Piper', departing);
  await apiKey(maya, agent);
  const key = await one<{ id: string }>(sql`SELECT id FROM api_keys WHERE org_id = ${ws.orgId} AND agent_employee_id = ${agent.id}`);
  const path = `/api/agent-employees/${agent.id}`;
  await ok(as(maya, 'DELETE', `/api/members/${departing}`, {}));
  const attempts = [
    [`${path}/resume`, {}], [`${path}/regenerate-token`, {}], [`${path}/regenerate-channel-token`, {}],
    ['/api/agent-webhooks', { agent_employee_id: agent.id }],
    ['/api/api-keys', { name: 'Test', agent_employee_id: agent.id, permissions: ['read:tasks'] }],
  ] as const;
  for (const [url, body] of attempts) {
    const response = await as(maya, 'POST', url, body);
    assert.equal(response.status, 409, url);
    assert.deepEqual(response.body, { code: 'OWNER_LEFT', error: 'Its owner has left. Take it over first.' });
  }
  assert.equal(await isActive(agent), false);
  assert.equal((await as(maya, 'PUT', `/api/api-keys/${key.id}`, { is_active: true })).status, 409);
  assert.equal((await ok(as(maya, 'GET', `${path}/developer`))).employee.owner_left, true);
  assert.equal((await ok(as(member, 'GET', path))).owner_left, undefined);
  const list = await ok(as(member, 'GET', '/api/agent-employees'));
  assert.equal(list.find((row: Agent) => row.id === agent.id).owner_left, undefined);
});

test('a connected app cannot start an agent before takeover', async () => {
  const departing = await ws.person('Leaver');
  const agent = await ws.agent('Nell', departing);
  await ok(as(maya, 'DELETE', `/api/members/${departing}`, {}));
  const { raw } = await issuePersonalMcpToken({ orgId: ws.orgId, userId: maya, createdBy: maya, scopes: ['write:workspace'], name: 'Settings' });
  for (const state of ['active', 'healthy']) for (const url of ['/mcp/tools/call', '/mcp']) {
    const call = { name: 'agent_employee_update_state', arguments: { employee_id: agent.id, state, idempotency_key: randomUUID() } };
    const res = await outside.request(url, {
      method: 'POST', headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
      body: JSON.stringify(url === '/mcp' ? { jsonrpc: '2.0', id: 1, method: 'tools/call', params: call } : call),
    });
    assert.equal(res.status, 409, url);
    assert.match(await res.text(), /Its owner has left\. Take it over first\./);
    assert.equal(await isActive(agent), false);
  }
});

test('making a person a guest pauses their agents and allows takeover', async () => {
  const departing = await ws.person('Leaver');
  const agent = await ws.agent('Reed', departing);
  const key = await channelKey(maya, agent);
  await ok(as(maya, 'PATCH', `/api/members/${departing}`, { role: 'guest' }));
  assert.equal(await isActive(agent), false);
  assert.equal((await ok(as(maya, 'GET', `/api/agent-employees/${agent.id}`))).owner_left, true);
  await ok(as(maya, 'POST', `/api/agent-employees/${agent.id}/take-over`));
  await ok(as(maya, 'POST', `/api/agent-employees/${agent.id}/resume`));
  await expectAll([key], false, 'after guest conversion');
});

test('a webhook ends with its maker even if somebody else owns the agent', async () => {
  const maker = await ws.person('Maker', 'admin');
  const agent = await ws.agent('Reed', maya);
  const hook = async (person: string) => (await ok(as(person, 'POST', '/api/agent-webhooks', { agent_employee_id: agent.id }))).webhook.id;
  const ends = await hook(maker), stays = await hook(maya);
  await ok(as(owner, 'DELETE', `/api/members/${maker}`, {}));
  assert.deepEqual(await rowsOf(sql`SELECT id FROM agent_webhooks WHERE agent_employee_id = ${agent.id} AND enabled`), [{ id: stays }]);
  assert.ok(ends !== stays);
  assert.equal(await isActive(agent), true);
});

test('an owner-only agent pauses with its creator and only the workspace owner may take it over or save a template', async () => {
  const departing = await ws.person('Leaver');
  const agent = await ws.agent('Finch', departing);
  const path = `/api/agent-employees/${agent.id}`;
  await db.execute(sql`UPDATE org_members SET role = 'admin' WHERE org_id = ${ws.orgId} AND user_id = ${agent.userId}`);
  const preview = await ok(as(maya, 'GET', `/api/members/${departing}/offboarding-preview`));
  assert.deepEqual(preview.revoke_now.agents, [{ id: agent.id, name: agent.name, owner_only: true }]);
  assert.equal((await as(maya, 'POST', `${path}/save-as-template`, { slug: randomUUID(), name: 'Finch', description: 'Test' })).status, 403);
  assert.equal((await as(maya, 'PATCH', path, { name: 'New name' })).status, 403);
  await ok(as(maya, 'DELETE', `/api/members/${departing}`, {}));
  assert.equal(await isActive(agent), false);
  assert.equal((await as(maya, 'POST', `${path}/take-over`)).status, 403);
  await ok(as(owner, 'POST', `${path}/take-over`));
});

test('management checks the live role, with the creator exception limited to settings and templates', async () => {
  const creator = await ws.person('Creator');
  const agent = await ws.agent('Blue', creator);
  const actor = { userId: creator, orgId: ws.orgId };
  const managed = await manageAgent(actor, agent.id, async () => 'should not run');
  assert.equal(managed.ok, false);
  const unknown = `/api/agent-employees/${randomUUID()}`;
  assert.equal((await as(creator, 'DELETE', unknown)).status, 403);
  assert.equal((await as(creator, 'POST', `${unknown}/reassign-trigger`, { trigger_kind: 'member.joined', skill_id: randomUUID() })).status, 403);
  const path = `/api/agent-employees/${agent.id}`;
  await ok(as(creator, 'PATCH', path, { name: 'Bluebird' }));
  await ok(as(creator, 'POST', `${path}/save-as-template`, { slug: randomUUID(), name: 'Bluebird', description: 'Test' }));
});

test('takeover removes direct grants, every task seat and private notes on an individual account', async () => {
  const departing = await ws.person('Leaver');
  const agent = await ws.agent('Blue', departing);
  const hidden = await ws.commentedDocument(owner, [agent.userId]);
  const shared = await ws.commentedDocument(owner, [agent.userId, maya]);
  const direct = await ws.commentedDocument(owner, []);
  await db.execute(sql`INSERT INTO document_shares (id, org_id, document_id, principal_type, principal_id, role)
    VALUES (${randomUUID()}, ${ws.orgId}, ${direct.documentId}, 'user', ${agent.userId}, 'view')`);
  const byRoom = await ws.commentedDocument(owner, []);
  const room = await ws.room('public', [agent.userId]);
  await db.execute(sql`INSERT INTO document_shares (id, org_id, document_id, principal_type, principal_id, role)
    VALUES (${randomUUID()}, ${ws.orgId}, ${byRoom.documentId}, 'space', ${room}, 'view')`);
  assert.ok(await documentRoleFor(agent.userId, ws.orgId, byRoom.documentId));
  const personal = await ensurePersonalDrive(ws.orgId, agent.userId);
  const hiddenTask = await ws.task(owner, { assigneeId: agent.userId, visibleTo: [agent.userId] });
  const assigned = await ws.task(owner, { visibleTo: [] });
  await db.execute(sql`INSERT INTO task_assignees (id, task_id, user_id) VALUES (${randomUUID()}, ${assigned}, ${agent.userId})`);
  await db.execute(sql`INSERT INTO task_watchers (id, task_id, user_id) VALUES (${randomUUID()}, ${assigned}, ${agent.userId})`);
  const sharedTask = await ws.task(owner, { assigneeId: agent.userId, visibleTo: [maya] });
  await db.execute(sql`INSERT INTO notes (id, org_id, user_id, title) VALUES (${randomUUID()}, ${ws.orgId}, ${agent.userId}, 'Private')`);
  await db.execute(sql`INSERT INTO agent_memory (id, org_id, user_id, scope, key, value) VALUES
    (${randomUUID()}, ${ws.orgId}, ${agent.userId}, 'user', 'test', 'Private')`);
  await ok(as(maya, 'DELETE', `/api/members/${departing}`, {}));
  const path = `/api/agent-employees/${agent.id}`;
  await ok(as(maya, 'POST', `${path}/take-over`));
  await ok(as(maya, 'POST', `${path}/resume`));
  const liveId = (await ok(as(maya, 'GET', path))).user_id as string;
  assert.notEqual(liveId, agent.userId);
  assert.equal(await documentRoleFor(liveId, ws.orgId, hidden.documentId), null);
  assert.equal(await documentRoleFor(liveId, ws.orgId, direct.documentId), null);
  assert.equal(await documentRoleFor(liveId, ws.orgId, byRoom.documentId), null);
  assert.equal(await driveRoleFor(liveId, ws.orgId, personal.id), null);
  assert.ok(await documentRoleFor(liveId, ws.orgId, shared.documentId));
  assert.deepEqual(await rowsOf(sql`SELECT id FROM tasks WHERE org_id = ${ws.orgId} AND id IN (${hiddenTask}, ${assigned}, ${sharedTask})
    AND ${visibleTaskSql(liveId)}`), [{ id: sharedTask }]);
  assert.deepEqual(await one(sql`SELECT is_deleted, title FROM notes WHERE user_id = ${agent.userId}`), { is_deleted: true, title: 'Private' });
  assert.deepEqual(await one(sql`SELECT scope, value FROM agent_memory WHERE user_id = ${agent.userId}`), { scope: 'archived', value: 'Private' });
});

test('takeover keeps only shared files and restricted tasks and archives personal memory', async () => {
  const departing = await ws.person('Leaver');
  const agent = await ws.agent('Sky', departing);
  const hidden = await ws.commentedDocument(owner, [agent.userId]);
  const shared = await ws.commentedDocument(owner, [agent.userId, maya]);
  const direct = await ws.commentedDocument(owner, []);
  const both = await ws.commentedDocument(owner, [maya]);
  for (const doc of [direct, both]) await db.execute(sql`INSERT INTO document_shares (id, org_id, document_id, principal_type, principal_id, role)
    VALUES (${randomUUID()}, ${ws.orgId}, ${doc.documentId}, 'user', ${agent.userId}, 'view')`);
  const personal = await ensurePersonalDrive(ws.orgId, agent.userId);
  const privateTask = await ws.task(owner, { assigneeId: agent.userId, visibleTo: [agent.userId] });
  const authored = await ws.task(agent.userId, { visibleTo: [] });
  const jointTask = await ws.task(owner, { visibleTo: [agent.userId, maya] });
  const memory = randomUUID();
  await db.execute(sql`INSERT INTO wiki_pages (id, org_id, agent_employee_id, scope, type, title, slug, content)
    VALUES (${memory}, ${ws.orgId}, ${agent.id}, 'user', 'fact', 'Private note', ${memory}, 'Remember this')`);
  await ok(as(maya, 'DELETE', `/api/members/${departing}`, {}));
  const path = `/api/agent-employees/${agent.id}`;
  await ok(as(maya, 'POST', `${path}/take-over`));
  await ok(as(maya, 'POST', `${path}/resume`));
  const live = await ok(as(maya, 'GET', path));
  assert.equal(live.name, 'Sky');
  assert.equal(live.system_prompt, 'test');
  assert.equal(await documentRoleFor(live.user_id, ws.orgId, hidden.documentId), null);
  assert.equal(await documentRoleFor(live.user_id, ws.orgId, direct.documentId), null);
  assert.equal(await driveRoleFor(live.user_id, ws.orgId, personal.id), null);
  assert.ok(await documentRoleFor(live.user_id, ws.orgId, shared.documentId));
  assert.ok(await documentRoleFor(live.user_id, ws.orgId, both.documentId));
  const visible = await rowsOf(sql`SELECT id FROM tasks WHERE org_id = ${ws.orgId} AND id IN (${privateTask}, ${authored}, ${jointTask}) AND ${visibleTaskSql(live.user_id)}`);
  assert.deepEqual(visible, [{ id: jointTask }]);
  assert.deepEqual(await one(sql`SELECT is_deleted, content FROM wiki_pages WHERE id = ${memory}`), { is_deleted: true, content: 'Remember this' });
});

test('taking over one older clone leaves the other its rooms, tasks, files and personal drive', async () => {
  const departing = await ws.person('Leaver');
  const agent = await ws.agent('Sky', departing);
  const sibling = await ws.agent('Cloud', owner);
  await db.execute(sql`UPDATE agent_employees SET user_id = ${agent.userId} WHERE id = ${sibling.id}`);
  await db.execute(sql`UPDATE agent_employees SET avatar_url = 'cloud.png', job_title = 'Helper' WHERE id = ${sibling.id}`);
  const hidden = await ws.room('private', [owner, agent.userId]);
  const shared = await ws.room('private', [maya, agent.userId]);
  const doc = await ws.commentedDocument(owner, [agent.userId]);
  const personal = await ensurePersonalDrive(ws.orgId, agent.userId);
  const task = await ws.task(owner, { visibleTo: [agent.userId] });
  await ok(as(maya, 'DELETE', `/api/members/${departing}`, {}));
  assert.ok(await documentRoleFor(agent.userId, ws.orgId, doc.documentId), 'the sibling also keeps access while waiting');
  const path = `/api/agent-employees/${agent.id}`;
  await ok(as(maya, 'POST', `${path}/take-over`));
  await ok(as(maya, 'POST', `${path}/resume`));
  const live = await ok(as(maya, 'GET', path));
  assert.notEqual(live.user_id, agent.userId);
  const rooms = (id: string) => rowsOf(sql`SELECT space_id FROM space_members WHERE user_id = ${id} AND space_id IN (${hidden}, ${shared})`);
  assert.deepEqual(await rooms(live.user_id), [{ space_id: shared }]);
  assert.equal((await rooms(agent.userId)).length, 2);
  assert.equal(await documentRoleFor(live.user_id, ws.orgId, doc.documentId), null);
  assert.ok(await documentRoleFor(agent.userId, ws.orgId, doc.documentId));
  assert.ok(await driveRoleFor(agent.userId, ws.orgId, personal.id));
  assert.deepEqual(await one(sql`SELECT name, title, avatar_url, agent_employee_id FROM users WHERE id = ${agent.userId}`),
    { name: 'Cloud', title: 'Helper', avatar_url: 'cloud.png', agent_employee_id: sibling.id });
  const canOpen = async (id: string) => (await one<{ sees: boolean }>(sql`SELECT ${visibleTaskSql(id)} AS sees FROM tasks WHERE id = ${task}`)).sees;
  assert.equal(await canOpen(live.user_id), false);
  assert.equal(await canOpen(agent.userId), true);
});

for (const role of ['member', 'admin', 'former guest', 'legacy member']) {
  test(`return as ${role} still requires takeover, even after settings edits`, async () => {
    const person = await ws.person('Returning');
    const agent = await ws.agent('Robin', person);
    const path = `/api/agent-employees/${agent.id}`;
    if (role === 'former guest') {
      await ok(as(owner, 'PATCH', `/api/members/${person}`, { role: 'guest' }));
      await ok(as(owner, 'PATCH', `/api/members/${person}`, { role: 'member' }));
    } else {
      if (role === 'legacy member') {
        await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
      } else await ok(as(owner, 'DELETE', `/api/members/${person}`, {}));
      await ok(as(owner, 'POST', '/api/members/invite', { email: `${person}@test.invalid`, role: role === 'admin' ? role : 'member' }));
    }
    assert.equal((await ok(as(maya, 'GET', path))).owner_left, true);
    await ok(as(maya, 'PATCH', path, { heartbeat_cadence_minutes: 60, heartbeat_overrides: { owner_left: false } }));
    await ok(as(maya, 'PUT', `${path}/access-preset`, { preset: 'private' }));
    assert.equal((await as(maya, 'POST', `${path}/resume`)).body.code, 'OWNER_LEFT');
    assert.equal((await ok(as(maya, 'GET', path))).owner_left, true);
    assert.equal((await ok(as(await ws.person('Viewer'), 'GET', path))).heartbeat_overrides?.owner_left, undefined);
    if (role !== 'admin') assert.equal((await as(person, 'POST', `${path}/take-over`)).status, 403);
    await ok(as(role === 'admin' ? person : maya, 'POST', `${path}/take-over`));
    const current = await ok(as(maya, 'GET', path));
    assert.equal(current.owner_left, false);
    assert.equal(current.heartbeat_overrides.cadence_minutes, 60);
    assert.equal(current.heartbeat_overrides.access_policy.preset, 'private');
  });
}

async function waitForBlocked(tx: Pick<typeof db, 'execute'>, count = 1) {
  for (let i = 0; i < 100; i++) {
    const waiting = await tx.execute(sql`SELECT DISTINCT pid FROM pg_locks WHERE NOT granted AND
      (pg_backend_pid() = ANY(pg_blocking_pids(pid)) OR EXISTS (
        SELECT 1 FROM unnest(pg_blocking_pids(pid)) blocker WHERE pg_backend_pid() = ANY(pg_blocking_pids(blocker))))`);
    if (waiting.rows.length >= count) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('the competing transaction did not reach the lock');
}

test('removal locks a request before the employee even when nobody has picked it up', async () => {
  const person = await ws.person('Leaving');
  const agent = await ws.agent('Jay', person);
  const id = randomUUID(), room = await ws.room('private', [person, agent.userId]);
  const message = await ws.say(room, person);
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status)
    VALUES (${id}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${room}, ${person}, ${id}, 'pending')`);
  let removal!: ReturnType<typeof as>;
  const unlocked = await db.transaction(async tx => {
    await tx.execute(sql`SELECT id FROM agent_channel_events WHERE id = ${id} FOR UPDATE`);
    removal = as(maya, 'DELETE', `/api/members/${person}`, {});
    await waitForBlocked(tx);
    return (await tx.execute(sql`SELECT id FROM agent_employees WHERE id = ${agent.id} FOR UPDATE SKIP LOCKED`)).rows.length;
  });
  await ok(removal);
  assert.equal(unlocked, 1);
});

test('a pick-up and acknowledgement can finish while removal waits on the account', async () => {
  const person = await ws.person('Leaving');
  const agent = await ws.agent('Jay', person, { preset: 'workspace' });
  const key = await channelKey(maya, agent);
  const headers = { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' };
  const id = randomUUID(), room = await ws.room('private', [owner, agent.userId]);
  const message = await ws.say(room, owner);
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status)
    VALUES (${id}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${room}, ${owner}, ${id}, 'pending')`);
  let removal!: ReturnType<typeof as>;
  let ack!: Promise<Response>;
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${agent.userId} FOR NO KEY UPDATE`);
    removal = as(maya, 'DELETE', `/api/members/${person}`, {});
    await waitForBlocked(tx);
    const response = await outside.request(`/channel/events?${compatibility}&lease_ms=30000&limit=10`, { headers });
    const [taken] = ((await response.json()) as { events: Array<{ claim_token: string }> }).events;
    assert.ok(taken);
    ack = Promise.resolve(outside.request('/channel/ack', { method: 'POST', headers, body: JSON.stringify({
      event_id: id, claim_token: taken.claim_token, runtime_request_key: randomUUID(), state: 'completed',
    }) }));
  });
  await ok(removal);
  assert.ok([200, 401, 403, 409].includes((await ack).status));
  assert.equal(await isActive(agent), false);
});

test('a running agent without an owner can lose access and pause, but cannot gain access or wake', async () => {
  const person = await ws.person('Leaving');
  const agent = await ws.agent('Jay', person, { preset: 'private' });
  const path = `/api/agent-employees/${agent.id}`;
  await mcpKey(maya, agent);
  await ok(as(maya, 'PATCH', `${path}/document-access`, { read: true, write: true }));
  const event = randomUUID(), skill = randomUUID();
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, idempotency_key, status)
    VALUES (${event}, ${ws.orgId}, ${agent.id}, 'webhook', ${event}, 'failed')`);
  await db.execute(sql`INSERT INTO skills (id, org_id, name, slug, source, agent_config)
    VALUES (${skill}, ${ws.orgId}, 'Welcome', ${skill}, 'org', '{"triggers":["member.joined"]}')`);
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
  await ok(as(maya, 'PATCH', `${path}/document-access`, { read: true, write: false }));
  await ok(as(maya, 'PATCH', path, { name: 'Jay edited' }));
  const responses = [];
  for (const [method, suffix, body] of [
    ['PATCH', '/document-access', { read: true, write: true }],
    ['POST', '/channel-test/start', {}], ['POST', '/certification/start', {}],
    ['POST', `/channel-events/${event}/retry`, {}],
    ['POST', '/reassign-trigger', { trigger_kind: 'member.joined', skill_id: skill }],
    ['PATCH', '', { mark_healthy: true }], ['PATCH', '', { heartbeat_enabled: true }],
    ['PUT', '/access-preset', { preset: 'workspace' }],
  ] as const) {
    const response = await as(maya, method, path + suffix, body);
    responses.push([suffix, response.status, response.body.code, response.body.error]);
  }
  assert.deepEqual(responses, responses.map(([suffix]) => [suffix, 409, 'OWNER_LEFT', 'Its owner has left. Take it over first.']));
  await ok(as(maya, 'POST', `${path}/pause`));
  assert.equal(await isActive(agent), false);
});

test('takeover closes the whole queue, including webhooks and work in retained rooms, and tells the asker once', async () => {
  const person = await ws.person('Former');
  const agent = await ws.agent('Jay', person, { preset: 'workspace' });
  const path = `/api/agent-employees/${agent.id}`;
  const room = await ws.room('private', [maya, agent.userId, owner]);
  const message = await ws.say(room, owner);
  const request = randomUUID(), hook = randomUUID(), assignment = randomUUID();
  const task = await ws.task(owner, { assigneeId: agent.userId });
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status) VALUES
    (${request}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${room}, ${owner}, ${request}, 'running'),
    (${hook}, ${ws.orgId}, ${agent.id}, 'webhook', 'webhook', ${hook}, null, null, ${hook}, 'pending'),
    (${assignment}, ${ws.orgId}, ${agent.id}, 'task.assigned', 'task', ${task}, null, ${owner}, ${assignment}, 'approval_pending')`);
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, channel_event_id) VALUES
    (${randomUUID()}, ${ws.orgId}, ${owner}, ${agent.id}, 'mcp', 'message_post', '{}', 'full', 'pending', ${request}),
    (${randomUUID()}, ${ws.orgId}, ${owner}, ${agent.id}, 'mcp', 'task_assigned', '{}', 'full', 'pending', ${assignment})`);
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
  await ok(as(maya, 'POST', `${path}/take-over`));
  assert.equal((await rowsOf(sql`SELECT id FROM agent_channel_events WHERE agent_employee_id = ${agent.id} AND status = 'cancelled'
    AND outcome_detail = 'Stopped because access changed'`)).length, 3);
  assert.equal((await rowsOf(sql`SELECT id FROM agent_actions WHERE agent_employee_id = ${agent.id} AND approval_status = 'expired'`)).length, 2);
  assert.equal((await rowsOf(sql`SELECT id FROM notifications WHERE user_id = ${owner} AND metadata->>'agent_employee_id' = ${agent.id}
    AND metadata->>'subtype' = 'agent_request_stopped'`)).length, 1);
  assert.equal((await as(maya, 'POST', `${path}/channel-events/${hook}/retry`)).status, 409);
  assert.deepEqual(await one(sql`SELECT assignee_id FROM tasks WHERE id = ${task}`), { assignee_id: (await ok(as(maya, 'GET', path))).user_id });
});
