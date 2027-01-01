/**
 * How GET /api/dashboard reads the database: a fixed number of statements however many chats and projects the person
 * has, independent reads two at a time, and the same answers when a read fails.
 *
 * No database: the driver's pool is replaced, so only the statements themselves are looked at. Whether the answer is
 * the same as before is speed-dashboard-db.test.ts, which needs one.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/speed-dashboard-shape.test.ts
 */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';

// Never dialled: every statement is answered below.
process.env.DATABASE_URL ||= 'postgres://fake:fake@127.0.0.1:1/speed_dashboard_test';

const { dashboardRoutes } = await import('../src/routes/dashboard.js');
const { APP_DATABASE_POOL_BUDGET } = await import('../src/lib/app-database-pool-budget.js');

/** The statement for every chat at once, and any statement that reads what a message says. */
const ALL_CHATS = /inner join lateral/;
const MESSAGE_TEXT = /"messages"\."content"/;
/** My Work, and the four lists of the person's own tasks taken from the same rows. */
const MY_WORK = /"tasks"\."updated_at", "tasks"\."assignee_id", "projects"\."name"/;
const OWN_LIST = /from "tasks" inner join "projects" .* where \("tasks"\."assignee_id" = \$1 and/;
const world = { spaces: 1, projects: 1, type: 'public', work: 'none' as 'none' | 'shared' | 'own', failing: null as RegExp | null };
const seen = { statements: [] as string[], binds: [] as number[], running: 0, most: 0 };

/** The chats, each with one unread message, the projects and at most one task; every other read finds nothing. */
function rows(text: string): unknown[][] {
  if (text.includes('"space_members"."last_read_at", "spaces"."name"')) {
    return Array.from({ length: world.spaces }, (_, at) => [`space-${at}`, null, `Chat ${at}`, world.type]);
  }
  if (/"icon".* from "projects"/.test(text)) {
    return Array.from({ length: world.projects }, (_, at) => [`project-${at}`, `Project ${at}`, `P${at}`, null, null, null]);
  }
  const time = '2026-12-16 10:00:00.123456';
  if (MY_WORK.test(text) && world.work !== 'none') {
    return [['task-1', 1, 'A task', 'todo', 'p2', null, time, world.work === 'own' ? 'viewer' : 'someone-else', 'Project', 'P', null, false, false, false, false]];
  }
  if (ALL_CHATS.test(text)) return Array.from({ length: world.spaces }, (_, at) => [`space-${at}`, 1, 'Hello', 'Ann', time]);
  return [];
}

pg.Pool.prototype.query = async function (config: string | { text: string }, values?: unknown[]) {
  const text = typeof config === 'string' ? config : config.text;
  seen.statements.push(text);
  seen.binds.push(values?.length ?? 0);
  seen.running += 1;
  seen.most = Math.max(seen.most, seen.running);
  try {
    await new Promise((done) => setTimeout(done, 5));
    if (world.failing?.test(text)) throw new Error('read failed');
    return { rows: rows(text), rowCount: 0, fields: [] };
  } finally {
    seen.running -= 1;
  }
} as never;

// A read in a transaction of its own holds a connection as well, until it lets go of it. What it asks finds nothing.
pg.Pool.prototype.connect = async function () {
  seen.running += 1;
  seen.most = Math.max(seen.most, seen.running);
  let held = 1;
  return {
    query: () => new Promise((done) => setTimeout(done, 5, { rows: [], rowCount: 0, fields: [] })),
    release: () => { seen.running -= held; held = 0; },
  };
} as never;

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user' as never, { id: 'viewer', org_id: 'org', email: 'viewer@test.local', role: 'member' } as never);
  await next();
});
app.route('/api/dashboard', dashboardRoutes);

beforeEach(() => {
  world.spaces = 1;
  world.projects = 1;
  world.type = 'public';
  world.work = 'none';
  world.failing = null;
  seen.statements = [];
  seen.binds = [];
  seen.running = 0;
  seen.most = 0;
});

async function home() {
  const response = await app.request('/api/dashboard');
  return { status: response.status, body: await response.json() as Record<string, any> };
}

test('the number of statements does not grow with the number of chats and projects', async () => {
  assert.equal((await home()).status, 200);
  const one = seen.statements.length;
  seen.statements = [];
  world.spaces = 9;
  world.projects = 7;
  const answer = await home();
  assert.equal(answer.status, 200);
  assert.equal(answer.body.projects.length, 7);
  assert.equal(seen.statements.length, one);
});

test('every chat\'s count and last message come from one statement, of one size at any number of chats', async () => {
  world.spaces = 9;
  const answer = await home();
  const nine = seen.statements.filter((text) => ALL_CHATS.test(text));
  const statements = seen.statements.length;
  assert.equal(nine.length, 1);
  assert.equal(answer.body.unread_spaces.length, 8);
  const first = answer.body.unread_spaces[0];
  assert.deepEqual([first.space_id, first.unread_count, first.last_message, first.last_message_by, first.last_message_at],
    ['space-0', 1, 'Hello', 'Ann', '2026-12-16T10:00:00.123Z']);

  seen.statements = [];
  world.spaces = 501;
  assert.equal((await home()).status, 200);
  assert.deepEqual(seen.statements.filter((text) => ALL_CHATS.test(text)), nine);
  assert.equal(seen.statements.length, statements);
});

// Every chat feeds the card's shared mention lookup, shown or not, so each is read by one rule.
test('each chat\'s last message is the newest, then the one of the highest id, read once and in that statement', async () => {
  world.spaces = 501;
  assert.equal((await home()).status, 200);
  const reads = seen.statements.filter((text) => MESSAGE_TEXT.test(text));
  assert.equal(reads.length, 1);
  assert.match(reads[0]!, ALL_CHATS);
  assert.match(reads[0]!, /order by "messages"\."created_at" desc, "messages"\."id" desc limit/);
});

test('the ids of direct chats go to the database as one value, at more chats than a statement can list', async () => {
  world.type = 'dm';
  const others = () => seen.statements.findIndex((text) => /^select "space_members"\."space_id", "users"\."kind"/.test(text));
  assert.equal((await home()).status, 200);
  const one = { statements: seen.statements.length, text: seen.statements[others()]!, binds: seen.binds[others()]! };

  seen.statements = [];
  seen.binds = [];
  world.spaces = 70_000;
  const answer = await home();
  assert.equal(answer.status, 200);
  assert.equal(answer.body.unread_spaces.length, 8);
  assert.equal(seen.statements.length, one.statements);
  assert.ok(Math.max(...seen.binds) <= 65_535, `a statement carries ${Math.max(...seen.binds)} values`);
  assert.equal(seen.binds[others()], one.binds);
  assert.equal(seen.statements[others()], one.text);
  assert.match(one.text, /"space_members"\."space_id" = any\(\$\d+::text\[\]\)/);
});

test('the projects\' ids go to the database as one value, at more projects than a statement can list', async () => {
  const taskCounts = () => seen.statements.findIndex((text) => /from "tasks" left join "task_assignees" on \([^)]*\) where [^]*group by "tasks"\."project_id"/.test(text));
  assert.equal((await home()).status, 200);
  const one = { statements: seen.statements.length, text: seen.statements[taskCounts()]!, binds: seen.binds[taskCounts()]! };

  seen.statements = [];
  seen.binds = [];
  world.projects = 70_000;
  const answer = await home();
  assert.equal(answer.status, 200);
  assert.equal(answer.body.projects.length, 70_000);
  assert.equal(seen.statements.length, one.statements);
  // The wire protocol counts a statement's values in sixteen bits.
  assert.ok(Math.max(...seen.binds) <= 65_535, `a statement carries ${Math.max(...seen.binds)} values`);
  assert.equal(seen.binds[taskCounts()], one.binds);
  assert.equal(seen.statements[taskCounts()], one.text);
  assert.match(one.text, /"tasks"\."project_id" = any\(\$\d+::text\[\]\)/);
});

// Home's own reads, side by side. What a single read does inside itself is as it was: the approval facts
// and the mention names have their own side-by-side lookups, and none is waiting or named here.
test('two of Home\'s top-level reads run at a time, never more', async () => {
  world.spaces = 9;
  world.projects = 7;
  assert.equal((await home()).status, 200);
  assert.equal(seen.most, 2, `${seen.most} reads ran at once`);
  // Of the pool's connections, one may be held by a listener that stays open and one is left for other callers.
  assert.ok(APP_DATABASE_POOL_BUDGET.ordinary - seen.most >= 2);
});

test('a failed read answers the same error and leaves no read running', async () => {
  world.failing = /from "wiki_pages"/;
  const answer = await home();
  assert.equal(answer.status, 500);
  assert.deepEqual(answer.body, { error: 'Failed to load dashboard', code: 'INTERNAL_ERROR' });
  assert.equal(seen.running, 0);
  const atAnswer = seen.statements.length;
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(seen.statements.length, atAnswer, 'a read started after the answer');
});

test('a failed calendar or standup read still leaves that part empty, not the page', async () => {
  world.failing = /from "events"|from "standups"/;
  const answer = await home();
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.calendar_events, []);
  assert.equal(answer.body.standup, null);
});

test('My Work supplies the four lists without another task read', async () => {
  for (const work of ['none', 'shared', 'own'] as const) {
    world.work = work;
    seen.statements = [];
    const answer = await home();
    assert.equal(answer.status, 200);
    assert.equal(seen.statements.filter((text) => MY_WORK.test(text)).length, 1, work);
    assert.equal(seen.statements.filter((text) => OWN_LIST.test(text)).length, 0, work);
    assert.equal(answer.body.my_work.length, work === 'none' ? 0 : 1);
    assert.deepEqual([answer.body.due_today, answer.body.due_this_week, answer.body.overdue, answer.body.in_progress], [[], [], [], []]);
  }
});

// With nothing of the person's to read, a second connection would only wait beside the first. Tasks, chats and
// projects each count: none of them says anything about the others.
test('one read at a time with nothing of one\'s own to read, two as soon as there is', async () => {
  const most = async (spaces: number, projects: number, work: 'none' | 'shared' | 'own') => {
    Object.assign(world, { spaces, projects, work });
    seen.running = 0;
    seen.most = 0;
    assert.equal((await home()).status, 200);
    return seen.most;
  };
  assert.equal(await most(0, 0, 'none'), 1, 'nothing to read');
  assert.equal(await most(1, 0, 'none'), 2, 'a chat alone');
  assert.equal(await most(0, 1, 'none'), 2, 'a project alone');
  assert.equal(await most(0, 0, 'shared'), 2, 'a shared task alone');
  assert.equal(await most(0, 0, 'own'), 2, 'an own task alone');
});

test('a failed read on the one connection answers the same error and leaves no read running', async () => {
  Object.assign(world, { spaces: 0, projects: 0 });
  for (const failing of [/"tasks"\."updated_at", "tasks"\."assignee_id"/, /from "wiki_pages"/]) {
    world.failing = failing;
    seen.statements = [];
    const answer = await home();
    assert.equal(answer.status, 500);
    assert.deepEqual(answer.body, { error: 'Failed to load dashboard', code: 'INTERNAL_ERROR' });
    const atAnswer = seen.statements.length;
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(seen.statements.length, atAnswer, 'a read started after the answer');
    assert.equal(seen.running, 0);
  }
});
