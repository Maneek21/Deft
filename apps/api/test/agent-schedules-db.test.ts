/** Schedules that start an agent: who may manage them, what a run posts, and when one is passed over or stops. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { agentSchedules } from '@deft/db/agent-schedules';
import { closeDb, db } from '../src/lib/db.js';
import { getAgentChannelPrincipal, listPendingChannelEvents } from '../src/lib/agent-channel.js';
import { PERSONAL_PROGRAM_CAPABILITY } from '../src/lib/agent-personal-program.js';
import { endAgentsOfDepartedInTx, takeOverAgent } from '../src/lib/agent-ownership.js';
import { runDueSchedules } from '../src/lib/agent-schedules.js';
import { parseMentions } from '../src/lib/mentions.js';
import { fetchUnread } from '../src/lib/mcp-tools/messages.js';
import { sendMessage } from '../src/lib/mcp-tools/writes.js';
import { storedMessagePreview } from '../src/lib/preview-cut.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { agentScheduleRoutes } from '../src/routes/agent-schedules.js';
import { memberRoutes } from '../src/routes/members.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { handleAgentEmployeeMessage } from '../src/workers/handlers/agent-employee-message.js';
import { checkUpkeep } from '../src/workers/upkeep-check.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() };
type Workspace = Awaited<ReturnType<typeof createAgentAccessWorkspace>>;
type Agent = Awaited<ReturnType<Workspace['agent']>>;
let ws: Workspace, other: Workspace;
let owner: string, admin: string, member: string, guest: string;

before(async () => {
  if (options.skip) return;
  ws = await createAgentAccessWorkspace('Schedules');
  other = await createAgentAccessWorkspace('Another workspace');
  owner = await ws.person('Olive', 'owner');
  admin = await ws.person('Ada', 'admin');
  member = await ws.person('Mo');
  guest = await ws.person('Gus', 'guest');
});

after(async () => {
  await ws?.drop();
  await other?.drop();
  await closeDb();
});

async function request(actor: string, method: string, path: string, body?: object, orgId = ws.orgId) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, email: `${actor}@test.invalid`, sid: randomUUID(), org_id: orgId, role: 'owner' });
    await next();
  });
  app.route('/schedules', agentScheduleRoutes).route('/agents', agentEmployeeRoutes).route('/spaces', spaceRoutes).route('/members', memberRoutes);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as Record<string, any> };
}

const timing = { repeats: 'daily', time_of_day: '09:00', timezone: 'Europe/Berlin' };
const fields = (agent: Agent, room: string, changes: object = {}) => ({ agent_employee_id: agent.id, space_id: room, prompt: 'List what is late', ...timing, ...changes });

/** An ordinary agent that answers only `whose`, as Claude Code and Codex do. */
async function personal(whose: string, runtime = 'codex') {
  const agent = await ws.agent('Helper', whose, { preset: 'private' });
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${runtime} WHERE id = ${agent.id}`);
  return agent;
}
/** The server's mark of a member's own Claude or Codex (lib/personal-agent-rule.ts). */
const mark = (agent: Agent) => ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = coalesce(heartbeat_overrides, '{}'::jsonb) || '{"personal_agent":"codex"}' WHERE id = ${agent.id}`);

/** A shared agent that `whose` made. */
async function helper(whose: string, runtime = 'hermes') {
  const agent = await ws.agent('Helper', whose);
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${runtime} WHERE id = ${agent.id}`);
  return agent;
}

/** The same for an agent that answers only its owner, here a member, and for a shared one, here with an admin. */
function forBoth(name: string, work: (agent: Agent, whose: string, another: () => Promise<Agent>) => Promise<void>) {
  for (const [kind, who, create] of [['its owner\'s Codex', () => member, personal], ['a shared agent', () => admin, helper]] as const) {
    test(`${name} (${kind})`, options, async () => work(await create(who()), who(), () => create(who())));
  }
}

async function make(agent: Agent, room: string, whose: string, changes: object = {}) {
  const made = await request(whose, 'POST', '/schedules', fields(agent, room, changes));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return made.body.schedule.id as string;
}

const row = async (id: string) => (await db.select().from(agentSchedules).where(eq(agentSchedules.id, id)))[0]!;
/** Due by the database's clock and by the server's, which may be some seconds behind it. */
const JUST_NOW = sql`now() - interval '10 seconds'`;
/** Runs the schedule as if its time had come `minutesAgo`. */
async function due(id: string, minutesAgo = 0) {
  await ws.run(sql`UPDATE agent_schedules SET next_run_at = ${JUST_NOW} - ${minutesAgo} * interval '1 minute' WHERE id = ${id}`);
  await runDueSchedules();
  return row(id);
}
const posted = async (room: string) => (await ws.run(sql`SELECT id, user_id, content, parent_id, metadata FROM messages
  WHERE space_id = ${room} AND metadata->>'kind' IS DISTINCT FROM 'system_note' ORDER BY created_at, id`)).rows as Array<{ id: string; user_id: string; content: string; metadata: any }>;
async function deliver(messageId: string) {
  const jobs = (await ws.run(sql`SELECT id, name, data FROM job_queue WHERE org_id = ${ws.orgId} AND name = 'agent-employee-message'
    AND data->>'messageId' = ${messageId}`)).rows as Array<{ id: string; name: string; data: any }>;
  for (const job of jobs) await handleAgentEmployeeMessage({ ...job, attempts: 0 });
  return jobs.length;
}
const answer = (messageId: string) => ws.run(sql`UPDATE agent_channel_events SET status = 'completed' WHERE org_id = ${ws.orgId} AND source_id = ${messageId}`);
const notices = async (userId: string) => (await ws.run(sql`SELECT title, body, link FROM notifications WHERE org_id = ${ws.orgId} AND user_id = ${userId}
  AND metadata->>'subtype' = 'agent_schedule' ORDER BY created_at`)).rows as Array<{ title: string; body: string; link: string }>;

test('the owner of an agent that answers only them has its schedules, the workspace\'s owner and admins those of a shared one, and nobody those of a member\'s own', options, async () => {
  const own = await personal(member);
  const admins = await personal(admin, 'claude_code');
  const connected = await helper(admin, 'custom_mcp');
  // One that is known to be somebody's own program only by what it said when it connected.
  await ws.run(sql`INSERT INTO agent_channel_connections (id, org_id, agent_employee_id, metadata) VALUES (${randomUUID()}, ${ws.orgId}, ${connected.id}, ${JSON.stringify({ runtime_capabilities: [PERSONAL_PROGRAM_CAPABILITY] })}::jsonb)`);
  const marked = [await personal(member), await personal(admin, 'claude_code')];
  for (const agent of marked) await mark(agent);
  const shared = await ws.agent('Shared', member);
  const room = await ws.room('public', [owner, admin, member, guest, ...[own, admins, connected, ...marked, shared].map(agent => agent.userId)]);
  const removed = await ws.person('Rae', 'admin');
  await ws.join(room, removed);
  await ws.run(sql`UPDATE org_members SET is_active = false WHERE user_id = ${removed}`);
  const stranger = await other.person('Sam', 'owner');
  const plain = await ws.person('Pat');
  await ws.join(room, plain);
  // Who may: on the member's agent, on the admin's two, and on the shared one the member made.
  const people: Array<[string, string, number, number, number]> = [
    ['owner', owner, 403, 403, 201], ['admin', admin, 403, 201, 201], ['the member who made two of them', member, 201, 403, 403], ['another member', plain, 403, 403, 403],
    ['guest', guest, 403, 403, 403], ['removed admin', removed, 403, 403, 403], ['the agent', own.userId, 403, 403, 403],
  ];
  for (const [who, actor, forOwn, forAdmins, forShared] of people) {
    for (const [agent, expected] of [[own, forOwn], [admins, forAdmins], [connected, forAdmins], [marked[0]!, 404], [marked[1]!, 404], [shared, forShared]] as const) {
      const made = await request(actor, 'POST', '/schedules', fields(agent, room));
      assert.equal(made.status, expected, `${who} creates: ${JSON.stringify(made.body)}`);
      if (expected !== 201) assert.deepEqual(Object.keys(made.body).sort(), ['code', 'error']);
      if (expected === 404) assert.equal(made.body.code, 'NOT_FOUND');
      const list = await request(actor, 'GET', `/schedules?agent_employee_id=${agent.id}`);
      assert.equal(list.status, expected === 201 ? 200 : expected, `${who} lists`);
      if (list.status === 200) assert.equal(list.body.agent.own_program, agent !== shared);
    }
  }
  assert.equal((await ws.run(sql`SELECT 1 FROM agent_schedules WHERE agent_employee_id IN (${marked[0]!.id}, ${marked[1]!.id})`)).rows.length, 0);
  assert.equal((await request(stranger, 'POST', '/schedules', fields(shared, room), other.orgId)).status, 404);
  assert.equal((await request(stranger, 'GET', `/schedules?agent_employee_id=${shared.id}`, undefined, other.orgId)).status, 404);

  const id = await make(own, room, member);
  const theirs = await make(shared, room, owner);
  for (const [path, method, body] of [['', 'PATCH', { prompt: 'Something else' }], ['/resume', 'POST'], ['/run', 'POST'], ['/keep-going', 'POST'], ['/pause', 'POST'], ['', 'DELETE']] as const) {
    for (const [schedule, others] of [[id, [owner, admin, plain, guest, removed, own.userId]], [theirs, [member, plain, guest, removed, shared.userId]]] as const) {
      for (const actor of others) assert.equal((await request(actor, method, `/schedules/${schedule}${path}`, body)).status, 403, `${method} ${path}`);
      assert.equal((await request(stranger, method, `/schedules/${schedule}${path}`, body, other.orgId)).status, 404);
    }
  }
  for (const schedule of [id, theirs]) assert.deepEqual([(await row(schedule)).status, (await row(schedule)).prompt], ['active', 'List what is late']);
  // Another manager of a shared agent may stop a schedule, never speak through it.
  for (const [path, method, body] of [['', 'PATCH', { prompt: 'Something else' }], ['/run', 'POST'], ['/resume', 'POST'], ['/keep-going', 'POST']] as const) {
    assert.equal((await request(admin, method, `/schedules/${theirs}${path}`, body)).status, 403, `${method} ${path}`);
  }
  assert.equal((await posted(room)).length, 0);
  assert.equal((await request(admin, 'POST', `/schedules/${theirs}/pause`)).status, 200);
  assert.equal((await request(admin, 'DELETE', `/schedules/${theirs}`)).status, 200);
  assert.equal((await request(owner, 'POST', `/schedules/${theirs}/resume`)).status, 404);
});

test('an agent key opens none of the schedule routes', options, async () => {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/schedules', agentScheduleRoutes);
  for (const key of ['deft_mcp_agent-key', 'dch_agent-key']) {
    assert.equal((await app.request('/schedules?agent_employee_id=x', { headers: { authorization: `Bearer ${key}` } })).status, 401);
  }
});

forBoth('the room must be one that both can post in, and hidden rooms look like missing ones', async (agent, whose) => {
  const both = await ws.room('private', [whose, agent.userId]);
  const onlyMe = await ws.room('private', [whose]);
  const onlyAgent = await ws.room('public', [agent.userId]);
  const publicRoom = await ws.room('public', [whose]);
  const dm = await ws.room('dm', [whose, agent.userId]);
  const archived = await ws.room('public', [whose, agent.userId]);
  await ws.run(sql`UPDATE spaces SET is_archived = true WHERE id = ${archived}`);
  const elsewhere = await other.room('public', []);
  for (const room of [onlyMe, onlyAgent, archived, elsewhere, 'missing']) {
    const made = await request(whose, 'POST', '/schedules', fields(agent, room));
    assert.equal(made.status, 400);
    assert.equal(made.body.code, 'ROOM_UNAVAILABLE');
  }
  const { body } = await request(whose, 'GET', `/schedules?agent_employee_id=${agent.id}`);
  const offered = new Set(body.rooms.map((room: { id: string }) => room.id));
  assert.deepEqual([both, publicRoom, dm].map(id => offered.has(id)), [true, true, true]);
  assert.deepEqual([onlyMe, onlyAgent, archived, elsewhere].map(id => offered.has(id)), [false, false, false, false]);
  for (const room of [both, publicRoom, dm]) await make(agent, room, whose);
});

forBoth('input that is not a schedule is refused', async (agent, whose) => {
  const room = await ws.room('private', [whose, agent.userId]);
  for (const changes of [
    { prompt: '  ' }, { prompt: 'x'.repeat(4001) }, { time_of_day: '24:00' }, { time_of_day: '9:00' }, { timezone: 'Mars/Base' }, { repeats: 'hourly' },
    { repeats: 'weekly' }, { repeats: 'weekly', weekdays: [] }, { repeats: 'weekly', weekdays: [7] }, { repeats: 'monthly' }, { repeats: 'monthly', month_day: 32 },
  ]) {
    const made = await request(whose, 'POST', '/schedules', fields(agent, room, changes));
    assert.equal(made.status, 400, JSON.stringify(changes));
    assert.equal(made.body.code, 'VALIDATION_ERROR');
  }
  const id = await make(agent, room, whose, { repeats: 'weekly', weekdays: [5, 1, 1] });
  assert.deepEqual((await row(id)).weekdays, [1, 5]);
  const edited = await request(whose, 'PATCH', `/schedules/${id}`, { repeats: 'monthly', month_day: 31, time_of_day: '07:15', timezone: 'Asia/Tokyo' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const saved = await row(id);
  assert.deepEqual([saved.repeats, saved.weekdays, saved.month_day, saved.prompt], ['monthly', null, 31, 'List what is late']);
  assert.equal(saved.next_run_at!.toISOString().slice(11, 16), '22:15');
});

for (const runtime of ['codex', 'claude_code', 'hermes', 'custom_mcp']) {
  test(`a run posts the prompt as its owner and reaches ${runtime}`, options, async () => {
    const own = runtime === 'codex' || runtime === 'claude_code';
    const whose = own ? member : admin;
    const agent = await (own ? personal : helper)(whose, runtime);
    const room = await ws.room('private', [member, admin, agent.userId]);
    const id = await make(agent, room, whose, { prompt: 'Compare <b>A & B</b>\nthen tell <@someone|Someone>' });
    const done = await due(id);
    const [message, ...more] = await posted(room);
    assert.equal(more.length, 0);
    assert.equal(message!.user_id, whose);
    assert.deepEqual(message!.metadata, { schedule: { id } });
    assert.ok(message!.content.includes(`<@${agent.userId}|Helper>`), message!.content);
    assert.ok(message!.content.includes('Compare &lt;b&gt;A &amp; B&lt;/b&gt;'), 'the prompt is text, never markup');
    assert.ok(!message!.content.includes('<@someone|'), 'and names nobody else');
    assert.equal(done.last_message_id, message!.id);
    assert.ok(done.next_run_at! > new Date());
    assert.equal(await deliver(message!.id), 1);
    const principal = await getAgentChannelPrincipal(agent.id, ws.orgId);
    if (runtime === 'custom_mcp') {
      const unread = await fetchUnread({}, { org_id: ws.orgId, employee_id: agent.id, employee_slug: 'helper', trust_level: 'standard' });
      assert.ok(unread.content[0]!.text.includes(message!.id));
    } else {
      const events = await listPendingChannelEvents({ principal: principal!, workerId: 'window' });
      assert.deepEqual(events.map(event => [event.kind, event.source_id, event.actor_user_id, event.thread_id]), [['message.created', message!.id, whose, message!.id]]);
    }
    assert.equal((await ws.run(sql`SELECT 1 FROM job_queue WHERE org_id = ${ws.orgId} AND name = 'message-alerts' AND data->>'messageId' = ${message!.id}`)).rows.length, 1);
  });
}

forBoth('two scans at once post one message', async (agent, whose) => {
  const room = await ws.room('private', [whose, agent.userId]);
  const id = await make(agent, room, whose);
  await ws.run(sql`UPDATE agent_schedules SET next_run_at = ${JUST_NOW} WHERE id = ${id}`);
  await Promise.all([runDueSchedules(), runDueSchedules(), runDueSchedules()]);
  assert.equal((await posted(room)).length, 1);
});

forBoth('a run waits for the answer to the one before, whichever way it is started', async (agent, whose) => {
  const room = await ws.room('private', [whose, agent.userId]);
  const id = await make(agent, room, whose);
  const first = (await due(id)).last_message_id!;
  assert.equal((await due(id)).last_message_id, first, 'before the agent was told of it');
  await deliver(first);
  const skipped = await due(id);
  assert.deepEqual([skipped.last_message_id, (await posted(room)).length], [first, 1]);
  assert.ok(skipped.last_skipped_at && skipped.next_run_at! > new Date());
  const now = await request(whose, 'POST', `/schedules/${id}/run`);
  assert.deepEqual([now.status, now.body.code], [409, 'STILL_WAITING']);
  const listed = (await request(whose, 'GET', `/schedules?agent_employee_id=${agent.id}`)).body.schedules[0];
  assert.deepEqual([listed.last_run.waiting, listed.last_run.message_id], [true, first]);
  await answer(first);
  assert.notEqual((await due(id)).last_message_id, first);
  await ws.run(sql`UPDATE messages SET is_deleted = true WHERE space_id = ${room}`);
  const again = await Promise.all([1, 2, 3].map(() => request(whose, 'POST', `/schedules/${id}/run`)));
  assert.deepEqual(again.map(each => each.status).sort(), [200, 409, 409]);
});

forBoth('after downtime at most one run is made, and none that is an hour late', async (agent, whose) => {
  const room = await ws.room('private', [whose, agent.userId]);
  const id = await make(agent, room, whose);
  const late = await due(id, 61);
  assert.equal((await posted(room)).length, 0);
  assert.ok(late.next_run_at! > new Date() && late.status === 'active');
  await due(id, 59);
  await runDueSchedules();
  assert.equal((await posted(room)).length, 1);
});

forBoth('a run at the daily limit is held like any other question', async (agent, whose) => {
  const room = await ws.room('private', [whose, agent.userId]);
  await ws.run(sql`UPDATE agent_employees SET max_daily_actions = 1, daily_action_count = 1, daily_action_reset_at = now() WHERE id = ${agent.id}`);
  const id = await make(agent, room, whose);
  await deliver((await due(id)).last_message_id!);
  const principal = (await getAgentChannelPrincipal(agent.id, ws.orgId))!;
  assert.deepEqual(await listPendingChannelEvents({ principal, workerId: 'window' }), []);
  await due(id);
  assert.equal((await posted(room)).length, 1);
  await ws.run(sql`UPDATE agent_employees SET daily_action_count = 0 WHERE id = ${agent.id}`);
  assert.equal((await listPendingChannelEvents({ principal, workerId: 'window' })).length, 1);
});

forBoth('it stops, and says why, when the room is lost', async (agent, whose) => {
  for (const lose of [
    (room: string) => ws.run(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${whose}`),
    (room: string) => ws.run(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${agent.userId}`),
    (room: string) => ws.run(sql`UPDATE spaces SET is_archived = true WHERE id = ${room}`),
    (room: string) => ws.run(sql`UPDATE agent_schedules SET space_id = NULL WHERE space_id = ${room}`),
  ]) {
    const room = await ws.room('private', [whose, agent.userId]);
    const id = await make(agent, room, whose);
    const before = (await notices(whose)).length;
    await lose(room);
    const stopped = await due(id);
    assert.deepEqual([stopped.status, stopped.next_run_at, stopped.stop_reason], ['stopped', null, 'room']);
    assert.equal((await posted(room)).length, 0);
    assert.equal((await notices(whose)).length, before + 1);
    assert.equal((await request(whose, 'POST', `/schedules/${id}/resume`)).status, 400);
  }
  const listed = (await request(whose, 'GET', `/schedules?agent_employee_id=${agent.id}`)).body.schedules;
  assert.ok(listed.every((each: { stop_text: string }) => /room/.test(each.stop_text)));
  const room = await ws.room('private', [whose, agent.userId]);
  assert.equal((await request(whose, 'PATCH', `/schedules/${listed[0].id}`, { space_id: room })).status, 200);
  assert.equal((await request(whose, 'POST', `/schedules/${listed[0].id}/resume`)).status, 200);
  assert.equal((await row(listed[0].id)).status, 'active');
});

test('it stops for good when its person leaves, and nothing is posted as them', options, async () => {
  const leaver = await ws.person('Lee', 'admin');
  const own = await personal(leaver);
  const made = await helper(leaver);
  const shared = await ws.agent('Shared', owner);
  const room = await ws.room('private', [leaver, owner, own.userId, made.userId, shared.userId]);
  const ids = [await make(own, room, leaver), await make(made, room, leaver), await make(shared, room, leaver)];
  // Somebody else's schedule on an agent the leaver owns.
  const theirs = await ws.agent('Theirs', leaver);
  const admins = await make(theirs, await ws.room('private', [admin, theirs.userId]), admin);
  await db.transaction(async tx => {
    await endAgentsOfDepartedInTx(tx, ws.orgId, leaver, new Date());
    await tx.execute(sql`UPDATE org_members SET is_active = false WHERE user_id = ${leaver}`);
  });
  for (const id of ids) assert.deepEqual([(await row(id)).status, (await row(id)).stop_reason], ['stopped', 'owner_left']);
  assert.deepEqual([(await row(admins)).status, (await row(admins)).stop_reason], ['stopped', 'agent_owner']);
  // Coming back starts nothing again.
  await ws.run(sql`UPDATE org_members SET is_active = true WHERE user_id = ${leaver}`);
  await runDueSchedules();
  assert.equal((await posted(room)).length, 0);
  // Also when the departure did not reach it: the run itself looks.
  const late = await make(shared, room, leaver);
  await ws.run(sql`UPDATE org_members SET role = 'guest' WHERE user_id = ${leaver}`);
  assert.equal((await due(late)).status, 'stopped');
  assert.equal((await posted(room)).length, 0);
});

test('it stops when the agent changes hands, and the new owner sees no words of the old one', options, async () => {
  const leaver = await ws.person('Lou', 'admin');
  const agent = await ws.agent('Handed', leaver);
  const room = await ws.room('private', [leaver, admin, agent.userId]);
  const mine = await make(agent, room, admin);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = '{"owner_left":true}' WHERE id = ${agent.id}`);
  const taken = await takeOverAgent({ userId: owner, orgId: ws.orgId }, agent.id);
  assert.ok(taken.ok && taken.value.taken);
  assert.deepEqual([(await row(mine)).status, (await row(mine)).stop_reason], ['stopped', 'agent_owner']);
  const { schedules } = (await request(owner, 'GET', `/schedules?agent_employee_id=${agent.id}`)).body;
  assert.deepEqual([schedules[0].mine, schedules[0].prompt, schedules[0].room, schedules[0].last_run], [false, null, null, null]);

  for (const [moved, from, to] of [[await personal(member), member, admin], [await helper(admin), admin, owner]] as const) {
    const other = await ws.room('private', [from, moved.userId]);
    const id = await make(moved, other, from);
    await ws.run(sql`UPDATE agent_employees SET created_by = ${to} WHERE id = ${moved.id}`);
    assert.equal((await due(id)).status, 'stopped');
    assert.equal((await posted(other)).length, 0);
  }
});

test('it stops when its person may no longer manage the agent, and when the agent is deleted', options, async () => {
  const deputy = await ws.person('Dee', 'admin');
  const agent = await ws.agent('Shared', owner);
  const room = await ws.room('private', [deputy, agent.userId]);
  const id = await make(agent, room, deputy);
  await ws.run(sql`UPDATE org_members SET role = 'member' WHERE user_id = ${deputy}`);
  assert.deepEqual([(await due(id)).status, (await row(id)).stop_reason], ['stopped', 'not_allowed']);
  await ws.run(sql`UPDATE org_members SET role = 'admin' WHERE user_id = ${deputy}`);
  const second = await make(agent, room, deputy);
  await ws.run(sql`UPDATE agent_employees SET is_deleted = true, is_active = false WHERE id = ${agent.id}`);
  assert.equal((await due(second)).status, 'stopped');
  assert.equal((await posted(room)).length, 0);
});

forBoth('it ends after 90 days, with one notice a week before, unless its owner keeps it going', async (agent, whose) => {
  const room = await ws.room('private', [whose, agent.userId]);
  const id = await make(agent, room, whose);
  const days = (at: Date) => Math.round((at.getTime() - Date.now()) / 86_400_000);
  assert.equal(days((await row(id)).ends_at), 90);
  const before = (await notices(whose)).length;
  await runDueSchedules();
  assert.equal((await notices(whose)).length, before);
  await ws.run(sql`UPDATE agent_schedules SET ends_at = now() + interval '6 days' WHERE id = ${id}`);
  await Promise.all([runDueSchedules(), runDueSchedules()]);
  await runDueSchedules();
  assert.equal((await notices(whose)).length, before + 1);
  assert.equal((await request(whose, 'POST', `/schedules/${id}/keep-going`)).status, 200);
  assert.deepEqual([days((await row(id)).ends_at), (await row(id)).end_notice_at], [90, null]);
  await ws.run(sql`UPDATE agent_schedules SET ends_at = now(), next_run_at = ${JUST_NOW} WHERE id = ${id}`);
  await runDueSchedules();
  assert.deepEqual([(await row(id)).status, (await posted(room)).length], ['ended', 0]);
  assert.equal((await request(whose, 'POST', `/schedules/${id}/run`)).status, 409);
  assert.equal((await request(whose, 'POST', `/schedules/${id}/resume`)).status, 409);
  assert.equal((await request(whose, 'POST', `/schedules/${id}/keep-going`)).status, 200);
  assert.equal((await row(id)).status, 'active');
});

test('a manager of a shared agent who may not use it can stop its schedules, not add one', options, async () => {
  const agent = await ws.agent('Kept', admin, { preset: 'private' });
  const room = await ws.room('private', [owner, admin, agent.userId]);
  const refused = await request(owner, 'POST', '/schedules', fields(agent, room));
  assert.deepEqual([refused.status, refused.body.code], [403, 'AGENT_NOT_SHARED']);
  assert.equal((await request(owner, 'GET', `/schedules?agent_employee_id=${agent.id}`)).body.agent.can_add, false);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"workspace"}}' WHERE id = ${agent.id}`);
  const id = await make(agent, room, owner);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = '{"access_policy":{"preset":"private"}}' WHERE id = ${agent.id}`);
  assert.deepEqual([(await due(id)).status, (await row(id)).stop_reason, (await posted(room)).length], ['stopped', 'not_allowed', 0]);
  const stopText = async (actor: string) => (await request(actor, 'GET', `/schedules?agent_employee_id=${agent.id}`)).body.schedules[0].stop_text;
  assert.match(await stopText(owner), /^You /);
  assert.match(await stopText(admin), /^The person it belongs to /);
});

forBoth('a paused or deleted schedule does not run by itself', async (agent, whose) => {
  const room = await ws.room('private', [whose, agent.userId]);
  const id = await make(agent, room, whose);
  assert.equal((await request(whose, 'POST', `/schedules/${id}/pause`)).status, 200);
  assert.equal((await row(id)).next_run_at, null);
  await runDueSchedules();
  assert.equal((await posted(room)).length, 0);
  assert.equal((await request(whose, 'POST', `/schedules/${id}/run`)).status, 200);
  assert.deepEqual([(await posted(room)).length, (await row(id)).status], [1, 'paused']);
  assert.equal((await request(whose, 'POST', `/schedules/${id}/resume`)).status, 200);
  await ws.run(sql`UPDATE agent_schedules SET next_run_at = ${JUST_NOW} WHERE id = ${id}`);
  assert.equal((await request(whose, 'DELETE', `/schedules/${id}`)).status, 200);
  await runDueSchedules();
  assert.equal((await posted(room)).length, 1);
  assert.equal((await request(whose, 'GET', `/schedules?agent_employee_id=${agent.id}`)).body.schedules.length, 0);
});

test('agents that answer only their owner are listed for that owner, without a member\'s own Claude or Codex', options, async () => {
  const mine = await ws.person('Mia');
  const agent = await personal(mine, 'claude_code');
  await mark(await personal(mine));
  await ws.agent('Shared', mine);
  const list = async (actor: string) => (await request(actor, 'GET', '/schedules/agents')).body.agents;
  assert.deepEqual(await list(mine), [{ id: agent.id, name: 'Helper' }]);
  for (const actor of [guest, agent.userId]) assert.deepEqual(await list(actor), []);
  assert.ok(!(await list(owner)).some((each: { id: string }) => each.id === agent.id));
});

for (const [kind, who, create] of [['a Codex', () => member, personal], ['a shared agent', () => admin, helper]] as const) {
  test(`a schedule stops, and tells its person, when ${kind} is a member's own from then on`, options, async () => {
    const whose = who();
    const agent = await create(whose);
    const room = await ws.room('private', [whose, agent.userId]);
    const id = await make(agent, room, whose);
    const before = (await notices(whose)).length;
    await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = ${agent.id}`);
    await mark(agent);
    assert.deepEqual([(await due(id)).status, (await row(id)).stop_reason, (await posted(room)).length], ['stopped', 'personal', 0]);
    assert.deepEqual((await notices(whose)).slice(before).map(notice => [notice.body, notice.link]),
      [['The agent answers only its owner now, and such an agent has no schedules.', null]]);
    for (const [path, method] of [['/resume', 'POST'], ['/run', 'POST'], ['', 'DELETE']] as const) {
      assert.equal((await request(whose, method, `/schedules/${id}${path}`)).status, 404);
    }
  });
}

test('when a shared agent becomes its owner\'s Codex, only that owner\'s schedule goes on', options, async () => {
  const agent = await helper(admin);
  const room = await ws.room('private', [owner, admin, agent.userId]);
  const [ofOwner, theirs] = [await make(agent, room, admin), await make(agent, room, owner)];
  const [before, told] = [(await notices(admin)).length, (await notices(owner)).length];
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = 'codex' WHERE id = ${agent.id}`);
  assert.deepEqual([(await due(theirs)).status, (await row(theirs)).stop_reason, (await posted(room)).length], ['stopped', 'not_allowed', 0]);
  assert.deepEqual((await notices(owner)).slice(told).map(notice => [notice.body, notice.link]), [['You can no longer use or manage this agent.', null]]);
  assert.equal((await request(owner, 'POST', `/schedules/${theirs}/resume`)).status, 403);
  assert.equal((await due(ofOwner)).status, 'active');
  assert.deepEqual((await posted(room)).map(message => message.user_id), [admin]);
  assert.equal((await notices(admin)).length, before);
});

test('a notice links to where its person sees the schedules of that agent', options, async () => {
  for (const [agent, whose, page] of [[await personal(member), member, '/settings/mcp-access'], [await helper(admin), admin, null]] as const) {
    const room = await ws.room('private', [whose, agent.userId]);
    const id = await make(agent, room, whose);
    const before = (await notices(whose)).length;
    await ws.run(sql`UPDATE agent_schedules SET ends_at = now() + interval '6 days' WHERE id = ${id}`);
    await runDueSchedules();
    await ws.run(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${agent.userId}`);
    await due(id);
    const link = `${page ?? `/settings/agent-employees/${agent.id}/developer`}#schedules-${agent.id}`;
    assert.deepEqual((await notices(whose)).slice(before).map(notice => [notice.title, notice.link]),
      [['A schedule for Helper ends in a week', link], ['A schedule for Helper stopped', link]]);
  }
});

forBoth('the upkeep tick asks for a scan only while something is due', async (agent, whose) => {
  const room = await ws.room('private', [whose, agent.userId]);
  await runDueSchedules();
  const none = { cron: [], dedupe: [] };
  assert.equal((await checkUpkeep(none)).agentSchedules, false);
  const id = await make(agent, room, whose);
  assert.equal((await checkUpkeep(none)).agentSchedules, false);
  await ws.run(sql`UPDATE agent_schedules SET next_run_at = ${JUST_NOW} WHERE id = ${id}`);
  assert.equal((await checkUpkeep(none)).agentSchedules, true);
});

test('the time between checks may be up to a day on both settings', options, async () => {
  const agent = await ws.agent('Checker', owner);
  for (const [method, body] of [['PUT', 'heartbeat_interval_min'], ['PATCH', 'heartbeat_cadence_minutes']] as const) {
    for (const [minutes, status] of [[1440, 200], [1441, 400]] as const) {
      const res = await request(owner, method, `/agents/${agent.id}`, { [body]: minutes });
      assert.equal(res.status, status, `${method} ${minutes} ${JSON.stringify(res.body)}`);
    }
  }
});

test('a person who made a shared agent and is a member now has no schedules on it', options, async () => {
  const maker = await ws.person('Max', 'admin');
  const agent = await ws.agent('Shared', maker);
  const own = await personal(maker);
  const room = await ws.room('private', [maker, agent.userId, own.userId]);
  const [timed, paused, ofOwn] = [await make(agent, room, maker), await make(agent, room, maker), await make(own, room, maker)];
  await request(maker, 'POST', `/schedules/${paused}/pause`);
  await ws.run(sql`UPDATE org_members SET role = 'member' WHERE user_id = ${maker}`);
  assert.equal((await request(maker, 'GET', `/schedules?agent_employee_id=${agent.id}`)).status, 403);
  for (const [method, path, body] of [['POST', '', fields(agent, room)], ['PATCH', `/${timed}`, { prompt: 'x' }], ['POST', `/${timed}/run`], ['POST', `/${paused}/resume`],
    ['POST', `/${timed}/pause`], ['POST', `/${timed}/keep-going`], ['DELETE', `/${timed}`]] as const) {
    assert.equal((await request(maker, method, `/schedules${path}`, body)).status, 403, `${method} ${path}`);
  }
  const before = (await notices(maker)).length;
  assert.deepEqual([(await due(timed)).status, (await row(timed)).stop_reason], ['stopped', 'not_allowed']);
  assert.equal((await posted(room)).length, 0);
  const told = (await notices(maker)).slice(before);
  assert.deepEqual(told.map(notice => [notice.title, notice.link]), [['A schedule for Shared stopped', null]], 'the page is not theirs any more');
  assert.equal((await due(ofOwn)).status, 'active');
  assert.equal((await posted(room)).length, 1, 'their own Codex keeps its schedules');
});

for (const name of ['Ops > Infra', 'Bot <1>', 'R&D | Lab', '<@x|y>']) {
  forBoth(`an agent named ${name} is mentioned whole`, async (agent, whose) => {
    await ws.run(sql`UPDATE agent_employees SET name = ${name} WHERE id = ${agent.id}`);
    const room = await ws.room('private', [whose, agent.userId]);
    await due(await make(agent, room, whose, { prompt: 'Go' }));
    const [message] = await posted(room);
    const label = /^<p><@([^|]+)\|([^<>|]*)> Go<\/p>$/.exec(message!.content);
    assert.ok(label, message!.content);
    assert.equal(label[1], agent.userId);
    assert.deepEqual(parseMentions(message!.content).userIds, [agent.userId]);
    assert.ok(storedMessagePreview(message!.content).endsWith(' Go'));
    assert.equal(await deliver(message!.id), 1);
  });
}

forBoth('@all, @here and @channel in a prompt tell nobody as a mention', async (agent, whose) => {
  const room = await ws.room('private', [whose, owner, agent.userId]);
  const id = await make(agent, room, whose, { prompt: 'Tell @all and @here and @channel' });
  await ws.run(sql`DELETE FROM job_queue WHERE org_id = ${ws.orgId} AND name = 'message-alerts'`);
  await due(id);
  const [message] = await posted(room);
  assert.equal(await settleMessageAlerts(ws.orgId), 1);
  const told = (await ws.run(sql`SELECT user_id, type, title FROM notifications WHERE org_id = ${ws.orgId} AND link LIKE ${`%${message!.id}`}`)).rows;
  assert.deepEqual(told.filter(notice => notice.type === 'mention').map(notice => notice.user_id), [agent.userId], JSON.stringify(told));
  assert.ok(message!.content.includes('@all'));
});

test('an agent that is not in the public room yet is asked there, and its answer over polling lets the next run start', options, async () => {
  const agent = await helper(admin, 'custom_mcp');
  const room = await ws.room('public', [admin]);
  const id = await make(agent, room, admin);
  const first = (await due(id)).last_message_id!;
  assert.equal(await deliver(first), 1);
  assert.equal((await due(id)).last_message_id, first);
  const ctx = { org_id: ws.orgId, employee_id: agent.id, employee_slug: 'helper', trust_level: 'standard' } as const;
  const waiting = JSON.parse((await fetchUnread({}, ctx)).content[0]!.text as string);
  assert.ok(waiting.pending_actions.some((each: { params: object }) => JSON.stringify(each.params).includes(first)), JSON.stringify(waiting));
  const said = await sendMessage({ thread_id: first, content: 'Nothing is late.' } as never, ctx);
  assert.ok(!said.isError, JSON.stringify(said));
  const next = (await due(id)).last_message_id;
  assert.ok(next && next !== first);
  assert.equal((await posted(room)).filter(each => each.user_id === admin).length, 2);
});

test('removing an agent stops its schedules at once and tells their owners', options, async () => {
  for (const how of ['deleted', 'deleted, another shares its account', 'removed from the workspace'] as const) {
    const agent = await ws.agent('Gone', owner);
    if (how.includes('another')) {
      const sibling = await ws.agent('Stays', owner);
      await ws.run(sql`UPDATE agent_employees SET user_id = ${agent.userId} WHERE id = ${sibling.id}`);
    }
    const room = await ws.room('private', [owner, admin, agent.userId]);
    const [mine, theirs, paused] = [await make(agent, room, owner), await make(agent, room, admin), await make(agent, room, admin)];
    await request(admin, 'POST', `/schedules/${paused}/pause`);
    await ws.run(sql`UPDATE agent_schedules SET ends_at = now() + interval '5 days' WHERE id = ${paused}`);
    const before = [await notices(owner), await notices(admin)].map(each => each.length);
    const removed = how.startsWith('deleted') ? await request(owner, 'DELETE', `/agents/${agent.id}`) : await request(owner, 'DELETE', `/members/${agent.userId}`);
    assert.equal(removed.status, 200, `${how}: ${JSON.stringify(removed.body)}`);
    for (const id of [mine, theirs, paused]) assert.deepEqual([(await row(id)).status, (await row(id)).stop_reason, (await row(id)).next_run_at], ['stopped', 'agent_gone', null], how);
    await runDueSchedules();
    const told = [(await notices(owner)).slice(before[0]), (await notices(admin)).slice(before[1])];
    assert.deepEqual(told.map(each => each.length), [1, 2], how);
    for (const notice of told.flat()) assert.deepEqual([notice.title, notice.link], ['A schedule for Gone stopped', null]);
    assert.equal((await posted(room)).length, 0);
  }
});

test('a schedule that stops with its agent\'s owner tells its own person when they are still here', options, async () => {
  const leaver = await ws.person('Lia', 'admin');
  const agent = await ws.agent('Theirs', leaver);
  const room = await ws.room('private', [leaver, admin, agent.userId]);
  const [theirs, admins] = [await make(agent, room, leaver), await make(agent, room, admin)];
  const before = (await notices(admin)).length;
  const removed = await request(owner, 'DELETE', `/members/${leaver}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual([(await row(theirs)).stop_reason, (await row(admins)).stop_reason], ['owner_left', 'agent_owner']);
  assert.equal((await notices(admin)).length, before + 1);
  assert.equal((await notices(leaver)).length, 0);

  const second = await ws.agent('Taken', admin);
  const id = await make(second, await ws.room('private', [admin, second.userId]), admin);
  await ws.run(sql`UPDATE agent_employees SET heartbeat_overrides = '{"owner_left":true}' WHERE id = ${second.id}`);
  assert.equal((await request(owner, 'POST', `/agents/${second.id}/take-over`)).status, 200);
  assert.equal((await row(id)).stop_reason, 'agent_owner');
  assert.equal((await notices(admin)).length, before + 2);
});

test('a person made a guest is told that their schedules stopped', options, async () => {
  const person = await ws.person('Gia', 'admin');
  const shared = await ws.agent('Shared', owner);
  const id = await make(shared, await ws.room('private', [person, shared.userId]), person);
  assert.equal((await request(owner, 'PATCH', `/members/${person}`, { role: 'guest' })).status, 200);
  assert.deepEqual([(await row(id)).status, (await row(id)).stop_reason], ['stopped', 'owner_left']);
  const [notice, ...more] = await notices(person);
  assert.equal(more.length, 0);
  assert.deepEqual([notice!.body, notice!.link], ['You left the workspace or became a guest.', null]);
});

forBoth('Run now is refused once the last day is over', async (agent, whose) => {
  const room = await ws.room('private', [whose, agent.userId]);
  const id = await make(agent, room, whose);
  await ws.run(sql`UPDATE agent_schedules SET ends_at = now() - interval '1 minute' WHERE id = ${id}`);
  const refused = await request(whose, 'POST', `/schedules/${id}/run`);
  assert.deepEqual([refused.status, refused.body.code], [409, 'SCHEDULE_ENDED']);
  assert.equal((await posted(room)).length, 0);
});

test('the list asks the database the same number of times for one schedule and for ten, one after the other', options, async () => {
  const agent = await ws.agent('Busy', owner);
  const rooms = await Promise.all(Array.from({ length: 5 }, () => ws.room('private', [admin, owner, agent.userId])));
  const hidden = await ws.room('private', [admin, agent.userId]);
  await due(await make(agent, rooms[0]!, admin, { prompt: 'Seen' }));
  const { Client } = await import('pg');
  const original = Client.prototype.query;
  let asked = 0, running = 0, most = 0;
  const list = async () => {
    asked = 0; most = 0;
    Client.prototype.query = function (this: unknown, ...args: unknown[]) {
      asked += 1;
      most = Math.max(most, running += 1);
      // The pool passes a callback, a transaction's own connection awaits a promise.
      const callback = args.at(-1);
      if (typeof callback === 'function') args[args.length - 1] = (...result: unknown[]) => { running -= 1; callback(...result); };
      const answered = (original as (...all: unknown[]) => unknown).apply(this, args);
      if (typeof callback !== 'function') void (answered as Promise<unknown>).then(() => { running -= 1; }, () => { running -= 1; });
      return answered;
    } as never;
    try { return (await request(owner, 'GET', `/schedules?agent_employee_id=${agent.id}`)).body.schedules; } finally { Client.prototype.query = original; }
  };
  assert.equal((await list()).length, 1);
  const one = asked;
  for (let i = 0; i < 9; i += 1) await due(await make(agent, i < 4 ? hidden : rooms[i - 4]!, admin, { prompt: i < 4 ? 'Hidden' : 'Seen' }));
  const many = await list();
  assert.equal(many.length, 10);
  assert.deepEqual([asked, most], [one, 1]);
  for (const each of many) assert.equal(each.prompt === null, each.room === null);
  assert.deepEqual(many.filter((each: { prompt: string | null }) => each.prompt === null).map((each: { last_run: unknown }) => each.last_run), [null, null, null, null]);
  assert.equal(many.filter((each: { last_run: { message_id: string } | null }) => each.last_run?.message_id).length, 6);
});

forBoth('leaving a room and a change to a schedule in it at the same moment both succeed', async (_agent, whose, another) => {
  const locksWaiting = async () => Number((await db.$client.query(`SELECT count(DISTINCT waiting.pid)::int AS n FROM pg_locks waiting
    JOIN pg_stat_activity a ON a.pid = waiting.pid WHERE NOT waiting.granted AND a.datname = current_database()`)).rows[0].n);
  const waitFor = async (count: number) => {
    for (let i = 0; i < 200; i += 1) { if (await locksWaiting() >= count) return; await new Promise(done => setTimeout(done, 25)); }
    throw new Error(`${count} connections did not wait`);
  };
  for (const [what, path, method, body] of [['an edit', '', 'PATCH', { prompt: 'Later' }], ['a run', '/run', 'POST', undefined]] as const) {
    const agent = await another();
    const room = await ws.room('private', [whose, agent.userId]);
    const id = await make(agent, room, whose);
    const holder = await db.$client.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [agent.userId]);
      const changed = request(whose, method, `/schedules/${id}${path}`, body);
      await waitFor(1);
      const left = request(whose, 'DELETE', `/spaces/${room}/members/me`);
      await waitFor(2);
      await holder.query('COMMIT');
      assert.deepEqual([(await changed).status, (await left).status], [200, 200], what);
    } finally { await holder.query('ROLLBACK'); holder.release(); }
  }
});
