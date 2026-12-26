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
// approval and rejection. Past three changes the main button is "Review",
// which shows the rest; nothing is accepted before all of it was on screen or
// when the review could not be read.

import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import Link from 'next/link';
import useSWR, { useSWRConfig } from 'swr';
import { ExternalLink, FilePen } from 'lucide-react';
import { api } from '@/lib/api';
import { HttpError } from '@/lib/drive-actions';
import { getAgentActionProposerName } from '@/lib/agent-action-presentation';
import { ACCEPT_ALL, acceptLabel, REJECT, REVIEW_IN_DOCUMENT, SUGGESTED_EDIT, WAITING_FOR_REVIEW } from '@/lib/document-copy';
import { applySuggestionBlocks, pointByPoint, suggestionReviewHref, type SuggestionReview } from '@/lib/suggestion-review';
import { Callout } from '@/components/controls/callout';
import { pressedAction, usePassFocusOn } from '@/components/action-receipt';
import { ApprovalTime, OPENED_GUARD_MS } from '@/components/approval-content-view';
import { PersonAvatar } from '@/components/person-avatar';
import { SuggestionChangeList } from './suggestion-change-list';
import { documentKey, documentSuggestionKey, fetchScopedJson, type SessionScope } from './document-keys';
import { NEUTRAL_DOCUMENT_EDIT } from './document-edit-preview';

/** What the card says when the document moved on since the suggestion (a 409 on "Accept {n} of {m}"). */
export const SUGGESTION_CHANGED_NOTICE = 'The document changed since this was suggested. Review it in the document.';

/** The rest wait behind "Show more", and the main button opens them before it accepts anything. */
const SHOWN_FIRST = 3;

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
  const [open, setOpen] = useState(false);
  const openedAt = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState<{ tone: 'warn' | 'error'; text: string } | null>(null);
  // The parent's error, hidden by a newer partial accept (the newer message wins); a new Accept all or Reject shows it again.
  const [hiddenError, setHiddenError] = useState<string | null>(null);

  const requester = canReview && ids !== null && !refused;
  const read = review.data?.suggestion;
  const changes = useMemo(() => (read ? pointByPoint(read) : undefined), [read]);
  const suggestion = requester ? changes : undefined;
  const blocks = suggestion?.blocks ?? [];
  const selectedIds = blocks.map((block) => block.block_id).filter((id) => !unticked.has(id));
  const selected = new Set(selectedIds);
  const rawTitle = requester ? doc.data?.document?.title : undefined;
  const documentTitle = typeof rawTitle === 'string' ? rawTitle.trim() || 'Untitled' : null;
  const proposer = getAgentActionProposerName({ action: action.action, params: action.params, source: action.source, employee_name: action.employee_name, proposer: action.proposer });
  const agent = action.proposer === 'user' ? '' : proposer;
  const summary = typeof action.params.summary === 'string' && action.params.summary.trim() ? action.params.summary : NEUTRAL_DOCUMENT_EDIT;
  const title = requester ? summary : NEUTRAL_DOCUMENT_EDIT;
  const headline = requester && agent ? `${agent} suggests a change.` : SUGGESTED_EDIT;
  const hidden = open ? 0 : Math.max(0, blocks.length - SHOWN_FIRST);
  const disabled = busy || applying;
  // Accepted only with both on screen: what changes, and in which document.
  const ready = suggestion !== undefined && documentTitle !== null;
  const failedRead = review.error && !suggestion ? review : doc.error && documentTitle === null ? doc : null;
  const cardRef = useRef<HTMLElement>(null);
  usePassFocusOn(cardRef);
  // One decision at a time, also before React has drawn the disabled buttons.
  const deciding = useRef(false);
  const shownError = notice ? null : error && error !== hiddenError ? error : null;

  const toggle = (blockId: string) => setUnticked((current) => {
    const next = new Set(current);
    if (next.has(blockId)) next.delete(blockId); else next.add(blockId);
    return next;
  });

  const once = async (decide: () => Promise<void>) => {
    if (disabled || deciding.current) return;
    deciding.current = true;
    pressedAction(action.id);
    try { await decide(); } finally { deciding.current = false; }
  };

  const accept = () => once(async () => {
    if (!ready) return;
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
  });

  const openAll = () => {
    openedAt.current = Date.now();
    setOpen(true);
    listRef.current?.focus({ preventScroll: true });
  };

  // Nobody accepts changes they have not been shown, or by a second press meant for "Review".
  const pressMain = () => {
    if (hidden > 0) openAll();
    else if (Date.now() - openedAt.current >= OPENED_GUARD_MS) void accept();
  };

  const reject = () => once(async () => {
    setNotice(null);
    setHiddenError(null);
    await onReject();
  });

  return (
    <section ref={cardRef} tabIndex={-1} data-approval-card="" aria-label={headline} className="outline-none deft-soft-card deft-agent-note mt-2.5 w-full min-w-0 max-w-[460px] px-4 py-3.5 sm:max-w-[540px]"
      // The tint of an agent's edit with a 1px line all round (.deft-agent-note), never a bar on one edge (170).
      style={{ color: 'var(--on-surface)' }}>
      <div className="flex min-w-0 items-start gap-2.5">
        {requester && agent
          ? <PersonAvatar name={agent} kind="agent" isDefty={action.proposer === 'defty'} size={32} />
          : <FilePen className="mt-0.5 shrink-0" size={18} strokeWidth={1.9} aria-hidden="true" />}
        <div className="min-w-0 flex-1">
          <p className="break-words text-[13px] leading-[18px] [overflow-wrap:anywhere]">
            <b className="font-semibold">{headline}</b>{' '}
            <span style={{ color: 'var(--on-surface-variant)' }}>
              {requester && agent ? 'You asked' : ''}{requester && agent && action.created_at ? ', ' : ''}
              {action.created_at && <ApprovalTime at={action.created_at} />}
            </span>
          </p>
          <p className="mt-1 break-words text-[14px] font-semibold leading-5 [overflow-wrap:anywhere]">{title}</p>
          {requester && documentTitle !== null && (
            <p className="mt-0.5 break-words text-[12px] leading-4 [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>In {documentTitle}</p>
          )}
          {!requester && (
            <p role="status" className="mt-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{WAITING_FOR_REVIEW}</p>
          )}
        </div>
      </div>

      {requester && ids && (
        <>
          <div ref={listRef} role="region" aria-label="Changes in this suggestion" tabIndex={-1}
            className="mt-3 min-w-0 border-t pt-1 outline-none" style={{ borderColor: 'var(--ghost-border)' }}>
            {suggestion ? (
              <>
                {/* Polish2 r1 (review I2): no change numbers here; the card can't place the changes in the document, so a
                    number could disagree with the document's. Each change is named by its text. */}
                <SuggestionChangeList blocks={open ? blocks : blocks.slice(0, SHOWN_FIRST)} selected={selected} onToggle={toggle} density="compact"
                  disabled={disabled} numbered={false} />
                {hidden > 0 && (
                  <button type="button" className="deft-btn deft-btn-sm deft-btn-ghost" disabled={disabled} onClick={openAll}>Show {hidden} more</button>
                )}
              </>
            ) : !failedRead && (
              <p className="py-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Loading the changes…</p>
            )}
            {failedRead && (
              <div className="flex flex-wrap items-center gap-2 py-2 text-[12px]">
                <p role="status">{failedRead === review ? 'Could not load the changes. Open the review in the document.' : 'Could not load which document this changes.'}</p>
                <button type="button" className="deft-btn deft-btn-sm deft-btn-secondary" disabled={review.isValidating || doc.isValidating}
                  onClick={() => { if (review.error) void review.mutate(); if (doc.error) void doc.mutate(); }}>Retry</button>
              </div>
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
            <button type="button" onClick={pressMain}
              disabled={disabled || !ready || (hidden === 0 && selected.size === 0)}
              className="deft-btn deft-btn-primary min-w-0 whitespace-normal text-center">
              {hidden > 0 ? 'Review' : suggestion ? acceptLabel(selected.size, blocks.length) : ACCEPT_ALL}
            </button>
            <button type="button" onClick={() => { void reject(); }} disabled={disabled}
              className="deft-btn deft-btn-secondary min-w-0 whitespace-normal text-center">
              {REJECT}
            </button>
          </div>
          <div className="mt-1 max-[720px]:mt-1.5 pointer-coarse:mt-1.5">
            <Link href={suggestionReviewHref(ids.documentId, ids.suggestionId)}
              className="inline-flex min-h-[44px] items-center gap-1 text-[12px] font-medium underline underline-offset-2">
              {REVIEW_IN_DOCUMENT}
              <ExternalLink size={12} strokeWidth={1.7} aria-hidden="true" />
            </Link>
          </div>
        </>
      )}
    </section>
  );
}
