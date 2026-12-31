// The small preview of a chat picture (lib/picture-preview.ts), through the
// real upload, worker handler and file route.
// Run: DATABASE_URL and DEFT_TEST_DATABASE_URL set to a disposable database,
//   pnpm --filter @deft/api exec tsx --test --test-force-exit test/picture-preview-db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import type { ServerType } from '@hono/node-server';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import sharp from 'sharp';

process.env.JWT_SECRET ??= 'picture-preview-test-only';
const target = process.env.DEFT_TEST_DATABASE_URL ?? '';
const safe = target !== '' && process.env.DATABASE_URL === target;
const skip = !safe && 'DEFT_TEST_DATABASE_URL must be the disposable DATABASE_URL';

const { db, closeDb } = await import('../src/lib/db.js');
const s = await import('@deft/db/schema');
const { createWebSession } = await import('../src/lib/web-sessions.js');
const { authMiddleware } = await import('../src/middleware/auth.js');
const { fileServingRoutes, uploadRoutes } = await import('../src/routes/upload.js');
const { getMessageAttachments } = await import('../src/lib/message-attachments.js');
const { localFileStore } = await import('../src/lib/file-store.js');
const { makePicturePreview } = await import('../src/lib/picture-preview.js');
const { _setPausedStartForTest } = await import('../src/lib/paused-start.js');
const { handlePicturePreview } = await import('../src/workers/handlers/picture-preview.js');

const org = `pp-${randomUUID()}`, owner = randomUUID(), member = randomUUID(), stranger = randomUUID();
const space = randomUUID(), message = randomUUID();
let server: ServerType, base: string;
const tokens: Record<string, string> = {};
const stored: string[] = [];

before(async () => {
  if (!safe) return;
  const app = new Hono();
  app.use('/api/*', authMiddleware);
  app.route('/api/files', fileServingRoutes);
  app.route('/api/upload', uploadRoutes);
  base = await new Promise((resolve) => { server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => resolve(`http://127.0.0.1:${info.port}`)); });
  await db.insert(s.orgs).values({ id: org, name: 'Pictures', slug: org });
  await db.insert(s.users).values([owner, member, stranger].map((id) => ({ id, name: 'Picture person', email: `${id}@example.test` })));
  await db.insert(s.orgMembers).values([owner, member, stranger].map((user_id) => ({ org_id: org, user_id, role: 'member' as const })));
  await db.insert(s.spaces).values({ id: space, org_id: org, name: 'Private pictures', type: 'private', created_by: owner });
  await db.insert(s.spaceMembers).values([owner, member].map((user_id) => ({ space_id: space, user_id })));
  await db.insert(s.messages).values({ id: message, org_id: org, space_id: space, user_id: owner, content: 'Pictures' });
  for (const id of [owner, member, stranger]) tokens[id] = (await createWebSession({ id, org_id: org, email: `${id}@example.test` })).accessToken;
});

after(async () => {
  if (safe) {
    for (const key of stored) await localFileStore.delete(key);
    for (const table of ['job_queue', 'message_attachments', 'attachment_derivatives', 'files', 'messages', 'spaces', 'web_sessions', 'org_members']) {
      if (table === 'spaces') await db.delete(s.spaceMembers).where(eq(s.spaceMembers.space_id, space));
      await db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${org}`);
    }
    await db.delete(s.orgs).where(eq(s.orgs.id, org));
    for (const id of [owner, member, stranger]) await db.delete(s.users).where(eq(s.users.id, id));
    server.closeAllConnections();
    server.close();
  }
  await closeDb();
});

/** A photo-like picture: noise doesn't compress away, so it is bigger than its preview. */
function photo(width: number, height: number, alpha = false) {
  const base = sharp({ create: { width, height, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma: 30 } } });
  return alpha ? base.ensureAlpha(0.5) : base;
}

async function upload(bytes: Buffer, name: string, type: string, query = `?message_id=${message}`) {
  const form = new FormData();
  form.append('file', new File([new Uint8Array(bytes)], name, { type }));
  const answer = await fetch(`${base}/api/upload${query}`, { method: 'POST', headers: { Authorization: `Bearer ${tokens[owner]}` }, body: form });
  assert.equal(answer.status, 201);
  const { id } = await answer.json() as { id: string };
  const [row] = await db.select().from(s.files).where(eq(s.files.id, id));
  stored.push(row!.storage_key);
  return row!;
}

const get = (id: string, who = member, preview = true) => fetch(`${base}/api/files/${id}`, {
  headers: { Authorization: `Bearer ${tokens[who]}`, ...(preview ? { 'X-Deft-Picture': 'preview' } : {}) },
});
const jobs = async (id: string) => (await db.execute(sql`SELECT data FROM job_queue WHERE org_id = ${org} AND name = 'picture-preview' AND data->>'file_id' = ${id}`)).rows;
const runJob = (id: string) => handlePicturePreview({ id: 'job', name: 'picture-preview', attempts: 1, data: { org_id: org, file_id: id }, orgId: org });
const derivative = async (id: string) => (await db.select().from(s.attachmentDerivatives)
  .where(and(eq(s.attachmentDerivatives.file_id, id), eq(s.attachmentDerivatives.kind, 'preview'))))[0];
const bodyOf = async (response: Response) => Buffer.from(await response.arrayBuffer());

test('an uploaded photo gets a small preview, turned upright and without EXIF; the file stays as it was', { skip }, async () => {
  const bytes = await photo(1600, 1200).withExif({ IFD0: { Copyright: 'Secret place' } }).withMetadata({ orientation: 6 }).jpeg({ quality: 85 }).toBuffer();
  const file = await upload(bytes, 'photo.jpg', 'image/jpeg');
  assert.equal((await jobs(file.id)).length, 1, 'queued with the upload');

  const before = await get(file.id);
  assert.equal(before.headers.get('x-deft-picture'), null);
  assert.ok((await bodyOf(before)).equals(bytes), 'the file until the preview is made');
  assert.equal((await jobs(file.id)).length, 1, 'looking at it queues nothing twice');

  await runJob(file.id);
  const answer = await get(file.id);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('x-deft-picture'), '1200x1600');
  assert.equal(answer.headers.get('content-type'), 'image/webp');
  assert.equal(answer.headers.get('cache-control'), 'private, no-store');
  assert.equal(answer.headers.get('x-content-type-options'), 'nosniff');
  const small = await bodyOf(answer);
  const meta = await sharp(small).metadata();
  assert.deepEqual([meta.width, meta.height, meta.orientation, meta.exif], [600, 800, undefined, undefined]);
  assert.ok(small.length < bytes.length / 2);

  assert.ok((await bodyOf(await get(file.id, member, false))).equals(bytes), 'a download is the file');
  const listed = (await getMessageAttachments([message], org)).get(message)!.find((item) => item.id === file.id)!;
  assert.deepEqual([listed.width, listed.height], [1200, 1600]);
});

test('a preview has the file\'s access checks on every read', { skip }, async () => {
  const file = await upload(await photo(1200, 900).jpeg().toBuffer(), 'private.jpg', 'image/jpeg');
  await runJob(file.id);
  assert.equal((await get(file.id)).status, 200);
  const refused = await get(file.id, stranger);
  assert.equal(refused.status, 404);
  assert.equal(refused.headers.get('x-deft-picture'), null);
  await db.update(s.files).set({ processing_status: 'blocked' }).where(eq(s.files.id, file.id));
  assert.equal((await get(file.id)).status, 423);
  await db.update(s.files).set({ processing_status: 'ready' }).where(eq(s.files.id, file.id));
  await db.update(s.messages).set({ is_deleted: true }).where(eq(s.messages.id, message));
  assert.equal((await get(file.id)).status, 404, 'gone with its message');
  await db.update(s.messages).set({ is_deleted: false }).where(eq(s.messages.id, message));
  await db.delete(s.spaceMembers).where(and(eq(s.spaceMembers.space_id, space), eq(s.spaceMembers.user_id, member)));
  assert.equal((await get(file.id)).status, 404, 'gone with the membership');
  await db.insert(s.spaceMembers).values({ space_id: space, user_id: member });
});

test('an older picture is shown from its file and queued on its first view', { skip }, async () => {
  const file = await upload(await photo(1000, 1000).jpeg().toBuffer(), 'older.jpg', 'image/jpeg');
  await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${org}`);
  _setPausedStartForTest(true);
  try {
    const whileReading = await get(file.id);
    assert.equal(whileReading.status, 200);
    assert.equal((await bodyOf(whileReading)).length, file.size_bytes);
    assert.equal((await jobs(file.id)).length, 0, 'a start for reading only queues nothing');
  } finally { _setPausedStartForTest(false); }
  const first = await get(file.id);
  assert.equal(first.status, 200);
  assert.equal((await bodyOf(first)).length, file.size_bytes);
  assert.equal((await jobs(file.id)).length, 1);
});

test('see-through pictures keep their alpha', { skip }, async () => {
  const file = await upload(await photo(1200, 1200, true).png().toBuffer(), 'logo.png', 'image/png');
  await runJob(file.id);
  const small = await bodyOf(await get(file.id));
  assert.equal((await sharp(small).metadata()).hasAlpha, true);
  const { data } = await sharp(small).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.ok(Math.abs(data[3]! - 128) < 8, 'half see-through stays half see-through');
});

test('moving, small and broken pictures are shown from their file and not tried again', { skip }, async () => {
  const frames = await Promise.all([1, 2, 3].map(() => photo(300, 300).png().toBuffer()));
  const gif = await sharp(frames, { join: { animated: true } }).gif().toBuffer();
  const movingWebp = await sharp(frames, { join: { animated: true } }).webp().toBuffer();
  const png = await photo(1200, 900).png().toBuffer();
  const acTL = Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from('acTL'), Buffer.alloc(12)]);
  const cases: Array<[string, string, Buffer]> = [
    ['moving.gif', 'image/gif', gif],
    ['moving.webp', 'image/webp', movingWebp],
    ['moving.png', 'image/png', Buffer.concat([png.subarray(0, 33), acTL, png.subarray(33)])],
    ['small.png', 'image/png', await sharp({ create: { width: 20, height: 10, channels: 3, background: 'red' } }).png().toBuffer()],
    ['broken.jpg', 'image/jpeg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(5000, 7)])],
  ];
  for (const [name, type, bytes] of cases) {
    const file = await upload(bytes, name, type);
    await runJob(file.id);
    const row = await derivative(file.id);
    assert.equal(row?.content, '', name);
    const answer = await get(file.id);
    assert.equal(answer.headers.get('x-deft-picture'), null, name);
    assert.equal(answer.headers.get('content-type'), type);
    assert.ok((await bodyOf(answer)).equals(bytes), name);
  }
});

test('a picture with more pixels than the limit is never decoded', { skip }, async () => {
  const bomb = await sharp({ create: { width: 10_000, height: 10_000, channels: 3, background: 'white' }, limitInputPixels: false }).png({ compressionLevel: 9 }).toBuffer();
  const file = await upload(bomb, 'huge.png', 'image/png');
  const started = Date.now();
  await runJob(file.id);
  assert.ok(Date.now() - started < 5_000);
  assert.equal((await derivative(file.id))?.content, '');
});

test('the preview goes with its file, and none is stored for a file deleted meanwhile or changed on disk', { skip }, async () => {
  const bytes = await photo(1000, 800).jpeg().toBuffer();
  const file = await upload(bytes, 'staged.jpg', 'image/jpeg', '');
  await runJob(file.id);
  assert.ok((await derivative(file.id))?.content);
  const removed = await fetch(`${base}/api/files/${file.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${tokens[owner]}` } });
  assert.equal(removed.status, 200);
  assert.equal(await derivative(file.id), undefined);
  assert.equal((await get(file.id, owner)).status, 404);
  await runJob(file.id);

  const changed = await upload(bytes, 'changed.jpg', 'image/jpeg');
  await localFileStore.put(changed.storage_key, await photo(1000, 801).jpeg().toBuffer());
  await runJob(changed.id);
  assert.equal(await derivative(changed.id), undefined);
});

test('previews are made one at a time; at most one more waits', { skip }, async () => {
  const files = [];
  for (let i = 0; i < 4; i += 1) files.push(await upload(await photo(1000, 800).jpeg().toBuffer(), `many-${i}.jpg`, 'image/jpeg'));
  const outcomes = await Promise.all(files.map((file) => makePicturePreview(org, file.id)));
  assert.deepEqual(outcomes, ['stored', 'stored', 'busy', 'busy']);
  assert.equal(await makePicturePreview(org, files[2]!.id), 'stored');
});

test('a file that is no picture queues no preview and is answered as itself', { skip }, async () => {
  const file = await upload(Buffer.from('plain words'), 'notes.txt', 'text/plain');
  assert.equal((await jobs(file.id)).length, 0);
  assert.equal((await bodyOf(await get(file.id))).toString(), 'plain words');
});
