// Active, overdue and due-this-week tasks per person: Home's Team card, the
// task list each number opens, and the three workload tools count the same
// tasks for the same people (lib/team-workload.ts), signed in through the
// real middleware.
//
// The workspace is in Kiritimati (UTC+14) and the owner in Pago Pago
// (UTC-11): their dates always differ, so a count from the wrong day shows.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { format } from 'node:util';
import { DrizzleQueryError } from 'drizzle-orm';
import pg from 'pg';
import { Hono } from 'hono';
import { parseCsvMatrix } from '@deft/sheet-schema';
import { managerRoutes } from '../src/routes/manager.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { closeDb, db } from '../src/lib/db.js';
import { env } from '../src/lib/env.js';
import { generateManagerPulse } from '../src/services/manager-pulse.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { issueScopedEmployeeMcpToken } from '../src/lib/mcp-token.js';
import { humanTeamWorkload } from '../src/lib/mcp-tools/human.js';
import { teamWorkload } from '../src/lib/mcp-tools/reports.js';
import { calendarDayInZone } from '../src/lib/task-dates.js';

const WORKSPACE_TZ = 'Pacific/Kiritimati';
const OWNER_TZ = 'Pacific/Pago_Pago';
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = randomUUID().slice(0, 8);
const org = randomUUID(), otherOrg = randomUUID();
const owner = randomUUID(), admin = randomUUID(), member = randomUUID(), guest = randomUUID(), mate = randomUUID(),
  gone = randomUUID(), removed = randomUUID(), outsider = randomUUID(), bot = randomUUID();
const PEOPLE = { owner, admin, member, guest, mate, gone, removed } as const;
const nameOf = (who: string) => `${who} ${run}`;
const project = randomUUID(), scoped = randomUUID(), archived = randomUUID(), deletedProject = randomUUID(), foreign = randomUUID();
const employee = randomUUID(), scopedEmployee = randomUUID();
const tokens: Record<string, string> = {};
let agentKey = '', deletedTask = '';

const app = new Hono();
app.use('/api/*', authMiddleware);
app.route('/api/tasks', taskRoutes);
app.route('/api/manager', managerRoutes);
const get = (who: string, path: string) => app.request(path, { headers: { Authorization: `Bearer ${tokens[who] ?? who}` } });
const day = (offset: number) => calendarDayInZone(WORKSPACE_TZ, offset);

let number = 0;
type Task = { title: string; to?: string | null; also?: string[]; status?: string; due?: number; in?: string; org?: string; parent?: string; restricted?: boolean; template?: boolean; deleted?: boolean; doneDaysAgo?: number; madeDaysAgo?: number };
async function task(t: Task): Promise<string> {
  const id = randomUUID();
  await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, assignee_id, created_by, due_date, parent_task_id, metadata, is_template, is_deleted, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now() - make_interval(days => $14))`,
  [id, t.org ?? org, t.in ?? project, ++number, t.title, t.status ?? 'todo', t.to ?? null, t.org ? outsider : admin, t.due === undefined ? null : `${day(t.due)}T00:00:00.000Z`,
    t.parent ?? null, t.restricted ? JSON.stringify({ visibility: 'restricted' }) : null, t.template ?? false, t.deleted ?? false, t.madeDaysAgo ?? 0]);
  for (const user of t.also ?? []) await c.query('INSERT INTO task_assignees (id, task_id, user_id) VALUES (gen_random_uuid()::text, $1, $2)', [id, user]);
  if (t.doneDaysAgo !== undefined) {
    await c.query(`INSERT INTO task_activity (id, org_id, task_id, action, field, old_value, new_value, created_at)
      VALUES (gen_random_uuid()::text, $1, $2, 'status_changed', 'status', 'todo', 'done', now() - make_interval(days => $3))`, [t.org ?? org, id, t.doneDaysAgo]);
  }
  return id;
}

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs (id, name, slug, timezone) VALUES ($1, $2, $2, $3), ($4, $5, $5, $3)', [org, `wl-${run}`, WORKSPACE_TZ, otherOrg, `wl-other-${run}`]);
  for (const [name, id] of Object.entries({ ...PEOPLE, outsider })) {
    const email = `wl-${run}-${name}@test.local`, home = name === 'outsider' ? otherOrg : org;
    await c.query('INSERT INTO users (id, email, name, email_verified, timezone) VALUES ($1, $2, $3, true, $4)', [id, email, nameOf(name), OWNER_TZ]);
    await c.query('INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, $3, true)',
      [home, id, name === 'outsider' ? 'owner' : ['owner', 'admin', 'guest'].includes(name) ? name : 'member']);
    tokens[name] = (await createWebSession({ id, email, org_id: home })).accessToken;
  }
  await c.query(`INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, 'agent', true)`, [bot, `wl-${run}-bot@test.local`, nameOf('bot')]);
  await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES (gen_random_uuid()::text, $1, $2, 'member', true)`, [org, bot]);
  await c.query(`INSERT INTO projects (id, org_id, name, prefix, is_archived, is_deleted) VALUES ($1, $2, 'Launch', $3, false, false),
    ($4, $2, 'Scoped', $5, false, false), ($6, $2, 'Put away', $7, true, false), ($8, $2, 'Gone', $9, false, true), ($10, $11, 'Foreign', $12, false, false)`,
  [project, org, `WA${run.slice(0, 4)}`, scoped, `WB${run.slice(0, 4)}`, archived, `WC${run.slice(0, 4)}`, deletedProject, `WD${run.slice(0, 4)}`, foreign, otherOrg, `WE${run.slice(0, 4)}`]);
  for (const [id, slug, projects] of [[employee, 'helper', null], [scopedEmployee, 'scoped', [scoped]]] as const) {
    await c.query(`INSERT INTO agent_employees (id, org_id, user_id, name, slug, role, system_prompt, is_byoa, is_active, created_by, project_ids)
      VALUES ($1, $2, $3, 'Helper', $4, 'custom', 'x', true, true, $5, $6)`, [id, org, bot, `${slug}-${run}`, owner, projects]);
  }
  agentKey = (await issueScopedEmployeeMcpToken({ orgId: org, employeeId: employee })).raw;

  const parent = await task({ title: 'late', to: member, due: -1 });
  await task({ title: 'late, in the backlog', to: member, status: 'backlog', due: -9 });
  await task({ title: 'today', to: member, status: 'in_progress', due: 0 });
  await task({ title: 'last day of the week', to: member, status: 'in_review', due: 7 });
  await task({ title: 'after the week', to: member, due: 8 });
  await task({ title: 'shared, late', to: member, also: [mate, member], due: -2 });
  await task({ title: 'only a co-assignee', to: null, also: [mate], due: 3 });
  await task({ title: 'done late', to: member, also: [mate], status: 'done', due: -3, doneDaysAgo: 3 });
  await task({ title: 'done long ago', to: member, status: 'done', due: -40, doneDaysAgo: 30 });
  await task({ title: 'cancelled', to: member, status: 'cancelled', due: -3 });
  await task({ title: 'made as done', to: guest, status: 'done', madeDaysAgo: 3 });
  await task({ title: 'made as done long ago', to: guest, status: 'done', madeDaysAgo: 30 });
  await task({ title: 'made as done, opened and finished again', to: guest, status: 'done', madeDaysAgo: 5, doneDaysAgo: 3 });
  await task({ title: 'made as done, finished again long ago', to: guest, status: 'done', madeDaysAgo: 40, doneDaysAgo: 30 });
  // None of these are in a task list.
  await task({ title: 'deleted, done', to: member, status: 'done', deleted: true, doneDaysAgo: 2 });
  await task({ title: 'subtask', to: member, due: -1, parent });
  await task({ title: 'template', to: member, due: -1, template: true });
  deletedTask = await task({ title: 'deleted', to: member, due: -1, deleted: true });
  await task({ title: 'archived project', to: member, due: -1, in: archived });
  await task({ title: 'deleted project', to: member, due: -1, in: deletedProject });
  // Admin made it, member has it, nobody else may see it.
  await task({ title: 'restricted', to: member, due: -1, restricted: true });
  await task({ title: 'scoped', to: mate, due: 1, in: scoped });
  await task({ title: 'the owner\'s own', to: owner, due: -1 });
  await task({ title: 'an agent\'s', to: bot, due: -1 });
  await task({ title: 'of someone deactivated', to: gone, due: -1 });
  await task({ title: 'of someone removed', to: removed, due: -1 });
  await task({ title: 'in another workspace', to: member, due: -1, org: otherOrg, in: foreign });

  await c.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [gone]);
  await c.query('DELETE FROM org_members WHERE user_id = $1', [removed]);
});

after(async () => {
  await c.query('DELETE FROM team_health_snapshots WHERE org_id = $1', [org]);
  await c.query('DELETE FROM agent_nudges WHERE org_id = $1', [org]);
  for (const id of [org, otherOrg]) {
    await c.query('DELETE FROM task_activity WHERE org_id = $1', [id]);
    await c.query('DELETE FROM audit_log WHERE org_id = $1', [id]).catch(() => undefined);
    await c.query('UPDATE tasks SET parent_task_id = NULL WHERE org_id = $1', [id]);
    await c.query('DELETE FROM tasks WHERE org_id = $1', [id]);
  }
  await c.end();
  await closeDb();
});

type Person = { user_id: string; name: string; active: number; overdue: number; due_this_week: number };
type Card = { today: string; yesterday: string; week_end: string; people: Person[] };
const card = async (who: string): Promise<Card> => {
  const res = await get(who, '/api/manager/team-workload');
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as Card;
};
const counts = (person: Person | undefined) => person && [person.active, person.overdue, person.due_this_week];
const of = (body: Card, id: string) => body.people.find((person) => person.user_id === id);
const payload = (result: { content: Array<{ text: string }>; isError?: boolean }) => {
  assert.notEqual(result.isError, true, result.content[0]!.text);
  return JSON.parse(result.content[0]!.text);
};
const OPEN = 'backlog,todo,in_progress,in_review', ACTIVE = 'todo,in_progress,in_review';

test('the card counts each person\'s tasks, co-assignees too, by the workspace\'s day', async () => {
  const body = await card('owner');
  assert.deepEqual([body.yesterday, body.today, body.week_end], [day(-1), day(0), day(7)]);
  assert.deepEqual(counts(of(body, member)), [5, 3, 2]);
  assert.deepEqual(counts(of(body, mate)), [3, 1, 2], 'the shared task counts for both');
  assert.deepEqual(counts(of(body, guest)), [0, 0, 0]);
  assert.deepEqual(body.people.map((person) => person.user_id), [member, mate, admin, guest],
    'most overdue first; not the viewer, an agent, or anyone deactivated or removed');
});

test('the health word beside a person goes by the same tasks and days as the numbers', async () => {
  for (const who of [member, mate]) {
    await c.query(`INSERT INTO agent_nudges (id, org_id, user_id, task_id, nudge_type, message) VALUES (gen_random_uuid()::text, $1, $2, $3, 'stalled', 'Stalled')`, [org, who, deletedTask]);
  }
  const key = env.ANTHROPIC_API_KEY;
  env.ANTHROPIC_API_KEY = '';
  const pulse = await generateManagerPulse(owner, org).finally(() => { env.ANTHROPIC_API_KEY = key; });
  const body = await card('owner');
  assert.equal(pulse.healthCards.length, body.people.length);
  for (const health of pulse.healthCards) {
    const person = of(body, health.userId)!;
    assert.deepEqual([health.activeTasks, health.overdueTasks], [person.active, person.overdue], person.name);
    assert.deepEqual(health.blockers, [], 'a deleted task holds nobody up');
    if (person.overdue > 0) assert.equal(health.status, 'yellow', person.name);
  }
  assert.deepEqual(pulse.wins, [`${nameOf('guest')} completed 2 task(s) this week`, `${nameOf('mate')} completed 1 task(s) this week`, `${nameOf('member')} completed 1 task(s) this week`]);
});

test('a failed read is logged by its code and the database\'s message, without the query', async (t) => {
  const failing = new Hono();
  failing.use('*', async (ctx, next) => { ctx.set('user' as never, { id: owner, org_id: org } as never); await next(); });
  failing.route('/', managerRoutes);
  const cause = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
  t.mock.method(db, 'select', () => { throw new DrizzleQueryError('select the title', [nameOf('member')], cause); });
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(format(...args)); });
  const res = await failing.request('/team-workload');
  assert.equal(res.status, 500);
  assert.equal((await res.json()).code, 'INTERNAL_ERROR');
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /code=57014.*canceling statement due to statement timeout/);
  assert.ok(!logged[0]!.includes('select the title') && !logged[0]!.includes(nameOf('member')), logged[0]);
});

test('a restricted task counts only for a viewer who may see it', async () => {
  assert.equal(of(await card('admin'), member)!.overdue, 4, 'the admin made it');
  assert.equal(of(await card('owner'), member)!.overdue, 3);
});

test('only owners and admins get the card', async () => {
  for (const who of ['member', 'guest']) {
    const res = await get(who, '/api/manager/team-workload');
    assert.equal(res.status, 403, who);
    assert.equal((await res.json()).code, 'FORBIDDEN');
  }
  for (const who of ['gone', 'removed', agentKey, 'nobody']) {
    const res = await get(who, '/api/manager/team-workload');
    assert.ok([401, 403].includes(res.status), `${who}: ${res.status}`);
  }
  assert.deepEqual((await card('outsider')).people, [], 'another workspace has its own people only');
});

/** The tasks each number opens, as the page asks for them and as the table and the export do. */
async function listed(who: string, person: string, status: string, from: string | null, to: string | null) {
  const res = await get(who, `/api/tasks/my?without=description&person=${person}`);
  assert.equal(res.status, 200, await res.clone().text());
  const rows = (await res.json() as Array<{ title: string; status: string; due_date: string | null }>).filter((row) => status.split(',').includes(row.status)
    && (!from || (row.due_date !== null && row.due_date.slice(0, 10) >= from)) && (!to || (row.due_date !== null && row.due_date.slice(0, 10) <= to)));
  const query = new URLSearchParams({ mine: 'true', person, status, ...(from ? { date_from: from } : {}), ...(to ? { date_to: to } : {}) });
  const table = await get(who, `/api/tasks/table?${query}`);
  assert.equal(table.status, 200, await table.clone().text());
  const titles = rows.map((row) => row.title).sort();
  assert.deepEqual((await table.json() as { data: Array<{ title: string }> }).data.map((row) => row.title).sort(), titles, 'the table lists the same');
  return titles;
}

test('the list a number opens holds exactly that many tasks', async () => {
  for (const viewer of ['owner', 'admin']) {
    const body = await card(viewer);
    for (const person of body.people) {
      const lists = [await listed(viewer, person.user_id, ACTIVE, null, null), await listed(viewer, person.user_id, OPEN, null, body.yesterday),
        await listed(viewer, person.user_id, OPEN, body.today, body.week_end)];
      assert.deepEqual(lists.map((list) => list.length), counts(person), `${viewer}: ${person.name}`);
    }
  }
  assert.deepEqual(await listed('owner', mate, OPEN, null, day(-1)), ['shared, late']);
  assert.deepEqual(await listed('owner', member, OPEN, day(0), day(7)), ['last day of the week', 'today']);
});

test('another person\'s list is for owners and admins, and only of people on the card', async () => {
  const paths = [`/api/tasks/my?person=`, `/api/tasks/table?mine=true&person=`, `/api/tasks/table/export?mine=true&person=`];
  for (const path of paths) {
    for (const who of ['member', 'guest']) {
      const res = await get(who, path + mate);
      assert.equal(res.status, 403, `${who} ${path}`);
      assert.equal((await res.json()).code, 'FORBIDDEN');
    }
    for (const who of ['gone', 'removed', agentKey]) assert.ok([401, 403].includes((await get(who, path + mate)).status), `${who} ${path}`);
    for (const id of [gone, removed, bot, outsider, 'nobody']) {
      const res = await get('owner', path + id);
      assert.equal(res.status, 404, `${path}${id}`);
      assert.equal((await res.json()).code, 'NOT_FOUND');
    }
    assert.equal((await get('outsider', path + member)).status, 404, 'a person of another workspace');
    assert.equal((await get('owner', `${path}${'x'.repeat(200)}`)).status, 400);
  }
  assert.equal((await get('owner', `/api/tasks/table?project_id=${project}&person=${member}`)).status, 400, 'a person\'s list is across projects');
  const own = await get('member', `/api/tasks/my?person=${member}`);
  assert.equal(own.status, 200, 'their own list is theirs');
  assert.deepEqual((await own.json()).map((row: { id: string }) => row.id), (await (await get('member', '/api/tasks/my')).json()).map((row: { id: string }) => row.id));
});

test('one changed task of a person\'s list is read again under the same rule', async () => {
  const [late] = (await c.query(`SELECT id FROM tasks WHERE org_id = $1 AND title = 'shared, late'`, [org])).rows;
  const [secret] = (await c.query(`SELECT id FROM tasks WHERE org_id = $1 AND title = 'restricted'`, [org])).rows;
  const rows = await (await get('owner', `/api/tasks/my?person=${mate}&ids=${late.id},${secret.id}`)).json();
  assert.deepEqual(rows.map((row: { title: string }) => row.title), ['shared, late']);
  assert.deepEqual(await (await get('owner', `/api/tasks/my?person=${member}&ids=${secret.id}`)).json(), []);
});

test('the export of a person\'s list holds their tasks, not the reader\'s', async () => {
  const res = await get('owner', `/api/tasks/table/export?mine=true&person=${mate}&status=${OPEN}&date_to=${day(-1)}`);
  assert.equal(res.status, 200, await res.clone().text());
  assert.doesNotMatch(res.headers.get('content-disposition')!, /my-tasks/);
  const [head, ...rows] = parseCsvMatrix(new TextDecoder().decode(await res.arrayBuffer()));
  assert.deepEqual(rows.map((row) => row[head!.indexOf('Title')]), ['shared, late']);
  const { rows: [entry] } = await c.query(`SELECT entity_id, metadata FROM audit_log WHERE org_id = $1 AND actor_id = $2 AND action = 'tasks.exported'`, [org, owner]);
  assert.deepEqual([entry.entity_id, entry.metadata.list], [mate, 'person_tasks']);
});

type ToolRow = { user_name: string; todo: number; in_progress: number; in_review: number; overdue: number; due_this_week: number; done: number; total: number };
const row = (rows: ToolRow[], who: string) => rows.find((entry) => entry.user_name === nameOf(who));

test('Defty\'s workload has the card\'s overdue and due-this-week numbers, and what was finished in the days asked for', async () => {
  const seven = (await executeToolCall('get_team_workload', {}, org, owner)).result as ToolRow[];
  assert.deepEqual(row(seven, 'member'), { user_name: nameOf('member'), todo: 4, in_progress: 1, in_review: 1, overdue: 3, due_this_week: 2, done: 1, total: 7 });
  assert.deepEqual(row(seven, 'mate'), { user_name: nameOf('mate'), todo: 3, in_progress: 0, in_review: 0, overdue: 1, due_this_week: 2, done: 1, total: 4 });
  assert.equal(row(seven, 'bot')!.overdue, 1, 'agents stay in this answer');
  assert.deepEqual(['gone', 'removed'].map((who) => row(seven, who)), [undefined, undefined], 'not someone deactivated or removed');
  const month = (await executeToolCall('get_team_workload', { days: 45 }, org, owner)).result as ToolRow[];
  assert.equal(row(month, 'member')!.done, 2);
  const day1 = (await executeToolCall('get_team_workload', { days: 1 }, org, owner)).result as ToolRow[];
  assert.equal(row(day1, 'member')!.done, 0);
  assert.deepEqual([day1, seven, month].map((rows) => row(rows, 'guest')?.done ?? 0), [0, 2, 4], 'a task made as done is finished on the day it was made, once');
  const refused = await executeToolCall('get_team_workload', {}, org, guest);
  assert.equal(refused.result.code, 'NOT_AVAILABLE_TO_GUESTS');
});

test('an employee\'s team_workload keeps to its projects and passes the days on', async () => {
  const ctx = (id: string, slug: string) => ({ org_id: org, employee_id: id, employee_slug: `${slug}-${run}`, trust_level: 'standard' as const });
  const all = payload(await teamWorkload({ days: 45 }, ctx(employee, 'helper')) as never) as ToolRow[];
  assert.deepEqual([row(all, 'member')!.overdue, row(all, 'member')!.due_this_week, row(all, 'member')!.done], [3, 2, 2]);
  assert.equal(row(all, 'bot')!.overdue, 1);
  assert.deepEqual(['gone', 'removed'].map((who) => row(all, who)), [undefined, undefined]);
  const few = payload(await teamWorkload({}, ctx(scopedEmployee, 'scoped')) as never) as ToolRow[];
  assert.deepEqual(few.map((entry) => [entry.user_name, entry.due_this_week, entry.total]), [[nameOf('mate'), 1, 1]]);
});

test('a personal AI app\'s team_workload has the same numbers', async () => {
  const ask = async (user: string, args: { days?: number }) => payload(await humanTeamWorkload(args, { org_id: org, user_id: user, role: 'member', scopes: ['read:tasks'] } as never) as never);
  const answer = await ask(owner, { days: 45 });
  assert.equal(answer.days, 45);
  const entry = answer.workload.find((person: { user_id: string }) => person.user_id === member);
  assert.deepEqual(entry, { user_id: member, name: nameOf('member'), open_tasks: 6, overdue: 3, due_this_week: 2, done: 2 });
  assert.equal((await ask(admin, {})).workload.find((person: { user_id: string }) => person.user_id === member).overdue, 4);
  assert.ok(!answer.workload.some((person: { user_id: string }) => [bot, gone, removed, outsider].includes(person.user_id)));
  const guestAnswer = await ask(guest, {});
  assert.deepEqual(guestAnswer.workload.map((person: { user_id: string }) => person.user_id), [guest], 'a guest sees the people they share a space with');
});

test('an invitation appears on Team and in personal workload only with visible open work', async () => {
  // The guest starts with completed tasks only.
  const snapshot = async (viewer: 'owner' | 'admin') => {
    const person = of(await card(viewer), guest);
    const result = payload(await humanTeamWorkload({}, {
      org_id: org, user_id: PEOPLE[viewer], role: 'member', scopes: ['read:tasks'],
    } as never) as never);
    const row = result.workload.find((entry: { user_id: string }) => entry.user_id === guest);
    if (person) assert.ok(!('pending' in person));
    if (row) assert.ok(!('pending' in row));
    return [person?.active, row?.open_tasks];
  };
  const absent = [undefined, undefined];
  const added: string[] = [];
  try {
    await c.query('UPDATE users SET email_verified = false, password_hash = NULL WHERE id = $1', [guest]);
    assert.deepEqual(await snapshot('owner'), absent);
    added.push(await task({ title: 'private', to: guest, restricted: true }));
    assert.deepEqual(await snapshot('owner'), absent);
    assert.deepEqual(await snapshot('admin'), [1, 1], 'only the creator here can see that assignment');

    await c.query("UPDATE users SET password_hash = '' WHERE id = $1", [guest]);
    assert.deepEqual(await snapshot('owner'), absent);
    added.push(await task({ title: 'shared backlog', to: member, also: [guest], status: 'backlog' }));
    assert.deepEqual(await snapshot('owner'), [0, 1], 'backlog is open but not active');
    await c.query("UPDATE tasks SET status = 'cancelled' WHERE id = ANY($1)", [added]);
    assert.deepEqual(await snapshot('owner'), absent);
    await c.query("UPDATE users SET password_hash = 'set' WHERE id = $1", [guest]);
    assert.deepEqual(await snapshot('owner'), [0, 0]);
    await c.query('UPDATE users SET email_verified = true, password_hash = NULL WHERE id = $1', [guest]);
    assert.deepEqual(await snapshot('owner'), [0, 0]);
  } finally {
    await c.query('UPDATE users SET email_verified = true, password_hash = NULL WHERE id = $1', [guest]);
    await c.query('DELETE FROM tasks WHERE id = ANY($1)', [added]);
  }
});
