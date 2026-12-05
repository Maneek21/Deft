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
// example) is still listed, marked `orphaned`; the blocks are read from the
// current state, live edits included.
//
// Who is told (after commit, never inside the write):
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
import { and, asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { agentActions, agentEmployees, orgMembers, users } from '@deft/db/schema';
import { documentCommentReplies, documentComments, documents, type DocumentCommentAnchor } from '@deft/db/documents';
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';
import { getDocumentSchema, jsonToText, markdownToJson } from '@deft/doc-schema';
import { db } from './db.js';
import { documentRoleFor, roleAtLeast, type DocRole } from './document-access.js';
import { liveDocumentState } from './agent-document-write-tools.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { asStoredNotificationType } from './notification-types.js';
import { peopleViewer, visiblePersonIds } from './people-visibility.js';
import { canSeePerson } from './people-visibility-sql.js';
import { deftyUserId } from './legacy-notes.js';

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
export const commentAnchorSchema = z.object({
  from: z.string().max(4096).optional(),
  to: z.string().max(4096).optional(),
  quote: z.string().max(2000).optional(),
}).strict();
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

/** The document's top-level block ids now, live edits included; null when it can't be read. */
async function currentBlockIds(orgId: string, documentId: string): Promise<Set<string> | null> {
  const state = await liveDocumentState(orgId, documentId);
  return state ? new Set(state.blockIds) : null;
}

/** Refuses a block that isn't in the document now. */
async function requireBlock(orgId: string, documentId: string, blockId: string): Promise<void> {
  const blocks = await currentBlockIds(orgId, documentId);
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
    const threads = await tx.select().from(documentComments).where(and(
      eq(documentComments.org_id, orgId), eq(documentComments.document_id, documentId), eq(documentComments.is_deleted, false),
    )).orderBy(asc(documentComments.created_at), asc(documentComments.id));
    const shown = threads.filter((thread) => status === null || (status === 'open') === (thread.resolved_at === null));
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
  const blocks = threads.some((thread) => thread.block_id) ? await currentBlockIds(orgId, documentId) : null;
  const repliesOf = new Map<string, CommentReplyView[]>();
  for (const reply of replies) {
    const list = repliesOf.get(reply.comment_id) ?? [];
    list.push({ id: reply.id, body_json: reply.body_json, author: person(reply.author_user_id), agent: person(reply.agent_user_id),
      created_at: reply.created_at, updated_at: reply.updated_at });
    repliesOf.set(reply.comment_id, list);
  }
  return threads.map((thread) => ({
    id: thread.id, block_id: thread.block_id, anchor: thread.anchor ?? null, body_json: thread.body_json,
    author: person(thread.author_user_id), agent: person(thread.agent_user_id), replies: repliesOf.get(thread.id) ?? [],
    resolved_at: thread.resolved_at, resolved_by: person(thread.resolved_by),
    orphaned: thread.block_id !== null && !(blocks?.has(thread.block_id) ?? false),
    created_at: thread.created_at, updated_at: thread.updated_at,
  }));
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
  options: { requestKey?: string | null } = {}): Promise<{ id: string }> {
  await requireRole(db, userId, orgId, documentId, 'comment');
  if (input.block_id !== null) await requireBlock(orgId, documentId, input.block_id);
  const id = randomUUID();
  const text = bodyText(input.body_json);
  await db.transaction(async (tx) => {
    await requireRole(tx, userId, orgId, documentId, 'comment');
    await tx.insert(documentComments).values({
      id, org_id: orgId, document_id: documentId, block_id: input.block_id, anchor: input.anchor ?? null,
      body_json: input.body_json, body_text: text, author_user_id: userId, request_key: options.requestKey ?? null,
    });
  });
  await tellAboutComment({ orgId, actorId: userId, documentId, commentId: id, text });
  return { id };
}

/** A reply by `userId` (comment or above) in a live thread of the document. */
export async function replyToComment(userId: string, orgId: string, documentId: string, commentId: string, body: Body): Promise<{ id: string }> {
  const id = randomUUID();
  const text = bodyText(body);
  await db.transaction(async (tx) => {
    await requireRole(tx, userId, orgId, documentId, 'comment');
    await threadForWrite(tx, orgId, documentId, commentId);
    await tx.insert(documentCommentReplies).values({
      id, org_id: orgId, comment_id: commentId, body_json: body, body_text: text, author_user_id: userId,
    });
  });
  await tellAboutComment({ orgId, actorId: userId, documentId, commentId, replyId: id, text });
  return { id };
}

/** Resolves or reopens a thread (comment or above), and edits its body (its author only). */
export async function updateComment(userId: string, orgId: string, documentId: string, commentId: string,
  input: z.infer<typeof updateCommentSchema>): Promise<void> {
  const newText = input.body_json !== undefined ? bodyText(input.body_json) : null;
  const previousText = await db.transaction(async (tx) => {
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
    return thread.body_text;
  });
  // Fix round 1: an edited body tells the people it newly mentions (document_mention only, as creation does).
  if (newText !== null) await tellAboutComment({ orgId, actorId: userId, documentId, commentId, text: newText, previousText });
}

/** Soft-deletes a thread: its author (who can still comment) or someone with full access. */
export async function deleteComment(userId: string, orgId: string, documentId: string, commentId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const role = await requireRole(tx, userId, orgId, documentId, 'comment');
    const thread = await threadForWrite(tx, orgId, documentId, commentId);
    if (thread.author_user_id !== userId && role !== 'full') {
      throw new CommentRefusal(403, 'NOT_AUTHOR', 'Only the person who wrote this comment, or someone with full access, can delete it');
    }
    await tx.update(documentComments).set({ is_deleted: true, updated_at: new Date() })
      .where(and(eq(documentComments.id, commentId), eq(documentComments.org_id, orgId)));
  });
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
  return { ...id('document_id'), ...id('block_id'), ...id('comment_id'), ...size('body_markdown'), ...size('quote') };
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
  const parts = [orgId, 'mcp', ...scope, call.document_id, call.block_id ?? '', call.quote ?? '', call.body_markdown];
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
  const { document_id: documentId, block_id: blockId, quote, body_markdown: markdown } = parsed.data;
  const replay = async () => {
    const prior = await commentByRequestKey(orgId, requestKey);
    return prior ? { id: prior.id, document_id: prior.document_id, replayed: true } : null;
  };
  const first = await replay();
  if (first) return first;
  const bodyJson = markdownToJson(markdown) as Body;
  try {
    const created = await createComment(userId, orgId, documentId,
      { block_id: blockId ?? null, ...(quote ? { anchor: { quote } } : {}), body_json: bodyJson }, { requestKey });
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
  const { document_id: documentId, block_id: blockId, quote, body_markdown: markdown } = parsed.data;
  const executor = i.executor ?? db;
  const people = await agentCommentPeople(executor, i.orgId, i.askerId, i.agentEmployeeId);
  const role = await documentRoleFor(people.authorUserId, i.orgId, documentId, executor);
  if (!role) throw notFound();
  if (!roleAtLeast(role, 'comment')) throw cannotComment();
  if (blockId) await requireBlock(i.orgId, documentId, blockId);
  const bodyJson = markdownToJson(markdown) as Body;
  return {
    commentId: randomUUID(), documentId, blockId: blockId ?? null, ...people,
    anchor: quote ? { quote } : null, bodyJson, bodyText: bodyText(bodyJson), requestKey: i.requestKey ?? null,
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
 * I1), or null. Only for the person who asked (agent_actions.user_id, the
 * owner's ruling of 13 Nov: only the requester reviews an agent action; an
 * admin who reviews as the fallback sees no content), only while the action
 * is pending, and only while they can open the document now (F3): someone
 * who can't gets nothing, not even its title. The words are read from the
 * hidden thread stored with the action (storePendingCommentInTx); nothing is
 * written, so they stay out of the action and the run (rule C4).
 */
export async function pendingCommentPreview(userId: string, orgId: string, actionId: string): Promise<PendingCommentPreview | null> {
  const [action] = await db.select({ params: agentActions.params }).from(agentActions).where(and(
    eq(agentActions.id, actionId), eq(agentActions.org_id, orgId), eq(agentActions.action, COMMENT_ON_DOCUMENT_ACTION),
    eq(agentActions.approval_status, 'pending'), eq(agentActions.user_id, userId),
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
  return {
    document: { id: thread.document_id, title: document.title.trim() || 'Untitled' },
    block_id: thread.block_id,
    quote: typeof thread.anchor?.quote === 'string' && thread.anchor.quote.trim() ? thread.anchor.quote : null,
    body_json: thread.body_json,
  };
}

/**
 * comment_on_document's executor (lib/agent-actions.ts): shows the action's
 * thread, when its author can still comment on the document, and records
 * the action with references only. Then tells the people it reaches.
 */
export async function publishAgentComment(i: { orgId: string; actionId: string; params: Record<string, any> }): Promise<
  { success: true; result: { document_id: string; comment_id: string; url: string } } | { success: false; result: null; error: string }
> {
  const commentId = typeof i.params.comment_id === 'string' ? i.params.comment_id : null;
  if (!commentId) return { success: false, result: null, error: 'The comment is no longer available' };
  try {
    const published = await db.transaction(async (tx) => {
      const [thread] = await tx.select().from(documentComments).where(and(
        eq(documentComments.id, commentId), eq(documentComments.org_id, i.orgId), eq(documentComments.action_id, i.actionId),
      )).limit(1).for('update');
      if (!thread) throw commentNotFound();
      if (!thread.is_deleted) return thread;
      const role = await documentRoleFor(thread.author_user_id, i.orgId, thread.document_id, tx);
      if (!role) throw notFound();
      if (!roleAtLeast(role, 'comment')) throw cannotComment();
      const [live] = await tx.select({ id: documents.id }).from(documents).where(and(
        eq(documents.id, thread.document_id), eq(documents.org_id, i.orgId), eq(documents.is_deleted, false),
      )).limit(1);
      if (!live) throw notFound();
      await tx.update(documentComments).set({ is_deleted: false, created_at: new Date(), updated_at: new Date() })
        .where(and(eq(documentComments.id, commentId), eq(documentComments.org_id, i.orgId)));
      const result = { document_id: thread.document_id, comment_id: commentId, url: `/d/${thread.document_id}` };
      await tx.update(agentActions).set({ result, after_state: { document_id: thread.document_id, comment_id: commentId }, executed_at: new Date() })
        .where(and(eq(agentActions.id, i.actionId), eq(agentActions.org_id, i.orgId)));
      return { ...thread, told: true };
    });
    if ('told' in published) {
      await tellAboutComment({ orgId: i.orgId, actorId: published.author_user_id, documentId: published.document_id, commentId, text: published.body_text });
    }
    return { success: true, result: { document_id: published.document_id, comment_id: commentId, url: `/d/${published.document_id}` } };
  } catch (error) {
    if (error instanceof CommentRefusal) return { success: false, result: null, error: error.message };
    throw error;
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

/** Of `ids`, the active human members of `orgId` who can open the document now. */
async function reachable(orgId: string, documentId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const humans = await db.select({ id: users.id }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)))
    .where(and(inArray(users.id, ids), eq(users.kind, 'human')));
  const out = new Set<string>();
  for (const { id } of humans) {
    if (await documentRoleFor(id, orgId, documentId)) out.add(id);
  }
  return out;
}

/**
 * After commit: `document_mention` to the people the comment mentions and
 * `document_comment` to the thread's people and the document's creator (the
 * header), minus the actor. Each is created on its own, so a failure for one
 * person never stops the rest. Never throws.
 */
async function tellAboutComment(i: {
  orgId: string; actorId: string; documentId: string; commentId: string; replyId?: string; text: string;
  /** An edit's body before it: only the people newly mentioned are told, and nobody by document_comment. */
  previousText?: string;
}): Promise<void> {
  try {
    const [document] = await db.select({ title: documents.title, created_by: documents.created_by }).from(documents)
      .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId))).limit(1);
    if (!document) return;
    const [thread] = await db.select({ author: documentComments.author_user_id }).from(documentComments)
      .where(and(eq(documentComments.id, i.commentId), eq(documentComments.org_id, i.orgId))).limit(1);
    const repliers = await db.select({ author: documentCommentReplies.author_user_id }).from(documentCommentReplies).where(and(
      eq(documentCommentReplies.org_id, i.orgId), eq(documentCommentReplies.comment_id, i.commentId), eq(documentCommentReplies.is_deleted, false),
    ));
    const before = i.previousText === undefined ? new Set<string>() : new Set(mentionedPeople(i.previousText));
    // A guest's mention counts only for people the guest can see (G1 fix round 1); null (everyone) for anyone else.
    // Filtered before `inThread`, so a hidden person in the thread still gets their document_comment.
    const visible = await visiblePersonIds(await peopleViewer(i.orgId, i.actorId));
    const mentioned = mentionedPeople(i.text).filter((id) => id !== i.actorId && !before.has(id) && canSeePerson(visible, id))
      .slice(0, MAX_RECIPIENTS);
    const inThread = i.previousText !== undefined ? [] : [thread?.author, ...repliers.map((row) => row.author), document.created_by]
      .filter((id): id is string => typeof id === 'string' && id !== i.actorId && !mentioned.includes(id));
    const commenters = [...new Set(inThread)].slice(0, MAX_RECIPIENTS);
    const allowed = await reachable(i.orgId, i.documentId, [...mentioned, ...commenters]);
    const title = document.title.trim() || 'Untitled';
    const metadata = { document_id: i.documentId, comment_id: i.commentId, ...(i.replyId ? { reply_id: i.replyId } : {}) };
    const link = `/d/${i.documentId}?comment=${i.commentId}`;
    const created: Array<{ id: string; org_id: string; user_id: string }> = [];
    const send = async (userId: string, type: 'document_mention' | 'document_comment') => {
      try {
        const notification = await createNotificationIfAllowed({
          org_id: i.orgId, user_id: userId, type: asStoredNotificationType(type), link, metadata,
          title: type === 'document_mention' ? `You were mentioned in a comment on ${title}` : `New comment on ${title}`,
          body: 'Open the document to read it.',
        });
        if (notification) created.push(notification);
      } catch {
        console.error('[document-comments] a comment notification could not be created');
      }
    };
    for (const id of mentioned) if (allowed.has(id)) await send(id, 'document_mention');
    for (const id of commenters) if (allowed.has(id)) await send(id, 'document_comment');
    try {
      await emitVisibleNotifications(created);
    } catch {
      console.error('[document-comments] comment notifications could not be sent');
    }
  } catch {
    console.error('[document-comments] telling the people a comment reaches failed');
  }
}
