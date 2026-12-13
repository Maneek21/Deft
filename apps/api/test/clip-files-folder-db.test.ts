/**
 * Voice clips are kept in the API's uploads folder (169): a new clip is
 * written there, and one recorded before that still plays and is still found
 * by the worker that transcribes it.
 *
 * Run: pnpm --filter @deft/api test test/clip-files-folder-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, afterEach, before, mock } from 'node:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';

const CLIP_DIR = join(process.cwd(), 'uploads', 'clips');
const PREVIOUS_CLIP_DIR = join(process.cwd(), '..', '..', 'uploads', 'clips');

/** What the worker asked to transcribe, read from the path it was given. */
const heard: string[] = [];
mock.module(new URL('../src/lib/transcription.js', import.meta.url).href, { namedExports: {
  transcribe: async (audioPath: string) => {
    heard.push(await readFile(audioPath, 'utf8'));
    return { text: 'Short.', segments: [], model: 'test', duration_s: 2 };
  },
} });

const { clipRoutes } = await import('../src/routes/clips.js');
const { handleClipProcess } = await import('../src/workers/handlers/clip-process.js');
const { closeDb, db } = await import('../src/lib/db.js');
const { DEFAULT_WORKSPACE_LIMITS, _setVolumeStatsForTest, _setWorkspaceLimitsForTest } = await import('../src/lib/workspace-limits.js');

const orgId = randomUUID();
const userId = randomUUID();
const spaceId = randomUUID();

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user', { id: userId, org_id: orgId, email: `${userId}@example.test`, role: 'owner', sid: 'clip-folder' } as never);
  await next();
});
app.route('/api/clips', clipRoutes);

const exists = (path: string) => access(path).then(() => true, () => false);
const clipRow = async (id: string) => (await db.execute(sql`SELECT * FROM clips WHERE id = ${id}`)).rows[0] as Record<string, any>;
const clipCount = async () => Number((await db.execute(sql`SELECT count(*)::int AS n FROM clips WHERE org_id = ${orgId}`)).rows[0]!.n);

function upload(audio: string, name = 'clip.webm', type = 'audio/webm') {
  const form = new FormData();
  form.append('file', new File([Buffer.from(audio)], name, { type }));
  form.append('context_type', 'space');
  form.append('context_id', spaceId);
  form.append('space_id', spaceId);
  form.append('duration', '3');
  return app.request('/api/clips', { method: 'POST', body: form });
}

/** A clip whose file is in the previous folder, as it was stored before 169. */
async function earlierClip(audio: string) {
  const id = randomUUID();
  const messageId = randomUUID();
  const fileKey = `${randomUUID()}.webm`;
  await db.execute(sql`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES(${messageId}, ${orgId}, ${spaceId}, ${userId}, ${`[[clip:${id}:ready]]`})`);
  await db.execute(sql`INSERT INTO clips(id,org_id,space_id,message_id,context_type,context_id,created_by,file_key,file_size,mime_type,status)
    VALUES(${id}, ${orgId}, ${spaceId}, ${messageId}, 'space', ${spaceId}, ${userId}, ${fileKey}, ${audio.length}, 'audio/webm', 'ready')`);
  await mkdir(PREVIOUS_CLIP_DIR, { recursive: true });
  await writeFile(join(PREVIOUS_CLIP_DIR, fileKey), audio);
  return { id, fileKey };
}

before(async () => {
  await db.execute(sql`INSERT INTO orgs(id,name,slug) VALUES(${orgId}, 'Clip folder', ${`clip-folder-${orgId}`})`);
  await db.execute(sql`INSERT INTO users(id,email,name,kind,is_agent) VALUES(${userId}, ${`${userId}@example.test`}, 'Robin', 'human', false)`);
  await db.execute(sql`INSERT INTO org_members(id,org_id,user_id,role) VALUES(${randomUUID()}, ${orgId}, ${userId}, 'owner')`);
  await db.execute(sql`INSERT INTO spaces(id,org_id,name,type,created_by) VALUES(${spaceId}, ${orgId}, 'clips', 'private', ${userId})`);
  await db.execute(sql`INSERT INTO space_members(id,space_id,user_id) VALUES(${randomUUID()}, ${spaceId}, ${userId})`);
});

afterEach(() => {
  heard.length = 0;
  _setWorkspaceLimitsForTest(undefined);
  _setVolumeStatsForTest(null);
});

after(async () => {
  try {
    const keys = (await db.execute(sql`SELECT file_key FROM clips WHERE org_id = ${orgId}`)).rows as Array<{ file_key: string }>;
    for (const { file_key } of keys) for (const dir of [CLIP_DIR, PREVIOUS_CLIP_DIR]) await rm(join(dir, file_key), { force: true });
    await db.execute(sql`DELETE FROM job_queue WHERE org_id = ${orgId}`);
    await db.execute(sql`DELETE FROM clips WHERE org_id = ${orgId}`);
    await db.execute(sql`DELETE FROM messages WHERE org_id = ${orgId}`);
    await db.execute(sql`DELETE FROM space_members WHERE space_id = ${spaceId}`);
    await db.execute(sql`DELETE FROM spaces WHERE org_id = ${orgId}`);
    await db.execute(sql`DELETE FROM org_members WHERE org_id = ${orgId}`);
    await db.execute(sql`DELETE FROM orgs WHERE id = ${orgId}`);
    await db.execute(sql`DELETE FROM users WHERE id = ${userId}`);
  } finally { await closeDb(); }
});

test('a new clip is stored in the API uploads folder, plays, and is found by the worker', async () => {
  const response = await upload('new words');
  assert.equal(response.status, 201);
  const { id } = await response.json() as { id: string };
  const { file_key: fileKey } = await clipRow(id);
  assert.match(fileKey, /^[0-9a-f-]{36}\.webm$/, 'the row holds a file name, never a path');
  assert.equal(await readFile(join(CLIP_DIR, fileKey), 'utf8'), 'new words');
  assert.equal(await exists(join(PREVIOUS_CLIP_DIR, fileKey)), false);

  const audio = await app.request(`/api/clips/${id}/audio`);
  assert.equal(audio.status, 200);
  assert.equal(await audio.text(), 'new words');

  await handleClipProcess({ id: 'job', data: { clip_id: id, org_id: orgId } } as never);
  assert.deepEqual(heard, ['new words']);
  assert.equal((await clipRow(id)).transcript, 'Short.');
});

test('a clip recorded as mp4 is stored, transcribed and played as mp4', async () => {
  const response = await upload('safari words', 'clip.mp4', 'audio/mp4;codecs=mp4a.40.2');
  assert.equal(response.status, 201);
  const { id } = await response.json() as { id: string };
  assert.match((await clipRow(id)).file_key, /^[0-9a-f-]{36}\.mp4$/);
  const audio = await app.request(`/api/clips/${id}/audio`);
  assert.match(audio.headers.get('content-type')!, /^audio\/mp4/);
  assert.equal(audio.headers.get('content-disposition'), `attachment; filename="clip-${id}.mp4"`);
  assert.equal(await audio.text(), 'safari words');
  await handleClipProcess({ id: 'job', data: { clip_id: id, org_id: orgId } } as never);
  assert.deepEqual(heard, ['safari words']);
});

test('a clip recorded before the move still plays and is still found by the worker', async () => {
  const { id, fileKey } = await earlierClip('earlier words');
  const audio = await app.request(`/api/clips/${id}/audio`);
  assert.equal(audio.status, 200);
  assert.equal(await audio.text(), 'earlier words');
  assert.equal(audio.headers.get('content-type'), 'audio/webm');

  await handleClipProcess({ id: 'job', data: { clip_id: id, org_id: orgId } } as never);
  assert.deepEqual(heard, ['earlier words']);
  assert.equal(await exists(join(CLIP_DIR, fileKey)), false, 'reading moves nothing');
});

test('deleting an earlier clip stops it playing; its file is kept, as for every clip', async () => {
  const { id, fileKey } = await earlierClip('deleted words');
  assert.equal((await app.request(`/api/clips/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await app.request(`/api/clips/${id}/audio`)).status, 404);
  assert.equal(await exists(join(PREVIOUS_CLIP_DIR, fileKey)), true);
});

test('a clip in neither folder answers that its file is missing', async () => {
  const { id, fileKey } = await earlierClip('gone');
  await rm(join(PREVIOUS_CLIP_DIR, fileKey));
  const audio = await app.request(`/api/clips/${id}/audio`);
  assert.equal(audio.status, 404);
  assert.equal((await audio.json() as { code: string }).code, 'FILE_MISSING');
});

test('the storage limit is checked on the folder clips are written to', async () => {
  const measured: string[] = [];
  _setWorkspaceLimitsForTest(DEFAULT_WORKSPACE_LIMITS, () => undefined);
  _setVolumeStatsForTest(async (dir) => { measured.push(dir); return { bsize: 4096, blocks: 1_000_000, bfree: 50_000, bavail: 50_000 }; });
  const before = await clipCount();
  const response = await upload('no room');
  assert.equal(response.status, 413);
  assert.equal((await response.json() as { code: string }).code, 'WORKSPACE_STORAGE_FULL');
  assert.deepEqual(measured, [CLIP_DIR]);
  assert.equal(await clipCount(), before);
});
