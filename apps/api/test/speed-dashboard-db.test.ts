/**
 * GET /api/dashboard after its two per-item loops became at most three statements and its reads started to overlap:
 * the same bytes as before (speed-dashboard-before.test.ts, the route as it was) on the same rows, for every kind of
 * viewer, with far fewer statements and no more rows. The clock of `Date` stands still for each pair of calls, so the
 * two answers agree in every byte, their time of answer too. Outside the loops, Home saves four statements for
 * the task lists and a fifth when recent activity has rows. Time per call is printed, not asserted.
 *
 * Messages of one and the same time are the one case the route as it was gave no rule for. The rows compared above
 * have none; a test of their own has them.
 *
 * Every compared fixture is also measured at the ordinary pool: how many connections one request holds at once, and
 * for how long in all. Home's own reads run two at a time; a read's own lookups (waiting comments, mention names) may
 * ask for more, and the pool's size bounds both. With nothing of the person's to read, Home holds one connection. The
 * median time held is printed for every fixture. Each fixture with something to read must hold its connections for
 * strictly less time; each with nothing to read must send exactly four statements fewer and, in one of its two
 * measurements at least, hold its one connection no longer than before plus the noise of the route measured against
 * itself (assertPoolInvariants, below).
 *
 * Run: pnpm --filter @deft/api test test/speed-dashboard-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test, type TestContext } from 'node:test';
import pg from 'pg';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const { closeDb, db } = await import('../src/lib/db.js');
const { dashboardRoutes } = await import('../src/routes/dashboard.js');
const { dashboardBeforeRoutes } = await import('./speed-dashboard-before.test.js');

const skip = !safeTestDatabaseUrl();
// In CI a skipped comparison would read as a passed one.
if (skip && /^(?:1|true)$/i.test(process.env.CI ?? '')) {
  test('CI gives this comparison its database', () => {
    assert.fail('nothing was compared: set DEFT_TEST_DATABASE_URL to the disposable database DATABASE_URL names');
  });
}
const run = randomUUID().replace(/-/g, '').slice(0, 8);
let fx: DrivesFixture;

// What one request asks of the database: every statement of the app's connections, the rows each returns, and the
// time each takes. The fixture's own connection is left out, and so is the setting a new connection is given.
const ASSIGNEE_BATCH_SQL = /with\s+candidate_links\s+as\s+materialized\b/i;
const counter = { on: false, statements: 0, rows: 0, assigneeRows: 0, ms: 0, texts: [] as string[] };
const realQuery = pg.Client.prototype.query as (...args: any[]) => any;
pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
  const text: string = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
  if (!counter.on || this === fx?.client || text.startsWith('SET jit')) return realQuery.apply(this, args);
  const started = performance.now();
  const isAssigneeBatch = ASSIGNEE_BATCH_SQL.test(text);
  const done = (result?: { rows?: unknown[] }) => {
    const count = result?.rows?.length ?? 0;
    counter.statements += 1;
    counter.texts.push(text);
    counter.rows += count;
    if (isAssigneeBatch) counter.assigneeRows += count;
    counter.ms += performance.now() - started;
  };
  const last = args.length - 1;
  if (typeof args[last] === 'function') {
    const callback = args[last];
    args[last] = (error: unknown, result: { rows?: unknown[] }) => { done(result); callback(error, result); };
    return realQuery.apply(this, args);
  }
  return realQuery.apply(this, args).then(
    (result: { rows?: unknown[] }) => { done(result); return result; },
    (error: unknown) => { done(); throw error; },
  );
} as never;

const FIXED_NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
let fixedClockDepth = 0;

/** Freezes `Date` at `FIXED_NOW` across nested helpers while keeping `performance.now` real. */
async function withFixedDate<T>(fn: () => Promise<T>): Promise<T> {
  if (fixedClockDepth === 0) mock.timers.enable({ apis: ['Date'], now: FIXED_NOW });
  fixedClockDepth += 1;
  try {
    return await fn();
  } finally {
    fixedClockDepth -= 1;
    if (fixedClockDepth === 0) mock.timers.reset();
  }
}

const q = (text: string, values: unknown[] = []) => fx.client.query(text, values);
/** A stored timestamp `seconds` before `FIXED_NOW`, as the app stores them (UTC, no zone). */
const ago = (seconds: number) => new Date(FIXED_NOW - seconds * 1000).toISOString().replace('Z', '');
const day = (offset: number) => new Date(FIXED_NOW + offset * 86_400_000).toISOString().slice(0, 10);

async function chat(type: 'public' | 'private' | 'dm', members: string[], options: { archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await q('INSERT INTO spaces (id, org_id, name, type, is_archived, created_by) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, fx.orgId, `speed-${run}-${id.slice(0, 8)}`, type, options.archived === true, fx.people.owner]);
  for (const user of members) await q('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, user]);
  return id;
}

async function say(space: string, user: string, content: string, at: string, options: { parent?: string; deleted?: boolean; id?: string } = {}) {
  const id = options.id ?? randomUUID();
  await q('INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, is_deleted, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [id, fx.orgId, space, user, content, options.parent ?? null, options.deleted === true, at]);
  return id;
}

let prefixes = 0;
async function project(name: string, options: { lead?: string; archived?: boolean; deleted?: boolean; space?: string } = {}): Promise<string> {
  const id = randomUUID();
  await q('INSERT INTO projects (id, org_id, name, prefix, color, lead_id, is_archived, is_deleted, task_counter) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 50)',
    [id, fx.orgId, name, `S${run.slice(0, 4)}${prefixes += 1}`.toUpperCase(), prefixes % 2 ? '#3355aa' : null,
      options.lead ?? null, options.archived === true, options.deleted === true]);
  if (options.space) await q('INSERT INTO project_spaces (id, project_id, space_id) VALUES ($1, $2, $3)', [randomUUID(), id, options.space]);
  return id;
}

let numbers = 0;
async function task(projectId: string, fields: {
  status?: string; priority?: string; assignee?: string; due?: string; restricted?: boolean; named?: string[]; deleted?: boolean;
} = {}): Promise<string> {
  const id = randomUUID();
  numbers += 1;
  await q(`INSERT INTO tasks (id, org_id, project_id, number, title, status, priority, assignee_id, created_by, due_date, is_deleted, metadata)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
  [id, fx.orgId, projectId, numbers, `Task ${numbers}`, fields.status ?? 'todo', fields.priority ?? 'p2', fields.assignee ?? null,
    fields.named?.[0] ?? fx.people.owner, fields.due ? `${fields.due}T12:00:00` : null, fields.deleted === true,
    fields.restricted ? JSON.stringify({ visibility: 'restricted' }) : null]);
  return id;
}

async function seed() {
  const { owner, admin, member, member2, guest, agentUser } = fx.people;
  const team = fx.spaces.team;

  // Chats: every case the unread card tells apart.
  const withAgent = await chat('dm', [member, agentUser]);
  const withPerson = await chat('dm', [member, member2]);
  await say(withAgent, agentUser, '**Done** and filed', ago(50));
  await say(withPerson, member2, 'a<b & "q" <p>x</p>', ago(40));
  const sameTime = ago(300);
  for (let i = 0; i < 3; i += 1) await say(await chat('public', [member, member2, guest]), member2, `Same moment ${i}`, sameTime);
  const close = await chat('public', [member, member2]);
  const closeAt = ago(200);
  await say(close, member2, 'First of two within a millisecond', closeAt);
  await say(close, admin, 'Second of two within a millisecond', `${closeAt}001`);
  const read = await chat('public', [member, member2]);
  const readAt = `${ago(100).slice(0, 19)}.123456`;
  await say(read, member2, 'Read already', readAt);
  await q('UPDATE space_members SET last_read_at = $1 WHERE space_id = $2 AND user_id = $3', [readAt, read, member]);
  const threadsOnly = await chat('public', [member, member2]);
  const parent = await say(threadsOnly, member2, 'Old parent', ago(5000));
  await q('UPDATE space_members SET last_read_at = $1 WHERE space_id = $2', [ago(4000), threadsOnly]);
  await say(threadsOnly, member2, 'A reply', ago(10), { parent });
  await say(await chat('public', [member, member2]), member2, 'Removed', ago(20), { deleted: true });
  await say(await chat('public', [member]), member, 'Mine alone', ago(20));
  await say(await chat('public', [member, member2], { archived: true }), member2, 'Archived', ago(20));
  const ownLast = await chat('public', [member, member2]);
  await say(ownLast, member2, 'Before mine', ago(90));
  await say(ownLast, member, 'My answer, the last one', ago(30));
  await say(await chat('public', [member, member2]), member2, `Long ${'word '.repeat(60)}👩‍👩‍👧 end`, ago(60));
  await say(await chat('public', [member, member2]), member2, '', ago(70));
  await chat('public', [member]);
  await say(team, member2, 'To the team', ago(15));
  // Scale: many more chats, some read.
  for (let i = 0; i < 24; i += 1) {
    const room = await chat('public', [member, member2]);
    for (let j = 0; j < 4; j += 1) await say(room, member2, `Chat ${i} message ${j}`, ago(1000 + i * 10 + j));
    if (i % 3 === 0) await q('UPDATE space_members SET last_read_at = $1 WHERE space_id = $2 AND user_id = $3', [ago(1), room, member]);
  }

  // Projects and tasks.
  const linked = await project('Linked to the team', { space: team });
  const apart = await project('No chat', { lead: member2 });
  await project('Empty', { space: team });
  await project('Led by the guest', { lead: guest });
  for (const gone of [await project('Archived', { archived: true }), await project('Deleted', { deleted: true })]) {
    await task(gone, { assignee: member, due: day(0) });
  }
  const tasks = [
    // Distinct priority here: two independent plans need not return ties in the same order.
    // Exact ties are compared separately below, including My Work and attention.
    await task(linked, { assignee: member, due: day(0), priority: 'p3' }),
    await task(linked, { assignee: member, due: day(0), priority: 'p1' }),
    await task(linked, { assignee: member, due: day(2) }),
    await task(linked, { assignee: member, due: day(-3), priority: 'p0' }),
    await task(linked, { assignee: member, status: 'in_progress' }),
    await task(linked, { assignee: member, status: 'done' }),
    await task(linked, { assignee: member2, status: 'done' }),
    await task(linked, { assignee: member2, restricted: true }),
    await task(linked, { assignee: member2, restricted: true, status: 'done', named: [member] }),
    await task(linked, { assignee: guest, restricted: true }),
    await task(linked, { status: 'cancelled' }),
    await task(linked, { assignee: member, deleted: true }),
    await task(apart, { assignee: member, due: day(1) }),
    await task(apart, { assignee: guest }),
    await task(apart, { assignee: member2, restricted: true }),
  ];
  await q('INSERT INTO task_assignees (id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), tasks[7], admin]);
  await q('INSERT INTO task_assignees (id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), tasks[6], member]);
  for (let i = 0; i < 24; i += 1) {
    const many = await project(`Scale ${i}`, i % 2 ? { space: team } : {});
    for (let j = 0; j < 8; j += 1) {
      await task(many, { status: j % 3 === 0 ? 'done' : 'todo', assignee: j % 4 === 0 ? member : member2, restricted: j === 7 });
    }
  }
  for (let i = 0; i < 20; i += 1) {
    await q('INSERT INTO task_activity (id, org_id, task_id, user_id, action, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [randomUUID(), fx.orgId, tasks[i % tasks.length], i % 2 ? agentUser : member2, 'commented', ago(i)]);
  }

  // The rest of the page.
  for (let i = 0; i < 3; i += 1) {
    await q('INSERT INTO wiki_pages (id, org_id, type, title, slug, summary, content) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [randomUUID(), fx.orgId, 'decision', `Decision ${i}`, `speed-${run}-${i}`, i ? 'Why' : null, 'Text']);
  }
  await q('INSERT INTO standups (id, org_id, date, generated_by, summary, raw_data) VALUES ($1, $2, $3, $4, $5, $6)',
    [randomUUID(), fx.orgId, ago(0), member, 'All on track', JSON.stringify({ generator: 'test' })]);
  for (let i = 0; i < 3; i += 1) {
    await q('INSERT INTO events (id, org_id, source, event_type, title, timestamp, user_id, metadata) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [randomUUID(), fx.orgId, 'ics', 'calendar_event', `Meeting ${i}`, `${day(0)}T12:00:00`, member, '{}']);
  }
  await q(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status)
    VALUES ($1, $2, $3, 'create_task', $4, 'quick', 'pending')`,
  [randomUUID(), fx.orgId, member, JSON.stringify({ title: 'From the agent', project_id: linked })]);
  await q(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status, executed_at, error)
    VALUES ($1, $2, $3, 'create_task', $4, 'quick', 'approved', $5, 'It did not work')`,
  [randomUUID(), fx.orgId, owner, JSON.stringify({ title: 'Failed', project_id: linked }), ago(5)]);
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('speedhome', {
    routes: [{ path: '/api/dashboard', app: dashboardRoutes }, { path: '/api/before', app: dashboardBeforeRoutes }],
  });
  await seed();
  // Nothing gives a rule for tasks of one priority and date, nor for chats of one time, so those come as the plan reads
  // them. Were the database's own upkeep to come between two answers, the plan could change there, and with it the
  // order: do that work now, so that none is due.
  await fx.client.query('VACUUM ANALYZE tasks, projects, task_assignees, spaces, space_members');
});

after(async () => {
  if (skip) return;
  if (fx) {
    const orgs = [[fx.orgId, fx.otherOrgId]];
    for (const table of ['agent_actions', 'events', 'standups', 'wiki_pages', 'task_activity']) {
      await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
    }
    await q('DELETE FROM task_assignees WHERE task_id IN (SELECT id FROM tasks WHERE org_id = ANY($1::text[]))', orgs);
    await q('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id = ANY($1::text[]))', orgs);
    for (const table of ['tasks', 'projects', 'messages']) await q(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, orgs);
    await fx.teardown();
  }
  await closeDb();
});

/** One request, with what it asked of the database. */
async function call(userId: string, path: string) {
  return withFixedDate(async () => {
    Object.assign(counter, { on: true, statements: 0, rows: 0, assigneeRows: 0, ms: 0, texts: [] });
    const started = performance.now();
    try {
      const response = await fx.request(userId, 'GET', path);
      const bytes = Buffer.from(await response.arrayBuffer());
      const wall = performance.now() - started;
      counter.on = false;
      const text = bytes.toString('utf8');
      assert.equal(response.status, 200, text);
      return { bytes, text, statements: counter.statements, texts: counter.texts, rows: counter.rows, assigneeRows: counter.assigneeRows, ms: counter.ms, wall };
    } finally {
      counter.on = false;
    }
  });
}

/** The route as it was and as it is, asked at one instant. Only `Date` stands still; `performance.now` runs on. */
async function pair(userId: string, zone: string) {
  return withFixedDate(async () => {
    const was = await call(userId, `/api/before${zone}`);
    const is = await call(userId, `/api/dashboard${zone}`);
    return { was, is, at: new Date(FIXED_NOW).toISOString() };
  });
}

// The pool every request of the app reads through; the fixture has a connection of its own, outside it.
const ordinary = (db as typeof db & { $client: pg.Pool }).$client;

/** One request's checkouts of the ordinary pool, each timed from the moment it is handed out to its release. */
async function pooled(userId: string, path: string) {
  const busy = () => [ordinary.totalCount - ordinary.idleCount, ordinary.waitingCount];
  assert.deepEqual(busy(), [0, 0], 'no connection is held or waited for before a request');
  const listeners = () => [ordinary.listenerCount('acquire'), ordinary.listenerCount('release')];
  const already = listeners();
  const open = new Map<pg.PoolClient, number>();
  const holds: number[] = [];
  const wrong: string[] = [];
  let acquisitions = 0;
  let peak = 0;
  let waiting = 0;
  const acquired = (client: pg.PoolClient) => {
    if (open.has(client)) wrong.push('a held connection was handed out again');
    open.set(client, performance.now());
    acquisitions += 1;
    peak = Math.max(peak, open.size);
    waiting = Math.max(waiting, ordinary.waitingCount);
  };
  const released = (_error: unknown, client: pg.PoolClient) => {
    const since = open.get(client);
    if (since === undefined) wrong.push('a release without its checkout');
    else holds.push(performance.now() - since);
    open.delete(client);
  };
  ordinary.on('acquire', acquired);
  ordinary.on('release', released);
  let answer: Awaited<ReturnType<typeof call>>;
  try {
    answer = await call(userId, path);
  } finally {
    ordinary.off('acquire', acquired);
    ordinary.off('release', released);
  }
  assert.deepEqual(listeners(), already, 'the listeners are gone');
  assert.deepEqual(wrong, []);
  assert.ok(acquisitions > 0 && peak > 0, 'the request was seen at the pool');
  assert.deepEqual([open.size, holds.length], [0, acquisitions], 'every checkout was released and timed');
  assert.deepEqual(busy(), [0, 0], 'no connection is held or waited for after a request');
  return { ...answer, peak, waiting, acquisitions, held: holds.reduce((sum, one) => sum + one, 0) };
}

type Pooled = Awaited<ReturnType<typeof pooled>>;
/** What one side did over a fixture's measured requests. Every measured request of a side sends the same statements. */
type Side = { peak: number; waiting: number; acquisitions: number; statements: number; held: number[] };
/** Which of a request's reads ask the pool for several connections at once, if any. */
type Fan = 'none' | 'comment previews' | 'mention names';
type Measured = { label: string; fan: Fan; before: Side; after: Side; lower: boolean };
const measured: Measured[] = [];
/** Requests of each side per fixture: the first ones only warm the connections; which side goes first alternates. */
const WARM = 2;
const ROUNDS = 8;
/** The three zones the viewers are compared in; for the outsider, the three fixtures with nothing to read. */
const ZONES = ['', '?tz=Pacific/Kiritimati', '?tz=America/Los_Angeles'] as const;

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2;
};
/** The value at `share` of the way up, by nearest rank: one of the values, never one between them. */
const rank = (values: number[], share: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * share) - 1]!;

/**
 * Two paths asked in turn at one instant of `Date`, WARM rounds to warm the connections and then ROUNDS kept, which
 * one goes first alternating. Both answer the same bytes in every round. Round i of one side is paired with round i of
 * the other.
 */
async function inTurn(label: string, userId: string, paths: Record<'before' | 'after', string>) {
  const runs = { before: [] as Pooled[], after: [] as Pooled[] };
  await withFixedDate(async () => {
    for (let round = -WARM; round < ROUNDS; round += 1) {
      const one = {} as Record<'before' | 'after', Pooled>;
      for (const side of round % 2 ? ['after', 'before'] as const : ['before', 'after'] as const) one[side] = await pooled(userId, paths[side]);
      assertSameBytes(paths.before.startsWith('/api/before') ? withoutAdditionalAssignees(one.after.bytes) : one.after.bytes, one.before.bytes, `${label}, round ${round}`);
      if (round >= 0) { runs.before.push(one.before); runs.after.push(one.after); }
    }
  });
  return runs;
}

/** One side's measured requests, summed up; they must all have sent the same number of statements. */
function sideOf(all: Pooled[], label: string): Side {
  const statements = [...new Set(all.map((one) => one.statements))];
  assert.equal(statements.length, 1, `${label}: the measured requests sent ${statements.join(', ')} statements, not one number`);
  return {
    peak: Math.max(...all.map((one) => one.peak)), waiting: Math.max(...all.map((one) => one.waiting)),
    acquisitions: all[0]!.acquisitions, statements: statements[0]!, held: all.map((one) => one.held),
  };
}

/** Measures one fixture at the pool, the route as it was and as it is in turn, on rows both answer alike. */
async function atThePool(t: TestContext, label: string, userId: string, zone: string, fan: Fan) {
  const runs = await inTurn(label, userId, { before: `/api/before${zone}`, after: `/api/dashboard${zone}` });
  const before = sideOf(runs.before, `${label}, before`);
  const after = sideOf(runs.after, `${label}, after`);
  assert.deepEqual([before.held.length, after.held.length], [ROUNDS, ROUNDS], 'a sample is missing');
  const max = ordinary.options.max!;
  assert.ok(before.peak <= max && after.peak <= max, `${label}: more connections than the pool holds`);
  // With no read fanning out inside itself, what is held at once is Home's own two reads at most.
  if (fan === 'none') assert.ok(after.peak <= 2, `${label}: ${after.peak} connections held at once`);
  const lower = median(after.held) < median(before.held);
  measured.push({ label, fan, before, after, lower });

  const { all, unread } = await chats(userId);
  const projects = JSON.parse(runs.before[0]!.text).projects.length as number;
  const shown = (of: Side) => `peak ${of.peak} (waiting ${of.waiting}), checkouts ${of.acquisitions}, statements ${of.statements}, held median `
    + `${median(of.held).toFixed(2)} ms, samples [${of.held.map((one) => one.toFixed(2)).join(', ')}]`;
  t.diagnostic(`[speed-dashboard-pool] ${lower ? 'lower' : 'NOT LOWER'} | ${label} | fan-out: ${fan} | chats ${all}, unread ${unread}, `
    + `projects ${projects}, pool max ${max} | before: ${shown(before)} | after: ${shown(after)}`);
}

/** What a loop over chats or projects sends for each, and the one statement each that does such a loop's work now. */
const LOOP_STATEMENT = /from "space_members" inner join lateral \(select count\(|from "messages"(?: inner join "users" on "messages"\."user_id" = "users"\."id")? where \("messages"\."space_id" = |from "tasks"(?: left join "task_assignees" on \([^)]*\))? where \("tasks"\."project_id" = /;
/** One of the four lists of the person's own tasks. */
const OWN_LIST = /from "tasks" inner join "projects" .* where \(\("tasks"\."assignee_id" = \$1 OR/;

type Answer = { text: string; statements: number; texts: string[] };
/**
 * The chats' and projects' statements counted for themselves, so that statements left out elsewhere can hide none
 * among them: before, one per chat, one more per unread one and three per project; now three at most. Everything
 * else is sent as often as before except the four lists drawn from My Work, the task details joined to activity,
 * the two candidate/scope statements when agent actions are narrowed, and the batch co-assignee statement when My
 * Work is non-empty.
 */
function assertLoops(was: Answer, is: Answer, size: { all: number; unread: number }, line: string) {
  const loops = (side: Answer) => side.texts.filter((text) => LOOP_STATEMENT.test(text)).length;
  const body = JSON.parse(was.text);
  assert.equal(loops(was), size.all + size.unread + 3 * body.projects.length, `the loops' statements before: ${line}`);
  assert.ok(loops(is) <= 3, `${loops(is)} statements for chats and projects: ${line}`);
  const narrowedActions = is.texts.some((text) => /from "agent_actions" left join "agent_employees"/i.test(text) && /source_space_id/i.test(text)) ? 2 : 0;
  const extraAssignees = is.texts.filter((text) => ASSIGNEE_BATCH_SQL.test(text)).length;
  assert.equal(extraAssignees, body.my_work.length > 0 ? 1 : 0, `additional_assignees batch statement: ${line}`);
  const saved = (body.recent_activity.length > 0 ? 5 : 4) - narrowedActions - extraAssignees;
  assert.equal(is.statements - loops(is), was.statements - loops(was) - saved, `the other statements: ${line}`);
}

const WORK_BUCKETS = ['my_work', 'due_today', 'due_this_week', 'in_progress', 'overdue'] as const;

/** Verify and strip `additional_assignees` on live Home work rows for byte parity with the previous route. */
function withoutAdditionalAssignees(bytes: Buffer): Buffer {
  const body = JSON.parse(bytes.toString('utf8'));
  for (const key of WORK_BUCKETS) {
    for (const task of body[key] as Array<Record<string, unknown>>) {
      assert.ok(Array.isArray(task.additional_assignees), `${key} task missing additional_assignees`);
      delete task.additional_assignees;
    }
  }
  return Buffer.from(JSON.stringify(body), 'utf8');
}

/** Fails at the first byte two answers differ in, showing what surrounds it: whole answers are cut short in a log. */
function assertSameBytes(is: Buffer, was: Buffer, label: string) {
  if (is.equals(was)) return;
  let at = 0;
  while (at < is.length && at < was.length && is[at] === was[at]) at += 1;
  const around = (body: Buffer) => JSON.stringify(body.subarray(Math.max(0, at - 250), at + 150).toString('utf8'));
  assert.fail(`${label}: first difference at byte ${at} (${was.length} bytes before, ${is.length} now)\n`
    + `before: ${around(was)}\nnow:    ${around(is)}`);
}

/** The person's chats, how many of them are unread, as the route counts them: the sizes the old loops ran over. */
async function chats(userId: string) {
  const { rows: [found] } = await q(`SELECT count(*)::int AS all, count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM messages m WHERE m.space_id = s.id AND m.created_at > COALESCE(sm.last_read_at, 'epoch'::timestamp)
        AND m.is_deleted = false AND m.user_id != $1 AND m.parent_id IS NULL))::int AS unread
    FROM space_members sm JOIN spaces s ON s.id = sm.space_id
    WHERE sm.user_id = $1 AND s.org_id = $2 AND s.is_archived = false`,
  [userId, userId === fx.people.outsider ? fx.otherOrgId : fx.orgId]);
  return found as { all: number; unread: number };
}

test('Home answers the same bytes as before, with at most three statements for its chats and projects', { skip }, async (t) => {
  // What the stand-in of speed-dashboard-before.test.ts rests on.
  const { rows: [invitations] } = await q(`SELECT count(*)::int AS found FROM events
    WHERE org_id = ANY($1::text[]) AND metadata->'email_invitation'->>'schema_version' = 'deft.email_calendar_event.v1'`,
  [[fx.orgId, fx.otherOrgId]]);
  assert.equal(invitations.found, 0, 'the comparison holds only without calendar invitations');

  const viewers = ['owner', 'admin', 'member', 'member2', 'guest', 'agentUser', 'outsider'] as const;
  for (const who of viewers) {
    for (const zone of ['', '?tz=Pacific/Kiritimati', '?tz=America/Los_Angeles']) {
      const id = fx.people[who];
      const { was, is, at } = await pair(id, zone);
      assertSameBytes(withoutAdditionalAssignees(is.bytes), was.bytes, `${who}${zone}`);
      assert.equal(JSON.parse(was.text).date, at, 'the clock stood still');

      const { all, unread } = await chats(id);
      const projects = JSON.parse(was.text).projects.length as number;
      const loops = all + unread + 3 * projects;
      const rest = was.statements - loops;
      const line = `${who}${zone}: chats ${all}, unread ${unread}, projects ${projects}; `
        + `statements ${was.statements} -> ${is.statements}, rows ${was.rows} -> ${is.rows}`;
      t.diagnostic(line);
      assert.ok(rest > 0, `the counter missed statements: ${line}`);
      // The old loops were `all + unread + 3 * projects` statements; together they are now three at most.
      assert.ok(is.statements - rest <= 3, line);
      assert.ok(is.statements <= was.statements, line);
      assert.ok(is.rows - is.assigneeRows <= was.rows, line);
      assertLoops(was, is, { all, unread }, line);
      await atThePool(t, `${who}${zone}`, id, zone, 'none');
      if (who === 'outsider') assert.equal(measured.at(-1)!.after.peak, 1, `nothing to read, one connection: ${line}`);
    }
  }
});

test('the rows compared are not empty ones', { skip }, async () => {
  const body = JSON.parse((await call(fx.people.member, '/api/dashboard')).text);
  for (const key of ['due_today', 'due_this_week', 'overdue', 'in_progress', 'my_work', 'unread_spaces', 'recent_activity',
    'projects', 'calendar_events', 'agent_activity', 'recent_decisions', 'attention']) {
    assert.ok(body[key].length > 0, `${key} is empty`);
  }
  assert.ok(body.standup);
  const empty = JSON.parse((await call(fx.people.outsider, '/api/dashboard')).text);
  assert.deepEqual([empty.unread_spaces, empty.projects, empty.my_work], [[], [], []]);
});

test('time per call, before and after (printed only)', { skip }, async (t) => {
  const times = 40;
  const sides = { before: '/api/before', after: '/api/dashboard' };
  const seen = { before: [] as Awaited<ReturnType<typeof call>>[], after: [] as Awaited<ReturnType<typeof call>>[] };
  for (let at = 0; at < times + 3; at += 1) {
    // Turn about, so neither side always runs first; the first three rounds only warm the connections.
    for (const side of at % 2 ? ['after', 'before'] as const : ['before', 'after'] as const) {
      const one = await call(fx.people.member, sides[side]);
      if (at >= 3) seen[side].push(one);
    }
  }
  const at = (values: number[], share: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * share) - 1]!.toFixed(1);
  for (const side of ['before', 'after'] as const) {
    const wall = seen[side].map((one) => one.wall);
    const database = seen[side].map((one) => one.ms);
    t.diagnostic(`[speed-dashboard] ${side}: ${times} calls, statements ${seen[side][0]!.statements}, rows ${seen[side][0]!.rows}, `
      + `call p50 ${at(wall, 0.5)} ms p95 ${at(wall, 0.95)} ms, database time per call (statements added up) p50 ${at(database, 0.5)} ms p95 ${at(database, 0.95)} ms`);
  }
});

// Last, with a person of its own, so the rows the tests above compare stay as they are.
test('the same bytes, at most three statements, with more than two hundred unread chats', { skip }, async (t) => {
  const person = await fx.addPerson();
  const writer = fx.people.member2;
  for (let i = 0; i < 230; i += 1) {
    const room = await chat('public', [person]);
    const at = ago(2000 + i);
    const before = await say(room, writer, `Earlier in ${i}`, ago(9000 + i));
    await say(room, writer, `Newest in ${i}`, at);
    // Two last messages a microsecond apart: in chats the card shows, and in one far down the list.
    if (i < 3 || i === 200) await say(room, writer, `Also newest in ${i}`, `${at}001`);
    if (i === 4) await say(room, person, 'Mine, the last one', ago(1999));
    if (i === 5) await say(room, writer, 'Removed', ago(10), { deleted: true });
    if (i === 6) await say(room, writer, 'A reply, later', ago(10), { parent: before });
    if (i >= 220) await q('UPDATE space_members SET last_read_at = $1 WHERE space_id = $2', [ago(1), room]);
  }

  const { was, is } = await pair(person, '');
  assertSameBytes(withoutAdditionalAssignees(is.bytes), was.bytes, 'many chats');

  const { all, unread } = await chats(person);
  assert.deepEqual([all, unread], [230, 220]);
  const answer = JSON.parse(was.text);
  assert.equal(answer.unread_spaces.length, 8);
  assert.equal(answer.unread_spaces.filter((space: { last_message: string }) => /^Also newest in [012]$/.test(space.last_message)).length, 3,
    'the chats whose last two messages are a microsecond apart are shown with the later one');
  const loops = all + unread + 3 * answer.projects.length;
  const rest = was.statements - loops;
  const line = `chats ${all}, unread ${unread}, projects ${answer.projects.length}; statements ${was.statements} -> ${is.statements}, `
    + `rows ${was.rows} -> ${is.rows}; call ${was.wall.toFixed(1)} -> ${is.wall.toFixed(1)} ms, database ${was.ms.toFixed(1)} -> ${is.ms.toFixed(1)} ms`;
  t.diagnostic(line);
  assert.ok(rest > 0, `the counter missed statements: ${line}`);
  assert.ok(is.statements - rest <= 3, line);
  assert.ok(is.rows - is.assigneeRows <= was.rows, line);
  assertLoops(was, is, { all, unread }, line);
  await atThePool(t, 'many chats', person, '', 'none');
});

// The route as it was could read any one of them. Now it is the one with the highest id, on the card and off it: a
// chat off the card still takes of the card's mention names, so which of its messages is read shows on the card.
test('of messages of one time the one with the highest id is read, every time, on the card and off it', { skip }, async (t) => {
  const person = await fx.addPerson();
  const writer = fx.people.member2;
  for (let i = 0; i < 11; i += 1) await chat('public', [person]);
  // The order of the chats is the plan's here too, and many were added since: again, so that no upkeep is due.
  await fx.client.query('VACUUM ANALYZE spaces, space_members');
  // Mention names are looked up chat by chat, in the order the person's chats are read in: read as the route does.
  const { rows: inOrder } = await q(`SELECT space_members.space_id, space_members.last_read_at, spaces.name, spaces.type
    FROM space_members INNER JOIN spaces ON space_members.space_id = spaces.id
    WHERE space_members.user_id = $1 AND spaces.org_id = $2 AND spaces.is_archived = false`, [person, fx.orgId]);
  const [crowded, ...rest] = inOrder.map((row) => row.space_id as string);
  const shown = rest.slice(0, 8);
  const hidden = rest.slice(8);

  const ask = `[[deft:person:${writer}]]`;
  // As many mentions as the card's messages share between them.
  const crowd = Array.from({ length: 200 }, () => `[[deft:person:${randomUUID()}]]`).join(' ');
  /** Two messages of one time, the higher id ending in z; `highFirst` says which is stored first. */
  async function two(room: string, at: string, low: string, high: string, highFirst: boolean) {
    const base = randomUUID();
    const rows = [{ id: `${base}-a`, content: low }, { id: `${base}-z`, content: high }];
    for (const row of highFirst ? [rows[1]!, rows[0]!] : rows) await say(room, writer, row.content, at, { id: row.id });
  }
  await two(crowded!, ago(5000), 'Nothing to name', crowd, true);
  await two(shown[0]!, ago(100), `Low, ask ${ask}`, `High, ask ${ask}`, true);
  await two(shown[1]!, ago(101), `Low, ask ${ask}`, `High, ask ${ask}`, false);
  for (const [at, room] of shown.slice(2).entries()) await say(room, writer, `Ask ${ask}`, ago(102 + at));
  for (const [at, room] of hidden.entries()) await say(room, writer, 'Far down', ago(6000 + at));

  async function answer(path: string): Promise<Buffer> {
    return withFixedDate(async () => (await call(person, path)).bytes);
  }
  const card = (bytes: Buffer) => new Map<string, string>(JSON.parse(bytes.toString('utf8')).unread_spaces
    .map((space: { space_id: string; last_message: string }) => [space.space_id, space.last_message]));
  const lowerIds = (step: string) => q(`UPDATE messages SET created_at = created_at ${step} interval '1 microsecond'
    WHERE space_id = ANY($1::text[]) AND id LIKE '%-a'`, [[crowded, ...shown]]);

  // First the mentions sit on the higher id, then on the lower one: the id decides, not what a message says.
  for (const [crowdOn, name] of [['z', '@Person'], ['a', '@member2']] as const) {
    await q(`UPDATE messages SET content = CASE WHEN id LIKE '%-' || $2 THEN $3 ELSE 'Nothing to name' END
      WHERE space_id = $1`, [crowded, crowdOn, crowd]);
    const tied = await answer('/api/dashboard');
    for (let run = 0; run < 3; run += 1) assertSameBytes(await answer('/api/dashboard'), tied, `again, mentions on -${crowdOn}`);
    const previews = card(tied);
    assert.deepEqual([...previews.keys()].sort(), [...shown].sort(), 'the card holds the newest eight');
    assert.deepEqual([previews.get(shown[0]!), previews.get(shown[1]!), previews.get(shown[2]!)],
      [`High, ask ${name}`, `High, ask ${name}`, `Ask ${name}`]);

    // With the lower ids a microsecond earlier there is nothing left to choose, and the route as it was answers these
    // very bytes: the choice made above is one it could have made, and no new outcome is possible.
    await lowerIds('-');
    assertSameBytes(withoutAdditionalAssignees(tied), await answer('/api/before'), `as before, mentions on -${crowdOn}`);
    await atThePool(t, `mentions on -${crowdOn}, times apart`, person, '', 'mention names');
    await lowerIds('+');
  }
});

// Home's one lookup per pending item: the document's name of each comment still waiting, all side by side
// (lib/approval-review-facts.ts). Last, since these approvals are the newest activity in the workspace.
test('twelve waiting document comments fill the pool, before and after, and no further', { skip }, async (t) => {
  const person = await fx.addPerson();
  const drive = await fx.insertDrive({ kind: 'open', name: 'Waiting comments' });
  for (let i = 0; i < 12; i += 1) {
    const document = await fx.insertDocument({ driveId: drive, title: `Waiting on ${i}` });
    const action = randomUUID();
    const comment = randomUUID();
    await q(`INSERT INTO agent_actions (id, org_id, user_id, action, params, approval_tier, approval_status)
      VALUES ($1, $2, $3, 'comment_on_document', $4, 'full', 'pending')`,
    [action, fx.orgId, person, JSON.stringify({ document_id: document, comment_id: comment })]);
    await q(`INSERT INTO document_comments (id, org_id, document_id, body_json, body_text, author_user_id, agent_user_id, action_id, is_deleted)
      VALUES ($1, $2, $3, '{"type":"doc","content":[]}'::jsonb, 'Which date?', $4, $5, $6, true)`,
    [comment, fx.orgId, document, person, fx.people.agentUser, action]);
  }

  const { was, is } = await pair(person, '');
  assertSameBytes(withoutAdditionalAssignees(is.bytes), was.bytes, 'waiting comments');
  // A waiting comment's place is named by its own preview only, so all twelve names say all twelve were read.
  const named = JSON.parse(was.text).agent_activity
    .filter((action: { target?: { name?: string } }) => action.target?.name?.startsWith('Waiting on '));
  assert.equal(named.length, 12);

  await atThePool(t, 'waiting comments', person, '', 'comment previews');
  const { before, after } = measured.at(-1)!;
  assert.deepEqual([before.peak, after.peak], [4, 4], 'the previews fill the pool');
  assert.ok(before.waiting > 0 && after.waiting > 0, 'and more of them wait for it');
});

// Each list has a person here for whom it is the only one with a row, so a list left out wrongly would show.
test('the lists of one\'s own tasks: none, only a shared task, and one row in each list, byte for byte', { skip }, async () => {
  const work = await project('Own lists');
  const lists = ['due_today', 'due_this_week', 'overdue', 'in_progress'] as const;
  type Case = { name: string; task?: { own: boolean; status?: string; due?: string }; open: number; held: Array<(typeof lists)[number]> };
  const cases: Case[] = [
    { name: 'no task at all', open: 0, held: [] },
    { name: 'only named on another person\'s task', task: { own: false, due: day(0) }, open: 1, held: ['due_today'] },
    { name: 'own task done', task: { own: true, status: 'done', due: day(-1) }, open: 0, held: [] },
    { name: 'due today', task: { own: true, due: day(0) }, open: 1, held: ['due_today'] },
    { name: 'due this week', task: { own: true, due: day(3) }, open: 1, held: ['due_this_week'] },
    { name: 'overdue', task: { own: true, due: day(-2) }, open: 1, held: ['overdue'] },
    { name: 'in progress', task: { own: true, status: 'in_progress' }, open: 1, held: ['in_progress'] },
  ];
  for (const one of cases) {
    const person = await fx.addPerson();
    if (one.task) {
      const id = await task(work, { assignee: one.task.own ? person : fx.people.member2, status: one.task.status, due: one.task.due });
      if (!one.task.own) await q('INSERT INTO task_assignees (id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), id, person]);
    }
    const { was, is } = await pair(person, '?tz=UTC');
    assertSameBytes(withoutAdditionalAssignees(is.bytes), was.bytes, one.name);
    const body = JSON.parse(was.text);
    assert.equal(body.my_work.length, one.open, one.name);
    assert.deepEqual(lists.map((list) => body[list].length), lists.map((list) => (one.held.includes(list) ? 1 : 0)), one.name);
    assert.equal(is.texts.filter((text) => OWN_LIST.test(text)).length, 0, one.name);
    assert.equal(was.texts.filter((text) => OWN_LIST.test(text)).length, 4, one.name);
  }
});

test('equal dates and priorities keep the My Work order in each list', { skip }, async () => {
  const left = await project('First project');
  const right = await project('Second project');
  for (const [offset, list] of [[-1, 'overdue'], [0, 'due_today'], [1, 'due_this_week']] as const) {
    const assignee = await fx.addPerson();
    const fields = { assignee, due: day(offset), priority: 'p1', status: 'in_progress' };
    const first = await task(left, fields);
    const second = await task(right, fields);
    const body = JSON.parse((await call(assignee, '/api/dashboard?tz=UTC')).text);
    const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
    assert.deepEqual(ids(body.my_work).sort(), [first, second].sort());
    assert.deepEqual(ids(body[list]), ids(body.my_work));
    assert.deepEqual(ids(body.in_progress), ids(body.my_work));
    if (list === 'overdue') {
      const cards = body.attention.filter((card: { kind: string }) => card.kind === 'overdue_task');
      assert.deepEqual(cards.map((card: { task_id: string }) => card.task_id), ids(body.my_work));
    }
  }
});

test('weekly tasks keep date then priority order, and shared tasks are in each list', { skip }, async (t) => {
  const work = await project('Week');
  const assignee = await fx.addPerson();
  const last = await task(work, { assignee, due: day(7), priority: 'p0' });
  const low = await task(work, { assignee, due: day(1), priority: 'p3' });
  const high = await task(work, { assignee, due: day(1), priority: 'p1', status: 'in_progress' });
  const shared = await task(work, { assignee: fx.people.member, due: day(1), status: 'in_progress' });
  await q('INSERT INTO task_assignees (id, task_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), shared, assignee]);
  const { was, is } = await pair(assignee, '?tz=UTC');
  assertSameBytes(withoutAdditionalAssignees(is.bytes), was.bytes, 'weekly order');
  const body = JSON.parse(is.text);
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
  assert.deepEqual(ids(body.due_this_week), [high, shared, low, last]);
  assert.deepEqual(ids(body.in_progress), [high, shared]);
  assert.ok(ids(body.my_work).includes(shared));
  t.diagnostic('Home statements ' + is.statements);
  assert.equal(is.texts.filter((text) => OWN_LIST.test(text)).length, 0);
});

// The fixtures with nothing to read differ the least, so they are measured a second time, by the same rounds.
test('nothing to read, measured a second time: still one connection', { skip }, async (t) => {
  for (const zone of ZONES) {
    await atThePool(t, `repeat: outsider${zone}`, fx.people.outsider, zone, 'none');
  }
});

/**
 * How far apart the held times of one and the same route come out on this runner and this database: the larger of
 * the widest gap between two same-route medians and the 75th percentile of the gaps between paired requests. The
 * percentile is taken over every pair, so one pair that happens to agree, or one that happens to stall, moves it
 * little; the median gaps keep it from being narrower than what two medians of the same route were seen to differ by.
 */
function noiseBandOf(medianGaps: number[], pairGaps: number[]): number {
  assert.ok(medianGaps.length > 0 && pairGaps.length > 0, 'the noise band is measured, not assumed');
  const band = Math.max(...medianGaps, rank(pairGaps, 0.75));
  assert.ok(Number.isFinite(band) && band >= 0, `the noise band is a length of time: ${band}`);
  return band;
}

/** Measured below, by the fixtures with nothing to read, before the last test compares them within it. */
let noiseBand: number | undefined;

// The route as it is against itself, for the outsider in each zone, by the same rounds and at the same pool as the
// fixtures above: what the route as it was and as it is may differ by when nothing between them differs.
test('nothing to read, the route against itself: how far apart its held times come out', { skip }, async (t) => {
  const medianGaps: number[] = [];
  const pairGaps: number[] = [];
  for (const zone of ZONES) {
    const label = `same route: outsider${zone}`;
    const path = `/api/dashboard${zone}`;
    const runs = await inTurn(label, fx.people.outsider, { before: path, after: path });
    const one = sideOf(runs.before, `${label}, first`);
    const other = sideOf(runs.after, `${label}, second`);
    assert.deepEqual([one.held.length, other.held.length], [ROUNDS, ROUNDS], 'a sample is missing');
    assert.equal(one.statements, other.statements, `${label}: the same route sent different statements`);
    assert.deepEqual([one.peak, other.peak], [1, 1], `${label}: nothing to read, one connection`);
    const gaps = one.held.map((held, at) => Math.abs(held - other.held[at]!));
    pairGaps.push(...gaps);
    const gap = Math.abs(median(one.held) - median(other.held));
    medianGaps.push(gap);
    t.diagnostic(`[speed-dashboard-noise] ${label} | statements ${one.statements} | held median ${median(one.held).toFixed(2)} and `
      + `${median(other.held).toFixed(2)} ms, apart ${gap.toFixed(2)} ms | pair gaps [${gaps.map((each) => each.toFixed(2)).join(', ')}]`);
  }
  assert.equal(pairGaps.length, ZONES.length * ROUNDS, 'a pair is missing');
  noiseBand = noiseBandOf(medianGaps, pairGaps);
  t.diagnostic(`[speed-dashboard-noise] median gaps [${medianGaps.map((each) => each.toFixed(2)).join(', ')}] ms, widest `
    + `${Math.max(...medianGaps).toFixed(2)} ms | ${pairGaps.length} pair gaps: median ${median(pairGaps).toFixed(2)} ms, `
    + `p75 ${rank(pairGaps, 0.75).toFixed(2)} ms | noise band ${noiseBand.toFixed(2)} ms`);
});

/** Statements of the route as it was and as it is for a viewer with nothing to read: no zone asked for, or one. */
const EMPTY_STATEMENTS = { noZone: [18, 14], zone: [16, 12] } as const;

/**
 * What every compared fixture must show at the pool; the last test and the check after it share it.
 *
 * An empty activity list already skipped the task details query. A viewer with nothing to read (the outsider,
 * three zones, each measured twice) therefore sends exactly four statements fewer than
 * before, the four lists of their own tasks: 18 -> 14 with no zone asked for and 16 -> 12 with one, the zone sparing
 * the two lookups of the person's and the workspace's own. (Two of each count begin and end the snapshot the agent
 * actions are read on.) Both hold one connection. The time those four statements
 * take, one or two milliseconds, is inside how much the runner itself varies, so these six are held to strictly fewer
 * statements, by exactly that count, and one connection before and after. Their median held time may be no more than
 * the route as it was plus the noise band measured above, in one of a viewer's two measurements at least: a slower
 * route is slower both times, a busy moment of the runner is not. Every one of the other 22 fixtures has something to
 * read, and its median held time must be strictly lower than before.
 */
function assertPoolInvariants(entries: readonly Measured[], band: number) {
  assert.ok(Number.isFinite(band) && band >= 0, `the noise band is a length of time: ${band}`);
  // Seven viewers in three zones, the many chats, the two ways round of the ties, the waiting comments; then the
  // three with nothing to read once more.
  const repeats = entries.filter((one) => one.label.startsWith('repeat: '));
  assert.deepEqual([entries.length - repeats.length, repeats.length], [7 * 3 + 1 + 2 + 1, 3], 'a fixture was not measured');
  const empty = entries.filter((one) => one.label.includes('outsider'));
  const full = entries.filter((one) => !one.label.includes('outsider'));
  assert.deepEqual([empty.length, full.length], [6, 22], 'six fixtures with nothing to read, 22 with something');

  for (const one of empty) {
    assert.ok(one.after.statements < one.before.statements,
      `${one.label}: no fewer statements than before, ${one.before.statements} -> ${one.after.statements}`);
    assert.deepEqual([one.before.statements, one.after.statements], one.label.includes('?tz=') ? EMPTY_STATEMENTS.zone : EMPTY_STATEMENTS.noZone,
      `${one.label}: not the expected fewer statements, ${one.before.statements} -> ${one.after.statements}`);
    assert.deepEqual([one.before.peak, one.after.peak], [1, 1], `${one.label}: nothing to read, one connection before and after`);
  }
  for (const zone of ZONES) {
    const both = empty.filter((one) => one.label.replace('repeat: ', '') === `outsider${zone}`);
    assert.equal(both.length, 2, `outsider${zone}: measured twice`);
    assert.ok(both.some((one) => median(one.after.held) <= median(one.before.held) + band), `outsider${zone}: held median `
      + `${both.map((one) => `${median(one.before.held).toFixed(2)} -> ${median(one.after.held).toFixed(2)} ms`).join(' and ')}, `
      + `both beyond the noise band of ${band.toFixed(2)} ms`);
  }

  const most = { before: Math.max(...entries.map((one) => one.before.peak)), after: Math.max(...entries.map((one) => one.after.peak)) };
  assert.equal(most.before, 4, 'the waiting comments filled the pool before');
  assert.ok(most.after <= most.before, `more connections at once than before: ${most.before} -> ${most.after}`);
  const losses = full.filter((one) => !(median(one.after.held) < median(one.before.held))).map((one) => one.label);
  assert.deepEqual(losses, [], 'the median time connections are held is strictly lower in every fixture with something to read');
}

test('at the pool, over every compared fixture: never more connections at once than before, and held for less', { skip }, (t) => {
  assert.equal(ordinary.options.max, 4);
  assert.ok(noiseBand !== undefined, 'the noise band was measured');
  const empty = measured.filter((one) => one.label.includes('outsider'));
  for (const one of empty) {
    const within = median(one.after.held) <= median(one.before.held) + noiseBand;
    t.diagnostic(`[speed-dashboard-pool] nothing to read | ${one.label} | statements ${one.before.statements} -> ${one.after.statements} `
      + `| peak ${one.before.peak} -> ${one.after.peak} | held median ${median(one.before.held).toFixed(2)} -> `
      + `${median(one.after.held).toFixed(2)} ms | ${one.lower ? 'lower' : 'not lower'}, ${within ? 'within' : 'BEYOND'} the noise band `
      + `of ${noiseBand.toFixed(2)} ms`);
  }
  const most = { before: Math.max(...measured.map((one) => one.before.peak)), after: Math.max(...measured.map((one) => one.after.peak)) };
  const alone = Math.max(...measured.filter((one) => one.fan === 'none').map((one) => one.after.peak));
  const full = measured.filter((one) => !one.label.includes('outsider'));
  const losses = full.filter((one) => !one.lower).map((one) => one.label);
  t.diagnostic(`[speed-dashboard-pool] pool max ${ordinary.options.max}; most held at once: before ${most.before}, after ${most.after}; `
    + `after, with no read fanning out: ${alone}`);
  t.diagnostic(`[speed-dashboard-pool] median held time not lower in ${losses.length} of ${full.length} fixtures with something to read: `
    + `${losses.join('; ') || 'none'}`);
  assertPoolInvariants(measured, noiseBand);
});

// The same check on the same measurements with the change taken back, in part or in whole: each way must fail it.
test('the pool check fails with the change taken back', { skip }, () => {
  assert.ok(noiseBand !== undefined, 'the noise band was measured');
  const band = noiseBand;
  const empty = (one: Measured) => one.label.includes('outsider');
  const revert = (which: (one: Measured) => boolean) => measured.map((one) => (which(one) ? { ...one, after: one.before } : one));

  // As measured, it passes; the cases below each change one thing.
  assertPoolInvariants(measured, band);
  // Taken back everywhere: the viewers with nothing to read send as many statements as before, 18 -> 18 and 16 -> 16.
  assert.throws(() => assertPoolInvariants(revert(() => true), band), /no fewer statements than before, (18 -> 18|16 -> 16)/);
  assert.throws(() => assertPoolInvariants(revert(empty), band), /no fewer statements than before, (18 -> 18|16 -> 16)/);
  // Taken back where there is something to read: their held time is no longer strictly lower.
  assert.throws(() => assertPoolInvariants(revert((one) => !empty(one)), band),
    /the median time connections are held is strictly lower in every fixture with something to read/);
  // One viewer with nothing to read held a millisecond past the noise band both times, its statements as they are.
  const late = measured.findIndex((one) => one.label === `repeat: outsider${ZONES[2]}`);
  assert.ok(late >= 0, 'the last fixture with nothing to read was measured');
  const slower = measured.map((one) => (one.label.endsWith(`outsider${ZONES[2]}`)
    ? { ...one, after: { ...one.after, held: one.before.held.map((held) => held + band + 1) } }
    : one));
  assert.throws(() => assertPoolInvariants(slower, band), /both beyond the noise band/);
  // Only one of the two times, the other as before: a busy moment, and it passes.
  assertPoolInvariants(slower.map((one, at) => (at === late ? { ...one, after: { ...one.after, held: one.before.held } } : one)), band);
  // One more statement than expected is no longer the four fewer, even though still fewer than before.
  const more = measured.map((one, at) => (at === late ? { ...one, after: { ...one.after, statements: one.after.statements + 1 } } : one));
  assert.throws(() => assertPoolInvariants(more, band), /not the expected fewer statements/);

  // The band cannot fall to nothing because one pair or one median happens to agree.
  const steady = Array.from({ length: ZONES.length * ROUNDS }, (_, at) => (at === 0 ? 0 : 1));
  assert.equal(noiseBandOf([0, 0, 0], steady), 1);
  assert.equal(noiseBandOf([2, 0, 0], steady), 2);
});
