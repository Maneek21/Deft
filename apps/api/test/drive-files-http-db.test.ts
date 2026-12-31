/**
 * Files in drives (spec 5.5, upgrade 0.3.0-preview.160) over HTTP, with the
 * real auth middleware and sessions: /api/drive-files and the legacy
 * GET /api/files/:id.
 *
 * Access is the drive's role (lib/drive-files.ts):
 * - a member of an open drive, and a person granted a private drive, list
 *   and download; edit uploads, renames, moves, trashes and restores; full
 *   deletes for good;
 * - someone who can't open the drive gets the answer a missing file gets
 *   (404), and so does everyone for a frozen drive's files;
 * - a guest gets nothing through an open drive; a guest granted a drive sees
 *   its files, but never their versions or an older version's bytes;
 * - an owner or admin who only sees a private drive listed can't open its
 *   files.
 * Also: the size limit and the storage limit refuse before anything is
 * stored, executables are refused, HTML is stored download-only, the version
 * history keeps every version, the legacy route never serves a drive file,
 * a version's files row can't be one a message holds (the upgrade's
 * trigger), and switched off everything but /capabilities is a 404.
 * A video or audio file is loaded for playing through the same download, so
 * for the same people.
 * Drive Home (upgrade 0.3.0-preview.163): stars and the recent list show
 * only files the caller can view now, and a file deleted for good takes its
 * stars with it.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/drive-files-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb, db } from '../src/lib/db.js';
import { driveFileDisk } from '../src/lib/drive-file-store.js';
import { discardUnrecordedFile, purgeExpiredDriveFileTrash } from '../src/lib/drive-files.js';
import { localFileStore } from '../src/lib/file-store.js';
import { createMcpDriveUploadService } from '../src/lib/mcp-drive-upload.js';
import { issueEmployeeToken, resolveMcpPrincipal } from '../src/lib/mcp-token.js';
import { _setPausedStartForTest } from '../src/lib/paused-start.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { DEFAULT_WORKSPACE_LIMITS, _setVolumeStatsForTest, _setWorkspaceLimitsForTest } from '../src/lib/workspace-limits.js';
import { exportWorkspace } from '../src/lib/workspace-export/export.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { abandonedByReader, driveFileRoutes, failureKind } from '../src/routes/drive-files.js';
import { fileServingRoutes, uploadRoutes } from '../src/routes/upload.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
const TEXT = Buffer.from('quarterly numbers\nline two\n', 'utf8');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');

let fx: DrivesFixture | undefined;
const tokens = new Map<string, string>();
let who: { owner: string; admin: string; member: string; member2: string; guest: string; outsider: string; viewer: string; full: string };

const app = new Hono();
app.use('/api/*', authMiddleware);
app.route('/api/drive-files', driveFileRoutes);
app.route('/api/files', fileServingRoutes);
app.route('/api/upload', uploadRoutes);

before(async () => {
  if (!url) return;
  fx = await setupDrivesFixture('drive-files');
  who = {
    owner: fx.people.owner, admin: fx.people.admin, member: fx.people.member, member2: fx.people.member2,
    guest: fx.people.guest, outsider: fx.people.outsider, viewer: await fx.addPerson(), full: await fx.addPerson(),
  };
  for (const userId of Object.values(who)) {
    const orgId = userId === who.outsider ? fx.otherOrgId : fx.orgId;
    tokens.set(userId, (await createWebSession({ id: userId, email: `${userId}@drive-files.test`, org_id: orgId })).accessToken);
  }
});

after(async () => {
  _setWorkspaceLimitsForTest(undefined);
  _setVolumeStatsForTest(null);
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    const { rows } = await fx.client.query('SELECT storage_key FROM files WHERE org_id = ANY($1::text[])', [orgs]);
    for (const row of rows) await localFileStore.delete(row.storage_key as string).catch(() => undefined);
    for (const table of ['drive_file_favorites', 'drive_file_versions', 'drive_files', 'attachment_derivatives', 'files', 'messages', 'web_sessions']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]);
    }
    await fx.teardown();
  }
  await closeDb();
});

const auth = (userId: string) => ({ Authorization: `Bearer ${tokens.get(userId)}` });

async function call(userId: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = auth(userId);
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(`/api/drive-files${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** A raw upload: POST /api/drive-files?… or /:id/versions, the name in X-Deft-File-Name, Content-Length set. */
async function send(userId: string, path: string, name: string, bytes: Buffer, type: string, length = bytes.byteLength) {
  const res = await app.request(`/api/drive-files${path}`, {
    method: 'POST',
    headers: { ...auth(userId), 'Content-Type': type, 'Content-Length': String(length), 'X-Deft-File-Name': encodeURIComponent(name) },
    body: bytes,
  });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

const upload = (userId: string, driveId: string, name: string, bytes: Buffer = TEXT, type = 'text/plain', folderId?: string) =>
  send(userId, `?drive_id=${driveId}${folderId ? `&folder_id=${folderId}` : ''}`, name, bytes, type);

async function uploaded(userId: string, driveId: string, name: string, bytes?: Buffer, type?: string): Promise<any> {
  const res = await upload(userId, driveId, name, bytes, type);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.file;
}

async function download(userId: string, fileId: string, version?: string): Promise<Response> {
  return app.request(`/api/drive-files/${fileId}/content${version ? `?version=${version}` : ''}`, { headers: auth(userId) });
}

/** A private drive: `member` edits, `viewer` views, `full` holds full. */
async function privateDrive(name = 'Files'): Promise<string> {
  const driveId = await fx!.insertDrive({ kind: 'private', name });
  await fx!.addDriveMember(driveId, { user: who.member }, 'edit');
  await fx!.addDriveMember(driveId, { user: who.viewer }, 'view');
  await fx!.addDriveMember(driveId, { user: who.full }, 'full');
  return driveId;
}

/**
 * Someone new in both workspaces: `person` signs in to this one, `inOther` (a key for `call`) to the other, where
 * they alone hold full access to a private drive holding one file. A fresh one each call, so tests don't share it.
 */
async function otherWorkspace(): Promise<{ person: string; inOther: string; fileId: string }> {
  const person = await fx!.addPerson();
  await fx!.client.query('INSERT INTO org_members (id, org_id, user_id, role) VALUES ($1, $2, $3, $4)', [randomUUID(), fx!.otherOrgId, person, 'member']);
  tokens.set(person, (await createWebSession({ id: person, email: `${person}@drive-files.test`, org_id: fx!.orgId })).accessToken);
  const inOther = `${person}@other`;
  tokens.set(inOther, (await createWebSession({ id: person, email: `${person}@drive-files.test`, org_id: fx!.otherOrgId })).accessToken);
  const driveId = randomUUID();
  await fx!.client.query('INSERT INTO drives (id, org_id, name, kind, created_by) VALUES ($1, $2, $3, $4, $5)', [driveId, fx!.otherOrgId, 'Elsewhere', 'private', person]);
  await fx!.addDriveMember(driveId, { user: person }, 'full');
  const file = await uploaded(inOther, driveId, 'elsewhere.txt');
  return { person, inOther, fileId: file.id };
}

const audits = async (entityId: string): Promise<string[]> => (await fx!.client.query(
  'SELECT action FROM audit_log WHERE org_id = $1 AND entity_id = $2 ORDER BY created_at, action', [fx!.orgId, entityId])).rows.map((row) => row.action as string);
/** The `purpose` of each download entry of a file, oldest first. */
const purposes = async (entityId: string): Promise<string[]> => (await fx!.client.query(
  `SELECT metadata->>'purpose' AS purpose FROM audit_log WHERE org_id = $1 AND entity_id = $2 AND action = 'drive_file.download'
    ORDER BY created_at, id`, [fx!.orgId, entityId])).rows.map((row) => row.purpose as string);

test('a member uploads into an open drive, lists, previews and downloads it; everything is audited', { skip: !url && SKIP }, async () => {
  const file = await uploaded(who.member, fx!.workspaceDriveId, 'notes.txt');
  assert.equal(file.name, 'notes.txt');
  assert.equal(file.size_bytes, TEXT.byteLength);
  assert.equal(file.version_count, 1);
  assert.equal(file.created_by, who.member);
  assert.equal(file.download_only, false);
  assert.equal(file.preview, 'text');

  const list = await call(who.member2, 'GET', `?drive_id=${fx!.workspaceDriveId}`);
  assert.equal(list.status, 200);
  assert.ok(list.body.files.some((row: any) => row.id === file.id));

  const preview = await call(who.member2, 'GET', `/${file.id}/preview`);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.text, TEXT.toString('utf8'));

  const res = await download(who.member2, file.id);
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), TEXT);
  assert.match(res.headers.get('content-disposition') ?? '', /^attachment; filename="notes\.txt"/);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');

  // The text preview and the download are both audited as downloads; the entry says which was a preview.
  assert.deepEqual(await audits(file.id), ['drive_file.upload', 'drive_file.download', 'drive_file.download']);
  assert.deepEqual(await purposes(file.id), ['preview', 'download']);
  // The file page's image preview reads /content with purpose=preview; anything else is a download.
  await (await app.request(`/api/drive-files/${file.id}/content?purpose=preview`, { headers: auth(who.member2) })).arrayBuffer();
  await (await app.request(`/api/drive-files/${file.id}/content?purpose=anything`, { headers: auth(who.member2) })).arrayBuffer();
  assert.deepEqual(await purposes(file.id), ['preview', 'download', 'preview', 'download']);

  // Also while the workspace is paused: files can still be read then, and who did stays on record.
  _setPausedStartForTest(true);
  try {
    assert.equal((await call(who.member2, 'GET', `/${file.id}/preview`)).status, 200);
    assert.deepEqual(Buffer.from(await (await download(who.member2, file.id)).arrayBuffer()), TEXT);
  } finally {
    _setPausedStartForTest(false);
  }
  assert.deepEqual(await purposes(file.id), ['preview', 'download', 'preview', 'download', 'preview', 'download']);
});

/** What console.error printed while `run` ran. */
async function errorsLogged(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    await run();
  } finally {
    console.error = original;
  }
  return lines;
}

// Evidence run 47856712212 (#708): the API logged two 500s during the image previews that no
// page saw. The file page cancels its image preview's fetch when it unmounts (and React's
// development mode mounts it twice), and the cancelled read was answered as a server error.
test('a download the reader gives up on is not a server error: nothing is logged and nothing is audited', { skip: !url && SKIP }, async () => {
  const image = await uploaded(who.member, fx!.workspaceDriveId, 'abandoned.png', PNG, 'image/png');
  const gone = new AbortController();
  gone.abort();
  let status = 0;
  const logged = await errorsLogged(async () => {
    const res = await app.request(`/api/drive-files/${image.id}/content?purpose=preview`, { headers: auth(who.member), signal: gone.signal });
    status = res.status;
    await res.body?.cancel();
  });
  assert.ok(status < 500, `an abandoned read answers below 500 (got ${status})`);
  assert.deepEqual(logged, []);
  assert.deepEqual(await purposes(image.id), [], 'nothing was read, so nothing is audited');
  // The same request, still wanted, is served.
  const res = await app.request(`/api/drive-files/${image.id}/content?purpose=preview`, { headers: auth(who.member) });
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
});

test('a request for the headers alone answers those of the download, and holds no place', { skip: !url && SKIP }, async () => {
  const file = await uploaded(who.member, await privateDrive('Headers'), 'plan.txt');
  const path = `/api/drive-files/${file.id}/content`;
  const head = (headers: Record<string, string>) => app.request(path, { method: 'HEAD', headers });
  const full = await download(who.viewer, file.id);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), TEXT);
  for (let i = 0; i < 20; i += 1) {
    const res = await head(auth(who.member));
    assert.equal(res.status, 200, `request ${i + 1}`);
    assert.equal(res.body, null);
    assert.deepEqual([...res.headers], [...full.headers]);
  }
  for (const person of [who.viewer, who.member]) {
    const res = await download(person, file.id);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), TEXT);
  }
  for (const person of [who.member2, who.guest, who.outsider]) assert.equal((await head(auth(person))).status, 404);
  assert.equal((await head({})).status, 401);
});

test('one person at the limit of open downloads waits; somebody else still downloads', { skip: !url && SKIP }, async () => {
  const file = await uploaded(who.member, await privateDrive('Shared fairly'), 'plan.txt');
  const start = async () => {
    const res = await download(who.viewer, file.id);
    assert.equal(res.status, 200);
    return res;
  };
  const refused = async () => {
    const res = await download(who.viewer, file.id);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('Retry-After'), '1');
    assert.deepEqual(await res.json(), { error: 'The file is busy. Try again in a moment.', code: 'FILE_BUSY' });
  };
  const open: Response[] = [];
  try {
    for (let i = 0; i < 8; i += 1) open.push(await start());
    await refused();
    const other = await download(who.member, file.id);
    assert.equal(other.status, 200);
    assert.deepEqual(Buffer.from(await other.arrayBuffer()), TEXT);
    // Read to the end, then cancelled: each gives one place back.
    for (const end of [(res: Response) => res.arrayBuffer(), (res: Response) => res.body!.cancel()]) {
      await end(open.shift()!);
      open.push(await start());
      await refused();
    }
    // A file that is not there takes no place for longer than its answer.
    await open.shift()!.body!.cancel();
    for (let i = 0; i < 3; i += 1) assert.equal((await download(who.viewer, randomUUID())).status, 404);
    open.push(await start());
  } finally {
    for (const res of open) await res.body!.cancel().catch(() => undefined);
  }
  const all = await Promise.all(Array.from({ length: 8 }, start));
  for (const res of all) await res.arrayBuffer();
});

test('only the reader leaving is a closed request; any other error is a 500 even after the reader left', () => {
  const left = new AbortController();
  left.abort();
  assert.equal(abandonedByReader(left.signal, left.signal.reason), true);
  assert.equal(abandonedByReader(left.signal, new DOMException('stopped', 'AbortError')), true);
  assert.equal(abandonedByReader(left.signal, Object.assign(new Error('read failed'), { code: 'EIO' })), false);
  assert.equal(abandonedByReader(left.signal, new DOMException('The operation timed out.', 'TimeoutError')), false);
  assert.equal(abandonedByReader(new AbortController().signal, new DOMException('stopped', 'AbortError')), false);
});

test('an error that throws while it is classified is a 500, never an escape from the handler', () => {
  const signal = new AbortController().signal;
  const throwingCode = new Error('x');
  Object.defineProperty(throwingCode, 'code', { get() { throw new Error('hostile code'); } });
  const throwingCause = { get code() { return undefined; }, get cause() { throw new Error('hostile cause'); } };
  const proxy = new Proxy({}, { getPrototypeOf() { throw new Error('hostile prototype'); }, get() { throw new Error('hostile get'); } });
  assert.equal(failureKind(signal, throwingCode), 'internal');
  assert.equal(failureKind(signal, throwingCause), 'internal');
  assert.equal(failureKind(signal, proxy), 'internal');
  // The ordinary answers are unchanged.
  assert.equal(failureKind(signal, Object.assign(new Error('locked'), { code: '55P03' })), 'busy');
  assert.equal(failureKind(signal, new Error('plain')), 'internal');
  const left = new AbortController();
  left.abort();
  assert.equal(failureKind(left.signal, left.signal.reason), 'closed');
});

test('a read that really fails is still a 500, logged by route, class and code', { skip: !url && SKIP }, async () => {
  const file = await uploaded(who.member, fx!.workspaceDriveId, 'unreadable.txt');
  const { rows } = await fx!.client.query(
    'SELECT f.id, f.storage_key FROM drive_files d JOIN files f ON f.id = d.current_file_id WHERE d.org_id = $1 AND d.id = $2', [fx!.orgId, file.id]);
  // The stored bytes can't be reached: the row's storage key is one the file store refuses
  // (a corrupt row), so the read throws a plain Error, not "missing".
  await fx!.client.query('UPDATE files SET storage_key = $2 WHERE id = $1', [rows[0].id, 'unreadable/../kickoff-notes.txt']);
  try {
    let status = 0;
    const logged = await errorsLogged(async () => {
      const res = await app.request(`/api/drive-files/${file.id}/content`, { headers: auth(who.member) });
      status = res.status;
      await res.body?.cancel();
    });
    assert.equal(status, 500, 'a failed read is a 500');
    assert.deepEqual(logged, ['[drive-files] a request failed: GET /api/drive-files/:id/content Error'],
      'the route and the class, never the message ("Invalid storage key") or a name');
  } finally {
    await fx!.client.query('UPDATE files SET storage_key = $2 WHERE id = $1', [rows[0].id, rows[0].storage_key]);
  }
});

test('an id that is not a file id is a 404 on every read, never a 500', { skip: !url && SKIP }, async () => {
  const file = await uploaded(who.member, fx!.workspaceDriveId, 'ids.txt');
  const logged = await errorsLogged(async () => {
    for (const id of ['not-a-uuid', '%00', 'x'.repeat(300), "1' OR '1'='1"]) {
      const encoded = encodeURIComponent(id);
      for (const path of [`/${encoded}`, `/${encoded}/versions`, `/${encoded}/preview`]) {
        const res = await call(who.member, 'GET', path);
        assert.equal(res.status, 404, `GET ${path}`);
      }
      const content = await app.request(`/api/drive-files/${encoded}/content`, { headers: auth(who.member) });
      assert.equal(content.status, 404, `GET /${encoded}/content`);
      await content.body?.cancel();
      const version = await app.request(`/api/drive-files/${file.id}/content?version=${encoded}`, { headers: auth(who.member) });
      assert.equal(version.status, 404, `GET /:id/content?version=${encoded}`);
      await version.body?.cancel();
    }
  });
  assert.deepEqual(logged, []);
});

test('an image downloads with its own type; PDF and HTML are attachments, HTML stored download-only; executables are refused', { skip: !url && SKIP }, async () => {
  const image = await uploaded(who.member, fx!.workspaceDriveId, 'pixel.png', PNG, 'image/png');
  assert.equal(image.preview, 'image');
  const res = await download(who.member, image.id);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.match(res.headers.get('content-disposition') ?? '', /^attachment;/);
  await res.body?.cancel();

  // A PDF downloads as itself, but only ever as an attachment, with nosniff: that is what keeps it out of the page.
  // Chromium ignores a sandbox CSP on a PDF it renders, so these two headers are the protection, not the CSP.
  const pdf = await uploaded(who.member, fx!.workspaceDriveId, 'brief.pdf', PDF, 'application/pdf');
  assert.equal(pdf.preview, 'none');
  for (const purpose of ['', '?purpose=preview']) {
    const doc = await app.request(`/api/drive-files/${pdf.id}/content${purpose}`, { headers: auth(who.member) });
    assert.equal(doc.status, 200);
    assert.match(doc.headers.get('content-disposition') ?? '', /^attachment; filename="brief\.pdf"/);
    assert.equal(doc.headers.get('x-content-type-options'), 'nosniff');
    assert.match(doc.headers.get('content-security-policy') ?? '', /sandbox/);
    await doc.body?.cancel();
  }

  const html = await uploaded(who.member, fx!.workspaceDriveId, 'page.html', Buffer.from('<html><script>alert(1)</script></html>'), 'text/html');
  assert.equal(html.download_only, true);
  assert.equal(html.preview, 'none');
  assert.equal(html.mime_type, 'application/octet-stream');
  const page = await download(who.member, html.id);
  assert.equal(page.headers.get('content-type'), 'application/octet-stream');
  assert.match(page.headers.get('content-disposition') ?? '', /^attachment;/);
  await page.body?.cancel();
  assert.equal((await call(who.member, 'GET', `/${html.id}/preview`)).status, 415);

  const exe = await upload(who.member, fx!.workspaceDriveId, 'tool.exe', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]), 'application/octet-stream');
  assert.equal(exe.status, 415, JSON.stringify(exe.body));
  assert.equal(exe.body.code, 'FILE_TYPE_REFUSED');
});

test('a disk that is full is said in the words of a chat upload', { skip: !url && SKIP }, async (t) => {
  const driveId = await privateDrive();
  t.mock.method(driveFileDisk, 'syncDirectory', async () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); });
  const form = new FormData();
  form.set('file', new File([TEXT], 'notes.txt', { type: 'text/plain' }));
  const chat = await app.request('/api/upload', { method: 'POST', headers: auth(who.member), body: form });
  const drive = await upload(who.member, driveId, 'notes.txt');
  assert.deepEqual([drive.status, drive.body.code], [413, 'WORKSPACE_STORAGE_FULL'], JSON.stringify(drive.body));
  assert.deepEqual(drive.body, await chat.json());
});

test('a file whose record is unsure because the connection broke keeps its bytes; after any other failure they go', { skip: !url && SKIP }, async (t) => {
  const driveId = await privateDrive();
  const deleted: string[] = [];
  const remove = localFileStore.delete.bind(localFileStore);
  t.mock.method(localFileStore, 'delete', async (key: string) => { deleted.push(key); await remove(key); });
  const sync = driveFileDisk.syncDirectory;
  let stored = 0;
  t.mock.method(driveFileDisk, 'syncDirectory', async (dir: string) => { stored += 1; await sync(dir); });
  let failure = new Error('stand-in');
  const broken = t.mock.method(db, 'transaction', async () => { throw failure; });
  const chat = async () => {
    const form = new FormData();
    form.set('file', new File([TEXT], 'notes.txt', { type: 'text/plain' }));
    return (await app.request('/api/upload', { method: 'POST', headers: auth(who.member), body: form })).status;
  };
  const drive = async () => (await upload(who.member, driveId, 'notes.txt')).status;
  const actor = { id: who.member.id, org_id: fx!.orgId };
  const service = createMcpDriveUploadService({ driveFilesEnabled: () => true, precheckUpload: async () => undefined, signingSecret: () => 'made-up-secret-of-32-characters-x' });
  const agent = async () => {
    const ticket = await service.prepare({ actor, mode: 'create', drive_id: driveId, name: 'notes.txt', mime_type: 'text/plain', size_bytes: Buffer.byteLength(TEXT) });
    await service.receive(ticket.upload_id, ticket.upload_token, Buffer.from(TEXT), 'text/plain');
    return service.finalize({ actor, upload_id: ticket.upload_id }).then(() => 201, (error) => { assert.equal(error, failure); return 500; });
  };
  for (const send of [drive, chat, agent]) {
    for (const [error, kept] of [
      [new Error('Failed query: commit', { cause: new Error('Connection terminated unexpectedly') }), true],
      [new Error('Failed query: commit', { cause: Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }) }), true],
      [new Error('Failed query: commit', { cause: Object.assign(new Error('write ECONNABORTED'), { code: 'ECONNABORTED' }) }), true],
      [new Error('Failed query: commit', { cause: new Error('Query read timeout') }), true],
      [new Error('Failed query: insert', { cause: Object.assign(new Error('stand-in'), { code: '23514' }) }), false],
    ] as const) {
      failure = error;
      deleted.length = stored = 0;
      assert.ok(await send() >= 500);
      assert.ok(stored > 0, 'the bytes were stored');
      assert.equal(deleted.length, kept ? 0 : 1, `${send.name}: ${String((error.cause as Error).message)}`);
    }
  }
  broken.mock.restore();
  assert.equal((await upload(who.member, driveId, 'notes.txt')).status, 201);
});

test('stored bytes stay while a record names them', { skip: !url && SKIP }, async () => {
  const driveId = await privateDrive();
  const [gone, kept] = [await uploaded(who.member, driveId, 'gone.txt'), await uploaded(who.member, driveId, 'kept.txt')];
  const keyOf = async (id: string) => (await fx!.client.query('SELECT f.storage_key FROM drive_files d JOIN files f ON f.id = d.current_file_id WHERE d.id = $1', [id])).rows[0].storage_key as string;
  const key = await keyOf(kept.id);
  // An upload that was recorded and still answered as failed.
  await discardUnrecordedFile(fx!.orgId, key);
  assert.ok(await localFileStore.stat(key));
  // Two records of the same bytes: deleting one for good leaves them for the other.
  await fx!.client.query('UPDATE files SET storage_key = $2 WHERE id = (SELECT current_file_id FROM drive_files WHERE id = $1)', [gone.id, key]);
  await call(who.member, 'DELETE', `/${gone.id}`);
  assert.equal((await call(who.full, 'DELETE', `/${gone.id}/permanent`)).status, 200);
  assert.equal(await (await download(who.member, kept.id)).text(), TEXT.toString());
  await call(who.member, 'DELETE', `/${kept.id}`);
  assert.equal((await call(who.full, 'DELETE', `/${kept.id}/permanent`)).status, 200);
  assert.equal(await localFileStore.stat(key), null, 'the last record takes them along');
  // The same for a file that was sent for a chat and is taken away again.
  const sentFile = async () => {
    const form = new FormData();
    form.set('file', new File([TEXT], 'draft.txt', { type: 'text/plain' }));
    return (await (await app.request('/api/upload', { method: 'POST', headers: auth(who.member), body: form })).json() as { id: string }).id;
  };
  const [one, two] = [await sentFile(), await sentFile()];
  const shared = (await fx!.client.query('SELECT storage_key FROM files WHERE id = $1', [two])).rows[0].storage_key as string;
  await fx!.client.query('UPDATE files SET storage_key = $2 WHERE id = $1', [one, shared]);
  for (const [id, left] of [[one, true], [two, false]] as const) {
    const res = await app.request(`/api/files/${id}`, { method: 'DELETE', headers: auth(who.member) });
    assert.deepEqual(await res.json(), { success: true, storage_cleanup: 'complete' });
    assert.equal(await localFileStore.stat(shared) !== null, left);
  }
});

test('size and storage limits refuse before anything is stored', { skip: !url && SKIP }, async () => {
  const before = (await fx!.client.query('SELECT count(*)::int AS n FROM files WHERE org_id = $1', [fx!.orgId])).rows[0].n as number;
  const tooBig = await send(who.member, `?drive_id=${fx!.workspaceDriveId}`, 'big.bin', Buffer.alloc(0), 'application/octet-stream', 50 * 1024 * 1024 + 1);
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.code, 'FILE_TOO_LARGE');

  const noLength = await app.request(`/api/drive-files?drive_id=${fx!.workspaceDriveId}`, {
    method: 'POST', headers: { ...auth(who.member), 'X-Deft-File-Name': 'x.txt', 'Content-Length': 'abc' }, body: TEXT,
  });
  assert.equal(noLength.status, 411);

  const short = await send(who.member, `?drive_id=${fx!.workspaceDriveId}`, 'short.txt', TEXT, 'text/plain', TEXT.byteLength + 10);
  assert.equal(short.status, 400, JSON.stringify(short.body));

  // A hosted cell whose volume is past 90%: refused as the workspace's storage.
  _setWorkspaceLimitsForTest(DEFAULT_WORKSPACE_LIMITS, () => undefined);
  _setVolumeStatsForTest(async () => ({ bsize: 4096, blocks: 1_000_000, bfree: 50_000, bavail: 50_000 }));
  try {
    const full = await upload(who.member, fx!.workspaceDriveId, 'late.txt');
    assert.equal(full.status, 413, JSON.stringify(full.body));
    assert.equal(full.body.code, 'WORKSPACE_STORAGE_FULL');
  } finally {
    _setWorkspaceLimitsForTest(null);
    _setVolumeStatsForTest(null);
  }
  const afterCount = (await fx!.client.query('SELECT count(*)::int AS n FROM files WHERE org_id = $1', [fx!.orgId])).rows[0].n as number;
  assert.equal(afterCount, before, 'no files row for a refused upload');
});

test('a private drive: non-members, the other workspace and an admin who only sees it listed get 404; a viewer can read but not write', { skip: !url && SKIP }, async () => {
  const driveId = await privateDrive();
  const file = await uploaded(who.member, driveId, 'plan.txt');

  for (const userId of [who.member2, who.outsider, who.admin, who.guest]) {
    assert.equal((await call(userId, 'GET', `?drive_id=${driveId}`)).status, 404, userId);
    assert.equal((await call(userId, 'GET', `/${file.id}`)).status, 404, userId);
    assert.equal((await call(userId, 'GET', `/${file.id}/preview`)).status, 404, userId);
    assert.equal((await download(userId, file.id)).status, 404, userId);
    assert.equal((await call(userId, 'PATCH', `/${file.id}`, { name: 'x.txt' })).status, 404, userId);
    assert.equal((await call(userId, 'DELETE', `/${file.id}`)).status, 404, userId);
    assert.equal((await upload(userId, driveId, 'sneak.txt')).status, 404, userId);
  }

  const details = await call(who.viewer, 'GET', `/${file.id}`);
  assert.equal(details.status, 200);
  assert.equal(details.body.role, 'view');
  assert.equal(details.body.can_edit, false);
  assert.equal(details.body.can_see_versions, false);
  const res = await download(who.viewer, file.id);
  assert.equal(res.status, 200);
  await res.body?.cancel();
  assert.equal((await call(who.viewer, 'GET', `/${file.id}/versions`)).status, 403);
  assert.equal((await upload(who.viewer, driveId, 'mine.txt')).status, 403);
  assert.equal((await call(who.viewer, 'PATCH', `/${file.id}`, { name: 'renamed.txt' })).status, 403);
  assert.equal((await call(who.viewer, 'DELETE', `/${file.id}`)).status, 403);
  assert.equal((await call(who.viewer, 'GET', `/trash?drive_id=${driveId}`)).status, 404);
});

test('a frozen drive gives nobody its files', { skip: !url && SKIP }, async () => {
  const driveId = await privateDrive('Frozen later');
  const file = await uploaded(who.member, driveId, 'old.txt');
  await fx!.client.query('UPDATE drives SET frozen_at = now() WHERE id = $1', [driveId]);
  for (const userId of [who.member, who.full, who.viewer, who.owner]) {
    assert.equal((await call(userId, 'GET', `?drive_id=${driveId}`)).status, 404, userId);
    assert.equal((await download(userId, file.id)).status, 404, userId);
  }
});

test('guests: nothing through an open drive; a granted drive shows its files but never their history', { skip: !url && SKIP }, async () => {
  const open = await uploaded(who.member, fx!.workspaceDriveId, 'open.txt');
  assert.equal((await call(who.guest, 'GET', `?drive_id=${fx!.workspaceDriveId}`)).status, 404);
  assert.equal((await call(who.guest, 'GET', `/${open.id}`)).status, 404);
  assert.equal((await download(who.guest, open.id)).status, 404);

  const driveId = await privateDrive('Shared with a guest');
  const file = await uploaded(who.member, driveId, 'brief.txt');
  const v2 = await send(who.member, `/${file.id}/versions`, 'ignored.txt', Buffer.from('second version\n'), 'text/plain');
  assert.equal(v2.status, 201, JSON.stringify(v2.body));
  const versions = await call(who.member, 'GET', `/${file.id}/versions`);
  assert.equal(versions.status, 200);
  const first = versions.body.versions.find((v: any) => v.version_number === 1);

  await fx!.addDriveMember(driveId, { user: who.guest }, 'edit');
  const list = await call(who.guest, 'GET', `?drive_id=${driveId}`);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.files.map((row: any) => row.id), [file.id]);
  const details = await call(who.guest, 'GET', `/${file.id}`);
  assert.equal(details.body.can_edit, true);
  assert.equal(details.body.can_see_versions, false);
  const current = await download(who.guest, file.id);
  assert.equal(current.status, 200);
  assert.equal(Buffer.from(await current.arrayBuffer()).toString('utf8'), 'second version\n');
  assert.equal((await call(who.guest, 'GET', `/${file.id}/versions`)).status, 403);
  assert.equal((await download(who.guest, file.id, first.id)).status, 404, 'an older version is never a guest’s');

  // A guest granted the drive through a chat sees it too; taking the chat away takes the files away.
  const viaChat = await privateDrive('Through the team chat');
  const chatFile = await uploaded(who.member, viaChat, 'chat.txt');
  await fx!.addDriveMember(viaChat, { space: fx!.spaces.team }, 'view');
  assert.equal((await call(who.guest, 'GET', `/${chatFile.id}`)).status, 200);
  await fx!.removeSpaceMember(fx!.spaces.team, who.guest);
  assert.equal((await call(who.guest, 'GET', `/${chatFile.id}`)).status, 404);
  assert.equal((await download(who.guest, chatFile.id)).status, 404);
});

test('a video is loaded for playing by exactly the people who can download it, and by no one who was removed, nor with an agent’s key', { skip: !url && SKIP }, async () => {
  const VIDEO = Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypisom\0\0\0\0isom', 'latin1'), Buffer.alloc(64)]);
  const driveId = await privateDrive('Recordings');
  const file = await uploaded(who.member, driveId, 'demo.mp4', VIDEO, 'video/mp4');
  assert.equal(file.preview, 'none');
  assert.equal(file.download_only, false, 'the file page offers Play');
  const load = (headers: Record<string, string>, purpose = '?purpose=preview') => app.request(`/api/drive-files/${file.id}/content${purpose}`, { headers });
  const both = async (userId: string) => [(await load(auth(userId))).status, (await load(auth(userId), '')).status];

  const loaded = await load(auth(who.viewer));
  assert.equal(loaded.status, 200);
  assert.deepEqual(Buffer.from(await loaded.arrayBuffer()), VIDEO);
  assert.equal(loaded.headers.get('content-type'), 'application/octet-stream', 'never sent as media');
  assert.match(loaded.headers.get('content-disposition') ?? '', /^attachment;/);
  assert.deepEqual(await purposes(file.id), ['preview']);

  await fx!.addDriveMember(driveId, { user: who.owner }, 'view');
  await fx!.addDriveMember(driveId, { user: who.guest }, 'view');
  for (const userId of [who.owner, who.member, who.full, who.guest]) assert.deepEqual(await both(userId), [200, 200]);
  for (const userId of [who.admin, who.member2, who.outsider]) assert.deepEqual(await both(userId), [404, 404]);

  const leaver = await fx!.addPerson();
  await fx!.addDriveMember(driveId, { user: leaver }, 'view');
  tokens.set(leaver, (await createWebSession({ id: leaver, email: `${leaver}@drive-files.test`, org_id: fx!.orgId })).accessToken);
  assert.deepEqual(await both(leaver), [200, 200]);
  await fx!.client.query('UPDATE org_members SET is_active = false WHERE org_id = $1 AND user_id = $2', [fx!.orgId, leaver]);
  for (const status of await both(leaver)) assert.ok(status === 401 || status === 403, `deactivated: ${status}`);
  await fx!.client.query('DELETE FROM org_members WHERE org_id = $1 AND user_id = $2', [fx!.orgId, leaver]);
  for (const status of await both(leaver)) assert.ok(status === 401 || status === 403, `removed: ${status}`);

  // A real, working key of an agent in this workspace: the route takes only a person's session.
  const employeeId = randomUUID();
  const agent = await fx!.addPerson({ kind: 'agent', agentEmployeeId: employeeId });
  await fx!.addDriveMember(driveId, { user: agent }, 'view');
  const key = await issueEmployeeToken(fx!.orgId, employeeId);
  assert.equal((await resolveMcpPrincipal(key)).kind, 'agent', 'the key works where agents connect');
  assert.equal((await load({ Authorization: `Bearer ${key}` })).status, 401);
  assert.equal((await load({})).status, 401);
});

test('versions: every version is kept, listed newest first and downloadable by an editor', { skip: !url && SKIP }, async () => {
  const driveId = await privateDrive('Versions');
  const file = await uploaded(who.member, driveId, 'report.txt');
  const v2 = await send(who.member, `/${file.id}/versions`, 'whatever.txt', Buffer.from('v2\n'), 'text/plain');
  assert.equal(v2.status, 201);
  assert.equal(v2.body.file.version_count, 2);
  assert.equal(v2.body.file.name, 'report.txt', 'a new version keeps the file’s name');

  const versions = await call(who.member, 'GET', `/${file.id}/versions`);
  assert.deepEqual(versions.body.versions.map((v: any) => [v.version_number, v.current]), [[2, true], [1, false]]);
  const old = await download(who.member, file.id, versions.body.versions[1].id);
  assert.equal(old.status, 200);
  assert.deepEqual(Buffer.from(await old.arrayBuffer()), TEXT);
  assert.match(old.headers.get('content-disposition') ?? '', /report \(version 1\)\.txt|report_\(version_1\)\.txt|report__version_1_\.txt/);

  // A viewer downloads the current version only.
  assert.equal((await download(who.viewer, file.id, versions.body.versions[1].id)).status, 404);
  // A version of another file isn't this file's.
  const other = await uploaded(who.member, driveId, 'other.txt');
  const otherVersions = await call(who.member, 'GET', `/${other.id}/versions`);
  assert.equal((await download(who.member, file.id, otherVersions.body.versions[0].id)).status, 404);

  assert.equal((await send(who.viewer, `/${file.id}/versions`, 'x.txt', TEXT, 'text/plain')).status, 403);
  assert.deepEqual((await audits(file.id)).filter((a) => a !== 'drive_file.download'), ['drive_file.upload', 'drive_file.version']);
});

test('rename and move: within a drive, between drives with edit on both, never to a drive the mover can only view', { skip: !url && SKIP }, async () => {
  const driveId = await privateDrive('Move from');
  const folderId = await fx!.insertFolder({ driveId });
  const file = await uploaded(who.member, driveId, 'draft.txt');

  const renamed = await call(who.member, 'PATCH', `/${file.id}`, { name: 'final.txt' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.file.name, 'final.txt');
  const toExe = await call(who.member, 'PATCH', `/${file.id}`, { name: 'final.exe' });
  assert.equal(toExe.status, 400, JSON.stringify(toExe.body));

  const intoFolder = await call(who.member, 'PATCH', `/${file.id}`, { folder_id: folderId });
  assert.equal(intoFolder.body.file.folder_id, folderId);

  const elsewhere = await fx!.insertDrive({ kind: 'private', name: 'Elsewhere' });
  await fx!.addDriveMember(elsewhere, { user: who.member }, 'view');
  assert.equal((await call(who.member, 'PATCH', `/${file.id}`, { drive_id: elsewhere })).status, 403);
  const foreignFolder = await fx!.insertFolder({ driveId: elsewhere });
  assert.equal((await call(who.member, 'PATCH', `/${file.id}`, { folder_id: foreignFolder })).status, 400);

  await fx!.addDriveMember(elsewhere, { user: who.member }, 'edit');
  const moved = await call(who.member, 'PATCH', `/${file.id}`, { drive_id: elsewhere });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.file.drive_id, elsewhere);
  assert.equal(moved.body.file.folder_id, null);
  // Its old drive's people no longer see it.
  assert.equal((await call(who.viewer, 'GET', `/${file.id}`)).status, 404);
  assert.equal((await download(who.viewer, file.id)).status, 404);

  assert.deepEqual((await audits(file.id)).filter((a) => a !== 'drive_file.download'),
    ['drive_file.upload', 'drive_file.rename', 'drive_file.move', 'drive_file.move']);
});

test('trash, restore and delete forever: edit trashes and restores, full deletes; the trash shows only to editors', { skip: !url && SKIP }, async () => {
  const driveId = await privateDrive('Trash');
  const file = await uploaded(who.member, driveId, 'gone.txt');
  const v2 = await send(who.member, `/${file.id}/versions`, 'gone.txt', Buffer.from('two'), 'text/plain');
  assert.equal(v2.status, 201);
  const keys = (await fx!.client.query(`SELECT f.id, f.storage_key FROM drive_file_versions v JOIN files f ON f.id = v.file_id
    WHERE v.drive_file_id = $1`, [file.id])).rows as Array<{ id: string; storage_key: string }>;
  assert.equal(keys.length, 2);

  assert.equal((await call(who.member, 'DELETE', `/${file.id}`)).status, 200);
  assert.equal((await call(who.member, 'GET', `/${file.id}`)).status, 404);
  assert.equal((await download(who.member, file.id)).status, 404);
  assert.ok(!(await call(who.member, 'GET', `?drive_id=${driveId}`)).body.files.some((row: any) => row.id === file.id));

  const trash = await call(who.member, 'GET', `/trash?drive_id=${driveId}`);
  assert.equal(trash.status, 200);
  assert.deepEqual(trash.body.files.map((row: any) => row.id), [file.id]);
  assert.equal(trash.body.can_delete_forever, false);
  assert.equal((await call(who.viewer, 'GET', `/trash?drive_id=${driveId}`)).status, 404);
  assert.equal((await call(who.outsider, 'GET', `/trash?drive_id=${driveId}`)).status, 404);

  const restored = await call(who.member, 'POST', `/${file.id}/restore`);
  assert.equal(restored.status, 200);
  assert.equal((await call(who.viewer, 'GET', `/${file.id}`)).status, 200);

  assert.equal((await call(who.member, 'DELETE', `/${file.id}`)).status, 200);
  assert.equal((await call(who.member, 'DELETE', `/${file.id}/permanent`)).status, 403, 'edit can’t delete for good');
  assert.equal((await call(who.full, 'GET', `/trash?drive_id=${driveId}`)).body.can_delete_forever, true);
  assert.equal((await call(who.full, 'DELETE', `/${file.id}/permanent`)).status, 200);
  assert.equal((await fx!.client.query('SELECT count(*)::int AS n FROM drive_files WHERE id = $1', [file.id])).rows[0].n, 0);
  assert.equal((await fx!.client.query('SELECT count(*)::int AS n FROM files WHERE id = ANY($1::text[])', [keys.map((k) => k.id)])).rows[0].n, 0);
  for (const key of keys) assert.equal(await localFileStore.stat(key.storage_key), null, 'the bytes are gone');

  assert.deepEqual((await audits(file.id)).sort(), ['drive_file.delete', 'drive_file.restore', 'drive_file.trash', 'drive_file.trash',
    'drive_file.upload', 'drive_file.version']);
});

test('the retention sweep deletes files trashed over 30 days ago, and nothing else', { skip: !url && SKIP }, async () => {
  const driveId = await privateDrive('Sweep');
  const old = await uploaded(who.member, driveId, 'old.txt');
  const recent = await uploaded(who.member, driveId, 'recent.txt');
  const live = await uploaded(who.member, driveId, 'live.txt');
  await call(who.member, 'DELETE', `/${old.id}`);
  await call(who.member, 'DELETE', `/${recent.id}`);
  await fx!.client.query("UPDATE drive_files SET deleted_at = now() - interval '31 days' WHERE id = $1", [old.id]);
  assert.ok(await purgeExpiredDriveFileTrash() >= 1);
  const left = (await fx!.client.query('SELECT id FROM drive_files WHERE id = ANY($1::text[]) ORDER BY id', [[old.id, recent.id, live.id]])).rows.map((r) => r.id);
  assert.deepEqual(left, [recent.id, live.id].sort());
  // Restoring after the 30 days is refused: it's gone.
  assert.equal((await call(who.member, 'POST', `/${old.id}/restore`)).status, 404);
});

test('the legacy GET /api/files/:id never serves a drive file', { skip: !url && SKIP }, async () => {
  const file = await uploaded(who.member, fx!.workspaceDriveId, 'legacy.txt');
  const { rows: [row] } = await fx!.client.query('SELECT current_file_id FROM drive_files WHERE id = $1', [file.id]);
  for (const userId of [who.member, who.owner]) {
    const res = await app.request(`/api/files/${row.current_file_id}`, { headers: auth(userId) });
    assert.equal(res.status, 404, userId);
    await res.body?.cancel();
  }
});

test('a drive file version can’t point at a files row a message holds (the upgrade’s trigger)', { skip: !url && SKIP }, async () => {
  const file = await uploaded(who.member, fx!.workspaceDriveId, 'claimed.txt');
  const messageId = randomUUID();
  await fx!.client.query('INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, $5)',
    [messageId, fx!.orgId, fx!.spaces.team, who.member, 'hi']);
  const fileId = randomUUID();
  await fx!.client.query(`INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, size_bytes, storage_key, message_id)
    VALUES ($1, $2, $3, 'm.txt', 'text/plain', 1, $4, $5)`, [fileId, fx!.orgId, who.member, `test/${fileId}`, messageId]);
  await assert.rejects(fx!.client.query(`INSERT INTO drive_file_versions (id, org_id, drive_file_id, file_id, version_number, created_by)
    VALUES ($1, $2, $3, $4, 2, $5)`, [randomUUID(), fx!.orgId, file.id, fileId, who.member]), (error: any) => error.code === '23514');
});

test('switched off: every route but /capabilities is a 404, and the bytes are nobody’s', { skip: !url && SKIP }, async () => {
  const file = await uploaded(who.member, fx!.workspaceDriveId, 'flag.txt');
  const previous = process.env.DEFT_DRIVE_FILES_ENABLED;
  process.env.DEFT_DRIVE_FILES_ENABLED = 'false';
  try {
    const caps = await call(who.member, 'GET', '/capabilities');
    assert.equal(caps.status, 200);
    assert.equal(caps.body.files_enabled, false);
    assert.equal((await call(who.member, 'GET', `?drive_id=${fx!.workspaceDriveId}`)).status, 404);
    assert.equal((await call(who.member, 'GET', `/${file.id}`)).status, 404);
    assert.equal((await download(who.member, file.id)).status, 404);
    assert.equal((await upload(who.member, fx!.workspaceDriveId, 'off.txt')).status, 404);
    // Drive Home's file lists and stars too.
    assert.equal((await call(who.member, 'GET', '/recent')).status, 404);
    assert.equal((await call(who.member, 'GET', '/favorites')).status, 404);
    assert.equal((await call(who.member, 'POST', `/${file.id}/favorite`)).status, 404);
    assert.equal((await call(who.member, 'DELETE', `/${file.id}/favorite`)).status, 404);
  } finally {
    if (previous === undefined) delete process.env.DEFT_DRIVE_FILES_ENABLED;
    else process.env.DEFT_DRIVE_FILES_ENABLED = previous;
  }
  assert.equal((await call(who.member, 'GET', '/capabilities')).body.files_enabled, true);
});

test('switched off: a workspace export still holds the files, their versions and their bytes, while the routes answer 404', { skip: !url && SKIP }, async () => {
  // Ruling 8 Dec: export stays inclusive. It is the workspace's own data, and after a rollback
  // (the switch off) it is how people get their files out.
  const bytes = Buffer.from(`kept while switched off ${randomUUID()}\n`, 'utf8');
  const file = await uploaded(who.member, fx!.workspaceDriveId, 'kept-when-off.txt', bytes, 'text/plain');
  const previous = process.env.DEFT_DRIVE_FILES_ENABLED;
  process.env.DEFT_DRIVE_FILES_ENABLED = 'false';
  const out = await mkdtemp(join(tmpdir(), 'deft-drive-files-export-'));
  try {
    assert.equal((await call(who.member, 'GET', `/${file.id}`)).status, 404);
    assert.equal((await download(who.member, file.id)).status, 404);
    const scopes = [{ kind: 'workspace' as const }, { kind: 'member' as const, member: who.member }];
    for (const [index, scope] of scopes.entries()) {
      const result = await exportWorkspace({
        databaseUrl: url!, workspace: fx!.orgId, scope, uploadsDir: localFileStore.rootDir, outDir: join(out, `export-${index}`),
        singleWorkspaceDatabase: true, hooks: { sharedDatabase: () => false },
      });
      const lines = async (path: string): Promise<Record<string, any>[]> =>
        (await readFile(join(result.root, path), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.ok((await lines('data/drive_files.jsonl')).some((row) => row.id === file.id), `${scope.kind}: the file is listed`);
      const versions = (await lines('data/drive_file_versions.jsonl')).filter((row) => row.drive_file_id === file.id);
      assert.equal(versions.length, 1, `${scope.kind}: its version is listed`);
      const stored = (await lines('data/files.jsonl')).find((row) => row.id === versions[0]!.file_id);
      assert.equal(stored?.included, true, `${scope.kind}: its bytes are included`);
      assert.deepEqual(await readFile(join(result.root, stored!.archive_path as string)), bytes, `${scope.kind}: byte for byte`);
    }
  } finally {
    if (previous === undefined) delete process.env.DEFT_DRIVE_FILES_ENABLED;
    else process.env.DEFT_DRIVE_FILES_ENABLED = previous;
    await rm(out, { recursive: true, force: true });
  }
});

test('stars on files: per person, only while the drive lets them view it, and gone with the file', { skip: !url && SKIP }, async () => {
  const driveId = await privateDrive('Stars');
  const file = await uploaded(who.member, driveId, 'plan.txt');
  const starred = async (userId: string) => {
    const res = await call(userId, 'GET', '/favorites');
    assert.equal(res.status, 200);
    return (res.body.files as Array<{ id: string }>).map((row) => row.id).filter((id) => id === file.id);
  };
  const stars = async () => Number((await fx!.client.query('SELECT count(*) FROM drive_file_favorites WHERE drive_file_id = $1', [file.id])).rows[0].count);

  assert.deepEqual((await call(who.viewer, 'POST', `/${file.id}/favorite`)).body, { favorite: true });
  assert.equal((await call(who.viewer, 'POST', `/${file.id}/favorite`)).status, 200);
  assert.equal(await stars(), 1, 'a second star keeps one row');
  // ...and moves it to now, so a star older than the list's newest 200 can be brought back to the top.
  await fx!.client.query("UPDATE drive_file_favorites SET created_at = '2020-01-01' WHERE drive_file_id = $1", [file.id]);
  assert.equal((await call(who.viewer, 'POST', `/${file.id}/favorite`)).status, 200);
  const restarred = (await fx!.client.query('SELECT created_at FROM drive_file_favorites WHERE drive_file_id = $1', [file.id])).rows[0].created_at;
  assert.ok(new Date(restarred).getTime() > Date.parse('2026-01-01'), 'starring again refreshes the star time');
  assert.equal(await stars(), 1);
  assert.deepEqual(await starred(who.viewer), [file.id]);
  const listed = (await call(who.viewer, 'GET', '/favorites')).body.files.find((row: any) => row.id === file.id);
  assert.equal(listed.name, 'plan.txt');
  assert.match(listed.favorited_at, /^\d{4}-/);
  assert.deepEqual(await starred(who.member), [], 'stars are per person');

  // Someone who can't open the drive gets a missing file's answer, and nothing is stored.
  for (const userId of [who.member2, who.guest, who.outsider, who.admin]) {
    assert.equal((await call(userId, 'POST', `/${file.id}/favorite`)).status, 404);
  }
  assert.equal((await call(who.viewer, 'POST', `/${randomUUID()}/favorite`)).status, 404);
  assert.equal(await stars(), 1);

  // Off the drive, the star stays but the file is left out; back on, it is listed again.
  await fx!.client.query("DELETE FROM drive_members WHERE drive_id = $1 AND principal_type = 'user' AND principal_id = $2", [driveId, who.viewer]);
  assert.deepEqual(await starred(who.viewer), []);
  await fx!.addDriveMember(driveId, { user: who.viewer }, 'view');
  assert.deepEqual(await starred(who.viewer), [file.id]);

  // Someone else's unstar leaves it; the holder's removes it.
  await call(who.member, 'DELETE', `/${file.id}/favorite`);
  assert.equal(await stars(), 1);
  assert.deepEqual((await call(who.viewer, 'DELETE', `/${file.id}/favorite`)).body, { favorite: false });
  assert.equal(await stars(), 0);

  // In the trash it is left out; deleted for good, its stars go with it.
  await call(who.viewer, 'POST', `/${file.id}/favorite`);
  await call(who.full, 'POST', `/${file.id}/favorite`);
  assert.equal((await call(who.full, 'DELETE', `/${file.id}`)).status, 200);
  assert.deepEqual(await starred(who.full), []);
  assert.equal((await call(who.viewer, 'POST', `/${file.id}/favorite`)).status, 404, 'a trashed file can’t be starred');
  assert.equal((await call(who.full, 'DELETE', `/${file.id}/permanent`)).status, 200);
  assert.equal(await stars(), 0);
});

test('a star racing a move to a drive the caller can’t view stores nothing: the star waits for the file row, then sees the move', { skip: !url && SKIP }, async () => {
  const from = await privateDrive('Star race from');
  const to = await fx!.insertDrive({ kind: 'private', name: 'Star race to' });
  const file = await uploaded(who.member, from, 'race.txt');
  const stars = async () => Number((await fx!.client.query('SELECT count(*) FROM drive_file_favorites WHERE drive_file_id = $1', [file.id])).rows[0].count);
  const waiting = async () => (await fx!.client.query(`SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`)).rows[0].n as number;
  // A second connection moves the file and holds its row, uncommitted: the star read the old drive before it locked.
  const holder = new pg.Client({ connectionString: url! });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('UPDATE drive_files SET drive_id = $1 WHERE id = $2', [to, file.id]);
    let done = false;
    const star = call(who.viewer, 'POST', `/${file.id}/favorite`).then((res) => { done = true; return res; });
    const deadline = Date.now() + 5_000;
    while (!done && (await waiting()) === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.equal(done, false, 'the star waits for the moving file row instead of answering from what it read first');
    await holder.query('COMMIT');
    const res = await star;
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(await stars(), 0, 'no star is stored on a file the caller can no longer view');
    assert.equal((await call(who.viewer, 'POST', `/${file.id}/favorite`)).status, 404, 'starred again, it answers as a missing file');
    assert.equal(await stars(), 0);
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    await holder.end();
  }
});

test('a star needs its person in the star’s workspace (the upgrade’s trigger)', { skip: !url && SKIP }, async () => {
  const file = await uploaded(who.member, fx!.workspaceDriveId, 'trigger.txt');
  await assert.rejects(
    fx!.client.query('INSERT INTO drive_file_favorites (id, org_id, user_id, drive_file_id) VALUES ($1, $2, $3, $4)',
      [randomUUID(), fx!.orgId, who.outsider, file.id]),
    (error: any) => error.code === '23503',
  );
  const id = randomUUID();
  await fx!.client.query('INSERT INTO drive_file_favorites (id, org_id, user_id, drive_file_id) VALUES ($1, $2, $3, $4)', [id, fx!.orgId, who.member, file.id]);
  await assert.rejects(fx!.client.query('UPDATE drive_file_favorites SET user_id = $1 WHERE id = $2', [who.outsider, id]),
    (error: any) => error.code === '23503');
  // The file key is org-qualified: a star can't name another workspace's org for this file.
  await assert.rejects(fx!.client.query('UPDATE drive_file_favorites SET org_id = $1 WHERE id = $2', [fx!.otherOrgId, id]),
    (error: any) => error.code === '23503');
  // Moved to a file of the other workspace, the file key holds; the trigger alone refuses, as the person isn't in it...
  const other = await otherWorkspace();
  await assert.rejects(
    fx!.client.query('UPDATE drive_file_favorites SET org_id = $1, drive_file_id = $2 WHERE id = $3', [fx!.otherOrgId, other.fileId, id]),
    (error: any) => error.code === '23503' && /is not in workspace/.test(error.message),
  );
  // ...and the same move for someone who is in both workspaces is allowed.
  const both = randomUUID();
  try {
    await fx!.client.query('INSERT INTO drive_file_favorites (id, org_id, user_id, drive_file_id) VALUES ($1, $2, $3, $4)', [both, fx!.orgId, other.person, file.id]);
    await fx!.client.query('UPDATE drive_file_favorites SET org_id = $1, drive_file_id = $2 WHERE id = $3', [fx!.otherOrgId, other.fileId, both]);
    const moved = (await fx!.client.query('SELECT org_id, drive_file_id FROM drive_file_favorites WHERE id = $1', [both])).rows[0];
    assert.deepEqual({ ...moved }, { org_id: fx!.otherOrgId, drive_file_id: other.fileId });
  } finally {
    await fx!.client.query('DELETE FROM drive_file_favorites WHERE id = ANY($1::text[])', [[id, both]]);
  }
});

test('Drive Home lists are the session’s workspace only, for someone in two workspaces', { skip: !url && SKIP }, async () => {
  const other = await otherWorkspace();
  const here = await uploaded(other.person, fx!.workspaceDriveId, 'here.txt');
  assert.equal((await call(other.person, 'POST', `/${here.id}/favorite`)).status, 200);
  assert.equal((await call(other.inOther, 'POST', `/${other.fileId}/favorite`)).status, 200);
  assert.equal((await call(other.inOther, 'POST', `/${here.id}/favorite`)).status, 404, 'another workspace’s file is a missing file');
  const ids = async (key: string, path: string) => {
    const res = await call(key, 'GET', path);
    assert.equal(res.status, 200);
    return (res.body.files as Array<{ id: string }>).map((row) => row.id);
  };
  const orgsOf = async (fileIds: string[]) => (await fx!.client.query(
    'SELECT DISTINCT org_id FROM drive_files WHERE id = ANY($1::text[])', [fileIds])).rows.map((row) => row.org_id as string);
  assert.deepEqual(await ids(other.person, '/favorites'), [here.id]);
  assert.deepEqual(await ids(other.inOther, '/favorites'), [other.fileId]);
  // The other workspace holds only this drive and file, so its list is exactly that.
  assert.deepEqual(await ids(other.inOther, '/recent'), [other.fileId]);
  const recentHere = await ids(other.person, '/recent');
  assert.ok(recentHere.includes(here.id));
  assert.deepEqual(await orgsOf(recentHere), [fx!.orgId], 'nothing from the other workspace');
});

test('Drive Home lists for a guest follow their chat and the drive: gone when they leave, back when they return, gone when frozen', { skip: !url && SKIP }, async () => {
  const guest = await fx!.addPerson({ role: 'guest' });
  tokens.set(guest, (await createWebSession({ id: guest, email: `${guest}@drive-files.test`, org_id: fx!.orgId })).accessToken);
  const chat = randomUUID();
  await fx!.client.query('INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, $4, $5)', [chat, fx!.orgId, `home-${chat.slice(0, 8)}`, 'private', who.owner]);
  const join = () => fx!.client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), chat, guest]);
  await join();
  const driveId = await privateDrive('Guest home');
  await fx!.addDriveMember(driveId, { space: chat }, 'view');
  const file = await uploaded(who.member, driveId, 'guest-home.txt');
  const open = await uploaded(who.member, fx!.workspaceDriveId, 'open-home.txt');
  const lists = async () => {
    const out: Record<string, string[]> = {};
    for (const path of ['/favorites', '/recent']) {
      const res = await call(guest, 'GET', path);
      assert.equal(res.status, 200, path);
      out[path] = (res.body.files as Array<{ id: string }>).map((row) => row.id);
    }
    return out;
  };

  assert.equal((await call(guest, 'POST', `/${file.id}/favorite`)).status, 200);
  assert.deepEqual(await lists(), { '/favorites': [file.id], '/recent': [file.id] }, 'nothing from the open drive');
  assert.equal((await call(guest, 'POST', `/${open.id}/favorite`)).status, 404, 'a guest can’t star an open drive’s file');

  await fx!.removeSpaceMember(chat, guest);
  assert.deepEqual(await lists(), { '/favorites': [], '/recent': [] });
  assert.equal((await call(guest, 'POST', `/${file.id}/favorite`)).status, 404);
  await join();
  assert.deepEqual(await lists(), { '/favorites': [file.id], '/recent': [file.id] }, 'back in the chat, back on both lists');

  await fx!.client.query('UPDATE drives SET frozen_at = now() WHERE id = $1', [driveId]);
  assert.deepEqual(await lists(), { '/favorites': [], '/recent': [] }, 'a frozen drive gives nobody its files');
  for (const userId of [guest, who.viewer]) assert.equal((await call(userId, 'POST', `/${file.id}/favorite`)).status, 404, userId);
  const viewerFavorites = (await call(who.viewer, 'GET', '/favorites')).body.files.map((row: any) => row.id);
  assert.ok(!viewerFavorites.includes(file.id));
});

test('favourite files: newest star first, ties by id, whatever the files’ own edit times', { skip: !url && SKIP }, async () => {
  // Only `full` can see this drive, so the edit time set below reaches nobody else's Recent.
  const driveId = await fx!.insertDrive({ kind: 'private', name: 'Star order' });
  await fx!.addDriveMember(driveId, { user: who.full }, 'full');
  const older = await uploaded(who.full, driveId, 'older.txt');
  const tieA = await uploaded(who.full, driveId, 'tie-a.txt');
  const tieB = await uploaded(who.full, driveId, 'tie-b.txt');
  for (const file of [older, tieA, tieB]) assert.equal((await call(who.full, 'POST', `/${file.id}/favorite`)).status, 200);
  const setStar = (fileId: string, at: string) => fx!.client.query(
    'UPDATE drive_file_favorites SET created_at = $3 WHERE user_id = $1 AND drive_file_id = $2', [who.full, fileId, at]);
  await setStar(older.id, '2026-01-01T00:00:00Z');
  await setStar(tieA.id, '2026-02-01T00:00:00Z');
  await setStar(tieB.id, '2026-02-01T00:00:00Z');
  // The oldest star is the newest edit: the order is the stars'.
  await fx!.client.query('UPDATE drive_files SET updated_at = now() + interval \'1 hour\' WHERE id = $1', [older.id]);
  const listed = (await call(who.full, 'GET', '/favorites')).body.files.map((row: any) => row.id)
    .filter((id: string) => [older.id, tieA.id, tieB.id].includes(id));
  assert.deepEqual(listed, [...[tieA.id, tieB.id].sort(), older.id]);
});

test('recent files: the newest changes in drives the caller can view, at most 20', { skip: !url && SKIP }, async () => {
  // Its own reader, who can view only this drive, so no other test's files reach the list.
  const reader = await fx!.addPerson();
  tokens.set(reader, (await createWebSession({ id: reader, email: `${reader}@drive-files.test`, org_id: fx!.orgId })).accessToken);
  const driveId = await fx!.insertDrive({ kind: 'private', name: 'Recent' });
  await fx!.addDriveMember(driveId, { user: who.member }, 'edit');
  await fx!.addDriveMember(driveId, { user: reader }, 'view');
  const ids: string[] = [];
  // One base time for all, so a slow upload can't reorder them.
  const base = Date.now() + 60_000;
  for (let at = 0; at < 22; at += 1) {
    const file = await uploaded(who.member, driveId, `recent-${at}.txt`);
    await fx!.client.query('UPDATE drive_files SET updated_at = $2 WHERE id = $1', [file.id, new Date(base + (100 - at) * 1000)]);
    ids.push(file.id);
  }
  const recent = async (userId: string) => {
    const res = await call(userId, 'GET', '/recent');
    assert.equal(res.status, 200);
    return (res.body.files as Array<{ id: string }>).map((row) => row.id);
  };
  assert.deepEqual(await recent(reader), ids.slice(0, 20), 'newest first, at most 20');
  assert.deepEqual((await recent(who.member2)).filter((id) => ids.includes(id)), [], 'not in a drive they can’t view');
  assert.deepEqual((await recent(who.guest)).filter((id) => ids.includes(id)), []);
  assert.equal((await call(who.member, 'DELETE', `/${ids[0]}`)).status, 200);
  assert.deepEqual(await recent(reader), ids.slice(1, 21), 'a trashed file is left out and the next one takes its place');
});
