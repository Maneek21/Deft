/**
 * Download links for files in drives (upgrade 0.3.0-preview.172.9), over HTTP
 * with the real session middleware and request gate.
 *
 * - An editor of the drive who is not a guest makes, sees, copies and turns
 *   off links; a viewer, a guest, an agent's key, someone who left and
 *   another workspace can't.
 * - A link gives one version of one file, as an attachment, to anyone who
 *   sends its token, and nothing else anywhere in the API.
 * - It stops when it is turned off or past its end; when its file, drive or
 *   version is gone; when its maker lost edit; and when an owner or admin
 *   turned links off. All of these, and a wrong token, get one answer.
 * - The links of someone who becomes a guest are turned off for good. Those of
 *   someone who leaves: links-stay-http-db.test.ts.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/drive-file-links-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test, { after, before, beforeEach } from 'node:test';
import { Hono } from 'hono';
import { closeDb } from '../src/lib/db.js';
import { MAX_ATTACHMENT_BYTES } from '../src/lib/attachment-processor.js';
import { deleteDriveFileForever } from '../src/lib/drive-files.js';
import {
  LINK_REFUSAL_MS, MAX_LIVE_FILE_LINKS, MAX_PUBLIC_FILE_DOWNLOADS, MAX_PUBLIC_FILE_DOWNLOADS_PER_ADDRESS, sweepEndedFileLinks, takePublicFileDownloadSlot,
} from '../src/lib/drive-file-links.js';
import { takeDriveDownloadSlot } from '../src/lib/drive-file-store.js';
import { localFileStore, localStorageKeyPath } from '../src/lib/file-store.js';
import { PAUSED_ERROR, _setPausedStartForTest, isRefusedWhilePaused } from '../src/lib/paused-start.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { authMiddleware, authenticateWebRequest, releaseWebRequest } from '../src/middleware/auth.js';
import { createFileLinkRateLimits } from '../src/middleware/rate-limit.js';
import { installRequestGate, isPublicApiRequest } from '../src/middleware/request-gate.js';
import { auditRoutes } from '../src/routes/audit.js';
import { driveFileRoutes } from '../src/routes/drive-files.js';
import { createPublicFileLinkRoutes, driveFileLinkRoutes, fileLinkAdminRoutes } from '../src/routes/drive-file-links.js';
import { memberRoutes } from '../src/routes/members.js';
import { fileServingRoutes } from '../src/routes/upload.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const opts = { skip: !url && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const ONE = Buffer.from('first version\n');
const TWO = Buffer.from('second version, longer\n');
const GONE = { error: 'This link doesn’t work any more', code: 'LINK_NOT_WORKING' };

function buildApp(limits = createFileLinkRateLimits({ addressLimit: 10_000, linkLimit: 10_000 }), refusalMs: number | null = 0) {
  const app = new Hono();
  // null: the time the server itself uses.
  app.route('/api/file-links', refusalMs === null
    ? createPublicFileLinkRoutes(limits) : createPublicFileLinkRoutes(limits, undefined, refusalMs));
  app.use('/api/*', authMiddleware);
  app.route('/api/drive-files', driveFileLinkRoutes);
  app.route('/api/drive-files', driveFileRoutes);
  app.route('/api/file-links', fileLinkAdminRoutes);
  app.route('/api/files', fileServingRoutes);
  app.route('/api/audit', auditRoutes);
  app.route('/api/members', memberRoutes);
  installRequestGate(app, { isPublic: isPublicApiRequest, authenticate: authenticateWebRequest, release: releaseWebRequest });
  return app;
}
const app = buildApp();

let fx: DrivesFixture;
const tokens = new Map<string, string>();
let viewer: string;
let editGuest: string;

async function signIn(userId: string, orgId = fx.orgId) {
  tokens.set(userId, (await createWebSession({ id: userId, email: `${userId}@links.test`, org_id: orgId })).accessToken);
}

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('file-links');
  viewer = await fx.addPerson();
  editGuest = await fx.addPerson({ role: 'guest' });
  for (const id of [fx.people.owner, fx.people.admin, fx.people.member, fx.people.member2, fx.people.guest, viewer, editGuest]) await signIn(id);
  await signIn(fx.people.outsider, fx.otherOrgId);
});

beforeEach(async () => {
  if (url) await fx.client.query('DELETE FROM drive_file_link_settings WHERE org_id = $1', [fx.orgId]);
});

after(async () => {
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    const { rows } = await fx.client.query('SELECT storage_key FROM files WHERE org_id = ANY($1::text[])', [orgs]);
    for (const row of rows) await localFileStore.delete(row.storage_key as string).catch(() => undefined);
    for (const table of ['drive_file_links', 'drive_file_link_settings', 'drive_file_versions', 'drive_files', 'attachment_derivatives', 'files', 'web_sessions']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
    }
    await fx.teardown();
  }
  await closeDb();
});

const auth = (userId: string) => ({ Authorization: `Bearer ${tokens.get(userId)}` });

async function call(userId: string | null, method: string, path: string, body?: unknown, on = app): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = userId ? auth(userId) : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await on.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

async function upload(userId: string, path: string, name: string, bytes: Buffer, type = 'text/plain') {
  const res = await app.request(`/api/drive-files${path}`, {
    method: 'POST', body: bytes,
    headers: { ...auth(userId), 'Content-Type': type, 'Content-Length': String(bytes.byteLength), 'X-Deft-File-Name': encodeURIComponent(name) },
  });
  assert.equal(res.status, 201);
  return (await res.json() as any).file;
}

/** A private drive where member and member2 edit, viewer views and editGuest (a guest) edits, holding one file. */
async function driveWithFile(name = 'plan.txt', bytes = ONE, type?: string) {
  const driveId = await fx.insertDrive({ kind: 'private', name: 'Shared drive name' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'full');
  await fx.addDriveMember(driveId, { user: fx.people.member2 }, 'edit');
  await fx.addDriveMember(driveId, { user: viewer }, 'view');
  await fx.addDriveMember(driveId, { user: editGuest }, 'edit');
  const file = await upload(fx.people.member, `?drive_id=${driveId}`, name, bytes, type);
  return { driveId, fileId: file.id as string };
}

async function makeLink(userId: string, fileId: string, days: unknown = 7, version = 1) {
  const res = await call(userId, 'POST', `/api/drive-files/${fileId}/links`, { days, version });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const token = String(res.body.path).split('#')[1]!;
  return { id: res.body.link.id as string, token, link: res.body.link, path: res.body.path as string };
}

const open = (token: unknown, on = app) => call(null, 'POST', '/api/file-links/open', { token }, on);
const fetchBytes = (token: unknown, on = app) => on.request('/api/file-links/download', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
});

async function assertGone(token: string, why: string) {
  const opened = await open(token);
  assert.equal(opened.status, 404, why);
  assert.deepEqual(opened.body, GONE, why);
  const got = await fetchBytes(token);
  assert.equal(got.status, 404, why);
  assert.deepEqual(await got.json(), GONE, why);
  const wrong = await open('A'.repeat(43));
  assert.deepEqual([...opened.headers].sort(), [...wrong.headers].sort(), `${why}: the same headers as a wrong token`);
}
async function assertWorks(token: string, bytes = ONE) {
  assert.equal((await open(token)).status, 200);
  const got = await fetchBytes(token);
  assert.equal(got.status, 200);
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), bytes);
}

test('an editor makes a link; whoever has it sees the file’s name, size and end, and downloads it as an attachment', opts, async () => {
  const { fileId } = await driveWithFile('Quarterly plan é.txt');
  const { token, link, path } = await makeLink(fx.people.member, fileId);
  assert.match(path, /^\/f\/link#[A-Za-z0-9_-]{43}$/);
  const days = (Date.parse(link.expires_at) - Date.now()) / 86_400_000;
  assert.ok(days > 6.99 && days <= 7.01, `ends in 7 days (${days})`);

  const opened = await open(token);
  assert.equal(opened.status, 200);
  const { rows: [org] } = await fx.client.query('SELECT name FROM orgs WHERE id = $1', [fx.orgId]);
  assert.deepEqual(opened.body, { workspace_name: org.name, file_name: 'Quarterly plan é.txt', size_bytes: ONE.byteLength, expires_at: link.expires_at });
  assert.equal(opened.headers.get('cache-control'), 'private, no-store');

  // Opening is not downloading.
  assert.equal((await call(fx.people.member, 'GET', `/api/drive-files/${fileId}/links`)).body.links[0].download_count, 0);

  const got = await fetchBytes(token);
  const signedIn = await app.request(`/api/drive-files/${fileId}/content`, { headers: auth(fx.people.member) });
  assert.equal(got.status, 200);
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), ONE);
  await signedIn.arrayBuffer();
  for (const header of ['content-type', 'content-length', 'content-disposition', 'cache-control', 'x-content-type-options', 'content-security-policy', 'cross-origin-resource-policy']) {
    assert.equal(got.headers.get(header), signedIn.headers.get(header), header);
  }
  assert.match(got.headers.get('content-disposition')!, /^attachment;/);
});

test('ends after 1, 7, 30 or 90 days only; the version must be the current one', opts, async () => {
  const { fileId } = await driveWithFile();
  for (const days of [1, 7, 30, 90]) await makeLink(fx.people.member, fileId, days);
  for (const body of [{ days: 0, version: 1 }, { days: 91, version: 1 }, { days: null, version: 1 }, { version: 1 }, { days: '7', version: 1 }, { days: 7 }, { days: 7, version: 1, extra: true }]) {
    const res = await call(fx.people.member, 'POST', `/api/drive-files/${fileId}/links`, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, 'VALIDATION_ERROR');
  }
  const stale = await call(fx.people.member, 'POST', `/api/drive-files/${fileId}/links`, { days: 7, version: 2 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'CONFLICT');
});

test('who may make, see, copy and turn off a file’s links', opts, async () => {
  const { fileId } = await driveWithFile();
  const { id } = await makeLink(fx.people.member, fileId);
  const base = `/api/drive-files/${fileId}/links`;
  const left = await fx.addPerson();
  await fx.client.query('INSERT INTO drive_members (id, org_id, drive_id, principal_type, principal_id, role, added_by) SELECT $1, org_id, drive_id, $2, $3, $4, created_by FROM drive_files WHERE id = $5',
    [randomUUID(), 'user', left, 'edit', fileId]);
  await signIn(left);
  await fx.client.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [left]);

  const refusals: Array<[string, string | null, number]> = [
    ['a viewer', viewer, 403], ['a guest with edit', editGuest, 403], ['a guest elsewhere', fx.people.guest, 404],
    ['an owner outside the drive', fx.people.owner, 404], ['an admin outside the drive', fx.people.admin, 404],
    ['another workspace', fx.people.outsider, 404], ['someone who left', left, 403], ['nobody', null, 401],
  ];
  for (const [who, userId, status] of refusals) {
    for (const [method, path, body] of [['GET', base, undefined], ['POST', base, { days: 7, version: 1 }], ['POST', `${base}/${id}/copy`, undefined], ['DELETE', `${base}/${id}`, undefined]] as const) {
      const res = await call(userId, method, path, body);
      assert.equal(res.status, status, `${who}: ${method} ${path} ${JSON.stringify(res.body)}`);
      assert.ok(res.body.error && res.body.code, who);
      assert.ok(!JSON.stringify(res.body).includes('/f/link#'), who);
    }
  }
  // An agent's key is no session, and an agent's own user is refused even where it edits.
  for (const key of ['deft_agent_key', `sk-${randomUUID()}`]) {
    const res = await app.request(base, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ days: 7, version: 1 }) });
    assert.equal(res.status, 401);
  }
  const { createFileLink } = await import('../src/lib/drive-file-links.js');
  await fx.addDriveMember((await fx.client.query('SELECT drive_id FROM drive_files WHERE id = $1', [fileId])).rows[0].drive_id, { user: fx.people.agentUser }, 'edit');
  await assert.rejects(createFileLink({ id: fx.people.agentUser, org_id: fx.orgId }, fileId, { days: 7, version: 1 }), { status: 403 });

  // The other editor sees it, copies it and turns it off.
  const list = await call(fx.people.member2, 'GET', base);
  assert.equal(list.status, 200);
  assert.equal(list.body.enabled, true);
  assert.equal(list.body.links.length, 1);
  assert.equal(list.body.links[0].created_by_name, 'member');
  assert.ok(!/token|hash|\/f\/link/.test(JSON.stringify(list.body)), 'the list never carries the token');
  assert.equal((await call(fx.people.member2, 'POST', `${base}/${id}/copy`)).status, 200);
  assert.equal((await call(fx.people.member2, 'DELETE', `${base}/${id}`)).status, 200);
  assert.equal((await call(fx.people.member2, 'DELETE', `${base}/${id}`)).status, 200, 'turning off twice is fine');
  assert.deepEqual((await call(fx.people.member2, 'GET', base)).body.links, []);
  assert.equal((await call(fx.people.member2, 'POST', `${base}/${id}/copy`)).status, 404);
});

test('an owner with edit on the drive makes one; a link id of another file is not found', opts, async () => {
  const a = await driveWithFile('a.txt');
  const b = await driveWithFile('b.txt');
  await fx.addDriveMember(a.driveId, { user: fx.people.owner }, 'edit');
  const { id, token } = await makeLink(fx.people.owner, a.fileId);
  assert.equal((await call(fx.people.member, 'POST', `/api/drive-files/${b.fileId}/links/${id}/copy`)).status, 404);
  assert.equal((await call(fx.people.member, 'DELETE', `/api/drive-files/${b.fileId}/links/${id}`)).status, 404);
  await assertWorks(token);
});

test('a chat’s folder gives no right to share outside', opts, async () => {
  const driveId = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(driveId, { user: fx.people.member }, 'full');
  const folderId = await fx.insertFolder({ driveId });
  await fx.linkFolder(folderId, fx.spaces.other, 'edit');
  const file = await upload(fx.people.member, `?drive_id=${driveId}&folder_id=${folderId}`, 'in-folder.txt', ONE);
  assert.equal((await call(fx.people.member2, 'GET', `/api/drive-files/${file.id}`)).status, 200);
  for (const [method, body] of [['GET', undefined], ['POST', { days: 7, version: 1 }]] as const) {
    assert.equal((await call(fx.people.member2, method, `/api/drive-files/${file.id}/links`, body)).status, 403);
  }
});

test('a link keeps its version: a new upload changes nothing for it', opts, async () => {
  const { fileId } = await driveWithFile();
  const first = await makeLink(fx.people.member, fileId);
  await upload(fx.people.member, `/${fileId}/versions`, 'plan.txt', TWO);
  await assertWorks(first.token, ONE);
  assert.equal((await open(first.token)).body.size_bytes, ONE.byteLength);
  const second = await makeLink(fx.people.member, fileId, 7, 2);
  await assertWorks(second.token, TWO);
  const { links } = (await call(fx.people.member, 'GET', `/api/drive-files/${fileId}/links`)).body;
  assert.deepEqual(links.map((l: any) => [l.version_number, l.current_version]), [[2, true], [1, false]]);
});

test('at most 20 live links a file, also when they are made at once; one turned off makes room', opts, async () => {
  const { fileId } = await driveWithFile();
  const made = await Promise.all(Array.from({ length: MAX_LIVE_FILE_LINKS + 4 }, () =>
    call(fx.people.member, 'POST', `/api/drive-files/${fileId}/links`, { days: 7, version: 1 })));
  assert.equal(made.filter((r) => r.status === 201).length, 20);
  for (const refused of made.filter((r) => r.status !== 201)) {
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'TOO_MANY_LINKS');
  }
  const { links } = (await call(fx.people.member, 'GET', `/api/drive-files/${fileId}/links`)).body;
  await call(fx.people.member, 'DELETE', `/api/drive-files/${fileId}/links/${links[0].id}`);
  await makeLink(fx.people.member, fileId);
});

test('it stops at once, always with the answer a wrong token gets', opts, async (t) => {
  const fresh = async () => {
    const at = await driveWithFile();
    const made = await makeLink(fx.people.member2, at.fileId);
    await assertWorks(made.token);
    return { ...at, ...made };
  };
  const q = (text: string, values: unknown[]) => fx.client.query(text, values);
  await t.test('a wrong token', () => assertGone('B'.repeat(43), 'wrong'));
  await t.test('a cut-off or overlong token', async () => {
    const { token } = await fresh();
    await assertGone(token.slice(0, -1), 'cut off');
    await assertGone(token.repeat(20), 'overlong');
    await assertGone('', 'empty');
  });
  await t.test('turned off', async () => {
    const x = await fresh();
    await call(fx.people.member, 'DELETE', `/api/drive-files/${x.fileId}/links/${x.id}`);
    await assertGone(x.token, 'off');
  });
  await t.test('past its end', async () => {
    const x = await fresh();
    await q(`UPDATE drive_file_links SET created_at = now() - interval '8 days', expires_at = now() - interval '1 second' WHERE id = $1`, [x.id]);
    await assertGone(x.token, 'ended');
    assert.deepEqual((await call(fx.people.member, 'GET', `/api/drive-files/${x.fileId}/links`)).body.links, []);
  });
  await t.test('the file in the trash, then gone', async () => {
    const x = await fresh();
    await call(fx.people.member, 'DELETE', `/api/drive-files/${x.fileId}`);
    await assertGone(x.token, 'trashed');
    await deleteDriveFileForever({ id: fx.people.member, org_id: fx.orgId }, x.fileId);
    await assertGone(x.token, 'deleted');
    assert.equal((await q('SELECT 1 FROM drive_file_links WHERE id = $1', [x.id])).rowCount, 0);
  });
  await t.test('the drive deleted or frozen', async () => {
    for (const set of ['is_deleted = true, deleted_at = now()', 'frozen_at = now()']) {
      const x = await fresh();
      await q(`UPDATE drives SET ${set} WHERE id = $1`, [x.driveId]);
      await assertGone(x.token, set);
    }
  });
  await t.test('the version’s bytes gone', async () => {
    const x = await fresh();
    const { rows: [f] } = await q('SELECT f.storage_key FROM drive_files d JOIN files f ON f.id = d.current_file_id WHERE d.id = $1', [x.fileId]);
    await localFileStore.delete(f.storage_key);
    await assertGone(x.token, 'no bytes');
    assert.equal((await q('SELECT download_count FROM drive_file_links WHERE id = $1', [x.id])).rows[0].download_count, 1, 'only the first, real one counts');
  });
  await t.test('its maker lost edit', async () => {
    const x = await fresh();
    await q(`UPDATE drive_members SET role = 'comment' WHERE drive_id = $1 AND principal_id = $2`, [x.driveId, fx.people.member2]);
    await assertGone(x.token, 'comment only');
    const { links } = (await call(fx.people.member, 'GET', `/api/drive-files/${x.fileId}/links`)).body;
    assert.equal(links[0].works, false, 'still listed, so it can be turned off');
    assert.equal((await call(fx.people.member, 'POST', `/api/drive-files/${x.fileId}/links/${x.id}/copy`)).status, 409);
  });
  await t.test('the file moved to a drive its maker can’t edit', async () => {
    const x = await fresh();
    const to = await fx.insertDrive({ kind: 'private' });
    await fx.addDriveMember(to, { user: fx.people.member }, 'edit');
    assert.equal((await call(fx.people.member, 'PATCH', `/api/drive-files/${x.fileId}`, { drive_id: to })).status, 200);
    await assertGone(x.token, 'moved');
  });
  await t.test('its maker inactive, or a guest, and the link not kept', async () => {
    for (const [set, undo] of [['is_active = false', 'is_active = true'], [`role = 'guest'`, `role = 'member'`]]) {
      const x = await fresh();
      await q(`UPDATE org_members SET ${set} WHERE user_id = $1 AND org_id = $2`, [fx.people.member2, fx.orgId]);
      try { await assertGone(x.token, set!); } finally { await q(`UPDATE org_members SET ${undo} WHERE user_id = $1 AND org_id = $2`, [fx.people.member2, fx.orgId]); }
    }
  });
  await t.test('files in drives switched off', async () => {
    const x = await fresh();
    process.env.DEFT_DRIVE_FILES_ENABLED = 'false';
    try { await assertGone(x.token, 'switched off'); } finally { delete process.env.DEFT_DRIVE_FILES_ENABLED; }
  });
  await t.test('links off for the workspace', async () => {
    const x = await fresh();
    assert.equal((await call(fx.people.admin, 'PATCH', '/api/file-links', { enabled: false })).status, 200);
    await assertGone(x.token, 'workspace off');
    const make = await call(fx.people.member, 'POST', `/api/drive-files/${x.fileId}/links`, { days: 7, version: 1 });
    assert.equal(make.status, 403);
    assert.equal(make.body.code, 'LINKS_OFF');
    const list = await call(fx.people.member, 'GET', `/api/drive-files/${x.fileId}/links`);
    assert.equal(list.body.enabled, false);
    assert.equal(list.body.links[0].works, false);
  });
});

test('refusals take the same time, whatever the reason', opts, async () => {
  const { fileId } = await driveWithFile();
  const off = await makeLink(fx.people.member, fileId);
  await call(fx.people.member, 'DELETE', `/api/drive-files/${fileId}/links/${off.id}`);
  const timed = buildApp(undefined, null);
  for (const token of [off.token, 'C'.repeat(43), 'short']) {
    const started = performance.now();
    assert.equal((await open(token, timed)).status, 404);
    assert.ok(performance.now() - started >= LINK_REFUSAL_MS - 5, token.slice(0, 5));
  }
});

test('bad bodies are refused, and only POST exists', opts, async () => {
  for (const path of ['/api/file-links/open', '/api/file-links/download']) {
    for (const body of [{}, { token: 5 }, { token: null }, [], { token: ['x'] }]) {
      const res = await call(null, 'POST', path, body);
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'VALIDATION_ERROR');
    }
    assert.equal((await call(null, 'POST', path, { token: 'x'.repeat(10_000) })).status, 413);
    assert.equal((await app.request(path)).status, 401);
  }
});

test('the token is only in the link: not in the database, the audit log or the server’s output', opts, async () => {
  const { fileId } = await driveWithFile();
  const lines: string[] = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  for (const key of ['log', 'warn', 'error'] as const) console[key] = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  let made: Awaited<ReturnType<typeof makeLink>>;
  try {
    made = await makeLink(fx.people.member, fileId);
    await open(made.token);
    await (await fetchBytes(made.token)).arrayBuffer();
    await call(fx.people.member, 'POST', `/api/drive-files/${fileId}/links/${made.id}/copy`);
  } finally { Object.assign(console, originals); }
  assert.ok(!lines.join('\n').includes(made.token));
  const { rows: [row] } = await fx.client.query('SELECT l.*, row_to_json(l)::text AS text FROM drive_file_links l WHERE id = $1', [made.id]);
  assert.ok(!row.text.includes(made.token));
  assert.equal(row.token_hash, createHash('sha256').update(made.token).digest('hex'));
  await assertGone(row.token_hash, 'the hash is not a token');
  await assertGone(row.token_encrypted, 'nor is the encrypted token');
  const { rows: audit } = await fx.client.query('SELECT row_to_json(a)::text AS text FROM audit_log a WHERE org_id = $1', [fx.orgId]);
  assert.ok(!audit.some((entry) => entry.text.includes(made.token) || entry.text.includes(row.token_hash)));
  await call(fx.people.member, 'DELETE', `/api/drive-files/${fileId}/links/${made.id}`);
  assert.equal((await fx.client.query('SELECT token_encrypted FROM drive_file_links WHERE id = $1', [made.id])).rows[0].token_encrypted, null);
});

test('records: made, copied again, turned off and each download, the last by someone with a link; no address is kept', opts, async () => {
  const { fileId } = await driveWithFile();
  const { id, token, path } = await makeLink(fx.people.member, fileId);
  const copied = await call(fx.people.member2, 'POST', `/api/drive-files/${fileId}/links/${id}/copy`);
  assert.equal(copied.body.path, path);
  const headers = { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.77', 'user-agent': 'made-up-agent' };
  for (let i = 0; i < 2; i += 1) await (await app.request('/api/file-links/download', { method: 'POST', headers, body: JSON.stringify({ token }) })).arrayBuffer();
  await call(fx.people.member2, 'DELETE', `/api/drive-files/${fileId}/links/${id}`);
  await call(fx.people.member2, 'DELETE', `/api/drive-files/${fileId}/links/${id}`);
  const { rows } = await fx.client.query(`SELECT action, actor_type, actor_id, metadata, row_to_json(a)::text AS text FROM audit_log a
    WHERE org_id = $1 AND entity_type = 'drive_file' AND entity_id = $2 AND action LIKE 'drive_file.link%' ORDER BY created_at, id`, [fx.orgId, fileId]);
  assert.deepEqual(rows.map((r) => [r.action, r.actor_type, r.actor_id]), [
    ['drive_file.link_made', 'user', fx.people.member], ['drive_file.link_copied', 'user', fx.people.member2],
    ['drive_file.link_download', 'someone_with_a_link', id], ['drive_file.link_download', 'someone_with_a_link', id],
    ['drive_file.link_turned_off', 'user', fx.people.member2],
  ]);
  for (const row of rows) {
    assert.equal(row.metadata.link_id, id);
    assert.ok(!/203\.0\.113|made-up-agent/.test(row.text));
  }
  const { rows: [link] } = await fx.client.query('SELECT download_count, last_downloaded_at, row_to_json(l)::text AS text FROM drive_file_links l WHERE id = $1', [id]);
  assert.equal(link.download_count, 2);
  assert.ok(link.last_downloaded_at);
  assert.ok(!/203\.0\.113/.test(link.text));
  // The audit log names that actor.
  const log = await call(fx.people.owner, 'GET', `/api/audit?entity_type=drive_file&entity_id=${fileId}&actor_type=someone_with_a_link`);
  assert.equal(log.body.length, 2);
});

test('a link is not a role: no signed-in route takes its token', opts, async () => {
  const { fileId } = await driveWithFile();
  const { token } = await makeLink(fx.people.member, fileId);
  const { rows: [f] } = await fx.client.query('SELECT current_file_id FROM drive_files WHERE id = $1', [fileId]);
  for (const path of [`/api/drive-files/${fileId}`, `/api/drive-files/${fileId}/content`, `/api/drive-files/${fileId}/links`, `/api/files/${f.current_file_id}`, '/api/file-links', '/api/audit']) {
    for (const headers of [{ Authorization: `Bearer ${token}` }, { 'x-file-link': token }] as Array<Record<string, string>>) {
      assert.equal((await app.request(`${path}?token=${token}`, { headers })).status, 401, path);
    }
  }
  // And a session adds nothing on the open routes: another workspace's person gets what anyone gets.
  const res = await app.request('/api/file-links/open', { method: 'POST', headers: { ...auth(fx.people.outsider), 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(await res.json() as object).sort(), ['expires_at', 'file_name', 'size_bytes', 'workspace_name']);
});

test('Links outside: owners and admins see every live link and end any; a file they can’t open has no name', opts, async () => {
  await fx.client.query('DELETE FROM drive_file_links WHERE org_id = $1', [fx.orgId]);
  const hidden = await driveWithFile('secret-name.txt');
  const shown = await upload(fx.people.member, `?drive_id=${fx.workspaceDriveId}`, 'open-name.txt', ONE);
  const a = await makeLink(fx.people.member, hidden.fileId);
  const b = await makeLink(fx.people.member, shown.id);
  const off = await makeLink(fx.people.member, shown.id);
  await call(fx.people.member, 'DELETE', `/api/drive-files/${shown.id}/links/${off.id}`);

  for (const [who, status] of [[fx.people.member, 403], [fx.people.guest, 403], [viewer, 403], [null, 401]] as const) {
    assert.equal((await call(who, 'GET', '/api/file-links')).status, status);
    assert.equal((await call(who, 'PATCH', '/api/file-links', { enabled: false })).status, status);
    assert.equal((await call(who, 'DELETE', `/api/file-links/${b.id}`)).status, status);
  }
  await fx.client.query(`UPDATE org_members SET role = 'owner' WHERE user_id = $1`, [fx.people.outsider]);
  assert.deepEqual((await call(fx.people.outsider, 'GET', '/api/file-links')).body.links, []);
  assert.equal((await call(fx.people.outsider, 'DELETE', `/api/file-links/${b.id}`)).status, 404);
  assert.equal((await call(fx.people.outsider, 'PATCH', '/api/file-links', { enabled: false })).status, 200);
  await assertWorks(b.token);

  for (const userId of [fx.people.owner, fx.people.admin]) {
    const res = await call(userId, 'GET', '/api/file-links');
    assert.equal(res.status, 200);
    assert.equal(res.body.enabled, true, 'on by default');
    assert.deepEqual(res.body.links.map((l: any) => [l.id, l.file_name, l.file_id, l.works]), [[b.id, 'open-name.txt', shown.id, true], [a.id, null, null, true]]);
    assert.ok(!/secret-name|Shared drive name|\/f\/link|token/.test(JSON.stringify(res.body)));
  }
  assert.equal((await call(fx.people.owner, 'PATCH', '/api/file-links', { enabled: 'no' })).status, 400);
  assert.equal((await call(fx.people.owner, 'PATCH', '/api/file-links', {})).status, 400);
  assert.equal((await call(fx.people.admin, 'DELETE', `/api/file-links/${a.id}`)).status, 200);
  await assertGone(a.token, 'turned off in Settings');

  // The switch stops them all and starts them again.
  await call(fx.people.owner, 'PATCH', '/api/file-links', { enabled: false });
  await assertGone(b.token, 'all off');
  await call(fx.people.owner, 'PATCH', '/api/file-links', { enabled: true });
  await call(fx.people.owner, 'PATCH', '/api/file-links', { enabled: true });
  await assertWorks(b.token);
  const { rows } = await fx.client.query(`SELECT action FROM audit_log WHERE org_id = $1 AND entity_type = 'org' AND action LIKE 'org.file_links%' ORDER BY created_at DESC, id LIMIT 2`, [fx.orgId]);
  assert.deepEqual(rows.map((r) => r.action), ['org.file_links_on', 'org.file_links_off']);
});

test('Links outside is read a page at a time, newest first, each link once', opts, async () => {
  await fx.client.query('DELETE FROM drive_file_links WHERE org_id = $1', [fx.orgId]);
  const { fileId } = await driveWithFile();
  const { rows: [f] } = await fx.client.query('SELECT current_file_id FROM drive_files WHERE id = $1', [fileId]);
  await fx.client.query(`INSERT INTO drive_file_links (id, org_id, drive_file_id, file_id, token_hash, created_by, created_at, expires_at)
    SELECT gen_random_uuid()::text, $1, $2, $3, encode(sha256(($4 || n)::bytea), 'hex'), $5, now(), now() + interval '7 days' FROM generate_series(1, 120) n`,
  [fx.orgId, fileId, f.current_file_id, randomUUID(), fx.people.member]);
  const seen: string[] = [];
  let next: string | null = '';
  while (next !== null) {
    const res = await call(fx.people.owner, 'GET', `/api/file-links${next ? `?after=${encodeURIComponent(next)}` : ''}`);
    assert.equal(res.status, 200);
    assert.ok(res.body.links.length <= 50);
    seen.push(...res.body.links.map((l: any) => l.id));
    next = res.body.next;
  }
  assert.equal(seen.length, 120);
  assert.equal(new Set(seen).size, 120);
  assert.equal((await call(fx.people.owner, 'GET', '/api/file-links?after=nonsense')).status, 400);
});

test('outsiders have their own few parallel downloads, and never use a member’s', opts, async () => {
  const { fileId } = await driveWithFile();
  const { token } = await makeLink(fx.people.member, fileId);
  assert.ok(MAX_PUBLIC_FILE_DOWNLOADS < 16);
  const held: Array<() => void> = [];
  try {
    for (let i = 0; i < MAX_PUBLIC_FILE_DOWNLOADS; i += 1) held.push(takePublicFileDownloadSlot(`a${i}`)!);
    const busy = await fetchBytes(token);
    assert.equal(busy.status, 503);
    assert.equal((await busy.json() as any).code, 'BUSY');
    assert.ok(busy.headers.get('retry-after'));
    assert.equal((await app.request(`/api/drive-files/${fileId}/content`, { headers: auth(fx.people.member) })).status, 200);
  } finally { for (const release of held) release(); }
  // One address holds only part of them.
  const mine = Array.from({ length: MAX_PUBLIC_FILE_DOWNLOADS_PER_ADDRESS }, () => takePublicFileDownloadSlot('same'));
  assert.ok(mine.every(Boolean));
  assert.equal(takePublicFileDownloadSlot('same'), null);
  const other = takePublicFileDownloadSlot('other');
  assert.ok(other);
  for (const release of [...mine, other]) release!();
  // A member's full house doesn't stop an outsider either.
  const members: Array<() => void> = [];
  for (const person of ['one', 'two', 'three']) {
    for (let slot = takeDriveDownloadSlot(person); slot; slot = takeDriveDownloadSlot(person)) members.push(slot);
  }
  try { await assertWorks(token); } finally { for (const release of members) release(); }
  // Every slot was given back.
  for (let i = 0; i < MAX_PUBLIC_FILE_DOWNLOADS * 2; i += 1) await assertWorks(token);
});

test('limits per address and per link', opts, async () => {
  const { fileId } = await driveWithFile();
  const a = await makeLink(fx.people.member, fileId);
  const b = await makeLink(fx.people.member, fileId);
  const perLink = buildApp(createFileLinkRateLimits({ addressLimit: 1000, linkLimit: 2 }));
  for (let i = 0; i < 2; i += 1) { const res = await fetchBytes(a.token, perLink); assert.equal(res.status, 200); await res.arrayBuffer(); }
  const limited = await fetchBytes(a.token, perLink);
  assert.equal(limited.status, 429);
  assert.equal((await limited.json() as any).code, 'RATE_LIMITED');
  assert.ok(limited.headers.get('retry-after'));
  const free = await fetchBytes(b.token, perLink);
  assert.equal(free.status, 200, 'another link is not held up');
  await free.arrayBuffer();
  const perAddress = buildApp(createFileLinkRateLimits({ addressLimit: 3, linkLimit: 1000 }));
  const statuses: number[] = [];
  for (let i = 0; i < 4; i += 1) statuses.push((await fetchBytes('D'.repeat(43), perAddress)).status);
  assert.deepEqual(statuses, [404, 404, 404, 429]);
});

test('a download racing the switch-off: it was counted before, or refused after', opts, async () => {
  const { fileId } = await driveWithFile();
  for (let round = 0; round < 5; round += 1) {
    const { id, token } = await makeLink(fx.people.member, fileId);
    const [got] = await Promise.all([fetchBytes(token), call(fx.people.member, 'DELETE', `/api/drive-files/${fileId}/links/${id}`)]);
    await got.arrayBuffer();
    const { rows: [row] } = await fx.client.query('SELECT download_count FROM drive_file_links WHERE id = $1', [id]);
    assert.equal(row.download_count, got.status === 200 ? 1 : 0, `answered ${got.status}`);
    await assertGone(token, 'after');
  }
});

test('the database keeps a link to its own file’s version, its workspace and an end within 90 days', opts, async () => {
  const a = await driveWithFile('a.txt');
  const b = await driveWithFile('b.txt');
  const version = async (id: string) => (await fx.client.query('SELECT current_file_id FROM drive_files WHERE id = $1', [id])).rows[0].current_file_id;
  const insert = (fileId: string, versionId: string, by: string, days: number) => fx.client.query(
    `INSERT INTO drive_file_links (id, org_id, drive_file_id, file_id, token_hash, created_by, expires_at) VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7))`,
    [randomUUID(), fx.orgId, fileId, versionId, createHash('sha256').update(randomUUID()).digest('hex'), by, days]);
  await insert(a.fileId, await version(a.fileId), fx.people.member, 90);
  await assert.rejects(insert(a.fileId, await version(b.fileId), fx.people.member, 7), /not a version/);
  await assert.rejects(insert(a.fileId, await version(a.fileId), fx.people.outsider, 7), /not in workspace/);
  await assert.rejects(insert(a.fileId, await version(a.fileId), fx.people.member, 91), /expires_check/);
});

// ---------------------------------------------------------------------------
// The right to share, asked under the locks

/** Runs `request` while another session holds `userId`'s membership row with `change` made, commits once the request waits for it, and answers. */
async function whileChanging<T>(userId: string, change: string, request: () => Promise<T>): Promise<T> {
  const { default: pg } = await import('pg');
  const other = new pg.Client({ connectionString: url });
  await other.connect();
  try {
    await other.query('BEGIN');
    const { rows: [{ pid }] } = await other.query('SELECT pg_backend_pid() AS pid');
    await other.query(`UPDATE org_members SET ${change} WHERE org_id = $1 AND user_id = $2`, [fx.orgId, userId]);
    const answer = request();
    let waits = false;
    for (let i = 0; i < 100 && !waits; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      waits = (await fx.client.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).rowCount! > 0;
    }
    await other.query('COMMIT');
    const got = await answer;
    assert.ok(waits, 'the request waited for the membership change');
    return got;
  } finally { await other.end(); }
}

test('making, copying and turning off wait for a change of the person’s membership, then ask again', opts, async () => {
  const { driveId, fileId } = await driveWithFile();
  const { id } = await makeLink(fx.people.member, fileId);
  const base = `/api/drive-files/${fileId}/links`;
  for (const [change, undo] of [[`role = 'guest'`, `role = 'member'`], ['is_active = false', 'is_active = true']]) {
    for (const [method, path, body] of [['POST', base, { days: 7, version: 1 }], ['POST', `${base}/${id}/copy`, undefined], ['DELETE', `${base}/${id}`, undefined]] as const) {
      const person = await fx.addPerson();
      await fx.addDriveMember(driveId, { user: person }, 'edit');
      await signIn(person);
      const res = await whileChanging(person, change!, () => call(person, method, path, body));
      assert.ok(res.status === 403 || res.status === 404, `${change}: ${method} ${path} answered ${res.status}`);
      await fx.client.query(`UPDATE org_members SET ${undo} WHERE user_id = $1`, [person]);
    }
  }
  assert.equal((await fx.client.query('SELECT count(*)::int AS n FROM drive_file_links WHERE drive_file_id = $1 AND turned_off_at IS NULL', [fileId])).rows[0].n, 1);
});

// ---------------------------------------------------------------------------
// Someone who becomes a guest

async function shareAndLose(leave: (userId: string) => Promise<{ status: number; body: any }>, reason: string) {
  const { driveId, fileId } = await driveWithFile();
  const maker = await fx.addPerson();
  await fx.addDriveMember(driveId, { user: maker }, 'edit');
  await signIn(maker);
  const theirs = await makeLink(maker, fileId);
  const other = await makeLink(fx.people.member, fileId);
  await assertWorks(theirs.token);
  const left = await leave(maker);
  assert.equal(left.status, 200, JSON.stringify(left.body));
  await assertGone(theirs.token, reason);
  await assertWorks(other.token);
  const { rows: [row] } = await fx.client.query('SELECT turned_off_at, turned_off_by, token_encrypted FROM drive_file_links WHERE id = $1', [theirs.id]);
  assert.ok(row.turned_off_at);
  assert.equal(row.turned_off_by, null);
  assert.equal(row.token_encrypted, null);
  const { rows: audit } = await fx.client.query(`SELECT actor_type, metadata FROM audit_log WHERE org_id = $1 AND entity_id = $2 AND action = 'drive_file.link_turned_off'`, [fx.orgId, fileId]);
  assert.deepEqual(audit, [{ actor_type: 'system', metadata: { link_id: theirs.id, reason, maker_id: maker } }]);
  // They come back, with the access they had: the link does not.
  await fx.client.query(`UPDATE org_members SET is_active = true, role = 'member' WHERE user_id = $1`, [maker]);
  await fx.addDriveMember(driveId, { user: maker }, 'edit');
  await assertGone(theirs.token, 'back again');
}

test('making someone a guest turns their links off for good', opts, () =>
  shareAndLose((id) => call(fx.people.owner, 'PATCH', `/api/members/${id}`, { role: 'guest' }), 'maker_became_guest'));

test('any other change of role leaves their links alone', opts, async () => {
  const { driveId, fileId } = await driveWithFile();
  const maker = await fx.addPerson({ role: 'admin' });
  await fx.addDriveMember(driveId, { user: maker }, 'edit');
  await signIn(maker);
  const { token } = await makeLink(maker, fileId);
  assert.equal((await call(fx.people.owner, 'PATCH', `/api/members/${maker}`, { role: 'member' })).status, 200);
  await assertWorks(token);
});

test('a restored or moved-back file’s links work again, and the answer says so', opts, async () => {
  const x = await driveWithFile();
  const plain = await call(fx.people.member, 'DELETE', `/api/drive-files/${x.fileId}`);
  assert.equal(plain.status, 200);
  assert.equal((await call(fx.people.member, 'POST', `/api/drive-files/${x.fileId}/restore`)).body.links_work_again, false, 'it has no links');
  const { token } = await makeLink(fx.people.member2, x.fileId);
  await call(fx.people.member, 'DELETE', `/api/drive-files/${x.fileId}`);
  const restored = await call(fx.people.member2, 'POST', `/api/drive-files/${x.fileId}/restore`);
  assert.equal(restored.status, 200);
  assert.equal(restored.body.links_work_again, true);
  await assertWorks(token);
  // To a drive its maker can't edit, and back.
  const to = await fx.insertDrive({ kind: 'private' });
  await fx.addDriveMember(to, { user: fx.people.member }, 'edit');
  assert.equal((await call(fx.people.member, 'PATCH', `/api/drive-files/${x.fileId}`, { drive_id: to })).body.links_work_again, false);
  assert.equal((await call(fx.people.member, 'PATCH', `/api/drive-files/${x.fileId}`, { drive_id: x.driveId })).body.links_work_again, true);
  await assertWorks(token);
  assert.equal((await call(fx.people.member, 'PATCH', `/api/drive-files/${x.fileId}`, { name: 'other.txt' })).body.links_work_again, false, 'they worked all along');
  await call(fx.people.admin, 'PATCH', '/api/file-links', { enabled: false });
  await call(fx.people.member, 'DELETE', `/api/drive-files/${x.fileId}`);
  assert.equal((await call(fx.people.member, 'POST', `/api/drive-files/${x.fileId}/restore`)).body.links_work_again, false, 'links are off');
});

// ---------------------------------------------------------------------------
// Upkeep, limits and the paused start

test('the cleanup clears the token of a link that ended, and deletes one that ended over 90 days ago', opts, async () => {
  const { fileId } = await driveWithFile();
  const make = async (set: string) => {
    const { id } = await makeLink(fx.people.member, fileId);
    await fx.client.query(`UPDATE drive_file_links SET ${set} WHERE id = $1`, [id]);
    return id;
  };
  const live = await make('download_count = 0');
  const ended = await make(`created_at = now() - interval '8 days', expires_at = now() - interval '1 day'`);
  const longEnded = await make(`created_at = now() - interval '98 days', expires_at = now() - interval '91 days'`);
  const longOff = await make(`created_at = now() - interval '100 days', expires_at = now() - interval '11 days', turned_off_at = now() - interval '91 days', token_encrypted = null`);
  const justOff = await make(`created_at = now() - interval '100 days', expires_at = now() - interval '11 days', turned_off_at = now() - interval '89 days', token_encrypted = null`);
  await sweepEndedFileLinks();
  const { rows } = await fx.client.query('SELECT id, token_encrypted IS NOT NULL AS kept FROM drive_file_links WHERE id = ANY($1::text[])', [[live, ended, longEnded, longOff, justOff]]);
  assert.deepEqual(new Map(rows.map((r) => [r.id, r.kept])), new Map([[live, true], [ended, false], [justOff, false]]));
});

test('a file whose bytes are gone, or over the size limit, is refused before a download is counted or a place is taken', opts, async () => {
  const { fileId } = await driveWithFile();
  const { token } = await makeLink(fx.people.member, fileId);
  const { rows: [f] } = await fx.client.query('SELECT f.id, f.storage_key FROM drive_files d JOIN files f ON f.id = d.current_file_id WHERE d.id = $1', [fileId]);
  const { rename, truncate } = await import('node:fs/promises');
  const path = localStorageKeyPath(localFileStore.rootDir, f.storage_key);
  const once = buildApp(createFileLinkRateLimits({ addressLimit: 1000, linkLimit: 1 }));
  await rename(path, `${path}.away`);
  const held = Array.from({ length: MAX_PUBLIC_FILE_DOWNLOADS }, (_, i) => takePublicFileDownloadSlot(`held${i}`)!);
  try {
    assert.equal((await fetchBytes(token, once)).status, 404, 'not 503: no place was asked for');
  } finally { for (const release of held) release(); }
  await rename(`${path}.away`, path);
  const got = await fetchBytes(token, once);
  assert.equal(got.status, 200, 'not 429: the refusal was not counted');
  await got.arrayBuffer();
  // One limit for both.
  await truncate(path, MAX_ATTACHMENT_BYTES + 1);
  await fx.client.query('UPDATE files SET size_bytes = $2 WHERE id = $1', [f.id, MAX_ATTACHMENT_BYTES + 1]);
  await assertGone(token, 'too large');
});

test('a paused start refuses open and download', opts, async () => {
  const { fileId } = await driveWithFile();
  const { token } = await makeLink(fx.people.member, fileId);
  const paused = new Hono();
  paused.route('/api/file-links', createPublicFileLinkRoutes(createFileLinkRateLimits({ addressLimit: 1000, linkLimit: 1000 })));
  installRequestGate(paused, { isPublic: isPublicApiRequest, authenticate: authenticateWebRequest, 
    refuse: (method, path) => (isRefusedWhilePaused(method, path) ? { ...PAUSED_ERROR, status: 503 } : null) });
  _setPausedStartForTest(true);
  try {
    for (const what of ['open', 'download']) {
      const res = await paused.request(`/api/file-links/${what}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
      assert.equal(res.status, 503, what);
      assert.equal((await res.json() as any).code, 'PAUSED');
    }
  } finally { _setPausedStartForTest(false); }
  const got = await fetchBytes(token, paused);
  assert.equal(got.status, 200);
  await got.arrayBuffer();
});

test('after the ENCRYPTION_KEY changed a link still works and can’t be copied', opts, async () => {
  const { fileId } = await driveWithFile();
  const { id, token } = await makeLink(fx.people.member, fileId);
  const { env } = await import('../src/lib/env.js');
  const key = env.ENCRYPTION_KEY;
  env.ENCRYPTION_KEY = 'another-key-'.repeat(4);
  let copied: Awaited<ReturnType<typeof call>>;
  try {
    copied = await call(fx.people.member, 'POST', `/api/drive-files/${fileId}/links/${id}/copy`);
    await assertWorks(token);
  } finally { env.ENCRYPTION_KEY = key; }
  assert.equal(copied.status, 409);
  assert.equal(copied.body.code, 'LINK_NOT_READABLE');
});

test('capabilities say whether links outside are on', opts, async () => {
  assert.equal((await call(fx.people.member, 'GET', '/api/drive-files/capabilities')).body.links_outside, true);
  await call(fx.people.admin, 'PATCH', '/api/file-links', { enabled: false });
  assert.equal((await call(fx.people.member, 'GET', '/api/drive-files/capabilities')).body.links_outside, false);
});

test('Links outside says a file is in the trash only to someone who edits its drive', opts, async () => {
  await fx.client.query('DELETE FROM drive_file_links WHERE org_id = $1', [fx.orgId]);
  const { driveId, fileId } = await driveWithFile('binned.txt');
  await fx.addDriveMember(driveId, { user: fx.people.admin }, 'edit');
  await makeLink(fx.people.member, fileId);
  assert.equal((await call(fx.people.admin, 'GET', '/api/file-links')).body.links[0].in_trash, false);
  await call(fx.people.member, 'DELETE', `/api/drive-files/${fileId}`);
  for (const [who, inTrash] of [[fx.people.admin, true], [fx.people.owner, false]] as const) {
    const res = await call(who, 'GET', '/api/file-links');
    assert.deepEqual(res.body.links.map((l: any) => [l.file_name, l.file_id, l.works, l.in_trash]), [[null, null, false, inTrash]]);
    assert.ok(!JSON.stringify(res.body).includes('binned'));
  }
});

test('the audit log reads “Someone with a link” for a download through one', opts, async () => {
  const { fileId } = await driveWithFile();
  const { token } = await makeLink(fx.people.member, fileId);
  await (await fetchBytes(token)).arrayBuffer();
  const { body } = await call(fx.people.owner, 'GET', `/api/audit?entity_type=drive_file&entity_id=${fileId}`);
  assert.equal(body.find((e: any) => e.action === 'drive_file.link_download').actor_name, 'Someone with a link');
  assert.ok(!('actor_name' in body.find((e: any) => e.action === 'drive_file.link_made')));
});
