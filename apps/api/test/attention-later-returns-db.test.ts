/**
 * "Later" on a notice: it comes back at the time asked for, on top of its list
 * and as new, once, in every open tab. Real database, route and jobs.
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/attention-later-returns-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before, beforeEach } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = url ? false : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const org = randomUUID();
const ben = randomUUID();
const app = new Hono();
const emitted: Array<{ event: string; payload: any }> = [];
let pool: pg.Pool;
let io: any;
const q = (text: string, values: unknown[] = []) => pool.query(text, values);

async function call(method: string, path: string, body?: unknown, expected = 200) {
  const response = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  assert.equal(response.status, expected, `${method} ${path}: ${text}`);
  return JSON.parse(text);
}
/** A notice from `hoursAgo`, already seen. */
async function notice(title: string, hoursAgo: number): Promise<string> {
  const { upsertAttentionItem } = await import('../src/lib/attention.js');
  const id = randomUUID();
  const item = await upsertAttentionItem({
    orgId: org, userId: ben, kind: 'system', lane: 'needs_you', priority: 'normal', dedupeKey: `t:${id}`, sourceType: 'notification', sourceId: id,
    sourceEventId: `t:${id}`, title, occurredAt: new Date(Date.now() - hoursAgo * 3_600_000),
  }, { deliver: false });
  await call('POST', `/api/attention/${item!.id}/seen`);
  return item!.id;
}
const later = (id: string, ms: number) => call('POST', `/api/attention/${id}/snooze`, { until: new Date(Date.now() + ms).toISOString() });
const list = async () => (await call('GET', '/api/attention?lane=needs_you')).items.map((item: any) => [item.title, item.state]);
const unseen = async () => (await call('GET', '/api/attention?lane=needs_you&count_only=1')).counts.needs_you.unseen;
const jobs = async () => (await q("SELECT * FROM job_queue WHERE org_id=$1 AND name='attention-wake' ORDER BY run_at", [org])).rows;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function run(job: any) {
  const { _getScheduledJobHandlerForTest } = await import('../src/workers/index.js');
  const handler = await _getScheduledJobHandlerForTest('attention-wake');
  assert.ok(handler, 'the worker knows the job');
  await handler({ id: job.id, name: job.name, data: job.data, attempts: 1 } as never);
}
const returned = () => emitted.filter(({ event, payload }) => event === 'attention:updated' && payload.state === 'open_unseen');

before(async () => {
  if (skip) return;
  pool = new pg.Pool({ connectionString: url, max: 4 });
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Later', `later-${org}`]);
  await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,'Ben','human',false)", [ben, `${ben}@example.test`]);
  await q("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')", [randomUUID(), org, ben]);
  app.use('*', async (c, next) => {
    c.set('user', { id: ben, org_id: org, email: `${ben}@example.test`, sid: ben, role: 'member' } as never);
    await next();
  });
  app.route('/api/attention', (await import('../src/routes/attention.js')).attentionRoutes);
  io = (await import('../src/socket.js')).setupSocket(createServer());
  const to = io.to.bind(io);
  io.to = (target: string) => {
    const operator = to(target);
    const emit = operator.emit.bind(operator);
    operator.emit = (event: string, ...args: unknown[]) => { emitted.push({ event, payload: args[0] }); return emit(event, ...args); };
    return operator;
  };
});

beforeEach(async () => {
  if (skip) return;
  await q('DELETE FROM attention_events WHERE org_id=$1', [org]);
  await q('DELETE FROM attention_items WHERE org_id=$1', [org]);
  await q('DELETE FROM job_queue WHERE org_id=$1', [org]);
  emitted.length = 0;
});

after(async () => {
  if (skip) return;
  for (const table of ['job_queue', 'attention_events', 'attention_items', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
  await q('DELETE FROM orgs WHERE id=$1', [org]);
  await q('DELETE FROM users WHERE id=$1', [ben]);
  await pool.end();
  await io?.close();
  await closeDb();
});

test('it comes back at its time, on top and new, once, and open pages are told', { skip }, async () => {
  const old = await notice('old', 5);
  await notice('newer', 1);
  await later(old, 400);
  assert.deepEqual(await list(), [['newer', 'open_seen']]);
  const [job] = await jobs();
  assert.ok(job, 'its return is set for the time asked for');
  const { rows: [item] } = await q('SELECT snoozed_until FROM attention_items WHERE id=$1', [old]);
  assert.ok(Math.abs(job.run_at.getTime() - item.snoozed_until.getTime()) < 5_000);
  await wait(450);
  emitted.length = 0;
  await run(job);
  assert.deepEqual(await list(), [['old', 'open_unseen'], ['newer', 'open_seen']]);
  assert.equal(await unseen(), 1);
  assert.equal((await q('SELECT seen_at FROM attention_items WHERE id=$1', [old])).rows[0].seen_at, null);
  assert.equal(returned().length, 1);
  // The job again, and the regular pass: nothing more.
  await run(job);
  const { maintainAttentionSystem } = await import('../src/lib/attention-maintenance.js');
  await maintainAttentionSystem();
  assert.equal(returned().length, 1);
});

test('"Later" pressed again counts from then on, and a cleared notice stays away', { skip }, async () => {
  const again = await notice('again', 5);
  const cleared = await notice('cleared', 6);
  await later(again, 50);
  await later(cleared, 60);
  const { transitionAttentionItem } = await import('../src/lib/attention.js');
  await wait(70);
  await transitionAttentionItem({ orgId: org, userId: ben, itemId: again, state: 'open_unseen' });
  await later(again, 3_600_000);
  await call('POST', `/api/attention/${cleared}/resolve`);
  const all = await jobs();
  assert.equal(all.length, 3);
  for (const job of all.slice(0, 2)) await run(job);
  const { rows } = await q('SELECT title, state FROM attention_items WHERE org_id=$1 ORDER BY title', [org]);
  assert.deepEqual(rows, [{ title: 'again', state: 'snoozed' }, { title: 'cleared', state: 'resolved' }]);
});

test('the regular pass brings back one whose job is not there, on top too', { skip }, async () => {
  const old = await notice('old', 5);
  await notice('newer', 1);
  await later(old, 3_600_000);
  await q('DELETE FROM job_queue WHERE org_id=$1', [org]);
  await q("UPDATE attention_items SET snoozed_until=now() - interval '1 minute' WHERE id=$1", [old]);
  const { maintainAttentionSystem } = await import('../src/lib/attention-maintenance.js');
  await maintainAttentionSystem();
  assert.deepEqual(await list(), [['old', 'open_unseen'], ['newer', 'open_seen']]);
});
