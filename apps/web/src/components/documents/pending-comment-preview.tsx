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
// named only for someone allowed to see them. The quote and the words are
// shown whole, and the card is told what it has (`onState`): nobody approves
// a comment before they have been shown it (170).

import { useEffect, useState } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { HttpError } from '@/lib/drive-actions';
import { CommentBody } from './comment-body';
import { agentCommentPreviewKey, fetchScopedJson, type SessionScope } from './document-keys';

/** `shown`: the words are on the card. `refused`: this person may not read them. */
export type CommentPreviewState = 'loading' | 'failed' | 'shown' | 'refused';

type Preview = { comment: { document: { id: string; title: string }; block_id: string | null; quote: string | null; body_json: unknown } };

/** What a refused preview reads: true for a requester who lost the document and for a reviewer who never had it. */
export const COMMENT_PREVIEW_UNAVAILABLE = "This comment isn't available.";

const isRefusal = (error: unknown) => error instanceof HttpError && (error.status === 403 || error.status === 404);

export function PendingCommentPreview({ actionId, canReview, scope, onState }: {
  actionId: string;
  /** This viewer may review the action and it is pending (the server still decides who reads it). */
  canReview: boolean;
  scope: SessionScope;
  onState?: (state: CommentPreviewState) => void;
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
  const comment = refused ? undefined : preview.data?.comment;
  const state: CommentPreviewState = refused ? 'refused' : comment ? 'shown' : preview.error && !preview.isValidating ? 'failed' : 'loading';
  useEffect(() => { if (key) onState?.(state); }, [key, state, onState]);
  if (!key) return null;
  return (
    <section aria-label="Comment to add" className="min-w-0 text-[13px] leading-[18px]">
      {refused ? (
        <p style={{ color: 'var(--on-surface-variant)' }}>{COMMENT_PREVIEW_UNAVAILABLE}</p>
      ) : comment ? (
        <>
          <p className="break-words font-medium [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
            {`Comment on ${comment.document.title.trim() || 'Untitled'}`}
          </p>
          {comment.quote && (
            // The tint of a comment's highlight in the document, as a soft panel; never a bar on one edge (170).
            <p className="mt-1 whitespace-pre-wrap break-words rounded-[var(--radius-md)] px-3 py-2 italic [overflow-wrap:anywhere]"
              style={{ background: 'var(--warning-subtle)', color: 'var(--on-surface-variant)' }}>
              {comment.quote}
            </p>
          )}
          <CommentBody body={comment.body_json} className="mt-1.5 min-w-0 whitespace-pre-wrap break-words text-[14px] leading-5 [overflow-wrap:anywhere]"
            style={{ color: 'var(--on-surface)' }} />
        </>
      ) : (
        <div role="status" style={{ color: 'var(--on-surface-variant)' }}>
          <p>{state === 'failed' ? 'Could not load the comment. Try again later.' : 'Loading the comment…'}</p>
          {state === 'failed' && (
            <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm mt-2" onClick={() => { void preview.mutate(); }}>Retry</button>
          )}
        </div>
      )}
    </section>
  );
}
