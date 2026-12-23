/** Schedules that start an agent: who may manage them, what a run posts, and when one is passed over or stops. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { agentSchedules } from '@deft/db/agent-schedules';
import { closeDb, db } from '../src/lib/db.js';
import { getAgentChannelPrincipal, listPendingChannelEvents } from '../src/lib/agent-channel.js';
import { endAgentsOfDepartedInTx, takeOverAgent } from '../src/lib/agent-ownership.js';
import { runDueSchedules } from '../src/lib/agent-schedules.js';
import { fetchUnread } from '../src/lib/mcp-tools/messages.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { agentEmployeeRoutes } from '../src/routes/agent-employees.js';
import { agentScheduleRoutes } from '../src/routes/agent-schedules.js';
import { handleAgentEmployeeMessage } from '../src/workers/handlers/agent-employee-message.js';
import { checkUpkeep } from '../src/workers/upkeep-check.js';
import { createAgentAccessWorkspace } from './fixtures/agent-access-workspace.js';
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
  app.route('/schedules', agentScheduleRoutes).route('/agents', agentEmployeeRoutes);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as Record<string, any> };
}

const timing = { repeats: 'daily', time_of_day: '09:00', timezone: 'Europe/Berlin' };
const fields = (agent: Agent, room: string, changes: object = {}) => ({ agent_employee_id: agent.id, space_id: room, prompt: 'List what is late', ...timing, ...changes });

/** An agent that answers only `whose`, as Claude Code and Codex do. */
async function personal(whose: string, runtime = 'codex') {
  const agent = await ws.agent('Helper', whose, { preset: 'private' });
  await ws.run(sql`UPDATE agent_employees SET runtime_kind = ${runtime} WHERE id = ${agent.id}`);
  return agent;
}

async function make(agent: Agent, room: string, whose: string, changes: object = {}) {
  const made = await request(whose, 'POST', '/schedules', fields(agent, room, changes));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return made.body.schedule.id as string;
}

const row = async (id: string) => (await db.select().from(agentSchedules).where(eq(agentSchedules.id, id)))[0]!;
/** Runs the schedule as if its time had come `minutesAgo`. */
async function due(id: string, minutesAgo = 0) {
  await ws.run(sql`UPDATE agent_schedules SET next_run_at = now() - ${minutesAgo} * interval '1 minute' WHERE id = ${id}`);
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

test('only the owner of a personal agent has its schedules; owner and admins have those of a shared one', options, async () => {
  const own = await personal(member);
  const shared = await ws.agent('Shared', member);
  const room = await ws.room('public', [owner, admin, member, guest, own.userId, shared.userId]);
  const removed = await ws.person('Rae', 'admin');
  await ws.join(room, removed);
  await ws.run(sql`UPDATE org_members SET is_active = false WHERE user_id = ${removed}`);
  const stranger = await other.person('Sam', 'owner');
  const plain = await ws.person('Pat');
  await ws.join(room, plain);
  const people: Array<[string, string, number, number]> = [
    ['owner', owner, 403, 201], ['admin', admin, 403, 201], ['the agent\'s owner', member, 201, 201], ['another member', plain, 403, 403],
    ['guest', guest, 403, 403], ['removed admin', removed, 403, 403], ['the agent', own.userId, 403, 403],
  ];
  for (const [who, actor, forOwn, forShared] of people) {
    for (const [agent, expected] of [[own, forOwn], [shared, forShared]] as const) {
      const made = await request(actor, 'POST', '/schedules', fields(agent, room));
      assert.equal(made.status, expected, `${who} creates: ${JSON.stringify(made.body)}`);
      if (expected !== 201) assert.deepEqual(Object.keys(made.body).sort(), ['code', 'error']);
      const list = await request(actor, 'GET', `/schedules?agent_employee_id=${agent.id}`);
      assert.equal(list.status, expected === 201 ? 200 : 403, `${who} lists`);
    }
  }
  assert.equal((await request(stranger, 'POST', '/schedules', fields(shared, room), other.orgId)).status, 404);
  assert.equal((await request(stranger, 'GET', `/schedules?agent_employee_id=${shared.id}`, undefined, other.orgId)).status, 404);

  const id = await make(own, room, member);
  const theirs = await make(shared, room, member);
  for (const [path, method, body] of [['', 'PATCH', { prompt: 'Something else' }], ['/resume', 'POST'], ['/run', 'POST'], ['/keep-going', 'POST'], ['/pause', 'POST'], ['', 'DELETE']] as const) {
    for (const actor of [owner, admin, plain, guest, removed, own.userId]) {
      assert.equal((await request(actor, method, `/schedules/${id}${path}`, body)).status, 403, `${method} ${path}`);
    }
    assert.equal((await request(stranger, method, `/schedules/${id}${path}`, body, other.orgId)).status, 404);
  }
  assert.equal((await row(id)).status, 'active');
  assert.equal((await row(id)).prompt, 'List what is late');
  // Another manager of a shared agent may stop a schedule, never speak through it.
  for (const [path, method, body] of [['', 'PATCH', { prompt: 'Something else' }], ['/run', 'POST'], ['/resume', 'POST'], ['/keep-going', 'POST']] as const) {
    assert.equal((await request(admin, method, `/schedules/${theirs}${path}`, body)).status, 403, `${method} ${path}`);
  }
  assert.equal((await posted(room)).length, 0);
  assert.equal((await request(admin, 'POST', `/schedules/${theirs}/pause`)).status, 200);
  assert.equal((await request(admin, 'DELETE', `/schedules/${theirs}`)).status, 200);
  assert.equal((await request(member, 'POST', `/schedules/${theirs}/resume`)).status, 404);
});

test('an agent key opens none of the schedule routes', options, async () => {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/schedules', agentScheduleRoutes);
  for (const key of ['deft_mcp_agent-key', 'dch_agent-key']) {
    assert.equal((await app.request('/schedules?agent_employee_id=x', { headers: { authorization: `Bearer ${key}` } })).status, 401);
  }
});

test('the room must be one that both can post in, and hidden rooms look like missing ones', options, async () => {
  const agent = await personal(member);
  const both = await ws.room('private', [member, agent.userId]);
  const onlyMe = await ws.room('private', [member]);
  const onlyAgent = await ws.room('public', [agent.userId]);
  const publicRoom = await ws.room('public', [member]);
  const dm = await ws.room('dm', [member, agent.userId]);
  const archived = await ws.room('public', [member, agent.userId]);
  await ws.run(sql`UPDATE spaces SET is_archived = true WHERE id = ${archived}`);
  const elsewhere = await other.room('public', []);
  for (const room of [onlyMe, onlyAgent, archived, elsewhere, 'missing']) {
    const made = await request(member, 'POST', '/schedules', fields(agent, room));
    assert.equal(made.status, 400);
    assert.equal(made.body.code, 'ROOM_UNAVAILABLE');
  }
  const { body } = await request(member, 'GET', `/schedules?agent_employee_id=${agent.id}`);
  const offered = new Set(body.rooms.map((room: { id: string }) => room.id));
  assert.deepEqual([both, publicRoom, dm].map(id => offered.has(id)), [true, true, true]);
  assert.deepEqual([onlyMe, onlyAgent, archived, elsewhere].map(id => offered.has(id)), [false, false, false, false]);
  for (const room of [both, publicRoom, dm]) await make(agent, room, member);
});

test('input that is not a schedule is refused', options, async () => {
  const agent = await personal(member);
  const room = await ws.room('private', [member, agent.userId]);
  for (const changes of [
    { prompt: '  ' }, { prompt: 'x'.repeat(4001) }, { time_of_day: '24:00' }, { time_of_day: '9:00' }, { timezone: 'Mars/Base' }, { repeats: 'hourly' },
    { repeats: 'weekly' }, { repeats: 'weekly', weekdays: [] }, { repeats: 'weekly', weekdays: [7] }, { repeats: 'monthly' }, { repeats: 'monthly', month_day: 32 },
  ]) {
    const made = await request(member, 'POST', '/schedules', fields(agent, room, changes));
    assert.equal(made.status, 400, JSON.stringify(changes));
    assert.equal(made.body.code, 'VALIDATION_ERROR');
  }
  const id = await make(agent, room, member, { repeats: 'weekly', weekdays: [5, 1, 1] });
  assert.deepEqual((await row(id)).weekdays, [1, 5]);
  const edited = await request(member, 'PATCH', `/schedules/${id}`, { repeats: 'monthly', month_day: 31, time_of_day: '07:15', timezone: 'Asia/Tokyo' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const saved = await row(id);
  assert.deepEqual([saved.repeats, saved.weekdays, saved.month_day, saved.prompt], ['monthly', null, 31, 'List what is late']);
  assert.equal(saved.next_run_at!.toISOString().slice(11, 16), '22:15');
});

for (const runtime of ['codex', 'claude_code', 'custom_mcp']) {
  test(`a run posts the prompt as its owner and reaches ${runtime}`, options, async () => {
    const agent = await personal(member, runtime);
    const room = await ws.room('private', [member, admin, agent.userId]);
    const id = await make(agent, room, member, { prompt: 'Compare <b>A & B</b>\nthen tell <@someone|Someone>' });
    const done = await due(id);
    const [message, ...more] = await posted(room);
    assert.equal(more.length, 0);
    assert.equal(message!.user_id, member);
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
      assert.deepEqual(events.map(event => [event.kind, event.source_id, event.actor_user_id, event.thread_id]), [['message.created', message!.id, member, message!.id]]);
    }
    assert.equal((await ws.run(sql`SELECT 1 FROM job_queue WHERE org_id = ${ws.orgId} AND name = 'message-alerts' AND data->>'messageId' = ${message!.id}`)).rows.length, 1);
  });
}

test('two scans at once post one message', options, async () => {
  const agent = await personal(member);
  const room = await ws.room('private', [member, agent.userId]);
  const id = await make(agent, room, member);
  await ws.run(sql`UPDATE agent_schedules SET next_run_at = now() WHERE id = ${id}`);
  await Promise.all([runDueSchedules(), runDueSchedules(), runDueSchedules()]);
  assert.equal((await posted(room)).length, 1);
});

test('a run waits for the answer to the one before, whichever way it is started', options, async () => {
  const agent = await personal(member);
  const room = await ws.room('private', [member, agent.userId]);
  const id = await make(agent, room, member);
  const first = (await due(id)).last_message_id!;
  assert.equal((await due(id)).last_message_id, first, 'before the agent was told of it');
  await deliver(first);
  const skipped = await due(id);
  assert.deepEqual([skipped.last_message_id, (await posted(room)).length], [first, 1]);
  assert.ok(skipped.last_skipped_at && skipped.next_run_at! > new Date());
  const now = await request(member, 'POST', `/schedules/${id}/run`);
  assert.deepEqual([now.status, now.body.code], [409, 'STILL_WAITING']);
  const listed = (await request(member, 'GET', `/schedules?agent_employee_id=${agent.id}`)).body.schedules[0];
  assert.deepEqual([listed.last_run.waiting, listed.last_run.message_id], [true, first]);
  await answer(first);
  assert.notEqual((await due(id)).last_message_id, first);
  await ws.run(sql`UPDATE messages SET is_deleted = true WHERE space_id = ${room}`);
  const again = await Promise.all([1, 2, 3].map(() => request(member, 'POST', `/schedules/${id}/run`)));
  assert.deepEqual(again.map(each => each.status).sort(), [200, 409, 409]);
});

test('after downtime at most one run is made, and none that is an hour late', options, async () => {
  const agent = await personal(member);
  const room = await ws.room('private', [member, agent.userId]);
  const id = await make(agent, room, member);
  const late = await due(id, 61);
  assert.equal((await posted(room)).length, 0);
  assert.ok(late.next_run_at! > new Date() && late.status === 'active');
  await due(id, 59);
  await runDueSchedules();
  assert.equal((await posted(room)).length, 1);
});

test('a run at the daily limit is held like any other question', options, async () => {
  const agent = await personal(member);
  const room = await ws.room('private', [member, agent.userId]);
  await ws.run(sql`UPDATE agent_employees SET max_daily_actions = 1, daily_action_count = 1, daily_action_reset_at = now() WHERE id = ${agent.id}`);
  const id = await make(agent, room, member);
  await deliver((await due(id)).last_message_id!);
  const principal = (await getAgentChannelPrincipal(agent.id, ws.orgId))!;
  assert.deepEqual(await listPendingChannelEvents({ principal, workerId: 'window' }), []);
  await due(id);
  assert.equal((await posted(room)).length, 1);
  await ws.run(sql`UPDATE agent_employees SET daily_action_count = 0 WHERE id = ${agent.id}`);
  assert.equal((await listPendingChannelEvents({ principal, workerId: 'window' })).length, 1);
});

test('it stops, and says why, when the room is lost', options, async () => {
  const agent = await personal(member);
  for (const lose of [
    (room: string) => ws.run(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${member}`),
    (room: string) => ws.run(sql`DELETE FROM space_members WHERE space_id = ${room} AND user_id = ${agent.userId}`),
    (room: string) => ws.run(sql`UPDATE spaces SET is_archived = true WHERE id = ${room}`),
    (room: string) => ws.run(sql`UPDATE agent_schedules SET space_id = NULL WHERE space_id = ${room}`),
  ]) {
    const room = await ws.room('private', [member, agent.userId]);
    const id = await make(agent, room, member);
    const before = (await notices(member)).length;
    await lose(room);
    const stopped = await due(id);
    assert.deepEqual([stopped.status, stopped.next_run_at, stopped.stop_reason], ['stopped', null, 'room']);
    assert.equal((await posted(room)).length, 0);
    assert.equal((await notices(member)).length, before + 1);
    assert.equal((await request(member, 'POST', `/schedules/${id}/resume`)).status, 400);
  }
  const listed = (await request(member, 'GET', `/schedules?agent_employee_id=${agent.id}`)).body.schedules;
  assert.ok(listed.every((each: { stop_text: string }) => /room/.test(each.stop_text)));
  const room = await ws.room('private', [member, agent.userId]);
  assert.equal((await request(member, 'PATCH', `/schedules/${listed[0].id}`, { space_id: room })).status, 200);
  assert.equal((await request(member, 'POST', `/schedules/${listed[0].id}/resume`)).status, 200);
  assert.equal((await row(listed[0].id)).status, 'active');
});

test('it stops for good when its person leaves, and nothing is posted as them', options, async () => {
  const leaver = await ws.person('Lee', 'admin');
  const own = await personal(leaver);
  const shared = await ws.agent('Shared', owner);
  const room = await ws.room('private', [leaver, owner, own.userId, shared.userId]);
  const ids = [await make(own, room, leaver), await make(shared, room, leaver)];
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

  const moved = await personal(member);
  const other = await ws.room('private', [member, moved.userId]);
  const id = await make(moved, other, member);
  await ws.run(sql`UPDATE agent_employees SET created_by = ${admin} WHERE id = ${moved.id}`);
  assert.equal((await due(id)).status, 'stopped');
  assert.equal((await posted(other)).length, 0);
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

test('it ends after 90 days, with one notice a week before, unless its owner keeps it going', options, async () => {
  const agent = await personal(member);
  const room = await ws.room('private', [member, agent.userId]);
  const id = await make(agent, room, member);
  const days = (at: Date) => Math.round((at.getTime() - Date.now()) / 86_400_000);
  assert.equal(days((await row(id)).ends_at), 90);
  const before = (await notices(member)).length;
  await runDueSchedules();
  assert.equal((await notices(member)).length, before);
  await ws.run(sql`UPDATE agent_schedules SET ends_at = now() + interval '6 days' WHERE id = ${id}`);
  await Promise.all([runDueSchedules(), runDueSchedules()]);
  await runDueSchedules();
  assert.equal((await notices(member)).length, before + 1);
  assert.equal((await request(member, 'POST', `/schedules/${id}/keep-going`)).status, 200);
  assert.deepEqual([days((await row(id)).ends_at), (await row(id)).end_notice_at], [90, null]);
  await ws.run(sql`UPDATE agent_schedules SET ends_at = now(), next_run_at = now() WHERE id = ${id}`);
  await runDueSchedules();
  assert.deepEqual([(await row(id)).status, (await posted(room)).length], ['ended', 0]);
  assert.equal((await request(member, 'POST', `/schedules/${id}/run`)).status, 409);
  assert.equal((await request(member, 'POST', `/schedules/${id}/resume`)).status, 409);
  assert.equal((await request(member, 'POST', `/schedules/${id}/keep-going`)).status, 200);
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

test('a paused or deleted schedule does not run by itself', options, async () => {
  const agent = await personal(member);
  const room = await ws.room('private', [member, agent.userId]);
  const id = await make(agent, room, member);
  assert.equal((await request(member, 'POST', `/schedules/${id}/pause`)).status, 200);
  assert.equal((await row(id)).next_run_at, null);
  await runDueSchedules();
  assert.equal((await posted(room)).length, 0);
  assert.equal((await request(member, 'POST', `/schedules/${id}/run`)).status, 200);
  assert.deepEqual([(await posted(room)).length, (await row(id)).status], [1, 'paused']);
  assert.equal((await request(member, 'POST', `/schedules/${id}/resume`)).status, 200);
  await ws.run(sql`UPDATE agent_schedules SET next_run_at = now() WHERE id = ${id}`);
  assert.equal((await request(member, 'DELETE', `/schedules/${id}`)).status, 200);
  await runDueSchedules();
  assert.equal((await posted(room)).length, 1);
  assert.equal((await request(member, 'GET', `/schedules?agent_employee_id=${agent.id}`)).body.schedules.length, 0);
});

test('personal agents are listed for their owner only', options, async () => {
  const mine = await ws.person('Mia');
  const agent = await personal(mine, 'claude_code');
  await ws.agent('Shared', mine);
  const list = async (actor: string) => (await request(actor, 'GET', '/schedules/agents')).body.agents;
  assert.deepEqual(await list(mine), [{ id: agent.id, name: 'Helper' }]);
  for (const actor of [guest, agent.userId]) assert.deepEqual(await list(actor), []);
  assert.ok(!(await list(owner)).some((each: { id: string }) => each.id === agent.id));
});

test('the upkeep tick asks for a scan only while something is due', options, async () => {
  const agent = await personal(member);
  const room = await ws.room('private', [member, agent.userId]);
  await runDueSchedules();
  const none = { cron: [], dedupe: [] };
  assert.equal((await checkUpkeep(none)).agentSchedules, false);
  const id = await make(agent, room, member);
  assert.equal((await checkUpkeep(none)).agentSchedules, false);
  await ws.run(sql`UPDATE agent_schedules SET next_run_at = now() WHERE id = ${id}`);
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
