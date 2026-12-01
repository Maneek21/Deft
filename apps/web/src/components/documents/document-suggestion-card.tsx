'use client';

// The approval card for an agent's suggested document edit (spec 5.7; plan
// Task M9; DOCS-UI U7, design 3.9), in chat (`compact`) and the Inbox and
// notification panel (`review`). AgentActionCard renders it while the
// suggestion is pending; the settled states stay there.
//
// Rule C4: only the person who asked reviews it. The card reads the review
// (GET /api/documents/:id/suggestions/:sid, which answers anyone else 403
// NOT_REQUESTER or 404) and the document's title (GET /api/documents/:id)
// only when `canReview`; everyone else gets the neutral "Document edit" and
// "Waiting for review", with nothing fetched. A 403 or 404 on either read
// drops the review, the title and the summary, from the screen and from the
// cache (M9 fix rounds 1 and 2, I1). "Accept {n} of {m}" goes to the
// requester-only apply route; "Accept all" and "Reject" are the card's own
// approval and rejection.

import { useEffect, useRef, useState, type JSX } from 'react';
import Link from 'next/link';
import useSWR, { useSWRConfig } from 'swr';
import { ExternalLink, FilePen } from 'lucide-react';
import { api } from '@/lib/api';
import { HttpError } from '@/lib/drive-actions';
import { formatDateTime, formatRelative } from '@/lib/time';
import { getAgentActionProposerName } from '@/lib/agent-action-presentation';
import { ACCEPT_ALL, acceptLabel, REJECT, REVIEW_IN_DOCUMENT, SUGGESTED_EDIT, WAITING_FOR_REVIEW } from '@/lib/document-copy';
import { applySuggestionBlocks, suggestionReviewHref, type SuggestionReview } from '@/lib/suggestion-review';
import { Callout } from '@/components/controls/callout';
import { SuggestionChangeList } from './suggestion-change-list';
import { documentKey, documentSuggestionKey, fetchScopedJson, type SessionScope } from './document-keys';
import { NEUTRAL_DOCUMENT_EDIT } from './document-edit-preview';

/** What the card says when the document moved on since the suggestion (a 409 on "Accept {n} of {m}"). */
export const SUGGESTION_CHANGED_NOTICE = 'The document changed since this was suggested. Review it in the document.';

const isRefusal = (error: unknown) => error instanceof HttpError && (error.status === 403 || error.status === 404);

function truncate(value: string, max = 180) {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 3)}...` : cleaned;
}

const READ_OPTIONS = { revalidateOnFocus: false, shouldRetryOnError: false } as const;

export function DocumentSuggestionCard({
  action, variant, canReview, scope, busy, error, onAcceptAll, onReject, onPartiallyAccepted, onRefused,
}: {
  action: {
    id: string; action: 'edit_document'; params: Record<string, unknown>; created_at?: string | null;
    /** Who proposed it, as the server sends it on the action (named through getAgentActionProposerName). */
    source?: string | null; employee_name?: string | null; proposer?: string | null;
  };
  variant: 'compact' | 'review';
  /** reviewControls.approve && the server's status is pending. */
  canReview: boolean;
  scope: SessionScope;
  busy: boolean;
  /** AgentActionCard's `localError` (P5): an approval or rejection failure, or a retryable approval's message. */
  error: string | null;
  /** AgentActionCard's handleApprove (it clears `error` when it starts). */
  onAcceptAll: () => Promise<void>;
  /** handleReject (it clears `error` when it starts). */
  onReject: () => Promise<void>;
  onPartiallyAccepted: (applied: number, total: number) => void;
  /** The review or the document refused this viewer: the parent drops the private summary too (fix round 2, I1). */
  onRefused: () => void;
}): JSX.Element {
  const documentId = typeof action.params.document_id === 'string' ? action.params.document_id : null;
  const suggestionId = typeof action.params.suggestion_id === 'string' ? action.params.suggestion_id : null;
  const ids = documentId && suggestionId ? { documentId, suggestionId } : null;
  // The keys as they are for this requester, kept for the eviction after a refusal.
  const reviewKey = ids && canReview ? documentSuggestionKey(scope, ids.documentId, ids.suggestionId) : null;
  const docKey = ids && canReview ? documentKey(scope, ids.documentId) : null;
  // Once refused (403, 404 on either read), nothing of the review shows again and nothing is read again.
  const [refused, setRefused] = useState(false);
  const review = useSWR<{ suggestion: SuggestionReview }>(refused ? null : reviewKey, fetchScopedJson, READ_OPTIONS);
  const doc = useSWR<{ document: { title?: unknown } }>(refused ? null : docKey, fetchScopedJson, READ_OPTIONS);
  if (!refused && (isRefusal(review.error) || isRefusal(doc.error))) setRefused(true);
  const { mutate: mutateCache } = useSWRConfig();
  const onRefusedRef = useRef(onRefused);
  useEffect(() => { onRefusedRef.current = onRefused; });
  useEffect(() => {
    if (!refused) return;
    if (reviewKey) void mutateCache(reviewKey, undefined, { revalidate: false });
    if (docKey) void mutateCache(docKey, undefined, { revalidate: false });
    onRefusedRef.current();
  }, [refused, reviewKey, docKey, mutateCache]);

  const [unticked, setUnticked] = useState<ReadonlySet<string>>(() => new Set());
  const [applying, setApplying] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'warn' | 'error'; text: string } | null>(null);
  // The parent's error, hidden by a newer partial accept (the newer message wins); a new Accept all or Reject shows it again.
  const [hiddenError, setHiddenError] = useState<string | null>(null);

  const requester = canReview && ids !== null && !refused;
  const suggestion = requester ? review.data?.suggestion : undefined;
  const blocks = suggestion?.blocks ?? [];
  const selectedIds = blocks.map((block) => block.block_id).filter((id) => !unticked.has(id));
  const selected = new Set(selectedIds);
  const rawTitle = requester ? doc.data?.document?.title : undefined;
  const documentTitle = typeof rawTitle === 'string' ? rawTitle.trim() || 'Untitled' : null;
  const proposer = getAgentActionProposerName({ action: action.action, params: action.params, source: action.source, employee_name: action.employee_name, proposer: action.proposer });
  const agent = action.proposer === 'user' ? '' : proposer;
  const summary = typeof action.params.summary === 'string' && action.params.summary.trim() ? action.params.summary : NEUTRAL_DOCUMENT_EDIT;
  const title = requester ? summary : NEUTRAL_DOCUMENT_EDIT;
  const disabled = busy || applying;
  const shownError = notice ? null : error && error !== hiddenError ? error : null;

  const toggle = (blockId: string) => setUnticked((current) => {
    const next = new Set(current);
    if (next.has(blockId)) next.delete(blockId); else next.add(blockId);
    return next;
  });

  const accept = async () => {
    if (disabled) return;
    setNotice(null);
    if (!suggestion || selected.size === blocks.length) {
      setHiddenError(null);
      await onAcceptAll();
      return;
    }
    if (selected.size === 0 || !ids) return;
    setHiddenError(error);
    setApplying(true);
    const outcome = await applySuggestionBlocks(api, { documentId: ids.documentId, review: suggestion, blockIds: selectedIds });
    setApplying(false);
    if (outcome.kind === 'applied') {
      // An older server may not list the applied ids: then what was sent was applied.
      onPartiallyAccepted(outcome.appliedBlockIds.length || selectedIds.length, blocks.length);
    } else if (outcome.kind === 'changed') {
      setNotice({ tone: 'warn', text: SUGGESTION_CHANGED_NOTICE });
      // Read the review again, so a retry sends the document's new revision.
      void review.mutate();
    } else {
      setNotice({ tone: 'error', text: outcome.message });
    }
  };

  const reject = async () => {
    if (disabled) return;
    setNotice(null);
    setHiddenError(null);
    await onReject();
  };

  const time = action.created_at ? (
    <time dateTime={action.created_at} title={formatDateTime(action.created_at)}
      className="flex-shrink-0 whitespace-nowrap text-[11px]" style={{ color: 'var(--on-surface-variant)' }}>
      {formatRelative(action.created_at)}
    </time>
  ) : null;

  return (
    <div className={`w-full min-w-0 ${variant === 'compact' ? 'mt-2.5 max-w-[500px]' : 'mt-2 max-w-[460px]'}`} style={{ color: 'var(--foreground)' }}>
      <div className="min-w-0 rounded-[18px] px-3.5 py-3"
        style={{
          background: 'linear-gradient(180deg, color-mix(in srgb, var(--bg-elevated) 96%, var(--primary) 4%), var(--bg-elevated))',
          border: '1px solid color-mix(in srgb, var(--border) 72%, var(--primary) 28%)',
          boxShadow: '0 12px 30px rgba(0,0,0,0.14)',
        }}>
        <div className="flex min-w-0 items-start gap-2.5">
          <div className="mt-0.5 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-xl"
            style={{ background: 'color-mix(in srgb, var(--primary) 16%, transparent)', color: 'var(--primary)' }} aria-hidden="true">
            <FilePen size={14} strokeWidth={1.9} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-start justify-between gap-2">
              <p className="min-w-0 text-[11px] font-semibold uppercase tracking-[0.035em]" style={{ color: 'var(--primary)' }}>{SUGGESTED_EDIT}</p>
              {time}
            </div>
            <p className="mt-1 line-clamp-2 text-[14px] font-semibold leading-snug break-words [overflow-wrap:anywhere]" style={{ color: 'var(--text-primary)' }}>
              {title}
            </p>
            {requester && documentTitle !== null && (
              <p className="mt-0.5 text-[12px] break-words [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
                In {documentTitle}{agent ? ` · ${agent} for you` : ''}
              </p>
            )}
            {!requester && (
              <p role="status" className="mt-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{WAITING_FOR_REVIEW}</p>
            )}
          </div>
        </div>

        {requester && ids && (
          <>
            <div className="mt-3 min-w-0 border-t pt-1" style={{ borderColor: 'color-mix(in srgb, var(--border) 72%, transparent)' }}>
              {suggestion ? (
                // The first three changes, then "Show {k} more"; past that the list scrolls inside the card.
                <div role="region" aria-label="Changes in this suggestion" tabIndex={0}
                  className="max-h-80 min-w-0 overflow-y-auto overscroll-contain pr-1">
                  {/* Polish2 r1 (review I2): no change numbers here; the card can't place the changes in the document, so a
                      number could disagree with the document's. Each change is named by its text. */}
                  <SuggestionChangeList blocks={blocks} selected={selected} onToggle={toggle} density="compact" limit={3} disabled={disabled}
                    numbered={false} />
                </div>
              ) : (
                <p className="py-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                  {review.error ? 'Could not load the changes. Open the review in the document.' : 'Loading the changes…'}
                </p>
              )}
            </div>

            {(notice || shownError) && (
              <div className="mt-2 min-w-0 break-words [overflow-wrap:anywhere]">
                {notice
                  ? <Callout tone={notice.tone} urgent>{truncate(notice.text)}</Callout>
                  : <Callout tone="error" urgent>{truncate(shownError!)}</Callout>}
              </div>
            )}

            <div className="mt-3 grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
              <button type="button" onClick={() => { void accept(); }}
                disabled={disabled || (!suggestion && !review.error) || (suggestion !== undefined && selected.size === 0)}
                className="deft-btn deft-btn-primary min-w-0 whitespace-normal text-center">
                {suggestion ? acceptLabel(selected.size, blocks.length) : ACCEPT_ALL}
              </button>
              <button type="button" onClick={() => { void reject(); }} disabled={disabled}
                className="deft-btn deft-btn-secondary min-w-0 whitespace-normal text-center">
                {REJECT}
              </button>
            </div>
            <div className="mt-1">
              <Link href={suggestionReviewHref(ids.documentId, ids.suggestionId)}
                className="inline-flex min-h-[44px] items-center gap-1 text-[12px] font-medium underline-offset-2 hover:underline"
                style={{ color: 'var(--primary)' }}>
                {REVIEW_IN_DOCUMENT}
                <ExternalLink size={12} strokeWidth={1.7} aria-hidden="true" />
              </Link>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
