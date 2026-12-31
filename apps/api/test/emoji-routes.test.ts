import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length, 0);
  header.write(type, 4, 4, 'latin1');
  return Buffer.concat([header, payload, Buffer.alloc(4)]);
}

function makePng(width: number, height: number, extraPayloadBytes = 0): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const chunks = [PNG_SIG, pngChunk('IHDR', ihdr)];
  if (extraPayloadBytes > 0) {
    chunks.push(pngChunk('IDAT', Buffer.alloc(extraPayloadBytes)));
  }
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function makeJpeg(width: number, height: number): Buffer {
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(11, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1;
  sof[10] = 1;
  sof[11] = 0x11;
  sof[12] = 0;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
}

function makeGif(
  width: number,
  height: number,
  frameCount = 1,
  frameSpec?: { left?: number; top?: number; width?: number; height?: number },
  preFrameExtensions: Buffer[] = [],
): Buffer {
  const header = Buffer.alloc(13);
  header.write('GIF89a', 0, 6, 'latin1');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  const parts: Buffer[] = [header, ...preFrameExtensions];
  for (let i = 0; i < frameCount; i += 1) {
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(frameSpec?.left ?? 0, 1);
    desc.writeUInt16LE(frameSpec?.top ?? 0, 3);
    desc.writeUInt16LE(frameSpec?.width ?? width, 5);
    desc.writeUInt16LE(frameSpec?.height ?? height, 7);
    parts.push(desc, Buffer.from([0x02, 0x02, 0x4c, 0x01, 0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

const VP8L_ENCODED_DATA = Buffer.from('0710fd8ffe0722a2ff01', 'hex');

function makeWebp(width: number, height: number): Buffer {
  const vp8x = Buffer.alloc(10);
  vp8x[4] = (width - 1) & 0xff;
  vp8x[5] = ((width - 1) >> 8) & 0xff;
  vp8x[6] = ((width - 1) >> 16) & 0xff;
  vp8x[7] = (height - 1) & 0xff;
  vp8x[8] = ((height - 1) >> 8) & 0xff;
  vp8x[9] = ((height - 1) >> 16) & 0xff;
  const vp8xHeader = Buffer.alloc(8);
  vp8xHeader.write('VP8X', 0, 4, 'latin1');
  vp8xHeader.writeUInt32LE(vp8x.length, 4);

  const bsW = Math.min(Math.max(1, width), 16_384);
  const bsH = Math.min(Math.max(1, height), 16_384);
  const vp8lHeaderBytes = Buffer.alloc(5);
  vp8lHeaderBytes[0] = 0x2f;
  const packed = ((bsW - 1) & 0x3fff) | (((bsH - 1) & 0x3fff) << 14);
  vp8lHeaderBytes.writeUInt32LE(packed >>> 0, 1);
  const vp8l = Buffer.concat([vp8lHeaderBytes, VP8L_ENCODED_DATA]);
  const vp8lHeader = Buffer.alloc(8);
  vp8lHeader.write('VP8L', 0, 4, 'latin1');
  vp8lHeader.writeUInt32LE(vp8l.length, 4);
  const vp8lPad = vp8l.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);

  const body = Buffer.concat([
    Buffer.from('WEBP', 'latin1'),
    vp8xHeader,
    vp8x,
    vp8lHeader,
    vp8l,
    vp8lPad,
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 4, 'latin1');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

// Route tests use a disposable disk directory and an in-memory Drizzle seam.
test('emoji upload and delivery enforce raster bytes, dimensions, and workspace membership', async t => {
  const dir = join(process.cwd(), 'uploads', 'emoji');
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
    demoted: 'member',
    guest: 'guest',
    admin: 'admin',
    owner: 'owner',
  };
  mock.module(new URL('../src/lib/org-membership.js', import.meta.url).href, { namedExports: {
    getActiveOrgMembership: async (_orgId: string, userId: string) => {
      const role = rolesByUser[userId];
      return role ? { id: `membership-${userId}`, role } : null;
    },
  } });
  mock.module(new URL('../src/lib/people-visibility.js', import.meta.url).href, { namedExports: {
    peopleViewer: async (orgId: string, userId: string) => {
      const role = rolesByUser[userId];
      return { orgId, userId, guest: !role || role === 'guest' };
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

  const validPng = makePng(16, 16);
  const validJpeg = makeJpeg(16, 16);
  const validGif = makeGif(16, 16);
  const validWebp = makeWebp(16, 16);

  for (const [type, bytes] of [['png', validPng], ['jpeg', validJpeg], ['gif', validGif], ['webp', validWebp]] as const) {
    const response = await upload(bytes, type); assert.equal(response.status, 201);
    const row = await response.json() as any;
    ownedFiles.add(row.image_url.split('/').at(-1));
    const image = await app.request(row.image_url, { headers: { 'test-org': 'one' } });
    assert.equal(image.status, 200); assert.deepEqual(Buffer.from(await image.arrayBuffer()), bytes);
    assert.equal(image.headers.get('content-type'), `image/${type}`);
    assert.equal(image.headers.get('cache-control'), 'private, no-store');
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

  // Guest role enforcement and live role demotion on GET /api/emoji and GET /api/files/emoji/:filename.
  const roleRes = await upload(validPng, 'role_check', 'role.png', 'creator');
  assert.equal(roleRes.status, 201);
  const roleRow = await roleRes.json() as any;
  ownedFiles.add(roleRow.image_url.split('/').at(-1));

  const guestList = await app.request('/api/emoji', { headers: { 'test-org': 'one', 'test-user': 'guest' } });
  assert.equal(guestList.status, 200);
  assert.equal(guestList.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await guestList.json(), []);

  const missingFile = await app.request(`/api/files/emoji/${randomUUID()}.png`, { headers: { 'test-org': 'one', 'test-user': 'member' } });
  assert.equal(missingFile.status, 404);
  assert.equal(missingFile.headers.get('cache-control'), 'private, no-store');
  const missingFileBody = await missingFile.json();

  const guestFile = await app.request(roleRow.image_url, { headers: { 'test-org': 'one', 'test-user': 'guest' } });
  assert.equal(guestFile.status, 404);
  assert.equal(guestFile.headers.get('cache-control'), missingFile.headers.get('cache-control'));
  assert.deepEqual(await guestFile.json(), missingFileBody);

  const memberFile = await app.request(roleRow.image_url, { headers: { 'test-org': 'one', 'test-user': 'member' } });
  assert.equal(memberFile.status, 200);
  assert.equal(memberFile.headers.get('cache-control'), 'private, no-store');

  const beforeDemoteFile = await app.request(roleRow.image_url, { headers: { 'test-org': 'one', 'test-user': 'demoted' } });
  assert.equal(beforeDemoteFile.status, 200);
  assert.equal(beforeDemoteFile.headers.get('cache-control'), 'private, no-store');

  rolesByUser.demoted = 'guest';
  const afterDemoteFile = await app.request(roleRow.image_url, { headers: { 'test-org': 'one', 'test-user': 'demoted' } });
  assert.equal(afterDemoteFile.status, 404);
  assert.equal(afterDemoteFile.headers.get('cache-control'), missingFile.headers.get('cache-control'));
  assert.deepEqual(await afterDemoteFile.json(), missingFileBody);

  const afterDemoteList = await app.request('/api/emoji', { headers: { 'test-org': 'one', 'test-user': 'demoted' } });
  assert.equal(afterDemoteList.status, 200);
  assert.equal(afterDemoteList.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await afterDemoteList.json(), []);

  assert.equal((await app.request(`/api/emoji/${roleRow.id}`, { method: 'DELETE', headers: { 'test-org': 'one', 'test-user': 'creator' } })).status, 200);

  // Dimension limits (1024x1024 passes; 1025x16 and 20000x20000 fail for PNG/JPEG/GIF/WebP) and animated frame bombs fail.
  const maxDimRes = await upload(makePng(1024, 1024), 'max_1024', 'max.png', 'creator');
  assert.equal(maxDimRes.status, 201);
  const maxDimRow = await maxDimRes.json() as any;
  ownedFiles.add(maxDimRow.image_url.split('/').at(-1));
  assert.equal((await app.request(maxDimRow.image_url, { headers: { 'test-org': 'one', 'test-user': 'member' } })).status, 200);
  assert.equal((await app.request(`/api/emoji/${maxDimRow.id}`, { method: 'DELETE', headers: { 'test-org': 'one', 'test-user': 'creator' } })).status, 200);

  const offsetGif = makeGif(16, 16, 1, { left: 16_368, top: 16_368, width: 16, height: 16 });
  const oversizedAnimatedGif = makeGif(1024, 1024, 10);
  const emptyNetscapeGif = makeGif(16, 16, 1, undefined, [
    Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0', 'latin1'), 0x00]),
  ]);
  const shortGceGif = makeGif(16, 16, 1, undefined, [
    Buffer.from([0x21, 0xf9, 0x02, 0x00, 0x00, 0x00]),
  ]);

  const oversizedUploads: Array<[string, Buffer, string]> = [
    ['png_1025', makePng(1025, 16), 'big.png'],
    ['png_20k', makePng(20_000, 20_000), 'huge.png'],
    ['jpg_1025', makeJpeg(1025, 16), 'big.jpg'],
    ['jpg_20k', makeJpeg(20_000, 20_000), 'huge.jpg'],
    ['gif_1025', makeGif(1025, 16), 'big.gif'],
    ['gif_20k', makeGif(20_000, 20_000), 'huge.gif'],
    ['gif_offset', offsetGif, 'offset.gif'],
    ['webp_1025', makeWebp(1025, 16), 'big.webp'],
    ['webp_20k', makeWebp(20_000, 20_000), 'huge.webp'],
    ['gif_frames', oversizedAnimatedGif, 'frames.gif'],
    ['gif_empty_netscape', emptyNetscapeGif, 'empty-netscape.gif'],
    ['gif_short_gce', shortGceGif, 'short-gce.gif'],
  ];
  for (const [name, bytes, fileName] of oversizedUploads) {
    const before = await readdir(dir);
    const res = await upload(bytes, name, fileName, 'creator');
    assert.equal(res.status, 400, name);
    assert.equal(((await res.json()) as any).code, 'VALIDATION_ERROR', name);
    assert.equal(rows.length, 0, name);
    assert.deepEqual(await readdir(dir), before, name);
  }

  // Pre-existing stored files violating dimension, frame-offset, frame-budget, or extension framing limits are refused at delivery with 404.
  for (const [label, ext, payload] of [
    ['oversized PNG', 'png', makePng(20_000, 20_000)],
    ['out-of-bounds offset GIF', 'gif', offsetGif],
    ['oversized animated GIF', 'gif', oversizedAnimatedGif],
    ['malformed NETSCAPE2.0 GIF', 'gif', emptyNetscapeGif],
    ['malformed short GCE GIF', 'gif', shortGceGif],
  ] as const) {
    const storedName = `${randomUUID()}.${ext}`;
    ownedFiles.add(storedName);
    await writeFile(join(dir, storedName), payload);
    rows.push({ id: randomUUID(), org_id: 'one', image_url: `/api/files/emoji/${storedName}`, uploaded_by: 'creator' });
    const storedRes = await app.request(`/api/files/emoji/${storedName}`, { headers: { 'test-org': 'one', 'test-user': 'member' } });
    assert.equal(storedRes.status, 404, label);
    assert.equal(storedRes.headers.get('cache-control'), 'private, no-store', label);
    assert.deepEqual(await storedRes.json(), missingFileBody, label);
    rows.length = 0;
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
  const refused = await upload(validGif, 'full');
  storageFull = false;
  assert.equal(refused.status, 413);
  assert.equal(((await refused.json()) as any).code, 'STORAGE_FULL');
  assert.equal(rows.length, 0); assert.deepEqual(await readdir(dir), beforeFull);

  // An emoji saved before the move still shows, for its own workspace only, and deleting it removes its file.
  const earlier = `${randomUUID()}.gif`;
  ownedFiles.add(earlier);
  await writeFile(join(previousDir, earlier), validGif);
  const earlierRow = { id: randomUUID(), org_id: 'one', image_url: `/api/files/emoji/${earlier}`, uploaded_by: 'member' };
  rows.push(earlierRow);
  const shown = await app.request(earlierRow.image_url, { headers: { 'test-org': 'one' } });
  assert.equal(shown.status, 200);
  assert.deepEqual(Buffer.from(await shown.arrayBuffer()), validGif);
  assert.equal((await app.request(earlierRow.image_url, { headers: { 'test-org': 'two' } })).status, 404);
  assert.equal((await app.request(`/api/emoji/${earlierRow.id}`, { method: 'DELETE', headers: { 'test-org': 'one' } })).status, 200);
  await assert.rejects(readFile(join(previousDir, earlier)), { code: 'ENOENT' });
  assert.equal(rows.length, 0);

  const filename = `${randomUUID()}.html`;
  ownedFiles.add(filename);
  await writeFile(join(dir, filename), '<html>legacy</html>');
  rows.push({ id: randomUUID(), org_id: 'one', image_url: `/api/files/emoji/${filename}` });
  assert.equal((await app.request(rows[0].image_url, { headers: { 'test-org': 'one' } })).status, 404);
  await writeFile(join(dir, filename), validGif);
  assert.equal((await app.request(rows[0].image_url, { headers: { 'test-org': 'one' } })).headers.get('content-type'), 'image/gif');
  rows.push({ id: randomUUID(), org_id: 'one', image_url: '/api/files/emoji/..%2Foutside.png' });
  assert.equal((await app.request(rows[1].image_url, { headers: { 'test-org': 'one' } })).status, 404);
  rows.length = 0;

  // Duplicate org+name returns 409 NAME_TAKEN without writing a second file.
  const firstDup = await upload(validPng, 'dup_fox', 'fox.png', 'creator');
  assert.equal(firstDup.status, 201);
  const dupRow = await firstDup.json() as any;
  ownedFiles.add(dupRow.image_url.split('/').at(-1));
  const filesBeforeDup = await readdir(dir);
  const secondDup = await upload(validPng, 'dup_fox', 'fox.png', 'creator');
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
    const uploaded = await upload(validPng, `mod_${moderator}`, 'fox.png', 'creator');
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
  const exactMax = makePng(16, 16, 262_144 - 57);
  assert.equal(exactMax.length, 262_144);
  const maxOkRes = await upload(exactMax, 'exact_256k', 'max.png', 'creator');
  assert.equal(maxOkRes.status, 201);
  const maxRow = await maxOkRes.json() as any;
  ownedFiles.add(maxRow.image_url.split('/').at(-1));
  const maxRead = await app.request(maxRow.image_url, { headers: { 'test-org': 'one', 'test-user': 'creator' } });
  assert.equal(maxRead.status, 200);
  assert.equal(maxRead.headers.get('cache-control'), 'private, no-store');
  assert.equal((await app.request(`/api/emoji/${maxRow.id}`, { method: 'DELETE', headers: { 'test-org': 'one', 'test-user': 'creator' } })).status, 200);

  const overMax = makePng(16, 16, 262_145 - 57);
  assert.equal(overMax.length, 262_145);
  const filesBeforeOver = await readdir(dir);
  const overRes = await upload(overMax, 'over_256k', 'over.png', 'creator');
  assert.equal(overRes.status, 400);
  assert.equal(((await overRes.json()) as any).code, 'FILE_TOO_LARGE');
  assert.deepEqual(await readdir(dir), filesBeforeOver);
});
