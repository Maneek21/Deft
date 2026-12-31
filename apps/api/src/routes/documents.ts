// Documents (spec 5.1; plan Task F5). The roles, the sub-page rules, the lock
// order, the access-loss path and the events are in lib/documents.ts, which
// every write here goes through. Reads go through the access check
// (lib/document-access.ts): a document the caller can't see, in this
// workspace or another, is a 404.
//
// GET /:id answers in one read-only snapshot (the role, the document, its
// drive and its breadcrumb). Create and PATCH answer with the document as
// read in their own write transaction, never by a query after the commit.
// What a caller is shown follows rule C4: every document answer uses
// lib/documents.ts's viewerDocumentColumns, so a folder or parent page the
// caller can't see is null; the drive's name and kind show only to someone
// who can view the drive; the breadcrumb shows hidden ancestors as "Shared
// with you"; a delete answers with only the ids the caller could view.
// Content comes through live editing (F7); `content_json` is included only
// when live editing is off (DEFT_DOCUMENTS_LIVE=off, liveEditingEnabled) or
// `?content=1` asks for it. A document over the size cap is refused with 413
// TOO_LARGE.
//
// Routes that take no body (delete, restore, star and unstar) accept none,
// one of only JSON whitespace, or well-formed JSON, and answer anything else
// with 400 before changing anything. Removing a share takes an optional body
// on the same terms: none, or `{ include_subpages }`; any other JSON value
// (null aside) is 400 too.
//
// Cards (F13; lib/chat-documents.ts): POST /cards { ids } answers, for at most
// 50 ids, a card for each document the caller can open and null for every
// other id, one that doesn't exist or belongs to another workspace included,
// so it can't be used to find out whether a document exists. A drive the
// caller can't see is named null.
//
// Sharing (F9; the rules, the lock order and who is told are in
// lib/document-shares.ts): GET /:id/shares needs edit; POST /:id/shares,
// PATCH and DELETE /:id/shares/:shareId need edit, and a share gives at most
// edit (400 ROLE_TOO_HIGH); GET /:id/audience?space_id= needs view and a seat
// in the chat. POST, DELETE and a lowering PATCH reach the sub-pages too
// unless `include_subpages` is false (DELETE takes it as an optional body).
//
// Versions (F8; the rules are in lib/document-versions.ts): every route needs
// edit. A document the caller can't open is 404, checked first; then the two
// reads, GET /:id/versions and GET /:id/versions/:vid, and a restore, POST
// /:id/versions/:vid/restore (any version, one the guest named included),
// refuse a guest at any role, edit included, with 403 FORBIDDEN_ROLE (G2: a
// guest sees only the current document); naming stays open to a guest with
// edit; then a role below edit is 403 FORBIDDEN_ROLE; then a
// version that isn't the document's is 404 VERSION_NOT_FOUND. GET /:id/versions[?limit=&before=] lists newest
// first, at most 200 a page (default 100), `next_before` continuing;
// GET /:id/versions/:vid adds `content_json`; POST /:id/versions { name }
// names the current content; POST /:id/versions/:vid/restore takes no body.
// The list carries `history_over_limit` for a full-access caller alone (S5).
// A guest with edit sees the list and a version (F8's rule, unchanged).
//
// The changes view and who wrote what (S5; lib/document-diff.ts,
// lib/document-authors.ts): GET /:id/compare?from=&to=&agents_only=1
// (`to` a version id or `current`) answers { changes }, each block change
// with its text and who made it; GET /:id/authors answers { authors }, by
// block id, { created_by, last_by, last_at }, ids only (the web names people
// through the members list); for a document being edited live, the blocks
// changed since its last derived store are credited from the live server
// (VID-Q2). Both need edit, and a guest is 403 whatever
// their role: a guest sees only the current document. POST
// /:id/versions/:vid/remove-content takes no body, needs full access (never
// a guest), and is audited; 409 VERSION_CONTENT_REMOVED when already removed,
// and for a comparison from or to a removed version.
// A restore goes through the one writer, whose refusals answer: FORBIDDEN
// 403, TOO_LARGE 413, BUSY 503 with Retry-After (live editing can't take
// the write now; nothing changed, so the client tries again), and
// INVALID_CONTENT or REVISION_CHANGED 409.
//
// Agent edits (M4; the rules are in lib/document-edit.ts): POST
// /agent-edits/:actionId/undo takes no body and needs edit on the document
// the action edited. An action that isn't there, or whose document the
// caller can't open, is 404; below edit, or a guest (G2: an undo brings back
// earlier content), is 403 FORBIDDEN_ROLE; the writer's
// refusals answer as for a restore. It answers { restored_block_ids,
// conflicted_block_ids }; undoing again restores nothing.
//
// Suggestions (M6; the rules are in lib/document-suggestions.ts): GET
// /:id/suggestions needs view and answers { mine, others }: the caller's own
// pending suggestions (each with the agent's `agent_user_id`, an id only, M9),
// and everyone else's only as { pending, asker_name }.
// Only the person who asked reviews (GET /:id/suggestions/:sid), applies
// (POST .../apply { block_ids: string[] | 'all', revision? }) or rejects (POST
// .../reject, no body) a suggestion: anyone else who can open the document
// is 403 NOT_REQUESTER, anyone who can't (or a suggestion not on this
// document) is 404. Applying answers { status, applied_block_ids, version_id };
// 409 SUGGESTION_ALREADY_RESOLVING when another apply or a decision came
// first, 409 REVISION_CHANGED when the document moved since the review read
// at `revision` (REVIEW_IN_DOCUMENT without it), 409 NOTHING_TO_APPLY, 409
// SUGGESTION_NOT_APPLIED when it was closed instead, and 503 BUSY.
//
// Mentioned in (S3; lib/native-mentions.ts documentMentionedIn): GET
// /:id/mentioned-in needs view (a document the caller can't open is 404) and
// answers { mentioned_in: [{ source_kind, source_id, title, link, at }] }:
// the places that mention the document, each only where the caller can see
// it, with a title and a link but never the source's text. Empty while
// DEFT_NATIVE_MENTIONS_ENABLED is off.
//
// Knowledge (170; lib/document-knowledge.ts): GET /:id/knowledge needs view
// (a document the caller can't open is 404) and answers { pages: [{ id, slug,
// title }] }: the Knowledge pages made from the document that the caller can
// open; none for a guest.
//
// Settings (M5; the rules are in lib/document-edit-landing.ts), mounted at
// /api/document-settings: GET answers { agent_edit_mode }, the caller's own
// setting in their workspace, `suggest_when_open` when they have saved none;
// PATCH { agent_edit_mode } saves it ('direct', 'suggest' or
// 'suggest_when_open'; any other body is 400). Both need an active
// membership: an inactive member is 403 ORG_MEMBERSHIP_INACTIVE.
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { and, eq, sql } from 'drizzle-orm';
import type { PgTransactionConfig } from 'drizzle-orm/pg-core';
import { DOCUMENT_KINDS, docFavorites, documents, documentSpreadsheets, drives } from '@deft/db/documents';
import { BUILT_IN_TEMPLATES, withoutFileImageSources, type BuiltInTemplateKey } from '@deft/doc-schema';
import { liveEditingEnabled } from '../collab/limits.js';
import { sheetsEnabled } from '../lib/sheets-flag.js';
import { docsImportExportEnabled } from '../lib/docs-import-export-flag.js';
import { exportDocument, ExportSessionRevokedError } from '../lib/document-export.js';
import { importDocumentFromStream } from '../lib/document-import.js';
import { ImportWorkerError } from '../lib/document-import-worker-runner.js';
import { ImpexBusyError } from '../lib/impex-admission.js';
import { verifyWebAccess } from '../lib/web-sessions.js';
import { limitResponse, WorkspaceLimitError } from '../lib/workspace-limits.js';
import { db } from '../lib/db.js';
import { documentRoleFor, visibleDriveIdSql } from '../lib/document-access.js';
import { accessLossBarrierCovers, currentAccessGeneration } from '../lib/document-access-change.js';
import {
  createDocumentInTx, documentBreadcrumb, DocumentRefusal, favoriteDocumentsQuery, linkTemplateFilesInTx, listTemplates, moveDocument, recentDocumentsQuery, requireCreatePlace, restoreDocument,
  sharedDocumentsQuery,
  softDeleteDocument, templateContentInTx, updateDocument, viewerDocumentColumns, viewerDocumentInTx,
} from '../lib/documents.js';
import {
  changeShareRole, documentAudience, listDocumentAccess, removeShare, shareDocument, shareShape,
} from '../lib/document-shares.js';
import { couldSeeLegacySource, mappedTargetId } from '../lib/legacy-notes.js';
import { jsonBody, noBodyOrJson } from '../lib/request-body.js';
import { documentCards, MAX_DOCUMENT_CARDS } from '../lib/chat-documents.js';
import { DocumentWriteRefused, type DocumentWriteRefusalCode } from '../lib/document-writer.js';
import { undoAgentEdit } from '../lib/document-edit.js';
import { applySuggestion, listDocumentSuggestions, rejectSuggestion, reviewSuggestion } from '../lib/document-suggestions.js';
import { AGENT_EDIT_MODES, agentEditModeFor, setAgentEditMode } from '../lib/document-edit-landing.js';
import { getActiveOrgMembership } from '../lib/org-membership.js';
import { documentMentionedIn } from '../lib/native-mentions.js';
import { documentKnowledgePages } from '../lib/document-knowledge.js';
import {
  assertHistoryDetailAccess, createVersionInTx, getVersion, listVersions, nameVersion, removeVersionContent, restoreVersion, VERSION_PAGE_DEFAULT, VERSION_PAGE_MAX,
} from '../lib/document-versions.js';
import { workingDocumentLinkIds } from '../lib/document-outside-rule.js';
import { compareVersionsDetailed } from '../lib/document-diff.js';
import { listBlockAuthors, withLiveCredits } from '../lib/document-authors.js';
import { liveBlockCreditsOf } from '../collab/server.js';
import { SheetJobRefusal } from '../lib/sheet-jobs.js';
import { finishedValues } from '../lib/sheet-values.js';
import { getOrgTimezone } from '../lib/task-dates.js';
import { contentDispositionAttachment } from '../lib/impex-image.js';
import { exportSheetAsCsv, exportSheetAsXlsx, importCsvIntoSheet, importXlsxIntoSheet, previewXlsxImport, readCsvAsNewSheet, readCurrentSheet, SHEET_SORT_STATE_MAX_CHARS, sortSheetPermanently } from '../lib/sheets.js';
import { SHEET_LIMITS, type SheetSnapshotV1, type SheetVersionEnvelopeV1 } from '@deft/sheet-schema';
import type { JSONContent } from '../collab/persistence.js';

export const documentRoutes = new Hono();
/** Mounted at /api/document-templates (M1). */
export const documentTemplateRoutes = new Hono();
/** Mounted at /api/document-settings (M5): the caller's own settings in their workspace. */
export const documentSettingsRoutes = new Hono();

// GET /api/document-templates: the built-in, workspace and personal templates
// the caller can use. POST /api/documents takes `template` (see lib/documents.ts).
documentTemplateRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    return c.json(await listTemplates(user.id, user.org_id));
  } catch (error) {
    return failed(c, error, 'list templates');
  }
});

const idSchema = z.string().trim().min(1).max(200);
const titleSchema = z.string().trim().max(500);
const createSchema = z.object({
  drive_id: idSchema.optional(),
  folder_id: idSchema.nullable().optional(),
  parent_document_id: idSchema.nullable().optional(),
  kind: z.enum(DOCUMENT_KINDS).optional(),
  title: titleSchema.optional(),
  json: z.looseObject({ type: z.literal('doc') }).optional(),
  /** A built-in template, or a template document the caller can open; its content and title are the defaults. */
  template: z.union([
    z.object({ builtin: z.enum(BUILT_IN_TEMPLATES.map((t) => t.key) as [BuiltInTemplateKey, ...BuiltInTemplateKey[]]) }).strict(),
    z.object({ document_id: idSchema }).strict(),
  ]).optional(),
}).refine((body) => !(body.template && body.json), { message: 'Give a template or content, not both' })
  .refine((body) => !(body.kind === 'spreadsheet' && (body.template || body.json)), {
    message: 'Spreadsheets do not accept document templates or rich-text content',
  });
/** Content never changes here (rule C2): an unknown key, `json` included, is refused. */
const updateSchema = z.object({
  title: titleSchema.optional(),
  icon: z.string().trim().min(1).max(64).nullable().optional(),
  is_template: z.boolean().optional(),
}).strict();
const moveSchema = z.object({
  drive_id: idSchema,
  folder_id: idSchema.nullable().optional(),
  parent_document_id: idSchema.nullable().optional(),
  position: z.number().finite().optional(),
});
/** `full` parses so it can be refused as ROLE_TOO_HIGH rather than as invalid input. */
const shareRoleSchema = z.enum(['full', 'edit', 'comment', 'view']);
const shareSchema = z.object({
  principal_type: z.enum(['user', 'space']),
  principal_id: idSchema,
  role: shareRoleSchema,
  include_subpages: z.boolean().optional(),
});
const shareRoleChangeSchema = z.object({ role: shareRoleSchema, include_subpages: z.boolean().optional() });
/** DELETE's optional body. */
const shareRemoveSchema = z.object({ include_subpages: z.boolean().optional() });
const cardsSchema = z.object({ ids: z.array(idSchema).max(MAX_DOCUMENT_CARDS) });
const importFormatSchema = z.enum(['markdown', 'html', 'docx', 'notion_zip']);
const importQuerySchema = z.object({
  drive_id: idSchema.optional(),
  folder_id: idSchema.optional(),
  filename: z.string().trim().min(1).max(300),
  format: importFormatSchema.optional(),
  again: z.literal('1').optional(),
});
const versionNameSchema = z.object({ name: z.string().trim().min(1).max(200) });
const versionPageSchema = z.object({
  limit: z.string().regex(/^\d{1,4}$/).transform(Number).pipe(z.number().int().min(1).max(VERSION_PAGE_MAX)).optional(),
  before: idSchema.optional(),
});
const compareSchema = z.object({
  from: idSchema,
  to: z.union([z.literal('current'), idSchema]),
  agents_only: z.enum(['0', '1']).optional(),
});
const settingsSchema = z.object({ agent_edit_mode: z.enum(AGENT_EDIT_MODES) }).strict();
/** The blocks of a suggestion to apply (each one it changes, or every one), and the document revision the review was read at. */
const applySuggestionSchema = z.object({
  block_ids: z.union([z.literal('all'), z.array(idSchema).min(1).max(1000)]),
  revision: z.number().int().min(0).optional(),
}).strict();
const sheetSortSchema = z.object({
  col_id: z.string().trim().min(1).max(32),
  direction: z.enum(['asc', 'desc']),
  preserve_header_row: z.boolean().optional(),
  expected_revision: z.number().int().min(0).optional(),
  // The sorter's own Yjs state (base64 of a Yjs snapshot); whether it is this sheet's state is sortSheetPermanently's to judge.
  expected_state: z.string().min(1).max(SHEET_SORT_STATE_MAX_CHARS).optional(),
}).strict();

const importNewCsvSchema = z.object({
  drive_id: idSchema.optional(),
  folder_id: idSchema.nullable().optional(),
  title: titleSchema.optional(),
  csv: z.string(),
  delimiter: z.enum([',', ';', '\t']).optional(),
  has_header: z.boolean().optional(),
  import_formulas: z.boolean().optional(),
}).strict();

const importIntoSheetCsvSchema = z.object({
  csv: z.string(),
  mode: z.enum(['replace', 'append']).optional(),
  delimiter: z.enum([',', ';', '\t']).optional(),
  has_header: z.boolean().optional(),
  import_formulas: z.boolean().optional(),
  expected_revision: z.number().int().min(0).optional(),
}).strict();

const importXlsxQuerySchema = z.object({
  mode: z.enum(['replace', 'append']).optional(),
  has_header: z.enum(['0', '1']).optional(),
  expected_revision: z.string().regex(/^\d{1,15}$/).transform(Number).optional(),
}).strict();

/** One snapshot for GET /:id's role, document, drive and breadcrumb. */
const READ_SNAPSHOT: PgTransactionConfig = { isolationLevel: 'repeatable read', accessMode: 'read only' };

let documentGetHookForTest: ((documentId: string) => Promise<void>) | null = null;
/** Test seam (M8 consult S-F1): awaited in GET /:id's snapshot, after the document is read. */
export function _setDocumentGetHookForTest(hook: ((documentId: string) => Promise<void>) | null): void {
  documentGetHookForTest = hook;
}

const NOT_FOUND = { error: 'Document not found', code: 'NOT_FOUND' } as const;
/** The auth middleware's code for a membership that has ended; the settings routes check it themselves too. */
const INACTIVE = { error: 'You are no longer an active member of this workspace', code: 'ORG_MEMBERSHIP_INACTIVE' } as const;

function invalid(c: Context) {
  return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
}

/** How a refusal from the one writer (lib/document-writer.ts) answers (the header). */
const WRITE_REFUSAL_STATUS: Record<DocumentWriteRefusalCode, 403 | 409 | 413 | 503> = {
  FORBIDDEN: 403, TOO_LARGE: 413, BUSY: 503, REVISION_CHANGED: 409, INVALID_CONTENT: 409,
};

/** A refusal from lib/documents.ts or the writer, or a 500 whose log line is fixed text, never a request value. */
function failed(c: Context, error: unknown, what: string) {
  if (error instanceof WorkspaceLimitError) return limitResponse(c, error);
  if (error instanceof DocumentRefusal) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof ExportSessionRevokedError) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof ImportWorkerError || error instanceof SheetJobRefusal) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof ImpexBusyError) {
    c.header('Retry-After', String(error.retryAfterSeconds));
    return c.json({ error: error.message, code: error.code }, error.status);
  }
  if (error instanceof DocumentWriteRefused) {
    if (error.code === 'BUSY') c.header('Retry-After', '5');
    return c.json({ error: error.message, code: error.code }, WRITE_REFUSAL_STATUS[error.code]);
  }
  console.error('[documents] a document request failed');
  return c.json({ error: `Failed to ${what}`, code: 'INTERNAL_ERROR' }, 500);
}

// GET /api/document-settings: the caller's own setting in their workspace (the header).
documentSettingsRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    if (!(await getActiveOrgMembership(user.org_id, user.id))) return c.json(INACTIVE, 403);
    return c.json({ agent_edit_mode: await agentEditModeFor(user.org_id, user.id) });
  } catch (error) {
    return failed(c, error, 'load the document settings');
  }
});

// PATCH /api/document-settings { agent_edit_mode }: saves the caller's own setting; null from the save means no active membership.
documentSettingsRoutes.patch('/', async (c) => {
  try {
    const user = c.get('user');
    const parsed = settingsSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const saved = await setAgentEditMode(user.org_id, user.id, parsed.data.agent_edit_mode);
    if (!saved) return c.json(INACTIVE, 403);
    return c.json({ agent_edit_mode: saved });
  } catch (error) {
    return failed(c, error, 'save the document settings');
  }
});

// GET /api/documents/capabilities: server-authoritative Drive capabilities (import/export and spreadsheets).
documentRoutes.get('/capabilities', (c) => c.json({
  sheets_enabled: sheetsEnabled(),
  import_export_enabled: docsImportExportEnabled(),
}));

// POST /api/documents/import?filename=...&drive_id=...&folder_id=...&format=...&again=1
// (again=1 imports a zip this person already imported into the drive, as a second copy; without it that is 409 ALREADY_IMPORTED.)
// Streams raw file bytes to staging storage, parses in an isolated Worker, and
// creates document(s) + initial 'import' versions + audit events.
documentRoutes.post('/import', async (c) => {
  try {
    if (!docsImportExportEnabled()) {
      return c.json({ error: 'Document import and export are currently disabled', code: 'FEATURE_DISABLED' }, 404);
    }
    const parsed = importQuerySchema.safeParse({
      drive_id: c.req.query('drive_id') || undefined,
      folder_id: c.req.query('folder_id') || undefined,
      filename: c.req.query('filename') || '',
      format: c.req.query('format') || undefined,
      again: c.req.query('again') || undefined,
    });
    if (!parsed.success) return invalid(c);

    const user = c.get('user');
    const rawLen = c.req.header('content-length');
    const parsedLen = rawLen !== undefined ? Number(rawLen) : null;
    const contentLength = parsedLen !== null && Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : null;
    const authorization = c.req.header('authorization');
    const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7) : null;
    const reverifySession = bearer && user.sid
      ? async (reader?: Pick<typeof db, 'select'>) => {
        try {
          const current = await verifyWebAccess(bearer, reader);
          return current.id === user.id && current.org_id === user.org_id && current.sid === user.sid;
        } catch {
          return false;
        }
      }
      : undefined;

    const report = await importDocumentFromStream({
      orgId: user.org_id,
      userId: user.id,
      driveId: parsed.data.drive_id ?? null,
      folderId: parsed.data.folder_id ?? null,
      filename: parsed.data.filename,
      formatHint: parsed.data.format ?? null,
      importAgain: parsed.data.again === '1',
      contentLength,
      body: c.req.raw.body,
      signal: c.req.raw.signal,
      reverifySession,
    });
    return c.json({ import: report }, 201);
  } catch (error) {
    return failed(c, error, 'import the document');
  }
});

// POST /api/documents { drive_id?, folder_id?, parent_document_id?, kind?, title?, json? }:
// needs edit on the drive; no drive and no parent page means My drive.
documentRoutes.post('/', async (c) => {
  try {
    const user = c.get('user');
    const parsed = createSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const body = parsed.data;
    // The answer is read in the create's own transaction; events follow the commit.
    const { view, finish } = await db.transaction(async (tx) => {
      // A template supplies the content and the default title; the content is stored by the create path (rule C2).
      const fromTemplate = body.template ? await templateContentInTx(tx, user.id, user.org_id, body.template) : null;
      const { document, finish: afterCommit } = await createDocumentInTx(tx, {
        orgId: user.org_id, userId: user.id, driveId: body.drive_id, folderId: body.folder_id, parentDocumentId: body.parent_document_id,
        kind: body.kind, title: body.title ?? fromTemplate?.title, json: fromTemplate?.json ?? body.json,
      });
      if (fromTemplate) await linkTemplateFilesInTx(tx, user.org_id, user.id, document.id, fromTemplate.linkFileIds);
      return { view: await viewerDocumentInTx(tx, user.id, user.org_id, document.id), finish: afterCommit };
    });
    await finish();
    return c.json({ document: view }, 201);
  } catch (error) {
    return failed(c, error, 'create the document');
  }
});

// POST /api/documents/import-csv { drive_id?, folder_id?, title?, csv, delimiter?, has_header?, import_formulas? }:
// creates a new spreadsheet from RFC 4180 CSV (needs edit on drive; fail-closed on size/row/col/cell limits).
documentRoutes.post('/import-csv', async (c) => {
  try {
    if (!sheetsEnabled()) return c.json({ error: 'Spreadsheets are currently disabled', code: 'FEATURE_DISABLED' }, 404);
    const contentLen = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(contentLen) && contentLen > SHEET_LIMITS.maxCsvImportBytes + 512 * 1024) {
      return c.json({ error: `CSV exceeds ${SHEET_LIMITS.maxCsvImportBytes} bytes`, code: 'PAYLOAD_TOO_LARGE' }, 413);
    }
    const user = c.get('user');
    const parsed = importNewCsvSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const body = parsed.data;

    // Nobody gets a turn at the heavy work for a place they can't write to.
    if (body.drive_id) await requireCreatePlace({ orgId: user.org_id, userId: user.id, driveId: body.drive_id, folderId: body.folder_id });
    const content = await readCsvAsNewSheet(user.org_id, {
      csv: body.csv,
      delimiter: body.delimiter,
      hasHeader: body.has_header ?? true,
      importFormulas: body.import_formulas ?? false,
    }, c.req.raw.signal);

    const { view, finish } = await db.transaction(async (tx) => {
      const { document, finish: afterCommit } = await createDocumentInTx(tx, {
        orgId: user.org_id,
        userId: user.id,
        driveId: body.drive_id,
        folderId: body.folder_id,
        kind: 'spreadsheet',
        title: body.title ?? 'Imported spreadsheet',
        sheetContent: content,
      });
      const env: SheetVersionEnvelopeV1 = { format: 'sheet.v1', sheet: JSON.parse(content.snapshotJson) as SheetSnapshotV1 };
      await createVersionInTx(tx, {
        orgId: user.org_id,
        documentId: document.id,
        kind: 'import',
        name: 'CSV import',
        createdBy: user.id,
        json: env as unknown as JSONContent,
      });
      return { view: await viewerDocumentInTx(tx, user.id, user.org_id, document.id), finish: afterCommit };
    });
    await finish();
    return c.json({
      document: view,
      sheet: {
        row_count: content.rowCount,
        col_count: content.colCount,
        populated_cell_count: content.populatedCellCount,
      },
    }, 201);
  } catch (error) {
    return failed(c, error, 'import the CSV');
  }
});

// POST /api/documents/cards { ids }: the cards a chat message shows, as this caller may see them (F13).
documentRoutes.post('/cards', async (c) => {
  try {
    const user = c.get('user');
    const parsed = cardsSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    return c.json({ cards: await documentCards(user.id, user.org_id, parsed.data.ids) });
  } catch (error) {
    return failed(c, error, 'load the document cards');
  }
});

// GET /api/documents/favorites and /recent. Registered before /:id.
documentRoutes.get('/favorites', async (c) => {
  try {
    const user = c.get('user');
    return c.json({ documents: await favoriteDocumentsQuery(user.id, user.org_id) });
  } catch (error) {
    return failed(c, error, 'list favourites');
  }
});

documentRoutes.get('/recent', async (c) => {
  try {
    const user = c.get('user');
    return c.json({ documents: await recentDocumentsQuery(user.id, user.org_id) });
  } catch (error) {
    return failed(c, error, 'list recent documents');
  }
});

// GET /api/documents/shared: Drive Home's "Shared with me". Registered before /:id.
documentRoutes.get('/shared', async (c) => {
  try {
    const user = c.get('user');
    return c.json({ documents: await sharedDocumentsQuery(user.id, user.org_id) });
  } catch (error) {
    return failed(c, error, 'list documents shared with you');
  }
});

// GET /api/documents/by-legacy/:sourceType/:sourceId: where an old note or
// chat canvas link goes now (F15; lib/legacy-notes.ts). `{ document_id }`
// for someone who can open the document now, or who could see the note or
// canvas before the move; 404 for everyone else, a source that never moved
// and any other source type alike, so nothing says whether it exists.
documentRoutes.get('/by-legacy/:sourceType/:sourceId', async (c) => {
  try {
    const user = c.get('user');
    const sourceType = c.req.param('sourceType');
    const sourceId = c.req.param('sourceId');
    const documentId = sourceType === 'note' || sourceType === 'canvas'
      ? await mappedTargetId(user.org_id, sourceType, sourceId) : null;
    if (!documentId || !((await documentRoleFor(user.id, user.org_id, documentId))
      || (await couldSeeLegacySource(user.org_id, user.id, sourceType, sourceId)))) {
      return c.json({ error: 'Document not found', code: 'NOT_FOUND' }, 404);
    }
    return c.json({ document_id: documentId });
  } catch (error) {
    return failed(c, error, 'resolve an old link');
  }
});

// GET /api/documents/:id/export?format=markdown|docx (needs view; gated by DEFT_DOCS_IMPORT_EXPORT_ENABLED).
documentRoutes.get('/:id/export', async (c) => {
  try {
    if (!docsImportExportEnabled()) {
      return c.json({ error: 'Document import and export are currently disabled', code: 'FEATURE_DISABLED' }, 404);
    }
    const formatRaw = c.req.query('format');
    if (formatRaw !== 'markdown' && formatRaw !== 'docx') {
      return c.json({ error: 'Export format must be markdown or docx', code: 'VALIDATION_ERROR' }, 400);
    }
    const user = c.get('user');
    const authorization = c.req.header('Authorization');
    const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7) : null;
    const reverifySession = bearer && user.sid
      ? async () => {
        try {
          const current = await verifyWebAccess(bearer);
          return current.id === user.id && current.org_id === user.org_id && current.sid === user.sid;
        } catch {
          return false;
        }
      }
      : undefined;
    const exported = await exportDocument({
      orgId: user.org_id,
      userId: user.id,
      documentId: c.req.param('id'),
      format: formatRaw,
      signal: c.req.raw.signal,
      reverifySession,
    });
    return new Response(new Uint8Array(exported.body), {
      status: 200,
      headers: {
        'Content-Type': exported.contentType,
        'Content-Disposition': exported.contentDisposition,
        'Content-Length': String(exported.body.byteLength),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    return failed(c, error, 'export the document');
  }
});

// GET /api/documents/:id[?content=1] (needs view).
documentRoutes.get('/:id', async (c) => {
  try {
    const user = c.get('user');
    const documentId = c.req.param('id');
    const live = liveEditingEnabled();
    const withContent = !live || c.req.query('content') === '1';
    const accessGenBefore = currentAccessGeneration();
    const body = await db.transaction(async (tx) => {
      const role = await documentRoleFor(user.id, user.org_id, documentId, tx);
      if (!role) return null;
      const [row] = await tx.select({
        document: {
          ...viewerDocumentColumns(user.id, user.org_id),
          content_json: withContent
            ? sql<JSONContent | null>`case when ${documents.kind} = 'document' then ${documents.content_json} end`
            : sql<null>`null`,
        },
        drive: { id: drives.id, name: drives.name, kind: drives.kind },
        drive_visible: visibleDriveIdSql(user.id, user.org_id, sql`${drives.id}`),
      })
        .from(documents)
        .innerJoin(drives, and(eq(drives.id, documents.drive_id), eq(drives.org_id, documents.org_id)))
        .where(and(eq(documents.id, documentId), eq(documents.org_id, user.org_id), eq(documents.is_deleted, false)))
        .limit(1);
      if (!row) return null;
      if (row.document.kind === 'spreadsheet' && !sheetsEnabled()) return null;
      if (documentGetHookForTest) await documentGetHookForTest(documentId);
      const driveVisible = row.drive_visible === true;
      const breadcrumb = await documentBreadcrumb(documentId, { orgId: user.org_id, userId: user.id }, tx, driveVisible);
      const document = row.document;
      const sheetTimeZone = document.kind === 'spreadsheet' ? await getOrgTimezone(user.org_id, tx) : undefined;
      let sheetPayload: { snapshot: unknown; computed: unknown; row_count: number; col_count: number; populated_cell_count: number } | undefined;
      if (document.kind === 'spreadsheet' && withContent) {
        const [sheetRow] = await tx.select({
          snapshot_json: documentSpreadsheets.snapshot_json,
          computed_json: documentSpreadsheets.computed_json,
          row_count: documentSpreadsheets.row_count,
          col_count: documentSpreadsheets.col_count,
          populated_cell_count: documentSpreadsheets.populated_cell_count,
        }).from(documentSpreadsheets)
          .where(and(eq(documentSpreadsheets.org_id, user.org_id), eq(documentSpreadsheets.document_id, documentId)))
          .limit(1);
        if (sheetRow) {
          sheetPayload = {
            snapshot: sheetRow.snapshot_json,
            computed: sheetRow.computed_json,
            row_count: sheetRow.row_count,
            col_count: sheetRow.col_count,
            populated_cell_count: sheetRow.populated_cell_count,
          };
        }
      }
      return {
        id: document.id,
        kind: document.kind,
        title: document.title,
        icon: document.icon,
        drive: { id: row.drive.id, name: driveVisible ? row.drive.name : null, kind: driveVisible ? row.drive.kind : null },
        folder_id: document.folder_id,
        parent_document_id: document.parent_document_id,
        breadcrumb,
        role,
        last_edited_by: document.last_edited_by,
        last_edited_at: document.last_edited_at,
        is_template: document.is_template,
        live,
        // TODAY() and NOW() are calculated in the page too, in the workspace's zone.
        ...(sheetTimeZone ? { time_zone: sheetTimeZone } : {}),
        // A row saved before withoutFileImageSources may still hold a file image's src: never handed out.
        ...(withContent && document.kind === 'document' ? { content_json: withoutFileImageSources(document.content_json as JSONContent) } : {}),
        ...(sheetPayload ? { sheet: sheetPayload } : {}),
      };
    }, READ_SNAPSHOT);
    if (!body) return c.json(NOT_FOUND, 404);
    // M8 consult S-F1: access checked again after the read, outside its snapshot, whenever an access loss
    // committed or opened a barrier while the snapshot ran.
    const needsRecheck = currentAccessGeneration() !== accessGenBefore || accessLossBarrierCovers(user.org_id, documentId, user.id);
    const roleNow = needsRecheck ? await documentRoleFor(user.id, user.org_id, documentId) : body.role;
    if (!roleNow) return c.json(NOT_FOUND, 404);
    return c.json({ document: { ...body, role: roleNow } });
  } catch (error) {
    return failed(c, error, 'load the document');
  }
});

// GET /api/documents/:id/sheet (needs view; returns current snapshot + computed values).
documentRoutes.get('/:id/sheet', async (c) => {
  try {
    if (!sheetsEnabled()) return c.json(NOT_FOUND, 404);
    const user = c.get('user');
    const documentId = c.req.param('id');
    const accessGenBefore = currentAccessGeneration();
    const state = await db.transaction(async (tx) => {
      const role = await documentRoleFor(user.id, user.org_id, documentId, tx);
      if (!role) return null;
      const [docRow] = await tx.select({ kind: documents.kind, is_deleted: documents.is_deleted })
        .from(documents)
        .where(and(eq(documents.id, documentId), eq(documents.org_id, user.org_id)))
        .limit(1);
      if (!docRow || docRow.is_deleted) return null;
      if (docRow.kind !== 'spreadsheet') {
        throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', 'This document is not a spreadsheet');
      }
      const sheet = await readCurrentSheet(user.org_id, documentId, tx);
      if (!sheet) return null;
      return { role, sheet };
    }, READ_SNAPSHOT);
    if (!state) return c.json(NOT_FOUND, 404);
    // Values cut off by the clock are finished first; when no worker is free they go out with their mark.
    const computed = await finishedValues(state.sheet.snapshot, state.sheet.computed, state.sheet.timeZone, c.req.raw.signal).catch(() => state.sheet.computed);
    const needsRecheck = currentAccessGeneration() !== accessGenBefore || accessLossBarrierCovers(user.org_id, documentId, user.id);
    const roleNow = needsRecheck ? await documentRoleFor(user.id, user.org_id, documentId) : state.role;
    if (!roleNow) return c.json(NOT_FOUND, 404);
    return c.json({
      sheet: {
        document_id: state.sheet.documentId,
        revision: state.sheet.revision,
        role: roleNow,
        row_count: state.sheet.rowCount,
        col_count: state.sheet.colCount,
        populated_cell_count: state.sheet.populatedCellCount,
        snapshot: state.sheet.snapshot,
        computed,
      },
    });
  } catch (error) {
    return failed(c, error, 'load the spreadsheet');
  }
});

// GET /api/documents/:id/sheet/export.csv (needs view; CWE-1236 neutralized RFC 4180 CSV download).
documentRoutes.get('/:id/sheet/export.csv', async (c) => {
  try {
    if (!sheetsEnabled()) return c.json(NOT_FOUND, 404);
    const user = c.get('user');
    const strictNeutralize = c.req.query('strict_neutralize') === '1';
    const { csv, filename } = await exportSheetAsCsv({
      orgId: user.org_id,
      userId: user.id,
      documentId: c.req.param('id'),
      strictNeutralize,
      signal: c.req.raw.signal,
    });
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    return failed(c, error, 'export the spreadsheet');
  }
});

// POST /api/documents/:id/sheet/import-csv (needs edit; replace or append CSV into existing spreadsheet).
documentRoutes.post('/:id/sheet/import-csv', async (c) => {
  try {
    if (!sheetsEnabled()) return c.json(NOT_FOUND, 404);
    const contentLen = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(contentLen) && contentLen > SHEET_LIMITS.maxCsvImportBytes + 512 * 1024) {
      return c.json({ error: `CSV exceeds ${SHEET_LIMITS.maxCsvImportBytes} bytes`, code: 'PAYLOAD_TOO_LARGE' }, 413);
    }
    const user = c.get('user');
    const parsed = importIntoSheetCsvSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const imported = await importCsvIntoSheet({
      orgId: user.org_id,
      userId: user.id,
      documentId: c.req.param('id'),
      csv: parsed.data.csv,
      mode: parsed.data.mode,
      delimiter: parsed.data.delimiter,
      hasHeader: parsed.data.has_header,
      importFormulas: parsed.data.import_formulas,
      expectedRevision: parsed.data.expected_revision,
      signal: c.req.raw.signal,
    });
    return c.json({
      revision: imported.revision,
      row_count: imported.rowCount,
      col_count: imported.colCount,
      populated_cell_count: imported.populatedCellCount,
    });
  } catch (error) {
    return failed(c, error, 'import CSV into the spreadsheet');
  }
});

// GET /api/documents/:id/sheet/export.xlsx (needs view; the current results as an Excel file, formulas left out).
documentRoutes.get('/:id/sheet/export.xlsx', async (c) => {
  try {
    const user = c.get('user');
    const { bytes, title } = await exportSheetAsXlsx({ orgId: user.org_id, userId: user.id, documentId: c.req.param('id'), signal: c.req.raw.signal });
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': contentDispositionAttachment(title, '.xlsx'),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    return failed(c, error, 'export the spreadsheet');
  }
});

/** The uploaded file of an Excel import: the request's body, as it is. */
function xlsxUpload(c: Context) {
  const user = c.get('user');
  const length = Number(c.req.header('content-length') ?? Number.NaN);
  return {
    orgId: user.org_id, userId: user.id, documentId: c.req.param('id')!,
    body: c.req.raw.body, contentLength: Number.isFinite(length) ? length : null, signal: c.req.raw.signal,
  };
}

// POST /api/documents/:id/sheet/import-xlsx/preview, the file as the body (needs edit): the first rows and
// what is left out. Writes nothing.
documentRoutes.post('/:id/sheet/import-xlsx/preview', async (c) => {
  try {
    return c.json({ preview: await previewXlsxImport(xlsxUpload(c)) });
  } catch (error) {
    return failed(c, error, 'read the Excel file');
  }
});

// POST /api/documents/:id/sheet/import-xlsx?mode=&has_header=&expected_revision=, the file as the body
// (needs edit; replace or append its first visible tab, values only).
documentRoutes.post('/:id/sheet/import-xlsx', async (c) => {
  try {
    const parsed = importXlsxQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return invalid(c);
    const imported = await importXlsxIntoSheet({
      ...xlsxUpload(c),
      mode: parsed.data.mode,
      hasHeader: parsed.data.has_header !== '0',
      expectedRevision: parsed.data.expected_revision,
    });
    return c.json({
      revision: imported.revision,
      row_count: imported.rowCount,
      col_count: imported.colCount,
      populated_cell_count: imported.populatedCellCount,
    });
  } catch (error) {
    return failed(c, error, 'import the Excel file into the spreadsheet');
  }
});

// POST /api/documents/:id/sheet/sort { col_id, direction, preserve_header_row?, expected_state?, expected_revision? }
// (needs edit; server-mediated permanent row sort; 409 REVISION_CHANGED when the sheet is not the one the sorter read).
documentRoutes.post('/:id/sheet/sort', async (c) => {
  try {
    if (!sheetsEnabled()) return c.json(NOT_FOUND, 404);
    const user = c.get('user');
    const parsed = sheetSortSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const sorted = await sortSheetPermanently({
      orgId: user.org_id,
      userId: user.id,
      documentId: c.req.param('id'),
      colId: parsed.data.col_id,
      direction: parsed.data.direction,
      preserveHeaderRow: parsed.data.preserve_header_row,
      expectedRevision: parsed.data.expected_revision,
      expectedState: parsed.data.expected_state,
      signal: c.req.raw.signal,
    });
    return c.json({ revision: sorted.revision, row_count: sorted.rowCount });
  } catch (error) {
    return failed(c, error, 'sort the spreadsheet');
  }
});

// PATCH /api/documents/:id { title?, icon?, is_template? } (needs edit).
documentRoutes.patch('/:id', async (c) => {
  try {
    const user = c.get('user');
    const parsed = updateSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const { view } = await updateDocument({
      orgId: user.org_id, userId: user.id, documentId: c.req.param('id'),
      patch: { title: parsed.data.title, icon: parsed.data.icon, isTemplate: parsed.data.is_template },
    });
    return c.json({ document: view });
  } catch (error) {
    return failed(c, error, 'update the document');
  }
});

// POST /api/documents/:id/move { drive_id, folder_id?, parent_document_id?, position? }
// (needs edit on the document and on both drives).
documentRoutes.post('/:id/move', async (c) => {
  try {
    const user = c.get('user');
    const parsed = moveSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const { movedIds, workingLinksBefore } = await moveDocument({
      orgId: user.org_id, userId: user.id, documentId: c.req.param('id'), driveId: parsed.data.drive_id,
      folderId: parsed.data.folder_id, parentDocumentId: parsed.data.parent_document_id, position: parsed.data.position,
    });
    // A link outside that did not work before and does now, which the person who moved it is told.
    const linksWorkAgain = await workingDocumentLinkIds(db, user.org_id, movedIds).then((ids) => ids.some((id) => !workingLinksBefore.includes(id)), () => false);
    return c.json({ moved_ids: movedIds, links_work_again: linksWorkAgain });
  } catch (error) {
    return failed(c, error, 'move the document');
  }
});

// DELETE /api/documents/:id (needs edit): the document and its sub-pages go
// to the trash. The answer lists only the pages the caller could view.
documentRoutes.delete('/:id', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    const { visibleIds } = await softDeleteDocument({ orgId: user.org_id, userId: user.id, documentId: c.req.param('id') });
    return c.json({ deleted_ids: visibleIds });
  } catch (error) {
    return failed(c, error, 'delete the document');
  }
});

// POST /api/documents/:id/restore (needs edit on the drive).
documentRoutes.post('/:id/restore', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    const { restoredIds } = await restoreDocument({ orgId: user.org_id, userId: user.id, documentId: c.req.param('id') });
    // Their links outside may work again (lib/document-outside-rule.ts), which the person who restored them is told.
    const linksWorkAgain = await workingDocumentLinkIds(db, user.org_id, restoredIds).then((ids) => ids.length > 0, () => false);
    return c.json({ restored_ids: restoredIds, links_work_again: linksWorkAgain });
  } catch (error) {
    return failed(c, error, 'restore the document');
  }
});

// GET /api/documents/:id/shares (needs edit).
documentRoutes.get('/:id/shares', async (c) => {
  try {
    const user = c.get('user');
    // Shares, and the chats whose folder the document sits under (lib/document-shares.ts, listDocumentAccess).
    const access = await listDocumentAccess(user.org_id, user.id, c.req.param('id'));
    return c.json({ shares: access.shares, folder_links: access.folderLinks });
  } catch (error) {
    return failed(c, error, 'list the document’s shares');
  }
});

// POST /api/documents/:id/shares { principal_type, principal_id, role, include_subpages? } (needs edit).
documentRoutes.post('/:id/shares', async (c) => {
  try {
    const user = c.get('user');
    const parsed = shareSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    // `full` is refused in the library, after the access check (404, then 403, then ROLE_TOO_HIGH).
    const shared = await shareDocument({
      orgId: user.org_id, userId: user.id, documentId: c.req.param('id'), principalType: parsed.data.principal_type,
      principalId: parsed.data.principal_id, role: parsed.data.role, includeSubpages: parsed.data.include_subpages ?? true,
    });
    return c.json({ share: shareShape(shared.share), shared_subpages: shared.sharedSubpages, skipped_subpages: shared.skippedSubpages }, 201);
  } catch (error) {
    return failed(c, error, 'share the document');
  }
});

// PATCH /api/documents/:id/shares/:shareId { role, include_subpages? } (needs edit). Lowering also
// lowers the sub-pages' shares by default; raising changes this page only.
documentRoutes.patch('/:id/shares/:shareId', async (c) => {
  try {
    const user = c.get('user');
    const parsed = shareRoleChangeSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    // `full` is refused in the library, after the access check.
    const changed = await changeShareRole({
      orgId: user.org_id, userId: user.id, documentId: c.req.param('id'), shareId: c.req.param('shareId'), role: parsed.data.role,
      includeSubpages: parsed.data.include_subpages ?? true,
    });
    return c.json({ share: changed.share, lowered_subpages: changed.loweredSubpages, skipped_subpages: changed.skippedSubpages });
  } catch (error) {
    return failed(c, error, 'change the share');
  }
});

// DELETE /api/documents/:id/shares/:shareId [{ include_subpages? }] (needs edit). The body is optional;
// by default the sub-pages' shares go too.
documentRoutes.delete('/:id/shares/:shareId', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    const parsed = shareRemoveSchema.safeParse((await jsonBody(c)) ?? {});
    if (!parsed.success) return invalid(c);
    const removed = await removeShare({
      orgId: user.org_id, userId: user.id, documentId: c.req.param('id'), shareId: c.req.param('shareId'),
      includeSubpages: parsed.data.include_subpages ?? true,
    });
    return c.json({ success: true, removed_subpages: removed.removedSubpages, skipped_subpages: removed.skippedSubpages });
  } catch (error) {
    return failed(c, error, 'remove the share');
  }
});

// GET /api/documents/:id/audience?space_id= (needs view and a seat in the chat): for the posting prompt.
documentRoutes.get('/:id/audience', async (c) => {
  try {
    const user = c.get('user');
    const spaceId = idSchema.safeParse(c.req.query('space_id'));
    if (!spaceId.success) return invalid(c);
    return c.json(await documentAudience(user.org_id, user.id, c.req.param('id'), spaceId.data));
  } catch (error) {
    return failed(c, error, 'count the chat’s audience');
  }
});

// GET /api/documents/:id/mentioned-in (needs view): where the document is mentioned (the header).
documentRoutes.get('/:id/mentioned-in', async (c) => {
  try {
    const user = c.get('user');
    const documentId = c.req.param('id');
    if (!(await documentRoleFor(user.id, user.org_id, documentId))) return c.json(NOT_FOUND, 404);
    return c.json({ mentioned_in: await documentMentionedIn({ orgId: user.org_id, userId: user.id }, documentId) });
  } catch (error) {
    return failed(c, error, 'list where the document is mentioned');
  }
});

// GET /api/documents/:id/knowledge (needs view): the Knowledge pages made from the document that the caller can open (the green dot).
documentRoutes.get('/:id/knowledge', async (c) => {
  try {
    const user = c.get('user');
    const documentId = idSchema.safeParse(c.req.param('id'));
    if (!documentId.success) return invalid(c);
    if (!(await documentRoleFor(user.id, user.org_id, documentId.data))) return c.json(NOT_FOUND, 404);
    return c.json({ pages: await documentKnowledgePages(user.org_id, user.id, documentId.data) });
  } catch (error) {
    return failed(c, error, 'list the Knowledge pages made from the document');
  }
});

// GET /api/documents/:id/versions[?limit=&before=] (needs edit): newest first.
documentRoutes.get('/:id/versions', async (c) => {
  try {
    const user = c.get('user');
    const page = versionPageSchema.safeParse({ limit: c.req.query('limit'), before: c.req.query('before') });
    if (!page.success) return invalid(c);
    const listed = await listVersions({
      orgId: user.org_id, userId: user.id, documentId: c.req.param('id'), limit: page.data.limit ?? VERSION_PAGE_DEFAULT, before: page.data.before,
    });
    return c.json({
      versions: listed.versions, next_before: listed.nextBefore,
      // Full access only (S5): "History is over its size limit".
      ...(listed.historyOverLimit === undefined ? {} : { history_over_limit: listed.historyOverLimit }),
    });
  } catch (error) {
    return failed(c, error, 'list the versions');
  }
});

// GET /api/documents/:id/versions/:vid (needs edit): the version with its content.
documentRoutes.get('/:id/versions/:vid', async (c) => {
  try {
    const user = c.get('user');
    const version = await getVersion({ orgId: user.org_id, userId: user.id, documentId: c.req.param('id'), versionId: c.req.param('vid') });
    return c.json({ version });
  } catch (error) {
    return failed(c, error, 'load the version');
  }
});

// POST /api/documents/:id/versions { name } (needs edit): names the current content.
documentRoutes.post('/:id/versions', async (c) => {
  try {
    const user = c.get('user');
    const parsed = versionNameSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const version = await nameVersion({ orgId: user.org_id, userId: user.id, documentId: c.req.param('id'), name: parsed.data.name });
    return c.json({ version }, 201);
  } catch (error) {
    return failed(c, error, 'save the version');
  }
});

// POST /api/documents/:id/versions/:vid/restore (needs edit; never a guest, G2): through the one writer; saves a restore version.
documentRoutes.post('/:id/versions/:vid/restore', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    const { versionId } = await restoreVersion({
      orgId: user.org_id, userId: user.id, documentId: c.req.param('id'), versionId: c.req.param('vid'),
    });
    return c.json({ version_id: versionId });
  } catch (error) {
    return failed(c, error, 'restore the version');
  }
});

// GET /api/documents/:id/compare?from=&to=&agents_only=1 (edit, never a guest): the changes between two versions, each credited.
documentRoutes.get('/:id/compare', async (c) => {
  try {
    const user = c.get('user');
    const parsed = compareSchema.safeParse({ from: c.req.query('from'), to: c.req.query('to'), agents_only: c.req.query('agents_only') });
    if (!parsed.success) return invalid(c);
    const documentId = c.req.param('id');
    await assertHistoryDetailAccess({ orgId: user.org_id, userId: user.id, documentId, min: 'edit' });
    const result = await compareVersionsDetailed({
      orgId: user.org_id, documentId, fromVersionId: parsed.data.from, toVersionId: parsed.data.to, agentsOnly: parsed.data.agents_only === '1',
      signal: c.req.raw.signal,
    });
    // A sheet may have been calculated since the check.
    if (result.sheetDiff) await assertHistoryDetailAccess({ orgId: user.org_id, userId: user.id, documentId, min: 'edit' });
    return c.json({ changes: result.changes, ...(result.sheetDiff ? { sheet_diff: result.sheetDiff } : {}) });
  } catch (error) {
    return failed(c, error, 'compare the versions');
  }
});

// GET /api/documents/:id/authors (edit, never a guest): who created and last wrote each block, as ids.
documentRoutes.get('/:id/authors', async (c) => {
  try {
    const user = c.get('user');
    const documentId = c.req.param('id');
    await assertHistoryDetailAccess({ orgId: user.org_id, userId: user.id, documentId, min: 'edit' });
    const [kindRow] = await db.select({ kind: documents.kind }).from(documents)
      .where(and(eq(documents.id, documentId), eq(documents.org_id, user.org_id))).limit(1);
    if (kindRow?.kind === 'spreadsheet') {
      return c.json({ error: 'Block authorship is not available for spreadsheets', code: 'WRONG_DOCUMENT_KIND' }, 400);
    }
    // The live credits first, then the record: a credit released in between was recorded before it was released,
    // so the record read after it holds it (VID-Q2 review round 2).
    const live = liveBlockCreditsOf(documentId, user.org_id);
    const stored = await listBlockAuthors(user.org_id, documentId);
    return c.json({ authors: withLiveCredits(stored, live) });
  } catch (error) {
    return failed(c, error, 'load who wrote what');
  }
});

// POST /api/documents/:id/versions/:vid/remove-content (full, never a guest): removes a version's content from history, audited.
documentRoutes.post('/:id/versions/:vid/remove-content', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    const removed = await removeVersionContent({ orgId: user.org_id, userId: user.id, documentId: c.req.param('id'), versionId: c.req.param('vid') });
    return c.json({ version_id: removed.versionId, content_removed_at: removed.contentRemovedAt });
  } catch (error) {
    return failed(c, error, 'remove the version’s content');
  }
});

// POST /api/documents/agent-edits/:actionId/undo (needs edit; never a guest, G2): puts back the blocks an agent's direct edit changed.
documentRoutes.post('/agent-edits/:actionId/undo', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    const actionId = idSchema.safeParse(c.req.param('actionId'));
    if (!actionId.success) return invalid(c);
    const undone = await undoAgentEdit({ orgId: user.org_id, actionId: actionId.data, userId: user.id });
    return c.json({ restored_block_ids: undone.restoredBlockIds, conflicted_block_ids: undone.conflictedBlockIds });
  } catch (error) {
    return failed(c, error, 'undo the edit');
  }
});

// GET /api/documents/:id/suggestions (needs view): the caller's own pending suggestions, and how many wait for whom.
documentRoutes.get('/:id/suggestions', async (c) => {
  try {
    const user = c.get('user');
    return c.json(await listDocumentSuggestions({ orgId: user.org_id, documentId: c.req.param('id'), userId: user.id }));
  } catch (error) {
    return failed(c, error, 'list the suggestions');
  }
});

// GET /api/documents/:id/suggestions/:sid (the asker only): the suggestion in full, with conflicts and the revision read at.
documentRoutes.get('/:id/suggestions/:sid', async (c) => {
  try {
    const user = c.get('user');
    const suggestion = await reviewSuggestion({
      orgId: user.org_id, suggestionId: c.req.param('sid'), userId: user.id, documentId: c.req.param('id'),
    });
    return c.json({ suggestion });
  } catch (error) {
    return failed(c, error, 'load the suggestion');
  }
});

// POST /api/documents/:id/suggestions/:sid/apply { block_ids, revision? } (the asker only): applies the blocks chosen.
documentRoutes.post('/:id/suggestions/:sid/apply', async (c) => {
  try {
    const user = c.get('user');
    const parsed = applySuggestionSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const applied = await applySuggestion({
      orgId: user.org_id, suggestionId: c.req.param('sid'), userId: user.id, documentId: c.req.param('id'),
      blockIds: parsed.data.block_ids, revision: parsed.data.revision,
    });
    return c.json({ status: applied.status, applied_block_ids: applied.appliedBlockIds, version_id: applied.versionId });
  } catch (error) {
    return failed(c, error, 'apply the suggestion');
  }
});

// POST /api/documents/:id/suggestions/:sid/reject (the asker only): takes no body.
documentRoutes.post('/:id/suggestions/:sid/reject', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    await rejectSuggestion({ orgId: user.org_id, suggestionId: c.req.param('sid'), userId: user.id, documentId: c.req.param('id') });
    return c.json({ status: 'rejected' });
  } catch (error) {
    return failed(c, error, 'reject the suggestion');
  }
});

// POST /api/documents/:id/favorite (needs view): a per-person star. Starring
// again keeps one row and moves it to the top of Favourites (the list holds the
// newest 200, so an older star missing from it can be brought back into view).
documentRoutes.post('/:id/favorite', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    const documentId = c.req.param('id');
    if (!(await documentRoleFor(user.id, user.org_id, documentId))) return c.json(NOT_FOUND, 404);
    await db.insert(docFavorites)
      .values({ org_id: user.org_id, user_id: user.id, target_type: 'document', target_id: documentId })
      .onConflictDoUpdate({ target: [docFavorites.user_id, docFavorites.target_type, docFavorites.target_id], set: { created_at: sql`now()` } });
    return c.json({ favorite: true });
  } catch (error) {
    return failed(c, error, 'star the document');
  }
});

// DELETE /api/documents/:id/favorite: removes only the caller's own star.
documentRoutes.delete('/:id/favorite', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    await db.delete(docFavorites).where(and(
      eq(docFavorites.org_id, user.org_id), eq(docFavorites.user_id, user.id), eq(docFavorites.target_type, 'document'),
      eq(docFavorites.target_id, c.req.param('id')),
    ));
    return c.json({ favorite: false });
  } catch (error) {
    return failed(c, error, 'unstar the document');
  }
});
