// Comments on documents (spec 5.5; plan Task S1): threads anchored to a
// top-level block and a text range in it, with replies, resolved and
// reopened; @-mentions in a comment notify people.
//
// Access (F3, lib/document-access.ts): reading a document's threads needs
// view, so everyone who can open the document sees them; writing a thread or
// a reply, and resolving or reopening one, needs comment or above. Editing a
// thread's body is for its author only; deleting it (a soft delete) for its
// author or someone with full access. A document the caller can't open is
// 404, as everywhere else. Each check runs in the transaction that writes.
//
// A thread whose block is no longer in the document (after a restore, for
// example), or whose words were deleted from it (lib/comment-words.ts), is
// still listed, marked `orphaned`; both are read from the current state, live
// edits included.
//
// Who is told (owner review (a)): each write queues a `document-notice` job in
// its own transaction (lib/document-notices.ts), with the people worked out
// then, by id; after the commit the notices are tried once at once, and the
// job delivers whatever that attempt left undone. Each notice is written once
// per recipient and source (the thread, or one reply), however often either
// runs; each recipient is checked again when it is written.
// - `document_mention` to each person @-mentioned in the body (the
//   native-mention tokens of `@deft/shared`, `[[deft:person:<id>]]`; the
//   editor's mention node writes them as text). It does not depend on
//   DEFT_NATIVE_MENTIONS_ENABLED, which gates only document bodies (S3).
//   A guest's mention tells only someone the guest can already see (the
//   people rule; G1, the owner's ruling of 4 Dec 2026). Anyone else counts as
//   not mentioned, so if they are in the thread they still get the
//   document_comment below.
// - `document_comment` to everyone in the thread (its author and everyone
//   who replied) and the document's creator. Someone mentioned is told once,
//   by the mention.
// Neither goes to the person who wrote the comment, to an agent, or to
// anyone who can't open the document now. Both carry `document_id`, so the
// inbox shows them only while the reader can open it
// (nativeNotificationAccessSql's document branch), and `comment_id`, the
// thread: S2's dedupe key is `document_mention:<comment_id>:<user_id>`. They
// name the document, never the comment's text.
//
// An agent's comment (comment_on_document, Defty's and an employee's
// MCP document_comment): Defty comments as the person who asked, with their
// access; an employee as its own user, with its own grants. Its text never
// goes into the agent action (rule C4): the thread is stored with the action
// as a deleted row (preparePendingComment), the action's params keep
// { document_id, block_id?, comment_id }, and the thread appears when the
// action runs (publishAgentComment): at once when the trust level lets it,
// else when the person who asked approves it.
import { createHash, randomUUID } from 'node:crypto';
import { THREAD_TURN_LIMIT } from './thread-turns.js';
import { threadsWithoutTheirWords } from './comment-words.js';
import { nullCharacterRefusal } from './null-character.js';
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { agentActions, agentEmployees, notifications, orgMembers, users } from '@deft/db/schema';
import { documentCommentReplies, documentComments, documents, type DocumentCommentAnchor } from '@deft/db/documents';
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';
import { getDocumentSchema, jsonToText, markdownToJson } from '@deft/doc-schema';
import {
  buildSheetCommentAnchorFromCorners,
  parseCellKey,
  resolveSheetCommentAnchor,
  type SheetCommentAnchor,
  type SheetCommentCorners,
} from '@deft/sheet-schema';
import { agentAccessNotice, agentsThatCannotOpen, type AgentThatCannotOpen } from './agent-access-hint.js';
import { ownerOfPersonalAccount } from './agent-owner-rule.js';
import { actionAskerAuthoritySql, agentMayActOnEventSql, ASKER_LOST_ACCESS_REASON } from './agent-channel-authority.js';
import { db } from './db.js';
import { readCurrentSheetAxes } from './sheets.js';
import { resolveSheetCommentA1Target } from './sheet-agent-tools.js';
import { sheetsEnabled } from './sheets-flag.js';
import { documentRoleFor, roleAtLeast, type DocRole } from './document-access.js';
import { guestCanOpenDocument } from './document-edit-landing.js';
import { liveBlockIds } from './agent-document-write-tools.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { asStoredNotificationType } from './notification-types.js';
import { peopleViewer, visiblePersonIds } from './people-visibility.js';
import { canSeePerson } from './people-visibility-sql.js';
import { deftyUserId } from './legacy-notes.js';
import { actionReviewerSql } from './agent-action-requester.js';
import { commentFollowUserId } from './employee-thread-follow.js';
import { deliverNotices, enqueueDocumentNoticeInTx, writeNoticeOnce, type CommentNoticeJob } from './document-notices.js';
import {
  dispatchMentionedAgentsOnDocumentComment,
  extractDocumentCommentAnchorMetadata,
  type DispatchMentionedAgentsOnDocumentCommentParams,
} from './agent-document-comment-dispatch.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The agent action that comments on a document (tier quick). */
export const COMMENT_ON_DOCUMENT_ACTION = 'comment_on_document';

/** The longest comment body kept, as stored JSON. */
const MAX_BODY_BYTES = 64 * 1024;
/** The most people one comment tells. */
const MAX_RECIPIENTS = 100;

/** A refusal with its HTTP status and code (a message for the caller: no SQL, no document text). */
export class CommentRefusal extends Error {
  constructor(readonly status: 400 | 403 | 404, readonly code: string, message: string) {
    super(message);
    this.name = 'CommentRefusal';
  }
}

const notFound = () => new CommentRefusal(404, 'NOT_FOUND', 'Document not found');
const commentNotFound = () => new CommentRefusal(404, 'COMMENT_NOT_FOUND', 'Comment not found');
/** Refuses a comment that can't be stored (lib/null-character.ts). */
function requireStorable(value: unknown): void {
  const refused = nullCharacterRefusal(value);
  if (refused) throw new CommentRefusal(400, refused.code, refused.error);
}
const cannotComment = () => new CommentRefusal(403, 'FORBIDDEN_ROLE', 'You can only view this document');

const idSchema = z.string().trim().min(1).max(200);
/**
 * True when `body` is a document of the editor's schema, checked node by node
 * (the check documents.ts makes of a new document's content), so that
 * malformed JSON is a 400 and never reaches jsonToText (fix round 1).
 */
function isEditorDocument(body: unknown): boolean {
  try {
    getDocumentSchema().nodeFromJSON(body).check();
    return true;
  } catch {
    return false;
  }
}

/** A comment's body: editor JSON of the document schema, at most MAX_BODY_BYTES. */
export const commentBodySchema = z.looseObject({ type: z.literal('doc') })
  .refine((body) => Buffer.byteLength(JSON.stringify(body)) <= MAX_BODY_BYTES, { message: 'The comment is too long' })
  .refine((body) => isEditorDocument(body), { message: 'The comment is not valid editor content' });
const sheetIdToken = z.string().regex(/^[rc][0-9A-Za-z]{1,12}$/);
/** Client-submitted spreadsheet range anchor: corners only (server derives rowIds, colIds, block_id, label per spec §4.1). */
export const sheetCommentAnchorSchema = z.object({
  kind: z.literal('sheet_range'),
  startRowId: sheetIdToken,
  endRowId: sheetIdToken,
  startColId: sheetIdToken,
  endColId: sheetIdToken,
}).strict();
export const textCommentAnchorSchema = z.object({
  from: z.string().max(4096).optional(),
  to: z.string().max(4096).optional(),
  quote: z.string().max(2000).optional(),
}).strict();
export const commentAnchorSchema = z.union([sheetCommentAnchorSchema, textCommentAnchorSchema]);
export const createCommentSchema = z.object({
  block_id: idSchema,
  anchor: commentAnchorSchema.optional(),
  body_json: commentBodySchema,
}).strict();
export const replySchema = z.object({ body_json: commentBodySchema }).strict();
export const updateCommentSchema = z.object({
  resolved: z.boolean().optional(),
  body_json: commentBodySchema.optional(),
}).strict().refine((body) => body.resolved !== undefined || body.body_json !== undefined, { message: 'Nothing to change' });

type Body = z.infer<typeof commentBodySchema>;
type Person = { id: string; name: string } | null;
export type CommentReplyView = { id: string; body_json: unknown; author: Person; agent: Person; created_at: Date; updated_at: Date };
export type CommentView = {
  id: string; block_id: string | null; anchor: DocumentCommentAnchor | null; body_json: unknown; author: Person; agent: Person;
  replies: CommentReplyView[]; resolved_at: Date | null; resolved_by: Person; orphaned: boolean; created_at: Date; updated_at: Date;
  /** For the writer alone: the agents they asked in this thread that cannot open the document now. */
  agents_cannot_open?: AgentThatCannotOpen[];
};

/** The body's plain text, mention tokens included (jsonToText writes a mention node as its token). */
function bodyText(body: Body): string {
  return jsonToText(body as Parameters<typeof jsonToText>[0]);
}

/** The caller's role, or the refusal: 404 when they can't open the document, 403 below `min`. */
async function requireRole(tx: Tx | typeof db, userId: string, orgId: string, documentId: string, min: DocRole): Promise<DocRole> {
  const role = await documentRoleFor(userId, orgId, documentId, tx);
  if (!role) throw notFound();
  if (!roleAtLeast(role, min)) throw cannotComment();
  return role;
}

/** For an agent's comment or reply: when `agentUserId` is a member's own agent, its owner must be able to comment there too. Asked first, so its answer does not depend on the agent's own right. */
async function requireOwnersRole(tx: Tx | typeof db, agentUserId: string, orgId: string, documentId: string): Promise<void> {
  const ownerId = await ownerOfPersonalAccount(tx, orgId, agentUserId);
  if (ownerId === null) throw notFound();
  if (ownerId) await requireRole(tx, ownerId, orgId, documentId, 'comment');
}

/** What that says before anything is written, or null. */
export async function ownerCommentRefusal(agentUserId: string, orgId: string, documentId: string): Promise<CommentRefusal | null> {
  try {
    await requireOwnersRole(db, agentUserId, orgId, documentId);
    return null;
  } catch (error) {
    if (error instanceof CommentRefusal) return error;
    throw error;
  }
}

type CommentAnchorInput = z.infer<typeof commentAnchorSchema>;

function isSheetRangeAnchorInput(
  anchor: CommentAnchorInput | DocumentCommentAnchor | null | undefined,
): anchor is { kind: 'sheet_range' } & SheetCommentCorners {
  return !!anchor && typeof anchor === 'object' && 'kind' in anchor && anchor.kind === 'sheet_range';
}

function isStoredSheetRangeAnchor(anchor: DocumentCommentAnchor | null | undefined): anchor is SheetCommentAnchor {
  return !!anchor && typeof anchor === 'object' && 'kind' in anchor && anchor.kind === 'sheet_range';
}

async function documentKindOf(orgId: string, documentId: string): Promise<'document' | 'spreadsheet' | null> {
  const [row] = await db.select({ kind: documents.kind }).from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.org_id, orgId), eq(documents.is_deleted, false))).limit(1);
  return row ? row.kind : null;
}

/**
 * Validates and normalizes the target block or spreadsheet cell/range.
 * For spreadsheets (spec §4.1), verifies all corners against the sheet's current rows and columns,
 * enforces the 500-row cap (`COMMENT_RANGE_TOO_LARGE`), and derives `rowIds`,
 * `colIds`, canonical `blockId`, and initial A1 `label` server-side.
 */
async function resolveBlockOrCellForWrite(
  orgId: string,
  documentId: string,
  blockId: string | null,
  anchor: CommentAnchorInput | null | undefined,
): Promise<{ blockId: string | null; anchor: DocumentCommentAnchor | null }> {
  const kind = await documentKindOf(orgId, documentId);
  if (!kind) throw notFound();
  if (kind === 'spreadsheet') {
    if (!sheetsEnabled()) throw notFound();
    const sheet = await readCurrentSheetAxes(orgId, documentId);
    if (!sheet) throw notFound();
    if (isSheetRangeAnchorInput(anchor)) {
      const built = buildSheetCommentAnchorFromCorners(sheet.rows, sheet.cols, {
        startRowId: anchor.startRowId,
        endRowId: anchor.endRowId,
        startColId: anchor.startColId,
        endColId: anchor.endColId,
      });
      if (!built.ok) {
        throw new CommentRefusal(400, built.code, built.message);
      }
      return { blockId: built.blockId, anchor: built.anchor };
    }
    if (anchor) {
      throw new CommentRefusal(400, 'INVALID_ANCHOR', 'Spreadsheet comments require a sheet_range anchor');
    }
    if (blockId !== null) {
      const parsed = parseCellKey(blockId);
      if (!parsed) {
        throw new CommentRefusal(400, 'CELL_NOT_FOUND', 'That cell is not in the spreadsheet');
      }
      const built = buildSheetCommentAnchorFromCorners(sheet.rows, sheet.cols, {
        startRowId: parsed.rowId,
        endRowId: parsed.rowId,
        startColId: parsed.colId,
        endColId: parsed.colId,
      });
      if (!built.ok) {
        throw new CommentRefusal(400, built.code, built.message);
      }
      return { blockId: built.blockId, anchor: built.anchor };
    }
    return { blockId: null, anchor: null };
  }
  if (isSheetRangeAnchorInput(anchor)) {
    throw new CommentRefusal(400, 'INVALID_ANCHOR', 'Document comments cannot use a sheet_range anchor');
  }
  if (blockId !== null) await requireBlock(orgId, documentId, blockId);
  return { blockId, anchor: (anchor as DocumentCommentAnchor | null | undefined) ?? null };
}

/** Refuses a block that isn't in the document now. */
async function requireBlock(orgId: string, documentId: string, blockId: string): Promise<void> {
  const blocks = await liveBlockIds(orgId, documentId);
  if (!blocks?.has(blockId)) throw new CommentRefusal(400, 'BLOCK_NOT_FOUND', 'That block is not in the document');
}

/** A live thread of the document, locked for the write, or the refusal. */
async function threadForWrite(tx: Tx, orgId: string, documentId: string, commentId: string) {
  const [thread] = await tx.select().from(documentComments).where(and(
    eq(documentComments.id, commentId), eq(documentComments.org_id, orgId), eq(documentComments.document_id, documentId),
    eq(documentComments.is_deleted, false),
  )).limit(1).for('update');
  if (!thread) throw commentNotFound();
  return thread;
}

// ---------------------------------------------------------------------------
// Reads

/**
 * The document's threads for `userId` (view or above), oldest first, each
 * with its live replies: `status` open (unresolved) or resolved, or both.
 * People are named as the people rule lets the caller see them, else null.
 */
export async function listComments(userId: string, orgId: string, documentId: string, status: 'open' | 'resolved' | null): Promise<CommentView[]> {
  const { threads, replies, visible } = await db.transaction(async (tx) => {
    await requireRole(tx, userId, orgId, documentId, 'view');
    const statusFilter = status === 'open'
      ? isNull(documentComments.resolved_at)
      : status === 'resolved'
        ? isNotNull(documentComments.resolved_at)
        : undefined;
    const shown = await tx.select().from(documentComments).where(and(
      eq(documentComments.org_id, orgId), eq(documentComments.document_id, documentId), eq(documentComments.is_deleted, false),
      statusFilter,
    )).orderBy(asc(documentComments.created_at), asc(documentComments.id));
    const replies = shown.length === 0 ? [] : await tx.select().from(documentCommentReplies).where(and(
      eq(documentCommentReplies.org_id, orgId), inArray(documentCommentReplies.comment_id, shown.map((thread) => thread.id)),
      eq(documentCommentReplies.is_deleted, false),
    )).orderBy(asc(documentCommentReplies.created_at), asc(documentCommentReplies.id));
    const visible = await visiblePersonIds(await peopleViewer(orgId, userId, tx), tx);
    return { threads: shown, replies, visible };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  const peopleIds = new Set<string>();
  for (const row of [...threads, ...replies]) {
    for (const id of [row.author_user_id, row.agent_user_id, 'resolved_by' in row ? row.resolved_by : null]) {
      if (id && canSeePerson(visible, id)) peopleIds.add(id);
    }
  }
  const names = new Map<string, string>();
  if (peopleIds.size > 0) {
    for (const person of await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, [...peopleIds]))) {
      names.set(person.id, person.name);
    }
  }
  const person = (id: string | null): Person => (id && names.has(id) ? { id, name: names.get(id)! } : null);
  const kind = await documentKindOf(orgId, documentId);
  if (kind === 'spreadsheet' && !sheetsEnabled()) throw notFound();
  const sheet = kind === 'spreadsheet' && threads.some((thread) => thread.block_id !== null || isStoredSheetRangeAnchor(thread.anchor))
    ? await readCurrentSheetAxes(orgId, documentId) : null;
  const blocks = kind !== 'spreadsheet' && threads.some((thread) => thread.block_id) ? await liveBlockIds(orgId, documentId) : null;
  const wordless = blocks ? await threadsWithoutTheirWords(orgId, documentId, threads.filter((thread) => thread.block_id && blocks.has(thread.block_id))) : null;
  const repliesOf = new Map<string, CommentReplyView[]>();
  const rawRepliesOf = new Map<string, typeof replies>();
  for (const reply of replies) {
    const list = repliesOf.get(reply.comment_id) ?? [];
    list.push({ id: reply.id, body_json: reply.body_json, author: person(reply.author_user_id), agent: person(reply.agent_user_id),
      created_at: reply.created_at, updated_at: reply.updated_at });
    repliesOf.set(reply.comment_id, list);
    const rawList = rawRepliesOf.get(reply.comment_id) ?? [];
    rawList.push(reply);
    rawRepliesOf.set(reply.comment_id, rawList);
  }
  // What the reader asked themselves, thread by thread.
  const asked = new Map(threads.filter((thread) => thread.resolved_at === null).map((thread) => [thread.id, [...new Set(
    [thread, ...(rawRepliesOf.get(thread.id) ?? [])]
      .filter((row) => row.author_user_id === userId && row.agent_user_id === null)
      .flatMap((row) => mentionedPeople(row.body_text)))]]));
  const cannotOpen = await agentsThatCannotOpen(orgId, userId, documentId, [...asked.values()].flat());
  return threads.map((thread) => {
    const unheard = (asked.get(thread.id) ?? []).flatMap((id) => cannotOpen.get(id) ?? []);
    let anchor: DocumentCommentAnchor | null = thread.anchor ?? null;
    let orphaned = false;
    if (kind === 'spreadsheet') {
      if (sheet && isStoredSheetRangeAnchor(anchor)) {
        const resolved = resolveSheetCommentAnchor(anchor, sheet.rows, sheet.cols);
        orphaned = resolved.orphaned;
        if (!resolved.orphaned) {
          anchor = { ...anchor, label: resolved.label };
        }
      } else if (thread.block_id !== null) {
        const parsed = parseCellKey(thread.block_id);
        orphaned = !sheet || !parsed || !sheet.rows.includes(parsed.rowId) || !sheet.cols.includes(parsed.colId);
      }
    } else {
      orphaned = thread.block_id !== null && (!(blocks?.has(thread.block_id) ?? false) || (wordless?.has(thread.id) ?? false));
    }
    return {
      id: thread.id, block_id: thread.block_id, anchor, body_json: thread.body_json,
      author: person(thread.author_user_id), agent: person(thread.agent_user_id), replies: repliesOf.get(thread.id) ?? [],
      resolved_at: thread.resolved_at, resolved_by: person(thread.resolved_by),
      orphaned,
      created_at: thread.created_at, updated_at: thread.updated_at,
      ...(unheard.length > 0 ? { agents_cannot_open: unheard } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// A person's writes

/**
 * A new thread by `userId` (comment or above) on a block that is in the
 * document now, or (MCP's document_comment without a block) on the whole
 * document. The role is checked before the block, so a document the caller
 * can't open is always 404.
 */
export async function createComment(userId: string, orgId: string, documentId: string,
  input: Omit<z.infer<typeof createCommentSchema>, 'block_id'> & { block_id: string | null },
  options: { requestKey?: string | null } = {}): Promise<{ id: string; agent_access_notice?: string }> {
  requireStorable(input);
  await requireRole(db, userId, orgId, documentId, 'comment');
  const resolvedTarget = await resolveBlockOrCellForWrite(orgId, documentId, input.block_id, input.anchor ?? null);
  const id = randomUUID();
  const text = bodyText(input.body_json);
  const notices = await db.transaction(async (tx) => {
    await requireRole(tx, userId, orgId, documentId, 'comment');
    await tx.insert(documentComments).values({
      id, org_id: orgId, document_id: documentId, block_id: resolvedTarget.blockId, anchor: resolvedTarget.anchor,
      body_json: input.body_json, body_text: text, author_user_id: userId, request_key: options.requestKey ?? null,
    });
    return queueCommentNoticesInTx(tx, { orgId, actorId: userId, documentId, commentId: id, replyId: null, text }, `comment:${id}`);
  });
  await tryCommentNotices(notices);
  let cannotOpen: string[] = [];
  if (notices?.mentioned.length) {
    const anchorMeta = extractDocumentCommentAnchorMetadata(resolvedTarget.blockId, resolvedTarget.anchor);
    cannotOpen = await tryDispatchMentionedAgentsOnDocumentComment({
      orgId,
      documentId,
      commentId: id,
      replyId: null,
      actorUserId: userId,
      text,
      blockId: resolvedTarget.blockId,
      anchorQuote: anchorMeta.anchorQuote,
      anchorPosition: anchorMeta.anchorPosition,
      mentionedUserIds: notices.mentioned,
    });
  }
  return { id, ...(await accessNoticeFor(orgId, userId, notices, cannotOpen)) };
}

/** A reply by `userId` (comment or above) in a live thread of the document. */
export async function replyToComment(
  userId: string, orgId: string, documentId: string, commentId: string, body: Body,
  options?: { replyId?: string; channelEventId?: string },
): Promise<{ id: string; agent_access_notice?: string }> {
  requireStorable(body);
  const id = options?.replyId ?? randomUUID();
  const text = bodyText(body);
  const { notices, thread } = await db.transaction(async (tx) => {
    await requireOwnersRole(tx, userId, orgId, documentId);
    await requireRole(tx, userId, orgId, documentId, 'comment');
    const thread = await threadForWrite(tx, orgId, documentId, commentId);
    if (options?.channelEventId) {
      const inserted = await tx.execute<{ id: string }>(sql`
        INSERT INTO document_comment_replies (id, org_id, comment_id, body_json, body_text, author_user_id)
        SELECT ${id}, ${orgId}, ${commentId}, ${JSON.stringify(body)}::jsonb, ${text}, ${userId}
        WHERE ${agentMayActOnEventSql(sql`${options.channelEventId}`)}
        RETURNING id`);
      if (inserted.rows.length === 0) {
        throw new CommentRefusal(403, 'DOCUMENT_ACCESS_REVOKED', ASKER_LOST_ACCESS_REASON);
      }
    } else {
      await tx.insert(documentCommentReplies).values({
        id, org_id: orgId, comment_id: commentId, body_json: body, body_text: text, author_user_id: userId,
      });
    }
    const notices = await queueCommentNoticesInTx(tx, { orgId, actorId: userId, documentId, commentId, replyId: id, text }, `reply:${id}`);
    return { notices, thread };
  });
  await tryCommentNotices(notices);
  const followed = notices?.mentioned.length ? null : await agentToFollow(orgId, userId, thread, id, text);
  let cannotOpen: string[] = [];
  if (notices?.mentioned.length || followed) {
    const anchorMeta = extractDocumentCommentAnchorMetadata(thread.block_id, thread.anchor);
    cannotOpen = await tryDispatchMentionedAgentsOnDocumentComment({
      orgId,
      documentId,
      commentId,
      replyId: id,
      actorUserId: userId,
      text,
      blockId: thread.block_id,
      anchorQuote: anchorMeta.anchorQuote,
      anchorPosition: anchorMeta.anchorPosition,
      mentionedUserIds: followed ? [followed] : notices!.mentioned,
      followed: followed !== null,
    });
  }
  return { id, ...(await accessNoticeFor(orgId, userId, notices, cannotOpen)) };
}

/** Resolves or reopens a thread (comment or above), and edits its body (its author only). */
export async function updateComment(userId: string, orgId: string, documentId: string, commentId: string,
  input: z.infer<typeof updateCommentSchema>): Promise<{ agent_access_notice?: string }> {
  requireStorable(input.body_json);
  const newText = input.body_json !== undefined ? bodyText(input.body_json) : null;
  const editResult = await db.transaction(async (tx) => {
    await requireRole(tx, userId, orgId, documentId, 'comment');
    const thread = await threadForWrite(tx, orgId, documentId, commentId);
    if (input.body_json !== undefined && thread.author_user_id !== userId) {
      throw new CommentRefusal(403, 'NOT_AUTHOR', 'Only the person who wrote this comment can edit it');
    }
    await tx.update(documentComments).set({
      ...(input.body_json !== undefined ? { body_json: input.body_json, body_text: newText! } : {}),
      ...(input.resolved === true && thread.resolved_at === null ? { resolved_at: new Date(), resolved_by: userId } : {}),
      ...(input.resolved === false ? { resolved_at: null, resolved_by: null } : {}),
      updated_at: new Date(),
    }).where(and(eq(documentComments.id, commentId), eq(documentComments.org_id, orgId)));
    // Fix round 1: an edited body tells the people it newly mentions (document_mention only, as creation does).
    if (newText === null) return { notices: null, blockId: thread.block_id, anchor: thread.anchor };
    const notices = await queueCommentNoticesInTx(tx, { orgId, actorId: userId, documentId, commentId, replyId: null, text: newText, previousText: thread.body_text },
      `edit:${commentId}:${randomUUID()}`);
    return { notices, blockId: thread.block_id, anchor: thread.anchor };
  });
  await tryCommentNotices(editResult.notices);
  if (newText !== null && editResult.notices?.mentioned.length) {
    const anchorMeta = extractDocumentCommentAnchorMetadata(editResult.blockId, editResult.anchor);
    const cannotOpen = await tryDispatchMentionedAgentsOnDocumentComment({
      orgId,
      documentId,
      commentId,
      replyId: null,
      actorUserId: userId,
      text: newText,
      blockId: editResult.blockId ?? null,
      anchorQuote: anchorMeta.anchorQuote,
      anchorPosition: anchorMeta.anchorPosition,
      mentionedUserIds: editResult.notices.mentioned,
    });
    return accessNoticeFor(orgId, userId, editResult.notices, cannotOpen);
  }
  return {};
}

/** Soft-deletes a thread: its author (who can still comment) or someone with full access. */
export async function deleteComment(userId: string, orgId: string, documentId: string, commentId: string): Promise<void> {
  const { closeStoppedAgentWorkInTx, finishStoppedAgentWork } = await import('./agent-stopped-work.js');
  const stopped = await db.transaction(async (tx) => {
    const role = await requireRole(tx, userId, orgId, documentId, 'comment');
    const thread = await threadForWrite(tx, orgId, documentId, commentId);
    if (thread.author_user_id !== userId && role !== 'full') {
      throw new CommentRefusal(403, 'NOT_AUTHOR', 'Only the person who wrote this comment, or someone with full access, can delete it');
    }
    await tx.update(documentComments).set({ is_deleted: true, updated_at: new Date() })
      .where(and(eq(documentComments.id, commentId), eq(documentComments.org_id, orgId)));
    return closeStoppedAgentWorkInTx(tx, { orgId, commentId });
  });
  await finishStoppedAgentWork(stopped);
}

// ---------------------------------------------------------------------------
// An agent's comment (comment_on_document)

/** A prepared agent comment: who it is from, and the thread to store with its action. */
export type PendingAgentComment = {
  commentId: string; documentId: string; blockId: string | null; authorUserId: string; agentUserId: string;
  anchor: DocumentCommentAnchor | null; bodyJson: Body; bodyText: string;
  /** The MCP request that made it (commentRequestKey), or null. */
  requestKey: string | null;
};

const agentCommentSchema = z.object({
  document_id: idSchema,
  block_id: idSchema.optional(),
  cell_ref: z.string().trim().min(2).max(20).optional(),
  range: z.string().trim().min(2).max(40).optional(),
  quote: z.string().max(2000).optional(),
  body_markdown: z.string().trim().min(1).max(20_000),
});

/** What an agent comment's action keeps (rule C4): references only. */
export function agentCommentActionParams(pending: Pick<PendingAgentComment, 'documentId' | 'blockId' | 'commentId'>): Record<string, string> {
  return { document_id: pending.documentId, ...(pending.blockId ? { block_id: pending.blockId } : {}), comment_id: pending.commentId };
}

/**
 * comment_on_document's call as a run keeps it (rule C4): the document and
 * block only, the text as its size.
 */
export function commentToolInputForStorage(input: unknown): Record<string, unknown> {
  const record = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const id = (key: string) => (typeof record[key] === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(record[key] as string) ? { [key]: record[key] } : {});
  const size = (key: string) => (typeof record[key] === 'string'
    ? { [key]: { content_omitted: true, content_bytes: Buffer.byteLength(record[key] as string) } } : {});
  return { ...id('document_id'), ...id('block_id'), ...id('cell_ref'), ...id('range'), ...id('comment_id'), ...size('body_markdown'), ...size('quote') };
}

// ---------------------------------------------------------------------------
// One MCP request, one thread (fix round 1)

/**
 * An MCP document_comment request's key, as document_edit's request keys are
 * made (mcpDocumentEditRequestKey): the workspace, the caller (`scope`: a
 * person, their client and their idempotency_key, or an employee and its
 * key), the document and the comment asked for (its block, quote and body).
 * Stored on the thread (document_comments.request_key, unique per
 * workspace), so a retry finds the thread it made, even when two calls race.
 * Null when the call isn't a valid comment.
 */
export function commentRequestKey(orgId: string, scope: readonly string[], input: unknown): string | null {
  const parsed = agentCommentSchema.safeParse(input);
  if (!parsed.success) return null;
  const call = parsed.data;
  const parts = [
    orgId, 'mcp', ...scope, call.document_id, call.block_id ?? '', call.quote ?? '', call.body_markdown,
    ...(call.cell_ref || call.range ? [call.cell_ref ?? '', call.range ?? ''] : []),
  ];
  return `document-comment:${createHash('sha256').update(parts.join('\u0000')).digest('hex')}`;
}

/** The thread a request made, by its key: references only. */
export async function commentByRequestKey(orgId: string, requestKey: string): Promise<{ id: string; document_id: string; action_id: string | null } | null> {
  const [row] = await db.select({ id: documentComments.id, document_id: documentComments.document_id, action_id: documentComments.action_id })
    .from(documentComments).where(and(eq(documentComments.org_id, orgId), eq(documentComments.request_key, requestKey))).limit(1);
  return row ?? null;
}

/** True for the unique violation of a second thread for one request (the two calls raced). */
export function isCommentRequestConflict(error: unknown): boolean {
  for (let current: any = error, depth = 0; current && depth < 4; current = current.cause, depth++) {
    if (current.code === '23505' && current.constraint === 'document_comments_org_request_key') return true;
  }
  return false;
}

/**
 * A person's own comment from MCP (document_comment, { document_id,
 * block_id?, quote?, body_markdown }): made now, as them, with their access.
 * `requestKey` (commentRequestKey) makes a retry return the thread the first
 * call made, `replayed`, with nothing written or sent again.
 */
export async function commentAsPerson(userId: string, orgId: string, params: unknown, requestKey: string): Promise<
  { id: string; document_id: string; replayed: boolean }
> {
  const parsed = agentCommentSchema.safeParse(params);
  if (!parsed.success) throw new CommentRefusal(400, 'VALIDATION_ERROR', 'A comment needs document_id and body_markdown; block_id and quote are optional');
  const { document_id: documentId, block_id: blockId, cell_ref: cellRef, range, quote, body_markdown: markdown } = parsed.data;
  const replay = async () => {
    const prior = await commentByRequestKey(orgId, requestKey);
    return prior ? { id: prior.id, document_id: prior.document_id, replayed: true } : null;
  };
  const first = await replay();
  if (first) return first;
  const bodyJson = markdownToJson(markdown) as Body;
  let targetBlockId: string | null = blockId ?? null;
  let targetAnchor: CommentAnchorInput | undefined = quote ? { quote } : undefined;
  if (cellRef || range) {
    await requireRole(db, userId, orgId, documentId, 'comment');
    const kind = await documentKindOf(orgId, documentId);
    if (!kind || (kind === 'spreadsheet' && !sheetsEnabled())) throw notFound();
    if (kind !== 'spreadsheet') {
      throw new CommentRefusal(400, 'INVALID_ANCHOR', 'cell_ref and range are only valid on spreadsheets');
    }
    const resolvedA1 = await resolveSheetCommentA1Target(orgId, documentId, range ?? cellRef!);
    if (!resolvedA1) throw new CommentRefusal(400, 'CELL_NOT_FOUND', 'That cell or range is not in the spreadsheet');
    targetBlockId = resolvedA1.blockId;
    targetAnchor = resolvedA1.anchor;
  }
  try {
    const created = await createComment(userId, orgId, documentId,
      { block_id: targetBlockId, ...(targetAnchor ? { anchor: targetAnchor } : {}), body_json: bodyJson }, { requestKey });
    return { id: created.id, document_id: documentId, replayed: false };
  } catch (error) {
    if (isCommentRequestConflict(error)) {
      const raced = await replay();
      if (raced) return raced;
    }
    throw error;
  }
}

/** The agent user and the author of an agent's comment: an employee's own user for both, or Defty for the person who asked. */
async function agentCommentPeople(executor: Pick<typeof db, 'select'>, orgId: string, askerId: string, agentEmployeeId: string | null) {
  if (agentEmployeeId) {
    const [employee] = await executor.select({ user_id: agentEmployees.user_id }).from(agentEmployees).where(and(
      eq(agentEmployees.id, agentEmployeeId), eq(agentEmployees.org_id, orgId), eq(agentEmployees.is_active, true),
    )).limit(1);
    if (!employee?.user_id) throw new CommentRefusal(403, 'AGENT_INACTIVE', 'This agent is not active');
    return { authorUserId: employee.user_id, agentUserId: employee.user_id };
  }
  const defty = await deftyUserId();
  if (!defty) throw new CommentRefusal(403, 'AGENT_INACTIVE', 'Defty is not available');
  return { authorUserId: askerId, agentUserId: defty };
}

/**
 * Checks an agent's comment_on_document call and makes its thread, not yet
 * stored: the author must be able to comment on the document (the asker for
 * Defty, the employee's own user for an employee), and a block named must be
 * in it. A refusal is a CommentRefusal.
 */
export async function preparePendingComment(i: {
  orgId: string; askerId: string; agentEmployeeId: string | null; params: unknown; executor?: Tx; requestKey?: string | null;
}): Promise<PendingAgentComment> {
  const parsed = agentCommentSchema.safeParse(i.params);
  if (!parsed.success) throw new CommentRefusal(400, 'VALIDATION_ERROR', 'A comment needs document_id and body_markdown; block_id and quote are optional');
  const { document_id: documentId, block_id: blockId, cell_ref: cellRef, range, quote, body_markdown: markdown } = parsed.data;
  requireStorable(parsed.data);
  const executor = i.executor ?? db;
  const people = await agentCommentPeople(executor, i.orgId, i.askerId, i.agentEmployeeId);
  const role = await documentRoleFor(people.authorUserId, i.orgId, documentId, executor);
  if (!role) throw notFound();
  if (!roleAtLeast(role, 'comment')) throw cannotComment();
  let targetBlockId: string | null = blockId ?? null;
  let targetAnchor: CommentAnchorInput | null = quote ? { quote } : null;
  if (cellRef || range) {
    const kind = await documentKindOf(i.orgId, documentId);
    if (!kind || (kind === 'spreadsheet' && !sheetsEnabled())) throw notFound();
    if (kind !== 'spreadsheet') {
      throw new CommentRefusal(400, 'INVALID_ANCHOR', 'cell_ref and range are only valid on spreadsheets');
    }
    const resolvedA1 = await resolveSheetCommentA1Target(i.orgId, documentId, range ?? cellRef!);
    if (!resolvedA1) throw new CommentRefusal(400, 'CELL_NOT_FOUND', 'That cell or range is not in the spreadsheet');
    targetBlockId = resolvedA1.blockId;
    targetAnchor = resolvedA1.anchor;
  }
  const resolved = await resolveBlockOrCellForWrite(i.orgId, documentId, targetBlockId, targetAnchor);
  const bodyJson = markdownToJson(markdown) as Body;
  return {
    commentId: randomUUID(), documentId, blockId: resolved.blockId, ...people,
    anchor: resolved.anchor, bodyJson, bodyText: bodyText(bodyJson), requestKey: i.requestKey ?? null,
  };
}

/** Stores a prepared agent comment with its action `actionId`, hidden until the action runs. */
export async function storePendingCommentInTx(tx: Tx, orgId: string, actionId: string, pending: PendingAgentComment): Promise<void> {
  await tx.insert(documentComments).values({
    id: pending.commentId, org_id: orgId, document_id: pending.documentId, block_id: pending.blockId, anchor: pending.anchor,
    body_json: pending.bodyJson, body_text: pending.bodyText, author_user_id: pending.authorUserId, agent_user_id: pending.agentUserId,
    action_id: actionId, request_key: pending.requestKey, is_deleted: true,
  });
}

/** What the person who asked reads of an agent's pending comment before approving it. */
export type PendingCommentPreview = {
  document: { id: string; title: string };
  block_id: string | null;
  quote: string | null;
  body_json: unknown;
};

/**
 * An agent's pending comment as the approval card shows it (6b final review
 * I1), or null. Only for the action's reviewer, as actionReviewerSql picks
 * them (the owner's ruling of 13 Nov: only the person who asked reviews an
 * agent action, and an owner or admin only as the fallback, when the asker
 * is not an active human member: an employee's own comment, say; owner
 * review (e)), only while the action is pending, and only while the reader
 * can open the document now (F3): anyone else gets nothing, not even its
 * title. The words are read from the hidden thread stored with the action
 * (storePendingCommentInTx); nothing is written, so they stay out of the
 * action and the run (rule C4).
 */
export async function pendingCommentPreview(userId: string, orgId: string, actionId: string): Promise<PendingCommentPreview | null> {
  const [action] = await db.select({ params: agentActions.params }).from(agentActions).where(and(
    eq(agentActions.id, actionId), eq(agentActions.org_id, orgId), eq(agentActions.action, COMMENT_ON_DOCUMENT_ACTION),
    eq(agentActions.approval_status, 'pending'), actionReviewerSql(sql`${userId}`),
  )).limit(1);
  const params = action?.params && typeof action.params === 'object' && !Array.isArray(action.params) ? action.params as Record<string, unknown> : null;
  const commentId = typeof params?.comment_id === 'string' ? params.comment_id : null;
  if (!commentId) return null;
  const [thread] = await db.select({
    document_id: documentComments.document_id, block_id: documentComments.block_id, anchor: documentComments.anchor, body_json: documentComments.body_json,
  }).from(documentComments).where(and(
    eq(documentComments.id, commentId), eq(documentComments.org_id, orgId), eq(documentComments.action_id, actionId),
    eq(documentComments.is_deleted, true),
  )).limit(1);
  if (!thread || thread.document_id !== params?.document_id) return null;
  if (!(await documentRoleFor(userId, orgId, thread.document_id))) return null;
  const [document] = await db.select({ title: documents.title }).from(documents).where(and(
    eq(documents.id, thread.document_id), eq(documents.org_id, orgId), eq(documents.is_deleted, false),
  )).limit(1);
  if (!document) return null;
  const quote = thread.anchor && 'quote' in thread.anchor && typeof thread.anchor.quote === 'string' && thread.anchor.quote.trim()
    ? thread.anchor.quote
    : null;
  return {
    document: { id: thread.document_id, title: document.title.trim() || 'Untitled' },
    block_id: thread.block_id,
    quote,
    body_json: thread.body_json,
  };
}

/** The empty values a cleared comment keeps: an empty document and an empty string. */
const CLEARED_BODY = { type: 'doc', content: [] };

/**
 * Clears the text of the hidden comment stored with the action `actionId`
 * (owner review (e)): on a rejection, and on an approval that failed for
 * good. The row stays, deleted, with an empty body, as a rejected document
 * draft keeps no text (scrubDocumentDraftItems). A published thread is never
 * touched.
 */
export async function clearPendingCommentInTx(executor: Pick<typeof db, 'update'>, orgId: string, actionId: string): Promise<void> {
  await executor.update(documentComments).set({ body_json: CLEARED_BODY, body_text: '', updated_at: new Date() })
    .where(and(eq(documentComments.org_id, orgId), eq(documentComments.action_id, actionId), eq(documentComments.is_deleted, true)));
}

/** Bulk sibling of `clearPendingCommentInTx` for closing many hidden proposed comments in one statement. */
export async function clearPendingCommentsInTx(
  executor: Pick<typeof db, 'update'>,
  orgId: string,
  actionIds: readonly string[],
): Promise<void> {
  if (actionIds.length === 0) return;
  await executor.update(documentComments).set({ body_json: CLEARED_BODY, body_text: '', updated_at: new Date() })
    .where(and(eq(documentComments.org_id, orgId), inArray(documentComments.action_id, [...actionIds]), eq(documentComments.is_deleted, true)));
}

/**
 * True when the action's comment sits on a spreadsheet while spreadsheets are
 * switched off. That isn't a refusal of the comment: an approval answers
 * NOT_FOUND before anything is claimed, written or cleared, so the comment
 * stays pending with its text and can be approved once they are on again.
 * No query while they are on.
 */
export async function commentWaitsForSpreadsheets(orgId: string, actionId: string, executor: Pick<typeof db, 'select'> = db): Promise<boolean> {
  if (sheetsEnabled()) return false;
  const [row] = await executor.select({ kind: documents.kind }).from(documentComments)
    .innerJoin(documents, and(eq(documents.id, documentComments.document_id), eq(documents.org_id, documentComments.org_id)))
    .where(and(eq(documentComments.org_id, orgId), eq(documentComments.action_id, actionId))).limit(1);
  return row?.kind === 'spreadsheet';
}

/**
 * After a member's own agent was refused when its approved proposal ran: true
 * when that ends a comment's proposal, as the refusals of publishAgentComment
 * do. The hidden comment then keeps no text.
 */
export async function endRefusedComment(orgId: string, actionId: string, action: string): Promise<boolean> {
  if (action !== COMMENT_ON_DOCUMENT_ACTION || await commentWaitsForSpreadsheets(orgId, actionId)) return false;
  await clearPendingCommentInTx(db, orgId, actionId);
  return true;
}

/** Of an agent's comment that nobody approved, on a document a guest was given at that moment. A new request waits for a person. */
export const GUEST_READS_COMMENT_COPY = 'A guest can open this document now, so a person must approve the comment first. Send it again with a new idempotency_key.';

/** publishAgentComment's answer while commentWaitsForSpreadsheets: not final, so the approval reopens and nothing is cleared. */
const SPREADSHEETS_OFF_COMMENT = { success: false as const, result: { retryable: true as const }, error: 'Document not found' };

/**
 * comment_on_document's executor (lib/agent-actions.ts): shows the action's
 * thread, when its author can still comment on the document (for a member's
 * own agent its owner too), and records
 * the action with references only, queueing its notices in the same
 * transaction. Then tells the people it reaches. A refusal (the thread or
 * the document gone, or the author without comment access) is final (owner
 * review (e)): the result says `terminal_refusal`, so the approval settles as
 * failed instead of reopening, and the hidden comment's text is cleared. So is
 * one for a comment nobody approved that a guest would read.
 * Spreadsheets being switched off is not such a refusal: it is asked first,
 * before any write, and leaves the comment as it was (commentWaitsForSpreadsheets).
 */
export async function publishAgentComment(i: { orgId: string; actionId: string; params: Record<string, any> }): Promise<
  { success: true; result: { document_id: string; comment_id: string; url: string } }
  | { success: false; result: { terminal_refusal: true }; error: string }
  | typeof SPREADSHEETS_OFF_COMMENT
> {
  const commentId = typeof i.params.comment_id === 'string' ? i.params.comment_id : null;
  if (!commentId) return { success: false, result: { terminal_refusal: true }, error: 'The comment is no longer available' };
  try {
    const published = await db.transaction(async (tx) => {
      const [thread] = await tx.select().from(documentComments).where(and(
        eq(documentComments.id, commentId), eq(documentComments.org_id, i.orgId), eq(documentComments.action_id, i.actionId),
      )).limit(1).for('update');
      if (!thread) throw commentNotFound();
      if (!thread.is_deleted) return thread;
      // A comment whose text was cleared (clearPendingCommentInTx) is never shown: an agent's comment is never empty.
      if (thread.body_text === '') throw commentNotFound();
      // Before the role, which reads as none for a spreadsheet while spreadsheets are off, and before any write.
      if (await commentWaitsForSpreadsheets(i.orgId, i.actionId, tx)) return 'spreadsheets_off' as const;
      await requireOwnersRole(tx, thread.author_user_id, i.orgId, thread.document_id);
      const role = await documentRoleFor(thread.author_user_id, i.orgId, thread.document_id, tx);
      if (!role) throw notFound();
      if (!roleAtLeast(role, 'comment')) throw cannotComment();
      const [live] = await tx.select({ id: documents.id }).from(documents).where(and(
        eq(documents.id, thread.document_id), eq(documents.org_id, i.orgId), eq(documents.is_deleted, false),
      )).limit(1);
      if (!live) throw notFound();
      // Nobody approved it, and since it was let through a guest was given the document.
      const [{ approvedBy } = { approvedBy: null }] = await tx.select({ approvedBy: agentActions.approved_by_user_id }).from(agentActions)
        .where(and(eq(agentActions.id, i.actionId), eq(agentActions.org_id, i.orgId))).limit(1);
      if (!approvedBy && await guestCanOpenDocument(i.orgId, thread.document_id, tx)) {
        throw new CommentRefusal(403, 'APPROVAL_NEEDED', GUEST_READS_COMMENT_COPY);
      }
      const [shown] = await tx.update(documentComments).set({ is_deleted: false, created_at: new Date(), updated_at: new Date() })
        .where(and(
          eq(documentComments.id, commentId),
          eq(documentComments.org_id, i.orgId),
          sql`EXISTS (SELECT 1 FROM agent_actions comment_action
            WHERE comment_action.id = ${i.actionId} AND comment_action.org_id = ${i.orgId}
              AND ${actionAskerAuthoritySql('comment_action')})`,
        ))
        .returning({ id: documentComments.id });
      if (!shown) throw new CommentRefusal(403, 'DOCUMENT_ACCESS_REVOKED', ASKER_LOST_ACCESS_REASON);
      const result = { document_id: thread.document_id, comment_id: commentId, url: `/d/${thread.document_id}` };
      await tx.update(agentActions).set({ result, after_state: { document_id: thread.document_id, comment_id: commentId }, executed_at: new Date() })
        .where(and(eq(agentActions.id, i.actionId), eq(agentActions.org_id, i.orgId)));
      const notices = await queueCommentNoticesInTx(tx, {
        orgId: i.orgId, actorId: thread.author_user_id, documentId: thread.document_id, commentId, replyId: null, text: thread.body_text,
      }, `comment:${commentId}`);
      return { ...thread, notices };
    });
    if (published === 'spreadsheets_off') return SPREADSHEETS_OFF_COMMENT;
    if ('notices' in published) await tryCommentNotices(published.notices);
    return { success: true, result: { document_id: published.document_id, comment_id: commentId, url: `/d/${published.document_id}` } };
  } catch (error) {
    if (!(error instanceof CommentRefusal)) throw error;
    await db.transaction(async (tx) => {
      await clearPendingCommentInTx(tx, i.orgId, i.actionId);
      // An approval writes its own outcome. One that ran by itself has nobody else to write it, and a retry reads it here.
      await tx.update(agentActions).set({ error: error.message }).where(and(
        eq(agentActions.id, i.actionId), eq(agentActions.org_id, i.orgId), eq(agentActions.approval_status, 'approved'),
        isNull(agentActions.approved_by_user_id), isNull(agentActions.executed_at),
      ));
    });
    return { success: false, result: { terminal_refusal: true }, error: error.message };
  }
}

// ---------------------------------------------------------------------------
// Who is told

/** The person ids @-mentioned in `text`; none when it holds more mentions than allowed. */
function mentionedPeople(text: string): string[] {
  try {
    return [...new Set(extractNativeMentions(text).filter((ref) => ref.resource_type === 'person').map((ref) => ref.resource_id))];
  } catch (error) {
    if (error instanceof NativeMentionLimitError) return [];
    throw error;
  }
}

/** True when `userId` is an active human member of `orgId` who can open the document now, read on `tx`. */
async function canBeToldInTx(tx: Tx, orgId: string, documentId: string, userId: string): Promise<boolean> {
  const [human] = await tx.select({ id: users.id }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)))
    .where(and(eq(users.id, userId), eq(users.kind, 'human'))).limit(1);
  return Boolean(human) && Boolean(await documentRoleFor(userId, orgId, documentId, tx));
}

/**
 * In the write's transaction: who a comment, reply or edit tells (the header),
 * by id, and the job that tells them, queued once per `key`. Null when it
 * tells nobody. `document_mention` goes to the people the text mentions (an
 * edit: those it newly mentions); a guest's mention counts only for people
 * the guest can see (G1 fix round 1), filtered before the thread's people,
 * so a hidden person in the thread still gets their document_comment.
 * `document_comment` goes to the thread's author, everyone who replied and
 * the document's creator (none for an edit). Never the actor; someone
 * mentioned is told once, by the mention.
 */
async function queueCommentNoticesInTx(tx: Tx, i: {
  orgId: string; actorId: string; documentId: string; commentId: string; replyId: string | null; text: string;
  /** An edit's body before it: only the people newly mentioned are told, and nobody by document_comment. */
  previousText?: string;
}, key: string): Promise<CommentNoticeJob | null> {
  const edit = i.previousText !== undefined;
  const before = edit ? new Set(mentionedPeople(i.previousText!)) : new Set<string>();
  const visible = await visiblePersonIds(await peopleViewer(i.orgId, i.actorId, tx), tx);
  const mentioned = mentionedPeople(i.text).filter((id) => id !== i.actorId && !before.has(id) && canSeePerson(visible, id))
    .slice(0, MAX_RECIPIENTS);
  let commenters: string[] = [];
  if (!edit) {
    const [document] = await tx.select({ created_by: documents.created_by }).from(documents)
      .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId))).limit(1);
    const [thread] = await tx.select({ author: documentComments.author_user_id }).from(documentComments)
      .where(and(eq(documentComments.id, i.commentId), eq(documentComments.org_id, i.orgId))).limit(1);
    const repliers = await tx.select({ author: documentCommentReplies.author_user_id }).from(documentCommentReplies).where(and(
      eq(documentCommentReplies.org_id, i.orgId), eq(documentCommentReplies.comment_id, i.commentId), eq(documentCommentReplies.is_deleted, false),
    ));
    commenters = [...new Set([thread?.author, ...repliers.map((row) => row.author), document?.created_by]
      .filter((id): id is string => typeof id === 'string' && id !== i.actorId && !mentioned.includes(id)))].slice(0, MAX_RECIPIENTS);
  }
  if (mentioned.length === 0 && commenters.length === 0) return null;
  const job: CommentNoticeJob = {
    kind: 'comment', orgId: i.orgId, documentId: i.documentId, commentId: i.commentId, replyId: i.replyId, actorId: i.actorId, mentioned, commenters,
  };
  await enqueueDocumentNoticeInTx(tx, job, key);
  return job;
}

/** After the commit: the notices tried once at once; whatever this leaves undone, the queued job does. Never throws. */
async function tryCommentNotices(job: CommentNoticeJob | null): Promise<void> {
  if (!job) return;
  try {
    await deliverCommentNotices(job);
  } catch {
    console.error('[document-comments] a comment\'s notices are left to their queued job');
  }
}

/** For the writer alone: the agents their comment mentions that they may not use, and those asked that cannot open the document. */
async function accessNoticeFor(
  orgId: string, writerId: string, notices: CommentNoticeJob | null, cannotOpen: readonly string[],
): Promise<{ agent_access_notice?: string }> {
  const notice = await agentAccessNotice(orgId, writerId, notices?.mentioned ?? [], cannotOpen);
  return notice ? { agent_access_notice: notice } : {};
}

/** The agent a reply without a mention continues with (employee-thread-follow.ts), or null. Never throws. */
async function agentToFollow(
  orgId: string, actorId: string, thread: typeof documentComments.$inferSelect, replyId: string, text: string,
): Promise<string | null> {
  try {
    const replies = await db.select({
      agent_user_id: documentCommentReplies.agent_user_id, author_user_id: documentCommentReplies.author_user_id,
      body_text: documentCommentReplies.body_text, created_at: documentCommentReplies.created_at,
    }).from(documentCommentReplies).where(and(
      eq(documentCommentReplies.org_id, orgId), eq(documentCommentReplies.comment_id, thread.id),
      eq(documentCommentReplies.is_deleted, false), ne(documentCommentReplies.id, replyId),
    )).orderBy(desc(documentCommentReplies.created_at), desc(documentCommentReplies.id)).limit(THREAD_TURN_LIMIT);
    if (replies.length < THREAD_TURN_LIMIT) replies.push(thread);
    return await commentFollowUserId({ orgId, actorUserId: actorId, text,
      earlier: replies.reverse().map((comment) => ({ userId: comment.agent_user_id ?? comment.author_user_id, text: comment.body_text, createdAt: comment.created_at })) });
  } catch {
    console.error('[document-comments] could not tell whether a reply continues with an agent');
    return null;
  }
}

/**
 * After the commit: dispatch Agent Channel events for any active agents mentioned in a human comment/reply. Says which
 * of them (user ids) were not told because they cannot open the document. Never throws.
 */
async function tryDispatchMentionedAgentsOnDocumentComment(
  params: DispatchMentionedAgentsOnDocumentCommentParams,
): Promise<string[]> {
  try {
    const { skipped } = await dispatchMentionedAgentsOnDocumentComment(params);
    return skipped.filter((agent) => agent.reason === 'no_document_access').map((agent) => agent.userId);
  } catch {
    console.error('[document-comments] failed to dispatch mentioned agent channel events');
    return [];
  }
}

/**
 * The comment notices of `job` (the header; the `document-notice` job runs
 * this): each recipient's notice in its own transaction, at most once per
 * recipient, type and source (the thread, or the reply), whoever runs it and
 * however often. Nothing is sent once the document, the thread or the reply
 * is gone. Each recipient is checked again as their notice is written, on
 * that notice's transaction under its lock: an active human member who can
 * open the document now, and, for a mention, someone the actor can see now
 * (G1; owner review fix round 1). Titles are read now and name the
 * document, never the comment's text. Throws on a failure, so the job runs
 * again.
 */
export async function deliverCommentNotices(job: CommentNoticeJob): Promise<void> {
  const [document] = await db.select({ title: documents.title }).from(documents)
    .where(and(eq(documents.id, job.documentId), eq(documents.org_id, job.orgId), eq(documents.is_deleted, false))).limit(1);
  if (!document) return;
  const [thread] = await db.select({ id: documentComments.id }).from(documentComments).where(and(
    eq(documentComments.id, job.commentId), eq(documentComments.org_id, job.orgId), eq(documentComments.document_id, job.documentId),
    eq(documentComments.is_deleted, false),
  )).limit(1);
  if (!thread) return;
  if (job.replyId) {
    const [reply] = await db.select({ id: documentCommentReplies.id }).from(documentCommentReplies).where(and(
      eq(documentCommentReplies.id, job.replyId), eq(documentCommentReplies.org_id, job.orgId), eq(documentCommentReplies.comment_id, job.commentId),
      eq(documentCommentReplies.is_deleted, false),
    )).limit(1);
    if (!reply) return;
  }
  // Narrows the candidates only: each mention is checked again as it is written (below).
  const visible = await visiblePersonIds(await peopleViewer(job.orgId, job.actorId));
  const title = document.title.trim() || 'Untitled';
  // The mention's title names who (168 M1), as a document body's does (native-mentions.ts): the actor's name
  // only to a recipient who can see them now, anyone else reads "A collaborator".
  const [actor] = await db.select({ name: users.name }).from(users).where(eq(users.id, job.actorId)).limit(1);
  const metadata = { document_id: job.documentId, comment_id: job.commentId, ...(job.replyId ? { reply_id: job.replyId } : {}) };
  const link = `/d/${job.documentId}?comment=${job.commentId}`;
  const recipients: Array<[string, 'document_mention' | 'document_comment']> = [
    ...job.mentioned.filter((id) => canSeePerson(visible, id)).map((id): [string, 'document_mention'] => [id, 'document_mention']),
    ...job.commenters.map((id): [string, 'document_comment'] => [id, 'document_comment']),
  ];
  await deliverNotices(recipients.filter(([id]) => id !== job.actorId), ([userId, type]) => writeNoticeOnce(
    `document-comment-notice:${job.orgId}:${job.replyId ?? job.commentId}:${type}:${userId}`,
    async (tx) => {
      const [stored] = await tx.select().from(notifications).where(and(
        eq(notifications.org_id, job.orgId), eq(notifications.user_id, userId), sql`${notifications.type}::text = ${type}`,
        sql`${notifications.metadata}->>'comment_id' = ${job.commentId}`,
        job.replyId ? sql`${notifications.metadata}->>'reply_id' = ${job.replyId}` : sql`${notifications.metadata}->>'reply_id' IS NULL`,
      )).limit(1);
      return stored ?? null;
    },
    async (tx) => {
      if (!(await canBeToldInTx(tx, job.orgId, job.documentId, userId))) return null;
      // Fix round 1: the people rule again, on this notice's own transaction under its lock. The list above only
      // narrows the candidates; a person the actor stopped seeing while this delivery waited is told nothing.
      if (type === 'document_mention' && !canSeePerson(await visiblePersonIds(await peopleViewer(job.orgId, job.actorId, tx), tx), userId)) {
        return null;
      }
      const who = type === 'document_mention'
        && canSeePerson(await visiblePersonIds(await peopleViewer(job.orgId, userId, tx), tx), job.actorId)
        ? (actor?.name?.trim() || 'Someone') : 'A collaborator';
      return createNotificationIfAllowed({
        org_id: job.orgId, user_id: userId, type: asStoredNotificationType(type), link, metadata,
        title: type === 'document_mention' ? `${who} mentioned you in a comment on ${title}` : `New comment on ${title}`,
        body: 'Open the document to read it.',
      }, {}, tx);
    },
  ));
}
