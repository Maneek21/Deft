'use client';

// The words of an agent's pending document comment (comment_on_document), on
// its approval card (6b final review I1). The action keeps ids only (rule
// C4), so the card reads GET /api/agent/actions/:id/comment-preview, which
// answers only the person who asked, while they can open the document. It is
// read only when this viewer may review the action. A refusal (403 or 404:
// the requester lost the document, or a fallback reviewer who isn't the
// requester) settles the box on one neutral line, "This comment isn't
// available.", with no words, no quote and no title; the card already says it
// is an agent's comment, so the line tells nothing new (browser re-check F4).
// The refusal is latched: nothing is read again, and any earlier answer is
// evicted from the cache. The body is drawn by CommentBody, so a mention is
// named only for someone allowed to see them.

import { useEffect, useState } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { HttpError } from '@/lib/drive-actions';
import { CommentBody } from './comment-body';
import { agentCommentPreviewKey, fetchScopedJson, type SessionScope } from './document-keys';

type Preview = { comment: { document: { id: string; title: string }; block_id: string | null; quote: string | null; body_json: unknown } };

/** What a refused preview reads: true for a requester who lost the document and for a reviewer who never had it. */
export const COMMENT_PREVIEW_UNAVAILABLE = "This comment isn't available.";

const isRefusal = (error: unknown) => error instanceof HttpError && (error.status === 403 || error.status === 404);

export function PendingCommentPreview({ actionId, canReview, scope }: {
  actionId: string;
  /** This viewer may review the action and it is pending (the server still decides who reads it). */
  canReview: boolean;
  scope: SessionScope;
}) {
  const key = canReview ? agentCommentPreviewKey(scope, actionId) : null;
  // The key a refusal came for, set once (as document-suggestion-card.tsx does): its read then stops for good.
  const [refusedKey, setRefusedKey] = useState<string | null>(null);
  const refused = key !== null && refusedKey === key;
  const preview = useSWR<Preview>(refused ? null : key, fetchScopedJson, { revalidateOnFocus: true, shouldRetryOnError: false });
  if (!refused && key && isRefusal(preview.error)) setRefusedKey(key);
  const { mutate } = useSWRConfig();
  // A refusal leaves nothing of an earlier answer in the cache either.
  useEffect(() => {
    if (refused && key) void mutate(key, undefined, { revalidate: false });
  }, [refused, key, mutate]);
  if (!key) return null;
  const comment = refused ? undefined : preview.data?.comment;
  return (
    <section aria-label="Comment to add" className="mt-3 min-w-0 rounded-xl border px-3 py-2.5 text-[12px]" style={{ borderColor: 'var(--ghost-border)' }}>
      {refused ? (
        <p style={{ color: 'var(--on-surface-variant)' }}>{COMMENT_PREVIEW_UNAVAILABLE}</p>
      ) : comment ? (
        <>
          <p className="break-words font-medium [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
            {`Comment on ${comment.document.title.trim() || 'Untitled'}`}
          </p>
          {comment.quote && (
            <p className="mt-1 line-clamp-2 break-words border-l-2 pl-2 italic [overflow-wrap:anywhere]"
              style={{ borderColor: 'var(--warning)', color: 'var(--on-surface-variant)' }}>
              {comment.quote}
            </p>
          )}
          <CommentBody body={comment.body_json} className="mt-1.5 max-h-72 min-w-0 overflow-y-auto whitespace-pre-wrap break-words text-[13px] [overflow-wrap:anywhere]"
            style={{ color: 'var(--on-surface)' }} />
        </>
      ) : (
        <p style={{ color: 'var(--on-surface-variant)' }}>{preview.error ? 'Could not load the comment. Try again later.' : 'Loading the comment…'}</p>
      )}
    </section>
  );
}
