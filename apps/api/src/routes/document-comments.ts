// Comments on a document (S1; the rules are in lib/document-comments.ts),
// mounted at /api/documents/:id/comments.
//
//   GET    ?status=open|resolved      needs view: the threads, oldest first,
//                                     each { id, block_id, anchor, body_json,
//                                     author, agent, replies: [...],
//                                     resolved_at, orphaned, ... }
//   POST   { block_id, anchor?, body_json }          a new thread (comment)
//   POST   /:cid/replies { body_json }                a reply (comment)
//   PATCH  /:cid { resolved?, body_json? }            resolve or reopen
//                                                     (comment); the body only
//                                                     by its author
//   DELETE /:cid                                       its author, or full
//                                                     access: a soft delete
//
// A document the caller can't open, in this workspace or another, is 404;
// a role too low for the write is 403 FORBIDDEN_ROLE; a thread that isn't the
// document's (or was deleted) is 404 COMMENT_NOT_FOUND; editing someone
// else's comment is 403 NOT_AUTHOR; a block that isn't in the document is
// 400 BLOCK_NOT_FOUND.
import { Hono, type Context } from 'hono';
import {
  CommentRefusal, createComment, createCommentSchema, deleteComment, listComments, replySchema, replyToComment,
  updateComment, updateCommentSchema,
} from '../lib/document-comments.js';
import { jsonBody, noBodyOrJson } from '../lib/request-body.js';

export const documentCommentRoutes = new Hono();

function invalid(c: Context) {
  return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
}

/** A refusal, or a 500 whose log line is fixed text, never a request value. */
function failed(c: Context, error: unknown, what: string) {
  if (error instanceof CommentRefusal) return c.json({ error: error.message, code: error.code }, error.status);
  console.error('[document-comments] a comment request failed');
  return c.json({ error: `Failed to ${what}`, code: 'INTERNAL_ERROR' }, 500);
}

/** The document id from the mount path. */
const documentIdOf = (c: Context) => c.req.param('id') ?? '';

documentCommentRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    const status = c.req.query('status');
    if (status !== undefined && status !== 'open' && status !== 'resolved') return invalid(c);
    return c.json(await listComments(user.id, user.org_id, documentIdOf(c), status ?? null));
  } catch (error) {
    return failed(c, error, 'list the comments');
  }
});

documentCommentRoutes.post('/', async (c) => {
  try {
    const user = c.get('user');
    const parsed = createCommentSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    return c.json(await createComment(user.id, user.org_id, documentIdOf(c), parsed.data), 201);
  } catch (error) {
    return failed(c, error, 'add the comment');
  }
});

documentCommentRoutes.post('/:cid/replies', async (c) => {
  try {
    const user = c.get('user');
    const parsed = replySchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    return c.json(await replyToComment(user.id, user.org_id, documentIdOf(c), c.req.param('cid'), parsed.data.body_json), 201);
  } catch (error) {
    return failed(c, error, 'add the reply');
  }
});

documentCommentRoutes.patch('/:cid', async (c) => {
  try {
    const user = c.get('user');
    const parsed = updateCommentSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const answer = await updateComment(user.id, user.org_id, documentIdOf(c), c.req.param('cid'), parsed.data);
    return c.json({ ok: true, ...answer });
  } catch (error) {
    return failed(c, error, 'change the comment');
  }
});

documentCommentRoutes.delete('/:cid', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    await deleteComment(user.id, user.org_id, documentIdOf(c), c.req.param('cid'));
    return c.json({ ok: true });
  } catch (error) {
    return failed(c, error, 'delete the comment');
  }
});
