import { and, eq, gt, isNull } from 'drizzle-orm';
import * as Y from 'yjs';
import { readCurrentDocument } from '../../../../collab/server.js';
import { EMPTY_DOCUMENT, markdownToJson, yDocToJson } from '@deft/doc-schema';
import { docFavorites, documents, drives } from '@deft/db/documents';
import { mcpTokens, oauthAccessTokens, oauthGrants } from '@deft/db/schema';
import type { DbTransaction } from '../../../db.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { createNoteDocumentInTx, documentIdForNoteRef, documentMarkdown, noteContentJson, noteToolError,
  readNoteDocument, searchNoteDocuments, type JSONContent } from '../../../legacy-notes.js';
import { createDocumentInTx, DocumentRefusal, lockDocumentForEditInTx, softDeleteDocumentInTx } from '../../../documents.js';
import { lockActorInTx } from '../../../drive-locks.js';
import { documentRoleFor, visibleDocumentCondition } from '../../../document-access.js';
import { emitDocumentUpdated } from '../../../document-access-events.js';
import { toolImages, linkToolImagesInTx } from '../../../note-tool-images.js';
import { buildInitialSpreadsheetFromToolParams } from '../../../sheet-agent-tools.js';
import { visibleDocumentKindCondition } from '../../../sheets-flag.js';
import { McpWriteError } from '../../../mcp-intent.js';
import { runMcpWrite } from '../../../mcp-receipts.js';
import { mcpResourceUrl } from '../../../public-url.js';
import {
  DEPRECATED_HUMAN_NOTE_TOOLS, DOCUMENT_TOOL_SCOPES, humanDocumentComment, humanDocumentEdit,
  humanDocumentGet, humanDocumentSearch, humanDriveList, humanSheetReadRange, humanSheetWriteCells,
  logDeprecatedHumanNoteTool, noteGetAdapter, noteListAdapter,
} from '../../documents.js';
import { type HumanToolContext, requireScope, type HumanToolDescriptor } from '../shared.js';
import { withActiveReplay } from './tasks.js';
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

function validNoteVisibility(value: unknown): value is 'private' | 'org' | 'space' {
  return typeof value === 'string' && ['private', 'org', 'space'].includes(value);
}

type DocumentWrite = 'document_create' | 'note_create' | 'note_update' | 'note_archive';

// withIdempotency checks live credentials only for keyed calls. Unkeyed
// writes must also hold the actor and credential through the commit.
async function authorizeUnkeyed(tx: DbTransaction, ctx: HumanToolContext) {
  const { org_id: orgId, user_id: userId, token_id: tokenId } = ctx;
  if (!tokenId || !ctx.scopes.includes('write:workspace')) return false;
  if (await lockActorInTx(tx, { id: userId, org_id: orgId }) !== ctx.role) return false;
  if (ctx.principal_kind === 'human') {
    const [token] = await tx.select({ scopes: mcpTokens.scopes }).from(mcpTokens).where(and(
      eq(mcpTokens.org_id, orgId), eq(mcpTokens.user_id, userId), eq(mcpTokens.id, tokenId),
      eq(mcpTokens.principal_kind, 'human'), isNull(mcpTokens.agent_employee_id), isNull(mcpTokens.revoked_at),
    )).for('share');
    return !!token && ctx.scopes.every(scope => token.scopes.includes(scope));
  }
  if (ctx.principal_kind !== 'oauth' || !ctx.client_id || !ctx.grant_id) return false;
  const [access] = await tx.select({
    scopes: oauthAccessTokens.scopes, grant: oauthGrants.scopes, expires: oauthAccessTokens.expires_at,
  }).from(oauthAccessTokens).innerJoin(oauthGrants, and(
    eq(oauthGrants.id, oauthAccessTokens.grant_id), eq(oauthGrants.org_id, orgId), eq(oauthGrants.user_id, userId),
    eq(oauthGrants.client_id, ctx.client_id), isNull(oauthGrants.revoked_at),
  )).where(and(
    eq(oauthAccessTokens.org_id, orgId), eq(oauthAccessTokens.user_id, userId), eq(oauthAccessTokens.id, tokenId),
    eq(oauthAccessTokens.client_id, ctx.client_id), eq(oauthAccessTokens.grant_id, ctx.grant_id),
    eq(oauthAccessTokens.resource, mcpResourceUrl()), isNull(oauthAccessTokens.revoked_at),
    gt(oauthAccessTokens.expires_at, new Date()),
  )).for('share');
  return !!access && access.expires.getTime() > Date.now()
    && ctx.scopes.every(scope => access.scopes.includes(scope) && access.grant.includes(scope));
}

function invalid(message: string): never {
  throw new DocumentRefusal(400, 'VALIDATION_ERROR', message);
}

async function createInTx(tx: DbTransaction, ctx: HumanToolContext, args: Record<string, unknown>) {
  const orgId = ctx.org_id;
  const userId = ctx.user_id;
  const title = (typeof args.title === 'string' && args.title.trim()) || invalid('title is required');
  const target = (id: unknown) => {
    if (id === undefined || id === null || id === '') return undefined;
    return typeof id === 'string' ? id : invalid('Invalid action target');
  };
  const input = { orgId, userId, title, driveId: target(args.drive_id), folderId: target(args.folder_id),
    parentDocumentId: target(args.parent_document_id) };
  if (args.markdown != null && typeof args.markdown !== 'string') invalid('markdown must be text');
  const markdown = typeof args.markdown === 'string' ? args.markdown : '';
  if (args.kind === 'spreadsheet') {
    if (markdown.trim()) invalid('Spreadsheets do not accept markdown; use columns and initial_rows instead');
    const built = buildInitialSpreadsheetFromToolParams(args);
    if (!built.ok) throw new DocumentRefusal(400, built.code, built.error);
    return createDocumentInTx(tx, { ...input, kind: 'spreadsheet', sheet: built.snapshot });
  }
  if (args.kind != null && args.kind !== '' && args.kind !== 'document') invalid('kind must be "document" or "spreadsheet"');
  const json = (markdown.trim() ? markdownToJson(markdown) : structuredClone(EMPTY_DOCUMENT)) as JSONContent;
  const images = await toolImages(tx, { orgId, uploaderId: userId, documentId: null, json });
  const created = await createDocumentInTx(tx, { ...input, json: images.json });
  await linkToolImagesInTx(tx, { orgId, uploaderId: userId, documentId: created.document.id, fileIds: images.link });
  return created;
}

async function setFavorite(tx: DbTransaction, ctx: HumanToolContext, id: string, pinned: boolean) {
  if (pinned) {
    await tx.insert(docFavorites).values({ org_id: ctx.org_id, user_id: ctx.user_id, target_type: 'document', target_id: id })
      .onConflictDoNothing();
  } else {
    await tx.delete(docFavorites).where(and(eq(docFavorites.org_id, ctx.org_id), eq(docFavorites.user_id, ctx.user_id),
      eq(docFavorites.target_type, 'document'), eq(docFavorites.target_id, id)));
  }
}

export function documentTransaction(tool: DocumentWrite, args: Record<string, unknown>, ctx: HumanToolContext) {
  const { org_id: orgId, user_id: userId } = ctx;
  const metadata = args.title !== undefined || args.icon !== undefined;
  const updated = metadata || typeof args.is_pinned === 'boolean';
  let finish: (() => Promise<void>) | undefined;
  const unsupported = tool === 'note_update' && args.content !== undefined;
  return {
    authorizeUnkeyed: (tx: DbTransaction) => authorizeUnkeyed(tx, ctx),
    // Check target-specific permissions under the drive locks in effect,
    // after the platform has compared the exact intent. Replay uses the
    // current reader's visibility in project, never the original writer's.
    authorize: async () => ctx.scopes.includes('write:workspace'),
    // Old results were recorded AFTER the effect, without a payload
    // fingerprint. Neither a hit nor a miss proves what committed.
    compatibility: async () => ({ status: 'unknown' as const }),
    async effect(tx: DbTransaction) {
      if (tool === 'note_archive') {
        if (typeof args.note_id !== 'string') invalid('note_id is required');
        const documentId = await documentIdForNoteRef(orgId, args.note_id, tx);
        const deleted = await softDeleteDocumentInTx(tx, { orgId, userId, documentId });
        if (!deleted.deletedIds.includes(documentId)) throw new McpWriteError('INVALID_EFFECT_RESULT');
        finish = deleted.finish;
        return documentId;
      }
      // Direct content edits own independent transactions.
      // Never partially apply metadata or pins before these operations.
      if (unsupported) throw new DocumentRefusal(409, 'UNSUPPORTED_IN_CLIENT', 'Open the document in Deft to make this change.');
      if (tool === 'note_update') {
        if (args.visibility !== undefined || args.visibility_space_id !== undefined) {
          invalid('Notes are documents now: change who can open one by sharing it, not with visibility');
        }
        if (typeof args.note_id !== 'string') invalid('note_id is required');
        const id = await documentIdForNoteRef(orgId, args.note_id, tx);
        if (metadata) {
          await lockDocumentForEditInTx(tx, { id: userId, org_id: orgId }, id);
          if (args.icon !== undefined && args.icon !== null && typeof args.icon !== 'string') invalid('Invalid icon');
          const now = new Date();
          await tx.update(documents).set({
            ...(typeof args.title === 'string' ? { title: args.title.trim() } : {}),
            ...(args.icon === null || typeof args.icon === 'string' ? { icon: args.icon } : {}),
            last_edited_by: userId, last_edited_at: now, updated_at: now,
          }).where(and(eq(documents.org_id, orgId), eq(documents.id, id), eq(documents.is_deleted, false)));
          finish = () => emitDocumentUpdated(orgId, [id]);
        } else {
          // A personal pin requires view, not edit. Lock the drive before
          // checking access again so a move or lost share cannot race it.
          const [drive] = await tx.select({ id: drives.id }).from(drives)
            .innerJoin(documents, and(eq(documents.drive_id, drives.id), eq(documents.org_id, drives.org_id)))
            .where(and(eq(drives.org_id, orgId), eq(documents.id, id), visibleDocumentCondition(userId, orgId)))
            .for('share', { of: drives });
          const [current] = drive ? await tx.select({ id: documents.id }).from(documents).where(and(
            eq(documents.id, id), eq(documents.drive_id, drive.id), visibleDocumentCondition(userId, orgId),
          )).limit(1) : [];
          if (!current) throw new DocumentRefusal(404, 'NOT_FOUND', 'Note not found or not visible');
        }
        if (typeof args.is_pinned === 'boolean') await setFavorite(tx, ctx, id, args.is_pinned);
        return id;
      }
      if (tool === 'document_create') {
        const created = await createInTx(tx, ctx, args);
        finish = created.finish;
        return created.document.id;
      }
      const visibility = validNoteVisibility(args.visibility) ? args.visibility : 'private';
      if (visibility === 'org' && ctx.role === 'guest') throw new McpWriteError('FORBIDDEN');
      const spaceId = typeof args.visibility_space_id === 'string' ? args.visibility_space_id : null;
      if (visibility === 'space' && !spaceId) invalid('visibility_space_id is required for a space-visible note');
      const created = await createNoteDocumentInTx(tx, {
        orgId, userId, visibility, spaceId, title: (typeof args.title === 'string' && args.title.trim()) || 'Untitled',
        json: noteContentJson(typeof args.content === 'string' ? args.content : ''),
        icon: typeof args.icon === 'string' ? args.icon : null,
      });
      if (args.is_pinned === true) await setFavorite(tx, ctx, created.document.id, true);
      finish = created.finish;
      return created.document.id;
    },
    async project(tx: DbTransaction, id: string) {
      // A completed archive never grants access to a trashed (or later restored) document.
      if (tool === 'note_archive') return textResult({ archived: true });
      if (unsupported) throw new McpWriteError('UNKNOWN_COMPLETION');
      const outcome = tool === 'note_update' ? { updated } : { created: true };
      if (!ctx.scopes.includes('read:workspace')) return textResult(outcome);
      const visible = and(eq(documents.id, id), visibleDocumentCondition(userId, orgId), visibleDocumentKindCondition());
      if (tool === 'document_create') {
        const [row] = await tx.select({ title: documents.title, kind: documents.kind }).from(documents).where(visible).limit(1);
        return row ? textResult({ created: true, document_id: id, title: row.title, url: `/d/${id}`,
          ...(row.kind === 'spreadsheet' ? { kind: row.kind } : {}) }) : textResult(outcome);
      }
      const role = await documentRoleFor(userId, orgId, id, tx);
      if (!role) return textResult(outcome);
      // Match the live note reader. Recheck visibility in the final query
      // after the collaboration read, including when a share was removed.
      const state = await readCurrentDocument(id, orgId, tx);
      const [row] = await tx.select({
        title: documents.title, content_json: documents.content_json, drive_kind: drives.kind, is_template: documents.is_template,
        created_at: documents.created_at, updated_at: documents.updated_at,
      }).from(documents).innerJoin(drives, and(eq(drives.id, documents.drive_id), eq(drives.org_id, orgId)))
        .where(visible).limit(1);
      if (!row) return textResult(outcome);
      const { content_json, ...fields } = row;
      let content = content_json as JSONContent;
      if (state) {
        const doc = new Y.Doc();
        try {
          Y.applyUpdate(doc, state);
          content = yDocToJson(doc);
        } finally {
          doc.destroy();
        }
      }
      const url = `/d/${id}`;
      return textResult({ ...outcome, document_id: id, url, note: { ...fields, id, document_id: id, url, role,
        content_format: 'markdown', content: documentMarkdown(content) } });
    },
    afterCommit: async () => { await finish?.(); },
  };
}

async function writeDocumentAnswer(tool: DocumentWrite, args: Record<string, unknown>, ctx: HumanToolContext) {
  const refused = requireScope(ctx, 'write:workspace');
  if (refused) return refused;
  if (args.title !== undefined && typeof args.title !== 'string') return errorResult('title must be a string');
  const transaction = documentTransaction(tool, args, ctx);
  const result = await withActiveReplay(tool, args, ctx, async () => {
    try {
      const response = await runMcpWrite({ unkeyed: true, authorize: transaction.authorizeUnkeyed,
        effect: transaction.effect, project: transaction.project });
      return response.value ?? errorResult('Note not found or not visible');
    } catch (error) {
      if (error instanceof McpWriteError) return errorResult(error.code + ': ' + error.message);
      if (error instanceof DocumentRefusal) return textResult({ code: error.code, error: error.message }, true);
      const refusal = noteToolError(error);
      if (refusal) return errorResult(refusal);
      return errorResult('Server error processing the document. Check the current state before retrying.');
    }
  }, { transaction });
  if (!result.isError) {
    try { await transaction.afterCommit(); }
    catch { console.warn('[mcp-documents] could not announce a committed document change'); }
  }
  return result;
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
    schema: () => write('note_create', 'Create Deft Note', `${deprecatedNote('note_create')}Create a Drive document. It starts private unless you choose org or space at creation.`, { title: { type: 'string' }, content: { type: 'string' }, icon: { type: 'string' }, is_pinned: { type: 'boolean' }, visibility: { type: 'string', enum: ['private', 'org', 'space'], description: 'Defaults to private. org shares with the workspace (unavailable to guests). space shares with a chat you belong to.' }, visibility_space_id: id('Required for space visibility') }),
  },
  {
    name: 'note_update', order: 77, mode: 'write', modeOrder: 23,
    scope: 'write:workspace', scopeOrder: 54,
    handler: (args: any, ctx: HumanToolContext) => { logDeprecatedHumanNoteTool('note_update'); return humanNoteUpdate(args, ctx); },
    schemaOrder: 6,
    schema: () => write('note_update', 'Update Deft Note', `${deprecatedNote('note_update')}Change the title, content, icon or pin of a Drive document. Content edits may become suggestions. Visibility changes are unsupported. Use sharing in Deft.`, { note_id: id('Note id'), title: { type: 'string' }, content: { type: 'string' }, icon: { type: ['string', 'null'] }, is_pinned: { type: 'boolean' }, visibility: { type: 'string', enum: ['private', 'org', 'space'], description: 'Unsupported on update. Omit this field.' }, visibility_space_id: { type: ['string', 'null'], description: 'Unsupported on update. Omit this field.' } }, ['note_id']),
  },
  {
    name: 'note_archive', order: 78, mode: 'write', modeOrder: 24,
    scope: 'write:workspace', scopeOrder: 55,
    handler: (args: any, ctx: HumanToolContext) => { logDeprecatedHumanNoteTool('note_archive'); return humanNoteArchive(args, ctx); },
    schemaOrder: 7,
    schema: () => ({ ...write('note_archive', 'Move Drive Document to Trash', `${deprecatedNote('note_archive')}Move the Drive document to trash.`, { note_id: id('Note id') }, ['note_id']), annotations: { readOnlyHint: false, destructiveHint: true } }),
  },
];
