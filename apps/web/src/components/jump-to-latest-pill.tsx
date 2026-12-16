'use client';

// "Jump to latest" in a chat's message list (plan Task U14; design 3.5, O2).
// It sticks to the bottom of the scrolling list. Below `md` it sits at the
// right (a block-level `flex w-fit ml-auto`, held 16 px from the edge by
// sticky `right-4`), so it never covers a card's "Review in document"; from
// `md` up it is centred (sticky `left-1/2`, then shifted back by half its
// width). During a call it stands above the call strip. It is a `deft-btn deft-btn-sm`: 30 px on desktop as designed, and
// the 44 px floor on coarse pointers and phones (final review I5). It is a
// raised card, not a solid button: the message box's Send is the one solid
// button of the screen.

export const JUMP_TO_LATEST_CLASS = [
  'deft-btn deft-btn-sm deft-slim',
  'sticky bottom-[calc(var(--call-room,0px)+16px)] z-10 flex w-fit ml-auto right-4 left-auto translate-x-0',
  'md:ml-0 md:left-1/2 md:-translate-x-1/2 md:right-auto',
  'rounded-full px-3 text-[0.75rem] font-medium',
].join(' ');

/** `besidePanel`: a 400px panel lies over the right of the list, and the pill is centred in what is left. */
export function JumpToLatestPill({ onClick, besidePanel = false }: { onClick: () => void; besidePanel?: boolean }) {
  return (
    <button type="button" onClick={onClick} className={besidePanel ? JUMP_TO_LATEST_CLASS.replace('md:left-1/2', 'md:left-[calc(50%-200px)]') : JUMP_TO_LATEST_CLASS}
      style={{ background: 'var(--surface-container)', color: 'var(--primary)', border: '1px solid var(--ghost-border)', boxShadow: 'var(--shadow-pop)' }}>
      ↓ Jump to latest
    </button>
  );
}
