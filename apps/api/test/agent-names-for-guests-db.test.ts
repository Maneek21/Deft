import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import pg from 'pg';
import { agentRoutes } from '../src/routes/agent.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { attentionRoutes } from '../src/routes/attention.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import { workIntentRoutes } from '../src/routes/work-intents.js';
import { executeToolCall } from '../src/lib/agent-context.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID();
const member = randomUUID();
const guest = randomUUID();
const agentUser = randomUUID();
const agentId = randomUUID();
const roles: Record<string, 'member' | 'guest'> = { [member]: 'member', [guest]: 'guest' };

const AGENT_NAME = `Hidden Scout ${run}`;
const DECIDER_NAME = `Decider ${run}`;
const AGENT_SLUG = `hidden-scout-${run}`;
const AGENT_AVATAR = `https://example.test/avatars/${run}.png`;
/** What the params of an agent's request keep about it. */
const ASKED_BY = { caller_employee_slug: AGENT_SLUG, requested_by_agent: AGENT_SLUG, requested_by_employee_slug: AGENT_SLUG };

const guestRoom = randomUUID();
const otherRoom = randomUUID();
const projectId = randomUUID();
const taskId = randomUUID();
const msgId = randomUUID();
const pendingActionId = randomUUID();
const settledActionId = randomUUID();
const failedActionId = randomUUID();
const captureActionId = randomUUID();
const intentId = randomUUID();
const turnId = randomUUID();
const deftyActionId = randomUUID();
const deftyUser = randomUUID();
const deftyId = randomUUID();
/** Decides an action; shares no room with the guest. */
const decider = randomUUID();

before(async () => {
  await c.connect();
  await c.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Guest Agent Names', $2)`, [org, `gan-${run}`]);
  for (const [id, role] of Object.entries(roles)) {
    await c.query(
      `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, 'human', false, 'hash')`,
      [id, `gan-${run}-${role}@test.local`, `GAN ${role} ${run}`],
    );
    await c.query(
      `INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`,
      [org, id, role],
    );
  }
  await c.query(
    `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, 'agent', true, 'hash')`,
    [agentUser, `gan-${run}-agent@test.local`, AGENT_NAME],
  );
  await c.query(
    `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, $3, 'human', false, 'hash')`,
    [decider, `gan-${run}-decider@test.local`, DECIDER_NAME],
  );
  await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'admin', true)`, [org, decider]);
  await c.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, avatar_url, system_prompt, is_active, is_deleted, created_by)
     VALUES ($1, $2, $3, $4, $5, 'custom', $6, 'Helpful agent', true, false, $7)`,
    [agentId, org, agentUser, AGENT_NAME, AGENT_SLUG, AGENT_AVATAR, member],
  );
  await c.query(`UPDATE users SET agent_employee_id = $1 WHERE id = $2`, [agentId, agentUser]);

  // guestRoom is public so the agent retains read authority even after leaving space_members;
  // guest and agent share no room in space_members at the start.
  await c.query(
    `INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES
      ($1, $3, 'gan guest room', 'public', $4, false),
      ($2, $3, 'gan other room', 'private', $4, false)`,
    [guestRoom, otherRoom, org, member],
  );
  for (const [room, user] of [[guestRoom, guest], [guestRoom, member], [otherRoom, member], [otherRoom, agentUser]]) {
    await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, user]);
  }

  const prefix = `G${run.slice(0, 4).toUpperCase()}`;
  await c.query(
    `INSERT INTO projects (id, org_id, name, prefix, task_counter) VALUES ($1, $2, $3, $4, 10)`,
    [projectId, org, `gan ${prefix}`, prefix],
  );
  await c.query(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [projectId, guestRoom]);
  await c.query(
    `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, status) VALUES ($1, $2, $3, 1, $4, $5, 'todo')`,
    [taskId, org, projectId, `gan task ${run}`, member],
  );

  await c.query(
    `INSERT INTO messages (id, org_id, space_id, user_id, content, is_deleted) VALUES ($1, $2, $3, $4, 'please post an update', false)`,
    [msgId, org, guestRoom, member],
  );

  // 1. Settled action in guestRoom (reached by recent, settled-by-space, /actions/:id, dashboard).
  await c.query(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, action, source, params, result, approval_tier, approval_status, approved_by_user_id, approved_at, executed_at)
     VALUES ($1, $2, $3, $4, $5, 'post_message', 'mcp', $6::jsonb, $7::jsonb, 'quick', 'approved', $3, NOW(), NOW())`,
    [settledActionId, org, member, agentId, msgId,
      JSON.stringify({ space_id: guestRoom, content: 'done update', ...ASKED_BY }),
      JSON.stringify({ space_id: guestRoom, message_id: msgId })],
  );
  await c.query(
    `INSERT INTO action_receipts (id, org_id, action_id, employee_id, proposer, proposer_id, approver_id, decision, action_name, action_params_json, result_json, signature_hmac)
     VALUES (gen_random_uuid()::text, $1, $2, $3, 'employee', $3, $4, 'approved', 'post_message', $5::jsonb, NULL, 'test-signature')`,
    [org, settledActionId, agentId, decider, JSON.stringify({ space_id: guestRoom, content: 'done update', ...ASKED_BY })],
  );

  await c.query(
    `INSERT INTO agent_session_turns (id, org_id, employee_id, trigger_kind, space_id, triggering_message_id, input_messages_json, latency_ms, result)
     VALUES ($1, $2, $3, 'mention', $4, $5, '[]'::jsonb, 10, 'success')`,
    [turnId, org, agentId, guestRoom, msgId],
  );

  // What the guest asked Defty for, under the workspace's Defty row, which is in no room with them either.
  await c.query(
    `INSERT INTO users (id, email, name, kind, is_agent, password_hash) VALUES ($1, $2, 'Defty', 'agent', true, 'hash')`,
    [deftyUser, `gan-${run}-defty@test.local`],
  );
  await c.query(
    `INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, runtime_kind, is_byoa, system_prompt, is_active, is_deleted, created_by)
     VALUES ($1, $2, $3, 'Defty', 'defty-system', 'custom', 'defty_system', false, 'Workspace assistant', true, true, $4)`,
    [deftyId, org, deftyUser, member],
  );
  await c.query(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, action, source, params, result, approval_tier, approval_status, approved_by_user_id, approved_at, executed_at)
     VALUES ($1, $2, $3, $4, $5, 'post_message', 'native', $6::jsonb, $7::jsonb, 'quick', 'approved', $3, NOW(), NOW())`,
    [deftyActionId, org, guest, deftyId, msgId, JSON.stringify({ space_id: guestRoom, content: 'from defty' }), JSON.stringify({ space_id: guestRoom, message_id: msgId })],
  );

  // 2. Failed approved action in guestRoom (reached by recent, /actions/:id, dashboard attention agent_error).
  await c.query(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, action, source, params, approval_tier, approval_status, approved_by_user_id, approved_at, executed_at, error)
     VALUES ($1, $2, $3, $4, $5, 'post_message', 'mcp', $6::jsonb, 'quick', 'approved', $3, NOW(), NOW(), 'delivery failed')`,
    [failedActionId, org, member, agentId, msgId,
      JSON.stringify({ space_id: guestRoom, content: 'failed update', ...ASKED_BY })],
  );

  // 3. Pending action in guestRoom (reached by member in pending, pending-by-space, attention, inbox, dashboard attention agent_approval).
  await c.query(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, action, source, params, approval_tier, approval_status)
     VALUES ($1, $2, $3, $4, $5, 'post_message', 'mcp', $6::jsonb, 'full', 'pending')`,
    [pendingActionId, org, member, agentId, msgId,
      JSON.stringify({ space_id: guestRoom, content: 'pending update', caller_employee_slug: AGENT_SLUG })],
  );
  for (const recipient of [member, guest]) {
    await c.query(
      `INSERT INTO attention_items (id, org_id, user_id, kind, lane, state, dedupe_key, source_type, source_id, title)
       VALUES (gen_random_uuid()::text, $1, $2, 'approval', 'needs_you', 'open_unseen', $3, 'agent_action', $4, 'Approval needed')`,
      [org, recipient, `approval:${pendingActionId}`, pendingActionId],
    );
  }

  // 4. Work intent in guestRoom with converted capture action (reached by guest and member in /api/work-intents).
  await c.query(
    `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, message_id, action, source, params, result, approval_tier, approval_status, approved_by_user_id, approved_at, executed_at)
     VALUES ($1, $2, $3, $4, $5, 'create_task', 'defty_capture', $6::jsonb, $7::jsonb, 'quick', 'approved', $3, NOW(), NOW())`,
    [captureActionId, org, member, agentId, msgId,
      JSON.stringify({ title: 'Captured task', resolved_project_id: projectId, source_space_id: guestRoom, source_message_id: msgId, source_user_id: member, ...ASKED_BY }),
      JSON.stringify({ task_id: taskId, project_id: projectId })],
  );
  await c.query(
    `INSERT INTO work_intents (id, org_id, space_id, source_message_id, source_user_id, agent_employee_id, kind, status, title, proposed_action, proposed_params, dedupe_key, converted_action_id, converted_task_id)
     VALUES ($1, $2, $3, $4, $5, $6, 'task_candidate', 'converted', 'Captured task', 'create_task', $10::jsonb, $7, $8, $9)`,
    [intentId, org, guestRoom, msgId, member, agentId, `gan-intent-${run}`, captureActionId, taskId, JSON.stringify({ title: 'Captured task', ...ASKED_BY })],
  );
});

after(async () => {
  await c.query(`DELETE FROM attention_events WHERE org_id = $1`, [org]).catch(() => {});
  await c.query(`DELETE FROM attention_items WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM work_intents WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM agent_session_turns WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM action_receipts WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM agent_actions WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM messages WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM tasks WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM project_spaces WHERE project_id = $1`, [projectId]);
  await c.query(`DELETE FROM projects WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM space_members WHERE space_id IN ($1, $2)`, [guestRoom, otherRoom]);
  await c.query(`DELETE FROM spaces WHERE org_id = $1`, [org]);
  await c.query(`UPDATE users SET agent_employee_id = NULL WHERE id = $1`, [agentUser]);
  await c.query(`DELETE FROM agent_employees WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [org]);
  await c.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [[member, guest, agentUser, decider, deftyUser]]);
  await c.query(`DELETE FROM orgs WHERE id = $1`, [org]);
  await c.end();
});

function app(viewer: string) {
  const hono = new Hono();
  hono.use('*', async (ctx, next) => {
    ctx.set('user', { id: viewer, org_id: org, email: `gan-${run}-${roles[viewer]}@test.local`, sid: 's', role: roles[viewer] } as never);
    await next();
  });
  hono.route('/api/agent', agentRoutes);
  hono.route('/api/agent-employees', agentEmployeeRoutes);
  hono.route('/api/dashboard', dashboardRoutes);
  hono.route('/api/attention', attentionRoutes);
  hono.route('/api/inbox', inboxRoutes);
  hono.route('/api/work-intents', workIntentRoutes);
  return hono;
}

async function get(viewer: string, path: string) {
  const res = await app(viewer).request(path);
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  assert.equal(res.status, 200, `${path}: ${text}`);
  return { status: res.status, text, body };
}

/**
 * Every answer that gives a guest an action of an agent, the row looked at,
 * and what a member reads in it of who asked. `guest`: what a guest who shares
 * a room with the agent reads, where that is less.
 */
const READS: Array<{ of: string; path: string; row: string; member: string[]; guest?: string[] }> = [
  { of: 'recent actions', path: '/api/agent/actions/recent?limit=20', row: settledActionId, member: [AGENT_NAME, AGENT_SLUG, AGENT_AVATAR, agentId] },
  { of: 'what was settled in a room', path: `/api/agent/actions/settled-by-space?space_id=${guestRoom}`, row: settledActionId, member: [AGENT_NAME, AGENT_SLUG, AGENT_AVATAR, agentId] },
  { of: 'one action', path: `/api/agent/actions/${settledActionId}`, row: settledActionId, member: [AGENT_NAME, AGENT_SLUG, AGENT_AVATAR, agentId] },
  { of: 'the action log', path: '/api/agent/actions', row: captureActionId, member: [AGENT_SLUG, agentId] },
  { of: 'a receipt', path: `/api/agent/actions/${settledActionId}/receipt`, row: settledActionId, member: [AGENT_NAME, AGENT_SLUG, agentId], guest: [AGENT_NAME, agentId] },
  { of: 'Home', path: '/api/dashboard?tz=UTC', row: failedActionId, member: [AGENT_NAME, AGENT_SLUG] },
  { of: 'the activity on Home', path: '/api/dashboard/agent-activity', row: captureActionId, member: [AGENT_SLUG, agentId] },
  { of: 'captures', path: '/api/work-intents?limit=50', row: intentId, member: [AGENT_NAME, AGENT_SLUG, agentId] },
  { of: 'one capture', path: `/api/work-intents/${intentId}`, row: intentId, member: [AGENT_SLUG, agentId] },
];
const WHO_ASKED = [AGENT_NAME, AGENT_SLUG, AGENT_AVATAR, agentId];
const shownIn = (text: string) => WHO_ASKED.filter((value) => text.includes(value));
/** Everything an answer says about one action or capture, wherever it stands in it. */
function about(body: unknown, id: string): string {
  const found: unknown[] = [];
  const look = (value: any) => {
    if (!value || typeof value !== 'object') return;
    if (value.id === id || value.action_id === id) found.push(value);
    else for (const inner of Object.values(value)) look(inner);
  };
  look(body);
  assert.ok(found.length > 0, `${id} is in the answer`);
  return JSON.stringify(found);
}

async function whileInTheRoom(people: string[], check: () => Promise<void>) {
  for (const person of people) await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [guestRoom, person]);
  try { await check(); } finally {
    await c.query(`DELETE FROM space_members WHERE space_id = $1 AND user_id = ANY($2::text[])`, [guestRoom, people]);
  }
}

for (const read of READS) {
  test(`${read.of}: a guest reads which agent asked when they share a room with it, a member always does`, async () => {
    assert.deepEqual(new Set(shownIn(about((await get(member, read.path)).body, read.row))), new Set(read.member));

    const asGuest = await get(guest, read.path);
    assert.deepEqual(shownIn(about(asGuest.body, read.row)), []);
    assert.deepEqual(shownIn(asGuest.text), [], 'nor anywhere else in the answer');

    await whileInTheRoom([agentUser], async () => {
      assert.deepEqual(new Set(shownIn(about((await get(guest, read.path)).body, read.row))), new Set(read.guest ?? read.member));
    });
  });
}

test('the rest of an action reads the same to a guest who is not told which agent asked', async () => {
  const { actions } = (await get(guest, '/api/agent/actions/recent?limit=20')).body;
  const row = actions.find((action: any) => action.id === settledActionId);
  assert.deepEqual(
    [row.agent_employee_id, row.employee_name, row.employee_slug, row.employee_avatar, row.proposer],
    [null, null, null, null, 'employee'],
  );
  // What this one holds is told to the guest too.
  assert.deepEqual(actions.find((action: any) => action.id === captureActionId).params, {
    title: 'Captured task', resolved_project_id: projectId, source_space_id: guestRoom, source_message_id: msgId, source_user_id: member,
  });
  const home = (await get(guest, '/api/dashboard?tz=UTC')).body;
  const failed = home.attention.find((item: any) => item.kind === 'agent_error' && item.action_id === failedActionId);
  assert.deepEqual([failed.title, failed.employee_slug], ['Agent action failed: post_message', null]);
  const activity = (await get(member, '/api/dashboard?tz=UTC')).body.agent_activity.find((action: any) => action.id === failedActionId);
  assert.equal('agent_employee_id' in activity, false, 'Home answers with the fields it had');
});

test('a guest is told of Defty in what they asked it for', async () => {
  const { actions } = (await get(guest, '/api/agent/actions/recent?limit=20')).body;
  const row = actions.find((action: any) => action.id === deftyActionId);
  assert.deepEqual([row.agent_employee_id, row.employee_name, row.proposer], [deftyId, 'Defty', 'defty']);
});

test('Defty tells a guest of the agents they share a room with', async () => {
  const asked = async (viewer: string) => (await executeToolCall('get_agent_activity', { limit: 100 }, org, viewer)).result;
  assert.deepEqual(shownIn(about(await asked(member), captureActionId)), [AGENT_SLUG, agentId]);
  const answer = await asked(guest);
  assert.deepEqual(shownIn(about(answer, captureActionId)), []);
  assert.deepEqual(shownIn(JSON.stringify(answer)), []);
  await whileInTheRoom([agentUser], async () => assert.deepEqual(shownIn(about(await asked(guest), captureActionId)), [AGENT_SLUG, agentId]));
});

test('a conversation with an agent, and its download, tell a guest that it was that agent', async () => {
  const conversation = randomUUID();
  const said = randomUUID();
  const asked = randomUUID();
  await c.query(`INSERT INTO spaces (id, org_id, name, type, created_by, is_archived) VALUES ($1, $2, 'gan conversation', 'agent_conversation', $3, false)`, [conversation, org, guest]);
  for (const user of [guest, agentUser]) await c.query(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [conversation, user]);
  try {
    await c.query(`INSERT INTO messages (id, org_id, space_id, user_id, content, is_deleted) VALUES ($1, $2, $3, $4, 'please make a task', false)`, [said, org, conversation, guest]);
    await c.query(
      `INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, conversation_id, message_id, action, source, params, approval_tier, approval_status, executed_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'post_message', 'mcp', $7::jsonb, 'quick', 'approved', NOW())`,
      [asked, org, guest, agentId, conversation, said, JSON.stringify({ space_id: guestRoom, content: 'hello', caller_employee_slug: AGENT_SLUG })],
    );
    for (const path of [`/api/agent/conversations/${conversation}/messages`, `/api/agent/conversations/${conversation}/trace.json`]) {
      const row = about((await get(guest, path)).body, asked);
      assert.deepEqual(shownIn(row), [AGENT_SLUG], path);
      assert.equal(row.includes('agent_employee_id'), false, `${path} answers with the fields it had`);
    }
  } finally {
    await c.query(`DELETE FROM agent_actions WHERE id = $1`, [asked]);
    await c.query(`DELETE FROM messages WHERE space_id = $1`, [conversation]);
    await c.query(`DELETE FROM space_members WHERE space_id = $1`, [conversation]);
    await c.query(`DELETE FROM spaces WHERE id = $1`, [conversation]);
  }
});

test('a receipt names the people and agents its reader shares a room with', async () => {
  const who = async (viewer: string) => {
    const { receipt } = (await get(viewer, `/api/agent/actions/${settledActionId}/receipt`)).body;
    return [receipt.proposer_name, receipt.proposer_id, receipt.employee_id, receipt.approver_name, receipt.approver_id];
  };
  const everything = [AGENT_NAME, agentId, agentId, DECIDER_NAME, decider];
  assert.deepEqual(await who(member), everything);
  assert.deepEqual(await who(guest), ['Connected agent', null, null, 'A collaborator', null]);
  await whileInTheRoom([agentUser, decider], async () => assert.deepEqual(await who(guest), everything));
});

test('the receipt on a turn of an agent names its approver by the same rule', async () => {
  const path = `/api/agent-employees/${agentId}/turns/${turnId}/receipt`;
  const approver = async (viewer: string) => {
    const { action_id, receipt } = (await get(viewer, path)).body;
    return [action_id, receipt.employee_id, receipt.approver_id];
  };
  assert.deepEqual(await approver(member), [settledActionId, agentId, decider]);
  await whileInTheRoom([agentUser], async () => {
    assert.deepEqual(await approver(guest), [settledActionId, agentId, null]);
    await whileInTheRoom([decider], async () => assert.deepEqual(await approver(guest), [settledActionId, agentId, decider]));
  });
});

test('the action log gives a guest no accounts of others', async () => {
  const people = async (viewer: string) => {
    const row = (await get(viewer, '/api/agent/actions')).body.find((action: any) => action.id === settledActionId);
    return [row.user_id, row.approved_by_user_id];
  };
  assert.deepEqual(await people(member), [member, member]);
  assert.deepEqual(await people(guest), [null, null]);
});

test('what waits for a decision is listed to its reviewers, with the agent, and to no guest', async () => {
  for (const path of [
    '/api/agent/actions/pending',
    `/api/agent/actions/pending-by-space?space_id=${guestRoom}`,
    '/api/attention?lane=needs_you',
    '/api/inbox?kind=pending_approval',
  ]) {
    const asMember = await get(member, path);
    assert.ok(asMember.text.includes(pendingActionId) && asMember.text.includes(AGENT_NAME), path);
    const asGuest = await get(guest, path);
    assert.equal(asGuest.text.includes(pendingActionId), false, path);
    assert.deepEqual(shownIn(asGuest.text), [], path);
  }
});
