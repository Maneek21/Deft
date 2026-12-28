/**
 * A message or a clip sent, scheduled, or posted from its author's own app, by an agent or by an approved action, in
 * the very moment its author loses the room.
 *
 * The change of their place in the workspace holds their account and then takes
 * the seat, which holds the room. A sender takes the two in the same order, so
 * it waits and gets the answer it would have had a moment later, and the room
 * stays free for everybody else meanwhile. Scheduling holds the seat and then
 * needs the account: PostgreSQL ends one of the two, and when it is the
 * sender, the request runs again, never a 500 (lib/deadlock.ts).
 *
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/send-during-access-change-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, test } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb, db } from '../src/lib/db.js';
import { executeActionDirect } from '../src/lib/agent-actions.js';
import { againAfterDeadlock, DEADLOCK_ATTEMPTS } from '../src/lib/deadlock.js';
import { humanMessagePost, humanSendMessage } from '../src/lib/mcp-tools/human.js';
import { executeMessagePost, executeSendMessage } from '../src/lib/mcp-tools/writes.js';
import { clipFiles } from '../src/lib/uploaded-media.js';
import { clipRoutes } from '../src/routes/clips.js';
import { messageRoutes } from '../src/routes/messages.js';
import { scheduledRoutes } from '../src/routes/scheduled.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const skip = !url;
let fx: Awaited<ReturnType<typeof setupDrivesFixture>>;
let other: pg.Client;
let answer: Promise<Response> | undefined;
/** A message in the private room, to reply to. */
const first = randomUUID();

const post = (content: string) => fx.request(fx.people.member2, 'POST', `/api/messages/${fx.spaces.team}`, { content });
const schedule = (content: string) => fx.request(fx.people.member2, 'POST', '/api/scheduled-messages',
  { space_id: fx.spaces.team, content, scheduled_for: new Date(Date.now() + 3_600_000).toISOString() });
/** One of the two tools a person's own app posts with; its answer as the routes give theirs. */
const fromApp = (tool: typeof humanMessagePost | typeof humanSendMessage) => async (content: string) => {
  const result = await tool({ space_id: fx.spaces.team, content }, { org_id: fx.orgId, user_id: fx.people.member2, role: 'member', scopes: ['read:messages', 'write:messages'] });
  const text = result.content[0]?.text ?? '';
  return new Response(text, { status: !result.isError ? 201 : text.endsWith('user is not a member of this space') ? 403 : 500 });
};
/** An agent's own message in the private room, with either tool. */
const fromAgent = (tool: 'message_post' | 'send_message') => async (content: string) => {
  const { rows: [agent] } = await fx.client.query('SELECT id, slug FROM agent_employees WHERE user_id = $1', [fx.people.agentUser]);
  const ctx = { org_id: fx.orgId, employee_id: agent.id, employee_slug: agent.slug, trust_level: 'autonomous' as const };
  const result = tool === 'message_post'
    ? await executeMessagePost({ caller_employee_slug: agent.slug, space_id: fx.spaces.other, content }, ctx, { skipReceipt: true })
    : await executeSendMessage({ orgId: fx.orgId, spaceId: fx.spaces.other, content, parentId: null, ctx }, { skipReceipt: true });
  const text = result.content[0]?.text ?? '';
  return new Response(text, { status: !result.isError ? 201 : /(is not accessible to this employee|is no longer accessible)$/.test(text) ? 403 : 500 });
};
/** What Defty posts in a person's name once they said yes: a message, or a reply to one. */
const approved = (action: 'post_message' | 'post_thread_reply') => async (content: string) => {
  const params = action === 'post_message' ? { space_id: fx.spaces.other, content } : { parent_message_id: first, content };
  const { success, error } = await executeActionDirect(action, params, fx.orgId, fx.people.member2, null, 'quick');
  return new Response(error ?? '', { status: success ? 201 : /(was not found or is archived\.|not found in this org)$/.test(error ?? '') ? 403 : 500 });
};
/** A voice clip recorded in the room. */
const record = () => {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('user', { id: fx.people.member2, org_id: fx.orgId, role: 'member' } as never); await next(); });
  app.route('/api/clips', clipRoutes);
  const form = new FormData();
  form.append('file', new File([Buffer.from('words')], 'clip.webm', { type: 'audio/webm' }));
  form.append('context_type', 'space');
  form.append('context_id', fx.spaces.team);
  return Promise.resolve(app.request('/api/clips', { method: 'POST', body: form }));
};
const rowsWith = async (content: string) => (await fx.client.query(
  'SELECT 1 FROM messages WHERE org_id = $1 AND content = $2 UNION ALL SELECT 1 FROM scheduled_messages WHERE org_id = $1 AND content = $2', [fx.orgId, content])).rowCount;
const inTeam = () => [fx.spaces.team, fx.people.member2];
const inPrivate = () => [fx.spaces.other, fx.people.member2];
const agentInPrivate = () => [fx.spaces.other, fx.people.agentUser];
const takeSeat = (seat = inTeam) => other.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', seat());
const giveSeats = async () => {
  for (const seat of [inTeam, inPrivate, agentInPrivate]) await fx.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [randomUUID(), ...seat()]);
};

/** Until a statement of the API waits for what `holder` holds, as `by` sees it. */
async function waits(by: pg.Client, holder: pg.Client): Promise<void> {
  const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
  for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
    const waiting = await by.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
    if (waiting.rowCount) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('the sender never waited');
}
const senderWaits = () => waits(fx.client, other);

before(async () => {
  if (skip) return;
  fx = await setupDrivesFixture('send-leaving', { routes: [{ path: '/api/messages', app: messageRoutes }, { path: '/api/scheduled-messages', app: scheduledRoutes }] });
  other = new pg.Client({ connectionString: url! });
  await other.connect();
  await giveSeats();
  await fx.client.query("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'First.')", [first, fx.orgId, fx.spaces.other, fx.people.member2]);
});

// However a test ends, the next one starts with no open transaction, no send under way and everybody in their room.
afterEach(async () => {
  if (skip) return;
  await other.query('ROLLBACK');
  await answer?.catch(() => {});
  answer = undefined;
  await giveSeats();
});

after(async () => {
  if (skip) return;
  await other?.end();
  if (fx) {
    await fx.client.query('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id = $1)', [fx.orgId]);
    for (const table of ['job_queue', 'scheduled_messages', 'notifications', 'clips', 'action_receipts', 'agent_actions', 'messages']) await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

for (const [name, send] of [['a scheduled message', schedule]] as const) {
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

const senders = [['a message', post, inTeam],
  ['message_post', fromApp(humanMessagePost), inTeam], ['send_message', fromApp(humanSendMessage), inTeam],
  ["an agent's message_post", fromAgent('message_post'), agentInPrivate], ["an agent's send_message", fromAgent('send_message'), agentInPrivate],
  ['an approved message', approved('post_message'), inPrivate], ['an approved reply', approved('post_thread_reply'), inPrivate]] as const;

for (const [name, send, seat] of [...senders, ['a scheduled message', schedule, inTeam]] as const) {
  test(`${name} waits for a change of its author's seat that is not committed yet, and follows it`, { skip, timeout: 60_000 }, async () => {
    for (const keeps of [true, false]) {
      const text = `${name}, ${keeps ? 'seat kept' : 'seat given up'} ${randomUUID()}`;
      await other.query('BEGIN');
      await takeSeat(seat);
      answer = send(text);
      await senderWaits();
      await other.query(keeps ? 'ROLLBACK' : 'COMMIT');
      const response = await answer;
      assert.equal(response.status, keeps ? 201 : 403, await response.text());
      assert.equal(await rowsWith(text), keeps ? 1 : 0);
    }
  });
}

for (const [name, send, seat] of senders) {
  test(`${name} that waits for its room is saved before a change of its author's place that comes later`, { skip, timeout: 60_000 }, async () => {
    const text = `${name}, sent first ${randomUUID()}`;
    const [room, author] = seat();
    await fx.client.query('BEGIN');
    try {
      await fx.client.query('SELECT 1 FROM spaces WHERE id = $1 FOR UPDATE', [room]);
      answer = send(text);
      await waits(other, fx.client);
      // The change starts now, and waits for the sender before it takes anything.
      await other.query('BEGIN');
      const change = other.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [author]).then(() => takeSeat(seat)).then(() => other.query('COMMIT'));
      await new Promise((resolve) => setTimeout(resolve, 100));
      await fx.client.query('COMMIT');
      const response = await answer;
      await change;
      assert.equal(response.status, 201, await response.text());
      assert.equal(await rowsWith(text), 1);
    } finally {
      await fx.client.query('ROLLBACK');
    }
  });
}

test('a clip that could not be saved leaves no file behind', { skip, timeout: 60_000 }, async (t) => {
  const put = t.mock.method(clipFiles, 'put');
  const failing = t.mock.method(db, 'transaction', async () => { throw new Error('the database went away'); });
  assert.equal((await record()).status, 500);
  failing.mock.restore();
  assert.equal(await clipFiles.stat(put.mock.calls[0]!.arguments[0]), null);
  // The answer to the commit was lost, the clip is there.
  const transaction = db.transaction.bind(db);
  const unheard = t.mock.method(db, 'transaction', (async (run: never) => { await transaction(run); throw new Error('the answer was lost'); }) as typeof db.transaction);
  assert.equal((await record()).status, 500);
  unheard.mock.restore();
  const file = put.mock.calls[1]!.arguments[0];
  assert.notEqual(await clipFiles.stat(file), null);
  await clipFiles.delete(file);
});

for (const [when, held] of [["waits for a change of its author's seat that is not committed yet, and follows it", 'the seat'],
  ["waits for their account as well, and follows it", 'the account']] as const) {
  test(`a clip ${when}: its file, its row and its message are kept, or none of them`, { skip, timeout: 60_000 }, async (t) => {
    const put = t.mock.method(clipFiles, 'put');
    const messagesOfClips = async () => (await fx.client.query("SELECT 1 FROM messages WHERE org_id = $1 AND metadata ? 'clip_id'", [fx.orgId])).rowCount!;
    for (const keeps of [true, false]) {
      const before = await messagesOfClips();
      await other.query('BEGIN');
      if (held === 'the seat') await takeSeat();
      else await other.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [fx.people.member2]);
      answer = record();
      await senderWaits();
      if (held === 'the account') {
        await takeSeat();
        await senderWaits();
      }
      await other.query(keeps ? 'ROLLBACK' : 'COMMIT');
      const response = await answer;
      assert.equal(response.status, keeps ? 201 : 403, await response.text());
      const file = put.mock.calls.at(-1)!.arguments[0];
      const rows = (await fx.client.query('SELECT 1 FROM clips WHERE file_key = $1', [file])).rowCount;
      assert.deepEqual([await clipFiles.stat(file) !== null, rows, await messagesOfClips() - before], keeps ? [true, 1, 1] : [false, 0, 0]);
      if (keeps) await clipFiles.delete(file);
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
