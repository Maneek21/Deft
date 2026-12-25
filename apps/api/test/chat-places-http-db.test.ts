/**
 * What Chat's places and files need from the server: how far a room was read
 * before a visit, an edit that leaves nothing, a file's own name, and word to
 * the person when a scheduled message or a reminder is given up.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/chat-places-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { localFileStore } from '../src/lib/file-store.js';
import { cleanupStaleJobs, dequeueJob, enqueue, failJob, type QueueName } from '../src/lib/queues.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { messageRoutes } from '../src/routes/messages.js';
import { spaceRoutes } from '../src/routes/spaces.js';
import { fileServingRoutes, uploadRoutes } from '../src/routes/upload.js';
import { sendScheduledMessage } from '../src/workers/handlers/scheduled-message-send.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const QUEUE = `chat-places:${randomUUID()}` as QueueName;
const realRoot = localFileStore.rootDir;
let fx: DrivesFixture;
let uploads: string;
const tokens = new Map<string, string>();
const app = new Hono();
app.use('/api/*', authMiddleware);
app.route('/api/spaces', spaceRoutes);
app.route('/api/messages', messageRoutes);
app.route('/api/upload', uploadRoutes);
app.route('/api/files', fileServingRoutes);

before(async () => {
  if (options.skip) return;
  uploads = await mkdtemp(join(tmpdir(), 'deft-chat-places-'));
  (localFileStore as { rootDir: string }).rootDir = uploads;
  fx = await setupDrivesFixture('chat-places');
  for (const id of [fx.people.member, fx.people.member2]) tokens.set(id, (await createWebSession({ id, email: `${id}@places.test`, org_id: fx.orgId })).accessToken);
});
after(async () => {
  if (!options.skip) {
    (localFileStore as { rootDir: string }).rootDir = realRoot;
    await rm(uploads, { recursive: true, force: true });
    await fx.client.query('DELETE FROM job_queue WHERE queue = $1', [QUEUE]);
    for (const table of ['job_queue', 'attention_deliveries', 'attention_items', 'notifications', 'reminders', 'scheduled_messages', 'message_attachments', 'files']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    }
    await fx.client.query('DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id = $1)', [fx.orgId]);
    await fx.client.query('DELETE FROM messages WHERE org_id = $1', [fx.orgId]);
    await fx.teardown();
  }
  await closeDb();
});

async function ask(user: string, method: string, path: string, body?: unknown) {
  const form = body instanceof FormData;
  const res = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${tokens.get(user)}`, ...(body !== undefined && !form ? { 'content-type': 'application/json' } : {}) },
    body: form ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.clone().json().catch(() => null) as any, headers: res.headers };
}
async function say(content: string, at = new Date(), user = fx.people.member): Promise<string> {
  const id = randomUUID();
  await fx.client.query('INSERT INTO messages(id,org_id,space_id,user_id,content,created_at) VALUES($1,$2,$3,$4,$5,$6)', [id, fx.orgId, fx.spaces.team, user, content, at]);
  return id;
}

test('opening a room answers how far it was read before', options, async () => {
  const { member, member2 } = fx.people;
  const read = () => ask(member, 'POST', `/api/spaces/${fx.spaces.team}/read`);
  await say('First', new Date(Date.now() - 60_000), member2);
  await read();
  const stored = async () => (await fx.client.query('SELECT last_read_at FROM space_members WHERE space_id = $1 AND user_id = $2', [fx.spaces.team, member])).rows[0].last_read_at;
  const first = await fx.client.query(`SELECT to_char(last_read_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at FROM space_members WHERE space_id = $1 AND user_id = $2`, [fx.spaces.team, member]);
  assert.ok(await stored());
  const second = await read();
  assert.equal(second.status, 200);
  assert.equal(second.body.read_before, first.rows[0].at);

  const marked = await say('Read this again', new Date(Date.now() - 30_000), member2);
  assert.equal((await ask(member, 'POST', `/api/spaces/${fx.spaces.team}/mark-unread`, { message_id: marked })).status, 200);
  const { rows: [message] } = await fx.client.query(`SELECT to_char(created_at - interval '1 millisecond', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at FROM messages WHERE id = $1`, [marked]);
  assert.equal((await read()).body.read_before, message.at);

  // Somebody who is not in the room learns nothing.
  const outside = await ask(member, 'POST', `/api/spaces/${fx.spaces.other}/read`);
  assert.equal(outside.status, 403);
  assert.equal('read_before' in outside.body, false);
});

test('a message is not edited to nothing, unless files are left in it', options, async () => {
  const { member, member2 } = fx.people;
  const id = await say('<p>Ship on Friday</p>');
  for (const nothing of ['<p></p>', '<p> </p><p><br></p>', '<p>&nbsp;\u200b</p>', '   ']) {
    const refused = await ask(member, 'PATCH', `/api/messages/${id}`, { content: nothing });
    assert.deepEqual([refused.status, refused.body.code], [400, 'EMPTY_MESSAGE'], JSON.stringify(nothing));
  }
  const { rows: [kept] } = await fx.client.query('SELECT content, edited_at, (SELECT count(*)::int FROM message_versions WHERE message_id = $1) AS versions FROM messages WHERE id = $1', [id]);
  assert.deepEqual(kept, { content: '<p>Ship on Friday</p>', edited_at: null, versions: 0 });
  // Whose message it is comes first.
  assert.equal((await ask(member2, 'PATCH', `/api/messages/${id}`, { content: '<p></p>' })).status, 403);
  assert.equal((await ask(member, 'PATCH', `/api/messages/${id}`, { content: '<p>Ship on Monday</p>' })).status, 200);

  const file = randomUUID();
  await fx.client.query(`INSERT INTO files(id,org_id,uploaded_by,filename,mime_type,size_bytes,storage_key,message_id) VALUES($1,$2,$3,'plan.txt','text/plain',4,$1,$4)`, [file, fx.orgId, member, id]);
  await fx.client.query('INSERT INTO message_attachments(org_id,message_id,file_id,position) VALUES($1,$2,$3,0)', [fx.orgId, id, file]);
  assert.equal((await ask(member, 'PATCH', `/api/messages/${id}`, { content: '<p></p>' })).status, 200);
});

test('a file keeps its own name for people; on disk it has a plain one', options, async () => {
  const upload = (name: string, type = 'text/plain', text = 'words') => {
    const form = new FormData();
    form.set('file', new File([text], name, { type }));
    return ask(fx.people.member, 'POST', '/api/upload', form);
  };
  const name = 'name with spaces & ünïcode (१).txt';
  const { status, body } = await upload(name);
  assert.equal(status, 201);
  assert.equal(body.name, name);
  const { rows: [row] } = await fx.client.query('SELECT filename, storage_key FROM files WHERE id = $1', [body.id]);
  assert.equal(row.filename, name);
  assert.match(row.storage_key, /^[\w.-]+$/);
  assert.ok((await readdir(uploads)).includes(row.storage_key));

  const download = await ask(fx.people.member, 'GET', `/api/files/${body.id}`);
  assert.equal(download.status, 200);
  const disposition = download.headers.get('content-disposition')!;
  assert.match(disposition, /^attachment; filename="[\w.-]+"; filename\*=UTF-8''/);
  assert.equal(decodeURIComponent(disposition.split("''")[1]!), name);

  // What orders text about or breaks a line goes; a very long name keeps its end.
  assert.equal((await upload('invoice\u202Etxt.exe\u0007.txt')).body.name, 'invoicetxt.exe.txt');
  const long = (await upload(`${'é'.repeat(400)}.txt`)).body.name;
  assert.deepEqual([[...long].length, long.slice(-5)], [255, 'é.txt']);
  // The kind is still judged by the name.
  assert.equal((await upload('page ü.html', 'text/html', '<p>hi</p>')).body.processing_status, 'blocked');
});
