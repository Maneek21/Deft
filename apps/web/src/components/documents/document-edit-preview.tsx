'use client';

// An agent's suggested document edit, block by block (spec 5.7; plan Task
// M9): what each changed block was (struck through) and what the edit makes
// it, with a mark on a block someone has changed since. The document page's
// review (suggestion-review.tsx) and the approval card in chat and the Inbox
// (agent-action-card.tsx) both draw it.
//
// The blocks come only from M6's review route, GET
// /api/documents/:id/suggestions/:sid, which answers the person who asked
// and nobody else (403 NOT_REQUESTER, or 404 to someone who can't open the
// document). The card reads it only for a viewer the server lets review the
// action, and shows nothing for a refusal, so no one else's card holds
// document text (rule C4, as the card already keeps draft text to the asker).

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import useSWR, { useSWRConfig } from 'swr';
import { ExternalLink } from 'lucide-react';
import { HttpError } from '@/lib/drive-actions';
import { blockText, reviewModel, suggestionReviewHref, type ReviewNode, type SuggestionReview } from '@/lib/suggestion-review';
import { documentSuggestionKey, fetchScopedJson, type SessionScope } from './document-keys';

export function BlockChange({ before, after, conflict }: { before: ReviewNode | null; after: ReviewNode | null; conflict: boolean }) {
  const was = blockText(before).trim();
  const now = blockText(after).trim();
  return (
    <div className="min-w-0 space-y-1 text-[12px] leading-relaxed">
      {conflict && (
        <p className="text-[11px] font-medium" style={{ color: 'var(--status-amber, #b45309)' }}>
          Changed since the suggestion was made. Accepting replaces that change.
        </p>
      )}
      {before && (
        <del className="block whitespace-pre-wrap break-words rounded px-1.5 py-0.5 [overflow-wrap:anywhere]"
          style={{ color: 'var(--danger)', background: 'var(--danger-subtle)' }}>
          {was || 'An empty block'}
        </del>
      )}
      {after && (
        <ins className="block whitespace-pre-wrap break-words rounded px-1.5 py-0.5 no-underline [overflow-wrap:anywhere]"
          style={{ color: 'var(--success)', background: 'color-mix(in srgb, var(--success) 12%, transparent)' }}>
          {now || 'An empty block'}
        </ins>
      )}
    </div>
  );
}

const STATE_LABEL = { added: 'Added', removed: 'Removed', changed: 'Changed' } as const;

/** The neutral name of an edit, as the server gives anyone but the asker (C4, document-draft-params.ts). */
export const NEUTRAL_DOCUMENT_EDIT = 'Document edit';

/** An edit_document action's params with its private summary replaced by the neutral name: ids only (fix round 2, I1). */
export function neutralDocumentEditParams(params: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(typeof params.document_id === 'string' ? { document_id: params.document_id } : {}),
    ...(typeof params.suggestion_id === 'string' ? { suggestion_id: params.suggestion_id } : {}),
    summary: NEUTRAL_DOCUMENT_EDIT,
  };
}

/**
 * The approval card's preview of an `edit_document` suggestion: each changed
 * block's before and after, and "Review in document" (/d/<id>?review=<sid>).
 * Nothing for another action, an edit with no suggestion, a viewer who may
 * not review it (`canReview`), or a refusal from the review route.
 */
export function DocumentEditApprovalPreview({ action, scope, canReview, onRefused }: {
  action: { action: string; params: Record<string, unknown> };
  scope: SessionScope;
  canReview: boolean;
  /** The review route refused this viewer (403, 404): the card drops the private summary too (fix round 2, I1). */
  onRefused?: () => void;
}) {
  const isEdit = action.action === 'edit_document';
  const documentId = isEdit && typeof action.params.document_id === 'string' ? action.params.document_id : null;
  const suggestionId = isEdit && typeof action.params.suggestion_id === 'string' ? action.params.suggestion_id : null;
  const key = documentId && suggestionId && canReview ? documentSuggestionKey(scope, documentId, suggestionId) : null;
  const { mutate: mutateCache } = useSWRConfig();
  const review = useSWR<{ suggestion: SuggestionReview }>(key, fetchScopedJson, { revalidateOnFocus: false, shouldRetryOnError: false });
  // Someone the server doesn't let review it, or a document gone: nothing at all from then on, and the cached review
  // leaves the cache (fix round 1, I1). Kept once seen: clearing the cache clears the error too.
  const [refused, setRefused] = useState(false);
  if (!refused && review.error instanceof HttpError && (review.error.status === 403 || review.error.status === 404)) setRefused(true);
  const onRefusedRef = useRef(onRefused);
  useEffect(() => { onRefusedRef.current = onRefused; });
  useEffect(() => {
    if (!refused) return;
    if (key) void mutateCache(key, undefined, { revalidate: false });
    onRefusedRef.current?.();
  }, [refused, key, mutateCache]);
  if (!key || !documentId || !suggestionId || refused) return null;
  const suggestion = review.data?.suggestion;
  const rows = suggestion ? reviewModel(suggestion, new Set()) : [];
  const blocks = suggestion?.blocks ?? [];
  return (
    <section aria-label="Suggested changes" className="mt-3 min-w-0 rounded-md px-3 py-2"
      style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}>
      <p className="text-[10px] font-semibold uppercase tracking-[0.04em]" style={{ color: 'var(--muted)' }}>
        Before and after{blocks.length > 1 ? ` · ${blocks.length} changes` : ''}
      </p>
      {!suggestion ? (
        <p className="mt-1 text-[12px]" style={{ color: 'var(--foreground-secondary)' }}>
          {review.error ? 'Could not load the changes. Open the review in the document.' : 'Loading the changes…'}
        </p>
      ) : (
        // Every changed block (fix round 1, I3), in a list that scrolls rather than growing the card.
        <ol className="mt-1.5 max-h-80 min-w-0 space-y-2 overflow-y-auto overscroll-contain pr-1" tabIndex={0} aria-label="Changed blocks">
          {blocks.map((block, index) => (
            <li key={block.block_id} className="min-w-0">
              <p className="mb-0.5 text-[10px] font-medium uppercase tracking-[0.03em]" style={{ color: 'var(--muted)' }}>{STATE_LABEL[rows[index]!.state]}</p>
              <BlockChange before={block.before} after={block.after} conflict={block.conflict} />
            </li>
          ))}
        </ol>
      )}
      <Link href={suggestionReviewHref(documentId, suggestionId)}
        className="mt-2 inline-flex min-h-[32px] items-center gap-1 text-[12px] font-medium underline underline-offset-2"
        style={{ color: 'var(--primary)' }}>
        Review in document
        <ExternalLink size={12} strokeWidth={1.7} />
      </Link>
    </section>
  );
}
