/**
 * A message sent, scheduled, or posted from its author's own app, in the very moment they lose the room.
 *
 * The change of their place in the workspace holds their account and then takes
 * the seat; the sender holds the room and then needs the account. PostgreSQL
 * ends one of the two. When it is the sender, the request runs again and gets
 * the answer it would have had a moment later, never a 500 (lib/deadlock.ts).
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/send-during-access-change-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, test } from 'node:test';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { againAfterDeadlock, DEADLOCK_ATTEMPTS } from '../src/lib/deadlock.js';
import { humanMessagePost, humanSendMessage } from '../src/lib/mcp-tools/human.js';
import { messageRoutes } from '../src/routes/messages.js';
import { scheduledRoutes } from '../src/routes/scheduled.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
let fx: Awaited<ReturnType<typeof setupDrivesFixture>>;
let other: pg.Client;
let answer: Promise<Response> | undefined;

const post = (content: string) => fx.request(fx.people.member2, 'POST', `/api/messages/${fx.spaces.team}`, { content });
const schedule = (content: string) => fx.request(fx.people.member2, 'POST', '/api/scheduled-messages',
  { space_id: fx.spaces.team, content, scheduled_for: new Date(Date.now() + 3_600_000).toISOString() });
/** One of the two tools a person's own app posts with; its answer as the routes give theirs. */
const fromApp = (tool: typeof humanMessagePost | typeof humanSendMessage) => async (content: string) => {
  const result = await tool({ space_id: fx.spaces.team, content }, { org_id: fx.orgId, user_id: fx.people.member2, role: 'member', scopes: ['read:messages', 'write:messages'] });
  const text = result.content[0]?.text ?? '';
  return new Response(text, { status: !result.isError ? 201 : text.endsWith('user is not a member of this space') ? 403 : 500 });
};
const rowsWith = async (content: string) => (await fx.client.query(
  'SELECT 1 FROM messages WHERE org_id = $1 AND content = $2 UNION ALL SELECT 1 FROM scheduled_messages WHERE org_id = $1 AND content = $2', [fx.orgId, content])).rowCount;
const seat = [() => fx.spaces.team, () => fx.people.member2] as const;
const takeSeat = () => other.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', seat.map((of) => of()));

/** Until a statement of the API waits for what `other` holds. */
async function senderWaits(): Promise<void> {
  const { rows: [{ pid }] } = await other.query('SELECT pg_backend_pid() AS pid');
  for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
    const waiting = await fx.client.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
    if (waiting.rowCount) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('the sender never waited');
}

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('send-leaving', { routes: [{ path: '/api/messages', app: messageRoutes }, { path: '/api/scheduled-messages', app: scheduledRoutes }] });
  other = new pg.Client({ connectionString: url! });
  await other.connect();
});

// However a test ends, the next one starts with no open transaction, no send under way and member2 in the room.
afterEach(async () => {
  if (skip) return;
  await other.query('ROLLBACK');
  await answer?.catch(() => {});
  answer = undefined;
  await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [randomUUID(), ...seat.map((of) => of())]);
});

after(async () => {
  if (skip) return;
  await other?.end();
  if (fx) {
    await fx.client.query('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id = $1)', [fx.orgId]);
    for (const table of ['job_queue', 'scheduled_messages', 'notifications', 'messages']) await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

for (const [name, send] of [['a message', post], ['a scheduled message', schedule]] as const) {
  test(`${name} whose author loses the room in that moment is refused; one whose author keeps it is sent`, { skip, timeout: 60_000 }, async () => {
    for (const keeps of [true, false]) {
      const text = `${name}, ${keeps ? 'kept' : 'lost'} ${randomUUID()}`;
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [fx.people.member2]);
      answer = send(text);
      await senderWaits();
      // Taking the seat needs what the sender holds: PostgreSQL ends the one that has waited longer, the sender.
      await takeSeat();
      // It runs again, and waits for the seat before anything is decided.
      await senderWaits();
      await other.query(keeps ? 'ROLLBACK' : 'COMMIT');
      const response = await answer;
      assert.equal(response.status, keeps ? 201 : 403, await response.text());
      assert.equal(await rowsWith(text), keeps ? 1 : 0);
    }
  });
}

for (const [name, send] of [['a message', post], ['a scheduled message', schedule],
  ['message_post', fromApp(humanMessagePost)], ['send_message', fromApp(humanSendMessage)]] as const) {
  test(`${name} waits for a change of its author's seat that is not committed yet, and follows it`, { skip, timeout: 60_000 }, async () => {
    for (const keeps of [true, false]) {
      const text = `${name}, ${keeps ? 'seat kept' : 'seat given up'} ${randomUUID()}`;
      await other.query('BEGIN');
      await takeSeat();
      answer = send(text);
      await senderWaits();
      await other.query(keeps ? 'ROLLBACK' : 'COMMIT');
      const response = await answer;
      assert.equal(response.status, keeps ? 201 : 403, await response.text());
      assert.equal(await rowsWith(text), keeps ? 1 : 0);
    }
  });
}

test('an edit keeps the text it replaces, also when another edit came in between', { skip, timeout: 60_000 }, async () => {
  const id = randomUUID();
  await fx.client.query("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'First.')", [id, fx.orgId, fx.spaces.team, fx.people.member2]);
  await other.query('BEGIN');
  await other.query("UPDATE messages SET content = 'Second.', edited_at = now() WHERE id = $1", [id]);
  answer = fx.request(fx.people.member2, 'PATCH', `/api/messages/${id}`, { content: 'Third.' });
  await senderWaits();
  await other.query('COMMIT');
  assert.equal((await answer).status, 200);
  const kept = await fx.client.query('SELECT content FROM message_versions WHERE message_id = $1', [id]);
  assert.deepEqual(kept.rows.map((row) => row.content), ['Second.']);
  assert.equal((await fx.client.query('SELECT content FROM messages WHERE id = $1', [id])).rows[0].content, 'Third.');
});

test('a transaction runs again after a deadlock only, and not for ever', async () => {
  const deadlock = Object.assign(new Error('query failed'), { cause: Object.assign(new Error('deadlock detected'), { code: '40P01' }) });
  const tried: number[] = [];
  assert.equal(await againAfterDeadlock(async (attempt) => { tried.push(attempt); if (attempt < 2) throw deadlock; return 'done'; }), 'done');
  assert.deepEqual(tried, [1, 2]);
  let runs = 0;
  await assert.rejects(againAfterDeadlock(async () => { runs += 1; throw deadlock; }), deadlock);
  assert.equal(runs, DEADLOCK_ATTEMPTS);
  runs = 0;
  await assert.rejects(againAfterDeadlock(async () => { runs += 1; throw new Error('another'); }), /another/);
  assert.equal(runs, 1);
});
