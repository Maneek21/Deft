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
  const rolesByUser: Record<string, string> = {
    member: 'member',
    creator: 'member',
    'other-member': 'member',
    admin: 'admin',
    owner: 'owner',
  };
  mock.module(new URL('../src/lib/org-membership.js', import.meta.url).href, { namedExports: {
    getActiveOrgMembership: async (_orgId: string, userId: string) => {
      const role = rolesByUser[userId];
      return role ? { id: `membership-${userId}`, role } : null;
    },
  } });
  const { emojiRoutes, emojiFileRoutes } = await import('../src/routes/emoji.js');
  const app = new Hono();
  app.use('*', async (c, next) => {
    const org = c.req.header('test-org');
    if (!org) return c.json({ code: 'NO_TOKEN' }, 401);
    const userId = c.req.header('test-user') ?? 'member';
    c.set('user', { id: userId, org_id: org, email: 'test@example.test', sid: 'session' });
    await next();
  });
  app.route('/api/emoji', emojiRoutes); app.route('/api/files/emoji', emojiFileRoutes);
  const upload = (bytes: Buffer, name: string, filename = 'lie.html', user = 'member') => {
    const body = new FormData(); body.set('name', name); body.set('file', new Blob([new Uint8Array(bytes)], { type: 'text/html' }), filename);
    return app.request('/api/emoji', { method: 'POST', body, headers: { 'test-org': 'one', 'test-user': user } });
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
  rows.length = 0;

  // Duplicate org+name returns 409 NAME_TAKEN without writing a second file.
  const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
  const firstDup = await upload(pngHeader, 'dup_fox', 'fox.png', 'creator');
  assert.equal(firstDup.status, 201);
  const dupRow = await firstDup.json() as any;
  ownedFiles.add(dupRow.image_url.split('/').at(-1));
  const filesBeforeDup = await readdir(dir);
  const secondDup = await upload(pngHeader, 'dup_fox', 'fox.png', 'creator');
  assert.equal(secondDup.status, 409);
  assert.equal(((await secondDup.json()) as any).code, 'NAME_TAKEN');
  assert.deepEqual(await readdir(dir), filesBeforeDup);

  // Non-creator member DELETE returns 403 while creator, admin, and owner succeed; deleted file returns 404 with private, no-store.
  const forbiddenDel = await app.request(`/api/emoji/${dupRow.id}`, { method: 'DELETE', headers: { 'test-org': 'one', 'test-user': 'other-member' } });
  assert.equal(forbiddenDel.status, 403);
  assert.equal(((await forbiddenDel.json()) as any).code, 'FORBIDDEN');
  assert.equal((await app.request(dupRow.image_url, { headers: { 'test-org': 'one', 'test-user': 'creator' } })).status, 200);

  const creatorDel = await app.request(`/api/emoji/${dupRow.id}`, { method: 'DELETE', headers: { 'test-org': 'one', 'test-user': 'creator' } });
  assert.equal(creatorDel.status, 200);
  const deletedFileRes = await app.request(dupRow.image_url, { headers: { 'test-org': 'one', 'test-user': 'creator' } });
  assert.equal(deletedFileRes.status, 404);
  assert.equal(deletedFileRes.headers.get('cache-control'), 'private, no-store');

  for (const moderator of ['admin', 'owner'] as const) {
    const uploaded = await upload(pngHeader, `mod_${moderator}`, 'fox.png', 'creator');
    assert.equal(uploaded.status, 201);
    const modRow = await uploaded.json() as any;
    ownedFiles.add(modRow.image_url.split('/').at(-1));
    const modDel = await app.request(`/api/emoji/${modRow.id}`, { method: 'DELETE', headers: { 'test-org': 'one', 'test-user': moderator } });
    assert.equal(modDel.status, 200);
    const afterModDel = await app.request(modRow.image_url, { headers: { 'test-org': 'one', 'test-user': moderator } });
    assert.equal(afterModDel.status, 404);
    assert.equal(afterModDel.headers.get('cache-control'), 'private, no-store');
  }

  // Exact 256 KiB boundary: 262,144 bytes passes; 262,145 bytes returns 400 FILE_TOO_LARGE.
  const exactMax = Buffer.alloc(262_144);
  pngHeader.copy(exactMax, 0);
  const maxOkRes = await upload(exactMax, 'exact_256k', 'max.png', 'creator');
  assert.equal(maxOkRes.status, 201);
  const maxRow = await maxOkRes.json() as any;
  ownedFiles.add(maxRow.image_url.split('/').at(-1));
  const maxRead = await app.request(maxRow.image_url, { headers: { 'test-org': 'one', 'test-user': 'creator' } });
  assert.equal(maxRead.status, 200);
  assert.equal(maxRead.headers.get('cache-control'), 'private, no-store');
  assert.equal((await app.request(`/api/emoji/${maxRow.id}`, { method: 'DELETE', headers: { 'test-org': 'one', 'test-user': 'creator' } })).status, 200);

  const overMax = Buffer.alloc(262_145);
  pngHeader.copy(overMax, 0);
  const filesBeforeOver = await readdir(dir);
  const overRes = await upload(overMax, 'over_256k', 'over.png', 'creator');
  assert.equal(overRes.status, 400);
  assert.equal(((await overRes.json()) as any).code, 'FILE_TOO_LARGE');
  assert.deepEqual(await readdir(dir), filesBeforeOver);
});
