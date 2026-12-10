// Delivers the notices a document write queued with itself (owner review (a);
// lib/document-notices.ts): a comment's, a reply's, a comment edit's or an
// agent comment's publication (lib/document-comments.ts), a request for
// access's reviewers' and a decline's (lib/document-access-requests.ts).
// Queued in the write's own transaction, it runs only for a write that
// committed, and always for one that did. Its data is ids only. Each notice
// has its own lock and is written once, so a run that is retried, delivered
// again or overlapping another tells nobody twice; a failure throws, so the
// queue runs it again.
import { deliverAccessRequestNotices, deliverDeclineNotice } from '../../lib/document-access-requests.js';
import { deliverCommentNotices } from '../../lib/document-comments.js';
import type { DocumentNoticeJob } from '../../lib/document-notices.js';
import type { JobData } from '../types.js';

/** The most people a comment's job names, as lib/document-comments.ts caps each list. */
const MAX_PEOPLE = 100;

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 255;
const ids = (value: unknown): string[] | null =>
  Array.isArray(value) && value.length <= MAX_PEOPLE && value.every(isId) ? [...new Set(value as string[])] : null;

/** The job's data, checked: null when it isn't this job's. */
export function documentNoticeJobData(data: unknown): DocumentNoticeJob | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const { kind, orgId } = record;
  if (!isId(orgId)) return null;
  if (kind === 'comment') {
    const { documentId, commentId, replyId, actorId } = record;
    const mentioned = ids(record.mentioned);
    const commenters = ids(record.commenters);
    if (!isId(documentId) || !isId(commentId) || !isId(actorId) || !mentioned || !commenters) return null;
    if (replyId !== null && !isId(replyId)) return null;
    return { kind, orgId, documentId, commentId, replyId, actorId, mentioned, commenters };
  }
  if (kind === 'access_request') {
    const { documentId, requestId, requesterId } = record;
    if (!isId(documentId) || !isId(requestId) || !isId(requesterId)) return null;
    return { kind, orgId, documentId, requestId, requesterId };
  }
  if (kind === 'access_request_declined') {
    const { requestId, requesterId } = record;
    if (!isId(requestId) || !isId(requesterId)) return null;
    return { kind, orgId, requestId, requesterId };
  }
  return null;
}

export async function handleDocumentNotice(job: JobData): Promise<void> {
  const data = documentNoticeJobData(job.data);
  if (!data) return;
  // The queue row's own workspace, when known, must be the notices'.
  if (job.orgId && job.orgId !== data.orgId) return;
  if (data.kind === 'comment') return deliverCommentNotices(data);
  if (data.kind === 'access_request') return deliverAccessRequestNotices(data);
  return deliverDeclineNotice(data);
}
