/**
 * Every member's own Claude and Codex (lib/personal-agents.ts), through the
 * routes people and agents use.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/personal-agents-db.test.ts
 */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { setEmbedConfig } from '../src/lib/embed.js';
import { renamePersonalAgents } from '../src/lib/personal-agents.js';
import { agentChannelRoutes } from '../src/routes/agent-channel.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { agentRoutes } from '../src/routes/agent.js';
import { mcpServerV1Routes } from '../src/routes/mcp-server-v1.js';
import { memberRoutes } from '../src/routes/members.js';
import { messageRoutes } from '../src/routes/messages.js';
import { orgRoutes } from '../src/routes/org.js';
import { personalAgentRoutes } from '../src/routes/personal-agents.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { taskSignOffRoutes } from '../src/routes/task-sign-offs.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { taskRoutes } from '../src/routes/tasks.js';

const options = { skip: !safeTestDatabaseUrl() };
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
type Reply = { status: number; body: any };
type Own = { id: string; userId: string; slug: string; name: string; mcp: string; channel: string };

let ws: Workspace;
let owner: string, admin: string, mei: string, bob: string, guest: string, general: string;

const app = new Hono();
app.route('/mcp', mcpServerV1Routes);
app.route('/channel', agentChannelRoutes);
app.use('/web/*', async (c, next) => {
  const id = c.req.header('x-user')!, orgId = c.req.header('x-org')!;
  const [row] = (await ws.run(sql`SELECT role FROM org_members WHERE org_id = ${orgId} AND user_id = ${id}`)).rows as Array<{ role: string }>;
  c.set('user' as never, { id, org_id: orgId, role: row?.role ?? 'member' } as never);
  await next();
});
app.route('/web/personal', personalAgentRoutes);
app.route('/web/agents', agentEmployeeRoutes);
app.route('/web/agent', agentRoutes);
app.route('/web/spaces', spaceRoutes);
app.route('/web/messages', messageRoutes);
app.route('/web/members', memberRoutes);
app.route('/web/org', orgRoutes);
app.use('/api/tasks/*', authMiddleware);
app.route('/api/tasks', taskSignOffRoutes);
app.route('/web/tasks', taskRoutes);

async function web(user: string, method: string, path: string, body?: unknown, orgId = ws.orgId): Promise<Reply> {
  const response = await app.request(`/web${path}`, {
    method, headers: { 'content-type': 'application/json', 'x-user': user, 'x-org': orgId }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function mcp(key: string, method: string, params: object = {}, event?: string): Promise<Reply> {
  const response = await app.request('/mcp', {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(event ? { 'x-deft-channel-event': event } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: response.status, body: await response.json() };
}
async function tool(agent: Own, name: string, args: object = {}, event?: string): Promise<{ error: boolean; text: string }> {
  const { status, body } = await mcp(agent.mcp, 'tools/call', { name, arguments: args }, event);
  assert.ok(body.result, `${name}: ${status} ${JSON.stringify(body)}`);
  return { error: body.result.isError === true, text: body.result.content[0].text };
}
/** 200: the key was accepted (the empty request itself is not). */
const channelStatus = async (agent: Own) => {
  const { status } = await app.request('/channel/connect', { headers: { authorization: `Bearer ${agent.channel}` } });
  return status === 400 ? 200 : status;
};

async function connect(user: string, program: 'claude' | 'codex' = 'claude'): Promise<Own> {
  const made = await web(user, 'POST', '/personal', { program });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const { agent, keys } = made.body;
  return { id: agent.id, userId: agent.user_id, slug: agent.slug, name: agent.name, ...keys };
}
const rows = async (query: ReturnType<typeof sql>) => (await ws.run(query)).rows as any[];
const seats = async (userId: string) => (await rows(sql`SELECT space_id FROM space_members WHERE user_id = ${userId}`)).map((row) => row.space_id);
const dmOf = async (agent: Own) => (await rows(sql`SELECT s.id FROM spaces s JOIN space_members m ON m.space_id = s.id WHERE m.user_id = ${agent.userId} AND s.type = 'dm'`))[0].id as string;
/** A question of `asker` in `spaceId` that the agent has in hand. */
async function ask(agent: Own, spaceId: string, asker: string, status = 'delivered'): Promise<string> {
  const id = randomUUID(), message = await ws.say(spaceId, asker);
  const claimed = status === 'delivered';
  await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, payload, idempotency_key, status,
      claim_owner, claim_token, claimed_at, lease_expires_at, delivered_at)
    VALUES (${id}, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${spaceId}, ${asker}, '{"author_role":"member"}', ${`q-${id}`}, ${status},
      ${claimed ? 'w' : null}, ${claimed ? randomUUID() : null}, ${claimed ? sql`now()` : null}, ${claimed ? sql`now() + interval '5 minutes'` : null}, ${claimed ? sql`now()` : null})`);
  return id;
}
const finish = (agent: Own) => ws.run(sql`UPDATE agent_channel_events SET status = 'completed', completed_at = now() WHERE agent_employee_id = ${agent.id}`);

beforeEach(async () => {
  ws = await createAgentAccessWorkspace('Own agents');
  owner = await ws.person('Olga Owner', 'owner');
  admin = await ws.person('Abel Admin', 'admin');
  mei = await ws.person('Mei Lin');
  bob = await ws.person('Bob Stone');
  guest = await ws.person('Gus Guest', 'guest');
  general = await ws.room('public', [owner, admin, mei, bob]);
});
afterEach(async () => {
  // Not Defty's account: every workspace shares it.
  const made = await rows(sql`SELECT user_id FROM agent_employees WHERE org_id = ${ws.orgId} AND slug <> 'defty-system'`);
  await ws.run(sql`DELETE FROM agent_employee_skills WHERE agent_employee_id IN (SELECT id FROM agent_employees WHERE org_id = ${ws.orgId})`);
  await ws.drop();
  for (const { user_id } of made) await ws.run(sql`DELETE FROM users WHERE id = ${user_id}`);
});

test('an active member, admin and owner connect their own; a guest, a deactivated person and someone from elsewhere do not', options, async () => {
  for (const person of [owner, admin, mei]) await connect(person);
  assert.deepEqual([(await web(guest, 'POST', '/personal', { program: 'claude' })).status, (await web(guest, 'GET', '/personal')).body.can_connect], [403, false]);
  await ws.run(sql`UPDATE org_members SET is_active = false WHERE user_id = ${bob} AND org_id = ${ws.orgId}`);
  assert.equal((await web(bob, 'POST', '/personal', { program: 'claude' })).status, 403);
  assert.equal((await web(bob, 'GET', '/personal')).status, 403);
  const other = await createAgentAccessWorkspace('Elsewhere');
  try {
    const stranger = await other.person('Sue');
    assert.equal((await web(stranger, 'POST', '/personal', { program: 'claude' })).status, 403);
  } finally { await other.drop(); }
});

test('the member chooses only the program; everything else is fixed', options, async () => {
  for (const body of [{}, { program: 'gemini' }, { program: 'claude', trust_level: 'autonomous' }, { program: 'claude', name: 'Boss' }, null]) {
    assert.equal((await web(mei, 'POST', '/personal', body)).status, 400, JSON.stringify(body));
  }
  const agent = await connect(mei);
  const [row] = await rows(sql`SELECT * FROM agent_employees WHERE id = ${agent.id}`);
  assert.deepEqual([row.trust_level, row.max_daily_actions, row.runtime_kind, row.mcp_connection_ids, row.disabled_tools, row.space_ids, row.heartbeat_enabled, row.created_by],
    ['conservative', 50, 'claude_code', null, null, null, false, mei]);
  assert.deepEqual([row.name, agent.slug, row.heartbeat_overrides.personal_agent], ['Claude (Mei)', 'claude-mei', 'claude']);
  const [token] = await rows(sql`SELECT scopes FROM mcp_tokens WHERE agent_employee_id = ${agent.id} AND revoked_at IS NULL`);
  assert.deepEqual([...token.scopes].sort(), ['read:workspace', 'write:workspace']);
  // It sits in one room: the direct message with its owner, not the public ones.
  const [dm] = await seats(agent.userId);
  assert.equal((await seats(agent.userId)).length, 1);
  assert.deepEqual((await rows(sql`SELECT user_id FROM space_members WHERE space_id = ${dm}`)).map((r) => r.user_id).sort(), [mei, agent.userId].sort());
});

test('one of each program, also when two requests arrive at once', options, async () => {
  const answers = await Promise.all([1, 2, 3].map(() => web(mei, 'POST', '/personal', { program: 'claude' })));
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [201, 409, 409]);
  assert.equal(answers.find((answer) => answer.status === 409)!.body.code, 'ALREADY_CONNECTED');
  await connect(mei, 'codex');
  assert.equal((await rows(sql`SELECT 1 FROM agent_employees WHERE org_id = ${ws.orgId} AND created_by = ${mei}`)).length, 2);
});

test('a client cannot mark an agent as personal', options, async () => {
  const made = await web(admin, 'POST', '/agents', {
    name: 'Helper', role: 'custom', system_prompt: 'x', runtime_kind: 'claude_code', heartbeat_overrides: { personal_agent: 'claude' }, personal_agent: 'claude',
  });
  assert.equal(made.status, 201);
  const [row] = await rows(sql`SELECT heartbeat_overrides, user_id FROM agent_employees WHERE id = ${made.body.employee.id}`);
  assert.equal('personal_agent' in row.heartbeat_overrides, false);
  assert.deepEqual(await seats(row.user_id), [general], 'the usual way still joins the public rooms');
  assert.equal((await web(mei, 'POST', '/agents', { name: 'Mine', role: 'custom', system_prompt: 'x' })).status, 403);
});

test('others see whose it is and how it is doing, never its content or keys', options, async () => {
  const agent = await connect(mei);
  for (const viewer of [owner, admin]) {
    const { status, body } = await web(viewer, 'GET', `/agents/${agent.id}`);
    assert.equal(status, 200);
    assert.equal(body.access_profile.owner_name, 'Mei Lin');
    assert.equal(body.personal_agent, 'claude');
    assert.equal(body.daily_action_count, 0);
    for (const field of ['system_prompt', 'heartbeat_overrides', 'connection_notes', 'expertise_description', 'mcp_token_hash']) assert.equal(field in body, false, field);
    const listed = (await web(viewer, 'GET', '/agents?expand=stats')).body.find((row: any) => row.id === agent.id);
    assert.equal(listed.max_daily_actions, 50);
    for (const field of ['system_prompt', 'heartbeat_overrides', 'pending_action_count', 'recent_turn_count_24h']) assert.equal(field in listed, false, field);
    for (const page of ['turns', 'heartbeats', 'activity', 'developer', 'certification', 'turns/x/receipt']) {
      assert.equal((await web(viewer, 'GET', `/agents/${agent.id}/${page}`)).status, 403, page);
    }
    assert.deepEqual((await web(viewer, 'GET', '/personal')).body.agents, []);
    assert.equal((await web(viewer, 'POST', `/personal/${agent.id}/setup-code`)).status, 403);
  }
  const forBob = (await web(bob, 'GET', `/agents/${agent.id}`)).body;
  assert.deepEqual([forBob.name, 'daily_action_count' in forBob], ['Claude (Mei)', false]);
  const [mine] = (await web(mei, 'GET', '/personal')).body.agents;
  assert.deepEqual([mine.id, mine.program, 'keys' in mine], [agent.id, 'claude', false]);
});

test('a person’s connected assistant is told of somebody’s own agent what its page shows', options, async () => {
  const { humanAgentEmployeeGet, humanAgentEmployeeList } = await import('../src/lib/mcp-tools/human/domains/agents.js');
  const agent = await connect(mei), shared = await ws.agent('Helper', owner, { preset: 'workspace' });
  await ws.run(sql`UPDATE agent_employees SET expertise_description = 'What it is for' WHERE id IN (${agent.id}, ${shared.id})`);
  const told = async (user: string, role: 'owner' | 'admin' | 'member', id: string) => {
    const ctx = { org_id: ws.orgId, user_id: user, role, scopes: ['read:workspace'] };
    const one = JSON.parse((await humanAgentEmployeeGet({ employee_id: id }, ctx)).content[0]!.text);
    const listed = JSON.parse((await humanAgentEmployeeList({}, ctx)).content[0]!.text).find((row: any) => row.id === id);
    for (const row of [one, listed]) {
      assert.deepEqual([row.id, row.url], [id, `/settings/agent-employees/${id}`]);
      for (const field of ['personal_agent', 'owner_user_id', 'access_profile', 'canUse']) assert.equal(field in row, false, field);
    }
    return { one, listed };
  };
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [bob, 'member']] as const) {
    const page = (await web(user, 'GET', `/agents/${agent.id}`)).body;
    const { one, listed } = await told(user, role, agent.id);
    assert.deepEqual(Object.keys({ ...one, ...listed }).filter((field) => field !== 'url' && !(field in page)), [], role);
    assert.equal((await told(user, role, shared.id)).one.expertise_description, 'What it is for', 'a shared one as before');
  }
  const { one, listed } = await told(mei, 'member', agent.id);
  assert.equal(one.expertise_description, 'What it is for');
  for (const field of ['certification_status', 'last_work_outcome_at']) assert.ok(field in one && field in listed, field);
  // It stays Mei's while personal agents are off, as on its page.
  assert.equal((await web(owner, 'PUT', '/personal/setting', { enabled: false })).status, 200);
  const page = (await web(mei, 'GET', `/agents/${agent.id}`)).body, off = await told(mei, 'member', agent.id);
  assert.deepEqual([page.expertise_description, off.one.expertise_description], ['What it is for', 'What it is for']);
  assert.deepEqual(Object.keys({ ...off.one, ...off.listed }).filter((field) => field !== 'url' && !(field in page)), []);
  assert.equal('expertise_description' in (await told(admin, 'admin', agent.id)).one, false);
});

test('nobody changes its settings or opens it to others, its owner and the workspace owner included', options, async () => {
  const agent = await connect(mei), ownersOwn = await connect(owner);
  for (const [actor, id] of [[owner, agent.id], [admin, agent.id], [mei, agent.id], [owner, ownersOwn.id]] as const) {
    for (const [method, path, body] of [
      ['PUT', 'access-preset', { access_policy: { preset: 'workspace' } }], ['PUT', '', { runtime_kind: 'custom_mcp' }], ['PUT', '', { space_ids: [general] }],
      ['PATCH', '', { trust_level: 'autonomous' }], ['PATCH', '', { max_daily_actions: 500 }], ['PATCH', 'document-access', { read: true, write: true }],
      ['POST', 'clone', {}], ['POST', 'regenerate-token', {}], ['POST', 'regenerate-channel-token', {}], ['POST', 'save-as-template', {}], ['POST', 'take-over', {}],
    ] as const) {
      const { status } = await web(actor, method, `/agents/${id}${path ? `/${path}` : ''}`, body);
      assert.equal(status, 403, `${method} ${path}`);
    }
  }
  // The write behind every such route refuses too.
  const { manageAgent } = await import('../src/lib/agent-management.js');
  for (const changes of [undefined, {}, { webhook: true }, { is_active: false, trust_level: 'autonomous' }, { takeOver: true }]) {
    for (const actor of [owner, mei]) {
      const answer = await manageAgent({ userId: actor, orgId: ws.orgId, memberAccess: 'creator', changes }, agent.id, async () => true);
      assert.equal(answer.ok, false, JSON.stringify(changes));
    }
  }
  const [row] = await rows(sql`SELECT trust_level, max_daily_actions, runtime_kind FROM agent_employees WHERE id = ${agent.id}`);
  assert.deepEqual(row, { trust_level: 'conservative', max_daily_actions: 50, runtime_kind: 'claude_code' });
});

test('its owner pauses, resumes, renews and deletes it; an admin pauses, resumes and deletes it; nobody else', options, async () => {
  const agent = await connect(mei);
  for (const other of [bob, guest]) for (const act of ['pause', 'resume']) assert.equal((await web(other, 'POST', `/agents/${agent.id}/${act}`)).status, 403);
  assert.equal((await web(bob, 'DELETE', `/agents/${agent.id}`)).status, 403);

  assert.equal((await web(mei, 'POST', `/agents/${agent.id}/pause`)).status, 200);
  assert.equal((await mcp(agent.mcp, 'ping')).status, 403);
  assert.equal((await web(mei, 'POST', `/agents/${agent.id}/resume`)).status, 200);
  assert.equal((await mcp(agent.mcp, 'ping')).status, 200);

  const renewed = await web(mei, 'POST', `/personal/${agent.id}/setup-code`);
  assert.equal(renewed.status, 200);
  assert.deepEqual([(await mcp(agent.mcp, 'ping')).status, await channelStatus(agent)], [401, 401]);
  Object.assign(agent, renewed.body.keys);
  assert.deepEqual([(await mcp(agent.mcp, 'ping')).status, await channelStatus(agent)], [200, 200]);

  assert.equal((await web(admin, 'POST', `/agents/${agent.id}/pause`)).status, 200);
  assert.equal((await web(mei, 'POST', `/agents/${agent.id}/resume`)).status, 403, 'an admin’s pause holds');
  assert.equal((await web(mei, 'DELETE', `/agents/${agent.id}`)).status, 403, 'nor is it replaced');
  assert.equal((await web(mei, 'GET', '/personal')).body.agents[0].paused_by_admin, true);
  assert.equal((await web(admin, 'POST', `/agents/${agent.id}/resume`)).status, 200);
  assert.equal((await mcp(agent.mcp, 'ping')).status, 200);

  const unused = await dmOf(agent);
  assert.equal((await web(mei, 'DELETE', `/agents/${agent.id}`)).status, 200);
  assert.equal((await rows(sql`SELECT is_archived FROM spaces WHERE id = ${unused}`))[0].is_archived, true, 'an empty direct message goes with it');
  assert.equal((await mcp(agent.mcp, 'ping')).status, 401);
  const next = await connect(mei);
  const used = await dmOf(next);
  await ws.say(used, mei);
  assert.equal((await web(admin, 'DELETE', `/agents/${next.id}`)).status, 200);
  assert.equal((await rows(sql`SELECT is_archived FROM spaces WHERE id = ${used}`))[0].is_archived, false);
});

test('off stops every way in and what waits; on again needs no new setup and resumes no pause', options, async () => {
  const agent = await connect(mei), paused = await connect(bob);
  await web(admin, 'POST', `/agents/${paused.id}/pause`);
  const waiting = await ask(agent, await dmOf(agent), mei, 'pending');
  const action = randomUUID();
  await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, approval_tier, approval_status, source)
    VALUES (${action}, ${ws.orgId}, ${agent.userId}, ${agent.id}, 'task_create', '{"title":"x"}', 'quick', 'pending', 'mcp')`);

  for (const person of [mei, bob, guest]) assert.equal((await web(person, 'PUT', '/personal/setting', { enabled: false })).status, 403);
  assert.equal((await web(admin, 'PUT', '/personal/setting', { enabled: 'no' })).status, 400);
  assert.equal((await web(admin, 'PUT', '/personal/setting', { enabled: false })).status, 200);

  assert.deepEqual([(await mcp(agent.mcp, 'ping')).status, (await mcp(agent.mcp, 'tools/list')).status, await channelStatus(agent)], [403, 403, 403]);
  assert.equal((await rows(sql`SELECT status FROM agent_channel_events WHERE id = ${waiting}`))[0].status, 'cancelled');
  assert.notEqual((await rows(sql`SELECT approval_status FROM agent_actions WHERE id = ${action}`))[0].approval_status, 'pending');
  assert.equal((await web(guest, 'POST', '/personal', { program: 'codex' })).status, 403);
  assert.equal((await web(mei, 'POST', '/personal', { program: 'codex' })).body.code, 'PERSONAL_AGENTS_OFF');
  const refused = await web(mei, 'POST', `/messages/${await dmOf(agent)}`, { content: `<@${agent.userId}|Claude> hello` });
  assert.equal(refused.body.agent_access_notice, 'Claude (Mei) won’t respond. Personal agents are off in this workspace.');
  assert.equal((await rows(sql`SELECT 1 FROM job_queue WHERE org_id = ${ws.orgId} AND name = 'agent-employee-message' AND status = 'pending'`)).length, 0);

  // Other settings are written back whole; the switch stays.
  await setEmbedConfig(ws.orgId, { provider: 'off' });
  assert.equal((await web(admin, 'PUT', '/org/ai-config', { ollama_url: '', transcription: { provider: 'openai' } })).status, 200);
  const [org] = await rows(sql`SELECT ai_config FROM orgs WHERE id = ${ws.orgId}`);
  assert.deepEqual([org.ai_config.personal_agents, org.ai_config.transcription.provider], [false, 'openai']);

  assert.equal((await web(owner, 'PUT', '/personal/setting', { enabled: true })).status, 200);
  assert.deepEqual([(await mcp(agent.mcp, 'ping')).status, await channelStatus(agent)], [200, 200]);
  assert.equal((await mcp(paused.mcp, 'ping')).status, 403);
  for (const unreadable of ['[]', '{"personal_agents":"yes"}']) {
    await ws.run(sql`UPDATE orgs SET ai_config = ${unreadable}::jsonb WHERE id = ${ws.orgId}`);
    assert.equal((await mcp(agent.mcp, 'ping')).status, 403, unreadable);
    await setEmbedConfig(ws.orgId, { provider: 'off' });
    assert.equal((await mcp(agent.mcp, 'ping')).status, 403, `${unreadable} after another setting`);
  }
});

/** A question, a proposal that came from no question, and a delivery no worker has taken yet. */
async function leaveWork(agent: Own, asker: string) {
  const event = await ask(agent, await dmOf(agent), asker, 'pending'), action = randomUUID(), job = randomUUID();
  await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, approval_tier, approval_status, source)
    VALUES (${action}, ${ws.orgId}, ${agent.userId}, ${agent.id}, 'task_create', '{"title":"x"}', 'quick', 'pending', 'mcp')`);
  await ws.run(sql`INSERT INTO job_queue (id, org_id, queue, name, data, status, run_at) VALUES (${job}, ${ws.orgId}, 'agent-jobs', 'agent-employee-message',
    ${JSON.stringify({ employeeId: agent.id, orgId: ws.orgId, messageId: 'none' })}::jsonb, 'pending', now() + interval '1 hour')`);
  return { event, action, job };
}
const stateOf = async ({ event, action, job }: Awaited<ReturnType<typeof leaveWork>>) => [
  (await rows(sql`SELECT status FROM agent_channel_events WHERE id = ${event}`))[0].status, (await rows(sql`SELECT approval_status FROM agent_actions WHERE id = ${action}`))[0].approval_status,
  (await rows(sql`SELECT status FROM job_queue WHERE id = ${job}`))[0].status,
];

test('from the switch alone nothing gets in, and the sweep cancels what an interruption left', options, async () => {
  const { switchPersonalAgentsOff } = await import('../src/lib/personal-agents.js');
  const { sweepStoppedAgentWork } = await import('../src/lib/agent-stopped-work.js');
  const agent = await connect(mei), dm = await dmOf(agent), work = await leaveWork(agent, mei);
  const shared = await ws.agent('Helper', owner, { preset: 'workspace' }), sharedAction = randomUUID();
  await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, approval_tier, approval_status, source)
    VALUES (${sharedAction}, ${ws.orgId}, ${shared.userId}, ${shared.id}, 'task_create', '{"title":"x"}', 'quick', 'pending', 'mcp')`);
  assert.equal(await switchPersonalAgentsOff(ws.orgId, mei), false);
  assert.equal(await switchPersonalAgentsOff(ws.orgId, owner), true);
  // As if the server had stopped here.
  assert.deepEqual(await stateOf(work), ['pending', 'pending', 'pending']);
  assert.deepEqual([(await mcp(agent.mcp, 'ping')).status, (await mcp(agent.mcp, 'tools/call', { name: 'send_message', arguments: { target: { space_id: dm }, content: 'x' } })).status, await channelStatus(agent)], [403, 403, 403]);
  assert.notEqual((await web(mei, 'POST', `/agent/actions/${work.action}/approve`, {})).body.status, 'approved');
  assert.equal((await rows(sql`SELECT 1 FROM tasks WHERE org_id = ${ws.orgId}`)).length, 0);
  const { resolveAgentEmployeeMessageTargets } = await import('../src/lib/dispatch-agent-message.js');
  const targets = await resolveAgentEmployeeMessageTargets({ orgId: ws.orgId, spaceId: dm, actorUserId: mei, content: `<@${agent.userId}|Claude> hi` } as never);
  assert.deepEqual(targets.employeeIds, []);
  assert.equal((await web(mei, 'POST', `/personal/${agent.id}/setup-code`)).status, 403);
  assert.equal((await rows(sql`SELECT 1 FROM job_queue WHERE org_id = ${ws.orgId} AND name = 'stopped-agent-work-sweep' AND status = 'pending'`)).length, 1);

  await sweepStoppedAgentWork();
  const after = await stateOf(work);
  assert.deepEqual([after[0], after[2]], ['cancelled', 'completed']);
  assert.notEqual(after[1], 'pending');
  assert.equal((await rows(sql`SELECT approval_status FROM agent_actions WHERE id = ${sharedAction}`))[0].approval_status, 'pending', 'a shared agent keeps its work');
});

/** Off by the switch alone, as when the server stopped before it cancelled anything. */
async function offWithWork(count = 1) {
  const { switchPersonalAgentsOff } = await import('../src/lib/personal-agents.js');
  const agent = await connect(mei), work = [];
  for (let n = 0; n < count; n += 1) work.push(await leaveWork(agent, mei));
  assert.equal(await switchPersonalAgentsOff(ws.orgId, owner), true);
  return { agent, work };
}
const enabled = async () => (await web(mei, 'GET', '/personal')).body.enabled;
const ended = async (work: Awaited<ReturnType<typeof leaveWork>>) => {
  const [event, action, job] = await stateOf(work);
  return event === 'cancelled' && action !== 'pending' && job === 'completed';
};

test('on again first cancels what an interrupted off left', options, async () => {
  const { agent, work } = await offWithWork();
  for (const person of [mei, bob, guest]) assert.equal((await web(person, 'PUT', '/personal/setting', { enabled: true })).status, 403);
  assert.deepEqual(await stateOf(work[0]!), ['pending', 'pending', 'pending'], 'nobody else starts the cancelling');
  assert.equal((await web(admin, 'PUT', '/personal/setting', { enabled: true })).status, 200);
  assert.deepEqual([await enabled(), await ended(work[0]!)], [true, true]);
  assert.equal((await mcp(agent.mcp, 'ping')).status, 200);
});

test('when the cancelling fails they stay off, and the admin is asked to try again', options, async () => {
  const { work } = await offWithWork();
  const name = `keep_${randomUUID().replaceAll('-', '')}`;
  await ws.run(sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.org_id = '${ws.orgId}' THEN RAISE EXCEPTION 'no'; END IF; RETURN NEW; END $$`));
  await ws.run(sql.raw(`CREATE TRIGGER ${name} BEFORE UPDATE ON agent_channel_events FOR EACH ROW EXECUTE FUNCTION ${name}()`));
  try {
    const refused = await web(admin, 'PUT', '/personal/setting', { enabled: true });
    assert.deepEqual([refused.status, refused.body], [503, { error: 'Personal agents are still off: their old requests could not all be cancelled. Try again.', code: 'TRY_AGAIN' }]);
    assert.deepEqual([await enabled(), (await stateOf(work[0]!))[0]], [false, 'pending']);
  } finally {
    await ws.run(sql.raw(`DROP TRIGGER ${name} ON agent_channel_events`));
    await ws.run(sql.raw(`DROP FUNCTION ${name}()`));
  }
  assert.equal((await web(admin, 'PUT', '/personal/setting', { enabled: true })).status, 200);
  assert.deepEqual([await enabled(), await ended(work[0]!)], [true, true]);
});

test('on again cancels more waiting work than one call takes', options, async () => {
  const { agent, work } = await offWithWork();
  const dm = await dmOf(agent), message = await ws.say(dm, mei);
  // 20 batches of 500 are one call.
  await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, payload, idempotency_key, status)
    SELECT gen_random_uuid()::text, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${dm}, ${mei}, '{}', 'many-' || n || ${ws.orgId}, 'pending' FROM generate_series(1, 10600) n`);
  // As Postgres does by itself when a table has grown.
  await ws.run(sql`ANALYZE agent_channel_events`);
  assert.equal((await web(admin, 'PUT', '/personal/setting', { enabled: true })).status, 200);
  assert.deepEqual([await enabled(), await ended(work[0]!)], [true, true]);
  assert.equal((await rows(sql`SELECT count(*)::int AS n FROM agent_channel_events WHERE agent_employee_id = ${agent.id} AND status = 'pending'`))[0].n, 0);
});

test('on while they are on changes nothing and cancels nothing', options, async () => {
  const agent = await connect(mei), work = await leaveWork(agent, mei);
  const before = await rows(sql`SELECT ai_config, updated_at FROM orgs WHERE id = ${ws.orgId}`);
  assert.equal((await web(admin, 'PUT', '/personal/setting', { enabled: true })).status, 200);
  assert.deepEqual(await stateOf(work), ['pending', 'pending', 'pending']);
  assert.deepEqual(await rows(sql`SELECT ai_config, updated_at FROM orgs WHERE id = ${ws.orgId}`), before);
  assert.equal((await rows(sql`SELECT 1 FROM audit_log WHERE org_id = ${ws.orgId} AND action = 'org.personal_agents'`)).length, 0);
});

/** A connection of its own, for a lock that is held while a request runs. */
async function holding(statement: string, values: unknown[], run: (release: () => Promise<unknown>) => Promise<void>) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: safeTestDatabaseUrl()! });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(statement, values);
    await run(() => client.query('COMMIT'));
  } finally { await client.end(); }
}
const pressOn = (person: string) => web(person, 'PUT', '/personal/setting', { enabled: true });
const presses = async () => (await rows(sql`SELECT after_state -> 'personal_agents' AS on FROM audit_log WHERE org_id = ${ws.orgId} AND action = 'org.personal_agents' ORDER BY created_at`)).map((row) => row.on);
const SWITCHED_OFF = { error: 'Personal agents were switched off meanwhile, so they stay off.', code: 'SWITCHED_OFF' };

test('off while on still cancels old work: off stays, and the next on turns them on', options, async () => {
  const { work } = await offWithWork();
  await holding('SELECT 1 FROM agent_channel_events WHERE id = $1 FOR UPDATE', [work[0]!.event], async (release) => {
    let answered = false;
    const first = pressOn(admin).finally(() => { answered = true; });
    // It has begun, and its cancelling waits for the question.
    for (let n = 0; (await rows(sql`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database() AND a.query LIKE '%agent_channel_events%'`)).length === 0; n += 1) {
      assert.ok(n < 200 && !answered, 'the first request waits');
      await new Promise((again) => { setTimeout(again, 25); });
    }
    const { switchPersonalAgentsOff } = await import('../src/lib/personal-agents.js');
    assert.equal(await switchPersonalAgentsOff(ws.orgId, owner), true);
    assert.equal(answered, false);
    await release();
    const beaten = await first;
    assert.deepEqual([beaten.status, beaten.body], [409, SWITCHED_OFF]);
  });
  assert.deepEqual([await enabled(), await presses()], [false, [false, false]]);
  // An off from before it began does not count. Two at once turn them on once.
  assert.deepEqual((await Promise.all([pressOn(admin), pressOn(owner)])).map((answer) => answer.status), [200, 200]);
  assert.deepEqual([await enabled(), await ended(work[0]!), await presses()], [true, true, [false, false, true]]);
});

/** While `run` runs, the clock is `ms` ahead from the first statement that `when` picks. */
async function clockAheadFrom(when: (statement: string) => boolean, ms: number, run: () => Promise<unknown>) {
  const { default: pg } = await import('pg');
  const [query, now] = [pg.Client.prototype.query, Date.now];
  let ahead = 0;
  Date.now = () => now() + ahead;
  pg.Client.prototype.query = function (this: object, ...args: unknown[]) {
    if (when(String((args[0] as { text?: string })?.text ?? args[0]).toLowerCase())) ahead = ms;
    return (query as (...all: unknown[]) => unknown).apply(this, args);
  } as never;
  try { await run(); } finally { pg.Client.prototype.query = query; Date.now = now; }
}
const UNFINISHED = { error: 'Personal agents are still off: their old requests could not all be cancelled. Try again.', code: 'TRY_AGAIN' };

test('on gives up after 20 seconds between two batches, and the next press goes on from there', options, async () => {
  const { agent, work } = await offWithWork();
  const dm = await dmOf(agent), message = await ws.say(dm, mei);
  await ws.run(sql`INSERT INTO agent_channel_events (id, org_id, agent_employee_id, kind, source_kind, source_id, space_id, actor_user_id, payload, idempotency_key, status)
    SELECT gen_random_uuid()::text, ${ws.orgId}, ${agent.id}, 'message.created', 'message', ${message}, ${dm}, ${mei}, '{}', 'some-' || n || ${ws.orgId}, 'pending' FROM generate_series(1, 1400) n`);
  const left = async () => (await rows(sql`SELECT count(*)::int AS n FROM agent_channel_events WHERE agent_employee_id = ${agent.id} AND status = 'pending'`))[0].n;
  await clockAheadFrom((statement) => statement.includes('update "agent_channel_events"'), 20_000, async () => {
    const first = await pressOn(admin);
    assert.deepEqual([first.status, first.body], [503, UNFINISHED]);
  });
  assert.deepEqual([await enabled(), await left()], [false, 901], 'one batch of 500 is done');
  assert.equal((await pressOn(admin)).status, 200);
  assert.deepEqual([await enabled(), await left(), await ended(work[0]!)], [true, 0, true]);
});

test('on does not wait longer than that for something another request holds', options, async () => {
  const { work } = await offWithWork();
  for (const [statement, value] of [
    ['SELECT 1 FROM agent_channel_events WHERE id = $1 FOR UPDATE', work[0]!.event],
    ['SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))', `personal-agent-work:${ws.orgId}`],
    ['SELECT 1 FROM orgs WHERE id = $1 FOR UPDATE', ws.orgId],
  ] as const) {
    await holding(statement, [value], async (release) => {
      await clockAheadFrom((text) => text.includes('count(*)') && text.includes('audit_log'), 19_500, async () => {
        const kept = await Promise.race([pressOn(admin), new Promise<null>((late) => { setTimeout(late, 8_000, null); })]);
        await release();
        assert.deepEqual([kept?.status, kept?.body], [503, UNFINISHED], statement);
      });
    });
    assert.equal(await enabled(), false);
  }
  assert.equal((await pressOn(admin)).status, 200);
});

test('no wait on the way to on is given more than what is left of the 20 seconds', options, async () => {
  await offWithWork();
  const { default: pg } = await import('pg');
  const [query, now] = [pg.Client.prototype.query, Date.now];
  let ahead = 0, waits = 0;
  const allowed = new Map<object, number>(), tooLong: string[] = [];
  Date.now = () => now() + ahead;
  const until = now() + 20_000;
  pg.Client.prototype.query = function (this: object, ...args: unknown[]) {
    const said = args[0] as { text?: string; values?: unknown[] } | string;
    const text = (typeof said === 'string' ? said : said?.text ?? '').toLowerCase();
    if (text === 'begin') allowed.delete(this);
    if (text.includes("'lock_timeout'")) allowed.set(this, Number(((args[1] as unknown[] | undefined) ?? (said as { values?: unknown[] }).values)![0]));
    // Each wait takes two seconds, or as long as it may.
    if (allowed.has(this) && /pg_advisory_xact_lock|\bfor (no key )?update|\bfor share|^update "agent_actions"/.test(text)) {
      waits += 1;
      const left = Math.max(1, until - Date.now());
      if (allowed.get(this)! > left + 500) tooLong.push(`${allowed.get(this)} of ${Math.round(left)} ms: ${text.slice(0, 80)}`);
      ahead += Math.min(2_000, allowed.get(this)!);
    }
    return (query as (...all: unknown[]) => unknown).apply(this, args);
  } as never;
  try { await pressOn(admin); } finally { pg.Client.prototype.query = query; Date.now = now; }
  assert.ok(waits > 8, `${waits} waits`);
  assert.deepEqual(tooLong, []);
  assert.ok(ahead <= 20_100, `${ahead} ms of waiting`);
  assert.equal((await pressOn(admin)).status, 200);
});

test('two admins and a sweep at the same moment leave nothing old and nothing stuck, 20 times', options, async () => {
  const { switchPersonalAgentsOff } = await import('../src/lib/personal-agents.js');
  const { sweepStoppedAgentWork } = await import('../src/lib/agent-stopped-work.js');
  const agent = await connect(mei);
  for (let round = 0; round < 20; round += 1) {
    const old = [await leaveWork(agent, mei), await leaveWork(agent, mei)];
    assert.equal(await switchPersonalAgentsOff(ws.orgId, owner), true);
    const fresh = web(admin, 'PUT', '/personal/setting', { enabled: true }).then(async (first) => ({ first, work: await leaveWork(agent, mei) }));
    const [one, two] = await Promise.all([fresh, web(owner, 'PUT', '/personal/setting', { enabled: true }), sweepStoppedAgentWork({ orgId: ws.orgId }), sweepStoppedAgentWork({ orgId: ws.orgId })]);
    assert.deepEqual([one.first.status, two.status, await enabled()], [200, 200, true], `round ${round}`);
    assert.deepEqual(await Promise.all(old.map(ended)), [true, true], `round ${round}`);
    assert.deepEqual(await stateOf(one.work), ['pending', 'pending', 'pending'], `round ${round}: what is asked after they are on stays`);
    // Off for one of them, on for the other: whoever comes last, no old work with the switch on.
    await Promise.all([web(admin, 'PUT', '/personal/setting', { enabled: false }), web(owner, 'PUT', '/personal/setting', { enabled: true })]);
    assert.equal((await web(owner, 'PUT', '/personal/setting', { enabled: false })).status, 200);
    assert.equal(await ended(one.work), true, `round ${round}`);
    assert.equal((await web(owner, 'PUT', '/personal/setting', { enabled: true })).status, 200);
  }
});

test('turning off 60 agents takes the workspace row for a moment and as many statements as for one', options, async () => {
  const { default: pg } = await import('pg');
  const agent = await connect(mei);
  const first = [await leaveWork(agent, mei)];
  /** Every transaction while `run` runs, as its statements. */
  const transactions = async (run: () => Promise<unknown>) => {
    const open = new Map<object, string[]>(), done: string[][] = [];
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: object, ...args: unknown[]) {
      const text = String((args[0] as { text?: string })?.text ?? args[0]).toLowerCase();
      if (/^begin/.test(text)) open.set(this, []);
      else if (/^(commit|rollback)/.test(text)) { if (open.has(this)) done.push(open.get(this)!); open.delete(this); }
      else open.get(this)?.push(text);
      return (query as (...all: unknown[]) => unknown).apply(this, args);
    } as never;
    try { await run(); } finally { pg.Client.prototype.query = query; }
    return done;
  };
  const off = () => transactions(async () => assert.equal((await web(admin, 'PUT', '/personal/setting', { enabled: false })).status, 200));
  const cancelling = (all: string[][]) => all.filter((each) => each.some((text) => text.includes('update "agent_channel_events"')));
  const one = await off();
  assert.equal((await web(admin, 'PUT', '/personal/setting', { enabled: true })).status, 200);

  const many = [];
  for (let n = 0; n < 60; n += 1) {
    const person = await ws.person(`Person ${n}`), id = randomUUID(), userId = randomUUID(), dm = randomUUID();
    await ws.run(sql`INSERT INTO users (id, name, kind, is_agent, email_verified) VALUES (${userId}, ${`Claude (${n})`}, 'agent', true, true)`);
    await ws.run(sql`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (${randomUUID()}, ${ws.orgId}, ${userId}, 'member', true)`);
    await ws.run(sql`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, runtime_kind, is_byoa, is_active, created_by, trust_level, heartbeat_overrides)
      SELECT ${id}, org_id, ${userId}, ${`Claude (${n})`}, ${`claude-${n}`}, role, system_prompt, runtime_kind, true, true, ${person}, trust_level, heartbeat_overrides FROM agent_employees WHERE id = ${agent.id}`);
    await ws.run(sql`INSERT INTO spaces (id, org_id, name, type) VALUES (${dm}, ${ws.orgId}, 'dm', 'dm')`);
    await ws.join(dm, person); await ws.join(dm, userId);
    many.push(await leaveWork({ ...agent, id, userId }, person));
  }
  const sixty = await off();
  for (const work of [...first, ...many]) {
    const [event, action, job] = await stateOf(work);
    assert.deepEqual([event, action === 'pending', job], ['cancelled', false, 'completed']);
  }
  const holding = sixty.filter((each) => each.some((text) => text.includes('update "orgs"')));
  assert.deepEqual([holding.length, holding[0]!.length <= 5, sixty.indexOf(holding[0]!)], [1, true, 0], JSON.stringify(holding));
  assert.deepEqual([cancelling(one).length, cancelling(sixty).length], [1, 1]);
  assert.equal(cancelling(sixty)[0]!.length, cancelling(one)[0]!.length);
  assert.ok(Math.max(...sixty.map((each) => each.length)) <= 25, String(Math.max(...sixty.map((each) => each.length))));
});

test('an owner who is deactivated or becomes a guest leaves it with nothing', options, async () => {
  const agent = await connect(mei);
  for (const change of [sql`role = 'guest'`, sql`is_active = false`]) {
    await ws.run(sql`UPDATE org_members SET ${change} WHERE org_id = ${ws.orgId} AND user_id = ${mei}`);
    assert.deepEqual([(await mcp(agent.mcp, 'ping')).status, await channelStatus(agent)], [403, 403]);
    await ws.run(sql`UPDATE org_members SET role = 'member', is_active = true WHERE org_id = ${ws.orgId} AND user_id = ${mei}`);
    assert.equal((await mcp(agent.mcp, 'ping')).status, 200);
  }
});

test('tools it cannot be limited in are neither listed nor run', options, async () => {
  const agent = await connect(mei);
  const listed = (await mcp(agent.mcp, 'tools/list')).body.result.tools.map((each: { name: string }) => each.name);
  assert.ok(listed.includes('task_query') && listed.includes('document_edit'));
  for (const name of ['module_list', 'events_query', 'team_workload', 'work_record_get', 'workspace_plan_import']) {
    assert.equal(listed.includes(name), false, name);
    assert.deepEqual(await tool(agent, name, {}), { error: true, text: 'Personal agents can’t use this.' }, name);
  }
});

test('it reads at most what its owner may see, also outside a request', options, async () => {
  const agent = await connect(mei);
  const both = await ws.task(owner, { visibleTo: [mei, agent.userId] });
  const agentOnly = await ws.task(owner, { visibleTo: [agent.userId] });
  const ownerOnly = await ws.task(owner, { visibleTo: [mei] });
  const read = async (id: string) => !(await tool(agent, 'task_detail', { task_identifier: id })).error;
  assert.deepEqual([await read(both), await read(agentOnly), await read(ownerOnly)], [true, false, false]);
  await ws.run(sql`UPDATE tasks SET metadata = jsonb_set(metadata, '{visible_user_ids}', ${JSON.stringify([agent.userId])}::jsonb) WHERE id = ${both}`);
  assert.equal(await read(both), false, 'what its owner lost a moment ago is gone');

  const shared = await ws.commentedDocument(owner, [mei, agent.userId]), hidden = await ws.commentedDocument(owner, [agent.userId]);
  assert.equal((await tool(agent, 'document_get', { document_id: shared.documentId })).error, false);
  assert.equal((await tool(agent, 'document_get', { document_id: hidden.documentId })).error, true);

  const room = await ws.room('private', [bob]);
  await ws.join(room, agent.userId);
  await ws.say(room, bob, 'zebra secret'); await ws.say(general, bob, 'zebra public');
  const found = await tool(agent, 'messages_search', { query: 'zebra' });
  assert.ok(found.text.includes('zebra public') && !found.text.includes('zebra secret'), found.text);
});

test('the lookups it has all answer, and it finds its own notes again', options, async () => {
  const agent = await connect(mei);
  for (const [name, args] of [
    ['platform_context', {}], ['task_query', {}], ['messages_search', { query: 'x1' }], ['fetch_unread', {}], ['poll_pending_work', {}], ['member_list', {}],
    ['team_list', {}], ['memory_list', {}], ['memory_recall', { query: 'paper' }], ['document_search', { query: 'paper' }], ['drive_list', {}],
    ['project_progress', { project_name: 'none' }], ['space_memory_get', { space_id: await dmOf(agent), key: 'k' }],
  ] as const) {
    const answer = await tool(agent, name, args);
    // It is told of no App; everything else answers.
    const noApps = JSON.stringify({ status: 'unavailable', message: 'Personal agents can’t use this.' });
    assert.equal(/can’t use this|threw/.test(answer.text.replace(noApps, '')), false, `${name}: ${answer.text}`);
    if (name !== 'project_progress') assert.equal(answer.error, false, `${name}: ${answer.text}`);
  }
  const written = await tool(agent, 'memory_write', { type: 'fact', title: 'Paper supplier', body: 'We order paper from Nordpapier.', idempotency_key: 'n1' });
  assert.equal(written.error, false, written.text);
  assert.match((await tool(agent, 'memory_recall', { query: 'Nordpapier' })).text, /Nordpapier/);
  for (const table of ['wiki_ops_log', 'wiki_pages']) await ws.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`);
});

test('it writes only where it was asked, among people who may read what it read', options, async () => {
  const agent = await connect(mei), dm = await dmOf(agent);
  const refusal = 'A personal agent can only write where it was asked. Ask it in that room.';
  const say = (target: object, event?: string) => tool(agent, 'send_message', { target, content: 'hi' }, event);
  assert.equal((await say({ space_id: dm })).error, false);
  assert.equal((await say({ user_id: mei })).error, false);
  assert.equal((await rows(sql`SELECT 1 FROM spaces WHERE org_id = ${ws.orgId} AND type = 'dm'`)).length, 1, 'no second direct message');
  for (const target of [{ space_id: general }, { user_id: bob }, { thread_id: await ws.say(general, bob) }]) {
    assert.deepEqual(await say(target), { error: true, text: refusal }, JSON.stringify(target));
  }
  // Naming the direct message in another field does not carry a message past the check.
  for (const [name, args] of [
    ['message_post', { space_id: general, target: { space_id: dm } }], ['message_post', { space_id: general, resolved_space_id: dm }],
    ['message_post', { space_id: dm, parent_id: await ws.say(general, bob) }], ['send_message', { target: { space_id: general }, resolved_space_id: dm }],
  ] as const) assert.equal((await tool(agent, name, { ...args, content: 'slipped' })).error, true, JSON.stringify(args));
  assert.equal((await rows(sql`SELECT 1 FROM messages WHERE space_id = ${general} AND user_id = ${agent.userId}`)).length, 0);
  assert.equal((await tool(agent, 'space_memory_set', { space_id: general, key: 'k', value: 'v' })).error, true);

  assert.equal((await web(mei, 'POST', `/spaces/${general}/members`, { user_id: agent.userId })).status, 201);
  assert.equal((await say({ space_id: general })).text, refusal, 'a seat alone does not carry private reading into the room');
  const asked = await ask(agent, general, mei);
  assert.equal((await say({ space_id: general }, asked)).error, false);
  assert.equal((await say({ space_id: dm }, asked)).error, true, 'and to no other place');
  const agentsTask = await ws.task(owner, { visibleTo: [mei, agent.userId] });
  assert.equal((await tool(agent, 'task_detail', { task_identifier: agentsTask }, asked)).error, true, 'the room’s other readers count');
  await finish(agent);
});

/** A knowledge page as somebody or an agent left it. */
async function page(over: { scope: 'org' | 'space' | 'user'; spaceId?: string | null; agent?: Own; userId?: string; origin?: string }) {
  const id = randomUUID(), slug = `page-${id.slice(0, 8)}`;
  await ws.run(sql`INSERT INTO wiki_pages (id, org_id, scope, space_id, origin_space_id, user_id, agent_employee_id, type, title, slug, content, created_via)
    VALUES (${id}, ${ws.orgId}, ${over.scope}, ${over.spaceId ?? null}, ${over.origin ?? over.spaceId ?? null}, ${over.agent?.userId ?? over.userId ?? null}, ${over.agent?.id ?? null}, 'fact', 'Prices', ${slug}, 'As it was.', 'wiki_create')`);
  return { id, slug };
}
const pageNow = async (id: string) => (await rows(sql`SELECT title, content, scope, space_id, version FROM wiki_pages WHERE id = ${id}`))[0];
const dropPages = async () => { for (const table of ['wiki_ops_log', 'wiki_pages']) await ws.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`); };
const waiting = () => rows(sql`SELECT id, action FROM agent_actions WHERE org_id = ${ws.orgId} AND approval_status = 'pending' ORDER BY created_at`);

test('from its direct message it changes no page of a room, with any of the three tools', options, async () => {
  const agent = await connect(mei);
  const joined = await ws.room('public', [owner, mei, agent.userId]);
  for (const [where, spaceId, own] of [['a public room it is not in', general, false], ['one it is in', joined, false], ['its own page there', joined, true]] as const) {
    const made = await page({ scope: 'space', spaceId, ...(own ? { agent } : { userId: owner }) });
    const before = await pageNow(made.id);
    for (const [name, args] of [
      ['memory_update', { slug: made.slug, patch: { body: 'Changed.' } }], ['memory_update', { slug: made.slug, patch: { scope: 'org' } }],
      ['wiki_update', { page_id: made.id, patch: { content: 'Changed.' } }], ['wiki_update', { slug: made.slug, patch: { scope: 'user' } }],
      ['wiki_create', { title: 'New', content: 'Text.', scope: 'space', space_id: spaceId }], ['wiki_create', { title: 'New', content: 'Text.', scope: 'space', source_space_id: spaceId }],
      ['request_human_approval', { action: 'wiki_update', summary: 'x', params: { page_id: made.id, patch: { content: 'Changed.' } } }],
      ['request_human_approval', { action: 'memory_update', summary: 'x', params: { slug: made.slug, patch: { body: 'Changed.' } } }],
    ] as const) assert.equal((await tool(agent, name, args)).error, true, `${where}: ${name} ${JSON.stringify(args)}`);
    assert.deepEqual(await pageNow(made.id), before, where);
  }
  assert.deepEqual(await waiting(), []);
  assert.equal((await rows(sql`SELECT 1 FROM wiki_pages WHERE org_id = ${ws.orgId} AND title = 'New'`)).length, 0);
  await dropPages();
});

test('memory_update changes its own notes and nothing else', options, async () => {
  const agent = await connect(mei);
  const note = await page({ scope: 'user', agent }), workspacePage = await page({ scope: 'org', agent }), bobs = await page({ scope: 'user', userId: bob });
  const update = (slug: string, patch: object) => tool(agent, 'memory_update', { slug, patch });
  assert.equal((await update(note.slug, { body: 'Newer.' })).error, false);
  assert.equal((await pageNow(note.id)).content, 'Newer.');
  for (const [slug, patch] of [[note.slug, { scope: 'org' }], [workspacePage.slug, { body: 'x' }], [bobs.slug, { body: 'x' }]] as const) {
    assert.equal((await update(slug, patch)).error, true, JSON.stringify(patch));
  }
  assert.deepEqual([(await pageNow(note.id)).scope, (await pageNow(workspacePage.id)).content, (await pageNow(bobs.id)).content, await waiting()], ['user', 'As it was.', 'As it was.', []]);
  // A shared agent still promotes and changes them.
  const { memoryUpdate } = await import('../src/lib/mcp-tools/memory-update.js');
  const shared = await ws.agent('Helper', owner, { preset: 'workspace' });
  const answer = await memoryUpdate({ caller_employee_slug: 'helper', slug: workspacePage.slug, patch: { body: 'By a shared one.' } }, { org_id: ws.orgId, employee_id: shared.id, employee_slug: 'helper', trust_level: 'autonomous' });
  assert.notEqual(answer.isError, true, JSON.stringify(answer));
  await dropPages();
});

test('a room’s page is proposed in that room, and checked again when it runs', options, async () => {
  const agent = await connect(mei);
  await web(mei, 'POST', `/spaces/${general}/members`, { user_id: agent.userId });
  const elsewhere = await ws.room('public', [owner, admin, mei, bob, agent.userId]);
  const here = await page({ scope: 'space', spaceId: general, userId: owner }), there = await page({ scope: 'space', spaceId: elsewhere, userId: owner });
  const asked = await ask(agent, general, mei);
  for (const args of [{ page_id: there.id, patch: { content: 'Changed.' } }, { page_id: here.id, patch: { space_id: elsewhere } }]) {
    assert.equal((await tool(agent, 'wiki_update', args, asked)).error, true, JSON.stringify(args));
  }
  assert.equal((await tool(agent, 'wiki_create', { title: 'New', content: 'x', scope: 'space', space_id: elsewhere }, asked)).error, true);
  assert.deepEqual(await waiting(), []);

  for (const content of ['First.', 'Second.']) assert.equal((await tool(agent, 'wiki_update', { page_id: here.id, patch: { content } }, asked)).error, false);
  const [first, second] = await waiting();
  await finish(agent);
  assert.equal((await web(mei, 'POST', `/agent/actions/${first!.id}/approve`, {})).status, 200);
  assert.equal((await pageNow(here.id)).content, 'First.');
  const { personalActionRefusal } = await import('../src/lib/mcp-tools/personal-access.js');
  assert.equal(await personalActionRefusal(ws.orgId, second!.id), null);
  await ws.run(sql`UPDATE wiki_pages SET space_id = ${elsewhere} WHERE id = ${here.id}`);
  assert.ok(await personalActionRefusal(ws.orgId, second!.id), 'the page has moved to another room');
  const late = await web(mei, 'POST', `/agent/actions/${second!.id}/approve`, {});
  assert.equal(late.body.status, 'failed', JSON.stringify(late.body));
  assert.equal((await pageNow(here.id)).content, 'First.');
  await dropPages();
});

test('a workspace page takes a conversation all its readers are in', options, async () => {
  const agent = await connect(mei);
  const small = await ws.room('private', [owner, mei, agent.userId]);
  await web(mei, 'POST', `/spaces/${general}/members`, { user_id: agent.userId });
  const guestRoom = await ws.room('private', [mei, guest]);
  const plain = await page({ scope: 'org', userId: owner }), forGuest = await page({ scope: 'org', userId: owner, origin: guestRoom });
  const own = await page({ scope: 'user', agent });
  const calls = [['wiki_create', { title: 'New', content: 'x' }], ['wiki_create', { title: 'New', content: 'x', scope: 'no such' }],
    ['wiki_update', { page_id: plain.id, patch: { content: 'Changed.' } }], ['wiki_update', { page_id: own.id, patch: { scope: 'org' } }]] as const;
  for (const [name, args] of calls) assert.equal((await tool(agent, name, args)).error, true, `direct message: ${name}`);
  const inSmall = await ask(agent, small, mei);
  for (const [name, args] of calls) assert.equal((await tool(agent, name, args, inSmall)).error, true, `small room: ${name}`);
  await finish(agent);
  const asked = await ask(agent, general, mei);
  assert.equal((await tool(agent, 'wiki_update', { page_id: forGuest.id, patch: { content: 'Changed.' } }, asked)).error, true, 'a guest reads this one');
  assert.deepEqual(await waiting(), []);
  const proposed = await tool(agent, 'wiki_update', { page_id: plain.id, patch: { content: 'Changed.' } }, asked);
  assert.equal(proposed.error, false, proposed.text);
  assert.equal((await pageNow(plain.id)).content, 'As it was.', 'it waits for the owner');
  const [{ id }] = await waiting() as [{ id: string }];
  // Someone who may read the page joins the workspace of readers: a guest of the room it now comes from.
  await ws.run(sql`UPDATE wiki_pages SET origin_space_id = ${guestRoom} WHERE id = ${plain.id}`);
  const late = await web(mei, 'POST', `/agent/actions/${id}/approve`, {});
  assert.equal(late.body.status, 'failed', JSON.stringify(late.body));
  assert.equal((await pageNow(plain.id)).content, 'As it was.');
  await dropPages();
});

test('it writes only to the room of the request, not to another with the same readers', options, async () => {
  const agent = await connect(mei), dm = await dmOf(agent);
  const other = await ws.room('public', [owner, admin, mei, bob, agent.userId]);
  await web(mei, 'POST', `/spaces/${general}/members`, { user_id: agent.userId });
  const refusal = 'A personal agent can only write where it was asked. Ask it in that room.';
  const asked = await ask(agent, general, mei);
  const thread = await ws.say(other, bob);
  for (const [name, args] of [
    ['send_message', { target: { space_id: other }, content: 'hi' }], ['send_message', { target: { thread_id: thread }, content: 'hi' }], ['message_post', { space_id: other, content: 'hi' }],
    ['space_memory_set', { space_id: other, key: 'k', value: 'v' }],
  ] as const) assert.deepEqual(await tool(agent, name, args, asked), { error: true, text: refusal }, name);
  assert.equal((await tool(agent, 'send_message', { target: { space_id: general }, content: 'here' }, asked)).error, false);
  await finish(agent);
  assert.equal((await tool(agent, 'send_message', { target: { space_id: general }, content: 'later' })).text, refusal, 'without a request only the direct message');
  assert.equal((await tool(agent, 'send_message', { target: { space_id: dm }, content: 'later' })).error, false);
  const inDm = await ask(agent, dm, mei);
  assert.equal((await tool(agent, 'send_message', { target: { space_id: other }, content: 'hi' }, inDm)).text, refusal);
  assert.equal((await rows(sql`SELECT 1 FROM messages WHERE space_id = ${other} AND user_id = ${agent.userId}`)).length, 0);
});

test('a message to its owner that waited goes to the two of them, one to a chat somebody joined goes nowhere', options, async () => {
  const agent = await connect(mei), dm = await dmOf(agent);
  // An argument the tool does not know makes it wait.
  for (const target of [{ user_id: mei }, { space_id: dm }]) {
    const asked = await tool(agent, 'send_message', { target, content: 'hi', why: 'Asked to' });
    assert.equal(asked.error, false, asked.text);
  }
  const [toMei, toChat] = await waiting();
  await ws.run(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, ${dm}, ${bob})`);
  const fresh = await web(mei, 'POST', '/spaces', { type: 'dm', name: 'DM', user_ids: [agent.userId] });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  assert.notEqual(fresh.body.id, dm);
  for (const { id } of [toMei!, toChat!]) await web(mei, 'POST', `/agent/actions/${id}/approve`, {});
  assert.deepEqual(await rows(sql`SELECT space_id, content FROM messages WHERE user_id = ${agent.userId}`), [{ space_id: fresh.body.id, content: 'hi' }]);
  const { rows: [kept] } = await ws.run(sql`SELECT error FROM agent_actions WHERE id = ${toChat!.id}`) as { rows: Array<{ error: string }> };
  assert.match(kept!.error, /only write where it was asked/);
});

test('a file goes to the conversation of its source message, and to no other', options, async () => {
  const agent = await connect(mei), dm = await dmOf(agent);
  const file = { filename: 'prices.md', mime_type: 'text/markdown', content: '# Prices' };
  const send = (args: object, event?: string) => tool(agent, 'document_send', { ...file, ...args }, event);
  const said = await ws.say(dm, mei);
  const sent = await send({ source_message_id: said });
  assert.equal(sent.error, false, sent.text);
  const [{ id }] = await waiting() as [{ id: string }];
  const approved = await web(mei, 'POST', `/agent/actions/${id}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal((await rows(sql`SELECT 1 FROM messages WHERE space_id = ${dm} AND user_id = ${agent.userId}`)).length, 1);

  await web(mei, 'POST', `/spaces/${general}/members`, { user_id: agent.userId });
  const inRoom = await ws.say(general, bob);
  const gone = await ws.say(dm, mei);
  await ws.run(sql`UPDATE messages SET is_deleted = true WHERE id = ${gone}`);
  for (const args of [{ source_message_id: said, target: { space_id: general } }, { source_message_id: said, target: { thread_id: inRoom } }, { source_message_id: said, target: { user_id: bob } },
    { source_message_id: inRoom }, { source_message_id: gone }, { source_message_id: 'nothing' }, {}]) {
    assert.equal((await send(args)).error, true, JSON.stringify(args));
  }
  assert.deepEqual(await waiting(), []);

  const asked = await ask(agent, general, mei);
  const [{ source_id: question }] = await rows(sql`SELECT source_id FROM agent_channel_events WHERE id = ${asked}`);
  assert.equal((await send({ source_message_id: question }, asked)).error, false);
  const [{ id: later }] = await waiting() as [{ id: string }];
  await finish(agent);
  assert.equal((await web(mei, 'DELETE', `/spaces/${general}/members/me`)).status, 200, 'they leave the room together');
  const late = await web(mei, 'POST', `/agent/actions/${later}/approve`, {});
  assert.ok(late.body.error, `nothing is sent there: ${late.status} ${JSON.stringify(late.body)}`);
  assert.equal((await rows(sql`SELECT 1 FROM messages WHERE space_id = ${general} AND user_id = ${agent.userId}`)).length, 0);
});

test('it is told of no App, and pointed at no tool it is refused', options, async () => {
  const agent = await connect(mei);
  await ws.team([mei, agent.userId]);
  const { PERSONAL_TOOLS } = await import('../src/lib/mcp-tools/personal-access.js');
  const refused = Object.keys(PERSONAL_TOOLS).filter((name) => PERSONAL_TOOLS[name] === 'refused');
  const context = JSON.parse((await tool(agent, 'platform_context')).text);
  assert.deepEqual([context.installed_modules, context.installed_apps, context.module_discovery], [[], [], { status: 'unavailable', message: 'Personal agents can’t use this.' }]);
  assert.equal(context.teams.length, 1);
  for (const [name, args] of [['platform_context', {}], ['team_list', {}], ['member_list', {}], ['task_query', {}], ['fetch_unread', {}], ['poll_pending_work', {}], ['memory_list', {}], ['drive_list', {}], ['native_mentions_search', {}]] as const) {
    const { text } = await tool(agent, name, args);
    for (const other of refused) assert.equal(new RegExp(`\\b${other}\\b`).test(text), false, `${name} names ${other}`);
  }
  const listed = (await mcp(agent.mcp, 'tools/list')).body.result.tools as Array<{ name: string; description: string }>;
  for (const each of listed) for (const other of refused) assert.equal(each.description.includes(other), false, `${each.name} names ${other}`);
  assert.match(listed.find((each) => each.name === 'team_list')!.description, /^List first-class Deft teams/);
  const renewed = await web(mei, 'POST', `/personal/${agent.id}/setup-code`);
  assert.equal(renewed.status, 200);
  for (const { scopes } of await rows(sql`SELECT scopes FROM mcp_tokens WHERE agent_employee_id = ${agent.id}`)) assert.deepEqual([...scopes].sort(), ['read:workspace', 'write:workspace']);
});

test('only its owner adds it to a room they are in, and it leaves with them', options, async () => {
  const agent = await connect(mei);
  const room = await ws.room('private', [admin, mei]), elsewhere = await ws.room('private', [admin]);
  assert.equal((await web(admin, 'POST', `/spaces/${room}/members`, { user_id: agent.userId })).status, 403);
  assert.equal((await web(mei, 'POST', `/spaces/${elsewhere}/members`, { user_id: agent.userId })).status, 403);
  assert.equal((await web(bob, 'POST', '/spaces', { name: 'dm', type: 'dm', user_ids: [agent.userId] })).status, 403);
  assert.equal((await web(mei, 'POST', `/spaces/${room}/members`, { user_id: agent.userId })).status, 201);
  const asked = await ask(agent, room, mei);
  assert.equal((await tool(agent, 'send_message', { target: { space_id: room }, content: 'here' }, asked)).error, false);
  assert.equal((await web(admin, 'DELETE', `/spaces/${room}/members/${mei}`)).status, 200);
  assert.equal((await seats(agent.userId)).includes(room), false);
  assert.equal((await rows(sql`SELECT status FROM agent_channel_events WHERE id = ${asked}`))[0].status, 'cancelled');
  const late = await mcp(agent.mcp, 'tools/call', { name: 'send_message', arguments: { target: { space_id: room }, content: 'still' } });
  assert.ok(late.body.error || late.body.result.isError);
  assert.equal((await rows(sql`SELECT 1 FROM messages WHERE space_id = ${room} AND content = 'still'`)).length, 0);
});

test('a proposal is its owner’s alone, and is checked again when it runs', options, async () => {
  const agent = await connect(mei);
  const task = await ws.task(owner, { visibleTo: [mei, agent.userId] });
  const propose = async (title: string) => {
    const answer = await tool(agent, 'task_update', { task_id: task, patch: { title } });
    assert.equal(answer.error, false, answer.text);
    return (await rows(sql`SELECT id FROM agent_actions WHERE org_id = ${ws.orgId} AND approval_status = 'pending' ORDER BY created_at DESC LIMIT 1`))[0].id as string;
  };
  const title = async () => (await rows(sql`SELECT title FROM tasks WHERE id = ${task}`))[0].title;
  const first = await propose('Renamed');
  for (const other of [owner, admin, bob]) {
    for (const list of ['pending', 'recent']) assert.equal(JSON.stringify((await web(other, 'GET', `/agent/actions/${list}`)).body).includes(first), false, list);
    assert.notEqual((await web(other, 'POST', `/agent/actions/${first}/approve`, {})).status, 200);
    assert.notEqual((await web(other, 'POST', `/agent/actions/${first}/reject`, {})).status, 200);
  }
  assert.ok(JSON.stringify((await web(mei, 'GET', '/agent/actions/pending')).body).includes(first));
  const approved = await web(mei, 'POST', `/agent/actions/${first}/approve`, {});
  assert.deepEqual([approved.status, await title()], [200, 'Renamed'], JSON.stringify(approved.body));
  for (const other of [owner, admin]) assert.equal(JSON.stringify((await web(other, 'GET', '/agent/actions/recent')).body).includes(first), false);

  const second = await propose('Too late');
  await ws.run(sql`UPDATE tasks SET metadata = jsonb_set(metadata, '{visible_user_ids}', ${JSON.stringify([agent.userId])}::jsonb) WHERE id = ${task}`);
  const refused = await web(mei, 'POST', `/agent/actions/${second}/approve`, {});
  assert.notEqual(refused.status, 200);
  assert.equal(await title(), 'Renamed');
});

test('what its owner approves is done, for each kind of proposal', options, async () => {
  const agent = await connect(mei);
  const known = await ws.task(owner);
  const drive = (await ws.commentedDocument(owner, [mei, agent.userId]));
  for (const [name, args, done] of [
    ['task_create', { title: 'Order paper', project_id: (await rows(sql`SELECT project_id FROM tasks WHERE id = ${known}`))[0].project_id }, sql`SELECT 1 FROM tasks WHERE org_id = ${ws.orgId} AND title = 'Order paper'`],
    ['document_create', { title: 'Paper prices', drive_id: drive.driveId, markdown: 'Ten a box.' }, sql`SELECT 1 FROM documents WHERE org_id = ${ws.orgId} AND title = 'Paper prices'`],
    ['document_comment', { document_id: drive.documentId, body_markdown: 'Looks right', idempotency_key: 'c1' }, sql`SELECT 1 FROM document_comments c JOIN agent_actions a ON a.id = c.action_id WHERE c.org_id = ${ws.orgId} AND c.body_text = 'Looks right' AND a.executed_at IS NOT NULL`],
    ['wiki_create', { title: 'Paper sizes', content: 'A4 and A5.', type: 'concept' }, sql`SELECT 1 FROM wiki_pages WHERE org_id = ${ws.orgId} AND title = 'Paper sizes'`],
  ] as const) {
    // A workspace page takes a room every reader of the page is in.
    if (name === 'wiki_create') await web(mei, 'POST', `/spaces/${general}/members`, { user_id: agent.userId });
    const answer = await tool(agent, name, args, name === 'wiki_create' ? await ask(agent, general, mei) : undefined);
    assert.equal(answer.error, false, `${name}: ${answer.text}`);
    assert.equal((await rows(done)).length, 0, `${name} waits`);
    const [{ id }] = await rows(sql`SELECT id FROM agent_actions WHERE org_id = ${ws.orgId} AND approval_status = 'pending'`);
    const approved = await web(mei, 'POST', `/agent/actions/${id}/approve`, {});
    assert.equal(approved.status, 200, `${name}: ${JSON.stringify(approved.body)}`);
    assert.equal((await rows(done)).length, 1, `${name} ran`);
  }
  for (const table of ['wiki_ops_log', 'wiki_pages']) await ws.run(sql`DELETE FROM ${sql.raw(table)} WHERE org_id = ${ws.orgId}`);
});

test('what it did for an answer in a shared room is shown to its owner only', options, async () => {
  const { agentRunDetailAudience, emitMessageToSpaceViewers } = await import('../src/lib/agent-message-run-details.js');
  const agent = await connect(mei);
  await web(mei, 'POST', `/spaces/${general}/members`, { user_id: agent.userId });
  const id = await ws.say(general, agent.userId, 'Here it is.');
  const metadata = { is_agent_reply: true, agent_blocks: [{ type: 'text', text: 'Here it is.' }, { type: 'tool_use', id: 't1', name: 'task_query', input: { search: 'private words' } }] };
  await ws.run(sql`UPDATE messages SET metadata = ${JSON.stringify(metadata)}::jsonb, parent_id = ${await ws.say(general, mei)} WHERE id = ${id}`);
  const [row] = await rows(sql`SELECT * FROM messages WHERE id = ${id}`);
  for (const [viewer, role] of [[owner, 'owner'], [admin, 'admin'], [bob, 'member']] as const) {
    assert.equal((await agentRunDetailAudience({ id: viewer, org_id: ws.orgId, role }, [row])).has(id), false, role);
  }
  const heard = new Map<string, string>();
  const sockets = [owner, admin, bob].map((user) => ({ rooms: new Set([`org-user:${ws.orgId}:${user}`]), emit: (_event: string, body: unknown) => { heard.set(user, JSON.stringify(body)); return true; } }));
  await emitMessageToSpaceViewers({ to: () => ({ emit: () => true }), in: () => ({ fetchSockets: async () => sockets }) } as never, { orgId: ws.orgId, spaceId: general, event: 'message:new', message: row });
  for (const [user, body] of heard) assert.equal(body.includes('private words'), false, user);
});

test('an ended owner’s proposals do not pass to the admins', options, async () => {
  const agent = await connect(mei);
  const id = randomUUID();
  await ws.run(sql`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, action, params, approval_tier, approval_status, source)
    VALUES (${id}, ${ws.orgId}, ${agent.userId}, ${agent.id}, 'task_create', '{"title":"private plan"}', 'quick', 'pending', 'mcp')`);
  const { loadActionReviewers } = await import('../src/lib/agent-action-requester.js');
  const reviewers = async () => (await loadActionReviewers((await rows(sql`SELECT * FROM agent_actions WHERE id = ${id}`)) as never)).get(id);
  assert.deepEqual(await reviewers(), [mei]);
  await ws.run(sql`UPDATE org_members SET is_active = false WHERE org_id = ${ws.orgId} AND user_id = ${mei}`);
  assert.deepEqual(await reviewers(), []);
  for (const other of [owner, admin]) {
    for (const list of ['pending', 'recent']) assert.equal(JSON.stringify((await web(other, 'GET', `/agent/actions/${list}`)).body).includes(id), false, list);
    assert.notEqual((await web(other, 'POST', `/agent/actions/${id}/reject`, {})).status, 200);
  }
});

test('@claude means your own, then the shared one you may use, else nobody and a private hint', options, async () => {
  const post = async (user: string, content: string) => (await web(user, 'POST', `/messages/${general}`, { content })).body;
  const hint = '@claude reached nobody. Connect your own Claude in Settings, Personal AI connections.';
  const agent = await connect(mei);
  assert.deepEqual([(await post(mei, '@claude hi')).content, (await post(bob, '@claude hi')).content], [`<@${agent.userId}|Claude (Mei)> hi`, '@claude hi']);
  assert.equal((await post(bob, '@claude hi')).agent_access_notice, hint);
  assert.equal((await post(bob, 'no handle')).agent_access_notice, undefined);
  assert.equal((await post(bob, '@claude-mei hi')).agent_access_notice, 'Claude (Mei) answers only Mei Lin.');

  const absent = await post(mei, '@claude hi');
  assert.deepEqual(absent.agents_not_in_room, [{ user_id: agent.userId, can_add: true, message: 'Claude (Mei) isn’t in this room, so it can’t see your message.' }]);
  const jobs = async () => (await rows(sql`SELECT 1 FROM job_queue WHERE org_id = ${ws.orgId} AND name = 'agent-employee-message' AND data->>'employeeId' = ${agent.id}`)).length;
  assert.equal(await jobs(), 0);
  await web(mei, 'POST', `/spaces/${general}/members`, { user_id: agent.userId });
  assert.equal((await post(mei, '@claude hi')).agents_not_in_room, undefined);
  assert.equal(await jobs(), 1);

  const shared = await ws.agent('Claude', owner, { preset: 'workspace' });
  assert.deepEqual([(await post(mei, '@claude hi')).content, (await post(bob, '@claude hi')).content], [`<@${agent.userId}|Claude (Mei)> hi`, `<@${shared.userId}|Claude> hi`]);
  assert.equal((await post(bob, '@claude hi')).agent_access_notice, undefined);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}' WHERE id = ${shared.id}`);
  const denied = await post(bob, '@claude hi');
  assert.deepEqual([denied.content, denied.agent_access_notice], ['@claude hi', hint]);

  // Someone who owns both: the one connected as their own, wherever the handle is written.
  await ws.run(sql`UPDATE agent_employees SET created_by = ${mei}, heartbeat_overrides = '{"access_policy":{"preset":"workspace"}}' WHERE id = ${shared.id}`);
  const both = await post(mei, '@claude hi');
  assert.deepEqual([both.content, both.agent_access_notice], [`<@${agent.userId}|Claude (Mei)> hi`, undefined]);
  assert.equal((await post(bob, '@claude hi')).content, `<@${shared.userId}|Claude> hi`);
  const { extractMentionedAgentUserIds } = await import('../src/lib/dispatch-agent-task.js');
  assert.deepEqual(await extractMentionedAgentUserIds({ orgId: ws.orgId, actorUserId: mei, content: '@claude hi' } as never), [agent.userId]);
  const { connectOwnNotice } = await import('../src/lib/agent-access-hint.js');
  assert.equal(await connectOwnNotice(ws.orgId, mei, '@claude hi'), null);
  const second = await ws.agent('Helper', mei, { preset: 'workspace' });
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"workspace"},"handle_aliases":["claude"]}' WHERE id = ${second.id}`);
  assert.equal((await post(mei, '@claude hi')).content, `<@${agent.userId}|Claude (Mei)> hi`);
  await web(admin, 'PUT', '/personal/setting', { enabled: false });
  assert.equal((await post(mei, '@claude hi')).content, '@claude hi', 'two shared agents of one person stay ambiguous');
  await ws.run(sql`UPDATE agent_employees SET is_deleted = true WHERE id = ${second.id}`);
  assert.equal((await post(mei, '@claude hi')).content, `<@${shared.userId}|Claude> hi`, 'while they are off it is no candidate');
  await web(admin, 'PUT', '/personal/setting', { enabled: true });

  await ws.person('Claude Monet');
  const ambiguous = await post(mei, '@claude hi');
  assert.deepEqual([ambiguous.content, ambiguous.agent_access_notice], ['@claude hi', undefined]);
});

for (const program of ['claude', 'codex'] as const) {
  test(`@${program} means your own also while it is paused, beside a shared agent you own: chat, task comment and hint`, options, async () => {
    const { connectOwnNotice } = await import('../src/lib/agent-access-hint.js');
    const { extractMentionedAgentUserIds } = await import('../src/lib/dispatch-agent-task.js');
    const label = program === 'claude' ? 'Claude' : 'Codex', content = `@${program} hi`;
    const agent = await connect(mei, program), shared = await ws.agent(label, mei, { preset: 'workspace' }), task = await ws.task(mei);
    for (const each of [agent, shared]) await ws.join(general, each.userId);
    assert.equal((await web(mei, 'POST', `/agents/${agent.id}/pause`)).status, 200);
    const written = async (person: string) => {
      const chat = await web(person, 'POST', `/messages/${general}`, { content }), comment = await web(person, 'POST', `/tasks/${task}/comments`, { content });
      assert.deepEqual([chat.status, comment.status], [201, 201], JSON.stringify([chat.body, comment.body]));
      return {
        chat: chat.body.content, task: await extractMentionedAgentUserIds({ orgId: ws.orgId, actorUserId: person, content }),
        notices: [chat.body.agent_access_notice, comment.body.agent_access_notice, await connectOwnNotice(ws.orgId, person, content)],
      };
    };
    assert.deepEqual(await written(mei), { chat: `<@${agent.userId}|${label} (Mei)> hi`, task: [agent.userId], notices: [undefined, `${label} (Mei) is paused.`, null] });
    assert.deepEqual(await written(bob), { chat: `<@${shared.userId}|${label}> hi`, task: [shared.userId], notices: [undefined, undefined, null] });
  });
}

test('its name follows its owner, and the handle stays free for a shared agent', options, async () => {
  const agent = await connect(mei, 'codex');
  await ws.run(sql`UPDATE users SET name = 'Maya Lin' WHERE id = ${mei}`);
  await renamePersonalAgents(mei);
  assert.deepEqual((await rows(sql`SELECT e.name, u.name AS account FROM agent_employees e JOIN users u ON u.id = e.user_id WHERE e.id = ${agent.id}`))[0], { name: 'Codex (Maya)', account: 'Codex (Maya)' });
  assert.equal((await web(owner, 'POST', '/agents', { name: 'Codex', role: 'custom', system_prompt: 'x' })).status, 201);
});

test('removing its owner pauses it, and a returning person starts anew', options, async () => {
  const agent = await connect(mei);
  assert.equal((await web(admin, 'DELETE', `/members/${mei}`)).status, 200);
  const [row] = await rows(sql`SELECT is_active FROM agent_employees WHERE id = ${agent.id}`);
  assert.deepEqual([row.is_active, (await mcp(agent.mcp, 'ping')).status], [false, 401]);
  assert.equal((await web(admin, 'POST', `/agents/${agent.id}/resume`)).status, 409);
  assert.equal((await web(admin, 'POST', `/agents/${agent.id}/take-over`)).status, 403);
  await ws.run(sql`UPDATE org_members SET is_active = true WHERE org_id = ${ws.orgId} AND user_id = ${mei}`);
  assert.deepEqual((await web(mei, 'GET', '/personal')).body.agents, []);
  await connect(mei);
  assert.equal((await web(admin, 'DELETE', `/agents/${agent.id}`)).status, 200);
});

test('Defty lists somebody’s own agent to its owner only', options, async () => {
  const { executeToolCall } = await import('../src/lib/agent-context.js');
  const agent = await connect(mei);
  const shared = await ws.agent('Helper', owner, { preset: 'workspace' });
  const listed = async (user: string) => ((await executeToolCall('list_agent_employees', {}, ws.orgId, user)).result as { employees: { id: string }[] }).employees.map(({ id }) => id);
  assert.deepEqual([(await listed(mei)).includes(agent.id), (await listed(mei)).includes(shared.id)], [true, true]);
  for (const other of [bob, owner, admin]) assert.deepEqual([(await listed(other)).includes(agent.id), (await listed(other)).includes(shared.id)], [false, true]);

  // Defty's own row is stored as deleted, and it is there for everybody.
  const { ensureDeftyEmployeeRow } = await import('../src/lib/ensure-defty-membership.js');
  await ensureDeftyEmployeeRow(ws.orgId);
  const deftys = async (tool: string, user: string) => ((await executeToolCall(tool, {}, ws.orgId, user)).result as { employees: { name: string }[] }).employees.filter(({ name }) => name === 'Defty').length;
  for (const user of [mei, owner, admin]) assert.deepEqual([await deftys('list_agent_employees', user), await deftys('get_agent_economics', user)], [1, 1]);
});

test('how much an agent does is told to whoever may use it, and to owners and admins', options, async () => {
  const { executeToolCall } = await import('../src/lib/agent-context.js');
  const own = await connect(mei);
  const shared = await ws.agent('Helper', owner, { preset: 'workspace' }), closed = await ws.agent('Bookkeeper', owner, { preset: 'private' });
  await ws.run(sql`UPDATE agent_employees SET daily_action_count = 7, daily_action_reset_at = now() AT TIME ZONE 'UTC' WHERE id IN (${own.id}, ${closed.id})`);
  const read = async (tool: string, user: string) => (await executeToolCall(tool, {}, ws.orgId, user)).result as {
    employees: Array<{ id: string; trust_level?: string; daily_actions?: string; daily_actions_used?: number; daily_actions_limit?: number }>; total_daily_actions_used?: number;
  };
  const row = async (tool: string, user: string, id: string) => (await read(tool, user)).employees.find((employee) => employee.id === id);
  for (const user of [bob, owner, admin, mei]) {
    const told = user === owner || user === admin;
    const listed = await row('list_agent_employees', user, closed.id), spent = await row('get_agent_economics', user, closed.id);
    assert.ok(listed && spent, 'it is there for everybody');
    assert.deepEqual(['trust_level' in listed, 'daily_actions' in listed, 'daily_actions_used' in spent, 'daily_actions_limit' in spent], [told, told, told, told]);
    assert.equal(typeof (await row('list_agent_employees', user, shared.id))?.daily_actions, 'string', 'one that everybody may use');
    assert.equal((await row('get_agent_economics', user, own.id))?.daily_actions_used, user === mei ? 7 : undefined);
    assert.equal((await read('get_agent_economics', user)).total_daily_actions_used! >= 7, told || user === mei, 'the sum tells nothing more');
  }
});

test('its project progress shows the newest update of a project its member can open, and names no task the member cannot', options, async () => {
  const agent = await connect(mei);
  const own = await ws.task(mei), hidden = await ws.task(owner, { visibleTo: [owner] });
  const update = (note: string) => ws.run(sql`INSERT INTO project_updates (id, org_id, project_id, author_id, health, note)
    VALUES (${randomUUID()}, ${ws.orgId}, ${ws.projectId}, ${owner}, 'at_risk', ${note})`);
  await update(`<p>[[deft:task:${own}]] waits for [[deft:task:${hidden}]]</p>`);
  const read = await tool(agent, 'project_progress', { project_id: ws.projectId });
  assert.equal(read.error, false, read.text);
  const { latest_update: latest } = JSON.parse(read.text);
  assert.deepEqual([latest.health, latest.note, latest.posted_by], ['At risk', '@SHOP-1 · Pick a name waits for @Task', 'Olga Owner']);
  // Answering in a room with a guest who can't open the project, it reads none of it.
  const room = await ws.room('private', [mei, guest, agent.userId]);
  const event = await ask(agent, room, mei);
  const shared = await tool(agent, 'project_progress', { project_id: ws.projectId }, event);
  assert.equal(shared.error, true, shared.text);
  assert.ok(!shared.text.includes('Pick a name'));
});

test('its keys neither ask for a sign-off nor answer one, and it reads where one stands as far as the room may', options, async () => {
  const agent = await connect(mei);
  const shared = await ws.task(owner), named = await ws.task(owner, { visibleTo: [mei, agent.userId] });
  const request = randomUUID();
  for (const [id, task] of [[request, shared], [randomUUID(), named]]) {
    await ws.run(sql`INSERT INTO task_sign_offs (id, org_id, task_id, asked_by, person_id, version, note) VALUES (${id}, ${ws.orgId}, ${task}, ${owner}, ${mei}, 'v1', 'secret note')`);
  }
  const base = `/api/tasks/${shared}/sign-offs`;
  for (const key of [agent.mcp, agent.channel]) {
    for (const [method, path, body] of [
      ['GET', base], ['GET', `${base}/people`], ['POST', base, { person_id: mei }],
      ['POST', `${base}/${request}/answer`, { answer: 'signed_off', version: 'v1' }], ['POST', `${base}/${request}/take-back`, {}],
    ] as const) {
      const answer = await app.request(path, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      assert.equal(answer.status, 401, `${method} ${path}`);
    }
  }
  assert.deepEqual((await rows(sql`SELECT DISTINCT status FROM task_sign_offs WHERE org_id = ${ws.orgId}`)), [{ status: 'waiting' }]);

  const read = (task: string, event?: string) => tool(agent, 'task_detail', { task_identifier: task }, event);
  for (const task of [shared, named]) {
    const { error, text } = await read(task);
    assert.ok(!error && text.includes('"sign_off"') && text.includes('Mei Lin') && !text.includes('secret note'), text);
  }
  assert.equal((await web(mei, 'POST', `/spaces/${general}/members`, { user_id: agent.userId })).status, 201);
  const asked = await ask(agent, general, mei);
  assert.ok((await read(shared, asked)).text.includes('"sign_off"'));
  const hidden = await read(named, asked);
  assert.ok(hidden.error && !hidden.text.includes('sign_off') && !hidden.text.includes('Mei Lin'), hidden.text);
  await finish(agent);
  await ws.run(sql`DELETE FROM task_sign_offs WHERE org_id = ${ws.orgId}`);
});
