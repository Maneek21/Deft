/**
 * GET /api/storage (Settings, Storage) over HTTP with the real auth
 * middleware and sessions, and the notice before uploads stop.
 *
 * - Only an active human owner or admin of the workspace gets an answer, and
 *   nothing is summed for anyone else.
 * - Each stored file counts once, under one kind; no name of a file, person
 *   or drive is in the answer.
 * - Hosted: the end of the bar is where Deft starts to refuse files.
 *   Self-hosted: no limit, the free space of the disk.
 * - Owners and admins get one notice above 80 % of the limit, and the next
 *   only after use was below 75 %; a restart does not repeat it.
 *
 * Run: DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/storage-use-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before, beforeEach, mock } from 'node:test';
import { Hono } from 'hono';
import { closeDb, db } from '../src/lib/db.js';
import { storageSumRuns, storageSums, _resetStorageSumsForTest } from '../src/lib/storage-use.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { noticeStorageUse } from '../src/lib/workspace-limit-notice.js';
import {
  DEFAULT_WORKSPACE_LIMITS, _setStorageUseNotifierForTest, _setVolumeStatsForTest, _setWorkspaceLimitsForTest, checkStorageUse, measureStorage, reserveStorage,
} from '../src/lib/workspace-limits.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { storageRoutes } from '../src/routes/storage.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const options = { skip: !url && 'needs DEFT_TEST_DATABASE_URL' };
const GB = 1024 ** 3;
const MB = 1024 ** 2;
const NOTICE = `metadata->>'kind' = 'workspace_limit' AND metadata->>'limit' = 'storage_warning'`;

let fx: DrivesFixture;
const people: Record<string, string> = {};
const tokens: Record<string, string> = {};
const app = new Hono();
app.use('/api/*', authMiddleware);
app.route('/api/storage', storageRoutes);

/** A 100 GB volume with `used` GB used: files are refused from 90 GB. */
function volume(used: number, size = 100): void {
  const block = 4096;
  _setVolumeStatsForTest(async () => ({ bsize: block, blocks: (size * GB) / block, bfree: ((size - used) * GB) / block, bavail: ((size - used) * GB) / block }));
}
const hosted = () => _setWorkspaceLimitsForTest(DEFAULT_WORKSPACE_LIMITS);
/** What a restart forgets: everything kept in memory. */
const restart = () => { hosted(); _setStorageUseNotifierForTest(noticeStorageUse); };

async function get(who: string): Promise<{ status: number; body: any; text: string }> {
  const res = await app.request('/api/storage', { headers: { Authorization: `Bearer ${tokens[who] ?? who}` } });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text };
}

async function file(size: number, set: { orgId?: string; messageId?: string; taskId?: string; name?: string } = {}): Promise<string> {
  const id = randomUUID();
  await fx.client.query(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key, message_id, task_id) VALUES ($1, $2, $3, $4, 'text/plain', $5, $6, $7, $8)`,
    [id, set.orgId ?? fx.orgId, fx.people.member, set.name ?? 'secret-plan.txt', size, `${id}-secret-key`, set.messageId ?? null, set.taskId ?? null]);
  return id;
}

/** A drive file with one version per size, the last the newest. */
async function driveFile(driveId: string, sizes: number[], deleted = false): Promise<void> {
  const ids: string[] = [];
  for (const size of sizes) ids.push(await file(size));
  const id = randomUUID();
  await fx.client.query(`INSERT INTO drive_files (id, org_id, drive_id, name, current_file_id, version_count, is_deleted, deleted_at)
    VALUES ($1, $2, $3, 'secret-plan.txt', $4, $5, $6, $7)`, [id, fx.orgId, driveId, ids.at(-1), ids.length, deleted, deleted ? new Date() : null]);
  for (const [index, fileId] of ids.entries()) {
    await fx.client.query('INSERT INTO drive_file_versions (id, org_id, drive_file_id, file_id, version_number) VALUES ($1, $2, $3, $4, $5)',
      [randomUUID(), fx.orgId, id, fileId, index + 1]);
  }
}

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('storage-use', { routes: [{ path: '/api/storage', app: storageRoutes }] });
  Object.assign(people, fx.people, { removed: await fx.addPerson({ role: 'admin' }), adminAgent: await fx.addPerson({ role: 'admin', kind: 'agent' }) });
  for (const [who, id] of Object.entries(people)) {
    if (who === 'agentUser' || who === 'adminAgent') continue; // agents hold no web session
    tokens[who] = (await createWebSession({ id, email: `${id}@storage.test`, org_id: who === 'outsider' ? fx.otherOrgId : fx.orgId })).accessToken;
  }
  await fx.client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [people.removed]);
  await fx.client.query(`UPDATE org_members SET role = 'owner' WHERE user_id = $1`, [people.outsider]);

  // In a private drive no owner or admin may open, beside a drive deleted with its files.
  const secret = await fx.insertDrive({ kind: 'private', name: 'Secret drive' });
  const gone = await fx.insertDrive({ kind: 'private', name: 'Gone drive' });
  await driveFile(secret, [100, 200, 1000]);
  await driveFile(secret, [10, 20], true);
  await driveFile(gone, [5]);
  await fx.client.query('UPDATE drives SET is_deleted = true, deleted_at = now() WHERE id = $1', [gone]);
  // One file on a message, a task and two documents: counted once.
  const messageId = randomUUID();
  await fx.client.query(`INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, 'x')`, [messageId, fx.orgId, fx.spaces.team, fx.people.member]);
  const shared = await file(7000, { messageId });
  await fx.client.query('INSERT INTO message_attachments (org_id, message_id, file_id) VALUES ($1, $2, $3)', [fx.orgId, messageId, shared]);
  for (let i = 0; i < 2; i += 1) {
    const documentId = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Secret document' });
    await fx.client.query('INSERT INTO document_attachments (id, org_id, document_id, file_id) VALUES ($1, $2, $3, $4)', [randomUUID(), fx.orgId, documentId, shared]);
  }
  // On a task, by the attachment row and by the file's own task_id, and in a note.
  const [projectId, taskId, noteId] = [randomUUID(), randomUUID(), randomUUID()];
  await fx.client.query(`INSERT INTO projects (id, org_id, name, prefix) VALUES ($1, $2, 'Secret project', 'SP')`, [projectId, fx.orgId]);
  await fx.client.query(`INSERT INTO tasks (id, org_id, project_id, number, title, created_by) VALUES ($1, $2, $3, 1, 'Secret task', $4)`, [taskId, fx.orgId, projectId, fx.people.member]);
  await fx.client.query('INSERT INTO task_attachments (org_id, task_id, file_id) VALUES ($1, $2, $3)', [fx.orgId, taskId, await file(50_000)]);
  await file(600_000, { taskId });
  await fx.client.query(`INSERT INTO notes (id, org_id, user_id, title) VALUES ($1, $2, $3, 'Secret note')`, [noteId, fx.orgId, fx.people.member]);
  await fx.client.query('INSERT INTO note_files (org_id, note_id, file_id) VALUES ($1, $2, $3)', [fx.orgId, noteId, await file(8_000_000)]);
  await file(30_000); // on nothing yet
  // A deleted clip's recording is still on disk; one without a size adds nothing.
  for (const [size, deleted] of [[400_000, false], [70_000_000, true], [null, false]] as const) {
    await fx.client.query(`INSERT INTO clips (id, org_id, context_type, context_id, created_by, file_key, file_size, is_deleted) VALUES ($1, $2, 'space', $3, $4, $5, $6, $7)`,
      [randomUUID(), fx.orgId, fx.spaces.team, fx.people.member, `${randomUUID()}.webm`, size, deleted]);
  }
  await file(9_000_000, { orgId: fx.otherOrgId });
  // Zips people made of their own data: the ones that are kept.
  for (const [orgId, person, status, size] of [[fx.orgId, fx.people.member, 'ready', 5_000_000], [fx.orgId, fx.people.member, 'deleted', 700], [fx.otherOrgId, fx.people.outsider, 'ready', 90]] as const) {
    await fx.client.query(`INSERT INTO member_exports (id, org_id, user_id, status, deleted_reason, size_bytes, ready_at, expires_at)
      VALUES ($1, $2, $3, $4, CASE WHEN $4 = 'deleted' THEN 'person' END, $5, now(), now() + interval '1 day')`, [randomUUID(), orgId, person, status, size]);
  }
});

const SUMS = { drive_files: 1000, older_versions: 300, trash: 35, attachments: 8_657_000, clips: 70_400_000, downloads: 5_000_000, other: 30_000 };
const TOTAL = 84_088_335;

beforeEach(() => {
  _resetStorageSumsForTest();
  _setWorkspaceLimitsForTest(null);
  _setStorageUseNotifierForTest(null);
  volume(50);
});

after(async () => {
  _setVolumeStatsForTest(null);
  _setWorkspaceLimitsForTest(undefined);
  _setStorageUseNotifierForTest(null);
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    // The notice goes to every workspace of the server, and this test database is shared.
    await fx.client.query(`DELETE FROM attention_items WHERE source_id IN (SELECT id FROM notifications WHERE ${NOTICE})`);
    await fx.client.query(`DELETE FROM notifications WHERE ${NOTICE}`);
    await fx.client.query('DELETE FROM workspace_storage_warnings');
    for (const table of ['member_exports', 'clips', 'document_attachments', 'message_attachments', 'task_attachments', 'note_files', 'notes', 'drive_file_versions', 'drive_files', 'files', 'tasks', 'projects', 'messages', 'web_sessions']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
    }
    await fx.teardown();
  }
  await closeDb();
});

test('only an active human owner or admin gets the numbers, and nothing is summed for anyone else', options, async () => {
  const before = storageSumRuns();
  for (const who of ['member', 'member2', 'guest']) {
    const answer = await get(who);
    assert.equal(answer.status, 403, who);
    assert.deepEqual(answer.body, { error: 'Only workspace owners and admins can see this page.', code: 'FORBIDDEN' });
  }
  // A removed admin's session has ended, and an agent has none: its key is not one.
  assert.equal((await get('removed')).status, 403);
  await assert.rejects(createWebSession({ id: people.adminAgent!, email: null as never, org_id: fx.orgId }));
  assert.equal((await get('deft_agent_key_of_some_kind')).status, 401);
  // The page's own check refuses both as well, without the session check before it.
  for (const who of ['removed', 'adminAgent', 'agentUser']) {
    assert.equal((await fx.request(people[who]!, 'GET', '/api/storage')).status, 403, who);
  }
  assert.equal((await app.request('/api/storage')).status, 401);
  assert.equal(storageSumRuns(), before, 'no sums ran');
  for (const who of ['owner', 'admin']) assert.equal((await get(who)).status, 200, who);
});

test('each file counts once under one kind, and another workspace counts its own', options, async () => {
  const { body } = await get('admin');
  assert.deepEqual(body.kinds, SUMS);
  assert.equal(body.files_bytes, TOTAL);
  const outside = await get('outsider');
  assert.equal(outside.status, 200);
  assert.equal(outside.body.files_bytes, 9_000_090);
  assert.deepEqual(outside.body.kinds, { drive_files: 0, older_versions: 0, trash: 0, attachments: 0, clips: 0, downloads: 90, other: 9_000_000 });
});

test('the answer holds numbers only: no name of a file, drive or person', options, async () => {
  hosted();
  const { text } = await get('owner');
  assert.doesNotMatch(text, /secret|gone|drive_id|user|name/i);
});

test('self-hosted: no limit, the free space of the disk; a disk that cannot be measured still shows the files', options, async () => {
  assert.deepEqual((await get('owner')).body, { hosted: false, disk: { free_bytes: 50 * GB }, files_bytes: TOTAL, kinds: SUMS });
  _setVolumeStatsForTest(async () => { throw new Error('no'); });
  assert.deepEqual((await get('owner')).body, { hosted: false, disk: null, files_bytes: TOTAL, kinds: SUMS });
});

test('hosted: the bar ends where files are refused, and the rest of the disk is Other', options, async () => {
  hosted();
  const { body } = await get('owner');
  assert.deepEqual(body.disk, { used_bytes: 50 * GB, limit_bytes: 90 * GB, remaining_bytes: 40 * GB, warning: null });
  assert.equal(body.hosted, true);
  assert.equal(body.kinds.other, 50 * GB - (TOTAL - SUMS.other));
  volume(80);
  assert.equal((await get('owner')).body.disk.warning, 'near');
  volume(95);
  const full = (await get('owner')).body.disk;
  assert.deepEqual([full.remaining_bytes, full.warning], [0, 'full']);
  // A small volume stops at 200 MB free, before 90 %.
  volume(0, 1);
  assert.equal((await get('owner')).body.disk.limit_bytes, GB - 200 * MB);
  _setVolumeStatsForTest(async () => { throw new Error('no'); });
  const unmeasured = (await get('owner')).body;
  assert.equal(unmeasured.disk, null);
  assert.deepEqual(unmeasured.kinds, SUMS);
});

test('hosted: exactly what the page says can still be uploaded is accepted, and one byte more is refused', options, async () => {
  hosted();
  for (const [used, size] of [[50, 100], [0.5, 1]] as const) {
    volume(used, size);
    const { remaining_bytes } = (await get('owner')).body.disk;
    (await reserveStorage('/uploads', remaining_bytes))();
    await assert.rejects(reserveStorage('/uploads', remaining_bytes + 1), { code: 'WORKSPACE_STORAGE_FULL' });
  }
});

test('the sums are kept for a minute, and requests at the same time share one run', options, async () => {
  const before = storageSumRuns();
  await Promise.all([get('owner'), get('admin'), get('owner')]);
  await get('admin');
  assert.equal(storageSumRuns() - before, 1);
});

test('after a minute the sums run again, with what changed since', options, async () => {
  const before = storageSumRuns();
  const start = 1_000_000;
  assert.equal((await storageSums(fx.orgId, start)).other, SUMS.other);
  const added = await file(4);
  try {
    assert.equal((await storageSums(fx.orgId, start + 59_999)).other, SUMS.other);
    assert.equal(storageSumRuns() - before, 1);
    assert.equal((await storageSums(fx.orgId, start + 60_000)).other, SUMS.other + 4);
    assert.equal(storageSumRuns() - before, 2);
  } finally {
    await fx.client.query('DELETE FROM files WHERE id = $1', [added]);
  }
});

test('sums that failed are not kept: the next request reads them again', options, async () => {
  const failing = mock.method(db, 'execute', async () => { throw new Error('database away'); });
  try {
    const { status, body } = await get('owner');
    assert.equal(status, 500);
    assert.deepEqual(body, { error: 'Failed to read the storage use', code: 'INTERNAL_ERROR' });
    assert.equal(failing.mock.callCount(), 1);
  } finally {
    failing.mock.restore();
  }
  const { status, body } = await get('owner');
  assert.equal(status, 200);
  assert.deepEqual(body.kinds, SUMS);
});

test('before the first upload the folder is not there yet: the disk it will be made on is measured', async () => {
  _setVolumeStatsForTest(null);
  const measured = await measureStorage(join(tmpdir(), `storage-use-${randomUUID()}`));
  assert.ok(measured && !measured.hosted && measured.freeBytes > 0);
  // Only a missing folder is measured by its parent; any other error is not.
  const asked: string[] = [];
  _setVolumeStatsForTest(async (dir) => { asked.push(dir); throw Object.assign(new Error('no'), { code: 'EACCES' }); });
  assert.equal(await measureStorage('/data/uploads'), null);
  assert.deepEqual(asked, ['/data/uploads']);
});

async function notices(): Promise<Array<{ user_id: string; title: string; body: string; link: string | null }>> {
  return (await fx.client.query(`SELECT user_id, title, body, link FROM notifications WHERE org_id = $1 AND ${NOTICE} ORDER BY created_at`, [fx.orgId])).rows;
}

test('one notice above 80 % of the limit, kept over a restart, and the next only after use was below 75 %', options, async () => {
  restart();
  const use = async (percentOfLimit: number) => { volume(0.9 * percentOfLimit); await checkStorageUse('/uploads'); };
  await use(80);
  assert.equal((await notices()).length, 0, 'at 80 % nothing is said');
  await use(81);
  const first = await notices();
  assert.deepEqual(first.map((row) => row.user_id).sort(), [people.owner, people.admin].sort());
  for (const row of first) {
    assert.equal(row.title, 'File storage is over 80% used');
    assert.equal(row.link, '/settings/storage');
  }
  await use(95);
  restart();
  await use(95);
  await use(76);
  await use(85);
  restart();
  await use(85);
  assert.equal((await notices()).length, 2, 'not again while it stayed at 75 % or more');
  await use(74);
  restart();
  await use(79);
  assert.equal((await notices()).length, 2);
  await Promise.all([use(82), use(82), noticeStorageUse('above'), noticeStorageUse('above')]);
  assert.equal((await notices()).length, 4, 'once more, for each of the two');
});

test('an upload finds that use passed 80 %, without waiting for the regular check', options, async () => {
  hosted();
  const seen: string[] = [];
  _setStorageUseNotifierForTest(async (state) => { seen.push(state); return true; });
  volume(80);
  (await reserveStorage('/uploads', 1))();
  (await reserveStorage('/uploads', 1))();
  assert.deepEqual(seen, ['above']);
});

test('space held for a running upload does not count towards the notice; it does on the page', options, async () => {
  hosted();
  const seen: string[] = [];
  volume(50);
  const release = await reserveStorage('/uploads', 30 * GB);
  _setStorageUseNotifierForTest(async (state) => { seen.push(state); return true; });
  await checkStorageUse('/uploads');
  assert.deepEqual((await get('owner')).body.disk, { used_bytes: 80 * GB, limit_bytes: 90 * GB, remaining_bytes: 10 * GB, warning: 'near' });
  release(); // it failed: the disk is as before
  await checkStorageUse('/uploads');
  assert.deepEqual(seen, ['below']);
  volume(80); // the files take that much now
  await checkStorageUse('/uploads');
  assert.deepEqual(seen, ['below', 'above']);
});

test('a notice that could not be stored is tried again, and self-hosted installs get none', options, async () => {
  hosted();
  let calls = 0;
  _setStorageUseNotifierForTest(async () => { calls += 1; if (calls === 1) throw new Error('database away'); return true; });
  volume(85);
  await checkStorageUse('/uploads');
  await checkStorageUse('/uploads');
  await checkStorageUse('/uploads');
  assert.equal(calls, 2);
  _setWorkspaceLimitsForTest(null);
  await checkStorageUse('/uploads');
  assert.equal(calls, 2);
});

test('the server hooks the notice up at start and checks on every upkeep tick', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.match(read('../src/index.ts'), /^setStorageUseNotifier[(]noticeStorageUse[)];$/m);
  assert.match(read('../src/index.ts'), /^app[.]route[(]'\/api\/storage', storageRoutes[)];$/m);
  assert.match(read('../src/workers/index.ts'), /checkStorageUse[(]/);
});

test('a fresh install has the storage warning table', options, async () => {
  const columns = await fx.client.query(`SELECT string_agg(column_name || ':' || data_type || ':' || is_nullable, ',' ORDER BY ordinal_position) AS shape
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'workspace_storage_warnings'`);
  assert.equal(columns.rows[0].shape, 'org_id:text:NO,is_above:boolean:NO,created_at:timestamp without time zone:NO,updated_at:timestamp without time zone:NO');
  const keys = await fx.client.query(`SELECT string_agg(conname || ': ' || pg_get_constraintdef(oid), ' | ' ORDER BY conname) AS shape
    FROM pg_constraint WHERE conrelid = 'public.workspace_storage_warnings'::regclass AND contype IN ('p', 'f')`);
  assert.equal(keys.rows[0].shape, 'workspace_storage_warnings_org_id_fkey: FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE | workspace_storage_warnings_pkey: PRIMARY KEY (org_id)');
});
