/**
 * A reply in a thread is edited and deleted by the rules of a message in the room: only its writer, live for everyone
 * in the room, with the reply count kept right. A reminder on a reply, and a saved reply, open in its thread. A
 * struck-through word keeps its mark when the message is forwarded.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, mock } from 'node:test';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { notifications, reminders } from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';

const org = randomUUID();
const [writer, reader, outsider] = [randomUUID(), randomUUID(), randomUUID()];
const [room, other] = [randomUUID(), randomUUID()];
const [root, first, second] = [randomUUID(), randomUUID(), randomUUID()];
const live: Array<{ event: string; row: any }> = [];
const io = { to: () => io, in: () => ({ fetchSockets: async () => [] }), emit: (event: string, row: unknown) => { live.push({ event, row }); return true; } };
let app: Hono;

async function call(actor: string, method: string, path: string, body?: unknown) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('user', { id: actor, org_id: org, email: `${actor}@example.test`, sid: `s-${actor}`, role: 'member' } as any);
    await next();
  });
  hono.route('/', app);
  const response = await hono.request(path, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  return { status: response.status, json: await response.json() as any };
}

before(async () => {
  const socket = await import('../src/socket.js');
  mock.module(new URL('../src/socket.ts', import.meta.url).href, { namedExports: { ...socket, getIO: () => io } });
  app = new Hono()
    .route('/api/messages', (await import('../src/routes/messages.js')).messageRoutes)
    .route('/api/bookmarks', (await import('../src/routes/bookmarks.js')).bookmarkRoutes);
  await db.execute(sql`INSERT INTO orgs (id, name, slug) VALUES (${org}, 'Harbour Works', ${`harbour-${org}`})`);
  for (const [id, name] of [[writer, 'Priya Shah'], [reader, 'Lee Moreau'], [outsider, 'Rahul Mehta']] as const) {
    await db.execute(sql`INSERT INTO users (id, email, name) VALUES (${id}, ${`${id}@example.test`}, ${name})`);
    await db.execute(sql`INSERT INTO org_members (id, org_id, user_id, role) VALUES (${randomUUID()}, ${org}, ${id}, 'member')`);
  }
  for (const [id, name] of [[room, 'launch'], [other, 'yard']] as const) {
    await db.execute(sql`INSERT INTO spaces (id, org_id, name, type, created_by) VALUES (${id}, ${org}, ${name}, 'private', ${writer})`);
    for (const user of [writer, reader]) await db.execute(sql`INSERT INTO space_members (id, space_id, user_id) VALUES (${randomUUID()}, ${id}, ${user})`);
  }
  let at = 0;
  for (const [id, parent, content] of [[root, null, '<p>Meet Tuesday</p>'], [first, root, '<p>I will <s>call</s> write</p>'], [second, root, '<p>See you</p>']] as const) {
    at += 1;
    await db.execute(sql`INSERT INTO messages (id, org_id, space_id, user_id, content, parent_id, created_at)
      VALUES (${id}, ${org}, ${room}, ${writer}, ${content}, ${parent}, now() - interval '10 minutes' + make_interval(secs => ${at}))`);
  }
});

after(async () => {
  for (const table of ['attention_items', 'notifications', 'reminders', 'message_bookmarks', 'job_queue']) {
    await db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${org}`);
  }
  await db.execute(sql`DELETE FROM message_versions WHERE message_id IN (SELECT id FROM messages WHERE org_id = ${org})`);
  await db.execute(sql`UPDATE messages SET parent_id = NULL WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM messages WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM space_members WHERE space_id IN (${room}, ${other})`);
  await db.execute(sql`DELETE FROM spaces WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM org_members WHERE org_id = ${org}`);
  await db.execute(sql`DELETE FROM orgs WHERE id = ${org}`);
  await db.execute(sql`DELETE FROM users WHERE id IN (${writer}, ${reader}, ${outsider})`);
  await closeDb();
});

test('only the writer edits or deletes a reply', async () => {
  for (const [actor, status, code] of [[reader, 403, 'FORBIDDEN'], [outsider, 404, 'NOT_FOUND']] as const) {
    const edit = await call(actor, 'PATCH', `/api/messages/${first}`, { content: '<p>Changed</p>' });
    assert.deepEqual([edit.status, edit.json.code], [status, code]);
    const gone = await call(actor, 'DELETE', `/api/messages/${first}`);
    assert.deepEqual([gone.status, gone.json.code], [status, code]);
  }
  assert.equal(live.length, 0);
});

test('a reminder on a reply and a saved reply open in its thread', async () => {
  const [reminder] = await db.insert(reminders).values({
    org_id: org, user_id: reader, message: 'Message reminder', source_message_id: first, remind_at: new Date(Date.now() - 1_000),
  }).returning();
  const { reminderFireHandler } = await import('../src/workers/handlers/reminder-fire.js');
  await reminderFireHandler({ id: 'job', name: 'reminder-fire', data: { reminderId: reminder!.id }, attempts: 1 } as any);
  const [notice] = await db.select().from(notifications).where(and(eq(notifications.org_id, org), eq(notifications.user_id, reader)));
  assert.equal(notice?.link, `/chat?space=${room}&message=${first}&thread=${root}`);

  assert.equal((await call(reader, 'POST', '/api/bookmarks', { message_id: first, space_id: room })).status, 201);
  assert.deepEqual((await call(reader, 'GET', '/api/bookmarks')).json.map((saved: any) => [saved.message_id, saved.parent_id]), [[first, root]]);
});

test('a forwarded message keeps its struck-through words', async () => {
  const forwarded = await call(writer, 'POST', '/api/messages/forward', { message_id: first, target_space_id: other });
  assert.equal(forwarded.status, 201);
  assert.match(forwarded.json.content, /<blockquote><p>I will <s>call<\/s> write<\/p><\/blockquote>/);
});

test('an edit and a delete reach the room live, and the count follows', async () => {
  live.length = 0;
  assert.equal((await call(writer, 'PATCH', `/api/messages/${first}`, { content: '<p>I will <s>write</s> come</p>' })).status, 200);
  assert.deepEqual(live.map(({ event, row }) => [event, row.id, row.content]), [['message:edited', first, '<p>I will <s>write</s> come</p>']]);
  live.length = 0;
  assert.equal((await call(writer, 'DELETE', `/api/messages/${first}`)).status, 200);
  assert.deepEqual(live.map(({ event, row }) => [event, row.id ?? row.parent_id, row.reply_count]), [['message:deleted', first, undefined], ['thread:updated', root, 1]]);
  const { json } = await call(reader, 'GET', `/api/messages/${root}/thread`);
  assert.deepEqual(json.replies.map((reply: any) => [reply.id, reply.is_deleted, reply.content]), [[first, true, ''], [second, false, '<p>See you</p>']]);
  assert.equal((await call(writer, 'DELETE', `/api/messages/${first}`)).status, 404, 'once');
});
