import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createAgentChannelRateLimiter } from '../src/middleware/rate-limit.js';
import { isPublicApiRequest, matchesTemplate } from '../src/middleware/request-gate.js';
import { corsAllowedWebOrigins, socketOriginAllowed } from '../src/lib/web-origins.js';
import {
  hasVerifiedPeopleRole,
  markVerifiedPeopleRole,
  peopleViewerFromUser,
} from '../src/lib/people-visibility.js';
import { LocalFileStore, StoredFileChangedError } from '../src/lib/file-store.js';
import { containsKnownValue, knownValuesPattern, scrubMessage } from '../src/lib/telemetry/scrub.js';
import { searchPeopleGroupStatement, searchRouteDocumentsQuery } from '../src/routes/search.js';

const dialect = new PgDialect();

test('createAgentChannelRateLimiter enforces per-IP 401 bucket and per-IP concurrency cap', async () => {
  let nowMs = 1_000_000;
  const limiter = createAgentChannelRateLimiter({
    limit: 100,
    failedAuthIpLimit: 2,
    maxConcurrentPerIp: 2,
    windowMs: 60_000,
    maxBuckets: 4,
    now: () => nowMs,
    resolveIp: (c) => c.req.header('x-test-ip') ?? '198.51.100.1',
  });

  // 1) Rotating bearer tokens cannot bypass per-IP 401 cap.
  const app = new Hono();
  app.use('*', limiter);
  app.get('/ch', (c) => c.json({ error: 'nope' }, 401));

  assert.equal((await app.request('/ch', { headers: { authorization: 'Bearer bad-1', 'x-test-ip': '203.0.113.10' } })).status, 401);
  assert.equal((await app.request('/ch', { headers: { authorization: 'Bearer bad-2', 'x-test-ip': '203.0.113.10' } })).status, 401);
  const blocked = await app.request('/ch', { headers: { authorization: 'Bearer bad-3', 'x-test-ip': '203.0.113.10' } });
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json() as { code: string }).code, 'AGENT_CHANNEL_RATE_LIMITED');
  assert.ok(blocked.headers.get('Retry-After'));

  // A different IP stays unaffected.
  assert.equal((await app.request('/ch', { headers: { authorization: 'Bearer bad-4', 'x-test-ip': '203.0.113.11' } })).status, 401);

  // Window advance restores the blocked IP.
  nowMs += 60_000;
  assert.equal((await app.request('/ch', { headers: { authorization: 'Bearer bad-5', 'x-test-ip': '203.0.113.10' } })).status, 401);

  // 2) Per-IP concurrency cap rejects excess in-flight requests even with distinct bearer tokens.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const slowApp = new Hono();
  slowApp.use('*', createAgentChannelRateLimiter({
    limit: 100,
    failedAuthIpLimit: 100,
    maxConcurrentPerIp: 2,
    windowMs: 60_000,
    now: () => nowMs,
    resolveIp: (c) => c.req.header('x-test-ip') ?? '198.51.100.2',
  }));
  slowApp.get('/slow', async (c) => {
    await gate;
    return c.json({ ok: true });
  });

  const p1 = slowApp.request('/slow', { headers: { authorization: 'Bearer c1' } });
  const p2 = slowApp.request('/slow', { headers: { authorization: 'Bearer c2' } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const p3 = await slowApp.request('/slow', { headers: { authorization: 'Bearer c3' } });
  assert.equal(p3.status, 429);
  assert.equal(p3.headers.get('Retry-After'), '1');
  release();
  assert.equal((await p1).status, 200);
  assert.equal((await p2).status, 200);

  // Slot released after completion.
  assert.equal((await slowApp.request('/slow', { headers: { authorization: 'Bearer c4' } })).status, 200);
});

test('createAgentChannelRateLimiter evicts saturated buckets in bounded time', async () => {
  const nowMs = 5_000_000;
  const limiter = createAgentChannelRateLimiter({
    limit: 100,
    failedAuthIpLimit: 1,
    maxBuckets: 500,
    windowMs: 60_000,
    now: () => nowMs,
    resolveIp: (c) => c.req.header('x-test-ip') ?? '198.51.100.1',
  });
  const app = new Hono();
  app.use('*', limiter);
  app.get('/fail', (c) => c.json({ error: 'nope' }, 401));

  // Saturate then insert many more unique IPs within the same window.
  const start = performance.now();
  for (let i = 0; i < 1500; i++) {
    const res = await app.request('/fail', { headers: { 'x-test-ip': `10.0.${Math.floor(i / 256)}.${i % 256}` } });
    assert.equal(res.status, 401);
  }
  assert.ok(performance.now() - start < 2_000, 'saturated bucket eviction should stay fast');
});

test('request-gate pre-split route matching preserves public and gated behavior', () => {
  assert.equal(isPublicApiRequest('post', '/api/agent-webhooks/abc'), true);
  assert.equal(isPublicApiRequest('GET', '/api/agent-webhooks/abc'), false);
  assert.equal(isPublicApiRequest('GET', '/api/ics/feed/tok123'), true);
  assert.equal(isPublicApiRequest('HEAD', '/api/ics/feed/tok123'), true);
  assert.equal(isPublicApiRequest('POST', '/api/ics/feed/tok123'), false);
  assert.equal(isPublicApiRequest('GET', '/api/tasks/123'), false);
  assert.equal(matchesTemplate('/api/hooks/:id/:token', '/api/hooks/h1/t1'), true);
  assert.equal(matchesTemplate('/api/hooks/:id/:token', '/api/hooks/h1/'), false);
});

test('web-origins caches hosted origin and invalidates when NEXT_PUBLIC_APP_URL changes', () => {
  const prevHosted = process.env.DEFT_HOSTED;
  const prevUrl = process.env.NEXT_PUBLIC_APP_URL;
  try {
    process.env.DEFT_HOSTED = 'true';
    process.env.NEXT_PUBLIC_APP_URL = 'https://alpha.example.test/app';
    assert.deepEqual(corsAllowedWebOrigins(), ['https://alpha.example.test']);
    assert.equal(socketOriginAllowed('https://alpha.example.test'), true);
    assert.equal(socketOriginAllowed('https://beta.example.test'), false);

    process.env.NEXT_PUBLIC_APP_URL = 'https://beta.example.test';
    assert.deepEqual(corsAllowedWebOrigins(), ['https://beta.example.test']);
    assert.equal(socketOriginAllowed('https://beta.example.test'), true);
    assert.equal(socketOriginAllowed('https://alpha.example.test'), false);

    process.env.NEXT_PUBLIC_APP_URL = 'not-a-url';
    assert.deepEqual(corsAllowedWebOrigins(), []);
  } finally {
    if (prevHosted === undefined) delete process.env.DEFT_HOSTED;
    else process.env.DEFT_HOSTED = prevHosted;
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = prevUrl;
  }
});

test('peopleViewerFromUser and verified-role marker work without DB queries', () => {
  const unverified = { id: 'u1', org_id: 'o1', role: 'member' };
  assert.equal(hasVerifiedPeopleRole(unverified), false);
  assert.deepEqual(peopleViewerFromUser(unverified), { orgId: 'o1', userId: 'u1', guest: false });
  assert.deepEqual(peopleViewerFromUser({ id: 'u2', org_id: 'o1', role: 'guest' }), { orgId: 'o1', userId: 'u2', guest: true });

  const verified = markVerifiedPeopleRole({ id: 'u3', org_id: 'o1', role: 'admin' });
  assert.equal(hasVerifiedPeopleRole(verified), true);
  assert.deepEqual(peopleViewerFromUser(verified), { orgId: 'o1', userId: 'u3', guest: false });
});

test('LocalFileStore.openVerified skips hashing when expectedSha256 is null, caches immutable hashes, and putStream enforces limits', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'deft-perf2-fs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalFileStore(root);

  const payload = Buffer.from('hello immutable world '.repeat(100));
  const sha = `sha256:${createHash('sha256').update(payload).digest('hex')}`;
  await store.put('item.bin', payload);

  // expectedSha256 === null verifies length only.
  const noHashStream = await store.openVerified('item.bin', payload.length, null);
  assert.deepEqual(Buffer.from(await new Response(noHashStream).arrayBuffer()), payload);
  await assert.rejects(store.openVerified('item.bin', payload.length + 1, null), StoredFileChangedError);

  // First verified read hashes and caches; second read uses cache; wrong hash is rejected.
  const s1 = await store.openVerified('item.bin', payload.length, sha);
  assert.deepEqual(Buffer.from(await new Response(s1).arrayBuffer()), payload);
  const s2 = await store.openVerified('item.bin', payload.length, sha);
  assert.deepEqual(Buffer.from(await new Response(s2).arrayBuffer()), payload);
  await assert.rejects(
    store.openVerified('item.bin', payload.length, `sha256:${'0'.repeat(64)}`),
    StoredFileChangedError,
  );

  // putStream writes complete file and cleans up temp files on overflow.
  async function* chunks(parts: string[]) {
    for (const part of parts) yield Buffer.from(part);
  }
  const streamed = await store.putStream('streamed.bin', chunks(['abc', 'defg']), { maxBytes: 10 });
  assert.equal(streamed.size, 7);
  assert.equal((await store.get('streamed.bin')).toString('utf8'), 'abcdefg');

  await assert.rejects(
    store.putStream('too-big.bin', chunks(['123456', '789012']), { maxBytes: 10 }),
    /STREAM_TOO_LARGE/,
  );
  assert.equal(await store.stat('too-big.bin'), null);
  const leftovers = (await readdir(root)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('LocalFileStore.openVerified cuts stream short on mid-transfer mutation even after cache hit', async (t) => {
  const { open } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'deft-perf2-fs-mut-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalFileStore(root);
  const payload = Buffer.alloc(256 * 1024, 'orchard ');
  const sha = `sha256:${createHash('sha256').update(payload).digest('hex')}`;
  await store.put('big.bin', payload);

  // Prime cache
  assert.ok(Buffer.from(await new Response(await store.openVerified('big.bin', payload.length, sha)).arrayBuffer()).equals(payload));
  // Open stream (cache hit) then mutate tail before consuming
  const stream = await store.openVerified('big.bin', payload.length, sha);
  const fh = await open(join(root, 'big.bin'), 'r+');
  await fh.write('changed!', payload.length - 8);
  await fh.close();
  await assert.rejects(new Response(stream).arrayBuffer(), StoredFileChangedError);
});

test('telemetry knownValuesPattern handles large lists with O(text) Set and Aho-Corasick matchers', () => {
  const many = Array.from({ length: 20_000 }, (_, i) => `TenantPerson${i} ExampleCorp${i}`);
  many.push('Acme Robotics', 'Priya Raman', 'foo-bar');
  const parts = ['Acme', 'Robotics', 'Priya', 'Raman'];

  const builtAt = performance.now();
  const known = knownValuesPattern(many, parts);
  const buildMs = performance.now() - builtAt;
  assert.ok(known, 'matcher built');
  assert.ok(buildMs < 5_000, `matcher built promptly (${buildMs.toFixed(1)}ms)`);

  assert.equal(scrubMessage('Failure in Acme Robotics with Priya and foo-bar!', known), 'Failure in <name> with <name> and <name>!');
  assert.equal(scrubMessage('Identifier Priya_helper stays intact', known), 'Identifier Priya_helper stays intact');
  assert.equal(scrubMessage('Token acme_robotics.upload scrubbed', known), 'Token <name> scrubbed');
  assert.equal(containsKnownValue('myAcmeRoboticsApp', known), true);
  assert.equal(containsKnownValue('TenantPerson19999ExampleCorp19999', known), true);
  assert.equal(containsKnownValue('totally_unrelated_identifier', known), false);
});

test('searchRouteDocumentsQuery uses UNION for GIN-friendly lookup and searchPeopleGroupStatement supports avatarSql', () => {
  const qSql = searchRouteDocumentsQuery({ orgId: 'org-1', userId: 'u-1', q: 'roadmap' }).toSQL().sql;
  assert.match(qSql, /"documents"\."id" in \(\(/i);
  assert.match(qSql, /"documents"\."search_vector" @@ websearch_to_tsquery\('simple', \$/i);
  assert.match(qSql, /\) union \(/i);
  assert.doesNotMatch(qSql, /search_vector[\s\S]{0,60}\bor\b[\s\S]{0,60}ilike/i);

  const blankSql = searchRouteDocumentsQuery({ orgId: 'org-1', userId: 'u-1', q: '   ' }).toSQL().sql;
  assert.doesNotMatch(blankSql, /"documents"\."id" in \(\(/i);

  const customAvatarSql = dialect.sqlToQuery(
    searchPeopleGroupStatement({ orgId: 'org-1', userId: 'u-1', q: 'alice', avatarSql: sql`'custom-avatar'` }),
  ).sql;
  assert.match(customAvatarSql, /'custom-avatar'/);
});

test('clip Range/206/416/HEAD and avatar ETag/304 over HTTP with DB', async (t) => {
  const dbUrl = process.env.DEFT_TEST_DATABASE_URL;
  if (!dbUrl) return;
  const pg = (await import('pg')).default;
  const { closeDb } = await import('../src/lib/db.js');
  const { clipRoutes } = await import('../src/routes/clips.js');
  const { avatarRoutes } = await import('../src/routes/avatars.js');
  const { avatarAddress } = await import('../src/lib/avatar-address.js');
  const { mkdir, writeFile } = await import('node:fs/promises');

  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  const orgId = randomUUID();
  const userId = randomUUID();
  const spaceId = randomUUID();
  const clipId = randomUUID();
  const msgId = randomUUID();
  const fileKey = `${randomUUID()}.webm`;
  const clipDir = join(process.cwd(), 'uploads', 'clips');
  const audioBytes = '0123456789abcdefghijklmnopqrstuvwxyz';
  const photo = `data:image/png;base64,${Buffer.from('fake-png-bytes').toString('base64')}`;

  t.after(async () => {
    await rm(join(clipDir, fileKey), { force: true });
    await client.query('DELETE FROM clips WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM messages WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM space_members WHERE space_id = $1', [spaceId]);
    await client.query('DELETE FROM spaces WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM org_members WHERE org_id = $1', [orgId]);
    await client.query('DELETE FROM orgs WHERE id = $1', [orgId]);
    await client.query('DELETE FROM users WHERE id = $1', [userId]);
    await client.end();
    await closeDb();
  });

  await client.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)', [orgId]);
  await client.query("INSERT INTO users (id, email, name, kind, is_agent, avatar_url) VALUES ($1, $2, 'Perf2', 'human', false, $3)", [userId, `${userId}@example.test`, photo]);
  await client.query("INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)", [randomUUID(), orgId, userId]);
  await client.query("INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, 'p2', 'private', $3)", [spaceId, orgId, userId]);
  await client.query('INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)', [randomUUID(), spaceId, userId]);
  await client.query("INSERT INTO messages (id, org_id, space_id, user_id, content) VALUES ($1, $2, $3, $4, '[[clip]]')", [msgId, orgId, spaceId, userId]);
  await client.query(
    `INSERT INTO clips (id, org_id, space_id, message_id, context_type, context_id, created_by, file_key, file_size, mime_type, status)
     VALUES ($1, $2, $3, $4, 'space', $3, $5, $6, $7, 'audio/webm', 'ready')`,
    [clipId, orgId, spaceId, msgId, userId, fileKey, audioBytes.length],
  );
  await mkdir(clipDir, { recursive: true });
  await writeFile(join(clipDir, fileKey), audioBytes);

  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', { id: userId, org_id: orgId, email: `${userId}@example.test`, role: 'member', sid: 's1' } as never);
    await next();
  });
  app.route('/api/clips', clipRoutes);
  app.route('/api/avatars', avatarRoutes);

  // Clips: full GET, Range 206, suffix Range, open-ended Range, 416, HEAD
  const full = await app.request(`/api/clips/${clipId}/audio`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-length'), String(audioBytes.length));
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(await full.text(), audioBytes);

  const part = await app.request(`/api/clips/${clipId}/audio`, { headers: { Range: 'bytes=0-9' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 0-9/${audioBytes.length}`);
  assert.equal(part.headers.get('content-length'), '10');
  assert.equal(await part.text(), '0123456789');

  const suffix = await app.request(`/api/clips/${clipId}/audio`, { headers: { Range: 'bytes=-5' } });
  assert.equal(suffix.status, 206);
  assert.equal(await suffix.text(), 'vwxyz');

  const openEnd = await app.request(`/api/clips/${clipId}/audio`, { headers: { Range: 'bytes=31-' } });
  assert.equal(openEnd.status, 206);
  assert.equal(await openEnd.text(), 'vwxyz');

  const badRange = await app.request(`/api/clips/${clipId}/audio`, { headers: { Range: 'bytes=999-1000' } });
  assert.equal(badRange.status, 416);
  assert.equal(badRange.headers.get('content-range'), `bytes */${audioBytes.length}`);

  const head = await app.request(`/api/clips/${clipId}/audio`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(audioBytes.length));
  assert.equal(head.body, null);

  // Avatars: ETag on 200, 304 on matching If-None-Match, 404 on wrong version even with '*'
  const addr = avatarAddress(orgId, userId, photo);
  const av1 = await app.request(addr);
  assert.equal(av1.status, 200);
  const etag = av1.headers.get('etag');
  assert.ok(etag);
  assert.equal(av1.headers.get('content-length'), String(Buffer.from('fake-png-bytes').length));

  const av304 = await app.request(addr, { headers: { 'If-None-Match': etag! } });
  assert.equal(av304.status, 304);
  assert.equal(av304.headers.get('etag'), etag);
  assert.equal(av304.body, null);

  const avWrong = await app.request(`/api/avatars/${userId}/${'a'.repeat(64)}`, { headers: { 'If-None-Match': '*' } });
  assert.equal(avWrong.status, 404);
});
