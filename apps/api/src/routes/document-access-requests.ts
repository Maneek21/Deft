// Requests for access to a document (Connected Docs B3; the rules are in
// lib/document-access-requests.ts), mounted at /api/documents/:id/access-requests.
//
//   POST   { role?: 'view' | 'edit' }               ask (default Can view):
//                                                  202 { status: 'requested' },
//                                                  the same answer whether or
//                                                  not anything was stored;
//                                                  403 CANNOT_HOLD_ACCESS,
//                                                  409 ALREADY_HAS_ACCESS,
//                                                  429 RATE_LIMITED after too
//                                                  many tries in a minute
//   GET                                            the pending requests (edit)
//   POST   /:requestId/grant { role: 'view' | 'edit' }   200 { status: 'granted' };
//                                                  400 ROLE_TOO_HIGH for full,
//                                                  409 ALREADY_DECIDED,
//                                                  409 REQUESTER_GONE
//   POST   /:requestId/decline                     200 { status: 'declined' };
//                                                  409 ALREADY_DECIDED,
//                                                  409 REQUESTER_GONE
//
// Deciding and listing: a document the caller can't open is 404, below edit
// 403 FORBIDDEN_ROLE, a request that isn't this document's 404.
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  declineAccessRequest, grantAccessRequest, listAccessRequests, requestDocumentAccess,
} from '../lib/document-access-requests.js';
import { DocumentRefusal } from '../lib/documents.js';
import { jsonBody, noBodyOrJson } from '../lib/request-body.js';
import { accessRequestLimiter } from '../middleware/rate-limit.js';

export const documentAccessRequestRoutes = new Hono();

/**
 * The least time a 202 takes. A document that exists costs a few more queries
 * than one that doesn't; waiting out the rest keeps the two answers alike.
 */
export const ACCESS_REQUEST_ANSWER_MS = 250;

const askSchema = z.object({ role: z.enum(['view', 'edit']).optional() }).strict();
// `full` passes the schema so the library answers ROLE_TOO_HIGH after the access check.
const grantSchema = z.object({ role: z.enum(['view', 'edit', 'full']) }).strict();

function invalid(c: Context) {
  return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
}

/** A refusal, or a 500 whose log line is fixed text, never a request value. */
function failed(c: Context, error: unknown, what: string) {
  if (error instanceof DocumentRefusal) return c.json({ error: error.message, code: error.code }, error.status);
  console.error('[document-access-requests] an access request failed');
  return c.json({ error: `Failed to ${what}`, code: 'INTERNAL_ERROR' }, 500);
}

/** The document id from the mount path. */
const documentIdOf = (c: Context) => c.req.param('id') ?? '';

documentAccessRequestRoutes.post('/', accessRequestLimiter, async (c) => {
  const answerAt = performance.now() + ACCESS_REQUEST_ANSWER_MS;
  try {
    const user = c.get('user');
    const parsed = askSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const answer = await requestDocumentAccess({
      orgId: user.org_id, userId: user.id, documentId: documentIdOf(c), role: parsed.data.role ?? 'view',
    });
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, answerAt - performance.now())));
    return c.json(answer, 202);
  } catch (error) {
    return failed(c, error, 'ask for access');
  }
});

documentAccessRequestRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    return c.json({ requests: await listAccessRequests(user.org_id, user.id, documentIdOf(c)) });
  } catch (error) {
    return failed(c, error, 'list the requests');
  }
});

documentAccessRequestRoutes.post('/:requestId/grant', async (c) => {
  try {
    const user = c.get('user');
    const parsed = grantSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    return c.json(await grantAccessRequest({
      orgId: user.org_id, userId: user.id, documentId: documentIdOf(c), requestId: c.req.param('requestId'), role: parsed.data.role,
    }));
  } catch (error) {
    return failed(c, error, 'grant the request');
  }
});

documentAccessRequestRoutes.post('/:requestId/decline', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    return c.json(await declineAccessRequest({
      orgId: user.org_id, userId: user.id, documentId: documentIdOf(c), requestId: c.req.param('requestId'),
    }));
  } catch (error) {
    return failed(c, error, 'decline the request');
  }
});
