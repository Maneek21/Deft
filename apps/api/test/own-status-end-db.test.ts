/**
 * A status with an end time: the person sees it end when others do, and hears when it ends.
 *
 * Run: pnpm --filter @deft/api test test/own-status-end-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';

const heard: Array<Record<string, unknown>> = [];
const socket = await import('../src/socket.js');
mock.module('../src/socket.js', { namedExports: { ...socket, emitToVisiblePeople: (_org: string, _user: string, event: string, data: Record<string, unknown>) => { heard.push({ event, ...data }); } } });
const { closeDb } = await import('../src/lib/db.js');
const { authRoutes } = await import('../src/routes/auth.js');
const { userStatusRoutes } = await import('../src/routes/user-status.js');
const { createWebSession } = await import('../src/lib/web-sessions.js');

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const org = randomUUID();
const person = randomUUID();
let token = '';

const app = new Hono();
app.route('/auth', authRoutes);
app.use('/users/*', async (context, next) => { context.set('user', { id: person, org_id: org, role: 'member' } as never); await next(); });
app.route('/users', userStatusRoutes);

const own = async (method = 'GET', body?: unknown) => {
  const response = await app.request('/auth/me', { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  assert.equal(response.status, 200);
  const { user } = await response.json() as { user: Record<string, string | null> };
  return [user.status_emoji, user.status_text, user.status_expires_at];
};
const store = (end: string | null) => c.query("UPDATE users SET status_emoji='🍜', status_text='Lunch', status_expires_at=$2::timestamp WHERE id=$1", [person, end]);

before(async () => {
  await c.connect();
  await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$1,$1)', [org]);
  await c.query("INSERT INTO users(id,email,name) VALUES($1,$1||'@status.test','Person')", [person]);
  await c.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [randomUUID(), org, person]);
  ({ accessToken: token } = await createWebSession({ id: person, email: `${person}@status.test`, org_id: org }));
});

after(async () => {
  await c.query('DELETE FROM users WHERE id=$1', [person]).catch(() => undefined);
  await c.query('DELETE FROM orgs WHERE id=$1', [org]).catch(() => undefined);
  await c.end();
  await closeDb();
});

test('the person\'s own account shows a status until its end, then none', async () => {
  const later = new Date(Date.now() + 60_000).toISOString();
  await store(later.slice(0, -1));
  assert.deepEqual(await own(), ['🍜', 'Lunch', later]);
  await store(null);
  assert.deepEqual(await own(), ['🍜', 'Lunch', null]);
  await store(new Date(Date.now() - 1000).toISOString().slice(0, -1));
  assert.deepEqual(await own(), [null, null, null]);
  assert.deepEqual(await own('PATCH', { title: 'Baker' }), [null, null, null], 'nor in the answer to a save');
});

test('a live change says when the status ends', async () => {
  const end = new Date(Date.now() + 30 * 60_000).toISOString();
  const response = await app.request('/users/status', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ emoji: '👩‍💻', text: 'Coding', expires_at: end }) });
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(heard.at(-1))), { event: 'user:status_changed', user_id: person, status_emoji: '👩‍💻', status_text: 'Coding', status_expires_at: end });
});
