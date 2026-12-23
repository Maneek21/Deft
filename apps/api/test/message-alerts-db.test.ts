/**
 * The notices of a new chat message are made by a job saved with the message
 * (lib/message-alerts.ts): the answer does not wait for them, they reach the
 * people a message reached before, once each, and only people who may still
 * read the message when the job runs.
 *
 * Run alone against a disposable database:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/message-alerts-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test, { after, before, beforeEach } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { settleMessageAlerts } from './fixtures/message-alerts.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const unavailable = url ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';
const org = randomUUID();
const names = ['Ada', 'Ben', 'Cara', 'Dev', 'Eli'] as const;
const P = Object.fromEntries(names.map((name) => [name, randomUUID()])) as Record<(typeof names)[number], string>;
let client: pg.Client;
let route: Hono;
let io: { close(): Promise<void>; to(target: string | string[]): { emit(event: string, ...args: unknown[]): boolean } };
const emitted: Array<{ room: string; event: string; payload: any }> = [];
const q = (text: string, values: unknown[] = []) => client.query(text, values);
let room = '';

async function request(actor: string, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: org, email: `${actor}@example.test`, sid: `alerts-${actor}`, role: 'member' } as never);
    await next();
  });
  app.route('/api/messages', route);
  const response = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
async function post(actor: string, content: string, parentId?: string): Promise<string> {
  const { status, body } = await request(actor, 'POST', `/api/messages/${room}`, parentId ? { content, parent_id: parentId } : { content });
  assert.equal(status, 201, JSON.stringify(body));
  return body.id;
}
const mention = (name: (typeof names)[number]) => `<@${P[name]}|${name}>`;
const notices = async (messageId: string) => (await q(`SELECT n.id, n.type, n.title, n.body, u.name FROM notifications n JOIN users u ON u.id=n.user_id
  WHERE n.org_id=$1 AND n.link LIKE '%message=' || $2 || '%' ORDER BY u.name`, [org, messageId])).rows as Array<{ id: string; type: string; title: string; body: string; name: string }>;
const toldAs = async (messageId: string) => (await notices(messageId)).map((notice) => `${notice.name}:${notice.type}`);
const jobOf = async (messageId: string) => (await q("SELECT id, data, status, attempts, org_id FROM job_queue WHERE name='message-alerts' AND data->>'messageId'=$1", [messageId])).rows;
async function runAlerts(messageId: string, retry = false) {
  const { sendMessageAlerts } = await import('../src/lib/message-alerts.js');
  await sendMessageAlerts((await jobOf(messageId))[0].data, { retry });
}
async function syncInbox() {
  const { handleNotificationAttentionSync } = await import('../src/workers/handlers/notification-attention-sync.js');
  const { rows } = await q("DELETE FROM job_queue WHERE org_id=$1 AND name='notification-attention-sync' RETURNING data", [org]);
  for (const row of rows) await handleNotificationAttentionSync({ data: row.data } as never);
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  await client.connect();
  await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)', [org, 'Alerts', `alerts-${org}`]);
  for (const name of names) {
    await q("INSERT INTO users(id,email,name,kind,is_agent) VALUES($1,$2,$3,'human',false)", [P[name], `${P[name]}@example.test`, name]);
    await q("INSERT INTO org_members(id,org_id,user_id,role) VALUES($1,$2,$3,'member')", [randomUUID(), org, P[name]]);
  }
  route = (await import('../src/routes/messages.js')).messageRoutes as unknown as Hono;
  io = (await import('../src/socket.js')).setupSocket(createServer()) as never;
  const to = io.to.bind(io);
  io.to = (target) => {
    const operator = to(target);
    const emit = operator.emit.bind(operator);
    operator.emit = (event, ...args) => { emitted.push({ room: String(target), event, payload: args[0] }); return emit(event, ...args); };
    return operator;
  };
});

beforeEach(async () => {
  if (unavailable) return;
  // A private room of its own for each test, with everyone in it.
  room = randomUUID();
  await q("INSERT INTO spaces(id,org_id,name,type,created_by) VALUES($1,$2,'yard','private',$3)", [room, org, P.Ada]);
  for (const name of names) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, P[name]]);
  await q('UPDATE org_members SET is_active=true WHERE org_id=$1', [org]);
  await q("UPDATE users SET notification_preferences='{}' WHERE id=ANY($1::text[])", [Object.values(P)]);
  // Jobs a test ran by hand stay queued.
  await q("DELETE FROM job_queue WHERE org_id=$1", [org]);
  emitted.length = 0;
});

after(async () => {
  if (client) {
    await q("DELETE FROM job_queue WHERE org_id=$1 OR data->>'orgId'=$1", [org]);
    await q('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id=$1)', [org]);
    for (const table of ['message_observations', 'attention_deliveries', 'attention_events', 'attention_items', 'notifications', 'messages']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    await q('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=$1)', [org]);
    for (const table of ['spaces', 'org_members']) await q(`DELETE FROM ${table} WHERE org_id=$1`, [org]);
    await q('DELETE FROM orgs WHERE id=$1', [org]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])', [Object.values(P)]);
    await client.end();
  }
  await io?.close();
  await closeDb();
});

test('the room shows the message before the answer; its notices are one job, saved with it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(P.Ada, `${mention('Ben')} the crates are here`);
  assert.ok(emitted.some((one) => one.room === `space:${room}` && one.event === 'message:new' && one.payload.id === id));
  assert.deepEqual(await notices(id), []);
  const jobs = await jobOf(id);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].org_id, org);
  assert.ok(!JSON.stringify(jobs[0].data).includes('crates'), 'the job does not copy what the message says');

  assert.equal(await settleMessageAlerts(org), 1);
  assert.deepEqual(await toldAs(id), ['Ben:mention', 'Cara:message', 'Dev:message', 'Eli:message']);
  assert.deepEqual((await notices(id)).map((notice) => notice.title), ['Ada mentioned you', 'Ada in #yard', 'Ada in #yard', 'Ada in #yard']);
  assert.equal(emitted.filter((one) => one.event === 'notification:new').length, 4);
});

test('a post that fails leaves neither the message nor its job', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { status } = await request(P.Ada, 'POST', `/api/messages/${room}`, { content: 'with a file', file_ids: [randomUUID()] });
  assert.equal(status, 404);
  assert.equal((await q('SELECT 1 FROM messages WHERE space_id=$1', [room])).rowCount, 0);
  assert.equal((await q("SELECT 1 FROM job_queue WHERE name='message-alerts' AND data->>'spaceId'=$1", [room])).rowCount, 0);
});

test('running the job again, or twice at once, tells nobody twice', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await post(P.Ada, 'Who can take Friday?');
  await post(P.Ben, 'I can.', parent);
  await settleMessageAlerts(org);
  const reply = await post(P.Cara, `${mention('Dev')} and I can too.`, parent);
  emitted.length = 0;
  await Promise.all([runAlerts(reply), runAlerts(reply)]);
  await runAlerts(reply, true);
  await syncInbox();
  await runAlerts(reply, true);
  assert.deepEqual(await toldAs(reply), ['Ada:mention', 'Ben:message', 'Dev:mention']);
  assert.equal(emitted.filter((one) => one.event === 'notification:new').length, 3);
  const { rows } = await q("SELECT u.name, i.event_count FROM attention_items i JOIN users u ON u.id=i.user_id WHERE i.org_id=$1 AND i.source_id=$2 ORDER BY u.name", [org, reply]);
  // Ada's entry is the thread's, which Ben's reply opened.
  assert.deepEqual(rows, [{ name: 'Ada', event_count: 2 }, { name: 'Ben', event_count: 1 }, { name: 'Dev', event_count: 1 }]);
});

test('an attempt that stopped before the Inbox entries is finished by the next', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(P.Ada, `${mention('Ben')} hello`);
  await runAlerts(id);
  await q("DELETE FROM job_queue WHERE org_id=$1 AND name='notification-attention-sync'", [org]);
  await q('DELETE FROM attention_events WHERE attention_item_id IN (SELECT id FROM attention_items WHERE org_id=$1 AND source_id=$2)', [org, id]);
  await q('DELETE FROM attention_items WHERE org_id=$1 AND source_id=$2', [org, id]);
  await runAlerts(id, true);
  assert.equal((await q('SELECT 1 FROM attention_items WHERE org_id=$1 AND source_id=$2', [org, id])).rowCount, 4);
  assert.equal((await notices(id)).length, 4);
});

test('a notice that cannot be made does not stop the others, and the job tries again', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(P.Ada, `${mention('Ben')} ${mention('Cara')} hello`);
  await q(`CREATE FUNCTION refuse_ben_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.user_id = '${P.Ben}' THEN RAISE EXCEPTION 'not now'; END IF; RETURN NEW; END $$`);
  await q('CREATE TRIGGER refuse_ben_notice BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION refuse_ben_notice()');
  try { await settleMessageAlerts(org); } finally {
    await q('DROP TRIGGER refuse_ben_notice ON notifications');
    await q('DROP FUNCTION refuse_ben_notice');
  }
  assert.deepEqual(await toldAs(id), ['Cara:mention', 'Dev:message', 'Eli:message']);
  const [job] = await jobOf(id);
  assert.deepEqual([job.status, job.attempts], ['pending', 1]);
  await q('UPDATE job_queue SET run_at=now() WHERE id=$1', [job.id]);
  await settleMessageAlerts(org);
  assert.deepEqual(await toldAs(id), ['Ben:mention', 'Cara:mention', 'Dev:message', 'Eli:message']);
  assert.equal((await jobOf(id))[0].status, 'completed');
});

test('people are checked when the job runs: gone, deactivated, or in the room only since', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, P.Eli]);
  await q("UPDATE users SET notification_preferences='{\"keywords\":[\"crates\"]}' WHERE id=ANY($1::text[])", [[P.Ben, P.Eli]]);
  const id = await post(P.Ada, `crates ${mention('Ben')} ${mention('Cara')} ${mention('Eli')}`);
  const plain = await post(P.Ada, 'the crates are here');
  await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2', [room, P.Ben]);
  await q('UPDATE org_members SET is_active=false WHERE org_id=$1 AND user_id=$2', [org, P.Cara]);
  await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [randomUUID(), room, P.Eli]);
  emitted.length = 0;
  await settleMessageAlerts(org);
  assert.deepEqual(await toldAs(id), ['Dev:message']);
  assert.deepEqual(await toldAs(plain), ['Dev:message']);
  assert.deepEqual([...new Set(emitted.map((one) => one.room))], [`org-user:${org}:${P.Dev}`]);
});

test('nobody hears of a message deleted before the job runs', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(P.Ada, `${mention('Ben')} never mind`);
  assert.equal((await request(P.Ada, 'DELETE', `/api/messages/${id}`)).status, 200);
  await settleMessageAlerts(org);
  assert.deepEqual(await notices(id), []);
  assert.equal((await jobOf(id))[0].status, 'completed');
});

test('edited before the job runs: the people of the post, with the new words', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await q("UPDATE users SET notification_preferences='{\"keywords\":[\"crates\"]}' WHERE id=$1", [P.Cara]);
  const id = await post(P.Ada, `${mention('Ben')} the crates are here`);
  for (const content of [`${mention('Dev')} the boxes are here`, 'the boxes are there']) {
    assert.equal((await request(P.Ada, 'PATCH', `/api/messages/${id}`, { content })).status, 200);
  }
  await settleMessageAlerts(org);
  assert.deepEqual(await toldAs(id), ['Ben:mention', 'Cara:mention', 'Dev:message', 'Eli:message']);
  for (const notice of await notices(id)) assert.equal(notice.body, 'the boxes are there');
});

test('an edit saved while the notices are being made reaches them', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const id = await post(P.Ada, 'the crates are here');
  // The edit is on its way: its words are written, not yet committed, and it found no notice to change.
  const editor = new pg.Client({ connectionString: url });
  await editor.connect();
  try {
    await editor.query('BEGIN');
    await editor.query("UPDATE messages SET content='the boxes are here', edited_at=now() WHERE id=$1", [id]);
    const alerts = runAlerts(id);
    while ((await notices(id)).length < 4) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await notices(id))[0]!.body, 'the crates are here');
    await editor.query('COMMIT');
    await alerts;
  } finally { await editor.end(); }
  for (const notice of await notices(id)) assert.equal(notice.body, 'the boxes are here');
});

test('@here reaches who was online when it was posted, past "Mentions only"', async (t) => {
  if (unavailable) return t.skip(unavailable);
  await q("UPDATE space_members SET notification_level='mentions' WHERE space_id=$1", [room]);
  const id = await post(P.Ada, '@here the truck is early');
  const [job] = await jobOf(id);
  assert.deepEqual(job.data.onlineUserIds, []);
  await q('UPDATE job_queue SET data=jsonb_set(data, $2, $3::jsonb) WHERE id=$1', [job.id, '{onlineUserIds}', JSON.stringify([P.Ben])]);
  await settleMessageAlerts(org);
  assert.deepEqual(await toldAs(id), ['Ben:mention']);
  const all = await post(P.Ada, '@all the truck is early');
  assert.equal('onlineUserIds' in (await jobOf(all))[0].data, false);
  await settleMessageAlerts(org);
  assert.deepEqual(await toldAs(all), ['Ben:mention', 'Cara:mention', 'Dev:mention', 'Eli:mention']);
});

test('two replies handled at once leave the later one in the Inbox entry of the thread', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const parent = await post(P.Ada, 'Who can take Friday?');
  const first = await post(P.Ben, 'Not me.', parent);
  const second = await post(P.Cara, 'I can.', parent);
  await Promise.all([runAlerts(first), runAlerts(second)]);
  const { rows } = await q('SELECT source_id, event_count FROM attention_items WHERE org_id=$1 AND user_id=$2 AND dedupe_key=$3', [org, P.Ada, `mention:${parent}`]);
  assert.deepEqual(rows, [{ source_id: second, event_count: 2 }]);
});

test('a job claimed before the room was told waits for it', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { announcingMessage } = await import('../src/lib/message-alerts.js');
  const id = await post(P.Ada, 'the crates are here');
  const announced = announcingMessage(id);
  const alerts = runAlerts(id);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(await notices(id), []);
  announced();
  await alerts;
  assert.equal((await notices(id)).length, 4);
});
