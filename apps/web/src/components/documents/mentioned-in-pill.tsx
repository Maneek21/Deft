'use client';

// Compact "Mentioned in N places" pill rendered directly under the document
// title (next to EditedLine), kept out of DocumentHeader actions. Opens the
// existing backlinks panel (MentionsPanel).

import { ArrowUpRight } from 'lucide-react';

/** Exact label shown in the under-title backlinks pill. */
export function mentionedInLabel(count: number): string {
  return count === 1 ? 'Mentioned in 1 place' : `Mentioned in ${count} places`;
}

export function MentionedInPill({ count, active, onClick }: {
  count: number;
  active: boolean;
  onClick: () => void;
}) {
  if (count <= 0) return null;
  const label = mentionedInLabel(count);
  return (
    <button
      type="button"
      data-print-hide=""
      aria-pressed={active}
      onClick={onClick}
      className="deft-control inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] font-medium transition-colors print:hidden hover:bg-[var(--surface-container-high,var(--surface-container))]"
      style={{
        background: active ? 'var(--surface-container-high, var(--surface-container))' : 'var(--surface-container)',
        color: active ? 'var(--on-surface)' : 'var(--on-surface-variant)',
        border: '1px solid var(--outline-variant)',
      }}
    >
      <ArrowUpRight size={13} strokeWidth={1.75} aria-hidden />
      <span>{label}</span>
    </button>
  );
}
