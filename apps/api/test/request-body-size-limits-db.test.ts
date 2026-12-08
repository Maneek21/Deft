import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import {
  agentEmployees,
  agentWebhooks,
  clips,
  files,
  messages,
  orgMembers,
  orgs,
  spaceMembers,
  spaces,
  users,
} from '@deft/db/schema';
import { closeDb, db } from '../src/lib/db.js';
import { MAX_ATTACHMENT_BYTES } from '../src/lib/attachment-processor.js';
import { localFileStore } from '../src/lib/file-store.js';
import { encrypt } from '../src/lib/encryption.js';
import { HMAC_ONLY_SECRET_HASH, publicAgentWebhookRoutes } from '../src/routes/agent-webhooks.js';
import { uploadRoutes } from '../src/routes/upload.js';
import { clipRoutes } from '../src/routes/clips.js';

const ONE_MIB = 1024 * 1024;
const WEBHOOK_LIMIT_BYTES = ONE_MIB;
const UPLOAD_LIMIT_BYTES = MAX_ATTACHMENT_BYTES + ONE_MIB;
const CLIP_LIMIT_BYTES = 50 * ONE_MIB + ONE_MIB;
const CLIP_DIR = join(process.cwd(), '..', '..', 'uploads', 'clips');

const orgId = randomUUID();
const userId = randomUUID();
const agentUserId = randomUUID();
const employeeId = randomUUID();
const spaceId = randomUUID();
const webhookId = randomUUID();
const webhookSlug = `size-limit-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
const webhookHmacKey = `hmac-${randomUUID().replace(/-/g, '')}`;

const uploadedStorageKeys = new Set<string>();
const uploadedClipKeys = new Set<string>();

function createAuthedApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', {
      id: userId,
      org_id: orgId,
      email: `body-limit-${userId}@test.local`,
      role: 'admin',
      sid: `sid-${userId}`,
    } as never);
    await next();
  });
  app.route('/api/upload', uploadRoutes);
  app.route('/api/clips', clipRoutes);
  return app;
}

const authedApp = createAuthedApp();
const publicWebhookApp = new Hono();
publicWebhookApp.route('/api/agent-webhooks', publicAgentWebhookRoutes);

function signWebhook(rawBody: string, hmacKey: string): string {
  return `sha256=${createHmac('sha256', hmacKey).update(rawBody).digest('hex')}`;
}

function makeExactJsonPayload(targetBytes: number): string {
  const prefix = '{"event":"size-check","pad":"';
  const suffix = '"}';
  const padLen = targetBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  assert.ok(padLen >= 0, 'targetBytes too small for JSON envelope');
  const raw = `${prefix}${'a'.repeat(padLen)}${suffix}`;
  assert.equal(Buffer.byteLength(raw), targetBytes);
  return raw;
}

function makeChunkedStream(totalBytes: number): { stream: ReadableStream<Uint8Array>; getBytesProduced: () => number } {
  const chunk = new Uint8Array(64 * 1024);
  chunk.fill(0x61); // 'a'
  let produced = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced >= totalBytes) {
        controller.close();
        return;
      }
      const nextLen = Math.min(chunk.byteLength, totalBytes - produced);
      produced += nextLen;
      controller.enqueue(nextLen === chunk.byteLength ? chunk : chunk.subarray(0, nextLen));
    },
  });
  return { stream, getBytesProduced: () => produced };
}

/**
 * Builds a raw multipart/form-data buffer with an exact total byte length.
 * Uses a valid PNG header for uploads or WebM EBML header for clips so
 * downstream attachment/clip validation passes cleanly.
 */
function buildExactMultipartBody(opts: {
  totalBytes: number;
  fileSize: number;
  filename: string;
  contentType: string;
  magicHeader: number[];
  fields?: Record<string, string>;
}): { boundary: string; body: Buffer } {
  const boundary = `----DeftSizeTestBoundary${randomUUID().replace(/-/g, '')}`;
  const parts: Buffer[] = [];

  for (const [key, value] of Object.entries(opts.fields ?? {})) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
        'utf8',
      ),
    );
  }

  const fileHeader = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${opts.filename}"\r\nContent-Type: ${opts.contentType}\r\n\r\n`,
    'utf8',
  );
  const fileBytes = Buffer.alloc(opts.fileSize, 0x20);
  for (let i = 0; i < opts.magicHeader.length; i++) {
    fileBytes[i] = opts.magicHeader[i]!;
  }
  const fileTail = Buffer.from('\r\n', 'utf8');

  const padHeader = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="pad"\r\n\r\n`,
    'utf8',
  );
  const closing = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

  const fixedLen =
    parts.reduce((sum, b) => sum + b.byteLength, 0) +
    fileHeader.byteLength +
    fileBytes.byteLength +
    fileTail.byteLength +
    padHeader.byteLength +
    closing.byteLength;

  const padLen = opts.totalBytes - fixedLen;
  assert.ok(padLen >= 0, `totalBytes (${opts.totalBytes}) smaller than fixed multipart overhead (${fixedLen})`);

  const padBytes = Buffer.alloc(padLen, 0x70); // 'p'
  const body = Buffer.concat([...parts, fileHeader, fileBytes, fileTail, padHeader, padBytes, closing]);
  assert.equal(body.byteLength, opts.totalBytes);
  return { boundary, body };
}

before(async () => {
  await db.insert(orgs).values({
    id: orgId,
    name: `Request Size Limit Test ${orgId.slice(0, 8)}`,
    slug: `req-size-limit-${orgId.slice(0, 8)}`,
  });
  await db.insert(users).values([
    {
      id: userId,
      email: `body-limit-${userId}@test.local`,
      name: 'Body Limit Tester',
    },
    {
      id: agentUserId,
      email: `${agentUserId}@agents.test`,
      name: 'Body Limit Agent',
      kind: 'agent',
      is_agent: true,
    },
  ]);
  await db.insert(orgMembers).values([
    { id: randomUUID(), org_id: orgId, user_id: userId, role: 'admin' },
    { id: randomUUID(), org_id: orgId, user_id: agentUserId, role: 'member' },
  ]);
  await db.insert(agentEmployees).values({
    id: employeeId,
    org_id: orgId,
    user_id: agentUserId,
    slug: `body-limit-emp-${employeeId.slice(0, 8)}`,
    name: 'Body Limit Agent',
    system_prompt: 'test',
    is_byoa: true,
    trust_level: 'standard',
    created_by: userId,
    role: 'project_manager',
  });
  await db.insert(spaces).values({
    id: spaceId,
    org_id: orgId,
    name: 'Body Limit Space',
    slug: `body-limit-space-${spaceId.slice(0, 8)}`,
    type: 'public',
    created_by: userId,
  });
  await db.insert(spaceMembers).values({
    id: randomUUID(),
    space_id: spaceId,
    user_id: userId,
  });
  await db.insert(agentWebhooks).values({
    id: webhookId,
    org_id: orgId,
    agent_employee_id: employeeId,
    slug: webhookSlug,
    secret_hash: HMAC_ONLY_SECRET_HASH,
    hmac_key_encrypted: encrypt(webhookHmacKey),
    label: 'size-limit-hook',
    enabled: true,
    created_by: userId,
  });
});

after(async () => {
  const remainingFiles = await db
    .select({ storage_key: files.storage_key })
    .from(files)
    .where(eq(files.org_id, orgId))
    .catch(() => []);
  for (const f of remainingFiles) uploadedStorageKeys.add(f.storage_key);
  const remainingClips = await db
    .select({ file_key: clips.file_key })
    .from(clips)
    .where(eq(clips.org_id, orgId))
    .catch(() => []);
  for (const cl of remainingClips) uploadedClipKeys.add(cl.file_key);

  for (const key of uploadedStorageKeys) {
    await localFileStore.delete(key).catch(() => undefined);
  }
  for (const key of uploadedClipKeys) {
    await unlink(join(CLIP_DIR, key)).catch(() => undefined);
  }
  await db.execute(sql`DELETE FROM job_queue WHERE data->>'org_id' = ${orgId}`);
  await db.delete(agentWebhooks).where(eq(agentWebhooks.org_id, orgId));
  await db.delete(clips).where(eq(clips.org_id, orgId));
  await db.delete(messages).where(eq(messages.org_id, orgId));
  await db.delete(files).where(eq(files.org_id, orgId));
  await db.delete(spaceMembers).where(eq(spaceMembers.space_id, spaceId));
  await db.delete(spaces).where(eq(spaces.org_id, orgId));
  await db.delete(agentEmployees).where(eq(agentEmployees.org_id, orgId));
  await db.delete(orgMembers).where(eq(orgMembers.org_id, orgId));
  await db.delete(users).where(eq(users.id, agentUserId));
  await db.delete(users).where(eq(users.id, userId));
  await db.delete(orgs).where(eq(orgs.id, orgId));
  await closeDb();
});

test('POST /api/agent-webhooks/:slug returns 413 over 1MB and dispatches normal and just-under-1MB signed requests', async () => {
  const slug = webhookSlug;

  // 1) Over 1 MiB with content-length -> 413 BEFORE auth check (no signature header sent).
  const overPayload = makeExactJsonPayload(WEBHOOK_LIMIT_BYTES + 1);
  const overRes = await publicWebhookApp.request(`/api/agent-webhooks/${slug}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(overPayload)),
    },
    body: overPayload,
  });
  assert.equal(overRes.status, 413, 'webhook body 1 byte over 1 MiB must return 413');
  const overBody = await overRes.json() as { error?: string; code?: string };
  assert.equal(typeof overBody.error, 'string');
  assert.equal(typeof overBody.code, 'string');

  // 2) Over 1 MiB without content-length (chunked stream) -> 413 before handler.
  const streamed = makeChunkedStream(WEBHOOK_LIMIT_BYTES + 1);
  const streamReq = new Request(`http://test/api/agent-webhooks/${slug}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: streamed.stream,
    duplex: 'half',
  } as RequestInit);
  const overStreamRes = await publicWebhookApp.fetch(streamReq);
  assert.equal(overStreamRes.status, 413, 'chunked webhook body over 1 MiB must return 413');

  // 3) Just under 1 MiB (1 MiB - 1 byte) with valid HMAC signature -> 200 accepted.
  const underPayload = makeExactJsonPayload(WEBHOOK_LIMIT_BYTES - 1);
  const underRes = await publicWebhookApp.request(`/api/agent-webhooks/${slug}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(underPayload)),
      'x-deft-webhook-signature': signWebhook(underPayload, webhookHmacKey),
    },
    body: underPayload,
  });
  assert.equal(underRes.status, 200, 'signed webhook body just under 1 MiB must succeed');
  const underJson = await underRes.json() as { accepted: boolean; auth_method: string };
  assert.equal(underJson.accepted, true);
  assert.equal(underJson.auth_method, 'hmac');

  // 4) Normal small signed request still dispatches and enqueues employee-trigger.
  const smallPayload = JSON.stringify({ event: 'deploy.succeeded', release: '166' });
  const smallRes = await publicWebhookApp.request(`/api/agent-webhooks/${slug}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-deft-webhook-signature': signWebhook(smallPayload, webhookHmacKey),
    },
    body: smallPayload,
  });
  assert.equal(smallRes.status, 200, 'normal small signed webhook must succeed');
  const smallJson = await smallRes.json() as { accepted: boolean; webhook_id: string; auth_method: string };
  assert.equal(smallJson.accepted, true);
  assert.equal(smallJson.webhook_id, webhookId);
  assert.equal(smallJson.auth_method, 'hmac');

  const jobs = await db.execute(
    sql`SELECT count(*)::int AS cnt FROM job_queue WHERE queue = 'agent-jobs' AND name = 'employee-trigger' AND data->>'org_id' = ${orgId}`,
  ) as unknown as { rows: Array<{ cnt: number }> };
  assert.equal(jobs.rows[0]?.cnt, 2, 'both valid signed webhook calls should enqueue jobs');
});

test('POST /api/upload returns 413 FILE_TOO_LARGE over MAX_ATTACHMENT_BYTES + 1MB and succeeds just under it', async () => {
  // 1) Over limit via content-length -> 413 FILE_TOO_LARGE before parseBody.
  const overHeaderRes = await authedApp.request('/api/upload', {
    method: 'POST',
    headers: {
      'content-type': 'multipart/form-data; boundary=----DeftOversizeUpload',
      'content-length': String(UPLOAD_LIMIT_BYTES + 1),
    },
    body: 'x',
  });
  assert.equal(overHeaderRes.status, 413, 'upload 1 byte over limit must return 413');
  const overHeaderJson = await overHeaderRes.json() as { code?: string };
  assert.equal(overHeaderJson.code, 'FILE_TOO_LARGE');

  // 2) Over limit via chunked stream (no content-length) -> 413 FILE_TOO_LARGE.
  const streamed = makeChunkedStream(UPLOAD_LIMIT_BYTES + 1);
  const streamReq = new Request('http://test/api/upload', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=----DeftOversizeUploadStream' },
    body: streamed.stream,
    duplex: 'half',
  } as RequestInit);
  const overStreamRes = await authedApp.fetch(streamReq);
  assert.equal(overStreamRes.status, 413, 'chunked upload over limit must return 413');
  const overStreamJson = await overStreamRes.json() as { code?: string };
  assert.equal(overStreamJson.code, 'FILE_TOO_LARGE');

  // 3) Just under limit (UPLOAD_LIMIT_BYTES - 1 total bytes, with a 50 MiB PNG file) -> 201 Created.
  const { boundary, body } = buildExactMultipartBody({
    totalBytes: UPLOAD_LIMIT_BYTES - 1,
    fileSize: MAX_ATTACHMENT_BYTES,
    filename: 'near-limit.png',
    contentType: 'image/png',
    magicHeader: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  });
  const okRes = await authedApp.request('/api/upload', {
    method: 'POST',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(body.byteLength),
    },
    body,
  });
  assert.equal(okRes.status, 201, 'upload just under MAX_ATTACHMENT_BYTES + 1MB must succeed');
  const okJson = await okRes.json() as { id: string; size: number };
  assert.equal(okJson.size, MAX_ATTACHMENT_BYTES);

  // Immediately record and remove the 50 MiB file from disk so tests stay clean.
  const [stored] = await db
    .select({ storage_key: files.storage_key })
    .from(files)
    .where(and(eq(files.id, okJson.id), eq(files.org_id, orgId)))
    .limit(1);
  assert.ok(stored?.storage_key, 'uploaded file row should exist');
  uploadedStorageKeys.add(stored.storage_key);
  await localFileStore.delete(stored.storage_key);
  uploadedStorageKeys.delete(stored.storage_key);
});

test('POST /api/clips returns 413 FILE_TOO_LARGE over 50MB + 1MB, succeeds just under it, and leaves reads untouched', async () => {
  // 1) Over limit via content-length -> 413 FILE_TOO_LARGE before parseBody.
  const overHeaderRes = await authedApp.request('/api/clips', {
    method: 'POST',
    headers: {
      'content-type': 'multipart/form-data; boundary=----DeftOversizeClip',
      'content-length': String(CLIP_LIMIT_BYTES + 1),
    },
    body: 'x',
  });
  assert.equal(overHeaderRes.status, 413, 'clip 1 byte over limit must return 413');
  const overHeaderJson = await overHeaderRes.json() as { code?: string };
  assert.equal(overHeaderJson.code, 'FILE_TOO_LARGE');

  // 2) Over limit via chunked stream (no content-length) -> 413 FILE_TOO_LARGE.
  const streamed = makeChunkedStream(CLIP_LIMIT_BYTES + 1);
  const streamReq = new Request('http://test/api/clips', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=----DeftOversizeClipStream' },
    body: streamed.stream,
    duplex: 'half',
  } as RequestInit);
  const overStreamRes = await authedApp.fetch(streamReq);
  assert.equal(overStreamRes.status, 413, 'chunked clip over limit must return 413');
  const overStreamJson = await overStreamRes.json() as { code?: string };
  assert.equal(overStreamJson.code, 'FILE_TOO_LARGE');

  // 3) Just under limit (CLIP_LIMIT_BYTES - 1 total bytes, with a 50 MiB WebM clip) -> 201 Created.
  const { boundary, body } = buildExactMultipartBody({
    totalBytes: CLIP_LIMIT_BYTES - 1,
    fileSize: 50 * ONE_MIB,
    filename: 'near-limit.webm',
    contentType: 'audio/webm',
    magicHeader: [0x1a, 0x45, 0xdf, 0xa3],
    fields: {
      context_type: 'space',
      context_id: spaceId,
      space_id: spaceId,
      duration: '12',
    },
  });
  const okRes = await authedApp.request('/api/clips', {
    method: 'POST',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(body.byteLength),
    },
    body,
  });
  assert.equal(okRes.status, 201, 'clip upload just under 50MB + 1MB must succeed');
  const okJson = await okRes.json() as { id: string; status: string };
  assert.equal(okJson.status, 'transcribing');

  // Clean up the 50 MiB clip file immediately.
  const [storedClip] = await db
    .select({ file_key: clips.file_key })
    .from(clips)
    .where(and(eq(clips.id, okJson.id), eq(clips.org_id, orgId)))
    .limit(1);
  assert.ok(storedClip?.file_key, 'uploaded clip row should exist');
  uploadedClipKeys.add(storedClip.file_key);
  await unlink(join(CLIP_DIR, storedClip.file_key));
  uploadedClipKeys.delete(storedClip.file_key);

  // 4) Reads on /api/clips/* are untouched (no limiter mounted on GET routes).
  const wildcardClipMiddleware = clipRoutes.routes.filter(
    (route) => route.method === 'ALL' && route.path === '*',
  );
  assert.equal(wildcardClipMiddleware.length, 0, 'clipRoutes must not mount a wildcard limiter');

  const listRes = await authedApp.request(`/api/clips/space/${spaceId}`, { method: 'GET' });
  assert.equal(listRes.status, 200, 'GET /api/clips/space/:spaceId must remain unaffected');
  const listJson = await listRes.json() as Array<{ id: string }>;
  assert.ok(listJson.some((clip) => clip.id === okJson.id));
});
