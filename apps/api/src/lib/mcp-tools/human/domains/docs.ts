import { and, eq, sql } from 'drizzle-orm';
import { db, type DbTransaction } from '../../../db.js';
import { errorResult, textResult, type ToolResult } from '../../types.js';
import { docFavorites, documents } from '@deft/db/documents';
import { documentIdForNoteRef, noteContentJson, noteToolError, readNoteDocument, searchNoteDocuments } from '../../../legacy-notes.js';
import { DocumentRefusal, softDeleteDocument, updateDocument } from '../../../documents.js';
import {
  DEPRECATED_HUMAN_NOTE_TOOLS,
  DOCUMENT_TOOL_SCOPES,
  documentCreateReference,
  documentCreateReplay,
  editNoteContentAsPerson,
  humanDocumentComment,
  humanDocumentCreate,
  humanDocumentEdit,
  humanDocumentGet,
  humanDocumentSearch,
  humanDriveList,
  humanSheetReadRange,
  humanSheetWriteCells,
  logDeprecatedHumanNoteTool,
  noteGetAdapter,
  noteListAdapter,
} from '../../documents.js';
import { createDocumentFromParams } from '../../../agent-document-write-tools.js';
import { getActiveOrgMembership } from '../../../org-membership.js';
import { type HumanToolContext, requireScope, userIsSpaceMember, isRecordValue, type HumanToolDescriptor } from '../shared.js';
import { withIdempotency } from '../idempotency.js';
import { read, write, id, limit } from '../schema-helpers.js';

/** The document a note tool's answer names, or null (rule C4, M7). */
function noteAnswerDocumentId(result: ToolResult): string | null {
  try {
    const payload = JSON.parse(result.content[0]?.text ?? '') as Record<string, any>;
    const note = payload && typeof payload.note === 'object' && payload.note !== null ? payload.note as Record<string, unknown> : {};
    const id = [payload?.document_id, note.document_id, note.id].find((value) => typeof value === 'string' && value.length > 0);
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

/** An id a note answer may keep (the same shape stored references are held to). */
const NOTE_ANSWER_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * The outcome a note tool's answer reports, and nothing else: created,
 * updated, archived and, for a note_update content change through
 * document_edit's path (M8 fix round 2, N3), its landing, reason, the
 * suggestion's action_id and the direct edit's undo, all SQL-free status
 * values or ids, never text.
 */
function noteAnswerOutcome(result: ToolResult): Record<string, unknown> {
  try {
    const payload = JSON.parse(result.content[0]?.text ?? '') as Record<string, unknown>;
    const outcome: Record<string, unknown> = Object.fromEntries(['created', 'updated', 'archived']
      .flatMap((key) => (typeof payload?.[key] === 'boolean' ? [[key, payload[key] as boolean]] : [])));
    if (payload?.landing === 'direct' || payload?.landing === 'suggest') outcome.landing = payload.landing;
    if (typeof payload?.reason === 'string' && /^[a-z_]{1,40}$/.test(payload.reason)) outcome.reason = payload.reason;
    if (typeof payload?.action_id === 'string' && NOTE_ANSWER_ID.test(payload.action_id)) outcome.action_id = payload.action_id;
    const undo = payload?.undo as Record<string, unknown> | undefined;
    if (undo && typeof undo === 'object' && typeof undo.action_id === 'string' && NOTE_ANSWER_ID.test(undo.action_id)) {
      outcome.undo = { action_id: undo.action_id };
    }
    return outcome;
  } catch {
    return {};
  }
}

/**
 * A note tool's answer as kept for replay (rule C4, M7): the outcome and the
 * document, never its title or content, which a replay reads again.
 */
function noteAnswerReference(result: ToolResult): ToolResult {
  const id = noteAnswerDocumentId(result);
  return textResult({ ...noteAnswerOutcome(result), ...(id ? { document_id: id, url: `/d/${id}`, note: { id, document_id: id } } : {}) });
}

/**
 * A note tool's replay (rule C4, M7): the note read again, as the caller may
 * open it now (readNoteDocument, the one access check); a caller who can't
 * gets the outcome and the document's id only. Whatever an older stored
 * answer held is never served.
 */
function noteAnswerReplay(ctx: HumanToolContext): (stored: ToolResult) => Promise<ToolResult> {
  return async (stored) => {
    const id = noteAnswerDocumentId(stored);
    const note = id ? await readNoteDocument(ctx.org_id, ctx.user_id, id) : null;
    if (!id || !note) return noteAnswerReference(stored);
    return textResult({ ...noteAnswerOutcome(stored), document_id: id, url: note.url, note: { ...note, document_id: note.id } });
  };
}

// The note tools read and write documents since the notes move (F15,
// lib/legacy-notes.ts), with the same names and arguments. A note id may be a
// document id or an old note id (mapped to its document). Every read and
// write is the connected person's own access to the document
// (lib/document-access.ts); content is read as Markdown, and written from
// HTML (what Notes stored) or Markdown. Links are `/d/<documentId>`.

/** A favourite (what a pinned note became), set or cleared for the connected person. */
async function setNoteFavorite(ctx: HumanToolContext, documentId: string, pinned: boolean): Promise<void> {
  if (pinned) {
    await db.insert(docFavorites).values({ org_id: ctx.org_id, user_id: ctx.user_id, target_type: 'document', target_id: documentId })
      .onConflictDoNothing();
  } else {
    await db.delete(docFavorites).where(and(eq(docFavorites.org_id, ctx.org_id), eq(docFavorites.user_id, ctx.user_id),
      eq(docFavorites.target_type, 'document'), eq(docFavorites.target_id, documentId)));
  }
}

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

async function validateNoteSpace(ctx: HumanToolContext, visibility: string, spaceId?: string | null): Promise<ToolResult | null> {
  if (visibility !== 'space') return null;
  if (!spaceId) return errorResult('visibility_space_id is required for a space-visible note');
  return await userIsSpaceMember(ctx, spaceId) ? null : errorResult('You are not a member of that space');
}

async function validateNoteOrgVisibility(ctx: HumanToolContext, visibility: string): Promise<ToolResult | null> {
  if (visibility !== 'org') return null;
  const membership = await getActiveOrgMembership(ctx.org_id, ctx.user_id);
  if (!membership || membership.role === 'guest') {
    return errorResult('Guests cannot set note visibility to org');
  }
  return null;
}

export async function humanNoteCreate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace');
  if (scopeError) return scopeError;
  if (args.title !== undefined && typeof args.title !== 'string') return errorResult('title must be a string');
  return withIdempotency('note_create', args, ctx, async () => {
    const visibility = validNoteVisibility(args.visibility) ? args.visibility : 'private';
    const spaceId = typeof args.visibility_space_id === 'string' ? args.visibility_space_id : null;
    const orgError = await validateNoteOrgVisibility(ctx, visibility);
    if (orgError) return orgError;
    const spaceError = await validateNoteSpace(ctx, visibility, spaceId);
    if (spaceError) return spaceError;
    let documentId: string;
    try {
      const title = typeof args.title === 'string' ? args.title.trim() : '';
      const json = noteContentJson(typeof args.content === 'string' ? args.content : '');
      // M8 fix rounds 1 and 2 (I4): every note is document_create's document, made through its internal entry:
      // a private one in the person's My drive; a workspace or chat one with its placement, an internal option
      // of that entry (no tool's schema has it).
      const placement = visibility === 'org' ? { kind: 'org' as const }
        : visibility === 'space' && spaceId ? { kind: 'space' as const, spaceId } : undefined;
      const created = await createDocumentFromParams({
        orgId: ctx.org_id, creatorId: ctx.user_id, params: { title: title || 'Untitled' }, json, placement,
        icon: typeof args.icon === 'string' ? args.icon : null,
      });
      if (!created.ok) return errorResult(created.error);
      documentId = created.documentId;
    } catch (error) {
      const refusal = noteToolError(error);
      if (refusal) return errorResult(refusal);
      throw error;
    }
    if (args.is_pinned === true) await setNoteFavorite(ctx, documentId, true);
    const note = await readNoteDocument(ctx.org_id, ctx.user_id, documentId);
    return textResult({ created: true, note: note ? { ...note, document_id: documentId } : { id: documentId, document_id: documentId },
      document_id: documentId, url: `/d/${documentId}` });
  }, { storedAs: noteAnswerReference, replay: noteAnswerReplay(ctx) });
}

// Archive and metadata writes keep the same text-free receipt as keyed
// calls. A restore, edit or change to the caller's own pin invalidates it.
function noteVersion(ctx: HumanToolContext, archived: boolean) {
  return async (tx: DbTransaction, result: ToolResult) => {
    const id = noteAnswerDocumentId(result);
    if (!id) return null;
    const [doc] = await tx.select({ version: sql<string>`xmin::text` }).from(documents).where(and(
      eq(documents.org_id, ctx.org_id), eq(documents.id, id), eq(documents.is_deleted, archived),
    )).limit(1);
    if (!doc || archived) return doc?.version ?? null;
    const [pin] = await tx.select({ id: docFavorites.id }).from(docFavorites).where(and(
      eq(docFavorites.org_id, ctx.org_id), eq(docFavorites.user_id, ctx.user_id),
      eq(docFavorites.target_type, 'document'), eq(docFavorites.target_id, id),
    )).limit(1);
    return doc.version + ':' + (pin?.id ?? '');
  };
}

export async function humanNoteUpdate(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace');
  if (scopeError) return scopeError;
  if (args.title !== undefined && typeof args.title !== 'string') return errorResult('title must be a string');
  if (typeof args.note_id !== 'string') return errorResult('note_id is required');
  return withIdempotency('note_update', args, ctx, async () => {
    if (args.visibility !== undefined || args.visibility_space_id !== undefined) {
      return errorResult('Notes are documents now: change who can open one by sharing it, not with visibility');
    }
    const documentId = await documentIdForNoteRef(ctx.org_id, args.note_id as string);
    const current = await readNoteDocument(ctx.org_id, ctx.user_id, documentId);
    if (!current) return errorResult('Note not found or not visible');
    const changes = ['title', 'content', 'icon', 'is_pinned'].filter((field) => args[field] !== undefined);
    if (changes.length === 0) return textResult({ updated: false, note: { ...current, document_id: current.id }, url: current.url });
    // M8 fix round 1 (I4): a content change goes through document_edit's own path, so it lands by the
    // person's setting, the workspace trust and the drive: straight in, or a suggestion they review.
    let landing: Record<string, unknown> | null = null;
    if (typeof args.content === 'string') {
      const idempotencyKey = typeof args.idempotency_key === 'string' && args.idempotency_key.trim() ? args.idempotency_key.trim() : null;
      const edited = await editNoteContentAsPerson(ctx, documentId, args.content, idempotencyKey);
      if (!edited.ok) return errorResult(edited.error);
      // M8 consult O-F2: content the note already has: updated, with nothing written.
      if ('outcome' in edited) {
        if (edited.outcome.failed) {
          const reply = edited.outcome.reply;
          return errorResult(typeof reply.error === 'string' ? reply.error : 'The note could not be updated');
        }
        const reply = edited.outcome.reply;
        landing = {
          landing: reply.landing, reason: reply.reason,
          ...(isRecordValue(reply.undo) ? { undo: reply.undo } : {}),
          ...(edited.outcome.pending?.existingActionId ? { action_id: edited.outcome.pending.existingActionId } : {}),
        };
      }
    }
    try {
      if (typeof args.title === 'string' || args.icon !== undefined) {
        await updateDocument({ orgId: ctx.org_id, userId: ctx.user_id, documentId, patch: {
          ...(typeof args.title === 'string' ? { title: args.title.trim() } : {}),
          ...(args.icon === null || typeof args.icon === 'string' ? { icon: args.icon } : {}),
        } });
      }
    } catch (error) {
      const refusal = noteToolError(error);
      if (refusal) return errorResult(refusal);
      throw error;
    }
    if (typeof args.is_pinned === 'boolean') await setNoteFavorite(ctx, documentId, args.is_pinned);
    const updated = await readNoteDocument(ctx.org_id, ctx.user_id, documentId);
    // A content change left as a suggestion changed nothing yet: `updated` says whether the note changed now.
    const changedNow = landing === null || landing.landing === 'direct' || changes.some((field) => field !== 'content');
    return updated ? textResult({ updated: changedNow, ...(landing ?? {}), document_id: updated.id, note: { ...updated, document_id: updated.id }, url: updated.url })
      : errorResult('Note not found or not visible');
  }, {
    storedAs: noteAnswerReference, replay: noteAnswerReplay(ctx),
    // Content edits already have their own document revision and retry rule.
    fallbackVersion: typeof args.content === 'string' ? undefined : noteVersion(ctx, false),
  });
}

export async function humanNoteArchive(args: Record<string, unknown>, ctx: HumanToolContext): Promise<ToolResult> {
  const scopeError = requireScope(ctx, 'write:workspace');
  if (scopeError) return scopeError;
  if (typeof args.note_id !== 'string') return errorResult('note_id is required');
  return withIdempotency('note_archive', args, ctx, async () => {
    const documentId = await documentIdForNoteRef(ctx.org_id, args.note_id as string);
    const current = await readNoteDocument(ctx.org_id, ctx.user_id, documentId);
    if (!current) return errorResult('Note not found or not visible');
    try {
      await softDeleteDocument({ orgId: ctx.org_id, userId: ctx.user_id, documentId });
    } catch (error) {
      if (error instanceof DocumentRefusal) return errorResult(error.status === 404 ? 'Note not found or not visible' : error.message);
      throw error;
    }
    const receipt = textResult({ archived: true, note: { id: documentId, document_id: documentId, title: current.title } });
    // After deletion there is no authorized read of the old title on retry.
    return typeof args.idempotency_key === 'string' && args.idempotency_key.trim() ? receipt : noteAnswerReference(receipt);
  }, { storedAs: noteAnswerReference, replay: noteAnswerReplay(ctx), fallbackVersion: noteVersion(ctx, true) });
}

/** The opening of a deprecated note tool's description (M8): "Deprecated: use <new>. ". */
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
    handler: (args: Record<string, unknown>, ctx: HumanToolContext) => withIdempotency('document_create', args, ctx,
      () => humanDocumentCreate(args, ctx), { storedAs: documentCreateReference, replay: documentCreateReplay(ctx) }),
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
