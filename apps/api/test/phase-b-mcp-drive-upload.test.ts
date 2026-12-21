import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';

import { ATTACHMENT_HEAD_BYTES, MAX_ATTACHMENT_BYTES } from '../src/lib/attachment-processor.js';
import { DriveFileStreamError, type StreamedFile } from '../src/lib/drive-file-store.js';
import {
  DriveFileRefusal,
  type DriveFileShape,
  type StoredUpload,
} from '../src/lib/drive-files.js';
import {
  McpDriveUploadError,
  createMcpDriveUploadService,
  setDefaultMcpDriveUploadServiceForTest,
  type McpDriveUploadDeps,
} from '../src/lib/mcp-drive-upload.js';
import {
  HUMAN_TOOLS,
  HUMAN_TOOL_SCOPES,
  HUMAN_WRITE_TOOLS,
  humanToolHasRequiredScope,
} from '../src/lib/mcp-tools/human/registry.js';
import { buildHumanToolSchemas } from '../src/lib/mcp-tools/human/schemas.js';
import {
  humanDriveUploadFinalize,
  humanDriveUploadPrepare,
} from '../src/lib/mcp-tools/human/domains/files.js';
import type { HumanToolContext } from '../src/lib/mcp-tools/human/shared.js';
import { driveFileRoutes, mcpDriveUploadRoutes } from '../src/routes/drive-files.js';
import type { AuthUser } from '../src/middleware/auth.js';

const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeDriveFileShape(overrides: Partial<DriveFileShape> = {}): DriveFileShape {
  const nowIso = '2026-12-18T14:00:00.000Z';
  return {
    id: 'drive_file_1',
    drive_id: 'drive_1',
    folder_id: null,
    name: 'quarterly-report.pdf',
    size_bytes: PDF_BYTES.byteLength,
    mime_type: 'application/pdf',
    kind: 'pdf',
    version_count: 1,
    preview: 'none',
    download_only: false,
    created_by: 'user_alice',
    created_at: nowIso,
    updated_by: 'user_alice',
    updated_at: nowIso,
    ...overrides,
  };
}

function createHarness(options: {
  initialNow?: number;
  ttlMs?: number;
  precheckUpload?: McpDriveUploadDeps['precheckUpload'];
  precheckNewVersion?: McpDriveUploadDeps['precheckNewVersion'];
  createDriveFile?: McpDriveUploadDeps['createDriveFile'];
  addDriveFileVersion?: McpDriveUploadDeps['addDriveFileVersion'];
} = {}) {
  let clock = options.initialNow ?? Date.parse('2026-12-18T14:00:00.000Z');
  const stagedFiles = new Map<string, Buffer>();
  const discardedKeys: string[] = [];
  const createCalls: Array<{ actor: { id: string; org_id: string }; input: { driveId: string; folderId: string | null; name: string; upload: StoredUpload } }> = [];
  const versionCalls: Array<{ actor: { id: string; org_id: string }; fileId: string; upload: StoredUpload }> = [];
  let precheckUploadCalls = 0;
  let precheckNewVersionCalls = 0;

  const writeDriveFileStream: McpDriveUploadDeps['writeDriveFileStream'] = async (
    key,
    body,
    expectedBytes,
  ): Promise<StreamedFile> => {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
      total += chunk.byteLength;
      if (total > expectedBytes) throw new DriveFileStreamError('TOO_LARGE');
      chunks.push(chunk);
    }
    if (total !== expectedBytes) throw new DriveFileStreamError('INCOMPLETE');
    const full = Buffer.concat(chunks, total);
    stagedFiles.set(key, full);
    return {
      size: full.byteLength,
      contentSha256: `sha256:${sha256Hex(full)}`,
      head: full.subarray(0, ATTACHMENT_HEAD_BYTES),
    };
  };

  const discardDriveFile: McpDriveUploadDeps['discardDriveFile'] = async (key) => {
    stagedFiles.delete(key);
    discardedKeys.push(key);
  };

  const service = createMcpDriveUploadService({
    driveFilesEnabled: () => true,
    now: () => clock,
    ttlMs: options.ttlMs ?? 10 * 60_000,
    signingSecret: () => 'test-only-mcp-drive-upload-hmac-secret-32chars',
    apiBaseUrl: () => 'https://api.deft.test',
    writeDriveFileStream,
    discardDriveFile,
    precheckUpload: async (actor, driveId, folderId) => {
      precheckUploadCalls += 1;
      if (options.precheckUpload) return options.precheckUpload(actor, driveId, folderId);
    },
    precheckNewVersion: async (actor, fileId) => {
      precheckNewVersionCalls += 1;
      if (options.precheckNewVersion) return options.precheckNewVersion(actor, fileId);
    },
    createDriveFile: async (actor, input) => {
      createCalls.push({ actor, input });
      if (options.createDriveFile) return options.createDriveFile(actor, input);
      return makeDriveFileShape({
        drive_id: input.driveId,
        folder_id: input.folderId,
        name: input.name,
        size_bytes: input.upload.size,
        mime_type: input.upload.processing.detectedMimeType,
        kind: input.upload.processing.kind,
        version_count: 1,
        created_by: actor.id,
        updated_by: actor.id,
      });
    },
    addDriveFileVersion: async (actor, fileId, upload) => {
      versionCalls.push({ actor, fileId, upload });
      if (options.addDriveFileVersion) return options.addDriveFileVersion(actor, fileId, upload);
      return makeDriveFileShape({
        id: fileId,
        size_bytes: upload.size,
        mime_type: upload.processing.detectedMimeType,
        kind: upload.processing.kind,
        version_count: 2,
        updated_by: actor.id,
      });
    },
  });

  return {
    service,
    stagedFiles,
    discardedKeys,
    createCalls,
    versionCalls,
    advanceMs(ms: number) {
      clock += ms;
    },
    get precheckUploadCalls() {
      return precheckUploadCalls;
    },
    get precheckNewVersionCalls() {
      return precheckNewVersionCalls;
    },
  };
}

test('prepare -> receive -> finalize creates a new Drive file and supports idempotent finalize replay', async () => {
  const h = createHarness();
  const alice = { id: 'user_alice', org_id: 'org_1' };

  const prepared = await h.service.prepare({
    actor: alice,
    mode: 'create',
    drive_id: 'drive_eng',
    folder_id: 'folder_specs',
    name: 'architecture.pdf',
    mime_type: 'application/pdf',
    size_bytes: PDF_BYTES.byteLength,
    expected_sha256: sha256Hex(PDF_BYTES),
  });

  assert.equal(prepared.method, 'PUT');
  assert.equal(prepared.mode, 'create');
  assert.equal(prepared.max_bytes, MAX_ATTACHMENT_BYTES);
  assert.equal(prepared.upload_url, `https://api.deft.test/api/mcp-drive-upload/${prepared.upload_id}`);
  assert.equal(prepared.headers['X-Deft-Upload-Token'], prepared.upload_token);
  assert.equal(h.precheckUploadCalls, 1);

  // Finalize before binary transfer fails closed.
  await assert.rejects(
    () => h.service.finalize({ actor: alice, upload_id: prepared.upload_id }),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'UPLOAD_NOT_RECEIVED' && err.status === 409,
  );

  const received = await h.service.receive(
    prepared.upload_id,
    prepared.upload_token,
    PDF_BYTES,
    'application/pdf',
    { declaredLength: PDF_BYTES.byteLength, authenticatedUser: alice },
  );
  assert.equal(received.received, true);
  assert.equal(received.size_bytes, PDF_BYTES.byteLength);
  assert.equal(received.content_sha256, `sha256:${sha256Hex(PDF_BYTES)}`);
  assert.equal(received.detected_mime_type, 'application/pdf');
  assert.equal(h.stagedFiles.size, 1);

  const finalized = await h.service.finalize({ actor: alice, upload_id: prepared.upload_id });
  assert.equal(finalized.finalized, true);
  assert.equal(finalized.idempotent_replay, false);
  assert.equal(finalized.mode, 'create');
  assert.equal(finalized.file.name, 'architecture.pdf');
  assert.equal(finalized.file.drive_id, 'drive_eng');
  assert.equal(finalized.file.folder_id, 'folder_specs');
  assert.equal(finalized.file.version_count, 1);
  assert.equal(h.precheckUploadCalls, 2); // checked at prepare AND re-checked at finalize
  assert.equal(h.createCalls.length, 1);

  // Idempotent finalize replay returns the same file metadata without invoking createDriveFile again.
  const replayed = await h.service.finalize({ actor: alice, upload_id: prepared.upload_id });
  assert.equal(replayed.finalized, true);
  assert.equal(replayed.idempotent_replay, true);
  assert.deepEqual(replayed.file, finalized.file);
  assert.equal(h.createCalls.length, 1);
});

test('prepare -> receive -> finalize appends a new Drive file version via addDriveFileVersion', async () => {
  const h = createHarness();
  const alice = { id: 'user_alice', org_id: 'org_1' };

  const prepared = await h.service.prepare({
    actor: alice,
    mode: 'new_version',
    file_id: 'drive_file_42',
    name: 'diagram.png',
    mime_type: 'image/png',
    size_bytes: PNG_BYTES.byteLength,
    expected_sha256: `sha256:${sha256Hex(PNG_BYTES)}`,
  });

  assert.equal(prepared.mode, 'new_version');
  assert.equal(h.precheckNewVersionCalls, 1);

  const received = await h.service.receive(
    prepared.upload_id,
    prepared.upload_token,
    PNG_BYTES,
    'image/png',
    { declaredLength: PNG_BYTES.byteLength, authenticatedUser: alice },
  );
  assert.equal(received.detected_mime_type, 'image/png');

  const finalized = await h.service.finalize({ actor: alice, upload_id: prepared.upload_id });
  assert.equal(finalized.finalized, true);
  assert.equal(finalized.mode, 'new_version');
  assert.equal(finalized.file.id, 'drive_file_42');
  assert.equal(finalized.file.version_count, 2);
  assert.equal(h.precheckNewVersionCalls, 2); // checked at prepare AND re-checked at finalize
  assert.equal(h.versionCalls.length, 1);
  assert.equal(h.versionCalls[0]?.fileId, 'drive_file_42');
  assert.equal(h.createCalls.length, 0);
});

test('SHA-256 mismatch rejects upload cleanly and discards staged bytes', async () => {
  const h = createHarness();
  const alice = { id: 'user_alice', org_id: 'org_1' };

  const prepared = await h.service.prepare({
    actor: alice,
    mode: 'create',
    drive_id: 'drive_eng',
    name: 'report.pdf',
    mime_type: 'application/pdf',
    size_bytes: PDF_BYTES.byteLength,
    expected_sha256: '0'.repeat(64),
  });

  await assert.rejects(
    () => h.service.receive(prepared.upload_id, prepared.upload_token, PDF_BYTES, 'application/pdf'),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'SHA256_MISMATCH' && err.status === 422,
  );

  // Staged bytes are removed and the failed ticket cannot be replayed or finalized.
  assert.equal(h.stagedFiles.size, 0);
  assert.equal(h.discardedKeys.length, 1);

  await assert.rejects(
    () => h.service.receive(prepared.upload_id, prepared.upload_token, PDF_BYTES, 'application/pdf'),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'UPLOAD_ALREADY_USED' && err.status === 409,
  );
  await assert.rejects(
    () => h.service.finalize({ actor: alice, upload_id: prepared.upload_id }),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'UPLOAD_INVALID_STATE' && err.status === 409,
  );
});

test('wrong user or cross-org caller cannot upload or finalize another user upload ticket', async () => {
  const h = createHarness();
  const alice = { id: 'user_alice', org_id: 'org_1' };
  const bobSameOrg = { id: 'user_bob', org_id: 'org_1' };
  const aliceOtherOrg = { id: 'user_alice', org_id: 'org_2' };

  const prepared = await h.service.prepare({
    actor: alice,
    mode: 'create',
    drive_id: 'drive_eng',
    name: 'secret.pdf',
    mime_type: 'application/pdf',
    size_bytes: PDF_BYTES.byteLength,
  });

  // Another authenticated user presenting Alice's upload token is blocked on PUT.
  await assert.rejects(
    () => h.service.receive(prepared.upload_id, prepared.upload_token, PDF_BYTES, 'application/pdf', {
      authenticatedUser: bobSameOrg,
    }),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'UPLOAD_ACTOR_MISMATCH' && err.status === 403,
  );

  // Alice uploads validly.
  await h.service.receive(prepared.upload_id, prepared.upload_token, PDF_BYTES, 'application/pdf', {
    authenticatedUser: alice,
  });

  // Wrong user in same org cannot finalize.
  await assert.rejects(
    () => h.service.finalize({ actor: bobSameOrg, upload_id: prepared.upload_id }),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'UPLOAD_FORBIDDEN' && err.status === 403,
  );

  // Same user id in another org cannot finalize.
  await assert.rejects(
    () => h.service.finalize({ actor: aliceOtherOrg, upload_id: prepared.upload_id }),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'UPLOAD_FORBIDDEN' && err.status === 403,
  );

  assert.equal(h.createCalls.length, 0);

  // Original creator can still finalize cleanly.
  const ok = await h.service.finalize({ actor: alice, upload_id: prepared.upload_id });
  assert.equal(ok.finalized, true);
  assert.equal(h.createCalls.length, 1);
});

test('revoked Drive access between prepare and finalize fails closed and cleans up staged bytes', async () => {
  let hasEditAccess = true;
  const h = createHarness({
    precheckUpload: async () => {
      if (!hasEditAccess) {
        throw new DriveFileRefusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this drive');
      }
    },
    precheckNewVersion: async () => {
      if (!hasEditAccess) {
        throw new DriveFileRefusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this drive');
      }
    },
  });
  const alice = { id: 'user_alice', org_id: 'org_1' };

  // Case 1: create mode revoked before finalize
  const createTicket = await h.service.prepare({
    actor: alice,
    mode: 'create',
    drive_id: 'drive_eng',
    name: 'revoked.pdf',
    mime_type: 'application/pdf',
    size_bytes: PDF_BYTES.byteLength,
  });
  await h.service.receive(createTicket.upload_id, createTicket.upload_token, PDF_BYTES, 'application/pdf');

  hasEditAccess = false;
  await assert.rejects(
    () => h.service.finalize({ actor: alice, upload_id: createTicket.upload_id }),
    (err: unknown) => err instanceof DriveFileRefusal && err.status === 403 && err.code === 'FORBIDDEN_ROLE',
  );
  assert.equal(h.createCalls.length, 0);
  assert.equal(h.stagedFiles.size, 0);
  assert.equal(h.discardedKeys.length, 1);

  // Case 2: new_version mode revoked before finalize
  hasEditAccess = true;
  const versionTicket = await h.service.prepare({
    actor: alice,
    mode: 'new_version',
    file_id: 'drive_file_99',
    mime_type: 'image/png',
    size_bytes: PNG_BYTES.byteLength,
  });
  await h.service.receive(versionTicket.upload_id, versionTicket.upload_token, PNG_BYTES, 'image/png');

  hasEditAccess = false;
  await assert.rejects(
    () => h.service.finalize({ actor: alice, upload_id: versionTicket.upload_id }),
    (err: unknown) => err instanceof DriveFileRefusal && err.status === 403 && err.code === 'FORBIDDEN_ROLE',
  );
  assert.equal(h.versionCalls.length, 0);
  assert.equal(h.stagedFiles.size, 0);
  assert.equal(h.discardedKeys.length, 2);
});

test('expired ticket, tampered token, and duplicate upload replay fail closed', async () => {
  const h = createHarness({ ttlMs: 60_000 });
  const alice = { id: 'user_alice', org_id: 'org_1' };

  // 1. Tampered token rejected
  const t1 = await h.service.prepare({
    actor: alice,
    mode: 'create',
    drive_id: 'drive_1',
    name: 'a.pdf',
    mime_type: 'application/pdf',
    size_bytes: PDF_BYTES.byteLength,
  });
  await assert.rejects(
    () => h.service.receive(t1.upload_id, `${t1.upload_token}x`, PDF_BYTES, 'application/pdf'),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'INVALID_UPLOAD_TOKEN' && err.status === 401,
  );

  // 2. Duplicate upload replay rejected
  await h.service.receive(t1.upload_id, t1.upload_token, PDF_BYTES, 'application/pdf');
  await assert.rejects(
    () => h.service.receive(t1.upload_id, t1.upload_token, PDF_BYTES, 'application/pdf'),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'UPLOAD_ALREADY_USED' && err.status === 409,
  );

  // 3. Expired ticket rejected on receive
  const t2 = await h.service.prepare({
    actor: alice,
    mode: 'create',
    drive_id: 'drive_1',
    name: 'b.pdf',
    mime_type: 'application/pdf',
    size_bytes: PDF_BYTES.byteLength,
  });
  h.advanceMs(60_001);
  await assert.rejects(
    () => h.service.receive(t2.upload_id, t2.upload_token, PDF_BYTES, 'application/pdf'),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'UPLOAD_EXPIRED' && err.status === 410,
  );

  // 4. Ticket uploaded before expiry but finalized after expiry fails closed and discards staged file
  await assert.rejects(
    () => h.service.finalize({ actor: alice, upload_id: t1.upload_id }),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'UPLOAD_EXPIRED' && err.status === 410,
  );
  assert.equal(h.stagedFiles.size, 0);
  assert.equal(h.createCalls.length, 0);
});

test('prepare rejects empty payloads, oversized payloads, and invalid mime_type early', async () => {
  const h = createHarness();
  const alice = { id: 'user_alice', org_id: 'org_1' };

  await assert.rejects(
    () => h.service.prepare({
      actor: alice,
      mode: 'create',
      drive_id: 'drive_1',
      name: 'empty.pdf',
      mime_type: 'application/pdf',
      size_bytes: 0,
    }),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'EMPTY_PAYLOAD' && err.status === 400,
  );

  await assert.rejects(
    () => h.service.prepare({
      actor: alice,
      mode: 'create',
      drive_id: 'drive_1',
      name: 'huge.bin',
      mime_type: 'application/octet-stream',
      size_bytes: MAX_ATTACHMENT_BYTES + 1,
    }),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'FILE_TOO_LARGE' && err.status === 413,
  );

  await assert.rejects(
    () => h.service.prepare({
      actor: alice,
      mode: 'create',
      drive_id: 'drive_1',
      name: 'bad.bin',
      mime_type: 'not a mime type',
      size_bytes: 16,
    }),
    (err: unknown) => err instanceof McpDriveUploadError && err.code === 'INVALID_MIME_TYPE' && err.status === 400,
  );

  assert.equal(h.precheckUploadCalls, 0);
});

test('drive_upload_prepare and drive_upload_finalize are registered with write:workspace scope and schemas', async () => {
  assert.equal(typeof HUMAN_TOOLS.drive_upload_prepare, 'function');
  assert.equal(typeof HUMAN_TOOLS.drive_upload_finalize, 'function');
  assert.equal(HUMAN_WRITE_TOOLS.has('drive_upload_prepare'), true);
  assert.equal(HUMAN_WRITE_TOOLS.has('drive_upload_finalize'), true);
  assert.equal(HUMAN_TOOL_SCOPES.drive_upload_prepare, 'write:workspace');
  assert.equal(HUMAN_TOOL_SCOPES.drive_upload_finalize, 'write:workspace');

  for (const name of ['drive_upload_prepare', 'drive_upload_finalize'] as const) {
    assert.equal(humanToolHasRequiredScope(['write:workspace'], name), true);
    assert.equal(humanToolHasRequiredScope(['read:workspace'], name), false);
    assert.equal(humanToolHasRequiredScope([], name), false);
  }

  const schemas = buildHumanToolSchemas([]);
  const prepareSchema = schemas.find((s) => s.name === 'drive_upload_prepare') as Record<string, any> | undefined;
  const finalizeSchema = schemas.find((s) => s.name === 'drive_upload_finalize') as Record<string, any> | undefined;

  assert.ok(prepareSchema, 'drive_upload_prepare schema must be published');
  assert.ok(finalizeSchema, 'drive_upload_finalize schema must be published');
  assert.match(String(prepareSchema.description), /upload_url/i);
  assert.match(String(prepareSchema.description), /outside model context/i);
  assert.deepEqual(prepareSchema.inputSchema?.required, ['mode', 'mime_type', 'size_bytes']);
  assert.deepEqual(finalizeSchema.inputSchema?.required, ['upload_id']);
  assert.equal(prepareSchema.annotations?.readOnlyHint, false);
  assert.equal(finalizeSchema.annotations?.readOnlyHint, false);

  const readOnlyCtx: HumanToolContext = {
    org_id: 'org_1',
    user_id: 'user_alice',
    role: 'member',
    scopes: ['read:workspace'],
  };
  const deniedPrepare = await humanDriveUploadPrepare({ mode: 'create', mime_type: 'application/pdf', size_bytes: 10 }, readOnlyCtx);
  assert.equal(deniedPrepare.isError, true);
  assert.match(deniedPrepare.content[0]?.text ?? '', /Missing MCP scope: write:workspace/);

  const deniedFinalize = await humanDriveUploadFinalize({ upload_id: '11111111-1111-4111-8111-111111111111' }, readOnlyCtx);
  assert.equal(deniedFinalize.isError, true);
  assert.match(deniedFinalize.content[0]?.text ?? '', /Missing MCP scope: write:workspace/);
});

test('HTTP PUT /api/drive-files/mcp-upload/:uploadId stages bytes outside model context and enforces token + user match', async () => {
  const h = createHarness();
  setDefaultMcpDriveUploadServiceForTest(h.service);

  try {
    const aliceCtx: HumanToolContext = {
      org_id: 'org_1',
      user_id: 'user_alice',
      role: 'member',
      scopes: ['write:workspace'],
    };

    const prepRes = await humanDriveUploadPrepare({
      mode: 'create',
      drive_id: 'drive_1',
      name: 'deck.pdf',
      mime_type: 'application/pdf',
      size_bytes: PDF_BYTES.byteLength,
      expected_sha256: sha256Hex(PDF_BYTES),
    }, aliceCtx);
    assert.equal(prepRes.isError, false);
    const prepared = JSON.parse(prepRes.content[0]!.text) as { upload_id: string; upload_token: string };

    // Mount driveFileRoutes behind a test auth context middleware simulating authMiddleware.
    let currentUser: AuthUser | null = null;
    const app = new Hono();
    app.use('/api/drive-files/*', async (c, next) => {
      if (currentUser) c.set('user', currentUser);
      await next();
    });
    app.route('/api/drive-files', driveFileRoutes);

    // Missing token -> 401
    const noToken = await app.fetch(new Request(`http://api.test/api/drive-files/mcp-upload/${prepared.upload_id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(PDF_BYTES.byteLength) },
      body: PDF_BYTES,
    }));
    assert.equal(noToken.status, 401);

    // Wrong authenticated user -> 403 even with valid token
    currentUser = { id: 'user_bob', email: 'bob@test.local', org_id: 'org_1', sid: 'sid_bob' };
    const wrongUser = await app.fetch(new Request(`http://api.test/api/drive-files/mcp-upload/${prepared.upload_id}`, {
      method: 'PUT',
      headers: {
        'X-Deft-Upload-Token': prepared.upload_token,
        'Content-Type': 'application/pdf',
        'Content-Length': String(PDF_BYTES.byteLength),
      },
      body: PDF_BYTES,
    }));
    assert.equal(wrongUser.status, 403);

    // Matching authenticated user + valid token -> 200 staged
    currentUser = { id: 'user_alice', email: 'alice@test.local', org_id: 'org_1', sid: 'sid_alice' };
    const okPut = await app.fetch(new Request(`http://api.test/api/drive-files/mcp-upload/${prepared.upload_id}`, {
      method: 'PUT',
      headers: {
        'X-Deft-Upload-Token': prepared.upload_token,
        'Content-Type': 'application/pdf',
        'Content-Length': String(PDF_BYTES.byteLength),
      },
      body: PDF_BYTES,
    }));
    assert.equal(okPut.status, 200);
    const putBody = await okPut.json() as { upload: { received: boolean; content_sha256: string } };
    assert.equal(putBody.upload.received, true);
    assert.equal(putBody.upload.content_sha256, `sha256:${sha256Hex(PDF_BYTES)}`);

    // Finalize via MCP tool commits through createDriveFile
    const finRes = await humanDriveUploadFinalize({ upload_id: prepared.upload_id }, aliceCtx);
    assert.equal(finRes.isError, false);
    const finalized = JSON.parse(finRes.content[0]!.text) as { finalized: boolean; file: DriveFileShape };
    assert.equal(finalized.finalized, true);
    assert.equal(finalized.file.name, 'deck.pdf');
    assert.equal(h.createCalls.length, 1);
  } finally {
    setDefaultMcpDriveUploadServiceForTest(null);
  }
});

test('pre-auth /api/mcp-drive-upload/:uploadId works for MCP-only clients without a web JWT and enforces MIME + finalize-time access + expiry-during-finalize safety', async () => {
  let allowUpload = true;
  const h = createHarness({
    precheckUpload: async () => {
      if (!allowUpload) throw new DriveFileRefusal(403, 'FORBIDDEN', 'Drive access revoked');
    },
  });
  setDefaultMcpDriveUploadServiceForTest(h.service);

  try {
    const aliceCtx: HumanToolContext = {
      org_id: 'org_1',
      user_id: 'user_alice',
      role: 'member',
      scopes: ['write:workspace'],
    };

    const prepRes = await humanDriveUploadPrepare({
      mode: 'create',
      drive_id: 'drive_1',
      name: 'hero.pdf',
      mime_type: 'application/pdf',
      size_bytes: PDF_BYTES.byteLength,
      expected_sha256: sha256Hex(PDF_BYTES),
    }, aliceCtx);
    assert.equal(prepRes.isError, false);
    const prepared = JSON.parse(prepRes.content[0]!.text) as { upload_id: string; upload_token: string };

    // Pre-auth mount: NO web session / c.get('user') present at all!
    const app = new Hono();
    app.route('/api/mcp-drive-upload', mcpDriveUploadRoutes);

    // Mismatched Content-Type -> 415 MIME_TYPE_MISMATCH
    const wrongMime = await app.fetch(new Request(`http://api.test/api/mcp-drive-upload/${prepared.upload_id}`, {
      method: 'PUT',
      headers: {
        'X-Deft-Upload-Token': prepared.upload_token,
        'Content-Type': 'text/plain',
        'Content-Length': String(PDF_BYTES.byteLength),
      },
      body: PDF_BYTES,
    }));
    assert.equal(wrongMime.status, 415);

    // Matching Content-Type + X-Deft-Upload-Token with NO web JWT -> 200 staged
    const okPut = await app.fetch(new Request(`http://api.test/api/mcp-drive-upload/${prepared.upload_id}`, {
      method: 'PUT',
      headers: {
        'X-Deft-Upload-Token': prepared.upload_token,
        'Content-Type': 'application/pdf',
        'Content-Length': String(PDF_BYTES.byteLength),
      },
      body: PDF_BYTES,
    }));
    assert.equal(okPut.status, 200);

    // Finalize once -> succeeds
    const finRes = await humanDriveUploadFinalize({ upload_id: prepared.upload_id }, aliceCtx);
    assert.equal(finRes.isError, false);

    // Finalized replay after access revocation must fail closed (re-verifies Drive access!)
    allowUpload = false;
    const replayAfterRevoke = await humanDriveUploadFinalize({ upload_id: prepared.upload_id }, aliceCtx);
    assert.equal(replayAfterRevoke.isError, true);

    // Expiry during in-flight finalization must NOT discard staged bytes.
    let nowMs = 2_000_000;
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => { releaseCreate = r; });
    const discardedKeys: string[] = [];
    const raceService = createMcpDriveUploadService({
      driveFilesEnabled: () => true,
      signingSecret: () => 'test-secret-race',
      apiBaseUrl: () => 'https://api.deft.test',
      ttlMs: 1_000,
      now: () => nowMs,
      precheckUpload: async () => undefined,
      precheckNewVersion: async () => undefined,
      driveFileStorageKey: () => 'staged-race-key',
      writeDriveFileStream: async () => ({
        size: PDF_BYTES.byteLength,
        head: PDF_BYTES.subarray(0, ATTACHMENT_HEAD_BYTES),
        contentSha256: `sha256:${sha256Hex(PDF_BYTES)}`,
      }),
      discardDriveFile: async (k) => { discardedKeys.push(k); },
      processAttachmentHead: () => ({ status: 'ready', detectedMimeType: 'application/pdf' }) as any,
      driveFileProcessing: () => ({ status: 'ready', detectedMimeType: 'application/pdf' }) as any,
      createDriveFile: async () => {
        await createGate;
        return makeDriveFileShape({ name: 'race.pdf' });
      },
    });
    const racePrep = await raceService.prepare({
      actor: { id: 'u1', org_id: 'o1' },
      mode: 'create',
      drive_id: 'd1',
      name: 'race.pdf',
      mime_type: 'application/pdf',
      size_bytes: PDF_BYTES.byteLength,
    });
    await raceService.receive(racePrep.upload_id, racePrep.upload_token, PDF_BYTES, 'application/pdf');
    const firstFinalize = raceService.finalize({ actor: { id: 'u1', org_id: 'o1' }, upload_id: racePrep.upload_id });
    // Advance clock past expiry while finalize is awaiting createDriveFile!
    nowMs += 5_000;
    await assert.rejects(
      raceService.finalize({ actor: { id: 'u1', org_id: 'o1' }, upload_id: racePrep.upload_id }),
      (err: unknown) => err instanceof McpDriveUploadError && err.code === 'UPLOAD_FINALIZING',
    );
    assert.equal(discardedKeys.length, 0, 'expired retry during finalizing must never discard staged bytes');
    releaseCreate();
    const raceDone = await firstFinalize;
    assert.equal(raceDone.finalized, true);
    raceService.clear();

    // Verify request-gate exempts PUT /api/mcp-drive-upload/:uploadId so MCP-only clients are not blocked by session auth.
    const { SESSION_EXEMPT_ROUTES, matchesTemplate } = await import('../src/middleware/request-gate.js');
    const exempt = SESSION_EXEMPT_ROUTES.some(
      (entry) => (!entry.methods || entry.methods.includes('PUT')) && matchesTemplate(entry.path, `/api/mcp-drive-upload/${prepared.upload_id}`),
    );
    assert.equal(exempt, true, 'PUT /api/mcp-drive-upload/:uploadId must be listed in SESSION_EXEMPT_ROUTES');
  } finally {
    setDefaultMcpDriveUploadServiceForTest(null);
  }
});
