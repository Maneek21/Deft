import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';

// Route tests use a disposable disk directory and an in-memory Drizzle seam.
test('emoji upload and delivery enforce raster bytes and workspace membership', async t => {
  const dir = join(process.cwd(), 'uploads', 'emoji');
  // Where emoji were kept before they moved next to every other file (169).
  const previousDir = join(process.cwd(), '..', '..', 'uploads', 'emoji');
  await mkdir(dir, { recursive: true });
  await mkdir(previousDir, { recursive: true });
  const ownedFiles = new Set<string>();
  t.after(async () => { for (const name of ownedFiles) for (const folder of [dir, previousDir]) await rm(join(folder, name), { force: true }); });
  const rows: any[] = [];
  // Evaluate Drizzle's org and URL predicates against the fixture rows.
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const dialect = new PgDialect();
  const selected = (condition: any) => {
    const params = dialect.sqlToQuery(condition).params;
    return rows.filter(row => params.every((p: unknown) => Object.values(row).includes(p)));
  };
  mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: { db: {
    select: () => ({ from: () => ({ where: (condition: any) => {
      const result = selected(condition); return Object.assign(Promise.resolve(result), { limit: async () => result.slice(0, 1) });
    } }) }),
    insert: () => ({ values: (value: any) => ({ returning: async () => { const row = { ...value, id: randomUUID() }; rows.push(row); return [row]; } }) }),
    delete: () => ({ where: async (condition: any) => { for (const row of selected(condition)) rows.splice(rows.indexOf(row), 1); } }),
  } } });
  class WorkspaceLimitError extends Error {}
  const reserved: string[] = [];
  let storageFull = false;
  mock.module(new URL('../src/lib/workspace-limits.js', import.meta.url).href, { namedExports: {
    WorkspaceLimitError, isDiskFullError: () => false, limitResponse: (c: any) => c.json({ code: 'STORAGE_FULL' }, 413),
    reserveStorage: async (root: string) => { reserved.push(root); if (storageFull) throw new WorkspaceLimitError(); return () => {}; },
    storageFullError: () => new Error(), storageLimitApplies: () => false,
  } });
  mock.module(new URL('../src/lib/org-membership.js', import.meta.url).href, { namedExports: {
    getActiveOrgMembership: async () => ({ id: 'membership-1', role: 'member' }),
  } });
  const { emojiRoutes, emojiFileRoutes } = await import('../src/routes/emoji.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    const org = c.req.header('test-org');
    if (!org) return c.json({ code: 'NO_TOKEN' }, 401);
    c.set('user', { id: 'member', org_id: org, email: 'test@example.test', sid: 'session' });
    await next();
  });
  app.route('/api/emoji', emojiRoutes); app.route('/api/files/emoji', emojiFileRoutes);
  const upload = (bytes: Buffer, name: string, filename = 'lie.html') => {
    const body = new FormData(); body.set('name', name); body.set('file', new Blob([new Uint8Array(bytes)], { type: 'text/html' }), filename);
    return app.request('/api/emoji', { method: 'POST', body, headers: { 'test-org': 'one' } });
  };
  for (const [type, hex] of [['png', '89504e470d0a1a0a'], ['jpeg', 'ffd8ffe0'], ['gif', '474946383961'], ['webp', '524946460c0000005745425056503820']]) {
    const bytes = Buffer.from(hex!, 'hex');
    const response = await upload(bytes, type!); assert.equal(response.status, 201);
    const row = await response.json() as any;
    ownedFiles.add(row.image_url.split('/').at(-1));
    const image = await app.request(row.image_url, { headers: { 'test-org': 'one' } });
    assert.equal(image.status, 200); assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes);
    assert.equal(image.headers.get('content-type'), `image/${type}`);
    assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(image.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.match(image.headers.get('content-disposition')!, /^inline; filename="emoji\.(png|jpg|gif|webp)"$/);
    assert.equal((await app.request(row.image_url)).status, 401);
    assert.equal((await app.request(row.image_url, { headers: { 'test-org': 'two' } })).status, 404);
    const filename = row.image_url.split('/').at(-1);
    assert.deepEqual(await readFile(join(dir, filename)), bytes);
    await assert.rejects(readFile(join(previousDir, filename)), 'a new emoji is not written to the previous folder');
    assert.equal((await app.request(`/api/emoji/${row.id}`, { method: 'DELETE', headers: { 'test-org': 'one' } })).status, 200);
    await assert.rejects(readFile(join(dir, filename)));
  }
  for (const [body, filename] of [['<html><script>alert(1)</script></html>', 'x.html'], ['<svg onload="alert(1)"/>', 'x.svg'], ['<html>bad</html>', 'x.png']]) {
    const before = await readdir(dir);
    assert.equal((await upload(Buffer.from(body!), 'invalid', filename)).status, 400);
    assert.equal(rows.length, 0); assert.deepEqual(await readdir(dir), before);
  }
  // The limit is measured where the file goes; when it is reached, nothing is kept.
  assert.deepEqual([...new Set(reserved)], [dir]);
  const beforeFull = await readdir(dir);
  storageFull = true;
  const refused = await upload(Buffer.from('474946383961', 'hex'), 'full');
  storageFull = false;
  assert.equal(refused.status, 413);
  assert.equal(((await refused.json()) as any).code, 'STORAGE_FULL');
  assert.equal(rows.length, 0); assert.deepEqual(await readdir(dir), beforeFull);

  // An emoji saved before the move still shows, for its own workspace only, and deleting it removes its file.
  const earlier = `${randomUUID()}.gif`;
  const earlierBytes = Buffer.from('474946383961', 'hex');
  ownedFiles.add(earlier);
  await writeFile(join(previousDir, earlier), earlierBytes);
  const earlierRow = { id: randomUUID(), org_id: 'one', image_url: `/api/files/emoji/${earlier}`, uploaded_by: 'member' };
  rows.push(earlierRow);
  const shown = await app.request(earlierRow.image_url, { headers: { 'test-org': 'one' } });
  assert.equal(shown.status, 200);
  assert.deepEqual(Buffer.from(await shown.arrayBuffer()), earlierBytes);
  assert.equal((await app.request(earlierRow.image_url, { headers: { 'test-org': 'two' } })).status, 404);
  assert.equal((await app.request(`/api/emoji/${earlierRow.id}`, { method: 'DELETE', headers: { 'test-org': 'one' } })).status, 200);
  await assert.rejects(readFile(join(previousDir, earlier)), { code: 'ENOENT' });
  assert.equal(rows.length, 0);

  const filename = `${randomUUID()}.html`;
  ownedFiles.add(filename);
  await writeFile(join(dir, filename), '<html>legacy</html>');
  rows.push({ id: randomUUID(), org_id: 'one', image_url: `/api/files/emoji/${filename}` });
  assert.equal((await app.request(rows[0].image_url, { headers: { 'test-org': 'one' } })).status, 404);
  await writeFile(join(dir, filename), Buffer.from('474946383961', 'hex'));
  assert.equal((await app.request(rows[0].image_url, { headers: { 'test-org': 'one' } })).headers.get('content-type'), 'image/gif');
  rows.push({ id: randomUUID(), org_id: 'one', image_url: '/api/files/emoji/..%2Foutside.png' });
  assert.equal((await app.request(rows[1].image_url, { headers: { 'test-org': 'one' } })).status, 404);
});
