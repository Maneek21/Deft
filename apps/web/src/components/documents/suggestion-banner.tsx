'use client';

// The suggestion banner on the document page (spec 5.7, mockup 2; plan Task
// M9; DOCS-UI U6, design 3.8). Only the person who asked for an agent's edit
// sees "{agent} has {N} suggested changes for you", on the tint of an agent's
// edit with a 1px line all round, never a bar on one edge, and the agent's square (170) and the button "Review changes": M6's list gives each viewer their own pending
// suggestions in `mine`, and everyone else's only as a count and a name
// (`others`), so another person sees just that the edit is pending. The agent
// is named by id through the viewer's own members list, "An agent" when it is
// hidden from them.

import { PersonAvatar } from '@/components/person-avatar';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';
import { UNKNOWN_AGENT } from '@/lib/collab-people';
import { REVIEW_CHANGES } from '@/lib/document-copy';
import { suggestionBannerText, suggestionMaker, type SuggestionList } from '@/lib/suggestion-review';

export function SuggestionBanner({ suggestions, names, onReview }: {
  suggestions: SuggestionList | undefined;
  /** People the viewer may see, by id. */
  names: ReadonlyMap<string, string>;
  /** Opens the review of this suggestion (the oldest first). */
  onReview: (suggestionId: string) => void;
}) {
  const deftyUserId = useDeftyUserId();
  const mine = suggestions && Array.isArray(suggestions.mine) ? suggestions.mine : [];
  const others = suggestions && Array.isArray(suggestions.others) ? suggestions.others : [];
  if (mine.length > 0) {
    // The asker's own apps share the asker's id, so they are told apart by name.
    const agents = new Set(mine.map((s) => (s.app_name !== undefined ? `app:${s.app_name ?? ''}` : s.agent_user_id ?? '')));
    const agentId = agents.size === 1 ? mine[0]!.agent_user_id ?? null : null;
    const agent = agents.size === 1 ? suggestionMaker(mine[0]!, names) ?? UNKNOWN_AGENT : null;
    const count = mine.reduce((sum, s) => sum + (Number.isFinite(s.block_count) && s.block_count > 0 ? s.block_count : 1), 0);
    return (
      <div role="status" className="deft-agent-note mb-4 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-2 rounded-xl py-[11px] pl-4 pr-[13px] text-[13px] leading-[18px] text-[var(--on-surface)]">
        <PersonAvatar name={agent ?? 'Agents'} kind="agent" isDefty={!!agentId && agentId === deftyUserId} size={22} />
        <span className="min-w-0 flex-1 basis-40 break-words">{suggestionBannerText(agent, count)}</span>
        <button type="button" onClick={() => onReview(mine[0]!.id)} className="deft-btn deft-btn-primary deft-btn-sm flex-shrink-0">
          {REVIEW_CHANGES}
        </button>
      </div>
    );
  }
  if (others.length === 0) return null;
  return (
    <div className="mb-3 flex min-w-0 flex-col gap-0.5 text-[12px] leading-[16px] text-[var(--on-surface-variant)]">
      {others.map((group, index) => (
        <p key={`${group.asker_name}:${index}`} className="break-words">
          {group.pending} suggested edit{group.pending === 1 ? ' is' : 's are'} waiting for {group.asker_name}&apos;s review
        </p>
      ))}
    </div>
  );
}
