'use client';

// The suggestion banner on the document page (spec 5.7, mockup 2; plan Task
// M9). Only the person who asked for an agent's edit sees "{agent} has {N}
// suggested changes for you · Review": M6's list gives each viewer their own
// pending suggestions in `mine`, and everyone else's only as a count and a
// name (`others`), so another person sees just that the edit is pending. The
// agent is named by id through the viewer's own members list, "A
// collaborator" when it is hidden from them.

import { collaboratorName } from '@/lib/collab-people';
import { suggestionBannerText, type SuggestionList } from '@/lib/suggestion-review';

export function SuggestionBanner({ suggestions, names, onReview }: {
  suggestions: SuggestionList | undefined;
  /** People the viewer may see, by id. */
  names: ReadonlyMap<string, string>;
  /** Opens the review of this suggestion (the oldest first). */
  onReview: (suggestionId: string) => void;
}) {
  const mine = suggestions && Array.isArray(suggestions.mine) ? suggestions.mine : [];
  const others = suggestions && Array.isArray(suggestions.others) ? suggestions.others : [];
  if (mine.length > 0) {
    const agents = new Set(mine.map((s) => s.agent_user_id ?? ''));
    const agent = agents.size === 1 ? collaboratorName(names, [...agents][0] || null) : null;
    const count = mine.reduce((sum, s) => sum + (Number.isFinite(s.block_count) && s.block_count > 0 ? s.block_count : 1), 0);
    return (
      <div role="status" data-testid="suggestion-banner"
        className="mb-3 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-3 py-2 text-[13px]"
        style={{
          background: 'color-mix(in srgb, var(--primary) 11%, transparent)',
          border: '1px solid color-mix(in srgb, var(--primary) 35%, transparent)',
          color: 'var(--on-surface)',
        }}>
        <span className="min-w-0 break-words">{suggestionBannerText(agent, count)}</span>
        <span aria-hidden="true" style={{ color: 'var(--on-surface-variant)' }}>·</span>
        <button type="button" onClick={() => onReview(mine[0]!.id)}
          className="-mx-1 min-h-[32px] flex-shrink-0 whitespace-nowrap rounded-md px-1 text-[13px] font-semibold"
          style={{ color: 'var(--primary)' }}>
          Review
        </button>
      </div>
    );
  }
  if (others.length === 0) return null;
  return (
    <div className="mb-3 flex min-w-0 flex-col gap-0.5 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
      {others.map((group, index) => (
        <p key={`${group.asker_name}:${index}`} className="break-words">
          {group.pending} suggested edit{group.pending === 1 ? ' is' : 's are'} waiting for {group.asker_name}&apos;s review
        </p>
      ))}
    </div>
  );
}
