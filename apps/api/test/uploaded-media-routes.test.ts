/**
 * Voice clips and custom emoji on disk, asked through their routes and the
 * transcription worker: refused uploads, hostile stored names, other
 * workspaces, and both uploads folders being one folder. No database: rows are
 * kept in memory. The process runs in a disposable folder, so nothing is
 * written to the checkout.
 *
 * Run: pnpm --filter @deft/api exec tsx --experimental-test-module-mocks --test test/uploaded-media-routes.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as realFs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, beforeEach, mock } from 'node:test';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';

const { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } = { ...realFs };

// The folders are taken from the folder the process runs in, when the modules load.
const startedIn = process.cwd();
const base = await realpath(await mkdtemp(join(tmpdir(), 'deft-media-routes-')));
const apiDir = join(base, 'apps', 'api');
await mkdir(apiDir, { recursive: true });
process.chdir(apiDir);
const CURRENT = join(apiDir, 'uploads');
const PREVIOUS = join(base, 'uploads');

/** Set: the disk takes half of the next file, then refuses the rest. */
let diskRefusesWith: string | null = null;
mock.module('node:fs/promises', { namedExports: { ...realFs, writeFile: async (path: string, bytes: Uint8Array, ...rest: never[]) => {
  if (diskRefusesWith === null) return writeFile(path, bytes, ...rest);
  await writeFile(path, bytes.subarray(0, Math.ceil(bytes.byteLength / 2)));
  throw Object.assign(new Error('write refused'), { code: diskRefusesWith });
} } });

type Row = Record<string, any>;
const rows: Record<string, Row[]> = {};
const dialect = new PgDialect();
/** A clip is found by its id and workspace, unless it is deleted; a space by its id; any other row by all of the values asked for. */
function matching(table: string, condition: any): Row[] {
  const params = dialect.sqlToQuery(condition).params;
  return (rows[table] ?? []).filter((row) => table === 'clips'
    ? params.includes(row.id) && params.includes(row.org_id) && !(row.is_deleted && params.length > 2)
    : table === 'spaces' ? params.includes(row.id) : params.every((param) => Object.values(row).includes(param)));
}
const query = (table: string): any => {
  const chain: any = { innerJoin: () => chain, where: (condition: any) => {
    const found = () => matching(table, condition).map((row) => ({ ...row, user_id: row.created_by ?? row.user_id, user_name: 'Robin' }));
    return Object.assign(Promise.resolve().then(found), { limit: async (n: number) => found().slice(0, n), for: async () => found() });
  } };
  return chain;
};
const db: any = {
  transaction: (run: (tx: any) => unknown) => run(db),
  execute: async () => ({ rows: [] }),
  select: () => ({ from: (table: any) => query(getTableName(table)) }),
  insert: (table: any) => ({ values: (value: Row) => ({ returning: async () => {
    const row = { id: randomUUID(), is_deleted: false, ...value };
    (rows[getTableName(table)] ??= []).push(row);
    return [row];
  } }) }),
  update: (table: any) => ({ set: (value: Row) => ({ where: (condition: any) => {
    const params = dialect.sqlToQuery(condition).params;
    const found = (rows[getTableName(table)] ?? []).filter((row) => params.includes(row.id));
    for (const row of found) Object.assign(row, value);
    return Object.assign(Promise.resolve(), { returning: async () => found });
  } }) }),
  delete: (table: any) => ({ where: async (condition: any) => {
    const gone = matching(getTableName(table), condition);
    rows[getTableName(table)] = (rows[getTableName(table)] ?? []).filter((row) => !gone.includes(row));
  } }),
};
mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: { db } });

const heard: Array<{ path: string; text: string }> = [];
const fake = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(`../src/${path}`, import.meta.url).href, { namedExports });
fake('lib/transcription.js', { transcribe: async (path: string) => {
  heard.push({ path, text: await readFile(path, 'utf8') });
  return { text: 'Short.', segments: [], model: 'test', duration_s: 2 };
} });
fake('lib/llm.js', { llm: async () => ({ text: '' }) });
fake('lib/org-ai-config.js', { getOrgAIConfig: async () => null });
fake('lib/org-membership.js', { getActiveOrgMembership: async () => ({ id: 'membership', role: 'member' }) });
fake('lib/people-visibility.js', { peopleViewer: async (orgId: string, userId: string) => ({ orgId, userId, guest: false }) });
fake('lib/agent-message-run-details.js', { emitCurrentMessageToSpaceViewers: async () => undefined });
fake('lib/announce-chat-message.js', { announceChatMessage: async () => undefined });
fake('lib/message-alerts.js', { announcingMessage: () => () => undefined, enqueueMessageAlerts: async () => undefined });
fake('lib/queues.js', { enqueue: async () => undefined, QUEUE_NAMES: { AGENT_JOBS: 'agent-jobs' } });
fake('socket.js', { getIO: () => null });

const { clipRoutes } = await import('../src/routes/clips.js');
const { emojiRoutes, emojiFileRoutes } = await import('../src/routes/emoji.js');
const { handleClipProcess } = await import('../src/workers/handlers/clip-process.js');
const { DEFAULT_WORKSPACE_LIMITS, _setVolumeStatsForTest, _setWorkspaceLimitsForTest } = await import('../src/lib/workspace-limits.js');

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('user', { id: 'member', org_id: c.req.header('test-org') ?? 'one', email: 'member@example.test', role: 'member', sid: 's' } as never);
  await next();
});
app.route('/api/clips', clipRoutes);
app.route('/api/emoji', emojiRoutes);
app.route('/api/files/emoji', emojiFileRoutes);

const GIF = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
  0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, // 1x1 logical screen, no GCT
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // 1x1 image descriptor, no LCT
  0x02, 0x02, 0x4c, 0x01, 0x00, // LZW minimum code size + sub-block + terminator
  0x3b, // trailer
]);
const SECRET = 'GIF89a SECRET';

beforeEach(async () => {
  for (const table of Object.keys(rows)) delete rows[table];
  rows.spaces = [{ id: 'space' }];
  rows.space_members = [{ space_id: 'space', user_id: 'member' }];
  rows.users = [{ id: 'member', name: 'Robin' }];
  heard.length = 0;
  diskRefusesWith = null;
  _setWorkspaceLimitsForTest(undefined);
  _setVolumeStatsForTest(null);
  await rm(CURRENT, { recursive: true, force: true });
  await rm(PREVIOUS, { recursive: true, force: true });
});

after(async () => {
  process.chdir(startedIn);
  await rm(base, { recursive: true, force: true });
});

const uploadClip = (bytes: Uint8Array) => {
  const form = new FormData();
  form.append('file', new File([new Uint8Array(bytes)], 'clip.webm', { type: 'audio/webm' }));
  form.append('context_id', 'space');
  form.append('duration', '3');
  return app.request('/api/clips', { method: 'POST', body: form });
};
const uploadEmoji = (name: string) => {
  const form = new FormData();
  form.append('name', name);
  form.append('file', new File([new Uint8Array(GIF)], 'x.gif', { type: 'image/gif' }));
  return app.request('/api/emoji', { method: 'POST', body: form });
};
const clip = (fileKey: string, more: Row = {}): Row => {
  const row = { id: randomUUID(), org_id: 'one', space_id: 'space', message_id: 'message', context_type: 'space', context_id: 'space',
    created_by: 'member', file_key: fileKey, mime_type: 'audio/webm', status: 'ready', is_deleted: false, ...more };
  (rows.clips ??= []).push(row);
  return row;
};
const emoji = (imageUrl: string, more: Row = {}): Row => {
  const row = { id: randomUUID(), org_id: 'one', name: 'e', image_url: imageUrl, uploaded_by: 'member', ...more };
  (rows.custom_emoji ??= []).push(row);
  return row;
};
const put = async (dir: string, name: string, bytes: string | Uint8Array) => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), bytes);
};
/** Every file below the disposable folder, by its path from there. */
const files = async () => (await readdir(base, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(base.length + 1).replaceAll('\\', '/')).sort();
const audio = (id: string, org = 'one') => app.request(`/api/clips/${id}/audio`, { headers: { 'test-org': org } });

for (const code of ['ENOSPC', 'EDQUOT']) {
  test(`hosted: a disk that fills up during the write (${code}) leaves no partial file and no row`, async () => {
    _setWorkspaceLimitsForTest(DEFAULT_WORKSPACE_LIMITS, () => undefined);
    _setVolumeStatsForTest(async () => ({ bsize: 4096, blocks: 1_000_000, bfree: 900_000, bavail: 900_000 }));
    diskRefusesWith = code;
    for (const response of [await uploadClip(Buffer.from('some words')), await uploadEmoji('full')]) {
      assert.equal(response.status, 413);
      assert.equal((await response.json() as Row).code, 'WORKSPACE_STORAGE_FULL');
    }
    assert.deepEqual(await files(), []);
    assert.deepEqual([rows.clips ?? [], rows.messages ?? [], rows.custom_emoji ?? []], [[], [], []]);
  });
}

test('hosted: a folder that cannot be measured refuses the upload and keeps nothing', async () => {
  _setWorkspaceLimitsForTest(DEFAULT_WORKSPACE_LIMITS, () => undefined);
  _setVolumeStatsForTest(async () => { throw new Error('gone'); });
  for (const response of [await uploadClip(Buffer.from('words')), await uploadEmoji('unknown')]) {
    assert.equal(response.status, 503);
    assert.equal((await response.json() as Row).code, 'WORKSPACE_STORAGE_UNAVAILABLE');
  }
  assert.deepEqual(await files(), []);
  assert.deepEqual([rows.clips ?? [], rows.custom_emoji ?? []], [[], []]);
});

test('hosted: room on the previous folder’s disk neither allows nor refuses an upload', async () => {
  _setWorkspaceLimitsForTest(DEFAULT_WORKSPACE_LIMITS, () => undefined);
  let full = CURRENT;
  _setVolumeStatsForTest(async (dir) => {
    const free = dir.startsWith(full) ? 10 : 900_000;
    return { bsize: 4096, blocks: 1_000_000, bfree: free, bavail: free };
  });
  await mkdir(join(PREVIOUS, 'clips'), { recursive: true });
  assert.deepEqual([(await uploadClip(Buffer.from('a'))).status, (await uploadEmoji('a')).status], [413, 413]);
  assert.deepEqual(await files(), []);
  full = PREVIOUS;
  assert.deepEqual([(await uploadClip(Buffer.from('a'))).status, (await uploadEmoji('a')).status], [201, 201]);
  assert.deepEqual(await readdir(join(PREVIOUS, 'clips')), []);
});

test('a stored clip name can never read outside the two clip folders', async () => {
  await put(base, 'secret.txt', SECRET);
  for (const root of [CURRENT, PREVIOUS]) {
    await put(root, 'secret.txt', SECRET);
    await put(join(root, 'emoji'), 'secret.txt', SECRET);
    await put(join(root, 'clips', 'inner'), 'secret.txt', SECRET);
  }
  const names = ['../secret.txt', '..\\secret.txt', '../../secret.txt', '../emoji/secret.txt', 'inner/secret.txt', 'inner', '/../secret.txt',
    join(base, 'secret.txt'), `file://${base}/secret.txt`, '%2e%2e%2fsecret.txt', '..', '.', '', '   ', 'x\0/../../secret.txt', 'secret.txt\0'];
  for (const name of names) {
    const row = clip(name);
    const response = await audio(row.id);
    assert.equal(response.status, 404, JSON.stringify(name));
    assert.doesNotMatch(await response.text(), /SECRET/, JSON.stringify(name));
    // The transcriber reads the path it is given: it is never given one that is outside.
    await handleClipProcess({ id: 'job', data: { clip_id: row.id, org_id: 'one' } } as never);
    assert.equal(row.status, 'ready', 'the clip is still finished, without a transcript');
    assert.equal(row.transcript, undefined, JSON.stringify(name));
  }
  assert.deepEqual(heard, []);
});

test('a stored or requested emoji name can never read or delete outside the two emoji folders', async () => {
  const name = `${randomUUID()}.gif`;
  await put(base, name, SECRET);
  for (const root of [CURRENT, PREVIOUS]) { await put(root, name, SECRET); await put(join(root, 'clips'), name, SECRET); await mkdir(join(root, 'emoji')); }
  const kept = await files();
  for (const tail of [`../${name}`, `..%2F${name}`, `..%5C${name}`, `../../${name}`, `../clips/${name}`, `..\\${name}`, `${name}\0`, `${name}/`, `${name}\n`, '..', '']) {
    const row = emoji(`/api/files/emoji/${tail}`);
    for (const asked of [tail, encodeURIComponent(tail), encodeURIComponent(encodeURIComponent(tail))]) {
      const response = await app.request(`/api/files/emoji/${asked}`);
      assert.equal(response.status, 404, JSON.stringify(asked));
      assert.doesNotMatch(await response.text(), /SECRET/);
    }
    assert.equal((await app.request(`/api/emoji/${row.id}`, { method: 'DELETE' })).status, 200);
  }
  assert.deepEqual(await files(), kept);
});

test('another workspace never gets a clip or an emoji, nor deletes its file, whichever folder it is in', async () => {
  for (const root of [CURRENT, PREVIOUS]) {
    const name = randomUUID();
    await put(join(root, 'clips'), `${name}.webm`, 'private words');
    await put(join(root, 'emoji'), `${name}.gif`, GIF);
    const c = clip(`${name}.webm`);
    const e = emoji(`/api/files/emoji/${name}.gif`);
    const before = await files();
    const two = { headers: { 'test-org': 'two' } };
    assert.equal((await audio(c.id, 'two')).status, 404);
    assert.equal((await app.request(e.image_url, two)).status, 404);
    assert.equal((await app.request(`/api/clips/${c.id}`, { method: 'DELETE', ...two })).status, 404);
    assert.equal((await app.request(`/api/emoji/${e.id}`, { method: 'DELETE', ...two })).status, 404);
    assert.deepEqual(await files(), before);
    assert.equal(await (await audio(c.id)).text(), 'private words');
    assert.equal((await app.request(e.image_url)).status, 200);
  }
});

test('one folder mounted at both paths: upload, play, transcribe, show and delete', async () => {
  await mkdir(PREVIOUS, { recursive: true });
  await symlink(PREVIOUS, CURRENT, 'junction');
  await put(join(PREVIOUS, 'clips'), 'earlier.webm', 'earlier');
  const earlier = clip('earlier.webm');
  const created = await uploadClip(Buffer.from('new'));
  assert.equal(created.status, 201);
  const { id } = await created.json() as Row;
  for (const [clipId, text] of [[earlier.id, 'earlier'], [id, 'new']]) {
    assert.equal(await (await audio(clipId)).text(), text);
    await handleClipProcess({ id: 'job', data: { clip_id: clipId, org_id: 'one' } } as never);
  }
  assert.deepEqual(heard.map((item) => item.text), ['earlier', 'new']);
  const made = await (await uploadEmoji('same')).json() as Row;
  assert.equal((await app.request(made.image_url)).status, 200);
  assert.equal((await readdir(join(PREVIOUS, 'emoji'))).length, 1);
  assert.equal((await app.request(`/api/emoji/${made.id}`, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await readdir(join(PREVIOUS, 'emoji')), []);
  assert.equal((await app.request(`/api/clips/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await audio(id)).status, 404);
  assert.equal((await readdir(join(PREVIOUS, 'clips'))).length, 2, 'a deleted clip keeps its file');
});

test('a previous path that is no folder at all changes nothing for new files', async () => {
  await writeFile(PREVIOUS, 'a file where the folder was');
  const { id } = await (await uploadClip(Buffer.from('new'))).json() as Row;
  assert.equal(await (await audio(id)).text(), 'new');
  await handleClipProcess({ id: 'job', data: { clip_id: id, org_id: 'one' } } as never);
  assert.equal(heard[0]?.text, 'new');
  const made = await (await uploadEmoji('fine')).json() as Row;
  assert.equal((await app.request(`/api/emoji/${made.id}`, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await readdir(join(CURRENT, 'emoji')), []);
  assert.equal((await audio(clip('gone.webm').id)).status, 404);
  assert.equal(await readFile(PREVIOUS, 'utf8'), 'a file where the folder was');
});

test('a clip is sent byte for byte, small or large, from either folder', async () => {
  const large = Buffer.alloc(3 * 1024 * 1024, 'abcdefg');
  for (const root of [CURRENT, PREVIOUS]) for (const bytes of [Buffer.alloc(0), Buffer.from('x'), large]) {
    const name = `${randomUUID()}.webm`;
    await put(join(root, 'clips'), name, bytes);
    const response = await audio(clip(name).id);
    assert.equal(response.status, 200);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), `${bytes.byteLength} bytes`);
  }
});
