// A chat picture's preview at its edges: HEAD, limits, a decoder that fails,
// access that changes while it is read, and files sent in pieces.
// Run: DATABASE_URL and DEFT_TEST_DATABASE_URL set to a disposable database,
//   pnpm --filter @deft/api exec tsx --test --test-force-exit test/picture-preview-edges-db.test.ts
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { ServerType } from '@hono/node-server';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import pg from 'pg';
import sharp from 'sharp';

process.env.JWT_SECRET ??= 'picture-preview-test-only';
const target = process.env.DEFT_TEST_DATABASE_URL ?? '';
const safe = target !== '' && process.env.DATABASE_URL === target;
const skip = !safe && 'DEFT_TEST_DATABASE_URL must be the disposable DATABASE_URL';

const { db, closeDb } = await import('../src/lib/db.js');
const s = await import('@deft/db/schema');
const { createWebSession, revokeWebSession } = await import('../src/lib/web-sessions.js');
const { authMiddleware } = await import('../src/middleware/auth.js');
const { fileServingRoutes, uploadRoutes } = await import('../src/routes/upload.js');
const { localFileStore } = await import('../src/lib/file-store.js');
const { makePicturePreview, _setPicturePreviewChildForTest } = await import('../src/lib/picture-preview.js');
const { handlePicturePreview } = await import('../src/workers/handlers/picture-preview.js');

const org = `pp-${randomUUID()}`, owner = randomUUID(), member = randomUUID(), stranger = randomUUID(), guest = randomUUID();
const otherOrg = `pp-${randomUUID()}`, outsider = randomUUID();
const people = [owner, member, stranger, guest, outsider];
const space = randomUUID(), message = randomUUID(), publicSpace = randomUUID(), publicMessage = randomUUID();
let scripts = '';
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
  scripts = await mkdtemp(join(tmpdir(), 'preview-edges-'));
  await db.insert(s.orgs).values([org, otherOrg].map((id) => ({ id, name: 'Pictures', slug: id })));
  await db.insert(s.users).values(people.map((id) => ({ id, name: 'Picture person', email: `${id}@example.test` })));
  await db.insert(s.orgMembers).values(people.map((user_id) => ({ org_id: user_id === outsider ? otherOrg : org, user_id, role: user_id === guest ? 'guest' as const : 'member' as const })));
  await db.insert(s.spaces).values({ id: space, org_id: org, name: 'Private pictures', type: 'private', created_by: owner });
  await db.insert(s.spaces).values({ id: publicSpace, org_id: org, name: 'Public pictures', type: 'public', created_by: owner });
  await db.insert(s.spaceMembers).values({ space_id: publicSpace, user_id: owner });
  await db.insert(s.spaceMembers).values([owner, member].map((user_id) => ({ space_id: space, user_id })));
  await db.insert(s.messages).values({ id: message, org_id: org, space_id: space, user_id: owner, content: 'Pictures' });
  await db.insert(s.messages).values({ id: publicMessage, org_id: org, space_id: publicSpace, user_id: owner, content: 'Public' });
  for (const id of people) tokens[id] = (await createWebSession({ id, org_id: id === outsider ? otherOrg : org, email: `${id}@example.test` })).accessToken;
});

after(async () => {
  if (safe) {
    for (const key of stored) await localFileStore.delete(key);
    await db.execute(sql`DELETE FROM drive_file_versions WHERE org_id = ${org}`);
    await db.execute(sql`DELETE FROM drive_files WHERE org_id = ${org}`);
    await db.execute(sql`DELETE FROM drives WHERE org_id = ${org}`);
    for (const table of ['job_queue', 'message_attachments', 'attachment_derivatives', 'files', 'messages', 'spaces', 'web_sessions', 'org_members']) {
      if (table === 'spaces') await db.delete(s.spaceMembers).where(inArray(s.spaceMembers.space_id, [space, publicSpace]));
      await db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id IN (${org}, ${otherOrg})`);
    }
    await db.delete(s.orgs).where(inArray(s.orgs.id, [org, otherOrg]));
    await rm(scripts, { recursive: true, force: true });
    for (const id of people) await db.delete(s.users).where(eq(s.users.id, id));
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

const get = (id: string, who = member, preview = true, method = 'GET', token = tokens[who]) => fetch(`${base}/api/files/${id}`, {
  method, headers: { Authorization: `Bearer ${token}`, ...(preview ? { 'X-Deft-Picture': 'preview' } : {}) },
});
const jobs = async (id: string) => (await db.execute(sql`SELECT data FROM job_queue WHERE org_id = ${org} AND name = 'picture-preview' AND data->>'file_id' = ${id}`)).rows;
const runJob = (id: string, attempts = 1, signal?: AbortSignal) => handlePicturePreview({ id: 'job', name: 'picture-preview', attempts, signal, data: { org_id: org, file_id: id }, orgId: org });
const derivative = async (id: string) => (await db.select().from(s.attachmentDerivatives)
  .where(and(eq(s.attachmentDerivatives.file_id, id), eq(s.attachmentDerivatives.kind, 'preview'))))[0];
const bodyOf = async (response: Response) => Buffer.from(await response.arrayBuffer());


async function eventually(check: () => boolean | Promise<boolean>, message: string, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

/** How many of this process's open files are the stored `key`. */
function openHandles(key: string): number {
  return readdirSync('/proc/self/fd').filter((fd) => {
    try { return readlinkSync(`/proc/self/fd/${fd}`).endsWith(key); } catch { return false; }
  }).length;
}
const noProc = !existsSync('/proc/self/fd') && 'needs /proc';

/** A stand-in decoder: notes its temp folder in `<file>.log`, leaves a file there, then does `body`. */
async function decoder(name: string, body: string): Promise<{ file: string; folders: () => string[] }> {
  const file = join(scripts, `${name}.mjs`);
  await writeFile(file, `import { appendFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    writeFileSync(join(process.env.TMPDIR, 'left'), 'x');
    appendFileSync(${JSON.stringify(`${file}.log`)}, process.env.TMPDIR + '\\n');
    process.once('message', () => { ${body} });`);
  return { file, folders: () => (existsSync(`${file}.log`) ? readFileSync(`${file}.log`, 'utf8').split('\n').filter(Boolean) : []) };
}

test('HEAD answers the headers of GET and closes the file at once', { skip: skip || noProc }, async () => {
  const file = await upload(Buffer.alloc(8 * 1024 * 1024, 'orchard '), 'words.txt', 'text/plain');
  const picture = await upload(await photo(1200, 900).jpeg().toBuffer(), 'head.jpg', 'image/jpeg');
  await runJob(picture.id);
  const headers = (answer: Response) => [...answer.headers].filter(([name]) => !['date', 'connection', 'keep-alive'].includes(name));
  for (const id of [file.id, picture.id]) {
    const whole = await get(id);
    const length = (await bodyOf(whole)).length;
    const head = await get(id, member, true, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(length));
    assert.deepEqual(headers(head), headers(whole));
    assert.equal((await bodyOf(head)).length, 0);
  }
  await eventually(() => openHandles(file.storage_key) === 0, 'the file stayed open after HEAD', 2_000);
  assert.equal((await get(file.id, stranger, false, 'HEAD')).status, 404);
});

test('files of 0 bytes, below one piece and of exactly one piece arrive whole', { skip }, async () => {
  for (const size of [0, 1, 1000, 64 * 1024 - 1, 64 * 1024, 64 * 1024 + 1]) {
    const bytes = Buffer.alloc(size, 'quince ');
    const file = await upload(bytes, `size-${size}.txt`, 'text/plain');
    const answer = await get(file.id);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('content-length'), String(size));
    assert.ok((await bodyOf(answer)).equals(bytes), `${size} bytes`);
  }
});

test('a file cut short while it is sent ends as an error, and a reader that goes away frees the file', { skip: skip || noProc }, async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const bytes = Buffer.alloc(24 * 1024 * 1024, 'medlar ');
  const file = await upload(bytes, 'long.txt', 'text/plain');

  const gone = new AbortController();
  const left = await fetch(`${base}/api/files/${file.id}`, { headers: { Authorization: `Bearer ${tokens[member]}` }, signal: gone.signal });
  await left.body!.getReader().read();
  assert.equal(openHandles(file.storage_key), 1);
  gone.abort();
  await eventually(() => openHandles(file.storage_key) === 0, 'the file stayed open for a reader that left');

  const cut = await get(file.id);
  assert.equal(cut.status, 200);
  await truncate(join(localFileStore.rootDir, file.storage_key), bytes.length - 1000);
  await assert.rejects(cut.arrayBuffer());
  assert.ok(errors.mock.calls.some((call) => String(call.arguments[0]).includes('the transfer was ended')));
  assert.equal(openHandles(file.storage_key), 0);
});

test('access taken away while a preview is read: the preview is not sent', { skip }, async () => {
  const file = await upload(await photo(1200, 900).jpeg().toBuffer(), 'held.jpg', 'image/jpeg');
  await runJob(file.id);
  const memberOf = and(eq(s.spaceMembers.space_id, space), eq(s.spaceMembers.user_id, member));
  const inOrg = and(eq(s.orgMembers.org_id, org), eq(s.orgMembers.user_id, member));
  const cases: Array<[string, number, (token: string) => Promise<unknown>, () => Promise<unknown>]> = [
    ['removed from the chat', 404, () => db.delete(s.spaceMembers).where(memberOf), () => db.insert(s.spaceMembers).values({ space_id: space, user_id: member })],
    ['removed from the workspace', 401, () => db.update(s.orgMembers).set({ is_active: false }).where(inOrg), () => db.update(s.orgMembers).set({ is_active: true }).where(inOrg)],
    ['session ended', 401, (token) => revokeWebSession(token), async () => undefined],
    ['message deleted', 404, () => db.update(s.messages).set({ is_deleted: true }).where(eq(s.messages.id, message)), () => db.update(s.messages).set({ is_deleted: false }).where(eq(s.messages.id, message))],
    ['file blocked', 423, () => db.update(s.files).set({ processing_status: 'blocked' }).where(eq(s.files.id, file.id)), () => db.update(s.files).set({ processing_status: 'ready' }).where(eq(s.files.id, file.id))],
  ];
  const holder = new pg.Client({ connectionString: target });
  await holder.connect();
  try {
    for (const [name, status, change, restore] of cases) {
      const session = await createWebSession({ id: member, org_id: org, email: `${member}@example.test` });
      const allowed = await get(file.id, member, true, 'GET', session.accessToken);
      assert.equal(allowed.headers.get('content-type'), 'image/webp', name);
      await allowed.arrayBuffer();
      // The preview's row is held, so the request waits while it reads it.
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE attachment_derivatives IN ACCESS EXCLUSIVE MODE');
      const pending = get(file.id, member, true, 'GET', session.accessToken);
      try {
        await eventually(async () => (await holder.query(`SELECT 1 FROM pg_locks WHERE relation = 'attachment_derivatives'::regclass
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND NOT granted`)).rows.length > 0, `${name}: the preview was not read`);
        await change(name === 'session ended' ? session.refreshToken : '');
      } finally {
        await holder.query('ROLLBACK');
      }
      const answer = await pending;
      assert.equal(answer.status, status, name);
      assert.equal(answer.headers.get('x-deft-picture'), null, name);
      assert.match(answer.headers.get('content-type')!, /json/, name);
      await restore();
    }
  } finally {
    await holder.end();
  }
});

test('a preview is refused for a private drive file, an unjoined public room\'s guest and another workspace', { skip }, async () => {
  const bytes = await photo(1200, 900).jpeg().toBuffer();
  const shared = await upload(bytes, 'public.jpg', 'image/jpeg', `?message_id=${publicMessage}`);
  await runJob(shared.id);
  assert.equal((await get(shared.id, member)).headers.get('content-type'), 'image/webp', 'a member may look into a public room');
  for (const who of [guest, outsider]) {
    const refused = await get(shared.id, who);
    assert.equal(refused.status, 404);
    assert.equal(refused.headers.get('x-deft-picture'), null);
  }

  const drive = randomUUID(), driveFile = randomUUID();
  const kept = await upload(bytes, 'drive.jpg', 'image/jpeg', '');
  await runJob(kept.id);
  assert.ok((await derivative(kept.id))?.content);
  await db.update(s.files).set({ staged_expires_at: null }).where(eq(s.files.id, kept.id));
  await db.execute(sql`INSERT INTO drives (id, org_id, name, kind, owner_user_id, created_by) VALUES (${drive}, ${org}, 'Mine', 'personal', ${owner}, ${owner})`);
  await db.execute(sql`INSERT INTO drive_files (id, org_id, drive_id, name, current_file_id, created_by) VALUES (${driveFile}, ${org}, ${drive}, 'drive.jpg', ${kept.id}, ${owner})`);
  await db.execute(sql`INSERT INTO drive_file_versions (id, org_id, drive_file_id, file_id, version_number, created_by) VALUES (${randomUUID()}, ${org}, ${driveFile}, ${kept.id}, 1, ${owner})`);
  for (const who of [owner, member, outsider]) assert.equal((await get(kept.id, who)).status, 404);
});

test('an SVG has no preview, nor has a file whose bytes are not the picture it says; a wrong extension alone changes nothing', { skip }, async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="2000"><rect width="2000" height="2000"/></svg>');
  const words = Buffer.from('only words in here');
  const png = await photo(1200, 900).png().toBuffer();
  for (const [name, type, bytes, status] of [
    ['drawing.svg', 'image/svg+xml', svg, 423], ['drawing.png', 'image/png', svg, 423], ['png.jpg', 'image/jpeg', png, 423], ['words.png', 'image/png', words, 200],
  ] as const) {
    const file = await upload(bytes, name, type);
    assert.equal((await jobs(file.id)).length, 0, name);
    await runJob(file.id);
    assert.equal(await derivative(file.id), undefined, name);
    const answer = await get(file.id);
    assert.equal(answer.status, status, name);
    assert.equal(answer.headers.get('x-deft-picture'), null, name);
    if (status === 200) {
      assert.notEqual(answer.headers.get('content-type'), 'image/webp');
      assert.ok((await bodyOf(answer)).equals(bytes), name);
    }
  }
  const renamed = await upload(png, 'renamed.jpg', 'image/png');
  await runJob(renamed.id);
  assert.equal((await get(renamed.id)).headers.get('x-deft-picture'), '1200x900');
});

test('whole decodes are limited by their decoded bytes, long rows count as whole, and a turn does not', { skip }, async () => {
  const flat = (width: number, height: number, alpha = true) => {
    const picture = sharp({ create: { width, height, channels: 4, background: { r: 90, g: 120, b: 200, alpha: 0.5 } } });
    return alpha ? picture : picture.removeAlpha();
  };
  const [deepWhole, whole, longRows, turned, photoWhole, cmyk] = await Promise.all([
    flat(4000, 4000).toColourspace('rgb16').png({ progressive: true }).toBuffer(),
    flat(4000, 4000).png({ progressive: true }).toBuffer(),
    flat(16_000, 1000).toColourspace('rgb16').png().toBuffer(),
    flat(8000, 4000).withMetadata({ orientation: 6 }).toColourspace('rgb16').png().toBuffer(),
    flat(3600, 3600, false).jpeg({ progressive: true, chromaSubsampling: '4:4:4' }).toBuffer(),
    flat(4000, 4000, false).toColourspace('cmyk').jpeg({ progressive: true }).toBuffer(),
  ]);
  for (const [name, type, bytes, made] of [
    ['deep-whole.png', 'image/png', deepWhole!, false], ['whole.png', 'image/png', whole!, true],
    ['long-rows.png', 'image/png', longRows!, false], ['turned.png', 'image/png', turned!, true],
    ['whole.jpg', 'image/jpeg', photoWhole!, true], ['cmyk.jpg', 'image/jpeg', cmyk!, false],
  ] as const) {
    const file = await upload(bytes, name, type);
    await runJob(file.id);
    const row = await derivative(file.id);
    assert.equal(Boolean(row?.content), made, name);
    assert.ok(row?.metadata && 'width' in row.metadata, `${name} keeps its size`);
  }
});

test('a preview is kept only at 60 % of the file and 200 KB at most, after one try at a lower quality', { skip }, async () => {
  const noise = (width: number, sigma: number) => sharp({ create: { width, height: 800, channels: 3, background: '#888', noise: { type: 'gaussian', mean: 128, sigma } } });
  for (const [name, type, bytes, made] of [
    ['lower.png', 'image/png', await noise(800, 20).png().toBuffer(), true],
    ['lower.jpg', 'image/jpeg', await noise(1000, 30).jpeg({ quality: 75 }).toBuffer(), true],
    ['large.png', 'image/png', await noise(800, 60).png().toBuffer(), false],
    ['close.jpg', 'image/jpeg', await noise(800, 30).jpeg({ quality: 75 }).toBuffer(), false],
  ] as const) {
    const file = await upload(bytes, name, type);
    await runJob(file.id);
    const row = (await derivative(file.id))!;
    assert.equal(row.size_bytes > 0, made, name);
    assert.ok(row.size_bytes <= 200 * 1024 && row.size_bytes <= bytes.length * 0.6, `${name}: ${row.size_bytes} of ${bytes.length}`);
  }
});

test('a decoder that crashes is tried again, and its last try keeps the empty row', { skip }, async () => {
  const crash = await decoder('crash', "process.kill(process.pid, 'SIGKILL');");
  const file = await upload(await photo(1000, 800).jpeg().toBuffer(), 'crash.jpg', 'image/jpeg');
  try {
    _setPicturePreviewChildForTest({ file: crash.file });
    await assert.rejects(runJob(file.id, 1));
    assert.equal(await derivative(file.id), undefined);
    await runJob(file.id, 2);
    assert.equal((await derivative(file.id))?.content, '');
    assert.equal(crash.folders().length, 2);
    assert.equal(new Set(crash.folders()).size, 2, 'a temp folder each');
    for (const folder of crash.folders()) assert.equal(existsSync(folder), false, 'removed with what was left in it');
  } finally { _setPicturePreviewChildForTest(); }
});

test('a decoder past its time limit keeps the empty row at the first try', { skip }, async () => {
  const slow = await decoder('slow', 'setInterval(() => {}, 1000);');
  const file = await upload(await photo(1000, 800).jpeg().toBuffer(), 'slow.jpg', 'image/jpeg');
  try {
    _setPicturePreviewChildForTest({ file: slow.file, timeoutMs: 700 });
    await runJob(file.id, 1);
    assert.equal((await derivative(file.id))?.content, '');
    assert.equal(slow.folders().length, 1);
    assert.equal(existsSync(slow.folders()[0]!), false);
  } finally { _setPicturePreviewChildForTest(); }
});

test('a job that is ended keeps no row, even on its last try, and starts no decoder once ended', { skip }, async () => {
  const held = await decoder('held', 'setInterval(() => {}, 1000);');
  const file = await upload(await photo(1000, 800).jpeg().toBuffer(), 'ended.jpg', 'image/jpeg');
  try {
    _setPicturePreviewChildForTest({ file: held.file });
    const ended = new AbortController();
    const running = runJob(file.id, 2, ended.signal);
    void running.catch(() => undefined);
    await eventually(() => held.folders().length === 1, 'the decoder did not start');
    ended.abort(new Error('The worker is stopping'));
    await assert.rejects(running, /The worker is stopping/);
    assert.equal(await derivative(file.id), undefined);
    assert.equal(existsSync(held.folders()[0]!), false);
    assert.equal(getEventListeners(ended.signal, 'abort').length, 0);

    await assert.rejects(makePicturePreview(org, file.id, ended.signal, true), /The worker is stopping/);
    assert.equal(held.folders().length, 1, 'no second decoder');
    assert.equal(await derivative(file.id), undefined);
  } finally { _setPicturePreviewChildForTest(); }
});

test('a decoder that cannot start leaves no timer, listener or folder behind', { skip }, async (t) => {
  const file = await upload(await photo(1000, 800).jpeg().toBuffer(), 'unstarted.jpg', 'image/jpeg');
  const before = readdirSync(tmpdir()).filter((name) => name.startsWith('deft-picture-'));
  const timers = t.mock.method(globalThis, 'setTimeout');
  // Told of the failure by 'error' alone.
  const emit = ChildProcess.prototype.emit;
  t.mock.method(ChildProcess.prototype, 'emit', function (this: ChildProcess, name: string, ...args: unknown[]) {
    return name === 'close' ? false : Reflect.apply(emit, this, [name, ...args]);
  });
  const execPath = process.execPath;
  const signal = new AbortController().signal;
  try {
    _setPicturePreviewChildForTest({ timeoutMs: 29_123 });
    process.execPath = '/nonexistent/node';
    await assert.rejects(makePicturePreview(org, file.id, signal), /ENOENT/);
  } finally {
    process.execPath = execPath;
    _setPicturePreviewChildForTest();
  }
  const timer = timers.mock.calls.find((call) => call.arguments[1] === 29_123)!.result as unknown as { _destroyed: boolean };
  assert.equal(timer._destroyed, true);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.deepEqual(readdirSync(tmpdir()).filter((name) => name.startsWith('deft-picture-')), before);
});
