/**
 * How GET /api/dashboard reads the database: a fixed number of statements however many chats and projects the person
 * has, independent reads together but never the whole connection pool, and the same answers when a read fails.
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

const world = { spaces: 1, projects: 1, failing: null as RegExp | null };
const seen = { statements: [] as string[], running: 0, most: 0 };

/** The rows of the two lists the route loops over; every other read finds nothing. Rows are arrays, as drizzle asks. */
function rows(text: string): unknown[][] {
  if (text.includes('"space_members"."last_read_at", "spaces"."name"')) {
    return Array.from({ length: world.spaces }, (_, at) => [`space-${at}`, null, `Chat ${at}`, 'public']);
  }
  if (/"icon".* from "projects"/.test(text)) {
    return Array.from({ length: world.projects }, (_, at) => [`project-${at}`, `Project ${at}`, `P${at}`, null, null, null]);
  }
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

test('independent reads run together, leaving a connection of the pool free', async () => {
  assert.equal((await home()).status, 200);
  assert.ok(seen.most > 1, `reads ran one at a time`);
  assert.ok(seen.most < APP_DATABASE_POOL_BUDGET.ordinary, `${seen.most} reads ran at once`);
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
