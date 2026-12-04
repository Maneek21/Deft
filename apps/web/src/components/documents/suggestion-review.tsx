'use client';

// The review of an agent's suggested edit, on the document page (spec 5.7;
// plan Task M9). Opened from the suggestion banner, or by /d/<id>?review=<sid>
// (the approval card's "Review in document"). It shows the edit as tracked
// changes, block by block (before struck through, after inserted), each with
// a checkbox, a mark on a block someone has changed since, and "Accept
// selected", "Accept all" and "Reject".
//
// Only the person who asked reviews it: M6's review route answers anyone
// else 403 NOT_REQUESTER (or 404), and the panel says so without any of the
// edit. Applying sends the revision the review was read at; when the
// document has moved on (409 REVISION_CHANGED) the review is read again and
// the person is told (carry-forward 2).

import { useEffect, useState } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { X } from 'lucide-react';
import { api } from '@/lib/api';
import { HttpError } from '@/lib/drive-actions';
import {
  applySuggestionBlocks, handleApplyOutcome, rejectSuggestionReview, reviewModel, REVISION_CHANGED_NOTICE, REVISION_REFRESH_FAILED_NOTICE,
  type SuggestionReview,
} from '@/lib/suggestion-review';
import { BlockChange } from './document-edit-preview';
import { documentSuggestionKey, fetchScopedJson, type SessionScope } from './document-keys';

const STATE_LABEL = { added: 'Added', removed: 'Removed', changed: 'Changed' } as const;

const SETTLED: Record<string, string> = {
  accepted: 'This suggestion was already accepted.',
  partially_accepted: 'This suggestion was already accepted in part.',
  rejected: 'This suggestion was rejected.',
  expired: 'This suggestion expired without review.',
  cancelled: 'This suggestion was cancelled.',
};

/** A refusal from the review route: the person can't review it (403) or it isn't there for them (404). */
export const isReviewRefusal = (error: unknown): error is HttpError => error instanceof HttpError && (error.status === 403 || error.status === 404);

function refusalText(error: unknown): string {
  if (error instanceof HttpError && error.status === 403) return 'Only the person who asked for this edit can review it.';
  if (error instanceof HttpError && error.status === 404) return 'This suggestion isn’t available any more.';
  return 'Could not load the suggestion. Check your connection and try again.';
}

export function SuggestionReviewPanel({ documentId, suggestionId, scope, onClose, onSettled }: {
  documentId: string;
  suggestionId: string;
  scope: SessionScope;
  onClose: () => void;
  /** The suggestion was accepted or rejected: what to tell the person. */
  onSettled: (message: string) => void;
}) {
  const key = documentSuggestionKey(scope, documentId, suggestionId);
  const { mutate: mutateCache } = useSWRConfig();
  const review = useSWR<{ suggestion: SuggestionReview }>(key, fetchScopedJson, {
    revalidateOnFocus: false, shouldRetryOnError: false,
  });
  // Every block starts chosen; the person unticks what they don't want.
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<'selected' | 'all' | 'reject' | 'reload' | null>(null);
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
  const suggestion = refusal || stale ? undefined : review.data?.suggestion;
  const blocks = suggestion?.blocks ?? [];
  const selected = new Set(blocks.map((block) => block.block_id).filter((id) => !unticked.has(id)));
  const rows = suggestion ? reviewModel(suggestion, selected) : [];
  const pending = suggestion?.status === 'pending';

  const toggle = (blockId: string) => setUnticked((current) => {
    const next = new Set(current);
    if (next.has(blockId)) next.delete(blockId); else next.add(blockId);
    return next;
  });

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

  const apply = async (which: 'selected' | 'all') => {
    if (!suggestion || busy) return;
    setBusy(which);
    setNotice(null);
    const outcome = await applySuggestionBlocks(api, { documentId, review: suggestion, blockIds: which === 'all' ? 'all' : [...selected] });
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

  return (
    <section aria-label="Suggested changes" className="mb-4 min-w-0 rounded-xl p-3 md:p-4"
      style={{ background: 'var(--surface-container)', border: '1px solid color-mix(in srgb, var(--primary) 35%, var(--outline-variant))' }}>
      <div className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-[14px] font-semibold" style={{ color: 'var(--on-surface)' }}>Suggested changes</h2>
          {suggestion?.summary && (
            <p className="mt-0.5 break-words text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{suggestion.summary}</p>
          )}
        </div>
        <button type="button" onClick={onClose} aria-label="Close the review"
          className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md" style={{ color: 'var(--on-surface-variant)' }}>
          <X size={16} />
        </button>
      </div>

      {notice && (
        <p role="alert" className="mt-2 rounded-md px-2.5 py-1.5 text-[12px]"
          style={{ background: 'var(--danger-subtle)', color: 'var(--on-surface)', border: '1px solid var(--outline-variant)' }}>
          {notice}
        </p>
      )}

      {refusal ? (
        <p role="alert" className="mt-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{refusal}</p>
      ) : stale ? (
        <div className="mt-2">
          <button type="button" onClick={() => { void loadAgain(); }} disabled={busy !== null}
            className="min-h-[36px] rounded-md px-3 text-[13px] font-medium disabled:opacity-50"
            style={{ background: 'var(--surface)', color: 'var(--on-surface)', border: '1px solid var(--outline-variant)' }}>
            {busy === 'reload' ? 'Loading…' : 'Load the changes again'}
          </button>
        </div>
      ) : review.error && !suggestion ? (
        <p role="alert" className="mt-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{refusalText(review.error)}</p>
      ) : !suggestion ? (
        <p className="mt-2 text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>
      ) : !pending ? (
        <p className="mt-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{SETTLED[suggestion.status] ?? 'This suggestion is no longer waiting for review.'}</p>
      ) : (
        <>
          <ol className="mt-3 min-w-0 space-y-2">
            {rows.map((row, index) => {
              const block = blocks[index]!;
              return (
                <li key={row.blockId} className="min-w-0 rounded-lg p-2" style={{ background: 'var(--surface)', border: '1px solid var(--outline-variant)' }}>
                  <label className="flex min-h-[36px] min-w-0 cursor-pointer items-start gap-2.5">
                    <input type="checkbox" checked={row.selected} onChange={() => toggle(row.blockId)} disabled={busy !== null}
                      aria-label={`Accept this ${STATE_LABEL[row.state].toLowerCase()} block`} className="mt-1 h-4 w-4 flex-shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="mb-1 block text-[10px] font-semibold uppercase tracking-[0.04em]" style={{ color: 'var(--outline)' }}>
                        {STATE_LABEL[row.state]}
                      </span>
                      <BlockChange before={block.before} after={block.after} conflict={row.conflict} />
                    </span>
                  </label>
                </li>
              );
            })}
          </ol>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => { void apply('selected'); }} disabled={busy !== null || selected.size === 0}
              className="min-h-[36px] rounded-md px-3 text-[13px] font-semibold text-white disabled:opacity-50" style={{ background: 'var(--primary-container)' }}>
              {busy === 'selected' ? 'Accepting…' : 'Accept selected'}
            </button>
            <button type="button" onClick={() => { void apply('all'); }} disabled={busy !== null}
              className="min-h-[36px] rounded-md px-3 text-[13px] font-medium disabled:opacity-50"
              style={{ background: 'var(--surface)', color: 'var(--on-surface)', border: '1px solid var(--outline-variant)' }}>
              {busy === 'all' ? 'Accepting…' : 'Accept all'}
            </button>
            <button type="button" onClick={() => { void reject(); }} disabled={busy !== null}
              className="min-h-[36px] rounded-md px-3 text-[13px] font-medium disabled:opacity-50" style={{ color: 'var(--danger)' }}>
              {busy === 'reject' ? 'Rejecting…' : 'Reject'}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
