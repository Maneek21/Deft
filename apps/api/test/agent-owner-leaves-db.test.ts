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
import { canActorInvokeEmployee, canUserInvokeAgent, readAgentAccessPolicy } from '../src/lib/agent-access-policy.js';
import { agentAccessAllowsSql, agentPolicyCteAllowsSql, agentPolicyCteSql, askerAuthorityRowSql, askerAuthoritySql, ASKER_LOST_ACCESS_REASON } from '../src/lib/agent-channel-authority.js';
import { getAgentChannelPrincipal } from '../src/lib/agent-channel.js';
import { agentAccessNotice, taskDispatchNotice } from '../src/lib/agent-access-hint.js';
import { resolveAgentEmployeeMessageTargets } from '../src/lib/dispatch-agent-message.js';
import { dispatchAgentEmployeeTask } from '../src/lib/dispatch-agent-task.js';
import { manageAgent } from '../src/lib/agent-management.js';
import { returnToAgentsInTx } from '../src/lib/agent-ownership.js';
import { issuePersonalMcpToken } from '../src/lib/mcp-token.js';
import { documentRoleFor, driveRoleFor } from '../src/lib/document-access.js';
import { ensurePersonalDrive } from '../src/lib/drives.js';
import { readNoteDocument } from '../src/lib/legacy-notes.js';
import { visibleTaskSql } from '../src/lib/task-visibility.js';
import { resolveAssignee } from '../src/lib/resolve-assignee.js';
import { handleEmployeeTrigger } from '../src/workers/handlers/employee-trigger.js';
import { loadRoomReads, roomLookupRefusal, ROOM_LOOKUP_REFUSAL } from '../src/lib/mcp-tools/room-reads.js';
import { fetchUnread } from '../src/lib/mcp-tools/messages.js';
import { db } from '../src/lib/db.js';
import { sweepStoppedAgentWork } from '../src/lib/agent-stopped-work.js';
import { agentRoutes } from '../src/routes/agent.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { agentWebhookRoutes, publicAgentWebhookRoutes } from '../src/routes/agent-webhooks.js';
import { apiKeyRoutes } from '../src/routes/api-keys.js';
import { dailyNoteRoutes } from '../src/routes/daily-notes.js';
import { mcpServerRoutes } from '../src/routes/mcp-server.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { memberRoutes } from '../src/routes/members.js';
import { messageRoutes } from '../src/routes/messages.js';
import { skillsRoutes } from '../src/routes/skills.js';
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
  for (const [at, routes] of [['agent', agentRoutes], ['agent-employees', agentEmployeeRoutes], ['agent-webhooks', agentWebhookRoutes], ['api-keys', apiKeyRoutes], ['daily-notes', dailyNoteRoutes], ['members', memberRoutes], ['messages', messageRoutes], ['spaces', spaceRoutes], ['skills', skillsRoutes]] as const) app.route(`/api/${at}`, routes);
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
  await db.execute(sql`DELETE FROM events WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM connected_accounts WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM doc_folder_links WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM doc_folders WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM invites WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM wiki_pages WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM agent_employee_templates WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM oauth_audit_events WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM document_shares WHERE org_id = ${ws.orgId}`);
  await db.execute(sql`DELETE FROM note_document_map WHERE org_id = ${ws.orgId}`);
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
  const robin = await ws.agent('Robin admin', lena);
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
    const agent = await ws.agent(`Robin key ${round}`, round % 2 === 0 ? lena : maya);
    const path = `/api/agent-employees/${agent.id}/regenerate-channel-token`;
    const [made, removed] = await Promise.all([as(lena, 'POST', path, {}), as(owner, 'DELETE', `/api/members/${lena}`, {})]);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.ok([200, 403].includes(made.status), `${made.status} ${JSON.stringify(made.body)}`);
    assert.equal((await rowsOf(sql`SELECT 1 FROM agent_channel_tokens WHERE created_by = ${lena} AND is_active = true`)).length, 0, `round ${round}`);
    assert.equal(await isActive(agent), round % 2 !== 0);
  }
});

test('removing an owner or making them a guest refreshes a waiting question after the pause', async () => {
  const { refreshDeliveryLine } = await import('../src/lib/agent-delivery-line.js');
  for (const role of ['removed', 'guest']) {
    const departing = await ws.person('Leaver');
    const agent = await ws.agent(`Jay ${role}`, departing, { preset: 'workspace' });
    const room = await ws.room('private', [agent.userId, maya]);
    const question = await ws.say(room, maya);
    const event = randomUUID();
    await db.execute(sql`INSERT INTO agent_channel_events
      (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status)
      VALUES (${event}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${question}, ${room}, ${maya}, ${event}, 'pending')`);
    const state = async () => (await one<{ state: string }>(sql`
      SELECT metadata->>'delivery_state' AS state FROM messages WHERE id = ${'agent-line:' + event} AND NOT is_deleted`)).state;
    await refreshDeliveryLine(event);
    assert.notEqual(await state(), 'paused');
    if (role === 'guest') await ok(as(maya, 'PATCH', `/api/members/${departing}`, { role }));
    else await ok(as(maya, 'DELETE', `/api/members/${departing}`, {}));
    assert.equal(await state(), 'paused', role);
  }
});

for (const held of ['account', 'employee'] as const) {
  test(`removal waits for the agent ${held} before locking a claimed request or its proposal`, async () => {
    const departing = await ws.person('Leaver');
    const agent = await ws.agent(`Jay ${held}`, departing, { preset: 'workspace' });
    const room = await ws.room('private', [agent.userId, departing]);
    const message = await ws.say(room, departing);
    const request = randomUUID(), proposal = randomUUID();
    await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status, claim_token, claim_owner, claimed_at, lease_expires_at)
      VALUES (${request}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${room}, ${departing}, ${request}, 'delivered', ${randomUUID()}, 'worker', now(), now() + interval '1 minute')`);
    await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, channel_event_id)
      VALUES (${proposal}, ${ws.orgId}, ${departing}, ${agent.id}, 'mcp', 'message_post', '{}'::jsonb, 'full', 'pending', ${request})`);
    let removal!: ReturnType<typeof as>;
    const unlocked = await db.transaction(async tx => {
      if (held === 'account') await tx.execute(sql`SELECT id FROM users WHERE id = ${agent.userId} FOR UPDATE`);
      else await tx.execute(sql`SELECT id FROM agent_employees WHERE id = ${agent.id} FOR UPDATE`);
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
    assert.deepEqual(unlocked, [1, 1], `the ${held} lock comes first`);
  });
}

test('an agent whose owner left before this release keeps running, and says so', async () => {
  const lena = await ws.person('Lena', 'admin');
  const robin = await ws.agent('Robin legacy', lena, { preset: 'workspace' });
  const key = await mcpKey(lena, robin);
  const flags = async () => {
    const list = await ok(as(maya, 'GET', '/api/agent-employees')) as unknown as Array<{ id: string; owner_left: boolean }>;
    const members = await ok(as(maya, 'GET', '/api/members')) as unknown as Array<{ id: string; owner_left: boolean; owner_name: string | null }>;
    const member = members.find((agent) => agent.id === robin.userId);
    return [
      list.find((agent) => agent.id === robin.id)!.owner_left,
      (await ok(as(maya, 'GET', `/api/agent-employees/${robin.id}`))).owner_left,
      member?.owner_left, member?.owner_name,
    ];
  };
  assert.deepEqual(await flags(), [false, false, false, 'Lena']);
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${lena}`);
  await sweepStoppedAgentWork();
  assert.equal(await isActive(robin), true, 'nothing stops it by itself');
  await expectAll([key], true, 'meanwhile');
  assert.deepEqual(await flags(), [true, true, true, null]);

  // A settings edit must not be mistaken for a request to start it.
  await ok(as(maya, 'PATCH', `/api/agent-employees/${robin.id}`, { name: 'Robin edited' }));
  assert.equal(await isActive(robin), true);

  // Taking it over ends the key the former owner may still hold.
  await ok(as(maya, 'POST', `/api/agent-employees/${robin.id}/take-over`));
  // The new owner pauses the agent, so it leaves the list of active members.
  assert.deepEqual(await flags(), [false, false, undefined, undefined]);
  assert.equal(await isActive(robin), false);
  await expectAll([key], false, 'after it is taken over');
});

test('taking over: admins only, only once its owner has left, by one person, and written down', async () => {
  const lena = await ws.person('Lena', 'admin'), sam = await ws.person('Sam');
  const robin = await ws.agent('Robin private', lena, { preset: 'private' });
  const path = `/api/agent-employees/${robin.id}/take-over`;
  assert.deepEqual([(await as(maya, 'POST', path)).body.code, await isActive(robin)], ['OWNER_ACTIVE', true]);
  await ok(as(owner, 'DELETE', `/api/members/${lena}`, {}));
  assert.equal((await as(sam, 'POST', path)).status, 403);
  assert.equal((await as(lena, 'POST', path)).status, 403, 'nor the person who left');
  assert.equal((await as(maya, 'POST', `/api/agent-employees/${randomUUID()}/take-over`)).status, 404);

  // A task neither admin can see requires a change of account even for
  // agents that have never shared their account with a clone.
  await ws.task(robin.userId, { visibleTo: [] });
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
  const robin = await ws.agent('Robin rooms', lena, { preset: 'workspace' });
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
  const agent = await ws.agent('Reed active', maya);
  const hook = async (person: string) => (await ok(as(person, 'POST', '/api/agent-webhooks', { agent_employee_id: agent.id }))).webhook.id;
  const ends = await hook(maker), stays = await hook(maya);
  await ok(as(owner, 'DELETE', `/api/members/${maker}`, {}));
  assert.deepEqual(await rowsOf(sql`SELECT id FROM agent_webhooks WHERE agent_employee_id = ${agent.id} AND enabled`), [{ id: stays }]);
  assert.ok(ends !== stays);
  assert.equal(await isActive(agent), true);
});

test('an owner-only agent pauses with its creator and only the workspace owner may take it over or save a template', async () => {
  const departing = await ws.person('Leaver');
  const agent = await ws.agent('Finch template', departing);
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
  const agent = await ws.agent('Blue creator', creator);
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

test('takeover drops unshared grants and task seats and protects moved private notes without changing their old rows', async () => {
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
  const noteId = randomUUID(), documentId = randomUUID();
  await db.execute(sql`INSERT INTO notes (id, org_id, user_id, title, content, visibility)
    VALUES (${noteId}, ${ws.orgId}, ${agent.userId}, 'Old title', 'Old text', 'private')`);
  await db.execute(sql`INSERT INTO documents (id, org_id, drive_id, title, content_json, created_by)
    VALUES (${documentId}, ${ws.orgId}, ${personal.id}, 'Private document', '{"type":"doc","content":[{"type":"paragraph"}]}', ${agent.userId})`);
  await db.execute(sql`INSERT INTO note_document_map (id, org_id, source_type, source_id, target_type, target_id)
    VALUES (${randomUUID()}, ${ws.orgId}, 'note', ${noteId}, 'document', ${documentId})`);
  const notePath = `/api/daily-notes/${noteId}`;
  assert.equal((await ok(as(agent.userId, 'GET', notePath))).title, 'Private document');
  assert.equal((await readNoteDocument(ws.orgId, agent.userId, noteId))?.id, documentId);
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
  assert.deepEqual(await one(sql`SELECT is_deleted, title, content FROM notes WHERE org_id = ${ws.orgId} AND id = ${noteId}`),
    { is_deleted: false, title: 'Old title', content: 'Old text' });
  for (const reader of [agent.userId, liveId, maya]) {
    assert.equal((await as(reader, 'GET', notePath)).status, 404);
    assert.equal(await readNoteDocument(ws.orgId, reader, noteId), null);
  }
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
  const agent = await ws.agent('Sky copy', departing);
  const sibling = await ws.agent('Cloud', owner);
  await db.execute(sql`UPDATE agent_employees SET user_id = ${agent.userId} WHERE id = ${sibling.id}`);
  await db.execute(sql`UPDATE agent_employees SET avatar_url = 'cloud.png', job_title = 'Helper' WHERE id = ${sibling.id}`);
  const pages = [];
  for (const employee of [agent, sibling]) {
    for (const scope of ['user', 'space']) {
      const id = randomUUID();
      await db.execute(sql`INSERT INTO wiki_pages (id, org_id, user_id, agent_employee_id, scope, type, title, slug, content)
        VALUES (${id}, ${ws.orgId}, ${agent.userId}, ${employee.id}, ${scope}, 'fact', 'Private', ${id}, 'Private')`);
      pages.push({ id, employeeId: employee.id });
    }
  }
  const hidden = await ws.room('private', [owner, agent.userId]);
  const shared = await ws.room('private', [maya, agent.userId]);
  const agentConv = await ws.room('agent_conversation', [maya, agent.userId]);
  await db.execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content)
    VALUES (${randomUUID()}, ${ws.orgId}, ${agentConv}, ${maya}, 'Prior shared-account conversation history')`);
  const doc = await ws.commentedDocument(owner, [agent.userId]);
  const personal = await ensurePersonalDrive(ws.orgId, agent.userId);
  await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role)
    VALUES (${randomUUID()}, ${ws.orgId}, ${personal.id}, 'user', ${maya}, 'full')`);
  const linked = await ws.room('public', [agent.userId]), folder = randomUUID();
  await db.execute(sql`INSERT INTO doc_folders (id, org_id, drive_id, name) VALUES (${folder}, ${ws.orgId}, ${personal.id}, 'Folder')`);
  await db.execute(sql`INSERT INTO doc_folder_links (id, org_id, drive_id, folder_id, principal_type, principal_id, role)
    VALUES (${randomUUID()}, ${ws.orgId}, ${personal.id}, ${folder}, 'space', ${linked}, 'view')`);
  const task = await ws.task(owner, { visibleTo: [agent.userId] });
  await ok(as(maya, 'DELETE', `/api/members/${departing}`, {}));
  assert.ok(await documentRoleFor(agent.userId, ws.orgId, doc.documentId), 'the sibling also keeps access while waiting');
  const path = `/api/agent-employees/${agent.id}`;
  await ok(as(maya, 'POST', `${path}/take-over`));
  await ok(as(maya, 'POST', `${path}/resume`));
  const live = await ok(as(maya, 'GET', path));
  assert.notEqual(live.user_id, agent.userId);
  for (const page of pages) {
    assert.deepEqual(await one(sql`SELECT is_deleted FROM wiki_pages WHERE org_id = ${ws.orgId} AND id = ${page.id}`),
      { is_deleted: page.employeeId === agent.id });
  }
  const rooms = (id: string) => rowsOf(sql`SELECT space_id FROM space_members WHERE user_id = ${id} AND space_id IN (${hidden}, ${shared}, ${linked}, ${agentConv})`);
  assert.deepEqual(await rooms(live.user_id), [{ space_id: shared }]);
  assert.equal((await rooms(agent.userId)).length, 4);
  const membersOf = async (spaceId: string) => (await rowsOf<{ user_id: string }>(sql`SELECT user_id FROM space_members WHERE space_id = ${spaceId} ORDER BY user_id`)).map((r) => r.user_id);
  const originalConvMembers = [agent.userId, maya].sort();
  assert.deepEqual(await membersOf(agentConv), originalConvMembers, 'original human keeps exact agent_conversation membership without new agent user');
  // New owner can open a fresh conversation with the taken-over employee after resume; original conversation & history stay separate.
  const fresh = await ok(as(maya, 'POST', '/api/agent/conversations', { agent_employee_id: agent.id, title: 'Fresh post-takeover chat' }));
  assert.notEqual(fresh.id, agentConv, 'fresh conversation gets a distinct room ID');
  assert.deepEqual(await one(sql`SELECT type FROM spaces WHERE id = ${fresh.id}`), { type: 'agent_conversation' });
  assert.deepEqual(await membersOf(fresh.id), [live.user_id, maya].sort(), 'fresh conversation holds only the new owner and new agent user');
  assert.equal((await rowsOf(sql`SELECT id FROM messages WHERE space_id = ${fresh.id}`)).length, 0, 'no old history copied into fresh conversation');
  assert.deepEqual(await membersOf(agentConv), originalConvMembers, 'original conversation membership stays unchanged after opening fresh conversation');
  assert.equal((await rowsOf(sql`SELECT id FROM messages WHERE space_id = ${agentConv}`)).length, 1, 'original conversation history remains intact');
  assert.equal(await documentRoleFor(live.user_id, ws.orgId, doc.documentId), null);
  assert.ok(await documentRoleFor(agent.userId, ws.orgId, doc.documentId));
  assert.ok(await driveRoleFor(agent.userId, ws.orgId, personal.id));
  assert.equal(await driveRoleFor(live.user_id, ws.orgId, personal.id), null);
  assert.deepEqual(await one(sql`SELECT name, title, avatar_url, agent_employee_id FROM users WHERE id = ${agent.userId}`),
    { name: 'Cloud', title: 'Helper', avatar_url: 'cloud.png', agent_employee_id: sibling.id });
  const canOpen = async (id: string) => (await one<{ sees: boolean }>(sql`SELECT ${visibleTaskSql(id)} AS sees FROM tasks WHERE id = ${task}`)).sees;
  assert.equal(await canOpen(live.user_id), false);
  assert.equal(await canOpen(agent.userId), true);
});

for (const preset of ['private', 'team'] as const) {
  test(`a former owner needs ordinary ${preset} access, including in the channel and People`, async () => {
    const person = await ws.person('Former');
    const agent = await ws.agent(`Piper ${preset}`, person, { preset });
    const path = `/api/agent-employees/${agent.id}`;
    await ws.room('private', [person, agent.userId, maya]);
    assert.equal((await ok(as(person, 'GET', path))).system_prompt, 'test');
    const check = async (marked: boolean, listed: boolean) => {
      const overrides = { owner_left: marked, access_policy: { preset, allowed_user_ids: listed ? [person] : [] } };
      await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = ${JSON.stringify(overrides)}::jsonb WHERE id = ${agent.id}`);
      const employee = { id: agent.id, created_by: person, heartbeat_overrides: overrides };
      if (marked) assert.equal(canUserInvokeAgent({
        policy: readAgentAccessPolicy(employee), ownerUserId: person, actorUserId: person,
      }), listed);
      assert.equal(await canActorInvokeEmployee(ws.orgId, employee, person), listed);
      assert.equal(await canActorInvokeEmployee(ws.orgId, employee, ` ${person} `), listed);
      assert.deepEqual(await one(sql`SELECT ${agentAccessAllowsSql({
        employeeId: sql`e.id`, runtimeKind: sql`e.runtime_kind`,
        orgId: sql`e.org_id`, ownerId: sql`e.created_by`, overrides: sql`e.heartbeat_overrides`,
      }, sql`${person}::text`)} AS allowed FROM agent_employees e WHERE e.id = ${agent.id}`), { allowed: listed });
      const channel = await one(sql`WITH agent_ctx AS MATERIALIZED (
        ${agentPolicyCteSql(sql`${ws.orgId}`, sql`${agent.id}`)}
      ) SELECT ${agentPolicyCteAllowsSql('agent_ctx', sql`${person}::text`)} AS allowed FROM agent_ctx`);
      assert.deepEqual(channel, { allowed: listed }, 'channel polling must apply the same owner rule');
      assert.equal((await ok(as(person, 'GET', path))).system_prompt, undefined);
      const list = await ok(as(person, 'GET', '/api/agent-employees'));
      assert.equal(list.find((row: Agent) => row.id === agent.id).system_prompt, undefined);
      const people = await ok(as(maya, 'GET', '/api/members'));
      assert.equal(people.find((row: { id: string }) => row.id === agent.userId).agent_ask_for_access, 'Ask an admin for access');
      assert.match(await agentAccessNotice(ws.orgId, maya, [agent.userId]) ?? '', /Ask an admin for access/);
    };
    await check(true, false);
    await check(true, true);
    await db.execute(sql`UPDATE org_members SET role = 'guest' WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
    await check(false, false);
  });
}

test('personal programs require a current owner for dispatch, pending requests and claims', async () => {
  const person = await ws.person('Creator'), agent = await ws.agent('Iris', person, { preset: 'workspace' });
  const room = await ws.room('private', [person, agent.userId]);
  const event = randomUUID(), message = await ws.say(room, person);
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key)
    VALUES (${event}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${room}, ${person}, ${event})`);
  await db.execute(sql`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, protocol_version, status, last_seen_at, metadata)
    VALUES (${randomUUID()}, ${ws.orgId}, ${agent.id}, 'codex', '2', 'connected', now(), '{"runtime_capabilities":["personal_program_v1"]}')`);
  for (const state of ['current', 'returned', 'guest', 'inactive', 'listed']) {
    const allowed = state === 'current';
    const overrides = {
      owner_left: state === 'returned' || state === 'listed',
      access_policy: state === 'listed' ? { preset: 'private', allowed_user_ids: [person] } : { preset: 'workspace' },
    };
    await db.execute(sql`UPDATE org_members SET role = ${state === 'guest' ? 'guest' : 'member'}, is_active = ${state !== 'inactive'}
      WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
    await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = ${JSON.stringify(overrides)}::jsonb WHERE id = ${agent.id}`);
    const employee = { id: agent.id, created_by: person, heartbeat_overrides: overrides };
    const sqlAccess = await one(sql`WITH agent_ctx AS MATERIALIZED (${agentPolicyCteSql(sql`${ws.orgId}`, sql`${agent.id}`)})
      SELECT ${askerAuthoritySql(sql`ev.id`)} AS request, ${askerAuthorityRowSql('ev')} AS sweep,
        ${askerAuthorityRowSql('ev', undefined, 'agent_ctx')} AS claim
      FROM agent_channel_events ev JOIN agent_ctx ON agent_ctx.id = ev.agent_employee_id WHERE ev.id = ${event}`);
    assert.deepEqual({
      sqlAccess, dispatch: await canActorInvokeEmployee(ws.orgId, employee, ` ${person} `),
      owner: (await getAgentChannelPrincipal(agent.id, ws.orgId))?.owner_user_id,
    }, { sqlAccess: { request: allowed, sweep: allowed, claim: allowed }, dispatch: allowed, owner: allowed ? person : null }, state);
  }
  // Who may use it is its owner's to change, not an admin's. A change drops what waits from anyone it no longer answers.
  const waiting = () => one(sql`SELECT status FROM agent_channel_events WHERE id = ${event}`);
  const before = await waiting();
  const share = (actor: string) => as(actor, 'PUT', `/api/agent-employees/${agent.id}/access-preset`, { preset: 'private' });
  for (const admin of [maya, owner]) assert.equal((await share(admin)).body.code, 'OWNER_LEFT', 'without one it is taken over first');
  assert.deepEqual(await waiting(), before);
  await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"workspace"}}'::jsonb WHERE id = ${agent.id}`);
  assert.equal((await share(maya)).status, 403, 'nor with a current owner');
  // Sharing takes an admin as well, for this agent as for any other.
  await db.execute(sql`UPDATE org_members SET role = 'admin' WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
  await ok(share(person));
  assert.deepEqual(await waiting(), before, 'its owner still gets their own answer');
  await db.execute(sql`UPDATE agent_employees SET created_by = ${maya} WHERE id = ${agent.id}`);
  assert.equal((await share(person)).status, 403, 'nor may its former owner');
  await ok(share(maya));
  assert.deepEqual(await waiting(), { status: 'cancelled' });
});

test('the preview of who may use an agent whose owner left says what saving says', async () => {
  const leaver = await ws.person('Lou', 'admin'), member = await ws.person('Mio');
  const shared = await ws.agent('Shared', leaver, { preset: 'private' }), own = await ws.agent('Own', leaver, { preset: 'private' });
  await db.execute(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = ${own.id}`);
  const ask = (agent: Agent, dry_run: boolean) => as(maya, 'PUT', `/api/agent-employees/${agent.id}/access-preset`, { preset: 'private', allowed_user_ids: [member], dry_run });
  const refused = await ask(own, true);
  assert.deepEqual([refused.status, refused.body.code, refused.body.preview], [403, 'FORBIDDEN', undefined], 'its owner is there');
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${leaver}`);

  for (const dryRun of [true, false]) {
    const { status, body } = await ask(own, dryRun);
    assert.deepEqual({ status, body }, { status: 409, body: { code: 'OWNER_LEFT', error: 'Its owner has left. Take it over first.' } });
  }
  const { status, body } = await ask(shared, true);
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.preview.audience, { gains: { names: ['Mio'], more: 0 }, loses: { names: [], more: 0 } });
});

test('the preview of who may use an agent is all of the moment in which it was allowed', async (t) => {
  const member = await ws.person('Mio'), agent = await ws.agent('Brief', maya, { preset: 'private' });
  const transaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
  let changed = 0;
  // Right after the check of who asks, the agent becomes somebody's own.
  t.mock.method(db, 'transaction', async (...args: unknown[]) => {
    const value = await transaction(...args);
    changed += 1;
    await db.execute(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = ${agent.id}`);
    return value;
  });
  const { status, body } = await as(maya, 'PUT', `/api/agent-employees/${agent.id}/access-preset`, { preset: 'private', allowed_user_ids: [member], dry_run: true });
  t.mock.restoreAll();
  assert.deepEqual([changed, status, body.preview?.audience.gains.names], [1, 200, ['Mio']], JSON.stringify(body));
});

test('a clone and a takeover each answer only their new owner, even with a legacy workspace grant', async () => {
  const person = await ws.person('Ravi', 'admin');
  const { id } = await ws.agent('Personal', person, { preset: 'workspace' });
  const path = `/api/agent-employees/${id}`;
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE org_id = ${ws.orgId} AND id = ${id}`);
  const stale = { id, created_by: person, heartbeat_overrides: { access_policy: { preset: 'workspace' } } };
  const principal = await getAgentChannelPrincipal(id, ws.orgId);
  assert.deepEqual([principal?.owner_user_id, principal?.access_preset, principal?.allowed_user_count], [person, 'private', 0]);
  for (const admin of [maya, owner]) assert.equal((await as(admin, 'POST', path + '/clone', {})).status, 403, 'a copy carries its instructions');
  const { employee: copy } = await ok(as(person, 'POST', path + '/clone', {}));
  assert.equal(copy.runtime_kind, 'codex');
  assert.equal(copy.heartbeat_overrides.access_policy.preset, 'private');
  assert.equal(await canActorInvokeEmployee(ws.orgId, copy, person), true);
  assert.equal(await canActorInvokeEmployee(ws.orgId, copy, maya), false);
  assert.equal((await as(person, 'PUT', `/api/agent-employees/${copy.id}/access-preset`, { preset: 'workspace' })).status, 409);

  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = heartbeat_overrides || '{"owner_left":true}'::jsonb
    WHERE org_id = ${ws.orgId} AND id = ${id}`);
  assert.equal(await canActorInvokeEmployee(ws.orgId, stale, person), false);
  await ok(as(maya, 'POST', path + '/take-over'));
  assert.equal(await canActorInvokeEmployee(ws.orgId, stale, person), false);
  const current = await one<{ id: string; created_by: string; heartbeat_overrides: { access_policy: { preset: string } } }>(
    sql`SELECT id, created_by, heartbeat_overrides FROM agent_employees WHERE org_id = ${ws.orgId} AND id = ${id}`);
  assert.equal(current.heartbeat_overrides.access_policy.preset, 'private');
  assert.equal(await canActorInvokeEmployee(ws.orgId, current, maya), true);
  assert.equal(await canActorInvokeEmployee(ws.orgId, current, owner), false);
});

test('program status and usage on the list and Developer require current ownership or ordinary sharing', async () => {
  const person = await ws.person('Returned', 'admin');
  const personal = await ws.agent('Ivy', person, { preset: 'workspace' });
  const team = await ws.agent('Indigo', person, { preset: 'team' });
  await ws.room('private', [person, personal.userId, team.userId]);
  await db.execute(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id IN (${personal.id}, ${team.id})`);
  await db.execute(sql`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, runtime_kind, protocol_version, status, last_seen_at, metadata)
    VALUES (${randomUUID()}, ${ws.orgId}, ${personal.id}, 'codex', '2', 'connected', now(), '{"runtime_capabilities":["personal_program_v1"]}')`);
  const developer = (viewer: string) => ok(as(viewer, 'GET', `/api/agent-employees/${personal.id}/developer`));
  const healthy = await developer(person);
  assert.equal(healthy.viewer_can_use, true);
  assert.ok(healthy.channel.queue && healthy.channel.metrics);
  for (const state of ['returned', 'guest']) {
    await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = heartbeat_overrides || jsonb_build_object('owner_left', ${state === 'returned'}::boolean)
      WHERE id IN (${personal.id}, ${team.id})`);
    if (state === 'guest') await db.execute(sql`UPDATE org_members SET role = 'guest' WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
    const list = await ok(as(person, 'GET', '/api/agent-employees'));
    for (const agent of [personal, team]) {
      const row = list.find((r: Agent) => r.id === agent.id);
      assert.equal(row.viewer_can_use, false, `${state} ${agent.name}`);
      assert.equal(row.program_status.state, 'restricted');
      assert.equal(row.program_status.detail, 'Ask an admin for access.');
      for (const field of ['daily_action_count', 'max_daily_actions', 'daily_cost_cents', 'daily_budget_cents']) {
        assert.equal(field in row, false, field);
      }
    }
    for (const viewer of state === 'returned' ? [person, maya] : [maya]) {
      const result = await developer(viewer);
      assert.equal(result.viewer_can_use, false);
      assert.equal(result.channel.recovery.state, 'restricted');
      assert.equal(result.channel.recovery.detail, 'Ask an admin for access.');
      assert.equal(result.channel.queue, undefined);
      assert.equal(result.channel.metrics, undefined);
    }
  }
});

test('a direct message grants unrestricted lookups only to a current owner', async () => {
  const person = await ws.person('Rosa'), agent = await ws.agent('Wren lookup', person, { preset: 'workspace' });
  const room = await ws.room('dm', [person, agent.userId]), message = await ws.say(room, person), event = randomUUID();
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id,
    actor_user_id, idempotency_key, status, claim_token, claim_owner, claimed_at, lease_expires_at)
    VALUES (${event}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${room},
      ${person}, ${event}, 'running', ${randomUUID()}, 'worker', now(), now() + interval '10 minutes')`);
  const reads = () => loadRoomReads({ org_id: ws.orgId, employee_id: agent.id, named_event_id: event });
  assert.equal((await reads())?.lookups, 'all');
  await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = heartbeat_overrides || '{"owner_left":true}'::jsonb WHERE id = ${agent.id}`);
  const returned = await reads();
  assert.equal(returned?.lookups, 'members');
  assert.equal(roomLookupRefusal('request_external_decision', returned), ROOM_LOOKUP_REFUSAL);
  await db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = heartbeat_overrides - 'owner_left' WHERE id = ${agent.id}`);
  await db.execute(sql`UPDATE org_members SET role = 'guest' WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
  assert.equal((await reads())?.lookups, 'none');
});

test('a paused agent answers the sender and assigner with a notice and queues no work', async () => {
  const person = await ws.person('Former'), agent = await ws.agent('Finch', person, { preset: 'workspace' });
  const dm = await ws.room('dm', [maya, agent.userId]);
  const room = await ws.room('private', [maya, agent.userId]);
  const taskId = await ws.task(maya, { assigneeId: agent.userId });
  await ok(as(owner, 'DELETE', `/api/members/${person}`, {}));
  const message = await ok(as(maya, 'POST', `/api/messages/${dm}`, { content: 'Can you help?' }));
  assert.equal(message.agent_access_notice, 'Finch is paused.');
  const targets = await resolveAgentEmployeeMessageTargets({
    orgId: ws.orgId, spaceId: room, actorUserId: maya, content: 'Can you help?', mentionedUserIds: [agent.userId],
  });
  assert.deepEqual(targets.employeeIds, []);
  assert.deepEqual(targets.refusedUserIds, [agent.userId]);
  const assignment = { orgId: ws.orgId, assignedBy: maya, assigneeUserId: agent.userId, taskId };
  const result = await dispatchAgentEmployeeTask(assignment);
  assert.deepEqual(await taskDispatchNotice(result, assignment), { queued: false, reason: 'paused', message: 'Finch is paused.' });
  assert.deepEqual(await rowsOf(sql`SELECT id FROM job_queue WHERE org_id = ${ws.orgId} AND data->>'employeeId' = ${agent.id}
    AND name IN ('agent-employee-message', 'agent-employee-task')`), []);
});

for (const role of ['member', 'admin', 'former guest', 'legacy member', 'missing membership']) {
  test(`return as ${role} still requires takeover, even after settings edits`, async () => {
    const person = await ws.person('Returning');
    const agent = await ws.agent(`Robin returning as ${role}`, person);
    const path = `/api/agent-employees/${agent.id}`;
    if (role === 'former guest') {
      await ok(as(owner, 'PATCH', `/api/members/${person}`, { role: 'guest' }));
      await ok(as(owner, 'PATCH', `/api/members/${person}`, { role: 'member' }));
    } else {
      if (role === 'missing membership') {
        await db.execute(sql`DELETE FROM org_members WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
      } else if (role === 'legacy member') {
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

/** Whether `person` may ask `agent` to work, by both statements of the rule. */
async function mayAsk(agent: Agent, person: string) {
  const row = await one<{ id: string; created_by: string; heartbeat_overrides: unknown; allowed: boolean }>(sql`SELECT e.id, e.created_by, e.heartbeat_overrides, ${agentAccessAllowsSql({
    employeeId: sql`e.id`, runtimeKind: sql`e.runtime_kind`, orgId: sql`e.org_id`, ownerId: sql`e.created_by`, overrides: sql`e.heartbeat_overrides`,
  }, sql`${person}::text`)} AS allowed FROM agent_employees e WHERE e.id = ${agent.id}`);
  assert.equal(await canActorInvokeEmployee(ws.orgId, row as never, person), row.allowed);
  return row.allowed;
}
const settingsOf = async (agent: Agent) => (await one<{ heartbeat_overrides: any }>(sql`SELECT heartbeat_overrides FROM agent_employees WHERE id = ${agent.id}`)).heartbeat_overrides;
const setSettings = (agent: Agent, settings: unknown) => db.execute(sql`UPDATE agent_employees SET heartbeat_overrides = ${JSON.stringify(settings)}::jsonb WHERE id = ${agent.id}`);
const inviteBack = (person: string, role: 'guest' | 'member') => as(owner, 'POST', '/api/members/invite', { email: `${person}@test.invalid`, role });

for (const role of ['guest', 'member'] as const) {
  test(`someone invited back as a ${role} is on no agent's list of people, and nothing else about the agents changes`, async () => {
    const person = await ws.person('Back'), other = await ws.person('Stays'), stranger = await ws.person('Never named');
    const team = await ws.team([person, other]);
    const kept = { checklist: [{ every: 30, text: 'Look at the inbox' }], cadence_minutes: 45 };
    const few = await ws.agent('Few', maya), alone = await ws.agent('Alone', maya), teams = await ws.agent('Teams', maya), noTeam = await ws.agent('No team', maya);
    const everyone = await ws.agent('Everyone', maya, { preset: 'workspace' }), older = await ws.agent('Older', maya), broken = await ws.agent('Broken', maya), paused = await ws.agent('Paused', maya);
    const lists: Array<[Agent, Record<string, unknown>, string[]]> = [
      [few, { preset: 'private', allowed_team_ids: [], allowed_user_ids: [other, person] }, [other]],
      [alone, { preset: 'private', allowed_team_ids: [], allowed_user_ids: [person] }, []],
      [teams, { preset: 'team', allowed_team_ids: [team], allowed_user_ids: [` ${person}\n`, stranger] }, [stranger]],
      [noTeam, { preset: 'team', allowed_team_ids: [], allowed_user_ids: [person, person] }, []],
      [paused, { preset: 'private', allowed_team_ids: [], allowed_user_ids: [person, other] }, [other]],
    ];
    for (const [agent, policy] of lists) await setSettings(agent, { ...kept, access_policy: policy });
    await setSettings(broken, { access_policy: { preset: 'private', allowed_user_ids: person } });
    await db.execute(sql`UPDATE agent_employees SET is_active = false WHERE id = ${paused.id}`);
    for (const agent of [few, alone, teams, noTeam]) assert.equal(await mayAsk(agent, person), true, agent.name);
    const untouched = await Promise.all([everyone, older, broken].map(settingsOf));

    await ok(as(owner, 'DELETE', `/api/members/${person}`, {}));
    await ok(inviteBack(person, role));

    for (const [agent, policy, left] of lists) {
      assert.deepEqual(await settingsOf(agent), { ...kept, access_policy: { ...policy, allowed_user_ids: left } }, agent.name);
      assert.equal(await mayAsk(agent, person), false, agent.name);
    }
    assert.deepEqual(await Promise.all([everyone, older, broken].map(settingsOf)), untouched);
    // An emptied list opens nothing: its owner alone, or its teams.
    for (const agent of [alone, noTeam]) for (const id of [other, stranger]) assert.equal(await mayAsk(agent, id), false, agent.name);
    assert.deepEqual([await mayAsk(few, other), await mayAsk(few, stranger), await mayAsk(teams, other), await mayAsk(teams, stranger)], [true, false, true, true]);
    for (const [agent] of lists) assert.equal(await mayAsk(agent, maya), true, 'its owner');

    // Named again, they may use it again.
    await ok(as(maya, 'PUT', `/api/agent-employees/${few.id}/access-preset`, { preset: 'private', allowed_user_ids: [other, person] }));
    assert.equal(await mayAsk(few, person), true);
  });
}

test('an invitation takes nobody off an agent who is still in the workspace, nor in another workspace', async () => {
  const person = await ws.person('Active'), agent = await ws.agent('Here', maya, { preset: 'private', allowed_user_ids: [person], allowed_team_ids: [] });
  const second = await createAgentAccessWorkspace('Second workspace');
  try {
    const host = await second.person('Host', 'owner');
    await second.run(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${second.orgId}, ${person}, 'member', true)`);
    const there = await second.agent('There', host, { preset: 'private', allowed_user_ids: [person], allowed_team_ids: [] });
    const lists = async () => [(await settingsOf(agent)).access_policy.allowed_user_ids, (await settingsOf(there)).access_policy.allowed_user_ids];
    for (const role of ['guest', 'member'] as const) assert.equal((await inviteBack(person, role)).status, 409);
    assert.deepEqual(await lists(), [[person], [person]]);
    await ok(as(owner, 'DELETE', `/api/members/${person}`, {}));
    await ok(inviteBack(person, 'guest'));
    assert.deepEqual(await lists(), [[], [person]]);
  } finally {
    await second.drop();
  }
});

test('an invitation and a change of the agent at the same moment both stay', async () => {
  const person = await ws.person('Meanwhile'), other = await ws.person('Added'), agent = await ws.agent('Both', maya);
  await setSettings(agent, { access_policy: { preset: 'private', allowed_user_ids: [person], allowed_team_ids: [] } });
  await ok(as(owner, 'DELETE', `/api/members/${person}`, {}));
  let invited!: ReturnType<typeof as>;
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT id FROM agent_employees WHERE id = ${agent.id} FOR UPDATE`);
    invited = inviteBack(person, 'guest');
    await waitForBlocked(tx);
    await tx.execute(sql`UPDATE agent_employees SET heartbeat_overrides = ${JSON.stringify({ cadence_minutes: 60, access_policy: { preset: 'private', allowed_user_ids: [person, other], allowed_team_ids: [] } })}::jsonb WHERE id = ${agent.id}`);
  });
  await ok(invited);
  assert.deepEqual(await settingsOf(agent), { cadence_minutes: 60, access_policy: { preset: 'private', allowed_user_ids: [other], allowed_team_ids: [] } });

  // The other way round: a change made in the app waits for the invitation, and writes nobody back.
  for (const [change, cadence] of [[{ heartbeat_cadence_minutes: 30 }, 30], [{ heartbeat_enabled: true }, 60]] as const) {
    await setSettings(agent, { cadence_minutes: 60, access_policy: { preset: 'private', allowed_user_ids: [person, other], allowed_team_ids: [] } });
    let changed!: ReturnType<typeof as>;
    await db.transaction(async tx => {
      await returnToAgentsInTx(tx, ws.orgId, person);
      changed = as(maya, 'PATCH', `/api/agent-employees/${agent.id}`, change);
      await waitForBlocked(tx);
    });
    await ok(changed);
    const after = await settingsOf(agent);
    assert.deepEqual([after.cadence_minutes, after.access_policy.allowed_user_ids], [cadence, [other]], Object.keys(change)[0]);
  }
});

test('an invitation waits for the accounts of all agents it changes before it holds any agent', async () => {
  const person = await ws.person('Owned and named');
  const owned = await ws.agent('Owned', person), named = [await ws.agent('Named one', maya), await ws.agent('Named two', maya)];
  for (const agent of named) await setSettings(agent, { access_policy: { preset: 'private', allowed_user_ids: [person], allowed_team_ids: [] } });
  // Left before departures were marked.
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
  const last = [owned, ...named].sort((a, b) => (a.userId < b.userId ? 1 : -1))[0]!;
  let invited!: ReturnType<typeof as>;
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${last.userId} FOR NO KEY UPDATE`);
    invited = inviteBack(person, 'member');
    await waitForBlocked(tx);
    const free = await tx.execute(sql`SELECT id FROM agent_employees WHERE id IN (${owned.id}, ${named[0]!.id}, ${named[1]!.id}) FOR UPDATE SKIP LOCKED`);
    assert.equal(free.rows.length, 3);
  });
  await ok(invited);
  assert.equal((await settingsOf(owned)).owner_left, true);
  for (const agent of named) assert.deepEqual((await settingsOf(agent)).access_policy.allowed_user_ids, []);
});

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

test('removal holds the employee while waiting for an unclaimed request, in the same order as pickup and acknowledgement', async () => {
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
    // A key-share lock alone would let this probe through. Removal must
    // already hold the employee for update before it waits for the event.
    return (await tx.execute(sql`SELECT id FROM agent_employees WHERE org_id = ${ws.orgId}
      AND id = ${agent.id} FOR NO KEY UPDATE SKIP LOCKED`)).rows;
  });
  await ok(removal);
  assert.deepEqual(unlocked, []);
  assert.equal(await isActive(agent), false);
  assert.deepEqual(await one(sql`SELECT status, work_outcome, outcome_detail, error FROM agent_channel_events
    WHERE org_id = ${ws.orgId} AND agent_employee_id = ${agent.id} AND id = ${id}`), {
    status: 'cancelled', work_outcome: 'cancelled', outcome_detail: 'Stopped because access changed', error: ASKER_LOST_ACCESS_REASON,
  });
});

test('a pick-up and acknowledgement can finish while removal waits on the account', async () => {
  const person = await ws.person('Leaving');
  const agent = await ws.agent('Jay pickup', person, { preset: 'workspace' });
  const key = await channelKey(maya, agent);
  const headers = { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' };
  const id = randomUUID(), room = await ws.room('private', [owner, agent.userId]);
  const message = await ws.say(room, owner);
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status)
    VALUES (${id}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${room}, ${owner}, ${id}, 'pending')`);
  let removal!: ReturnType<typeof as>;
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT id FROM users WHERE id = ${agent.userId} FOR NO KEY UPDATE`);
    removal = as(maya, 'DELETE', `/api/members/${person}`, {});
    await waitForBlocked(tx);
    const response = await outside.request(`/channel/events?${compatibility}&lease_ms=30000&limit=10`, { headers });
    const [taken] = ((await response.json()) as { events: Array<{ claim_token: string }> }).events;
    assert.ok(taken);
    const ack = await outside.request('/channel/ack', { method: 'POST', headers, body: JSON.stringify({
      event_id: id, claim_token: taken.claim_token, runtime_request_key: randomUUID(), state: 'completed',
    }) });
    assert.equal(ack.status, 200);
  });
  await ok(removal);
  assert.equal(await isActive(agent), false);
});

test('a running agent without an owner can lose access and pause, but cannot gain access or wake', async () => {
  const person = await ws.person('Leaving');
  const agent = await ws.agent('Jay private', person, { preset: 'private' });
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
  await ok(as(maya, 'PATCH', path, { name: 'Jay edited', max_daily_actions: 5, trust_level: 'conservative' }));
  const responses = [];
  for (const [method, suffix, body] of [
    ['PATCH', '/document-access', { read: true, write: true }],
    ['POST', '/channel-test/start', {}], ['POST', '/certification/check', {}], ['POST', '/certification/start', {}],
    ['PUT', '', { wake_mode: 'polling' }], ['PATCH', '', { trust_level: 'autonomous' }],
    ['PUT', '', { max_daily_actions: 10 }], ['PATCH', '', { max_daily_actions: 10 }],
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

test('a deleted agent no longer blocks editing a skill installed on a live agent', async () => {
  const person = await ws.person('Former'), old = await ws.agent('Heron', person), live = await ws.agent('Wren skills', owner);
  const skill = randomUUID();
  await db.execute(sql`INSERT INTO skills (id, org_id, name, slug, source, agent_config)
    VALUES (${skill}, ${ws.orgId}, 'Shared guide', ${skill}, 'org', '{}')`);
  for (const agent of [old, live]) {
    await db.execute(sql`INSERT INTO agent_employee_skills (agent_employee_id, skill_id, installed_version)
      VALUES (${agent.id}, ${skill}, '1.0.0')`);
  }
  await ok(as(owner, 'DELETE', `/api/members/${person}`, {}));
  const edit = () => as(maya, 'PATCH', `/api/skills/${skill}`, { agent_config: { triggers: ['member.joined'] } });
  assert.equal((await edit()).body.code, 'OWNER_LEFT', 'a paused installation still counts');
  await ok(as(maya, 'DELETE', `/api/agent-employees/${old.id}`, {}));
  await ok(edit());
  assert.deepEqual(await one(sql`SELECT agent_config FROM skills WHERE id = ${skill} AND org_id = ${ws.orgId}`),
    { agent_config: { triggers: ['member.joined'] } });
});

test('a running agent needs takeover for new instructions and masks its former owner on preset changes', async () => {
  const person = await ws.person('Former'), agent = await ws.agent('Dove', person, { preset: 'workspace' });
  const path = `/api/agent-employees/${agent.id}`;
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE user_id = ${person} AND org_id = ${ws.orgId}`);
  assert.equal(await isActive(agent), true);
  const changes = [{ heartbeat_config: 'New checklist' }, { system_prompt: 'New instructions' }];
  const results = [];
  for (const change of changes) results.push(await as(maya, 'PUT', path, change));
  for (const result of results) {
    assert.equal(result.status, 409);
    assert.deepEqual(result.body, { code: 'OWNER_LEFT', error: 'Its owner has left. Take it over first.' });
  }
  await ok(as(maya, 'PUT', path, { name: 'Renamed', system_prompt: 'test' }));
  const narrowed = await ok(as(maya, 'PUT', path + '/access-preset', { preset: 'private' }));
  assert.equal(narrowed.access_profile.owner_user_id, null);
  await ok(as(maya, 'POST', path + '/take-over'));
  await ok(as(maya, 'PUT', path, { ...changes[0], ...changes[1] }));
  const current = await ok(as(maya, 'GET', path));
  assert.equal(current.system_prompt, 'New instructions');
  assert.equal(current.heartbeat_config, 'New checklist');
});

test('a takeover is required to reset limits, clone, widen a key or change installed instructions', async () => {
  const person = await ws.person('Former'), agent = await ws.agent('Lark limits', person);
  const path = `/api/agent-employees/${agent.id}`;
  const room = await ws.room('private', [agent.userId, maya]);
  const skill = randomUUID();
  await db.execute(sql`INSERT INTO skills (id, org_id, name, slug, source, agent_config)
    VALUES (${skill}, ${ws.orgId}, 'Guide', ${skill}, 'org', '{}')`);
  await db.execute(sql`INSERT INTO agent_employee_skills (agent_employee_id, skill_id, installed_version)
    VALUES (${agent.id}, ${skill}, '1.0.0')`);
  const key = await ok(as(maya, 'POST', '/api/api-keys', { agent_employee_id: agent.id, name: 'Guide',
    permissions: ['read:tasks', 'read:messages'], expires_at: '2090-01-01', rate_limit_per_minute: 10, rate_limit_per_day: 100 }));
  const keyPath = `/api/api-keys/${key.id}`;
  await db.execute(sql`UPDATE agent_employees SET space_ids = ARRAY[${room}]::text[], daily_action_count = max_daily_actions,
    heartbeat_interval_min = 30, heartbeat_overrides = '{"owner_left":true}' WHERE id = ${agent.id}`);
  for (const [method, url, body] of [
    ['POST', path + '/action-budget/reset', {}], ['POST', path + '/clone', {}],
    ['PUT', path, { space_ids: null }], ['PUT', path, { space_ids: [] }],
    ['PUT', path, { heartbeat_interval_min: 10 }], ['PATCH', path, { heartbeat_cadence_minutes: 10 }],
    ['PUT', keyPath, { permissions: ['write:tasks'] }], ['PUT', keyPath, { expires_at: null }],
    ['PUT', keyPath, { rate_limit_per_day: 101 }], ['PUT', keyPath, { rate_limit_per_minute: 11 }],
    ['PUT', keyPath, { expires_at: '2091-01-01' }],
    ['PATCH', `/api/skills/${skill}`, { agent_config: { triggers: ['member.joined'] } }],
  ] as const) {
    const result = await as(url.startsWith('/api/skills/') ? person : maya, method, url, body);
    assert.equal(result.status, 409, `${method} ${url}`);
    assert.deepEqual(result.body, { error: url.startsWith('/api/skills/') ? 'This skill is installed on an agent whose owner has left. An owner or admin of the workspace has to take that agent over first.' : 'Its owner has left. Take it over first.', code: 'OWNER_LEFT' });
  }
  await db.execute(sql`UPDATE agent_employees SET space_ids = NULL WHERE id = ${agent.id}`);
  assert.equal((await as(maya, 'PUT', path, { space_ids: [room] })).body.code, 'OWNER_LEFT');
  await ok(as(maya, 'PUT', keyPath, { rate_limit_per_minute: 5, rate_limit_per_day: 50, expires_at: '2089-01-01', permissions: ['read:tasks'] }));
  await ok(as(maya, 'PUT', keyPath, { is_active: false }));
  await ok(as(maya, 'PATCH', path, { heartbeat_cadence_minutes: 60 }));
});

test('takeover closes the whole queue, including webhooks and work in retained rooms, and tells the asker once', async () => {
  const person = await ws.person('Former');
  const agent = await ws.agent('Jay queue', person, { preset: 'workspace' });
  const path = `/api/agent-employees/${agent.id}`;
  const room = await ws.room('private', [maya, agent.userId, owner]);
  const message = await ws.say(room, owner);
  const request = randomUUID(), hook = randomUUID(), assignment = randomUUID(), legacy = randomUUID();
  const olderMessage = await ws.say(room, owner, 'Older request');
  const task = await ws.task(owner, { assigneeId: agent.userId });
  await db.execute(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, idempotency_key, status) VALUES
    (${request}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${room}, ${owner}, ${request}, 'running'),
    (${hook}, ${ws.orgId}, ${agent.id}, 'webhook', 'webhook', ${hook}, null, null, ${hook}, 'pending'),
    (${legacy}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${olderMessage}, ${room}, null, ${legacy}, 'pending'),
    (${assignment}, ${ws.orgId}, ${agent.id}, 'task.assigned', 'task', ${task}, null, ${owner}, ${assignment}, 'approval_pending')`);
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status, channel_event_id) VALUES
    (${randomUUID()}, ${ws.orgId}, ${owner}, ${agent.id}, 'mcp', 'message_post', '{}', 'full', 'pending', ${request}),
    (${randomUUID()}, ${ws.orgId}, ${owner}, ${agent.id}, 'mcp', 'task_assigned', '{}', 'full', 'pending', ${assignment})`);
  await db.execute(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${person}`);
  await ok(as(maya, 'POST', `${path}/take-over`));
  const closed = await rowsOf<{ id: string }>(sql`SELECT id, status, work_outcome, outcome_detail, error,
    completed_at IS NOT NULL AS finished, outcome_at IS NOT NULL AS recorded
    FROM agent_channel_events WHERE org_id = ${ws.orgId} AND agent_employee_id = ${agent.id}
    AND id IN (${request}, ${hook}, ${assignment}, ${legacy})`);
  assert.deepEqual(closed.map(row => row.id).sort(), [request, hook, assignment, legacy].sort());
  for (const row of closed) {
    // A webhook has no asker by design. Only the old human request whose
    // asker is missing must close without a visible reason.
    assert.deepEqual(row, {
      id: row.id, status: 'cancelled', work_outcome: 'cancelled', finished: true, recorded: true,
      outcome_detail: row.id === legacy ? null : 'Stopped because access changed',
      error: row.id === legacy ? null : ASKER_LOST_ACCESS_REASON,
    });
  }
  assert.equal((await rowsOf(sql`SELECT id FROM agent_actions WHERE agent_employee_id = ${agent.id} AND approval_status = 'expired'`)).length, 2);
  assert.equal((await rowsOf(sql`SELECT id FROM notifications WHERE user_id = ${owner} AND metadata->>'agent_employee_id' = ${agent.id}
    AND metadata->>'subtype' = 'agent_request_stopped'`)).length, 1);
  const retry = await as(maya, 'POST', `${path}/channel-events/${hook}/retry`);
  assert.equal(retry.status, 409);
  assert.equal(retry.body.code, 'STOPPED_REQUEST');
  assert.equal((await as(maya, 'POST', `${path}/channel-events/${legacy}/retry`)).status, 409);
  assert.deepEqual(await one(sql`SELECT assignee_id FROM tasks WHERE id = ${task}`), { assignee_id: (await ok(as(maya, 'GET', path))).user_id });
});

async function takeOverAndResume(person: string, agent: Agent) {
  const path = `/api/agent-employees/${agent.id}`;
  await ok(as(maya, 'DELETE', `/api/members/${person}`, {}));
  await ok(as(maya, 'POST', `${path}/take-over`));
  await ok(as(maya, 'POST', `${path}/resume`));
  return (await ok(as(maya, 'GET', path))).user_id as string;
}

test('drive, document, sheet and room roles never exceed either grant', async () => {
  const person = await ws.person('Former');
  const agent = await ws.agent('Cloudy', person);
  const cases = [];
  for (const [held, allowed, lower] of [
    ['full', 'view', 'view'], ['view', 'full', 'view'], ['edit', 'view', 'view'], ['view', 'edit', 'view'],
    ['edit', 'full', 'edit'], ['full', 'edit', 'edit'], ['full', 'full', 'full'], ['edit', 'comment', 'comment'],
  ] as const) {
    const drive = await ws.commentedDocument(owner, []);
    const byRoom = await ws.commentedDocument(owner, []);
    const room = await ws.room('public', [agent.userId]);
    await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role) VALUES
      (${randomUUID()}, ${ws.orgId}, ${drive.driveId}, 'user', ${agent.userId}, ${held}),
      (${randomUUID()}, ${ws.orgId}, ${drive.driveId}, 'user', ${maya}, ${allowed}),
      (${randomUUID()}, ${ws.orgId}, ${byRoom.driveId}, 'space', ${room}, ${held}),
      (${randomUUID()}, ${ws.orgId}, ${byRoom.driveId}, 'user', ${maya}, ${allowed})`);
    const doc = await ws.commentedDocument(owner, []);
    const sheet = { driveId: doc.driveId, documentId: randomUUID() };
    await db.execute(sql`INSERT INTO documents (id, org_id, drive_id, title, kind, content_json, created_by)
      VALUES (${sheet.documentId}, ${ws.orgId}, ${sheet.driveId}, 'Costs', 'spreadsheet', '{}', ${owner})`);
    // A document has full access only through its drive.
    for (const { driveId, documentId } of [doc, sheet]) {
      for (const [user, role] of [[maya, allowed], [agent.userId, held]] as const) {
        if (role === 'full') await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role)
          VALUES (${randomUUID()}, ${ws.orgId}, ${driveId}, 'user', ${user}, ${role}) ON CONFLICT DO NOTHING`);
        else await db.execute(sql`INSERT INTO document_shares (id, org_id, document_id, principal_type, principal_id, role)
          VALUES (${randomUUID()}, ${ws.orgId}, ${documentId}, 'user', ${user}, ${role})`);
      }
    }
    cases.push({ drive, doc, sheet, byRoom, lower, held, allowed });
  }
  const live = await takeOverAndResume(person, agent);
  for (const { drive, doc, sheet, byRoom, lower, held, allowed } of cases) {
    const label = `agent ${held}, owner ${allowed}`;
    assert.equal(await driveRoleFor(live, ws.orgId, drive.driveId), lower, label);
    assert.equal(await documentRoleFor(live, ws.orgId, drive.documentId), lower, label);
    // An agent with only a drive grant cannot keep the drive through a share of one document.
    const expected = held === 'full' && allowed !== 'full' ? null : lower;
    for (const item of [doc, sheet]) assert.equal(await documentRoleFor(live, ws.orgId, item.documentId), expected, label);
    assert.equal(await driveRoleFor(live, ws.orgId, byRoom.driveId), held === lower ? held : null, label);
  }
});

test('an unjoined public room cannot carry a stronger document or folder grant', async () => {
  const person = await ws.person('Former'), agent = await ws.agent('Cloudy folders', person);
  const doc = await ws.commentedDocument(owner, []), folder = randomUUID();
  const first = await ws.room('public', [agent.userId]), second = await ws.room('public', [agent.userId]);
  await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role)
    VALUES (${randomUUID()}, ${ws.orgId}, ${doc.driveId}, 'user', ${maya}, 'view')`);
  await db.execute(sql`INSERT INTO document_shares (id, org_id, document_id, principal_type, principal_id, role)
    VALUES (${randomUUID()}, ${ws.orgId}, ${doc.documentId}, 'space', ${first}, 'edit')`);
  await db.execute(sql`INSERT INTO doc_folders (id, org_id, drive_id, name) VALUES (${folder}, ${ws.orgId}, ${doc.driveId}, 'Folder')`);
  await db.execute(sql`INSERT INTO doc_folder_links (id, org_id, drive_id, folder_id, principal_type, principal_id, role)
    VALUES (${randomUUID()}, ${ws.orgId}, ${doc.driveId}, ${folder}, 'space', ${second}, 'edit')`);
  const live = await takeOverAndResume(person, agent);
  assert.deepEqual(await rowsOf(sql`SELECT space_id FROM space_members WHERE user_id = ${live}`), []);
});

for (const role of ['view', 'edit', 'full']) test(`a personal drive with ${role} access freezes unless the new owner has full access`, async () => {
  const person = await ws.person('Former'), agent = await ws.agent(`Personal ${role}`, person);
  const drive = await ensurePersonalDrive(ws.orgId, agent.userId);
  await db.execute(sql`INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role)
    VALUES (${randomUUID()}, ${ws.orgId}, ${drive.id}, 'user', ${maya}, ${role})`);
  const room = await ws.room('public', [agent.userId]), doc = randomUUID();
  await db.execute(sql`INSERT INTO documents (id, org_id, drive_id, title, content_json, created_by)
    VALUES (${doc}, ${ws.orgId}, ${drive.id}, 'Private', '{"type":"doc","content":[{"type":"paragraph"}]}', ${agent.userId})`);
  await db.execute(sql`INSERT INTO document_shares (id, org_id, document_id, principal_type, principal_id, role) VALUES
    (${randomUUID()}, ${ws.orgId}, ${doc}, 'user', ${agent.userId}, 'view'),
    (${randomUUID()}, ${ws.orgId}, ${doc}, 'space', ${room}, 'view')`);
  const live = await takeOverAndResume(person, agent);
  assert.equal(await documentRoleFor(live, ws.orgId, doc), role === 'full' ? 'full' : null);
  assert.equal((await rowsOf(sql`SELECT space_id FROM space_members WHERE space_id = ${room} AND user_id = ${live}`)).length,
    role === 'full' ? 1 : 0);
  assert.deepEqual(await one(sql`SELECT frozen_at IS NOT NULL AS frozen, owner_user_id FROM drives WHERE id = ${drive.id}`),
    { frozen: role !== 'full', owner_user_id: role === 'full' ? live : agent.userId });
  assert.equal(await driveRoleFor(live, ws.orgId, drive.id), role === 'full' ? 'full' : null);
});

test('the same two-person direct message keeps its cursor and ignores old replies from the same agent', async () => {
  const person = await ws.person('Former'), agent = await ws.agent('Lark', person);
  const room = await ws.room('dm', [maya, agent.userId]);
  const read = await ws.say(room, maya, 'Seen');
  await db.execute(sql`UPDATE space_members SET last_read_at = (SELECT created_at FROM messages WHERE id = ${read}), last_read_message_id = ${read}
    WHERE user_id = ${agent.userId} AND space_id = ${room}`);
  const reply = await ws.say(room, agent.userId, 'My reply');
  const live = await takeOverAndResume(person, agent);
  assert.notEqual(live, agent.userId);
  assert.equal((await ok(as(maya, 'POST', '/api/spaces', { name: 'Lark', type: 'dm', user_ids: [live] }))).id, room);
  assert.equal((await rowsOf(sql`SELECT id FROM space_members WHERE space_id = ${room}`)).length, 2);
  assert.deepEqual(await one(sql`SELECT last_read_message_id, last_read_at = (SELECT created_at FROM messages WHERE id = ${read}) AS exact
    FROM space_members WHERE user_id = ${live} AND space_id = ${room}`), { last_read_message_id: read, exact: true });
  const unread = async () => {
    const result = await fetchUnread({ space_id: room }, { org_id: ws.orgId, employee_id: agent.id, employee_slug: 'lark', trust_level: 'standard' });
    assert.ok(!result.isError);
    return JSON.parse(result.content[0]!.text).unread_messages.map((message: { id: string }) => message.id);
  };
  assert.deepEqual(await unread(), []);
  const latest = await ws.say(room, maya, 'New');
  assert.deepEqual(await unread(), [latest]);
  assert.deepEqual(await one(sql`SELECT u.name, u.agent_employee_id, m.is_active FROM messages msg JOIN users u ON u.id = msg.user_id
    JOIN org_members m ON m.user_id = u.id AND m.org_id = msg.org_id WHERE msg.id = ${reply}`),
    { name: 'Lark', agent_employee_id: null, is_active: false });
  assert.equal(await resolveAssignee(agent.userId, ws.orgId), null);
  assert.equal((await as(maya, 'POST', '/api/spaces', { name: 'Lark', type: 'dm', user_ids: [agent.userId] })).status, 400);
  assert.equal((await ok(as(maya, 'GET', '/api/members/directory'))).members.some((m: { id: string }) => m.id === agent.userId), false);
});

test('only open assignments and watches move, with the same revision, teams and normalized named viewers', async () => {
  const person = await ws.person('Former'), agent = await ws.agent('Lark tasks', person);
  const team = await ws.team([agent.userId, maya]);
  const viewer = await ws.person('Also named');
  const named = await ws.task(owner, { visibleTo: [] });
  const assigned = await ws.task(maya, { assigneeId: agent.userId, visibleTo: [] });
  const done = await ws.task(maya, { assigneeId: agent.userId });
  await db.execute(sql`UPDATE tasks SET status = 'done' WHERE id = ${done}`);
  await db.execute(sql`UPDATE tasks SET metadata = ${JSON.stringify({ visibility: 'restricted', visible_user_ids: { [maya]: true, [viewer]: true, [agent.userId]: true } })}::jsonb WHERE id = ${named}`);
  await db.execute(sql`UPDATE tasks SET metadata = '{"visibility":"restricted","visible_user_ids":null,"_agent_assignment_revision_id":"existing"}' WHERE id = ${assigned}`);
  for (const id of [named, done]) await db.execute(sql`INSERT INTO task_watchers (id, task_id, user_id) VALUES (${randomUUID()}, ${id}, ${agent.userId})`);
  await db.execute(sql`INSERT INTO task_assignees (id, task_id, user_id) VALUES (${randomUUID()}, ${named}, ${agent.userId})`);
  const live = await takeOverAndResume(person, agent);
  const ids = await one<{ people: string[] }>(sql`SELECT metadata->'visible_user_ids' AS people FROM tasks WHERE id = ${named}`);
  assert.deepEqual(ids.people.sort(), [maya, viewer, agent.userId, live].sort());
  assert.deepEqual(await one(sql`SELECT assignee_id, metadata->'visible_user_ids' AS people, metadata->>'_agent_assignment_revision_id' AS revision FROM tasks WHERE id = ${assigned}`),
    { assignee_id: live, people: [live], revision: 'existing' });
  assert.deepEqual(await one(sql`SELECT assignee_id FROM tasks WHERE id = ${done}`), { assignee_id: agent.userId });
  assert.deepEqual(await rowsOf(sql`SELECT task_id FROM task_watchers WHERE user_id = ${live}`), [{ task_id: named }]);
  assert.deepEqual(await rowsOf(sql`SELECT task_id FROM task_assignees WHERE user_id = ${live}`), [{ task_id: named }]);
  assert.deepEqual(await rowsOf(sql`SELECT team_id FROM team_members WHERE user_id = ${live}`), [{ team_id: team }]);
});

test('project leadership, future restricted tasks, personal events and accounts stay behind', async () => {
  const person = await ws.person('Former'), agent = await ws.agent('Rook', person);
  const task = await ws.task(owner);
  const old = agent.userId, page = randomUUID();
  await db.execute(sql`UPDATE projects SET lead_id = ${old} WHERE id = (SELECT project_id FROM tasks WHERE id = ${task})`);
  await db.execute(sql`INSERT INTO events (id, org_id, user_id, source, event_type, timestamp, metadata)
    VALUES (${randomUUID()}, ${ws.orgId}, ${old}, 'native', 'calendar_event', now(), '{}')`);
  await db.execute(sql`INSERT INTO connected_accounts (id, org_id, user_id, provider, access_token_encrypted)
    VALUES (${randomUUID()}, ${ws.orgId}, ${old}, 'calendar', '')`);
  await db.execute(sql`INSERT INTO wiki_pages (id, org_id, user_id, scope, type, title, slug, content)
    VALUES (${page}, ${ws.orgId}, ${old}, 'space', 'fact', 'Private', ${page}, 'Private')`);
  const live = await takeOverAndResume(person, agent);
  const later = await ws.task(owner, { visibleTo: [] });
  assert.deepEqual(await rowsOf(sql`SELECT id FROM tasks WHERE id = ${later} AND ${visibleTaskSql(live)}`), []);
  assert.deepEqual(await rowsOf(sql`SELECT id FROM connected_accounts WHERE user_id = ${live}`), []);
  assert.deepEqual(await rowsOf(sql`SELECT id FROM events WHERE user_id = ${live}`), []);
  assert.deepEqual(await one(sql`SELECT is_deleted FROM wiki_pages WHERE id = ${page}`), { is_deleted: true });
  await db.execute(sql`UPDATE projects SET lead_id = NULL WHERE lead_id = ${old}`);
});

test('a waiting connected app approval expires together with its run on takeover', async () => {
  const person = await ws.person('Former'), agent = await ws.agent('Rook approvals', person);
  const run = randomUUID(), snapshot = randomUUID(), action = randomUUID();
  await db.execute(sql`INSERT INTO capability_provider_snapshots (id, org_id, provider_kind, provider_instance_id,
    adapter_contract_version, snapshot_digest, safe_snapshot, captured_at)
    VALUES (${snapshot}, ${ws.orgId}, 'mcp', 'connection', 'deft.capability.v1', ${'sha256:' + '1'.repeat(64)}, '{}', now())`);
  await db.execute(sql`INSERT INTO app_runs (id, org_id, contract_version, origin_kind, initiating_actor_type, initiating_actor_id,
    execution_actor_type, execution_actor_id, provider_kind, provider_instance_id, operation_name, provider_snapshot_id,
    state, risk_class, review_requirement, review_scope, retry_class, retention_class, idempotency_key_version,
    idempotency_fingerprint, input_fingerprint_key_version, input_fingerprint, authorization_snapshot, safe_preview,
    root_run_id, input_expires_at, result_expires_at, idempotency_expires_at, attempt_limit)
    VALUES (${run}, ${ws.orgId}, 'deft.app_run.v1', 'core', 'human', ${owner}, 'agent_employee', ${agent.id}, 'mcp', 'connection',
      'review', ${snapshot}, 'pending_approval', 'external_write', 'always', 'per_invocation', 'idempotent_with_key',
      'standard', 'v1', ${'hmac-sha256:' + '1'.repeat(64)}, 'v1', ${'hmac-sha256:' + '2'.repeat(64)}, '{}', '{}', ${run},
      now() + interval '5 minutes', now() + interval '10 minutes', now() + interval '1 day', 1)`);
  await db.execute(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, app_run_id, action, params, approval_tier, approval_status)
    VALUES (${action}, ${ws.orgId}, ${owner}, ${agent.id}, 'app_run', ${run}, 'app_run_invoke', ${JSON.stringify({ run_id: run })}::jsonb, 'full', 'pending')`);
  try {
    await takeOverAndResume(person, agent);
    assert.deepEqual(await one(sql`SELECT approval_status, error FROM agent_actions WHERE id = ${action}`),
      { approval_status: 'expired', error: ASKER_LOST_ACCESS_REASON });
    assert.deepEqual(await one(sql`SELECT state FROM app_runs WHERE id = ${run}`), { state: 'expired' });
  } finally {
    await db.transaction(async tx => {
      await tx.execute(sql`SELECT set_config('deft.app_run_maintenance', 'on', true)`);
      await tx.execute(sql`DELETE FROM agent_actions WHERE org_id = ${ws.orgId} AND id = ${action}`);
      await tx.execute(sql`DELETE FROM app_runs WHERE org_id = ${ws.orgId} AND id = ${run}`);
      await tx.execute(sql`DELETE FROM capability_provider_snapshots WHERE org_id = ${ws.orgId} AND id = ${snapshot}`);
    });
  }
});

test('webhooks waiting in the worker queue cannot appear again after takeover', async () => {
  const person = await ws.person('Former'), agent = await ws.agent('Gale', person);
  const { webhook, hmac_key } = await ok(as(maya, 'POST', '/api/agent-webhooks', { agent_employee_id: agent.id }));
  const fired = await outside.request(`/hooks/${webhook.slug}`, {
    method: 'POST', body: '{}', headers: { 'x-deft-webhook-signature': `sha256=${createHmac('sha256', hmac_key).update('{}').digest('hex')}` },
  });
  assert.equal(fired.status, 200);
  assert.equal((await fired.json() as { accepted: boolean }).accepted, true);
  const lease = randomUUID();
  const job = await one<{ id: string; data: Record<string, unknown> }>(sql`UPDATE job_queue SET status = 'running', lock_token = ${lease}
    WHERE org_id = ${ws.orgId} AND name = 'employee-trigger' AND data->>'employee_id' = ${agent.id} RETURNING id, data`);
  const other = randomUUID();
  await db.execute(sql`INSERT INTO job_queue (id, org_id, queue, name, data)
    VALUES (${other}, ${ws.orgId}, 'agent-jobs', 'employee-trigger', ${JSON.stringify(job.data)}::jsonb)`);
  await takeOverAndResume(person, agent);
  const statuses = await rowsOf(sql`SELECT status, lock_token FROM job_queue WHERE id IN (${job.id}, ${other})`);
  assert.deepEqual(statuses, Array(2).fill({ status: 'completed', lock_token: null }));
  await handleEmployeeTrigger({ ...job, attempts: 1, name: 'employee-trigger', orgId: ws.orgId, lockToken: lease });
  assert.deepEqual(await rowsOf(sql`SELECT id FROM agent_actions WHERE agent_employee_id = ${agent.id} AND approval_status = 'pending'`), []);
});
