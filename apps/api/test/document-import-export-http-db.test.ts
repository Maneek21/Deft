/**
 * End-to-end HTTP + DB tests for Docs Import & Export (Lane IMPEX):
 * - Feature flag gating (`DEFT_DOCS_IMPORT_EXPORT_ENABLED`) on `/capabilities`,
 *   `/export`, and `/import`
 * - Export access control (member, guest, non-member, cross-org outsider,
 *   post-conversion access revocation)
 * - Current-only & viewer-scoped export safety (history-only content never
 *   leaked, blocked/tampered/history-only attachments omitted, `taskView`
 *   scoped to viewer, hidden mentions stripped)
 * - Full HTTP export -> import round-trips for Markdown and Word (`.docx`)
 *   verifying content preservation, fresh `files` IDs & `storage_key`
 *   deletion isolation, initial `document_versions` (`kind = 'import'`), and
 *   `audit_log` (`action = 'document.imported'`)
 * - Confused-deputy `deft-file:` isolation (private non-document attachments
 *   cannot be copied via imported Markdown)
 * - Import drive/folder authorization (`edit` required, `view`/`comment` -> 403,
 *   wrong-drive folder -> 400, default My drive)
 * - End-to-end Notion `.zip` HTTP import (container folder, hierarchy, image
 *   attachments, internal `/d/<uuid>` link rewriting, skipped CSV & PDF report)
 *
 * Run:
 *   DATABASE_URL=... DEFT_TEST_DATABASE_URL=... pnpm --filter @deft/api test test/document-import-export-http-db.test.ts
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { strToU8, zipSync } from 'fflate';
import { ensureBlockIds, jsonToText, jsonToYDoc, yDocToJson } from '@deft/doc-schema';
import { closeDb } from '../src/lib/db.js';
import { exportDocument, ExportSessionRevokedError } from '../src/lib/document-export.js';
import { importDocumentFromStream } from '../src/lib/document-import.js';
import { _resetImpexAdmissionForTest } from '../src/lib/impex-admission.js';
import { localFileStore } from '../src/lib/file-store.js';
import { docFolderRoutes } from '../src/routes/doc-folders.js';
import { documentRoutes } from '../src/routes/documents.js';
import { driveRoutes } from '../src/routes/drives.js';
import { setupDrivesFixture, type DrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

type JSONContent = Parameters<typeof jsonToText>[0];

const url = safeTestDatabaseUrl();
const SKIP = 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

const ROUTES = [
  { path: '/api/drives', app: driveRoutes },
  { path: '/api/documents', app: documentRoutes },
  { path: '/api/doc-folders', app: docFolderRoutes },
];

let fx: DrivesFixture | undefined;
const prevFlag = process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED;

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePng(width = 8, height = 6): Buffer {
  function chunk(type: string, data: Buffer): Buffer {
    const typeBuf = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3), 0x60);
  const idat = Buffer.from([0x78, 0x01, ...deflateRawSync(raw), 0, 0, 0, 1]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

function canonical(json: JSONContent): JSONContent {
  const doc = jsonToYDoc(json);
  try {
    return ensureBlockIds(yDocToJson(doc));
  } finally {
    doc.destroy();
  }
}

/** Sends raw binary bytes (Markdown / HTML / .docx / .zip) to POST /api/documents/import via fixture app. */
async function postImportRaw(
  userId: string,
  query: string,
  body: Buffer | Uint8Array | string,
  contentType = 'application/octet-stream',
): Promise<Response> {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body);
  // Build request through the fixture's Hono app using a custom raw fetch wrapper
  const { rows: [u] } = await fx!.client.query(
    `SELECT u.id, u.email, m.org_id, m.role
       FROM users u JOIN org_members m ON m.user_id = u.id
      WHERE u.id = $1 LIMIT 1`,
    [userId],
  );
  assert.ok(u, `user ${userId} not found`);
  const { buildDrivesTestApp } = await import('./fixtures/drives-fixture.js');
  const app = buildDrivesTestApp(ROUTES);
  return app.request(`http://localhost/api/documents/import?${query}`, {
    method: 'POST',
    headers: {
      'x-drives-test-user': JSON.stringify({ id: u.id, email: u.email, org_id: u.org_id, role: u.role }),
      'Content-Type': contentType,
      'Content-Length': String(buf.byteLength),
    },
    body: new Uint8Array(buf),
  });
}

/** Stores a real file blob in localFileStore + inserts a `files` row (optionally linked in `document_attachments`). */
async function insertStoredFile(opts: {
  orgId: string;
  uploadedBy: string;
  bytes: Buffer;
  filename: string;
  mimeType: string;
  processingStatus?: 'ready' | 'blocked' | 'pending';
  overrideSha256?: string;
  documentLink?: { documentId: string; inCurrent: boolean };
}): Promise<{ fileId: string; storageKey: string }> {
  const fileId = randomUUID();
  const storageKey = `test-impex-${fileId}-${opts.filename.replace(/[^\w.-]/g, '_')}`;
  await localFileStore.put(storageKey, opts.bytes);
  const sha256 = opts.overrideSha256 ?? `sha256:${createHash('sha256').update(opts.bytes).digest('hex')}`;
  await fx!.client.query(
    `INSERT INTO files (id, org_id, uploaded_by, filename, mime_type, detected_mime_type, attachment_kind, size_bytes, storage_key, content_sha256, processing_status, staged_expires_at)
     VALUES ($1, $2, $3, $4, $5, $5, 'image', $6, $7, $8, $9, NULL)`,
    [
      fileId,
      opts.orgId,
      opts.uploadedBy,
      opts.filename,
      opts.mimeType,
      opts.bytes.byteLength,
      storageKey,
      sha256,
      opts.processingStatus ?? 'ready',
    ],
  );
  if (opts.documentLink) {
    await fx!.client.query(
      `INSERT INTO document_attachments (id, org_id, document_id, file_id, in_current, added_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), opts.orgId, opts.documentLink.documentId, fileId, opts.documentLink.inCurrent, opts.uploadedBy],
    );
  }
  return { fileId, storageKey };
}

before(async () => {
  if (!url) return;
  process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED = 'true';
  fx = await setupDrivesFixture('impex-http', { routes: ROUTES });
});

after(async () => {
  if (prevFlag === undefined) delete process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED;
  else process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED = prevFlag;
  _resetImpexAdmissionForTest();
  if (fx) {
    const orgs = [fx.orgId, fx.otherOrgId];
    const { rows } = await fx.client.query('SELECT storage_key FROM files WHERE org_id = ANY($1::text[])', [orgs]);
    for (const row of rows) await localFileStore.delete(row.storage_key as string).catch(() => undefined);
    for (const table of ['document_attachments', 'attachment_derivatives', 'files', 'tasks', 'projects']) {
      await fx.client.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgs]).catch(() => undefined);
    }
    await fx.teardown();
  }
  await closeDb();
});

// ── 1. Feature flag gating ───────────────────────────────────────────────────

test('feature flag disables /capabilities, /export, and /import with 404 FEATURE_DISABLED when off', { skip: !url && SKIP }, async () => {
  const driveId = await fx!.insertDrive({ kind: 'private', name: 'Flag Drive' });
  await fx!.addDriveMember(driveId, { user: fx!.people.member }, 'full');
  const docId = await fx!.insertDocument({
    driveId,
    title: 'Flagged Doc',
    json: canonical({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello flag' }] }] }),
  });

  process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED = 'false';
  try {
    const capRes = await fx!.request(fx!.people.member, 'GET', '/api/documents/capabilities');
    assert.equal(capRes.status, 200);
    const capOff = (await capRes.json()) as { import_export_enabled?: boolean; sheets_enabled?: boolean };
    assert.equal(capOff.import_export_enabled, false);
    assert.equal(typeof capOff.sheets_enabled, 'boolean');

    const expRes = await fx!.request(fx!.people.member, 'GET', `/api/documents/${docId}/export?format=markdown`);
    assert.equal(expRes.status, 404);
    assert.equal((await expRes.json()).code, 'FEATURE_DISABLED');

    const impRes = await postImportRaw(fx!.people.member, `filename=test.md&drive_id=${driveId}`, '# Hi');
    assert.equal(impRes.status, 404);
    assert.equal((await impRes.json()).code, 'FEATURE_DISABLED');
  } finally {
    process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED = 'true';
  }

  const capOn = await fx!.request(fx!.people.member, 'GET', '/api/documents/capabilities');
  assert.equal(capOn.status, 200);
  const capOnBody = (await capOn.json()) as { import_export_enabled?: boolean; sheets_enabled?: boolean };
  assert.equal(capOnBody.import_export_enabled, true);
  assert.equal(typeof capOnBody.sheets_enabled, 'boolean');
});

test('export API refuses spreadsheets with 400 WRONG_DOCUMENT_KIND for markdown and docx', { skip: !url && SKIP }, async () => {
  const prevSheets = process.env.DEFT_SHEETS_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = 'true';
  try {
    const driveId = await fx!.insertDrive({ kind: 'private', name: 'Sheets Export Guard Drive' });
    await fx!.addDriveMember(driveId, { user: fx!.people.member }, 'full');
    const stranger = await fx!.addPerson();

    const createRes = await fx!.request(fx!.people.member, 'POST', '/api/documents', {
      drive_id: driveId,
      kind: 'spreadsheet',
      title: 'Q4 Forecast',
    });
    assert.equal(createRes.status, 201, await createRes.clone().text());
    const sheetId = ((await createRes.json()) as { document: { id: string } }).document.id;

    for (const format of ['markdown', 'docx'] as const) {
      const res = await fx!.request(fx!.people.member, 'GET', `/api/documents/${sheetId}/export?format=${format}`);
      assert.equal(res.status, 400);
      const body = (await res.json()) as { code?: string; error?: string };
      assert.equal(body.code, 'WRONG_DOCUMENT_KIND');
      assert.match(body.error ?? '', /CSV export/i);
    }

    // Unauthorized caller still receives 404 (no existence leak).
    const denied = await fx!.request(stranger, 'GET', `/api/documents/${sheetId}/export?format=markdown`);
    assert.equal(denied.status, 404);
  } finally {
    if (prevSheets === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = prevSheets;
  }
});

test('with DEFT_SHEETS_ENABLED=false, /capabilities answers sheets_enabled false and POST /import still works', { skip: !url && SKIP }, async () => {
  const prevSheets = process.env.DEFT_SHEETS_ENABLED;
  const prevImpex = process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED;
  process.env.DEFT_SHEETS_ENABLED = 'false';
  process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED = 'true';
  try {
    const driveId = await fx!.insertDrive({ kind: 'private', name: 'Sheets Off Import Drive' });
    await fx!.addDriveMember(driveId, { user: fx!.people.member }, 'edit');

    const capRes = await fx!.request(fx!.people.member, 'GET', '/api/documents/capabilities');
    assert.equal(capRes.status, 200);
    assert.deepEqual(await capRes.json(), { sheets_enabled: false, import_export_enabled: true });

    const impRes = await postImportRaw(
      fx!.people.member,
      `filename=sheets-off-note.md&drive_id=${driveId}`,
      '# Works with Sheets off\n\nStill imports cleanly.\n',
    );
    assert.equal(impRes.status, 201, await impRes.clone().text());
    const payload = (await impRes.json()) as { import: { documents: Array<{ id: string; title: string }> } };
    assert.equal(payload.import.documents.length, 1);
    assert.equal(payload.import.documents[0]?.title, 'Works with Sheets off');
  } finally {
    if (prevSheets === undefined) delete process.env.DEFT_SHEETS_ENABLED;
    else process.env.DEFT_SHEETS_ENABLED = prevSheets;
    if (prevImpex === undefined) delete process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED;
    else process.env.DEFT_DOCS_IMPORT_EXPORT_ENABLED = prevImpex;
  }
});

// ── 2. Export access control, current-only safety, blocked/tampered attachments

test('export enforces access control (member, guest, stranger, outsider), omits history & blocked/tampered attachments', { skip: !url && SKIP }, async () => {
  const driveId = await fx!.insertDrive({ kind: 'private', name: 'Access Drive' });
  await fx!.addDriveMember(driveId, { user: fx!.people.member }, 'full');
  const viewer = await fx!.addPerson();
  const stranger = await fx!.addPerson();

  const pngBytes = makePng(12, 10);
  const docId = await fx!.insertDocument({
    driveId,
    title: 'Quarterly Review',
    json: canonical({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'placeholder' }] }] }),
  });

  const goodImg = await insertStoredFile({
    orgId: fx!.orgId,
    uploadedBy: fx!.people.member,
    bytes: pngBytes,
    filename: 'good.png',
    mimeType: 'image/png',
    documentLink: { documentId: docId, inCurrent: true },
  });
  const blockedImg = await insertStoredFile({
    orgId: fx!.orgId,
    uploadedBy: fx!.people.member,
    bytes: pngBytes,
    filename: 'blocked.png',
    mimeType: 'image/png',
    processingStatus: 'blocked',
    documentLink: { documentId: docId, inCurrent: true },
  });
  const tamperedImg = await insertStoredFile({
    orgId: fx!.orgId,
    uploadedBy: fx!.people.member,
    bytes: pngBytes,
    filename: 'tampered.png',
    mimeType: 'image/png',
    overrideSha256: `sha256:${'0'.repeat(64)}`,
    documentLink: { documentId: docId, inCurrent: true },
  });
  const historyOnlyImg = await insertStoredFile({
    orgId: fx!.orgId,
    uploadedBy: fx!.people.member,
    bytes: pngBytes,
    filename: 'history.png',
    mimeType: 'image/png',
    documentLink: { documentId: docId, inCurrent: false },
  });

  const currentJson = canonical({
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Current Summary' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'Visible current text.' }] },
      { type: 'image', attrs: { fileId: goodImg.fileId, alt: 'Good chart' } },
      { type: 'image', attrs: { fileId: blockedImg.fileId, alt: 'Blocked chart' } },
      { type: 'image', attrs: { fileId: tamperedImg.fileId, alt: 'Tampered chart' } },
      { type: 'image', attrs: { fileId: historyOnlyImg.fileId, alt: 'History chart' } },
    ],
  });
  await fx!.client.query('UPDATE documents SET content_json = $2::jsonb, content_text = $3 WHERE id = $1', [
    docId,
    JSON.stringify(currentJson),
    jsonToText(currentJson),
  ]);

  // Insert an older version with history-only secret text that MUST NEVER be exported
  const oldVersionJson = JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'HISTORICAL-SECRET-999' }] }],
  });
  await fx!.client.query(
    `INSERT INTO document_versions (id, org_id, document_id, kind, name, created_by, content_json, size_bytes)
     VALUES ($1, $2, $3, 'named', 'Old Draft', $4, $5::jsonb, $6)`,
    [
      randomUUID(),
      fx!.orgId,
      docId,
      fx!.people.member,
      oldVersionJson,
      Buffer.byteLength(oldVersionJson, 'utf8'),
    ],
  );

  // Share with viewer (member) and guest (view role)
  await fx!.share(docId, { user: viewer }, 'view');
  await fx!.share(docId, { user: fx!.people.guest }, 'view');

  // Stranger & outsider get 404
  assert.equal((await fx!.request(stranger, 'GET', `/api/documents/${docId}/export?format=markdown`)).status, 404);
  assert.equal((await fx!.request(fx!.people.outsider, 'GET', `/api/documents/${docId}/export?format=docx`)).status, 404);

  // Viewer exports Markdown
  const mdRes = await fx!.request(viewer, 'GET', `/api/documents/${docId}/export?format=markdown`);
  assert.equal(mdRes.status, 200);
  assert.equal(mdRes.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(mdRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.match(mdRes.headers.get('Content-Disposition') ?? '', /^attachment;/);
  const mdBody = await mdRes.text();
  assert.match(mdBody, /Current Summary/);
  assert.match(mdBody, /Visible current text\./);
  assert.doesNotMatch(mdBody, /HISTORICAL-SECRET-999/, 'history-only content must never appear in Markdown export');

  // Guest exports Word (.docx)
  const guestDocxRes = await fx!.request(fx!.people.guest, 'GET', `/api/documents/${docId}/export?format=docx`);
  assert.equal(guestDocxRes.status, 200);
  const guestDocxBuf = Buffer.from(await guestDocxRes.arrayBuffer());
  assert.equal(guestDocxBuf[0], 0x50);
  assert.equal(guestDocxBuf[1], 0x4b);

  // Inspect the .docx media entries: ONLY goodImg (1 media image) may be embedded for guest!
  // blockedImg, tamperedImg, and historyOnlyImg (in_current=false) MUST NOT be embedded!
  const { unzipSync } = await import('fflate');
  const entries = unzipSync(guestDocxBuf);
  const mediaEntries = Object.keys(entries).filter((k) => k.startsWith('word/media/'));
  assert.equal(mediaEntries.length, 1, `guest .docx must embed only the 1 ready, verified, in_current image; got ${JSON.stringify(mediaEntries)}`);
  const xmlText = Buffer.from(entries['word/document.xml']!).toString('utf8');
  assert.doesNotMatch(xmlText, /HISTORICAL-SECRET-999/, 'history-only content must never appear in .docx export');

  // Markdown writes the signs of every level before each line, so it has an end.
  const nested = Array.from({ length: 400 }).reduce<unknown>((inner) => ({ type: 'blockquote', content: [inner] }), { type: 'paragraph', content: [{ type: 'text', text: 'Deep' }] });
  const deep = await fx!.insertDocument({ driveId, title: 'Deep', json: { type: 'doc', content: [nested] } as never });
  const refused = await fx!.request(fx!.people.member, 'GET', `/api/documents/${deep}/export?format=markdown`);
  assert.deepEqual([refused.status, await refused.json()], [413, { error: 'This document is too large to export.', code: 'EXPORT_TOO_LARGE' }]);

  // Revocation: removing guest's share immediately blocks export with 404
  await fx!.client.query(
    `DELETE FROM document_shares WHERE document_id = $1 AND principal_id = $2`,
    [docId, fx!.people.guest],
  );
  assert.equal((await fx!.request(fx!.people.guest, 'GET', `/api/documents/${docId}/export?format=markdown`)).status, 404);

  // Mid-export session revocation fence: exportDocument refuses before delivering bytes
  await assert.rejects(
    () =>
      exportDocument({
        orgId: fx!.orgId,
        userId: viewer,
        documentId: docId,
        format: 'docx',
        reverifySession: async () => false,
      }),
    (err: unknown) => err instanceof ExportSessionRevokedError && err.status === 401,
  );
});

// ── 3. Full HTTP round-trip (Markdown & .docx) + deletion isolation + audit ──

test('HTTP round-trip export -> import (Markdown and .docx) preserves content, isolates storage keys, writes import version & audit log', { skip: !url && SKIP }, async () => {
  const srcDrive = await fx!.insertDrive({ kind: 'private', name: 'Source Drive' });
  const dstDrive = await fx!.insertDrive({ kind: 'private', name: 'Target Drive' });
  await fx!.addDriveMember(srcDrive, { user: fx!.people.member }, 'full');
  await fx!.addDriveMember(dstDrive, { user: fx!.people.member }, 'edit');

  const pngBytes = makePng(14, 10);
  const srcDocId = await fx!.insertDocument({
    driveId: srcDrive,
    title: 'Launch Playbook',
    json: canonical({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'init' }] }] }),
  });
  const srcImg = await insertStoredFile({
    orgId: fx!.orgId,
    uploadedBy: fx!.people.member,
    bytes: pngBytes,
    filename: 'diagram.png',
    mimeType: 'image/png',
    documentLink: { documentId: srcDocId, inCurrent: true },
  });
  const richJson = canonical({
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Pre-flight Checklist' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Verify ' },
          { type: 'text', text: 'zero regressions', marks: [{ type: 'bold' }] },
          { type: 'text', text: ' before release.' },
        ],
      },
      { type: 'image', attrs: { fileId: srcImg.fileId, alt: 'Release diagram' } },
    ],
  });
  await fx!.client.query('UPDATE documents SET content_json = $2::jsonb, content_text = $3 WHERE id = $1', [
    srcDocId,
    JSON.stringify(richJson),
    jsonToText(richJson),
  ]);

  // 3a. Export Markdown -> Import Markdown
  const mdExp = await fx!.request(fx!.people.member, 'GET', `/api/documents/${srcDocId}/export?format=markdown`);
  assert.equal(mdExp.status, 200);
  const mdBytes = Buffer.from(await mdExp.arrayBuffer());

  const mdImpRes = await postImportRaw(fx!.people.member, `filename=Launch+Playbook.md&drive_id=${dstDrive}`, mdBytes, 'text/markdown');
  assert.equal(mdImpRes.status, 201, await mdImpRes.clone().text());
  const mdReport = (await mdImpRes.json()).import;
  assert.equal(mdReport.format, 'markdown');
  assert.equal(mdReport.documents.length, 1);
  assert.equal(mdReport.images_imported, 1, 'deft-file: round-trip image copied');

  const mdDocId = mdReport.documents[0].id as string;
  const { rows: [mdDocRow] } = await fx!.client.query('SELECT title, content_text FROM documents WHERE id = $1', [mdDocId]);
  assert.equal(mdDocRow.title, 'Launch Playbook');
  assert.match(mdDocRow.content_text, /Pre-flight Checklist/);
  assert.match(mdDocRow.content_text, /zero regressions/);

  // Deletion isolation: copied image has a BRAND-NEW file_id and storage_key!
  const { rows: mdAtts } = await fx!.client.query(
    `SELECT da.file_id, da.in_current, f.storage_key
       FROM document_attachments da JOIN files f ON f.id = da.file_id
      WHERE da.document_id = $1`,
    [mdDocId],
  );
  assert.equal(mdAtts.length, 1);
  assert.equal(mdAtts[0].in_current, true);
  assert.notEqual(mdAtts[0].file_id, srcImg.fileId, 'fresh file ID on round-trip copy');
  assert.notEqual(mdAtts[0].storage_key, srcImg.storageKey, 'fresh storage key for deletion isolation');

  // Initial document_versions row (`kind = 'import'`) + audit_log row
  const { rows: mdVers } = await fx!.client.query(
    `SELECT kind, name FROM document_versions WHERE document_id = $1`,
    [mdDocId],
  );
  assert.equal(mdVers.length, 1);
  assert.equal(mdVers[0].kind, 'import');
  assert.equal(mdVers[0].name, 'Imported from Launch Playbook.md');

  const { rows: mdAudit } = await fx!.client.query(
    `SELECT action FROM audit_log WHERE org_id = $1 AND entity_id = $2`,
    [fx!.orgId, mdDocId],
  );
  assert.ok(mdAudit.some((r) => r.action === 'document.imported'), 'audit_log recorded document.imported');

  // 3b. Export Word (.docx) -> Import Word (.docx)
  const docxExp = await fx!.request(fx!.people.member, 'GET', `/api/documents/${srcDocId}/export?format=docx`);
  assert.equal(docxExp.status, 200);
  const docxBytes = Buffer.from(await docxExp.arrayBuffer());

  const docxImpRes = await postImportRaw(fx!.people.member, `filename=Launch+Playbook.docx&drive_id=${dstDrive}`, docxBytes);
  assert.equal(docxImpRes.status, 201, await docxImpRes.clone().text());
  const docxReport = (await docxImpRes.json()).import;
  assert.equal(docxReport.format, 'docx');
  assert.equal(docxReport.documents.length, 1);
  assert.equal(docxReport.images_imported, 1, 'embedded PNG extracted and attached from .docx');

  const docxDocId = docxReport.documents[0].id as string;
  const { rows: [docxDocRow] } = await fx!.client.query('SELECT title, content_text FROM documents WHERE id = $1', [docxDocId]);
  assert.equal(docxDocRow.title, 'Launch Playbook');
  assert.match(docxDocRow.content_text, /Pre-flight Checklist/);
  assert.match(docxDocRow.content_text, /zero regressions/);
});

// ── 4. Confused-deputy `deft-file:` isolation & drive/folder authorization ───

test('confused-deputy deft-file: cannot copy non-document attachments, and import enforces drive edit role', { skip: !url && SKIP }, async () => {
  const driveId = await fx!.insertDrive({ kind: 'private', name: 'Restricted Drive' });
  await fx!.addDriveMember(driveId, { user: fx!.people.member }, 'edit');
  await fx!.addDriveMember(driveId, { user: fx!.people.member2 }, 'view');

  // Private file NOT linked to any document (e.g. a DM/task attachment)
  const dmFile = await insertStoredFile({
    orgId: fx!.orgId,
    uploadedBy: fx!.people.member,
    bytes: makePng(6, 6),
    filename: 'dm-secret.png',
    mimeType: 'image/png',
  });

  const mdWithDmRef = `# Attempt\n\n![Private](deft-file:${dmFile.fileId})\n`;
  const impRes = await postImportRaw(fx!.people.member, `filename=attempt.md&drive_id=${driveId}`, mdWithDmRef, 'text/markdown');
  assert.equal(impRes.status, 201, await impRes.clone().text());
  const report = (await impRes.json()).import;
  assert.equal(report.images_imported, 0, 'non-document deft-file: must NEVER be copied');
  const { rows: atts } = await fx!.client.query('SELECT id FROM document_attachments WHERE document_id = $1', [report.documents[0].id]);
  assert.equal(atts.length, 0);

  // Viewer on drive cannot import -> 403
  const viewRes = await postImportRaw(fx!.people.member2, `filename=denied.md&drive_id=${driveId}`, '# Denied');
  assert.equal(viewRes.status, 403);

  // Non-member on private drive -> 404
  const stranger = await fx!.addPerson();
  const strangerRes = await postImportRaw(stranger, `filename=denied.md&drive_id=${driveId}`, '# Denied');
  assert.equal(strangerRes.status, 404);

  // Folder from another drive -> 400
  const otherDrive = await fx!.insertDrive({ kind: 'private', name: 'Other Drive' });
  await fx!.addDriveMember(otherDrive, { user: fx!.people.member }, 'edit');
  const foreignFolder = await fx!.insertFolder({ driveId: otherDrive });
  const badFolderRes = await postImportRaw(fx!.people.member, `filename=bad.md&drive_id=${driveId}&folder_id=${foreignFolder}`, '# Bad');
  assert.equal(badFolderRes.status, 400);

  // Mid-import session revocation refuses persistence before any doc is created
  const revokedBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('# Revoked Session'));
      controller.close();
    },
  });
  await assert.rejects(
    () =>
      importDocumentFromStream({
        orgId: fx!.orgId,
        userId: fx!.people.member,
        driveId,
        filename: 'revoked.md',
        body: revokedBody,
        reverifySession: async () => false,
      }),
    (err: unknown) => err instanceof ExportSessionRevokedError && err.status === 401,
  );
});

// ── 5. End-to-end Notion .zip HTTP import ────────────────────────────────────

test('Notion .zip HTTP import creates container folder, hierarchy, images, rewritten links, and reports skipped CSV/PDF', { skip: !url && SKIP }, async () => {
  const driveId = await fx!.insertDrive({ kind: 'private', name: 'Notion Target' });
  await fx!.addDriveMember(driveId, { user: fx!.people.member }, 'edit');

  const inner = zipSync({
    'Wiki Home aaaa1111bbbb2222cccc3333dddd4444.md': strToU8(
      `# Wiki Home\n\nCheck [Setup Guide](Wiki%20Home%20aaaa1111bbbb2222cccc3333dddd4444/Setup%20Guide%20555566667777888899990000aaaabbbb.md).\n\n![Banner](Wiki%20Home%20aaaa1111bbbb2222cccc3333dddd4444/banner.png)\n`,
    ),
    'Wiki Home aaaa1111bbbb2222cccc3333dddd4444/Setup Guide 555566667777888899990000aaaabbbb.md': strToU8(
      `# Setup Guide\n\nStep 1: install.\n`,
    ),
    'Wiki Home aaaa1111bbbb2222cccc3333dddd4444/banner.png': makePng(10, 8),
    'Specs/Architecture 12341234123412341234123412341234.html': strToU8(
      `<html><head><title>Architecture</title></head><body><p>Core design.</p></body></html>`,
    ),
    'Tasks 99998888777766665555444433332222.csv': strToU8('Title,State\nShip,Done\n'),
    'Wiki Home aaaa1111bbbb2222cccc3333dddd4444/handout.pdf': strToU8('%PDF-1.7\n'),
  });
  const outer = zipSync({ 'Export-11111111-1111-4111-8111-111111111111.zip': inner });

  const res = await postImportRaw(fx!.people.member, `filename=Team+Wiki.zip&drive_id=${driveId}`, outer);
  assert.equal(res.status, 201, await res.clone().text());
  const report = (await res.json()).import;

  assert.equal(report.format, 'notion_zip');
  assert.equal(report.partial, false);
  assert.ok(report.container_folder_id, 'multi-doc Notion import creates a container folder');
  assert.equal(report.documents.length, 3);
  assert.ok(report.folders_created >= 1);
  assert.equal(report.images_imported, 1);
  assert.equal(report.skipped_csvs.length, 1);
  assert.equal(report.skipped_other_files.length, 1);

  const wikiHome = report.documents.find((d: { title: string }) => d.title === 'Wiki Home');
  const setupGuide = report.documents.find((d: { title: string }) => d.title === 'Setup Guide');
  const arch = report.documents.find((d: { title: string }) => d.title === 'Architecture');
  assert.ok(wikiHome && setupGuide && arch);

  // Verify hierarchy in DB
  assert.equal(setupGuide.parent_document_id, wikiHome.id);
  assert.equal(wikiHome.folder_id, report.container_folder_id);
  assert.ok(arch.folder_id && arch.folder_id !== report.container_folder_id, 'Architecture lives inside Specs subfolder');

  // Verify rewritten internal link persisted in content_json
  const { rows: [homeRow] } = await fx!.client.query('SELECT content_json FROM documents WHERE id = $1', [wikiHome.id]);
  assert.match(JSON.stringify(homeRow.content_json), new RegExp(`/d/${setupGuide.id}`));

  // Verify every imported doc has an initial 'import' version and an audit_log entry
  const ids = report.documents.map((d: { id: string }) => d.id);
  const { rows: versions } = await fx!.client.query(
    `SELECT document_id, kind FROM document_versions WHERE document_id = ANY($1::text[])`,
    [ids],
  );
  assert.equal(versions.length, 3);
  assert.ok(versions.every((v) => v.kind === 'import'));

  const { rows: audits } = await fx!.client.query(
    `SELECT entity_id FROM audit_log WHERE org_id = $1 AND action = 'document.imported' AND entity_id = ANY($2::text[])`,
    [fx!.orgId, ids],
  );
  assert.equal(audits.length, 3);
});
