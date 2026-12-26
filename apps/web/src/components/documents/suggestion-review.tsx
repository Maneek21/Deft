'use client';

// The review of an agent's suggested edit, on the document page (spec 5.7;
// plan Task M9; DOCS-UI U6, design 3.8). Opened from the suggestion banner's
// "Review changes", or by /d/<id>?review=<sid> (the approval card's "Review in
// document").
// - On a desktop it is `SuggestionReviewPanel`, the body of the 380 px column
//   that takes the right panel's place: the summary, who it is from, one row
//   per change (SuggestionChangeList), and a footer with one primary button
//   ("Accept all", "Accept {n} of {m}", or disabled "Choose a change to
//   accept"), "Reject", and the line saying how agent edits land for the
//   viewer (their own GET /api/document-settings).
// - On a phone it is `SuggestionReviewBar`: a bar fixed to the bottom with
//   "{n} of {m} changes", "List" (a bottom sheet with the same list, the same
//   primary button and "Reject") and the same primary button.
// The page holds which changes are ticked and which one was last activated,
// so the live editor draws the same selection in place (U5's preview); each
// component tells the page what it shows through `onShown`, null whenever
// nothing may be drawn.
//
// Only the person who asked reviews it: M6's review route answers anyone
// else 403 NOT_REQUESTER (or 404), and the review says so without any of the
// edit, drops it from the cache, and reports nothing shown, so the editor
// drops it at once (fix round 1, I1). Applying sends the revision the review
// was read at; when the document has moved on (409 REVISION_CHANGED) the
// review is read again and the person is told (carry-forward 2), and while
// that reload fails nothing of the old revision shows (fix round 1, I5).

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import useSWR, { useSWRConfig } from 'swr';
import { List, X } from 'lucide-react';
import { api } from '@/lib/api';
import { HttpError } from '@/lib/drive-actions';
import { formatRelative } from '@/lib/time';
import { AppBottomSheet } from '@/components/overlay-primitives';
import { Callout } from '@/components/controls/callout';
import { acceptLabel, AGENT_EDIT_MODE_LABEL, REJECT, SUGGESTED_CHANGES, type AgentEditMode } from '@/lib/document-copy';
import {
  applySuggestionBlocks, handleApplyOutcome, inDisplayOrder, pointByPoint, rejectSuggestionReview, REVISION_CHANGED_NOTICE, REVISION_REFRESH_FAILED_NOTICE,
  type SuggestionReview,
} from '@/lib/suggestion-review';
import { SuggestionChangeList } from './suggestion-change-list';
import { documentSettingsKey, documentSuggestionKey, fetchScopedJson, type SessionScope } from './document-keys';

const SETTLED: Record<string, string> = {
  accepted: 'This suggestion was already accepted.',
  partially_accepted: 'This suggestion was already accepted in part.',
  rejected: 'This suggestion was rejected.',
  expired: 'This suggestion expired without review.',
  cancelled: 'This suggestion was cancelled.',
};

/** What a read-only page (live editing off, busy, paused) says above the list: nothing is drawn in the document. */
export const SHOWN_HERE_ONLY = 'Live editing is off, so the changes are shown here only.';

/** A refusal from the review route: the person can't review it (403) or it isn't there for them (404). */
export const isReviewRefusal = (error: unknown): error is HttpError => error instanceof HttpError && (error.status === 403 || error.status === 404);

function refusalText(error: unknown): string {
  if (error instanceof HttpError && error.status === 403) return 'Only the person who asked for this edit can review it.';
  if (error instanceof HttpError && error.status === 404) return 'This suggestion isn’t available any more.';
  return 'Could not load the suggestion. Check your connection and try again.';
}

export type SuggestionReviewProps = {
  documentId: string;
  suggestionId: string;
  scope: SessionScope;
  /** The agent that made it, named through the viewer's members list; null when unknown ("an agent"), and not given
   * while that is still being read: the line that names it waits. */
  agentName?: string | null;
  /** The changes the person unticked (the page holds the selection; every change starts ticked). */
  unticked: ReadonlySet<string>;
  onToggle: (blockId: string) => void;
  /** The change last activated (its number, 1..m), or null. */
  activeIndex?: number | null;
  /** A row was activated: its change's number, 1..m. */
  onActivate?: (index: number) => void;
  /** The review now shown, or null while it loads, is refused, can't be read again, or after it closes. */
  onShown?: (review: SuggestionReview | null) => void;
  /** No live editor (live editing off, busy, paused): the changes show only here. */
  readOnly?: boolean;
  /**
   * The changes' ids in document order, from the live editor (polish2 P1: suggestionDisplayOrder): the rows are listed and
   * numbered in it, as the document's markers are. Null or absent: review order. Activation still names the review's number.
   */
  displayOrder?: readonly string[] | null;
  onClose: () => void;
  /** The suggestion was accepted or rejected: what to tell the person. */
  onSettled: (message: string) => void;
};

/** Who made the suggestion and when, the same line on a desktop, in the phone's bar and in its list. */
function Byline({ agentName, suggestion, className }: { agentName?: string | null; suggestion: SuggestionReview | undefined; className: string }) {
  if (!suggestion || agentName === undefined) return null;
  return (
    <p data-suggestion-byline="" className={`break-words text-[12px] leading-4 text-[var(--on-surface-variant)] ${className}`}>
      From {agentName ?? 'an agent'} · {formatRelative(suggestion.created_at)}
    </p>
  );
}

type Busy = 'accept' | 'reject' | 'reload' | null;

/** The review's state and actions, shared by the desktop panel and the phone bar. */
function useSuggestionReview({ documentId, suggestionId, scope, unticked, onShown, onSettled }: SuggestionReviewProps) {
  const key = documentSuggestionKey(scope, documentId, suggestionId);
  const { mutate: mutateCache } = useSWRConfig();
  const review = useSWR<{ suggestion: SuggestionReview }>(key, fetchScopedJson, {
    revalidateOnFocus: false, shouldRetryOnError: false,
  });
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Fix round 1 (I1): once the route refuses (403, 404), nothing of the review shows again, even what was cached (rule C4).
  const [refusal, setRefusal] = useState<string | null>(null);
  if (!refusal && isReviewRefusal(review.error)) setRefusal(refusalText(review.error));
  useEffect(() => {
    // The cached review leaves the cache too, so nothing else can draw it.
    if (refusal && key) void mutateCache(key, undefined, { revalidate: false });
  }, [refusal, key, mutateCache]);
  // Fix round 1 (I5): the document moved on and the review couldn't be read again: the old revision isn't shown as current.
  const [stale, setStale] = useState(false);
  const read = review.data?.suggestion;
  const changes = useMemo(() => (read ? pointByPoint(read) : undefined), [read]);
  const suggestion = refusal || stale ? undefined : changes;
  const blocks = suggestion?.blocks ?? [];
  const selected = new Set(blocks.map((block) => block.block_id).filter((id) => !unticked.has(id)));
  const pending = suggestion?.status === 'pending';

  // The page learns what is shown (and that nothing is, at once, on a refusal or when this closes).
  const onShownRef = useRef(onShown);
  useEffect(() => { onShownRef.current = onShown; });
  const shown = suggestion ?? null;
  useEffect(() => { onShownRef.current?.(shown); }, [shown]);
  useEffect(() => () => onShownRef.current?.(null), []);

  /**
   * Reads the review again (a fresh GET, never the cache). True once the new
   * revision is shown; false when it couldn't be read, and then the old one
   * stays hidden (`stale`) until a reload works.
   */
  const reload = async (): Promise<boolean> => {
    if (!key) return false;
    setStale(true);
    try {
      const fresh = await fetchScopedJson<{ suggestion: SuggestionReview }>(key);
      await review.mutate(fresh, { revalidate: false });
      setStale(false);
      return true;
    } catch (error) {
      if (isReviewRefusal(error)) setRefusal(refusalText(error));
      return false;
    }
  };

  /** The one primary: every change ticked sends 'all', otherwise the ticked ones. */
  const accept = async () => {
    if (!suggestion || busy || selected.size === 0) return;
    setBusy('accept');
    setNotice(null);
    const blockIds = selected.size === blocks.length ? 'all' : blocks.map((block) => block.block_id).filter((id) => selected.has(id));
    const outcome = await applySuggestionBlocks(api, { documentId, review: suggestion, blockIds });
    // The document moved on: the review is read again, at the new revision, then the person is told (carry-forward 2);
    // a reload that fails says so (fix round 1, I5).
    await handleApplyOutcome(outcome, blocks.length, { reload, settled: onSettled, say: setNotice });
    setBusy(null);
  };

  const loadAgain = async () => {
    if (busy) return;
    setBusy('reload');
    setNotice(null);
    setNotice((await reload()) ? REVISION_CHANGED_NOTICE : REVISION_REFRESH_FAILED_NOTICE);
    setBusy(null);
  };

  const reject = async () => {
    if (!suggestion || busy) return;
    setBusy('reject');
    setNotice(null);
    const outcome = await rejectSuggestionReview(api, documentId, suggestion.id);
    setBusy(null);
    if (outcome.ok) onSettled('Rejected. The document is unchanged.');
    else setNotice(outcome.message);
  };

  // What shows in place of the list when there is no pending review to act on.
  let state: ReactNode = null;
  if (refusal) {
    state = <Callout tone="warn" urgent>{refusal}</Callout>;
  } else if (stale) {
    state = (
      <button type="button" onClick={() => { void loadAgain(); }} disabled={busy !== null} className="deft-btn deft-btn-secondary">
        {busy === 'reload' ? 'Loading…' : 'Load the changes again'}
      </button>
    );
  } else if (review.error && !suggestion) {
    state = <Callout tone="warn">{refusalText(review.error)}</Callout>;
  } else if (!suggestion) {
    state = <p className="text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>;
  } else if (!pending) {
    state = <Callout tone="info">{SETTLED[suggestion.status] ?? 'This suggestion is no longer waiting for review.'}</Callout>;
  }

  const primary = (
    <button type="button" onClick={() => { void accept(); }} disabled={busy !== null || selected.size === 0}
      className="deft-btn deft-btn-primary">
      {busy === 'accept' ? 'Accepting…' : acceptLabel(selected.size, blocks.length)}
    </button>
  );
  const rejectButton = (
    <button type="button" onClick={() => { void reject(); }} disabled={busy !== null} className="deft-btn deft-btn-secondary">
      {busy === 'reject' ? 'Rejecting…' : REJECT}
    </button>
  );

  return { suggestion, blocks, selected, pending, busy, notice, state, primary, rejectButton };
}

/**
 * The change list in document order (polish2 P1). The rows' numbers are their places in that order, as the markers in
 * the document are; activating one still tells the page the change's review number, the identity the editor uses.
 */
function OrderedChangeList({ blocks, displayOrder, selected, busy, onToggle, activeIndex, onActivate }: {
  blocks: SuggestionReview['blocks']; displayOrder?: readonly string[] | null; selected: ReadonlySet<string>; busy: boolean;
  onToggle: (blockId: string) => void; activeIndex?: number | null; onActivate?: (index: number) => void;
}) {
  const shown = inDisplayOrder(blocks, displayOrder);
  const reviewNumber = (blockId: string) => blocks.findIndex((block) => block.block_id === blockId) + 1;
  const activeId = activeIndex ? blocks[activeIndex - 1]?.block_id : undefined;
  const shownActive = activeId === undefined ? -1 : shown.findIndex((block) => block.block_id === activeId);
  return (
    <SuggestionChangeList blocks={shown} selected={selected} density="comfortable" disabled={busy}
      onToggle={onToggle} onActivate={onActivate ? (_index, blockId) => onActivate(reviewNumber(blockId)) : undefined}
      activeIndex={shownActive >= 0 ? shownActive : null} />
  );
}
/** "Agent edits land for you as “{mode}”. Change": the viewer's own setting; nothing while it loads or on an error. */
function ModeLine({ scope }: { scope: SessionScope }) {
  const settings = useSWR<{ agent_edit_mode?: unknown }>(documentSettingsKey(scope), fetchScopedJson, {
    revalidateOnFocus: false, shouldRetryOnError: false,
  });
  const mode = settings.data?.agent_edit_mode;
  if (settings.error || typeof mode !== 'string' || !Object.prototype.hasOwnProperty.call(AGENT_EDIT_MODE_LABEL, mode)) return null;
  return (
    <p className="mt-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
      Agent edits land for you as “{AGENT_EDIT_MODE_LABEL[mode as AgentEditMode]}”.{' '}
      <Link href="/settings/documents#agent-edits" className="font-medium underline-offset-2 hover:underline" style={{ color: 'var(--primary)' }}>Change</Link>
    </p>
  );
}

function ReadOnlyLine() {
  return <p className="px-4 pb-1 pt-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{SHOWN_HERE_ONLY}</p>;
}

/** The desktop review: the body of the page's 380 px column. */
export function SuggestionReviewPanel(props: SuggestionReviewProps) {
  const { scope, agentName, onToggle, activeIndex, onActivate, readOnly, onClose, displayOrder } = props;
  const { suggestion, blocks, selected, pending, busy, notice, state, primary, rejectButton } = useSuggestionReview(props);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-w-0 items-center gap-2 px-4 pb-1 pt-3">
        <h2 className="deft-section-title min-w-0 flex-1" style={{ color: 'var(--on-surface)' }}>{SUGGESTED_CHANGES}</h2>
        <button type="button" onClick={onClose} aria-label="Close review"
          className="deft-icon-button flex-shrink-0">
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        {suggestion && (
          <div className="min-w-0 px-4 pb-2">
            {suggestion.summary && <p className="break-words text-[13px]" style={{ color: 'var(--on-surface)' }}>{suggestion.summary}</p>}
            <Byline agentName={agentName} suggestion={suggestion} className="mt-0.5" />
          </div>
        )}
        {notice && <div className="px-4 pb-2"><Callout tone="warn" urgent>{notice}</Callout></div>}
        {state ? (
          <div className="px-4 py-2">{state}</div>
        ) : (
          <>
            {readOnly && <ReadOnlyLine />}
            <OrderedChangeList blocks={blocks} displayOrder={displayOrder} selected={selected} busy={busy !== null}
              onToggle={onToggle} onActivate={onActivate} activeIndex={activeIndex} />
          </>
        )}
      </div>
      {pending && !state && (
        <div className="min-w-0 px-4 pb-3 pt-3" style={{ borderTop: '1px solid var(--ghost-border)', background: 'var(--surface)' }}>
          <div className="flex flex-wrap items-center gap-2">
            {primary}
            {rejectButton}
          </div>
          <ModeLine scope={scope} />
        </div>
      )}
    </div>
  );
}

/** The phone review: a bar fixed to the bottom, and "List" for the changes in a bottom sheet. */
export function SuggestionReviewBar(props: SuggestionReviewProps) {
  const { agentName, onToggle, activeIndex, onActivate, readOnly, onClose, displayOrder } = props;
  const { suggestion, blocks, selected, pending, busy, notice, state, primary, rejectButton } = useSuggestionReview(props);
  const [listOpen, setListOpen] = useState(false);
  const close = (
    <button type="button" onClick={onClose} aria-label="Close review"
      className="deft-icon-button flex-shrink-0">
      <X size={16} aria-hidden="true" />
    </button>
  );
  return (
    <>
      <div role="region" aria-label={SUGGESTED_CHANGES} className="fixed inset-x-0 bottom-0 z-40 min-w-0 px-4 pt-2.5"
        style={{ background: 'var(--surface-container)', borderTop: '1px solid var(--ghost-border)', boxShadow: 'var(--shadow-pop)', paddingBottom: 'max(env(safe-area-inset-bottom), 10px)' }}>
        {notice && <div className="mb-2"><Callout tone="warn" urgent>{notice}</Callout></div>}
        <Byline agentName={agentName} suggestion={suggestion} className="mb-1.5" />
        {pending && !state ? (
          // Fix round 1 (U6 review): the count is never cut short. When it and the buttons don't fit on one line (the
          // longer "Choose a change to accept"), the buttons wrap below it, right-aligned.
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <p data-suggestion-count="" className="flex-shrink-0 whitespace-nowrap text-[13px]" style={{ color: 'var(--on-surface)' }}>
              <b>{selected.size} of {blocks.length}</b> changes
            </p>
            <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
              <button type="button" onClick={() => setListOpen(true)} className="deft-btn deft-btn-secondary flex-shrink-0">
                <List size={15} aria-hidden="true" />
                List
              </button>
              {primary}
              {close}
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <div className="min-w-0 flex-1">{state}</div>
            {close}
          </div>
        )}
      </div>
      {/* Polish2 D3: the sheet's footer has the desktop panel's pair (the primary, then Reject), so Accept isn't left on
          the bar behind the open sheet. */}
      <AppBottomSheet open={listOpen && pending && !state} onClose={() => setListOpen(false)} title={SUGGESTED_CHANGES}
        footer={<div className="flex flex-wrap items-center gap-2">{primary}{rejectButton}</div>}>
        <div className="min-w-0">
          <Byline agentName={agentName} suggestion={suggestion} className="px-4 pb-1" />
          {readOnly && <ReadOnlyLine />}
          <OrderedChangeList blocks={blocks} displayOrder={displayOrder} selected={selected} busy={busy !== null}
            onToggle={onToggle}
            onActivate={onActivate ? (index) => { setListOpen(false); onActivate(index); } : undefined}
            activeIndex={activeIndex} />
        </div>
      </AppBottomSheet>
    </>
  );
}
