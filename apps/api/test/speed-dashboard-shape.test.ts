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

/** The statement for every chat at once, and the one that asks a chat again by its id. */
const ALL_CHATS = /inner join lateral/;
const ASKED_AGAIN = /order by "messages"\."created_at" desc/;
const world = { spaces: 1, projects: 1, tied: false, failing: null as RegExp | null };
const seen = { statements: [] as string[], running: 0, most: 0 };

/** The chats, each with one unread message, and the projects; every other read finds nothing. Rows are arrays, as drizzle asks. */
function rows(text: string): unknown[][] {
  if (text.includes('"space_members"."last_read_at", "spaces"."name"')) {
    return Array.from({ length: world.spaces }, (_, at) => [`space-${at}`, null, `Chat ${at}`, 'public']);
  }
  if (/"icon".* from "projects"/.test(text)) {
    return Array.from({ length: world.projects }, (_, at) => [`project-${at}`, `Project ${at}`, `P${at}`, null, null, null]);
  }
  const time = '2026-12-16 10:00:00.123456';
  if (ALL_CHATS.test(text)) return Array.from({ length: world.spaces }, (_, at) => [`space-${at}`, 1, 'Hello', 'Ann', time, world.tied]);
  if (ASKED_AGAIN.test(text)) return [['space-0', 'Hello again', 'Bea', time]];
  return [];
}

pg.Pool.prototype.query = async function (config: string | { text: string }) {
  const text = typeof config === 'string' ? config : config.text;
  seen.statements.push(text);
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

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user' as never, { id: 'viewer', org_id: 'org', email: 'viewer@test.local', role: 'member' } as never);
  await next();
});
app.route('/api/dashboard', dashboardRoutes);

beforeEach(() => {
  world.spaces = 1;
  world.projects = 1;
  world.tied = false;
  world.failing = null;
  seen.statements = [];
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
  assert.equal(seen.statements.filter((text) => ASKED_AGAIN.test(text)).length, 0);
});

// Between two messages of one time, which is read depends on how the database finds them, so such a chat is asked
// the way it always was. Only the chats the card shows are in the answer, so only they are asked.
test('a shown chat whose last message shares its time is asked again by its id, in one statement', async () => {
  world.tied = true;
  const one = await home();
  assert.equal(seen.statements.filter((text) => ASKED_AGAIN.test(text)).length, 1);
  assert.deepEqual([one.body.unread_spaces[0].last_message, one.body.unread_spaces[0].last_message_by], ['Hello again', 'Bea']);

  seen.statements = [];
  world.spaces = 501;
  const many = await home();
  assert.equal(many.status, 200);
  const again = seen.statements.filter((text) => ASKED_AGAIN.test(text));
  assert.equal(again.length, 1);
  assert.equal(again[0]!.split('union all').length, 8);
  assert.equal(again[0]!.match(/"messages"\."space_id" = \$/g)?.length, 8);
  assert.equal(seen.statements.filter((text) => ALL_CHATS.test(text)).length, 1);
});

test('two independent reads run at a time, never more', async () => {
  world.spaces = 9;
  world.projects = 7;
  assert.equal((await home()).status, 200);
  assert.equal(seen.most, 2, `${seen.most} reads ran at once`);
  // Of the pool's connections, one may be held by a listener that stays open and one is left for other callers.
  assert.ok(APP_DATABASE_POOL_BUDGET.ordinary - seen.most >= 2);
});

test('a failed read answers the same error and leaves no read running', async () => {
  world.failing = /from "notifications"/;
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
