import { and, eq, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { EMPTY_DOCUMENT, markdownToJson } from '@deft/doc-schema';
import { docFavorites, docFolders, docFolderLinks, documents, documentShares, driveMembers, drives } from '@deft/db/documents';
import { mcpTokens, users } from '@deft/db/schema';
import type { DbTransaction } from '../../../db.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { documentIdForNoteRef, noteContentJson, noteToolError,
  readNoteDocument, searchNoteDocuments, type JSONContent } from '../../../legacy-notes.js';
import { createDocumentInTx, DocumentRefusal, lockDocumentActorInTx, updateDocumentInTx } from '../../../documents.js';
import { documentFolderLinksQuery, driveRoleQuery, folderLinkRoleFor, roleAtLeast, visibleDocumentCondition, visibleDriveCondition, type DocRole } from '../../../document-access.js';
import { ensurePersonalDrive, PrincipalCannotHoldAccessError } from '../../../drives.js';
import { emitDocumentUpdated } from '../../../document-access-events.js';
import { toolImages, linkToolImagesInTx } from '../../../note-tool-images.js';
import { buildInitialSpreadsheetFromToolParams } from '../../../sheet-agent-tools.js';
import { sheetsEnabled, visibleDocumentKindCondition } from '../../../sheets-flag.js';
import { McpWriteError } from '../../../mcp-intent.js';
import { runMcpWrite } from '../../../mcp-receipts.js';
import {
  compactDocumentAnswer, compactDocumentTitle, documentWriteAnswer, documentWriteAuthority, DEPRECATED_HUMAN_NOTE_TOOLS, DOCUMENT_TOOL_SCOPES,
  humanDocumentComment, humanDocumentEdit,
  humanDocumentGet, humanDocumentSearch, humanDriveList, humanSheetReadRange, humanSheetWriteCells,
  logDeprecatedHumanNoteTool, noteGetAdapter, noteListAdapter,
} from '../../documents.js';
import { type HumanToolContext, requireScope, type HumanToolDescriptor } from '../shared.js';
import { withIdempotency } from '../idempotency.js';
import { read, write, id, limit } from '../schema-helpers.js';

export async function humanNoteList(args: { query?: string; limit?: number }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  const limit = Math.min(Math.max(1, args.limit ?? 50), 100);
  const rows = await searchNoteDocuments({ orgId: ctx.org_id, userId: ctx.user_id, query: args.query, scope: 'all', limit, templates: false });
  return textResult(rows.map((row) => ({ ...row, document_id: row.id })));
}

export async function humanNoteGet(args: { note_id?: string }, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'read:workspace');
  if (scopeError) return scopeError;
  if (!args.note_id) return errorResult('note_id is required');
  const row = await readNoteDocument(ctx.org_id, ctx.user_id, args.note_id);
  return row ? textResult({ ...row, document_id: row.id }) : errorResult('Note not found or not visible');
}

const metadataSchema = z.object({
  title: z.string().trim().max(500).optional(),
  icon: z.string().trim().min(1).max(64).nullable().optional(),
  is_pinned: z.boolean().optional(),
  content: z.string().optional(),
  visibility: z.enum(['private', 'org', 'space']).optional(),
  visibility_space_id: z.string().trim().min(1).optional(),
});

function parseContent(convert: () => JSONContent) {
  try { return convert(); }
  catch { return invalid('Invalid document content'); }
}

type DocumentWrite = 'document_create' | 'note_create' | 'note_update' | 'note_archive';

// withIdempotency checks live credentials only for keyed calls. Unkeyed
// writes must also hold the actor and credential through the commit.
async function authorizeUnkeyed(tx: DbTransaction, ctx: HumanToolContext, authorize: (tx: DbTransaction) => Promise<boolean>) {
  const { org_id: orgId, user_id: userId, token_id: tokenId } = ctx;
  if (!tokenId || !ctx.scopes.includes('write:workspace')) return false;
  if (await lockDocumentActorInTx(tx, { id: userId, org_id: orgId }) !== ctx.role) return false;
  if (ctx.principal_kind === 'human') {
    const [token] = await tx.select({ scopes: mcpTokens.scopes }).from(mcpTokens).where(and(
      eq(mcpTokens.org_id, orgId), eq(mcpTokens.user_id, userId), eq(mcpTokens.id, tokenId),
      eq(mcpTokens.principal_kind, 'human'), isNull(mcpTokens.agent_employee_id), isNull(mcpTokens.revoked_at),
    )).for('share');
    return !!token && ctx.scopes.every(scope => token.scopes.includes(scope));
  }
  return authorize(tx);
}

function invalid(message: string): never {
  throw new DocumentRefusal(400, 'VALIDATION_ERROR', message);
}

const targetId = z.string().trim().min(1).max(200);
const placementSchema = z.object({
  drive_id: targetId.optional(),
  folder_id: targetId.nullable().optional(),
  parent_document_id: targetId.nullable().optional(),
  kind: z.enum(['document', 'spreadsheet']).optional(),
});
type Placement = z.infer<typeof placementSchema>;

function reviewPlacement(): never {
  throw new DocumentRefusal(409, 'PREVIEW_REQUIRED', 'Choose a location only you can open or review sharing in Deft.');
}

class PlacementBusy extends DocumentRefusal {
  constructor() {
    super(503, 'BUSY', 'This attempt made no change. Retry with the same input and reuse the key if supplied.');
  }
}

// The domain writer checks edit rights separately. Even a personal drive
// can have grants to other people or entire chats. Lock the drive before
// reading grants in a fresh statement, including after waiting on a move.
async function privatePlacement(tx: DbTransaction, ctx: HumanToolContext, placement: Placement) {
  const { org_id: orgId, user_id: userId } = ctx;
  const { drive_id, folder_id, parent_document_id: parentId } = placement;
  const missing = () => new DocumentRefusal(404, 'NOT_FOUND', parentId ? 'Document not found' : 'Drive not found');
  const wrongParent = () => new DocumentRefusal(400, 'PARENT_NOT_IN_DRIVE', 'A sub-page lives in its parent page\u2019s drive');
  const wrongFolder = () => new DocumentRefusal(400, 'FOLDER_NOT_IN_DRIVE', 'That folder isn\u2019t in this drive');
  const parent = async () => {
    const [row] = await tx.select({ drive_id: documents.drive_id, kind: documents.kind }).from(documents)
      .where(and(eq(documents.id, parentId!), visibleDocumentCondition(userId, orgId))).limit(1);
    if (!row) throw missing();
    return row;
  };
  // Web resolves the visible parent before looking up an explicit drive.
  const selected = parentId ? (await parent()).drive_id : drive_id;
  if (parentId && drive_id && drive_id !== selected) throw wrongParent();
  // A space role cannot stand in for the owner's own full grant. Exclude
  // damaged defaults from the fast lock so ensure can take actor locks first.
  const ownerFull = (id: SQL | string) => sql`EXISTS (SELECT 1 FROM ${driveMembers} owner_grant
    WHERE owner_grant.org_id = ${orgId} AND owner_grant.drive_id = ${id}
      AND owner_grant.principal_type = 'user' AND owner_grant.principal_id = ${userId} AND owner_grant.role = 'full')`;
  const lockDrive = async () => {
    const [row] = await tx.select({ id: drives.id, kind: drives.kind, owner_user_id: drives.owner_user_id }).from(drives)
      .where(and(eq(drives.org_id, orgId), eq(drives.is_deleted, false), isNull(drives.frozen_at),
        // A chat folder can confer edit without a role on its drive.
        selected ? and(eq(drives.id, selected), folder_id ? undefined : visibleDriveCondition(userId, orgId))
          : and(eq(drives.kind, 'personal'), eq(drives.owner_user_id, userId), ownerFull(sql`drives.id`)))).for('update');
    return row;
  };
  let drive = await lockDrive();
  if (!drive && !selected) {
    // No drive lock held. Serialize with Web provisioning without waiting
    // on an account upgrade or conflicting with unrelated FK KEY SHARE.
    const [account] = await tx.select({ id: users.id, ...(folder_id ? {
      has_home: sql<boolean>`EXISTS (SELECT 1 FROM ${drives} WHERE org_id = ${orgId}
        AND owner_user_id = ${userId} AND kind = 'personal' AND NOT is_deleted AND frozen_at IS NULL)`,
    } : {}) }).from(users)
      .where(and(eq(users.id, userId), eq(users.kind, 'human'))).for('no key update', { skipLocked: true });
    if (!account) throw new PlacementBusy();
    if (folder_id && !account.has_home) throw wrongFolder();
    try {
      // This helper reselects the live home under lock, even if another
      // transaction provisioned it after our initial snapshot.
      drive = await ensurePersonalDrive(orgId, userId, tx, { lockForUpdate: true });
    } catch (error) {
      if (error instanceof PrincipalCannotHoldAccessError) {
        throw new DocumentRefusal(403, 'ORG_MEMBERSHIP_INACTIVE', 'Not an active member of this workspace');
      }
      throw error;
    }
  }
  if (!drive) throw missing();
  // Use a fresh snapshot after any lock wait. Keep the Web role check
  // and the audience check together without treating a hidden drive as shared.
  const access = await tx.execute(sql`SELECT (${driveRoleQuery(userId, orgId, drive.id)}) AS role,
    ${selected ? sql`` : sql`${ownerFull(drive.id)} AS owner_full,`}
    EXISTS (SELECT 1 FROM ${driveMembers} WHERE org_id = ${orgId} AND drive_id = ${drive.id}
      AND (principal_type <> 'user' OR principal_id <> ${userId})) AS shared`);
  const grant = access.rows[0] as { role: DocRole | null; shared: boolean; owner_full?: boolean } | undefined;
  // The direct grant could have changed while the fast path waited. Do
  // not repair under a drive lock or rely on an effective group grant.
  if (!selected && grant?.owner_full !== true) throw new PlacementBusy();
  if (!roleAtLeast(grant?.role ?? null, 'edit')) {
    const linked = folder_id && await folderLinkRoleFor(userId, orgId, folder_id, tx);
    if (linked && folder_id) {
      const [folder] = await tx.select({ id: docFolders.id }).from(docFolders).where(and(
        eq(docFolders.org_id, orgId), eq(docFolders.id, folder_id), eq(docFolders.drive_id, drive.id),
        eq(docFolders.is_deleted, false))).limit(1);
      if (folder) {
        if (!roleAtLeast(linked, 'edit')) throw new DocumentRefusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this folder');
        reviewPlacement();
      }
    }
    if (!grant?.role) throw missing();
    throw new DocumentRefusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this drive');
  }
  if (parentId) {
    const current = await parent();
    if (current.drive_id !== drive.id) throw wrongParent();
    if (current.kind === 'spreadsheet') throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', 'Sub-pages cannot be created under a spreadsheet');
  }
  if (folder_id) {
    // A link on any ancestor grants the chat access, regardless of
    // whether the caller is a member of that chat.
    const tree = await tx.execute(sql`WITH RECURSIVE path(id, parent) AS (
      SELECT id, parent_folder_id FROM ${docFolders}
      WHERE org_id = ${orgId} AND drive_id = ${drive.id} AND id = ${folder_id} AND NOT is_deleted
      UNION
      SELECT f.id, f.parent_folder_id FROM ${docFolders} f JOIN path p ON p.parent = f.id
      WHERE f.org_id = ${orgId} AND f.drive_id = ${drive.id} AND NOT f.is_deleted
    ) SELECT count(path.id) > 0 AS present, bool_or(path.parent IS NULL) AND count(link.id) = 0 AS private_path
      FROM path LEFT JOIN ${docFolderLinks} link ON link.folder_id = path.id
        AND link.drive_id = ${drive.id} AND link.org_id = ${orgId}`);
    const path = tree.rows[0] as { present: boolean; private_path: boolean } | undefined;
    if (!path?.present) throw wrongFolder();
    if (path.private_path !== true) reviewPlacement();
  }
  if (grant?.shared !== false || (drive.kind !== 'private' && !(drive.kind === 'personal' && drive.owner_user_id === userId))) reviewPlacement();
  if (parentId) {
    const [share] = await tx.select({ id: documentShares.id }).from(documentShares).where(and(
      eq(documentShares.org_id, orgId), eq(documentShares.document_id, parentId),
      or(ne(documentShares.principal_type, 'user'), ne(documentShares.principal_id, userId)),
    )).limit(1);
    if (share || (await tx.execute(documentFolderLinksQuery(orgId, parentId))).rows.length) reviewPlacement();
  }
  return drive.id;
}

async function createInTx(tx: DbTransaction, ctx: HumanToolContext, args: Record<string, unknown>,
  lockActor: () => Promise<void>) {
  const orgId = ctx.org_id;
  const userId = ctx.user_id;
  const title = (typeof args.title === 'string' && args.title.trim()) || invalid('title is required');
  const parsed = placementSchema.safeParse(args);
  if (!parsed.success) invalid('Use nonempty placement IDs up to 200 characters and a valid document kind.');
  const { folder_id: folderId, parent_document_id: parentDocumentId } = parsed.data;
  if (folderId && parentDocumentId) invalid('Choose a folder or a parent document.');
  if (args.kind === 'spreadsheet' && !sheetsEnabled()) {
    throw new DocumentRefusal(404, 'FEATURE_DISABLED', 'Spreadsheets are not enabled');
  }
  if (args.markdown != null && typeof args.markdown !== 'string') invalid('markdown must be text');
  const markdown = typeof args.markdown === 'string' ? args.markdown : '';
  if (args.kind === 'spreadsheet' && parentDocumentId) {
    throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', 'Spreadsheets cannot be nested as sub-pages');
  }
  if (args.kind === 'spreadsheet' && markdown.trim()) invalid('Spreadsheets do not accept markdown; use columns and initial_rows instead');
  await lockActor();
  const driveId = await privatePlacement(tx, ctx, parsed.data);
  const input = { orgId, userId, title, driveId, folderId, parentDocumentId };
  if (args.kind === 'spreadsheet') {
    const built = buildInitialSpreadsheetFromToolParams(args);
    if (!built.ok) throw new DocumentRefusal(400, built.code, built.error);
    return createDocumentInTx(tx, { ...input, kind: 'spreadsheet', sheet: built.snapshot });
  }
  const json = parseContent(() => (markdown.trim() ? markdownToJson(markdown) : structuredClone(EMPTY_DOCUMENT)) as JSONContent);
  return createTextInTx(tx, input, json);
}

async function createTextInTx(tx: DbTransaction, input: Parameters<typeof createDocumentInTx>[1], json: JSONContent) {
  const { orgId, userId } = input;
  const images = await toolImages(tx, { orgId, uploaderId: userId, documentId: null, json });
  const created = await createDocumentInTx(tx, { ...input, json: images.json });
  await linkToolImagesInTx(tx, { orgId, uploaderId: userId, documentId: created.document.id, fileIds: images.link });
  return created;
}

async function setFavorite(tx: DbTransaction, ctx: HumanToolContext, id: string, pinned: boolean) {
  if (pinned) {
    await tx.insert(docFavorites).values({ org_id: ctx.org_id, user_id: ctx.user_id, target_type: 'document', target_id: id })
      .onConflictDoUpdate({ target: [docFavorites.user_id, docFavorites.target_type, docFavorites.target_id], set: { created_at: sql`now()` } });
  } else {
    await tx.delete(docFavorites).where(and(eq(docFavorites.org_id, ctx.org_id), eq(docFavorites.user_id, ctx.user_id),
      eq(docFavorites.target_type, 'document'), eq(docFavorites.target_id, id)));
  }
}

export function documentTransaction(tool: DocumentWrite, args: Record<string, unknown>, ctx: HumanToolContext) {
  const { org_id: orgId, user_id: userId } = ctx;
  const metadata = args.title !== undefined || args.icon !== undefined;
  const unpinOnly = tool === 'note_update' && !metadata && args.content === undefined && args.is_pinned === false;
  const updated = metadata || typeof args.is_pinned === 'boolean';
  let finish: (() => Promise<void>) | undefined;
  const authority = documentWriteAuthority(ctx);
  const locked = new WeakSet<DbTransaction>();
  async function lockActor(tx: DbTransaction) {
    if (locked.has(tx)) return;
    if (await lockDocumentActorInTx(tx, { id: userId, org_id: orgId }) !== ctx.role) throw new McpWriteError('FORBIDDEN');
    locked.add(tx);
  }
  const unsupported = tool === 'note_update' && args.content !== undefined;
  return {
    authorizeUnkeyed: async (tx: DbTransaction) => {
      if (!await authorizeUnkeyed(tx, ctx, authority.authorize)) return false;
      locked.add(tx);
      return true;
    },
    // Check target-specific permissions under the drive locks in effect,
    // after the platform has compared the exact intent. Replay uses the
    // current reader's visibility in project, never the original writer's.
    authorize: authority.authorize,
    // Old results were recorded AFTER the effect, without a payload
    // fingerprint. Neither a hit nor a miss proves what committed.
    compatibility: async () => ({ status: 'unknown' as const }),
    effect: authority.guard(async (tx: DbTransaction) => {
      if (tool === 'note_archive') {
        // Neither a destructive hint nor caller-supplied confirmation binds
        // the audience and descendants to an informed, reviewed decision.
        throw new DocumentRefusal(409, 'PREVIEW_REQUIRED', 'Review and move this document to trash in Deft.');
      }
      if (tool === 'note_update' && (args.visibility !== undefined || args.visibility_space_id !== undefined)) {
        invalid('Notes are documents now. Use sharing in Deft to change who can open one.');
      }
      // Legacy document_create ignores undeclared note fields, including icon.
      const parsed = metadataSchema.safeParse(tool === 'document_create' ? { title: args.title } : args);
      if (!parsed.success) invalid('Check the title, icon, pin, content and visibility.');
      const { title, icon, is_pinned, content } = parsed.data;
      // Direct content edits own independent transactions.
      // Never partially apply metadata or pins before these operations.
      if (unsupported) throw new DocumentRefusal(409, 'UNSUPPORTED_IN_CLIENT', 'Open the document in Deft to make this change.');
      if (tool === 'note_update') {
        if (typeof args.note_id !== 'string' || !args.note_id.trim()) invalid('note_id is required');
        await lockActor(tx);
        const id = await documentIdForNoteRef(orgId, args.note_id, tx);
        // Removing our own favorite needs no access to the former target.
        if (metadata) {
          await updateDocumentInTx(tx, { orgId, userId, documentId: id, patch: { title, icon } });
          finish = () => emitDocumentUpdated(orgId, [id]);
        } else if (!unpinOnly) {
          // A personal pin requires view, not edit. Share writers hold the drive
          // FOR SHARE. Exclude them until the pin commits and recheck after waiting.
          const [drive] = await tx.select({ id: drives.id }).from(drives)
            .innerJoin(documents, and(eq(documents.drive_id, drives.id), eq(documents.org_id, drives.org_id)))
            .where(and(eq(drives.org_id, orgId), eq(documents.id, id), visibleDocumentCondition(userId, orgId)))
            .for('update', { of: drives });
          const [current] = drive ? await tx.select({ id: documents.id }).from(documents).where(and(
            eq(documents.id, id), eq(documents.drive_id, drive.id), visibleDocumentCondition(userId, orgId),
          )).limit(1) : [];
          if (!current) throw new DocumentRefusal(404, 'NOT_FOUND', 'Note not found or not visible');
        }
        if (is_pinned !== undefined) await setFavorite(tx, ctx, id, is_pinned);
        return id;
      }
      if (tool === 'document_create') {
        const created = await createInTx(tx, ctx, args, () => lockActor(tx));
        finish = created.finish;
        return created.document.id;
      }
      const visibility = parsed.data.visibility ?? 'private';
      if (visibility === 'org' && ctx.role === 'guest') throw new McpWriteError('FORBIDDEN');
      if (visibility === 'space' && !parsed.data.visibility_space_id) invalid('visibility_space_id is required for a space-visible note');
      // Do not parse content, prepare images or resolve a shared placement
      // before a trusted review has bound the audience to this request.
      if (visibility !== 'private') {
        throw new DocumentRefusal(409, 'PREVIEW_REQUIRED', 'Create a private note and review sharing in Deft.');
      }
      await lockActor(tx);
      const driveId = await privatePlacement(tx, ctx, {});
      // Private legacy notes use the same image and document writers, with
      // the verified destination bound instead of resolving My drive again.
      const created = await createTextInTx(tx, { orgId, userId, driveId, title: title || 'Untitled' },
        parseContent(() => noteContentJson(content ?? '')));
      if (icon) await tx.update(documents).set({ icon }).where(and(
        eq(documents.org_id, orgId), eq(documents.id, created.document.id)));
      if (args.is_pinned === true) await setFavorite(tx, ctx, created.document.id, true);
      finish = created.finish;
      return created.document.id;
    }),
    project: authority.guard(async (tx: DbTransaction, id: string) => {
      // A completed archive never grants access to a trashed (or later restored) document.
      if (tool === 'note_archive') return textResult({ archived: true });
      if (unsupported) throw new McpWriteError('UNKNOWN_COMPLETION');
      const outcome = tool === 'note_update' ? { updated } : { created: true };
      if (unpinOnly || !ctx.scopes.includes('read:workspace')) return textResult(outcome);
      const visible = and(eq(documents.id, id), visibleDocumentCondition(userId, orgId), visibleDocumentKindCondition());
      const [row] = await tx.select({ title: documents.title, kind: documents.kind }).from(documents).where(visible).limit(1);
      if (!row) return textResult(outcome);
      const url = '/d/' + id;
      const ids = { ...outcome, document_id: id };
      const reference = { ...ids, url };
      const display = compactDocumentTitle(row.title);
      if (tool === 'document_create') {
        const fields = { ...reference, ...(row.kind === 'spreadsheet' ? { kind: row.kind } : {}) };
        return compactDocumentAnswer({ ...fields, ...display }, outcome, { ...fields, title_omitted: true }, ids);
      }
      const read = { content_omitted: true, read_tool: row.kind === 'spreadsheet' ? 'sheet_read_range' : 'document_get' };
      const note = { id, document_id: id, url, ...read };
      return compactDocumentAnswer({ ...reference, note: { ...note, ...display } }, outcome,
        { ...reference, note: { ...note, title_omitted: true } }, { ...reference, note: read }, { ...ids, ...read });
    }),
    afterCommit: async () => { const run = finish; finish = undefined; await run?.(); },
  };
}

async function writeDocumentAnswer(tool: DocumentWrite, args: Record<string, unknown>, ctx: HumanToolContext) {
  const refused = requireScope(ctx, 'write:workspace');
  if (refused) return documentWriteAnswer(refused);
  const transaction = documentTransaction(tool, args, ctx);
  const result = await withIdempotency(tool, args, ctx, async () => {
    try {
      const response = await runMcpWrite({ unkeyed: true, authorize: transaction.authorizeUnkeyed,
        effect: transaction.effect, project: transaction.project });
      return response.value ?? textResult({ code: 'NOT_FOUND', error: 'Note not found or not visible' }, true);
    } catch (error) {
      if (error instanceof McpWriteError) return textResult({ code: error.code, error: error.message }, true);
      if (error instanceof PlacementBusy) return textResult({ code: error.code, error: error.message, retryable: true }, true);
      if (error instanceof DocumentRefusal) return textResult({ code: error.code, error: error.message }, true);
      const refusal = noteToolError(error);
      if (refusal) return textResult({ code: 'VALIDATION_ERROR', error: refusal }, true);
      return textResult({ code: 'UNKNOWN_COMPLETION', error: 'Server error processing the document. Check the current state before retrying.' }, true);
    }
  }, { transaction });
  if (!result.isError) {
    try { await transaction.afterCommit(); }
    catch { console.warn('[mcp-documents] could not announce a committed document change'); }
  }
  return documentWriteAnswer(result);
}

export const humanNoteCreate = (args: Record<string, unknown>, ctx: HumanToolContext) => writeDocumentAnswer('note_create', args, ctx);
export const humanNoteUpdate = (args: Record<string, unknown>, ctx: HumanToolContext) => writeDocumentAnswer('note_update', args, ctx);
export const humanNoteArchive = (args: Record<string, unknown>, ctx: HumanToolContext) => writeDocumentAnswer('note_archive', args, ctx);

function deprecatedNote(name: keyof typeof DEPRECATED_HUMAN_NOTE_TOOLS): string {
  return `Deprecated: use ${DEPRECATED_HUMAN_NOTE_TOOLS[name]}. `;
}

export const docsTools: HumanToolDescriptor[] = [
  {
    name: 'document_search', order: 66, mode: 'read', modeOrder: 44,
    scope: DOCUMENT_TOOL_SCOPES.document_search, scopeOrder: 45,
    handler: humanDocumentSearch,
  },
  {
    name: 'document_get', order: 67, mode: 'read', modeOrder: 45,
    scope: DOCUMENT_TOOL_SCOPES.document_get, scopeOrder: 46,
    handler: humanDocumentGet,
  },
  {
    name: 'sheet_read_range', order: 68, mode: 'read', modeOrder: 46,
    scope: DOCUMENT_TOOL_SCOPES.sheet_read_range, scopeOrder: 47,
    handler: humanSheetReadRange,
  },
  {
    name: 'drive_list', order: 69, mode: 'read', modeOrder: 47,
    scope: DOCUMENT_TOOL_SCOPES.drive_list, scopeOrder: 48,
    handler: humanDriveList,
  },
  {
    name: 'document_create', order: 70, mode: 'write', modeOrder: 18,
    scope: DOCUMENT_TOOL_SCOPES.document_create, scopeOrder: 49,
    handler: (args: Record<string, unknown>, ctx: HumanToolContext) => writeDocumentAnswer('document_create', args, ctx),
  },
  {
    name: 'document_edit', order: 71, mode: 'write', modeOrder: 19,
    scope: DOCUMENT_TOOL_SCOPES.document_edit, scopeOrder: 50,
    handler: humanDocumentEdit,
  },
  {
    name: 'sheet_write_cells', order: 72, mode: 'write', modeOrder: 20,
    scope: DOCUMENT_TOOL_SCOPES.sheet_write_cells, scopeOrder: 51,
    handler: humanSheetWriteCells,
  },
  {
    name: 'document_comment', order: 73, mode: 'write', modeOrder: 21,
    scope: DOCUMENT_TOOL_SCOPES.document_comment, scopeOrder: 52,
    handler: humanDocumentComment,
  },
  // Deprecated note aliases keep using the document adapters.
  {
    name: 'note_list', order: 74, mode: 'read', modeOrder: 48,
    scope: 'read:workspace', scopeOrder: 43,
    handler: noteListAdapter,
    schemaOrder: 3,
    schema: () => read('note_list', 'List Deft Notes', `${deprecatedNote('note_list')}List the notes (documents, since notes became documents) the connected user can open, with their /d/ links.`, { query: { type: 'string' }, limit: limit() }),
  },
  {
    name: 'note_get', order: 75, mode: 'read', modeOrder: 49,
    scope: 'read:workspace', scopeOrder: 44,
    handler: noteGetAdapter,
    schemaOrder: 4,
    schema: () => read('note_get', 'Get Deft Note', `${deprecatedNote('note_get')}Read one note (a document id, or an old note id) the connected user can open, its content as Markdown.`, { note_id: id('Note id') }, ['note_id']),
  },
  {
    name: 'note_create', order: 76, mode: 'write', modeOrder: 22,
    scope: 'write:workspace', scopeOrder: 53,
    handler: (args: any, ctx: HumanToolContext) => { logDeprecatedHumanNoteTool('note_create'); return humanNoteCreate(args, ctx); },
    schemaOrder: 5,
    schema: () => write('note_create', 'Create Deft Note', `${deprecatedNote('note_create')}Create a private Drive document. Review sharing in Deft.`, { title: { type: 'string' }, content: { type: 'string' }, icon: { type: 'string' }, is_pinned: { type: 'boolean' }, visibility: { type: 'string', enum: ['private', 'org', 'space'], description: 'Defaults to private. org and space require review in Deft.' }, visibility_space_id: id('Required for space visibility') }),
  },
  {
    name: 'note_update', order: 77, mode: 'write', modeOrder: 23,
    scope: 'write:workspace', scopeOrder: 54,
    handler: (args: any, ctx: HumanToolContext) => { logDeprecatedHumanNoteTool('note_update'); return humanNoteUpdate(args, ctx); },
    schemaOrder: 6,
    schema: () => write('note_update', 'Update Deft Note', `${deprecatedNote('note_update')}Change a Drive document title, icon or pin. Edit content and sharing in Deft.`, { note_id: id('Note id'), title: { type: 'string' }, content: { type: 'string' }, icon: { type: ['string', 'null'] }, is_pinned: { type: 'boolean' }, visibility: { type: 'string', enum: ['private', 'org', 'space'], description: 'Unsupported on update. Omit this field.' }, visibility_space_id: { type: ['string', 'null'], description: 'Unsupported on update. Omit this field.' } }, ['note_id']),
  },
  {
    name: 'note_archive', order: 78, mode: 'write', modeOrder: 24,
    scope: 'write:workspace', scopeOrder: 55,
    handler: (args: any, ctx: HumanToolContext) => { logDeprecatedHumanNoteTool('note_archive'); return humanNoteArchive(args, ctx); },
    schemaOrder: 7,
    schema: () => ({ ...write('note_archive', 'Move Drive Document to Trash', `${deprecatedNote('note_archive')}Review and move the document to trash in Deft. This call cannot authorize deletion.`, { note_id: id('Note id') }, ['note_id']), annotations: { readOnlyHint: false, destructiveHint: true } }),
  },
];
