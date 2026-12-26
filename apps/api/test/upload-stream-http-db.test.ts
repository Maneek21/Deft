/**
 * POST /api/upload over real connections: the file goes to disk as it
 * arrives, for chat (staged, or on a message), a task or a document.
 *
 * - The rows are the ones the file's bytes call for, whichever the target.
 * - Who may not add the file is told before a byte of it is read, and once
 *   more if their access ended while it was on its way.
 * - Too large is told with and without a Content-Length, and the connection ends.
 * - After a broken connection, a stall, a full disk or a failed database
 *   write, no file, part file, row, held room or slot is left.
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/upload-stream-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, open, readdir, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { MAX_ATTACHMENT_BYTES } from '../src/lib/attachment-processor.js';
import { closeDb, db } from '../src/lib/db.js';
import { STALL_MS, UPLOAD_SLOT_WAIT_MS } from '../src/lib/drive-file-store.js';
import { localFileStore } from '../src/lib/file-store.js';
import { createWebSession } from '../src/lib/web-sessions.js';
import { DEFAULT_WORKSPACE_LIMITS, _setVolumeStatsForTest, _setWorkspaceLimitsForTest } from '../src/lib/workspace-limits.js';
import { authMiddleware } from '../src/middleware/auth.js';
import { UPLOAD_MAX_BODY_BYTES, uploadRoutes } from '../src/routes/upload.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const options = { skip: !safeTestDatabaseUrl() && 'Set DEFT_TEST_DATABASE_URL to a disposable test database' };
const MIB = 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4]);

let fx: DrivesFixture;
let server: ReturnType<typeof serve>;
let uploads: string;
let port = 0;
let task: string, goneTask: string, message: string, elsewhere: string;
const realRoot = localFileStore.rootDir;
const tokens = new Map<string, string>();

before(async () => {
  if (options.skip) return;
  uploads = await mkdtemp(join(tmpdir(), 'deft-upload-stream-'));
  (localFileStore as { rootDir: string }).rootDir = uploads;
  fx = await setupDrivesFixture('upload-stream');
  for (const id of [fx.people.member, fx.people.member2, fx.people.guest]) {
    tokens.set(id, (await createWebSession({ id, email: `${id}@upload.test`, org_id: fx.orgId })).accessToken);
  }
  const project = randomUUID(), gone = randomUUID();
  await fx.client.query(`INSERT INTO projects(id,org_id,name,prefix,task_counter,is_deleted,deleted_at) VALUES($1,$2,'Live','LIV',2,false,NULL),($3,$2,'Gone','GON',2,true,now())`, [project, fx.orgId, gone]);
  [task, goneTask, message, elsewhere] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await fx.client.query(`INSERT INTO tasks(id,org_id,project_id,number,title,status,created_by) VALUES($1,$2,$3,1,'Task','todo',$4),($5,$2,$6,1,'Task','todo',$4)`, [task, fx.orgId, project, fx.people.member, goneTask, gone]);
  await fx.client.query(`INSERT INTO messages(id,org_id,space_id,user_id,content) VALUES($1,$2,$3,$4,'Here'),($5,$2,$6,$7,'There')`,
    [message, fx.orgId, fx.spaces.team, fx.people.member, elsewhere, fx.spaces.other, fx.people.member2]);
  const app = new Hono();
  app.use('/api/*', authMiddleware);
  app.route('/api/upload', uploadRoutes);
  await new Promise<void>((resolve) => { server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve()); });
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  if (!options.skip) {
    for (const agent of agents) agent.destroy();
    (server as http.Server).closeAllConnections();
    server.close();
    (localFileStore as { rootDir: string }).rootDir = realRoot;
    await rm(uploads, { recursive: true, force: true });
    for (const table of ['job_queue', 'message_attachments', 'task_attachments', 'document_attachments', 'attachment_derivatives', 'files', 'messages', 'tasks', 'projects', 'web_sessions']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = $1`, [fx.orgId]);
    }
    await fx.teardown();
  }
  await closeDb();
});

const BOUNDARY = '----uploadStreamTest';
const opening = (filename: string, type = 'application/octet-stream') => Buffer.from(
  `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`);
const CLOSING = Buffer.from(`\r\n--${BOUNDARY}--\r\n`);
const formOf = (bytes: Buffer, filename = 'notes.txt', type = 'text/plain') => Buffer.concat([opening(filename, type), bytes, CLOSING]);

const agents: http.Agent[] = [];
type Answer = { status: number; body: any; headers: http.IncomingHttpHeaders };
/** A request left open: `length` null sends it without a Content-Length. */
function begin(userId: string, query = '', length: number | null = null, type = `multipart/form-data; boundary=${BOUNDARY}`) {
  // Asks to keep the connection, as browsers do, but uses it for one request.
  const agent = new http.Agent({ keepAlive: true });
  agents.push(agent);
  const request = http.request({ port, host: '127.0.0.1', method: 'POST', path: `/api/upload${query}`, agent, headers: {
    authorization: `Bearer ${tokens.get(userId)}`, 'content-type': type, ...(length === null ? { 'transfer-encoding': 'chunked' } : { 'content-length': length }),
  } });
  const answer = new Promise<Answer>((resolve, reject) => {
    let answered = false;
    request.on('response', (res) => {
      answered = true;
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(parts).toString()), headers: res.headers }));
      res.on('error', reject);
    });
    request.on('error', (error) => { if (!answered) reject(error); });
  });
  answer.catch(() => undefined);
  const closed = new Promise<void>((resolve) => request.on('socket', (socket) => {
    // An early answer may end the connection while the rest is still being sent.
    socket.on('error', () => undefined);
    socket.once('close', () => resolve());
  }));
  request.flushHeaders();
  return { request, answer, closed };
}
function send(userId: string, body: Buffer, query = '', withLength = true, type?: string): Promise<Answer> {
  const { request, answer } = begin(userId, query, withLength ? body.length : null, type);
  request.end(body);
  return answer;
}

async function onDisk(): Promise<string[]> {
  const parts = await readdir(join(uploads, '.drive-parts')).catch(() => []);
  return [...(await readdir(uploads)).filter((name) => name !== '.drive-parts'), ...parts.map((name) => `part ${name}`)].sort();
}
const rows = async () => Number((await fx.client.query('SELECT count(*) AS n FROM files WHERE org_id = $1', [fx.orgId])).rows[0].n);
async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(what);
}
/** Runs `work` and checks it left no file, part file or row, and three free slots for `userId` (an upload takes one when it does not say its size). */
async function leavesNothing(userId: string, work: () => Promise<void>, sizeSaid = false): Promise<void> {
  const before = [await onDisk(), await rows()] as const;
  await work();
  await eventually(async () => JSON.stringify(await onDisk()) === JSON.stringify(before[0]), 'nothing new is left on disk');
  assert.equal(await rows(), before[1]);
  const three = await Promise.all([1, 2, 3].map(() => send(userId, formOf(Buffer.from('after')), '', sizeSaid)));
  assert.deepEqual(three.map((answer) => answer.status), [201, 201, 201]);
}
/** Shortens the given waits: the clock itself stays real. */
function hurry(t: TestContext, wait: number): void {
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((run: () => void, ms?: number, ...rest: unknown[]) => real(run, ms !== undefined && ms > wait - 1000 && ms <= wait ? 150 : ms, ...rest as [])) as typeof setTimeout);
}

test('each target gets the same file and its own rows, with and without a Content-Length', options, async () => {
  const { member } = fx.people;
  const document = await fx.insertDocument({ driveId: fx.workspaceDriveId, title: 'Doc' });
  const text = Buffer.from('zwölf words\n'.repeat(50));
  const big = Buffer.concat([PNG, randomBytes(3 * MIB)]);
  for (const [query, link, column, target] of [
    ['', null, null, null], [`?message_id=${message}`, 'message_attachments', 'message_id', message],
    [`?task_id=${task}`, 'task_attachments', 'task_id', task], [`?document_id=${document}`, 'document_attachments', 'document_id', document],
  ] as const) {
    for (const withLength of [true, false]) {
      for (const [bytes, name, type, kind] of [[text, 'notes.txt', 'text/plain', 'text'], [big, 'big.png', 'image/png', 'image']] as const) {
        const { status, body } = await send(member, formOf(bytes, name, type), query, withLength);
        assert.equal(status, 201, JSON.stringify(body));
        assert.deepEqual({ ...body, id: 0, url: 0, created_at: 0 }, { id: 0, name, type, size: bytes.length, created_at: 0, url: 0,
          detected_type: type, kind, processing_status: 'ready', processing_error: null });
        const [row] = (await fx.client.query('SELECT * FROM files WHERE id = $1', [body.id])).rows;
        assert.match(row.storage_key, new RegExp(`^[0-9a-f-]{36}-${name.replace('.', '\\.')}$`));
        assert.equal(row.content_sha256, `sha256:${createHash('sha256').update(bytes).digest('hex')}`);
        assert.ok((await readFile(join(uploads, row.storage_key))).equals(bytes));
        assert.equal(row.uploaded_by, member);
        assert.deepEqual([row.task_id, row.message_id], [target === task ? task : null, target === message ? message : null]);
        assert.equal(row.staged_expires_at === null, target !== null, 'only a file with no target expires');
        const derived = (await fx.client.query('SELECT content FROM attachment_derivatives WHERE file_id = $1', [body.id])).rows;
        assert.deepEqual(derived.map((item) => item.content), kind === 'text' ? [text.toString()] : []);
        const previews = (await fx.client.query(`SELECT 1 FROM job_queue WHERE data->>'file_id' = $1`, [body.id])).rowCount;
        assert.equal(previews, kind === 'image' && target !== task && target !== document ? 1 : 0, 'chat pictures get a preview');
        for (const table of ['message_attachments', 'task_attachments', 'document_attachments']) {
          const links = (await fx.client.query(`SELECT * FROM ${table} WHERE file_id = $1`, [body.id])).rows;
          assert.deepEqual(links.map((item) => item[column!]), table === link ? [target] : [], table);
        }
      }
    }
  }
  assert.ok((await onDisk()).every((name) => !name.startsWith('part ')));
});

test('who may not add the file is told before any of it is sent', options, async () => {
  const { member, guest } = fx.people;
  const hidden = await fx.insertDocument({ driveId: await fx.insertDrive({ kind: 'private' }), title: 'Hidden' });
  const viewed = await fx.insertDocument({ driveId: await fx.insertDrive({ kind: 'private' }), title: 'Viewed' });
  await fx.share(viewed, { user: member }, 'view');
  const before = await onDisk();
  for (const [user, query, status, code] of [
    [guest, `?task_id=${task}`, 404, 'NOT_FOUND'], [member, '?task_id=nothing', 404, 'NOT_FOUND'],
    [member, `?task_id=${goneTask}`, 409, 'PROJECT_DELETED'], [member, `?message_id=${elsewhere}`, 404, 'NOT_FOUND'],
    [member, `?document_id=${hidden}`, 404, 'NOT_FOUND'], [member, `?document_id=${viewed}`, 403, 'FORBIDDEN_ROLE'],
    [member, '?document_id=', 400, 'VALIDATION_ERROR'], [member, `?document_id=${viewed}&document_id=${viewed}`, 400, 'VALIDATION_ERROR'],
    [member, `?task_id=${task}&message_id=${message}`, 400, 'VALIDATION_ERROR'], [member, `?task_id=${task}&document_id=${viewed}`, 400, 'VALIDATION_ERROR'],
  ] as const) {
    const { request, answer } = begin(user, query);
    const { status: got, body } = await answer;
    assert.deepEqual([got, body.code], [status, code], query);
    request.destroy();
  }
  assert.deepEqual(await onDisk(), before);
});

test('access that ends while the file is on its way ends the upload', options, async () => {
  const { member2 } = fx.people;
  const document = await fx.insertDocument({ driveId: await fx.insertDrive({ kind: 'private' }), title: 'Shared' });
  await fx.share(document, { user: member2 }, 'edit');
  await leavesNothing(member2, async () => {
    for (const [query, end, status, code] of [
      [`?document_id=${document}`, () => fx.client.query('DELETE FROM document_shares WHERE document_id = $1', [document]), 404, 'NOT_FOUND'],
      [`?message_id=${message}`, () => fx.removeSpaceMember(fx.spaces.team, member2), 404, 'NOT_FOUND'],
    ] as const) {
      const { request, answer } = begin(member2, query);
      request.write(Buffer.concat([opening('late.txt', 'text/plain'), Buffer.from('first')]));
      await eventually(async () => (await onDisk()).some((name) => name.startsWith('part ')), 'the file is being written');
      await end();
      request.end(CLOSING);
      const { status: got, body } = await answer;
      assert.deepEqual([got, body.code], [status, code]);
    }
  });
});

test('too large is told with and without a Content-Length, and the connection ends', options, async () => {
  const { member } = fx.people;
  const chunk = Buffer.alloc(MIB, 'a');
  await leavesNothing(member, async () => {
    // Told at once from the length: nothing was sent.
    const declared = begin(member, '', UPLOAD_MAX_BODY_BYTES + 1);
    const told = await declared.answer;
    assert.deepEqual([told.status, told.body], [413, { error: 'File too large (max 50MB)', code: 'FILE_TOO_LARGE' }]);
    await declared.closed;

    for (const first of [opening('huge.bin'), Buffer.from('not a form')]) {
      const { request, answer, closed } = begin(member);
      let over = false;
      answer.then(() => { over = true; }, () => { over = true; });
      request.write(first);
      // The sender never ends its body.
      for (let sent = 0; sent < 52 && !over; sent += 1) await new Promise((resolve) => request.write(chunk, () => setImmediate(resolve)));
      const { status, body } = await answer;
      assert.deepEqual([status, body], [413, { error: 'File too large (max 50MB)', code: 'FILE_TOO_LARGE' }]);
      await closed;
    }

    // Within the body's limit, but the file is not.
    for (const withLength of [true, false]) {
      const { status, body } = await send(member, formOf(Buffer.alloc(MAX_ATTACHMENT_BYTES + 1)), '', withLength);
      assert.deepEqual([status, body], [400, { error: 'File too large (max 50MB)', code: 'FILE_TOO_LARGE' }]);
    }
  });
});

test('no file, wrong fields and unreadable forms are refused and leave nothing', options, async () => {
  const { member } = fx.people;
  const value = (name: string) => Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\ntext\r\n`);
  const file = Buffer.concat([opening('a.txt', 'text/plain'), Buffer.from('content\r\n')]);
  const end = Buffer.from(`--${BOUNDARY}--\r\n`);
  const none = [400, { error: 'No file provided', code: 'VALIDATION_ERROR' }] as const;
  const failed = [500, { error: 'Failed to upload file', code: 'INTERNAL_ERROR' }] as const;
  await leavesNothing(member, async () => {
    for (const [body, type, expected] of [
      [end, undefined, none], [Buffer.concat([value('file'), end]), undefined, none],
      [Buffer.concat([opening('a.txt').toString().replace('name="file"', 'name="picture"')].map(Buffer.from).concat(Buffer.from('x'), CLOSING)), undefined, none],
      [Buffer.concat([file, value('file'), end]), undefined, none], [Buffer.from('file=text'), 'application/x-www-form-urlencoded', none],
      [Buffer.from('{}'), 'application/json', none], [Buffer.concat([file, value('note')]), undefined, failed],
      [file, 'multipart/form-data', failed], [Buffer.alloc(0), undefined, failed],
    ] as const) {
      const { status, body: answered } = await send(member, body, '', true, type);
      assert.deepEqual([status, answered], expected);
    }
  });
});

test('of two files the last one is kept, and names keep their safe letters', options, async () => {
  const { member } = fx.people;
  const before = await onDisk();
  const two = await send(member, Buffer.concat([opening('first.txt', 'text/plain'), Buffer.from('first\r\n'), formOf(Buffer.from('second'), 'second.txt')]));
  assert.deepEqual([two.status, two.body.name, two.body.size], [201, 'second.txt', 6]);
  assert.equal((await onDisk()).length, before.length + 1);
  for (const [sent, kept] of [['Zürich – 東京 %22a%22.txt', 'Z_rich_______a_.txt'], ['../../up.txt', 'up.txt'], ['a\\b.txt', 'a_b.txt'], ['', '']]) {
    const { status, body } = await send(member, formOf(Buffer.from('x'), sent));
    assert.deepEqual([status, body.name], [201, kept]);
    const [row] = (await fx.client.query('SELECT storage_key FROM files WHERE id = $1', [body.id])).rows;
    assert.equal(row.storage_key.slice(36), `-${kept}`);
  }
});

test('a file keeps a name of 255 characters', options, async () => {
  const name = `${'n'.repeat(251)}.txt`;
  const { status, body } = await send(fx.people.member, formOf(Buffer.from('x'), name));
  assert.deepEqual([status, body.name], [201, name]);
  const [row] = (await fx.client.query('SELECT storage_key FROM files WHERE id = $1', [body.id])).rows;
  assert.ok(row.storage_key.endsWith('n.txt'));
});

test('a connection that breaks or stops sending leaves nothing', options, async (t) => {
  const { member } = fx.people;
  await leavesNothing(member, async () => {
    for (const length of [null, 5 * MIB]) {
      const { request, answer } = begin(member, `?task_id=${task}`, length);
      request.write(Buffer.concat([opening('cut.bin'), randomBytes(MIB)]));
      await eventually(async () => (await onDisk()).some((name) => name.startsWith('part ')), 'the file is being written');
      request.destroy();
      await assert.rejects(answer);
    }
  });
  await leavesNothing(member, async () => {
    hurry(t, STALL_MS);
    const { request, answer, closed } = begin(member);
    request.write(Buffer.concat([opening('slow.bin'), randomBytes(1000)]));
    const { status, body } = await answer;
    assert.deepEqual([status, body.code], [408, 'UPLOAD_STALLED']);
    await closed;
    t.mock.restoreAll();
  });
});

test('a failed database write and a full disk leave nothing', options, async (t) => {
  const { member } = fx.people;
  await leavesNothing(member, async () => {
    t.mock.method(db, 'transaction', async () => { throw new Error('rolled back'); });
    const { status, body } = await send(member, formOf(Buffer.from('x')));
    assert.deepEqual([status, body.code], [500, 'INTERNAL_ERROR']);
    t.mock.restoreAll();
  });
  await leavesNothing(member, async () => {
    const probe = await open(join(uploads, 'probe'), 'w');
    const handle = Object.getPrototypeOf(probe) as { write: () => Promise<never> };
    await probe.close();
    await rm(join(uploads, 'probe'));
    t.mock.method(handle, 'write', async () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    const { status, body } = await send(member, formOf(Buffer.from('x')));
    assert.deepEqual([status, body.code], [413, 'WORKSPACE_STORAGE_FULL']);
    t.mock.restoreAll();
  });
});

test('room is held for the declared size, or for the largest file, and freed again', options, async () => {
  const { member } = fx.people;
  _setWorkspaceLimitsForTest({ ...DEFAULT_WORKSPACE_LIMITS, storageFreeMb: 1 });
  // 40 MB may still be written.
  _setVolumeStatsForTest(async () => ({ bsize: 4096, blocks: 256_000, bfree: 25_600 + 10_240, bavail: 25_600 + 10_240 }));
  try {
    await leavesNothing(member, async () => {
      for (let round = 0; round < 2; round += 1) {
        const { status, body } = await send(member, formOf(Buffer.from('x')), '', false);
        assert.deepEqual([status, body.code], [413, 'WORKSPACE_STORAGE_FULL']);
      }
      const { request } = begin(member, '', 30 * MIB);
      request.write(Buffer.concat([opening('half.bin'), randomBytes(1000)]));
      await eventually(async () => (await onDisk()).some((name) => name.startsWith('part ')), 'the file is being written');
      const { status } = await send(member, formOf(Buffer.alloc(20 * MIB)));
      assert.equal(status, 413, 'an upload on its way counts');
      request.destroy();
      // There is no room for one that does not say its size.
    }, true);
    assert.equal((await send(member, formOf(Buffer.alloc(20 * MIB)))).status, 201, 'its room is free again');
  } finally {
    _setWorkspaceLimitsForTest(undefined);
    _setVolumeStatsForTest(null);
  }
});

test('a fourth upload by one person waits for a slot, then is told to try again; others and small files go on', options, async (t) => {
  const { member, guest } = fx.people;
  const running = [1, 2, 3].map(() => {
    const upload = begin(member);
    upload.request.write(Buffer.concat([opening('slow.txt', 'text/plain'), Buffer.from('start')]));
    return upload;
  });
  await eventually(async () => (await onDisk()).filter((name) => name.startsWith('part ')).length === 3, 'three are being written');
  // Without a declared length, as the three: a file known to be small takes no slot.
  const fourth = send(member, formOf(Buffer.from('fourth')), '', false);
  assert.equal((await send(guest, formOf(Buffer.from('other')), '', false)).status, 201, 'someone else is not held up');
  assert.equal((await send(member, formOf(Buffer.from('small')))).status, 201, 'nor is a small file');
  running[0]!.request.end(CLOSING);
  assert.equal((await running[0]!.answer).status, 201);
  assert.equal((await fourth).status, 201, 'the fourth went on once a slot came free');

  const again = begin(member);
  again.request.write(Buffer.concat([opening('slow.txt', 'text/plain'), Buffer.from('start')]));
  await eventually(async () => (await onDisk()).filter((name) => name.startsWith('part ')).length === 3, 'three are being written');
  hurry(t, UPLOAD_SLOT_WAIT_MS);
  const refused = await send(member, formOf(Buffer.from('too many')), '', false);
  t.mock.restoreAll();
  assert.deepEqual([refused.status, refused.body, refused.headers['retry-after']],
    [429, { error: 'Too many uploads are running. Wait for one to finish.', code: 'TOO_MANY_UPLOADS' }, '5']);
  for (const upload of [running[1]!, running[2]!, again]) {
    upload.request.end(CLOSING);
    assert.equal((await upload.answer).status, 201);
  }
  assert.equal((await send(member, formOf(Buffer.from('now')))).status, 201);
});
