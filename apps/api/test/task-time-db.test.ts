// Hours written down on tasks (lib/task-time.ts): who may write and see them,
// limits for a day, no entry twice, totals that add up, and the CSV file.
// Run: DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/task-time-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { closeDb } from '../src/lib/db.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { calendarDayInZone } from '../src/lib/task-dates.js';
import { auditRoutes } from '../src/routes/audit.js';
import { taskSignOffRoutes } from '../src/routes/task-sign-offs.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { taskImportRoutes } from '../src/routes/task-imports.js';
import { timeRoutes } from '../src/routes/time.js';
import { timeExportReads } from '../src/lib/task-time.js';

const DATABASE_URL = safeTestDatabaseUrl();
if (!DATABASE_URL) throw new Error('This test needs a disposable DEFT_TEST_DATABASE_URL');

const c = new pg.Client({ connectionString: DATABASE_URL });
const q = async (text: string, values: unknown[] = []) => (await c.query(text, values)).rows;
const id = () => randomUUID();
const org = id(), otherOrg = id();
const tag = org.slice(0, 6);
const P = { owner: id(), admin: id(), lead: id(), member: id(), second: id(), guest: id(), left: id(), agent: id(), employee: id(), outsider: id() };
const web = id(), app = id(), foreign = id();
const T = { web1: id(), web2: id(), app1: id(), hidden: id(), foreign: id() };
const today = calendarDayInZone('UTC', 0);
const day = (back: number) => calendarDayInZone('UTC', -back);
const room = id();

function as(userId: string, orgId = org) {
  const server = new Hono();
  server.use('*', async (ctx, next) => { ctx.set('user', { id: userId, org_id: orgId, email: 'x@test.local', sid: 's', role: 'owner' } as never); await next(); });
  server.route('/api/time', timeRoutes);
  server.route('/api/tasks', taskRoutes);
  server.route('/api/tasks', taskSignOffRoutes);
  server.route('/api/task-imports', taskImportRoutes);
  server.route('/api/audit', auditRoutes);
  return server;
}
type Answer = { status: number; body: any };
async function call(user: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}, orgId = org): Promise<Answer> {
  const res = await as(user, orgId).request(path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const log = (user: string, task: string, minutes: number, extra: Record<string, unknown> = {}, key: string = id(), orgId = org) =>
  call(user, 'POST', `/api/time/tasks/${task}?tz=UTC`, { day: today, minutes, note: null, ...extra }, { 'Idempotency-Key': key }, orgId);
const change = (user: string, entry: string, body: Record<string, unknown>, orgId = org) =>
  call(user, 'PATCH', `/api/time/entries/${entry}?tz=UTC`, { day: today, minutes: 30, note: null, ...body }, {}, orgId);
const remove = (user: string, entry: string, orgId = org) => call(user, 'DELETE', `/api/time/entries/${entry}`, undefined, {}, orgId);
const onTask = (user: string, task: string, orgId = org) => call(user, 'GET', `/api/time/tasks/${task}`, undefined, {}, orgId);
const query = (params: Record<string, string>) => new URLSearchParams({ from: day(400), to: today, ...params }).toString();
const report = (user: string, params: Record<string, string>, orgId = org) => call(user, 'GET', `/api/time?${query(params)}`, undefined, {}, orgId);
async function file(user: string, params: Record<string, string>) {
  const res = await as(user).request(`/api/time/export?${query(params)}`);
  // Not res.text(), which takes off the mark a spreadsheet reads the encoding by.
  const text = Buffer.from(await res.arrayBuffer()).toString('utf8');
  return { status: res.status, headers: res.headers, text, lines: text.replace(/^\uFEFF/, '').trimEnd().split('\r\n') };
}
const rows = () => q('SELECT * FROM task_time_entries WHERE org_id = $1 ORDER BY created_at', [org]);
const role = (user: string, to: string) => q('UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2', [org, user, to]);
const sum = (list: Array<{ minutes: number }>) => list.reduce((all, one) => all + one.minutes, 0);

before(async () => {
  await c.connect();
  await q(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Hours', $2), ($3, 'Elsewhere', $4)`, [org, `hours-${tag}`, otherOrg, `hours-x-${tag}`]);
  const people: Array<[string, string, string, string, string]> = [
    [P.owner, 'Olive Owner', 'owner', 'human', org], [P.admin, 'Ada Admin', 'admin', 'human', org], [P.lead, 'Lena Lead', 'member', 'human', org],
    [P.member, 'Mo Member', 'member', 'human', org], [P.second, 'Sam Second', 'member', 'human', org], [P.guest, 'Gus Guest', 'guest', 'human', org],
    [P.left, 'Lee Left', 'member', 'human', org], [P.agent, 'Rob Agent', 'member', 'agent', org], [P.employee, 'Emp Loyee', 'member', 'human', org],
    [P.outsider, 'Otto Outsider', 'owner', 'human', otherOrg],
  ];
  for (const [who, name, as_, kind, where] of people) {
    await q(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, $4, $5)`, [who, `${who}@test.local`, name, kind, kind === 'agent']);
    await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)`, [where, who, as_]);
  }
  await q(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, expertise_description, system_prompt, created_by) VALUES ($1, $2, $3, 'Emp Loyee', $4, 'custom', 'x', 'x', $5)`, [id(), org, P.employee, `emp-${tag}`, P.owner]);
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'shared', 'public', $3)`, [room, org, P.owner]);
  await q(`INSERT INTO space_members (id, space_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)`, [room, P.guest]);
});
async function clear() {
  for (const table of ['task_time_entries', 'task_imports', 'native_create_requests', 'audit_log', 'task_activity', 'notifications', 'attention_events', 'attention_items', 'job_queue']) {
    await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  }
  await q(`DELETE FROM tasks WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
  await q(`DELETE FROM project_spaces WHERE space_id = $1`, [room]);
  await q(`DELETE FROM projects WHERE org_id = ANY($1::text[])`, [[org, otherOrg]]);
}
beforeEach(async () => {
  await clear();
  for (const [where, own, name, prefix, lead] of [[web, org, 'Website', 'WEB', P.lead], [app, org, 'App', 'APP', null], [foreign, otherOrg, 'Foreign', 'WEB', P.outsider]]) {
    await q(`INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, $5)`, [where, own, name, prefix, lead]);
  }
  await q(`INSERT INTO project_spaces (id, project_id, space_id) VALUES (gen_random_uuid()::text, $1, $2)`, [web, room]);
  for (const [task, own, project, number, title, by, metadata] of [
    [T.web1, org, web, 1, 'Plan the site', P.owner, {}], [T.web2, org, web, 2, '=Copy, "final"', P.owner, {}], [T.app1, org, app, 1, 'Ship', P.owner, {}],
    [T.hidden, org, app, 2, 'Secret deal', P.member, { visibility: 'restricted', visible_user_ids: [] }], [T.foreign, otherOrg, foreign, 1, 'Elsewhere', P.outsider, {}],
  ]) await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, metadata) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [task, own, project, number, title, by, metadata]);
  for (const [who, to] of [[P.owner, 'owner'], [P.admin, 'admin'], [P.lead, 'member'], [P.member, 'member'], [P.guest, 'guest'], [P.left, 'member']] as const) await role(who, to);
  await q('UPDATE org_members SET is_active = true WHERE org_id = $1', [org]);
});
after(async () => {
  await clear();
  await q('DELETE FROM space_members WHERE space_id = $1', [room]);
  await q('DELETE FROM spaces WHERE id = $1', [room]);
  await q('DELETE FROM agent_employees WHERE org_id = $1', [org]);
  await q('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [[org, otherOrg]]);
  await q('DELETE FROM orgs WHERE id = ANY($1::text[])', [[org, otherOrg]]);
  await q('DELETE FROM users WHERE id = ANY($1::text[])', [Object.values(P)]);
  await c.end();
  await closeDb();
});

test('a person writes down, changes and deletes their own hours, and the task keeps no trace of it', async () => {
  const before = (await q('SELECT updated_at FROM tasks WHERE id = $1', [T.web1]))[0].updated_at.getTime();
  const made = await log(P.member, T.web1, 90, { note: 'First draft\nsecond line' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual({ ...made.body.entry, id: null }, { id: null, day: today, minutes: 90, note: 'First draft\nsecond line' });
  const seen = await onTask(P.member, T.web1);
  assert.deepEqual(seen.body, { can_log: true, my_minutes: 90, entries: [made.body.entry], older: 0 });

  const changed = await change(P.member, made.body.entry.id, { day: day(1), minutes: 45, note: '' });
  assert.deepEqual(changed.body.entry, { id: made.body.entry.id, day: day(1), minutes: 45, note: null });
  assert.equal((await onTask(P.member, T.web1)).body.my_minutes, 45);

  assert.equal((await remove(P.member, made.body.entry.id)).status, 200);
  assert.equal((await remove(P.member, made.body.entry.id)).status, 200, 'a second click is no failure');
  assert.deepEqual((await onTask(P.member, T.web1)).body, { can_log: true, my_minutes: 0, entries: [], older: 0 });
  assert.equal((await change(P.member, made.body.entry.id, {})).status, 404, 'a deleted entry stays deleted');
  assert.equal((await rows())[0].is_deleted, true);
  assert.equal(Number((await q('SELECT count(*) FROM task_activity WHERE org_id = $1', [org]))[0].count), 0);
  assert.equal((await q('SELECT updated_at FROM tasks WHERE id = $1', [T.web1]))[0].updated_at.getTime(), before);
});

test('the same send makes one entry, also when both arrive at once', async () => {
  const key = id();
  const [a, b] = await Promise.all([log(P.member, T.web1, 30, {}, key), log(P.member, T.web1, 30, {}, key)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  assert.equal(a.body.entry.id, b.body.entry.id);
  assert.equal((await rows()).length, 1);
  assert.equal((await log(P.member, T.web1, 31, {}, key)).status, 409);
  const without = await call(P.member, 'POST', `/api/time/tasks/${T.web1}`, { day: today, minutes: 5, note: null });
  assert.equal(without.status, 400);
  await remove(P.member, a.body.entry.id);
  assert.equal((await log(P.member, T.web1, 30, {}, key)).status, 404, 'an old send does not bring back a deleted entry');
  assert.equal((await rows()).length, 1);
});

test('length, day and note have limits', async () => {
  for (const wrong of [{ minutes: 0 }, { minutes: -5 }, { minutes: 1441 }, { minutes: 1.5 }, { minutes: '30' }, { day: '2026-02-30' }, { day: 'today' }, { day: '1999-12-31' }, { note: 'x'.repeat(501) }, { note: 'a\u0000b' }, { user_id: P.owner }]) {
    const answer = await log(P.member, T.web1, 10, wrong);
    assert.equal(answer.status, 400, JSON.stringify(wrong));
    assert.equal(typeof answer.body.code, 'string');
  }
  assert.equal((await log(P.member, T.web1, 10, { note: 'x'.repeat(500) })).status, 201);
  const broken = await as(P.member).request(`/api/time/tasks/${T.web1}`, { method: 'POST', body: '{', headers: { 'Idempotency-Key': id() } });
  assert.equal(broken.status, 400);
});

test("a day is not in the future where the person is", async () => {
  const zones = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'] as const;
  const [ahead, behind] = [calendarDayInZone(zones[0], 0), calendarDayInZone(zones[1], 0)];
  assert.ok(ahead > behind);
  const send = (zone: string, when: string) => call(P.member, 'POST', `/api/time/tasks/${T.web1}?tz=${encodeURIComponent(zone)}`, { day: when, minutes: 5, note: null }, { 'Idempotency-Key': id() });
  assert.equal((await send(zones[0], ahead)).status, 201);
  const refused = await send(zones[1], ahead);
  assert.deepEqual([refused.status, refused.body.code], [400, 'DAY_IN_FUTURE']);
  // Without a zone from the browser, the one on the profile.
  await q('UPDATE users SET timezone = $2 WHERE id = $1', [P.member, zones[1]]);
  const saved = await call(P.member, 'POST', `/api/time/tasks/${T.web1}`, { day: ahead, minutes: 5, note: null }, { 'Idempotency-Key': id() });
  assert.equal(saved.body.code, 'DAY_IN_FUTURE');
  await q("UPDATE users SET timezone = 'UTC' WHERE id = $1", [P.member]);
});

test('a person has at most 24 hours in a day, over all tasks and sends at once', async () => {
  assert.equal((await log(P.member, T.web1, 1440)).status, 201);
  const full = await log(P.member, T.app1, 1);
  assert.deepEqual([full.status, full.body.code], [409, 'DAY_FULL']);
  assert.equal((await log(P.member, T.app1, 60, { day: day(1) })).status, 201);
  assert.equal((await log(P.second, T.app1, 60)).status, 201, 'the day of somebody else is their own');
  const other = (await log(P.member, T.app1, 60, { day: day(1) })).body.entry.id;
  assert.equal((await change(P.member, other, { day: today, minutes: 60 })).body.code, 'DAY_FULL', 'moving to a full day');
  assert.equal((await change(P.member, other, { day: day(1), minutes: 1381 })).body.code, 'DAY_FULL');
  assert.equal((await change(P.member, other, { day: day(1), minutes: 1380 })).status, 200, 'its own length is not counted twice');
  const race = await Promise.all(Array.from({ length: 5 }, () => log(P.second, T.web1, 700, { day: day(3) })));
  assert.equal(race.filter((answer) => answer.status === 201).length, 2);
});

test('nobody changes or deletes the hours of somebody else', async () => {
  const entry = (await log(P.member, T.web1, 60)).body.entry.id;
  for (const who of [P.owner, P.admin, P.lead, P.second, P.guest, P.agent, P.employee]) {
    assert.equal((await change(who, entry, {})).status, 404);
    assert.equal((await remove(who, entry)).status, 404);
  }
  assert.equal((await change(P.outsider, entry, {}, otherOrg)).status, 404);
  assert.equal((await remove(P.outsider, entry, otherOrg)).status, 404);
  const [row] = await rows();
  assert.deepEqual([row.minutes, row.is_deleted], [60, false]);
});

test('on a task everyone sees their own, and owners, admins and its lead what each person has', async () => {
  await log(P.member, T.web1, 60);
  await log(P.second, T.web1, 30);
  for (const who of [P.owner, P.admin, P.lead]) {
    const seen = (await onTask(who, T.web1)).body;
    assert.deepEqual(seen.people.map((person: any) => [person.name, person.minutes]), [['Mo Member', 60], ['Sam Second', 30]]);
    assert.deepEqual([seen.my_minutes, seen.total_minutes, seen.entries], [0, 90, []]);
  }
  const own = (await onTask(P.member, T.web1)).body;
  assert.deepEqual(Object.keys(own), ['can_log', 'my_minutes', 'entries', 'older'], 'no word of anybody else');
  assert.equal(own.my_minutes, 60);
  assert.ok(!('people' in (await onTask(P.lead, T.app1)).body), 'a lead of another project');
});

test('guests, agents, people who left and other workspaces get nothing, the same as for what does not exist', async () => {
  await log(P.member, T.web1, 60);
  await log(P.left, T.web1, 15);
  await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [org, P.left]);
  for (const who of [P.guest, P.agent, P.employee, P.left]) {
    for (const answer of [await onTask(who, T.web1), await log(who, T.web1, 5), await report(who, { scope: 'mine' }), await report(who, { scope: 'everyone' }),
      await report(who, { scope: 'project', project_id: web }), await call(who, 'GET', '/api/time/filters')]) {
      assert.deepEqual([answer.status, answer.body.code], [404, 'NOT_FOUND']);
    }
    assert.equal((await file(who, { scope: 'mine' })).status, 404);
  }
  assert.equal((await onTask(P.outsider, T.web1, otherOrg)).status, 404);
  assert.equal((await log(P.outsider, T.web1, 5, {}, id(), otherOrg)).status, 404);
  assert.equal((await report(P.outsider, { scope: 'project', project_id: web }, otherOrg)).status, 404);
  assert.equal((await report(P.outsider, { scope: 'everyone' }, otherOrg)).body.total_minutes, 0);
  assert.equal((await rows()).length, 2);
});

test('a guest who leads the project sees nothing either, nor in the activity of the task', async () => {
  await log(P.member, T.web1, 60);
  await q('UPDATE projects SET lead_id = $2 WHERE id = $1', [web, P.guest]);
  assert.equal((await onTask(P.guest, T.web1)).status, 404);
  assert.equal((await report(P.guest, { scope: 'project', project_id: web })).status, 404);
  const task = await call(P.guest, 'GET', `/api/tasks/${T.web1}`);
  assert.equal(task.status, 200);
  assert.doesNotMatch(JSON.stringify(task.body), /minutes|hours|time_entr/i);
  const activity = await call(P.guest, 'GET', `/api/tasks/${T.web1}/activity`);
  assert.doesNotMatch(JSON.stringify(activity.body), /minutes|hours|time_entr/i);
});

test('without a session there is no answer, also for the key of an agent', async () => {
  const server = new Hono();
  server.use('*', authMiddleware);
  server.route('/api/time', timeRoutes);
  for (const Authorization of ['', 'Bearer deft_mcp_0123456789abcdef', 'Bearer nonsense']) {
    assert.equal((await server.request(`/api/time?${query({ scope: 'everyone' })}`, { headers: { Authorization } })).status, 401);
  }
});

test('who stops being lead or admin stops seeing at once', async () => {
  await log(P.member, T.web1, 60);
  assert.equal((await report(P.lead, { scope: 'project', project_id: web })).body.total_minutes, 60);
  await q('UPDATE projects SET lead_id = $2 WHERE id = $1', [web, P.second]);
  assert.deepEqual([(await report(P.lead, { scope: 'project', project_id: web })).status, (await report(P.second, { scope: 'project', project_id: web })).body.total_minutes], [403, 60]);
  assert.ok(!('people' in (await onTask(P.lead, T.web1)).body));
  assert.equal((await report(P.admin, { scope: 'everyone' })).body.total_minutes, 60);
  await role(P.admin, 'member');
  assert.equal((await report(P.admin, { scope: 'everyone' })).status, 403);
  assert.equal((await file(P.admin, { scope: 'everyone' })).status, 403);
  await role(P.admin, 'guest');
  assert.equal((await report(P.admin, { scope: 'mine' })).status, 404);
});

test('the refusal says nothing about whether there are hours', async () => {
  const empty = await report(P.member, { scope: 'project', project_id: web });
  await log(P.second, T.web1, 60);
  assert.deepEqual(await report(P.member, { scope: 'project', project_id: web }), empty);
  assert.equal(empty.status, 403);
  assert.equal((await report(P.member, { scope: 'project', project_id: foreign })).status, 404);
  // Asking for somebody else inside "mine" answers with nothing of theirs.
  assert.equal((await report(P.member, { scope: 'mine', user_id: P.second })).body.total_minutes, 0);
  const choices = (await call(P.member, 'GET', '/api/time/filters')).body;
  assert.deepEqual(choices, { see_everyone: false, my_projects: [], projects: [], people: [] });
});

test('the choices of the page are what the person may see', async () => {
  await log(P.member, T.web1, 60);
  await log(P.second, T.app1, 60);
  const lead = (await call(P.lead, 'GET', '/api/time/filters')).body;
  assert.deepEqual([lead.see_everyone, lead.projects.map((p: any) => p.name), lead.people.map((p: any) => p.name)], [false, ['Website'], ['Mo Member']]);
  const owner = (await call(P.owner, 'GET', '/api/time/filters')).body;
  assert.deepEqual([owner.see_everyone, owner.projects.map((p: any) => p.name), owner.people.map((p: any) => p.name)], [true, ['App', 'Website'], ['Mo Member', 'Sam Second']]);
  assert.deepEqual((await call(P.member, 'GET', '/api/time/filters')).body.my_projects, [{ id: web, name: 'Website' }]);
});

test('totals for each project, person and task add up, over a period, a project and a person', async () => {
  await log(P.member, T.web1, 60);
  await log(P.member, T.web2, 20, { day: day(10) });
  await log(P.member, T.app1, 5);
  await log(P.second, T.web1, 100);
  await log(P.second, T.app1, 7, { day: day(20) });
  const all = (await report(P.owner, { scope: 'everyone' })).body;
  assert.deepEqual([all.total_minutes, all.total_entries, all.entries.length], [192, 5, 5]);
  assert.deepEqual(all.by_project.rows.map((r: any) => [r.name, r.minutes]), [['Website', 180], ['App', 12]]);
  assert.deepEqual(all.by_person.rows.map((r: any) => [r.name, r.minutes]), [['Sam Second', 107], ['Mo Member', 85]]);
  assert.deepEqual(all.by_task.rows.map((r: any) => [r.key, r.minutes]), [['WEB-1', 160], ['WEB-2', 20], ['APP-1', 12]]);
  assert.deepEqual(all.entries.map((e: any) => e.day), [today, today, today, day(10), day(20)]);
  const narrow = (await report(P.owner, { scope: 'everyone', from: day(10), project_id: web, user_id: P.member })).body;
  assert.deepEqual([narrow.total_minutes, sum(narrow.entries), sum(narrow.by_task.rows)], [80, 80, 80]);
  assert.equal((await report(P.owner, { scope: 'everyone', to: day(11) })).body.total_minutes, 7);
  const led = (await report(P.lead, { scope: 'project', project_id: web })).body;
  assert.deepEqual([led.total_minutes, led.by_project.rows.length], [180, 1]);
  assert.equal((await report(P.member, { scope: 'mine' })).body.total_minutes, 85);
  for (const wrong of [{ scope: 'all' }, { scope: 'project' }, { scope: 'mine', from: today, to: day(1) }, { scope: 'mine', from: '2026-13-01' }, { scope: 'mine', page: '0' }, { scope: 'mine', page: 'x' }]) {
    const answer = await report(P.owner, wrong as never);
    assert.deepEqual([answer.status, answer.body.code], [400, 'VALIDATION_ERROR'], JSON.stringify(wrong));
  }
});

test('totals are of every entry, not of the page, and long lists end with the rest', async () => {
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) SELECT 'many-' || $1 || n, $2, $3, 100 + n, 'Task ' || n, $4 FROM generate_series(1, 70) n`, [tag, org, app, P.owner]);
  await q(`INSERT INTO task_time_entries (id, org_id, task_id, user_id, day, minutes) SELECT 'entry-' || $1 || n, $2, 'many-' || $1 || n, $3, $4::date - n, n FROM generate_series(1, 70) n`, [tag, org, P.member, today]);
  const first = (await report(P.owner, { scope: 'everyone' })).body;
  assert.deepEqual([first.total_minutes, first.total_entries, first.entries.length, first.page_size], [2485, 70, 50, 50]);
  assert.equal(first.by_task.rows.length, 50);
  assert.deepEqual(first.by_task.rest, { count: 20, minutes: 210 });
  assert.equal(sum(first.by_task.rows) + first.by_task.rest.minutes, 2485);
  const second = (await report(P.owner, { scope: 'everyone', page: '2' })).body;
  assert.equal(second.entries.length, 20);
  assert.equal(second.total_minutes, 2485);
  assert.equal(new Set([...first.entries, ...second.entries].map((e: any) => e.id)).size, 70);
  assert.equal(sum(first.entries) + sum(second.entries), 2485);
  assert.deepEqual((await report(P.owner, { scope: 'everyone', page: '3' })).body.entries, []);
});

test('hours follow the task to another project, and so does who may see them', async () => {
  await log(P.member, T.app1, 60);
  assert.equal((await report(P.lead, { scope: 'project', project_id: web })).body.total_minutes, 0);
  await q('UPDATE tasks SET project_id = $2, number = 9 WHERE id = $1', [T.app1, web]);
  const led = (await report(P.lead, { scope: 'project', project_id: web })).body;
  assert.deepEqual([led.total_minutes, led.entries[0].task.key, led.entries[0].project.name], [60, 'WEB-9', 'Website']);
  assert.equal((await report(P.owner, { scope: 'project', project_id: app })).body.total_minutes, 0);
});

test('a deleted task keeps its hours without its name, and they can still be changed', async () => {
  const entry = (await log(P.member, T.web1, 60, { note: 'mine' })).body.entry.id;
  await q('UPDATE tasks SET is_deleted = true WHERE id = $1', [T.web1]);
  assert.equal((await onTask(P.member, T.web1)).status, 404);
  assert.equal((await log(P.member, T.web1, 5)).status, 404);
  for (const [who, scope] of [[P.member, 'mine'], [P.owner, 'everyone']] as const) {
    const seen = (await report(who, { scope })).body;
    assert.deepEqual([seen.total_minutes, seen.entries[0].task, seen.by_task.rows], [60, { state: 'deleted', key: null, title: null }, [{ state: 'deleted', key: null, title: null, minutes: 60 }]]);
    assert.doesNotMatch(JSON.stringify(seen), /Plan the site|WEB-1/);
  }
  assert.match((await file(P.owner, { scope: 'everyone' })).lines[1]!, /,Website,,Deleted task,60,1\.00,mine$/);
  assert.equal((await change(P.member, entry, { minutes: 20 })).status, 200);
  assert.equal((await remove(P.member, entry)).status, 200);
});

test("the hours of a task the viewer can't open count, without its key, title and note, in the file too", async () => {
  await log(P.member, T.hidden, 60, { note: 'talked to the buyer' });
  await log(P.member, T.app1, 30, { note: 'open work' });
  const owner = (await report(P.owner, { scope: 'everyone' })).body;
  assert.equal(owner.total_minutes, 90);
  assert.deepEqual(owner.by_task.rows[0], { state: 'hidden', key: null, title: null, minutes: 60 });
  const row = owner.entries.find((e: any) => e.task.state === 'hidden');
  assert.deepEqual([row.minutes, row.note, row.project.name], [60, null, 'App']);
  assert.doesNotMatch(JSON.stringify(owner), new RegExp(`Secret deal|APP-2|buyer|${T.hidden}`));
  const text = (await file(P.owner, { scope: 'everyone' })).text;
  assert.match(text, /App,,A task you can't open,60,1\.00,\r\n/);
  assert.doesNotMatch(text, /Secret deal|APP-2|buyer/);
  assert.equal((await onTask(P.owner, T.hidden)).status, 404);
  // The person sees their own words, also when the task is closed to them later.
  await q(`UPDATE tasks SET created_by = $2 WHERE id = $1`, [T.hidden, P.second]);
  const own = (await report(P.member, { scope: 'mine' })).body.entries.find((e: any) => e.task.state === 'hidden');
  assert.equal(own.note, 'talked to the buyer');
});

test('who left keeps their hours in the reports under their name', async () => {
  await log(P.left, T.web1, 60);
  await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [org, P.left]);
  const seen = (await report(P.owner, { scope: 'everyone', user_id: P.left })).body;
  assert.deepEqual([seen.total_minutes, seen.by_person.rows[0].name, seen.entries[0].person.name], [60, 'Lee Left', 'Lee Left']);
  assert.ok((await call(P.owner, 'GET', '/api/time/filters')).body.people.some((p: any) => p.name === 'Lee Left'));
});

test('a deleted project takes no more hours and keeps those it has', async () => {
  await log(P.member, T.web1, 60);
  await q('UPDATE projects SET is_deleted = true WHERE id = $1', [web]);
  assert.deepEqual([(await log(P.member, T.web1, 5)).body.code, (await onTask(P.member, T.web1)).body.can_log], ['PROJECT_DELETED', false]);
  assert.equal((await report(P.owner, { scope: 'project', project_id: web })).body.total_minutes, 60);
});

test('the file has one row for each entry of the page, safe to open in a spreadsheet, and an audit entry', async () => {
  await log(P.member, T.web2, 100, { note: '=HYPERLINK("x"), "a"\nb' });
  await log(P.member, T.web1, 20, { day: day(1) });
  await log(P.second, T.web1, 45, { day: day(2) });
  const made = await file(P.owner, { scope: 'everyone' });
  assert.equal(made.status, 200);
  assert.equal(made.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.match(made.headers.get('content-disposition')!, new RegExp(`everyone-hours-${day(400)}-to-${today}\\.csv`));
  assert.equal(made.text, `\uFEFF${[
    'Day,Person,Project,Task key,Task title,Minutes,Hours,Note',
    `${today},Mo Member,Website,WEB-2,"'=Copy, ""final""",100,1.67,"'=HYPERLINK(""x""), ""a""\nb"`,
    `${day(1)},Mo Member,Website,WEB-1,Plan the site,20,0.33,`,
    `${day(2)},Sam Second,Website,WEB-1,Plan the site,45,0.75,`,
  ].join('\r\n')}\r\n`);
  const [entry] = await q(`SELECT * FROM audit_log WHERE org_id = $1 AND action = 'hours.exported'`, [org]);
  assert.deepEqual([entry.actor_id, entry.metadata.rows, entry.metadata.list], [P.owner, 3, 'everyone']);
  const audit = (await call(P.owner, 'GET', '/api/audit?limit=50')).body;
  const line = (Array.isArray(audit) ? audit : Object.values(audit).find(Array.isArray) as any[]).find((e: any) => e.action === 'hours.exported');
  assert.deepEqual(line.metadata, { rows: 3, list: 'everyone' });
  assert.equal((await file(P.member, { scope: 'mine', project_id: web })).lines.length, 3);
  assert.equal((await file(P.lead, { scope: 'project', project_id: web, user_id: P.second })).lines.length, 2);
  const none = await file(P.lead, { scope: 'mine' });
  assert.deepEqual([none.status, JSON.parse(none.text).code], [422, 'NOTHING_TO_EXPORT']);
  assert.equal((await file(P.member, { scope: 'project', project_id: web })).status, 403);
});

test('undoing an import keeps a task with hours, and deletes one whose hours were deleted', async () => {
  const form = (digest?: string) => {
    const body = new FormData();
    body.set('file', new File(['Title\nKept\nGone\n'], 'tasks.csv', { type: 'text/csv' }));
    body.set('options', JSON.stringify({ project_id: app }));
    if (digest) body.set('digest', digest);
    return body;
  };
  const checked = await (await as(P.member).request('/api/task-imports/check', { method: 'POST', body: form() })).json() as any;
  const made = await (await as(P.member).request('/api/task-imports', { method: 'POST', body: form(checked.digest), headers: { 'Idempotency-Key': id() } })).json() as any;
  const [gone, kept] = await q(`SELECT id, title FROM tasks WHERE org_id = $1 AND title IN ('Kept', 'Gone') ORDER BY title`, [org]);
  assert.equal((await log(P.second, kept.id, 10)).status, 201);
  await remove(P.second, (await log(P.second, gone.id, 10)).body.entry.id);
  const undone = await call(P.member, 'POST', `/api/task-imports/${made.import.id}/undo`);
  assert.equal(undone.status, 200, JSON.stringify(undone.body));
  assert.deepEqual((await q(`SELECT title FROM tasks WHERE id = ANY($1::text[]) AND is_deleted = false`, [[gone.id, kept.id]])).map((r) => r.title), ['Kept']);
});

test('the database refuses hours over the limits and across workspaces', async () => {
  const insert = (task: string, user: string, minutes: number, where = org) =>
    q(`INSERT INTO task_time_entries (id, org_id, task_id, user_id, day, minutes) VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5)`, [where, task, user, today, minutes]);
  await assert.rejects(insert(T.web1, P.member, 0), /minutes_check/);
  await assert.rejects(insert(T.web1, P.member, 1441), /minutes_check/);
  await assert.rejects(insert(T.foreign, P.member, 5), /not in workspace/);
  await assert.rejects(insert(T.web1, P.outsider, 5), /not in workspace/);
});

/** Holds the turn of a person's writes, so that what is sent meanwhile waits in the order it came. */
async function holdTurn(user: string) {
  const holder = new pg.Client({ connectionString: DATABASE_URL! });
  await holder.connect();
  await holder.query('BEGIN');
  await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`task-time:${org}:${user}`]);
  return {
    async waiting(count: number) {
      for (let tries = 0; tries < 200; tries += 1) {
        const [found] = await q(`SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
        if (found.count === count) return;
        await new Promise((done) => setTimeout(done, 25));
      }
      throw new Error(`Not ${count} waiting`);
    },
    async release() { await holder.query('COMMIT'); await holder.end(); },
  };
}

test('of two changes at once the second sees what the first saved', async () => {
  const entry = (await log(P.member, T.web1, 60)).body.entry.id;
  const ahead = day(-3);
  await q('UPDATE task_time_entries SET day = $2 WHERE id = $1', [entry, ahead]);
  const turn = await holdTurn(P.member);
  const first = change(P.member, entry, { day: today, minutes: 20 });
  await turn.waiting(1);
  // It may keep a day ahead of today only while the entry has it.
  const second = change(P.member, entry, { day: ahead, minutes: 40 });
  await turn.waiting(2);
  await turn.release();
  assert.equal((await first).status, 200);
  assert.deepEqual([(await second).status, (await second).body.code], [400, 'DAY_IN_FUTURE']);
  assert.deepEqual((await report(P.member, { scope: 'mine' })).body.entries.map((e: any) => [e.day, e.minutes]), [[today, 20]]);
});

test('who was deactivated changes and deletes nothing, and can again after coming back', async () => {
  const entry = (await log(P.left, T.web1, 60, { day: day(30) })).body.entry.id;
  await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [org, P.left]);
  for (const answer of [await change(P.left, entry, { day: day(30) }), await remove(P.left, entry)]) assert.deepEqual([answer.status, answer.body.code], [404, 'NOT_FOUND']);
  const [row] = await rows();
  assert.deepEqual([row.minutes, row.is_deleted], [60, false]);
  await q('UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2', [org, P.left]);
  assert.equal((await change(P.left, entry, { day: day(30), minutes: 45 })).status, 200);
  assert.equal((await remove(P.left, entry)).status, 200);
});

test('an entry written further east keeps its day after travelling west, and moves to no other day ahead', async () => {
  const [east, west] = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'];
  const [saved, here] = [calendarDayInZone(east, 0), calendarDayInZone(west, 0)];
  assert.ok(saved > here);
  const send = (method: string, path: string, zone: string, body: unknown) => call(P.member, method, `/api/time/${path}?tz=${encodeURIComponent(zone)}`, body, { 'Idempotency-Key': id() });
  const made = await send('POST', `tasks/${T.web1}`, east, { day: saved, minutes: 60, note: null });
  assert.equal(made.status, 201);
  const path = `entries/${made.body.entry.id}`;
  const changed = await send('PATCH', path, west, { day: saved, minutes: 45, note: 'on the plane' });
  assert.deepEqual([changed.status, changed.body.entry.day, changed.body.entry.minutes], [200, saved, 45]);
  assert.equal((await send('PATCH', path, west, { day: calendarDayInZone(east, 1), minutes: 45, note: null })).body.code, 'DAY_IN_FUTURE');
  assert.equal((await send('PATCH', path, west, { day: here, minutes: 45, note: null })).status, 200);
  assert.equal((await send('PATCH', path, west, { day: saved, minutes: 45, note: null })).body.code, 'DAY_IN_FUTURE', 'once moved, the day ahead is like any other');
});

test('a person has one download at a time, two people have theirs side by side', async () => {
  await log(P.member, T.web1, 60);
  const [a, b] = await Promise.all([file(P.owner, { scope: 'everyone' }), file(P.owner, { scope: 'everyone' })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(JSON.parse((a.status === 409 ? a : b).text).code, 'EXPORT_RUNNING');
  const both = await Promise.all([file(P.owner, { scope: 'everyone' }), file(P.member, { scope: 'mine' })]);
  assert.deepEqual(both.map((one) => [one.status, one.lines.length]), [[200, 2], [200, 2]], 'the first one is over, so the next can start');
  assert.equal(Number((await q(`SELECT count(*) FROM audit_log WHERE org_id = $1 AND action = 'hours.exported'`, [org]))[0].count), 3);
});

test('the people to choose from are those of this workspace with hours in a project the viewer sees', async () => {
  await log(P.lead, T.app1, 10);
  await log(P.second, T.app1, 20);
  await remove(P.admin, (await log(P.admin, T.web1, 30)).body.entry.id);
  await log(P.left, T.web1, 40);
  await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [org, P.left]);
  await log(P.outsider, T.foreign, 50, {}, id(), otherOrg);
  const names = async (user: string, orgId = org) => (await call(user, 'GET', '/api/time/filters', undefined, {}, orgId)).body.people.map((person: any) => person.name);
  assert.deepEqual(await names(P.lead), ['Lee Left'], 'not their own hours elsewhere, nor a deleted entry');
  assert.deepEqual(await names(P.owner), ['Lee Left', 'Lena Lead', 'Sam Second']);
  assert.deepEqual(await names(P.outsider, otherOrg), ['Otto Outsider']);
  // The same person in both workspaces: each has only its own hours.
  await q(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`, [`both-${tag}`, org, P.outsider]);
  assert.ok(!(await names(P.owner)).includes('Otto Outsider'));
  await q('DELETE FROM org_members WHERE id = $1', [`both-${tag}`]);
});

/** The statements of the app while `run` goes on, and how many were on their way at once. */
async function statements(run: () => Promise<unknown>) {
  const query = pg.Client.prototype.query as any;
  const texts: string[] = [];
  let now = 0, most = 0;
  pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
    if (this === c) return query.apply(this, args);
    texts.push(typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '');
    most = Math.max(most, ++now);
    const done = args.at(-1);
    if (typeof done === 'function') return query.apply(this, [...args.slice(0, -1), (...answer: unknown[]) => { now -= 1; done(...answer); }]);
    return query.apply(this, args).finally(() => { now -= 1; });
  } as any;
  try { await run(); } finally { pg.Client.prototype.query = query; }
  return { texts, most };
}

test('a task reads its people in one statement, and leaves a connection of the pool free', async () => {
  await q('UPDATE tasks SET assignee_id = $2, parent_task_id = $3 WHERE id = $1', [T.web1, P.member, T.web2]);
  let body: any;
  const plain = await statements(async () => { ({ body } = await call(P.owner, 'GET', `/api/tasks/${T.web1}`)); });
  assert.deepEqual([body.assignee_name, body.creator_name, body.parent_task.id], ['Mo Member', 'Olive Owner', T.web2]);
  assert.equal(plain.texts.filter((text) => /^select "id", "name", "avatar_url", "kind" from "users"/.test(text)).length, 1, plain.texts.map((text) => text.slice(0, 60)).join('\n'));
  assert.equal(plain.most, 2);
  const all = await statements(() => call(P.owner, 'GET', `/api/tasks/${T.web1}?include=sign_offs,time`));
  assert.ok(all.most <= 3, String(all.most));
});

test('a task brings its sign-offs and hours when asked, each as its own address answers that reader', async () => {
  await log(P.member, T.web1, 60);
  await log(P.second, T.web1, 30);
  await log(P.owner, T.app1, 15);
  await log(P.outsider, T.foreign, 50, {}, id(), otherOrg);
  assert.equal((await call(P.member, 'POST', `/api/tasks/${T.web1}/sign-offs`, { person_id: P.lead })).status, 201);
  const template = id();
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by, is_template) VALUES ($1, $2, $3, 9, 'Template', $4, true)`, [template, org, web, P.owner]);
  await q('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [org, P.left]);
  let opened = 0;
  const check = async (user: string, task: string, orgId = org) => {
    const get = (path: string) => call(user, 'GET', path, undefined, {}, orgId);
    const plain = await get(`/api/tasks/${task}`);
    const [signOffs, hours, all] = [await get(`/api/tasks/${task}/sign-offs`), await onTask(user, task, orgId), await get(`/api/tasks/${task}?include=sign_offs,time`)];
    assert.equal(all.status, plain.status);
    if (plain.status !== 200) return assert.deepEqual(all.body, plain.body);
    opened += 1;
    assert.ok(!('sign_offs' in plain.body) && !('time' in plain.body));
    assert.deepEqual(all.body, { ...plain.body, sign_offs: signOffs.status === 200 ? signOffs.body : null, time: hours.status === 200 ? hours.body : null }, `${user} ${task}`);
    const one = await get(`/api/tasks/${task}?include=time`);
    assert.ok('time' in one.body && !('sign_offs' in one.body));
    return all.body;
  };
  const everyone = [P.owner, P.admin, P.lead, P.member, P.second, P.guest, P.left, P.agent, P.employee, P.outsider];
  for (const user of everyone) for (const task of Object.values(T).concat(template)) await check(user, task);
  await check(P.outsider, T.foreign, otherOrg);
  assert.ok(opened >= 25, `${opened} opened`);
  // Who sees what, in words.
  assert.equal((await check(P.guest, T.web1)).time, null);
  assert.equal((await check(P.guest, T.web1)).sign_offs.requests.length, 1);
  assert.deepEqual([(await check(P.agent, T.web1)).sign_offs, (await check(P.agent, T.web1)).time], [null, null]);
  assert.deepEqual([(await check(P.lead, T.web1)).time.total_minutes, (await check(P.lead, T.app1)).time.people], [90, undefined]);
  assert.equal((await check(P.member, T.web1)).time.people, undefined);
  assert.equal((await check(P.owner, template)).time, null);
  // The role as it is now, not as the session has it.
  await role(P.member, 'guest');
  await q(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [`now-${tag}`, room, P.member]);
  assert.equal((await check(P.member, T.web1)).time, null);
  await q('DELETE FROM space_members WHERE id = $1', [`now-${tag}`]);
  // More entries than the task shows: the sum and the number count them all.
  await q(`INSERT INTO task_time_entries (id, org_id, task_id, user_id, day, minutes) SELECT gen_random_uuid()::text, $1, $2, $3, current_date - n, 1 FROM generate_series(1, 103) n`, [org, T.web1, P.second]);
  const many = (await check(P.second, T.web1)).time;
  assert.deepEqual([many.my_minutes, many.entries.length, many.older], [133, 100, 4]);
  await q('UPDATE projects SET is_deleted = true WHERE id = $1', [web]);
  const gone = await check(P.owner, T.web1);
  assert.deepEqual([gone.sign_offs.can_ask, gone.time.can_log], [false, false]);
});

test('the sign-offs in the answer of a task are of the same moment as its text', async () => {
  assert.equal((await call(P.member, 'POST', `/api/tasks/${T.web1}/sign-offs`, { person_id: P.lead })).status, 201);
  const query = pg.Client.prototype.query as any;
  let changed = false;
  pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    const answered = query.apply(this, args);
    if (this === c || changed || !text.includes('project_deleted') && !text.includes('"tasks"."estimation"')) return answered;
    changed = true;
    return answered.then(async (rows: unknown) => { await q(`UPDATE tasks SET title = 'Another title' WHERE id = $1`, [T.web1]); return rows; });
  } as any;
  let body: any;
  try { ({ body } = await call(P.lead, 'GET', `/api/tasks/${T.web1}?include=sign_offs`)); } finally { pg.Client.prototype.query = query; }
  assert.ok(changed);
  const [request] = body.sign_offs.requests;
  assert.deepEqual([body.title, request.version === body.text_version, request.changed, request.can_answer], ['Plan the site', true, null, true]);
});

test('an hours export re-checks scope and row access at the end and passes when access does not narrow', async (t) => {
  await log(P.member, T.web1, 60, { note: 'client call' });
  const unrelatedRoom = id();
  await q(`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'hours unrelated', 'private', $3)`, [unrelatedRoom, org, P.owner]);
  await q(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [`rel-${tag}`, unrelatedRoom, P.member]);
  const auditCount = async (userId: string) =>
    Number((await q(`SELECT count(*) FROM audit_log WHERE org_id = $1 AND actor_id = $2 AND action = 'hours.exported'`, [org, userId]))[0].count);
  const origTimeRows = timeExportReads.timeRows;
  const runWhileReading = async (meanwhile: () => Promise<unknown>, run: () => Promise<ReturnType<typeof file>>) => {
    let did = false;
    t.mock.method(timeExportReads, 'timeRows', async (...args: Parameters<typeof origTimeRows>) => {
      if (!did) {
        did = true;
        await meanwhile();
      }
      return origTimeRows(...args);
    });
    try {
      const res = await run();
      assert.equal(did, true, 'change ran while rows were being read');
      return res;
    } finally {
      t.mock.restoreAll();
    }
  };

  try {
    // 1. Member made a guest while reading their own hours: refused as a fresh request (404), no audit entry.
    const memberBefore = await auditCount(P.member);
    const becameGuest = await runWhileReading(
      () => role(P.member, 'guest'),
      () => file(P.member, { scope: 'mine' }),
    );
    assert.equal(becameGuest.status, 404, becameGuest.text);
    assert.equal(JSON.parse(becameGuest.text).code, 'NOT_FOUND');
    assert.equal(await auditCount(P.member), memberBefore);
    await role(P.member, 'member');

    // 2. Admin demoted to member while reading everyone's hours: refused as a fresh request (403), no audit entry.
    const adminBefore = await auditCount(P.admin);
    const demoted = await runWhileReading(
      () => role(P.admin, 'member'),
      () => file(P.admin, { scope: 'everyone' }),
    );
    assert.equal(demoted.status, 403, demoted.text);
    assert.equal(JSON.parse(demoted.text).code, 'FORBIDDEN');
    assert.equal(await auditCount(P.admin), adminBefore);
    await role(P.admin, 'admin');

    // 3. Lead of the asked project is taken away while reading project hours: refused as a fresh request (403), no audit entry.
    const leadBefore = await auditCount(P.lead);
    const unled = await runWhileReading(
      () => q('UPDATE projects SET lead_id = NULL WHERE id = $1', [web]),
      () => file(P.lead, { scope: 'project', project_id: web }),
    );
    assert.equal(unled.status, 403, unled.text);
    assert.equal(JSON.parse(unled.text).code, 'FORBIDDEN');
    assert.equal(await auditCount(P.lead), leadBefore);
    await q('UPDATE projects SET lead_id = $2 WHERE id = $1', [web, P.lead]);

    // 4. Task whose title and note went into the file becomes restricted while reading: 409 CONFLICT, no audit entry.
    const restricted = await runWhileReading(
      () => q(`UPDATE tasks SET metadata = '{"visibility":"restricted","visible_user_ids":[]}'::jsonb WHERE id = $1`, [T.web1]),
      () => file(P.admin, { scope: 'everyone' }),
    );
    assert.equal(restricted.status, 409, restricted.text);
    assert.equal(JSON.parse(restricted.text).code, 'CONFLICT');
    assert.equal(await auditCount(P.admin), adminBefore);
    await q(`UPDATE tasks SET metadata = '{}'::jsonb WHERE id = $1`, [T.web1]);

    // 5. Entry's task moves to a project the lead does not lead while scope stays open: 409 CONFLICT, no audit entry.
    const moved = await runWhileReading(
      () => q('UPDATE tasks SET project_id = $2, number = 19 WHERE id = $1', [T.web1, app]),
      () => file(P.lead, { scope: 'project', project_id: web }),
    );
    assert.equal(moved.status, 409, moved.text);
    assert.equal(JSON.parse(moved.text).code, 'CONFLICT');
    assert.equal(await auditCount(P.lead), leadBefore);
    await q('UPDATE tasks SET project_id = $2, number = 1 WHERE id = $1', [T.web1, web]);

    // 6. Passes: owner made an admin while reading everyone's hours.
    const ownerBefore = await auditCount(P.owner);
    const ownerToAdmin = await runWhileReading(
      () => role(P.owner, 'admin'),
      () => file(P.owner, { scope: 'everyone' }),
    );
    assert.equal(ownerToAdmin.status, 200, ownerToAdmin.text);
    assert.equal(ownerToAdmin.lines.length, 2);
    assert.equal(await auditCount(P.owner), ownerBefore + 1);
    await role(P.owner, 'owner');

    // 7. Passes: member leaves an unrelated room while reading their own hours.
    const leftUnrelated = await runWhileReading(
      () => q(`DELETE FROM space_members WHERE id = $1`, [`rel-${tag}`]),
      () => file(P.member, { scope: 'mine' }),
    );
    assert.equal(leftUnrelated.status, 200, leftUnrelated.text);
    assert.equal(leftUnrelated.lines.length, 2);
    assert.equal(await auditCount(P.member), memberBefore + 1);

    // 8. Passes: member gains a new room while reading.
    const gained = await runWhileReading(
      () => q(`INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)`, [`gain-${tag}`, room, P.member]),
      () => file(P.member, { scope: 'mine' }),
    );
    assert.equal(gained.status, 200, gained.text);
    assert.equal(gained.lines.length, 2);
    assert.equal(await auditCount(P.member), memberBefore + 2);

    // 9. Passes: project renamed while reading project hours.
    const renamed = await runWhileReading(
      () => q(`UPDATE projects SET name = 'Website Renamed' WHERE id = $1`, [web]),
      () => file(P.lead, { scope: 'project', project_id: web }),
    );
    assert.equal(renamed.status, 200, renamed.text);
    assert.equal(renamed.lines.length, 2);
    assert.equal(await auditCount(P.lead), leadBefore + 1);
  } finally {
    await role(P.owner, 'owner');
    await role(P.admin, 'admin');
    await role(P.member, 'member');
    await q(`UPDATE projects SET lead_id = $2, name = 'Website' WHERE id = $1`, [web, P.lead]);
    await q(`UPDATE tasks SET project_id = $2, number = 1, metadata = '{}'::jsonb WHERE id = $1`, [T.web1, web]);
    await q(`DELETE FROM space_members WHERE id IN ($1, $2)`, [`gain-${tag}`, `rel-${tag}`]);
    await q(`DELETE FROM spaces WHERE id = $1`, [unrelatedRoom]);
  }
});

test('an hours export protects notes on deleted tasks, tolerates mid-read deletions, and refuses deactivation', async (t) => {
  const deletedTask = id();
  await q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, is_deleted) VALUES ($1, $2, $3, 40, 'Old work', $4, true)`,
    [deletedTask, org, app, P.owner],
  );
  const webEntryId = (await log(P.member, T.web1, 45, { note: 'live work' })).body.entry.id;
  await log(P.member, T.hidden, 30, { note: 'hidden work' });
  await q(
    `INSERT INTO task_time_entries (id, org_id, task_id, user_id, day, minutes, note) VALUES
      ($1, $3, $4, $5, $7, 20, NULL),
      ($2, $3, $4, $6, $7, 15, 'my own deleted note')`,
    [id(), id(), org, deletedTask, P.member, P.admin, today],
  );

  const auditCount = async (userId: string) =>
    Number((await q(`SELECT count(*) FROM audit_log WHERE org_id = $1 AND actor_id = $2 AND action = 'hours.exported'`, [org, userId]))[0].count);
  const origTimeRows = timeExportReads.timeRows;
  const runWhileReading = async (meanwhile: () => Promise<unknown>, run: () => Promise<ReturnType<typeof file>>) => {
    let did = false;
    t.mock.method(timeExportReads, 'timeRows', async (...args: Parameters<typeof origTimeRows>) => {
      if (!did) {
        did = true;
        await meanwhile();
      }
      return origTimeRows(...args);
    });
    try {
      const res = await run();
      assert.equal(did, true, 'change ran while rows were being read');
      return res;
    } finally {
      t.mock.restoreAll();
    }
  };

  try {
    // 1. Mixed open, hidden, and deleted tasks export cleanly when nothing narrows.
    const adminBefore = await auditCount(P.admin);
    const mixed = await file(P.admin, { scope: 'everyone' });
    assert.equal(mixed.status, 200, mixed.text);
    assert.equal(mixed.lines.length, 5);
    assert.match(mixed.text, /Plan the site/);
    assert.match(mixed.text, /A task you can't open/);
    assert.match(mixed.text, /Deleted task/);
    assert.doesNotMatch(mixed.text, /hidden work/);
    assert.equal(await auditCount(P.admin), adminBefore + 1);

    // 2. Somebody else's note on a deleted task becomes unreadable mid-read: 409 CONFLICT, no audit entry.
    const deletedNoteEntry = id();
    await q(
      `INSERT INTO task_time_entries (id, org_id, task_id, user_id, day, minutes, note) VALUES ($1, $2, $3, $4, $5, 25, 'sensitive deleted note')`,
      [deletedNoteEntry, org, deletedTask, P.member, today],
    );
    const adminAfterMixed = await auditCount(P.admin);
    const restrictedDeleted = await runWhileReading(
      () => q(`UPDATE tasks SET metadata = '{"visibility":"restricted","visible_user_ids":[]}'::jsonb WHERE id = $1`, [deletedTask]),
      () => file(P.admin, { scope: 'everyone' }),
    );
    assert.equal(restrictedDeleted.status, 409, restrictedDeleted.text);
    assert.equal(JSON.parse(restrictedDeleted.text).code, 'CONFLICT');
    assert.equal(await auditCount(P.admin), adminAfterMixed);
    await q(`UPDATE tasks SET metadata = '{}'::jsonb WHERE id = $1`, [deletedTask]);
    await q(`DELETE FROM task_time_entries WHERE id = $1`, [deletedNoteEntry]);

    // The same change with only the viewer's own note and an empty one in the file: nothing to take back.
    const ownNoteOnly = await runWhileReading(
      () => q(`UPDATE tasks SET metadata = '{"visibility":"restricted","visible_user_ids":[]}'::jsonb WHERE id = $1`, [deletedTask]),
      () => file(P.admin, { scope: 'everyone' }),
    );
    assert.equal(ownNoteOnly.status, 200, ownNoteOnly.text);
    assert.equal(ownNoteOnly.lines.length, 5);
    assert.match(ownNoteOnly.text, /my own deleted note/);
    await q(`UPDATE tasks SET metadata = '{}'::jsonb WHERE id = $1`, [deletedTask]);

    // 3. An hours entry deleted mid-read does not refuse the snapshot file.
    const leadBefore = await auditCount(P.lead);
    const entryDeletedMid = await runWhileReading(
      () => q(`UPDATE task_time_entries SET is_deleted = true WHERE id = $1`, [webEntryId]),
      () => file(P.lead, { scope: 'project', project_id: web }),
    );
    assert.equal(entryDeletedMid.status, 200, entryDeletedMid.text);
    assert.equal(entryDeletedMid.lines.length, 2);
    assert.equal(await auditCount(P.lead), leadBefore + 1);
    await q(`UPDATE task_time_entries SET is_deleted = false WHERE id = $1`, [webEntryId]);

    // 4. A task deleted mid-read does not refuse the snapshot file either.
    const taskDeletedMid = await runWhileReading(
      () => q(`UPDATE tasks SET is_deleted = true WHERE id = $1`, [T.web1]),
      () => file(P.lead, { scope: 'project', project_id: web }),
    );
    assert.equal(taskDeletedMid.status, 200, taskDeletedMid.text);
    assert.equal(taskDeletedMid.lines.length, 2);
    assert.equal(await auditCount(P.lead), leadBefore + 2);
    await q(`UPDATE tasks SET is_deleted = false WHERE id = $1`, [T.web1]);

    // 5. Person deactivated while the hours file is read: 403, no audit entry.
    const memberBefore = await auditCount(P.member);
    const deactivated = await runWhileReading(
      () => q(`UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2`, [org, P.member]),
      () => file(P.member, { scope: 'mine' }),
    );
    assert.equal(deactivated.status, 403, deactivated.text);
    assert.equal(JSON.parse(deactivated.text).code, 'ORG_MEMBERSHIP_INACTIVE');
    assert.equal(await auditCount(P.member), memberBefore);
  } finally {
    await q(`UPDATE org_members SET is_active = true WHERE org_id = $1 AND user_id = $2`, [org, P.member]);
    await q(`UPDATE tasks SET is_deleted = false, metadata = '{}'::jsonb WHERE id = $1`, [T.web1]);
    await q(`UPDATE task_time_entries SET is_deleted = false WHERE id = $1`, [webEntryId]);
  }
});

test('re-checking 5,000 exported hours entries never holds each entry against every other, whatever the plan', async (t) => {
  // Mix of open, hidden (restricted), and deleted tasks across many tasks.
  const openTasks: string[] = [];
  const hiddenTasks: string[] = [];
  const deletedTasks: string[] = [];
  for (let i = 0; i < 20; i += 1) openTasks.push(id());
  for (let i = 0; i < 10; i += 1) hiddenTasks.push(id());
  for (let i = 0; i < 10; i += 1) deletedTasks.push(id());
  await q(
    `INSERT INTO tasks (id, org_id, project_id, number, title, created_by, is_deleted, metadata)
     SELECT tid, $1, $2, 1000 + ord, 'Open ' || ord, $3, false, '{}'::jsonb FROM unnest($4::text[]) WITH ORDINALITY AS u(tid, ord)
     UNION ALL
     SELECT tid, $1, $2, 2000 + ord, 'Hidden ' || ord, $3, false, '{"visibility":"restricted","visible_user_ids":[]}'::jsonb FROM unnest($5::text[]) WITH ORDINALITY AS u(tid, ord)
     UNION ALL
     SELECT tid, $1, $2, 3000 + ord, 'Deleted ' || ord, $3, true, '{}'::jsonb FROM unnest($6::text[]) WITH ORDINALITY AS u(tid, ord)`,
    [org, app, P.owner, openTasks, hiddenTasks, deletedTasks],
  );
  await q(
    `INSERT INTO task_time_entries (id, org_id, task_id, user_id, day, minutes, note)
     SELECT 'bench-open-' || $1 || '-' || n, $2, ($3::text[])[1 + ((n - 1) % array_length($3::text[], 1))], $4, $5::date - (n % 300), 15, 'open note'
     FROM generate_series(1, 2500) n
     UNION ALL
     SELECT 'bench-hid-' || $1 || '-' || n, $2, ($6::text[])[1 + ((n - 1) % array_length($6::text[], 1))], $4, $5::date - (n % 300), 15, 'secret note'
     FROM generate_series(1, 1250) n
     UNION ALL
     SELECT 'bench-del-' || $1 || '-' || n, $2, ($7::text[])[1 + ((n - 1) % array_length($7::text[], 1))], $4, $5::date - (n % 300), 15, NULL
     FROM generate_series(1, 1250) n`,
    [tag, org, openTasks, P.member, today, hiddenTasks, deletedTasks],
  );
  // As in a workspace that has been running for a while: the plan is made from real numbers.
  await q('ANALYZE task_time_entries, tasks, projects, org_members');

  const readQueries: Array<{ text: string; values: unknown[] }> = [];
  let recheckQuery: { text: string; values: unknown[] } | null = null;
  const orig = pg.Client.prototype.query as any;
  let inTx = false;
  pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
    if (this !== c) {
      const text = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
      const values = Array.isArray(args[1]) ? args[1] : args[0]?.values ?? [];
      const low = text.trim().toLowerCase();
      if (low.startsWith('begin')) inTx = true;
      else if (low.startsWith('commit') || low.startsWith('rollback')) inTx = false;
      else if (inTx && low.startsWith('select')) readQueries.push({ text, values });
      else if (!inTx && low.includes('count(*)::int') && low.includes('unnest(')) recheckQuery = { text, values };
    }
    return orig.apply(this, args);
  } as any;
  try {
    const res = await file(P.admin, { scope: 'everyone' });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.lines.length, 5001);
  } finally {
    pg.Client.prototype.query = orig;
  }

  const page = readQueries.find(stmt => stmt.values.some(v => Array.isArray(v) && v.length === 1000));
  assert.ok(page, 'captured an export page');
  // Without statistics a project-first join can rescan the entire list of
  // requested entries for every task. The page must be bounded before joining.
  const plan = (await q(`EXPLAIN (FORMAT JSON) ${page.text}`, page.values))[0]['QUERY PLAN'][0].Plan;
  type Node = { 'Node Type': string; 'Relation Name'?: string; 'Join Type'?: string; Plans?: Node[] };
  const bounded = (node: Node, limited = false): boolean => {
    if (node['Relation Name'] === 'task_time_entries') return limited;
    // A limit on the joined result cannot prevent repeated entry lookups.
    const inputLimited = node['Node Type'] === 'Limit' || (limited && !node['Join Type']);
    return node.Plans?.some(child => bounded(child, inputLimited)) ?? false;
  };
  assert.ok(bounded(plan), 'read only the requested page before joining tasks');
  assert.ok(readQueries.length > 0, 'captured reading queries');
  assert.ok(recheckQuery !== null, 'captured unnest end re-check query');
  const recheck = recheckQuery as { text: string; values: unknown[] };
  assert.ok(recheck.values.some((v) => Array.isArray(v) && v.length === 5000), 're-check passes all 5,000 ids as one array parameter');

  const maxNodeRows = (node: any): number => {
    const own = Number(node['Actual Rows'] ?? 0) * Number(node['Actual Loops'] ?? 1);
    const childMax = (node.Plans ?? []).reduce((m: number, child: any) => Math.max(m, maxNodeRows(child)), 0);
    return Math.max(own, childMax);
  };
  const sqlLiteral = (value: unknown): string => {
    if (value === null || value === undefined) return 'NULL';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') return String(value);
    if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
    if (Array.isArray(value)) return `ARRAY[${value.map(sqlLiteral).join(',')}]`;
    throw new Error(`Unsupported literal: ${typeof value}`);
  };
  const explainOne = async (stmt: { text: string; values: unknown[] }, generic = false) => {
    if (!generic) {
      const res = await c.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.text}`, stmt.values);
      const doc = res.rows[0]['QUERY PLAN'][0];
      return { cost: Number(doc.Plan['Total Cost']), ms: Number(doc['Execution Time']), maxRows: maxNodeRows(doc.Plan) };
    }
    const prepName = `hours_check_${tag}`;
    let prepared = false;
    await c.query('BEGIN');
    try {
      await c.query(`SET LOCAL plan_cache_mode = force_generic_plan`);
      await c.query(`PREPARE ${prepName} AS ${stmt.text}`);
      prepared = true;
      const args = stmt.values.map(sqlLiteral).join(', ');
      const res = await c.query(`EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE ${prepName}(${args})`);
      const doc = res.rows[0]['QUERY PLAN'][0];
      return { cost: Number(doc.Plan['Total Cost']), ms: Number(doc['Execution Time']), maxRows: maxNodeRows(doc.Plan) };
    } finally {
      await c.query('ROLLBACK');
      if (prepared) await c.query(`DEALLOCATE ${prepName}`);
    }
  };
  let readCost = 0;
  let readMs = 0;
  for (const stmt of readQueries) {
    const stat = await explainOne(stmt);
    readCost += stat.cost;
    readMs += stat.ms;
  }
  const check = await explainOne(recheck, false);
  const generic = await explainOne(recheck, true);
  t.diagnostic(
    `hours 5000: readCost=${readCost.toFixed(1)} checkCost=${check.cost.toFixed(1)} ratio=${(check.cost / readCost).toFixed(4)} | readMs=${readMs.toFixed(2)} checkMs=${check.ms.toFixed(2)} genericMs=${generic.ms.toFixed(2)} maxRows=${check.maxRows}/${generic.maxRows}`,
  );
  // Each entry against every other would be 25 million rows at one place of the plan.
  const limit = (5000 * 5000) / 25;
  assert.ok(check.maxRows < limit, `rows at one place of the default plan: ${check.maxRows}`);
  assert.ok(generic.maxRows < limit, `rows at one place of the generic plan: ${generic.maxRows}`);
});
