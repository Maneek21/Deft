'use client';

/**
 * The word "Agent" beside an agent's name, the same everywhere: chat, the
 * sidebar, member lists and pickers. A channel webhook is not an agent.
 */
export function AIBadge({ className }: { className?: string }) {
  return (
    <span
      className={`inline-flex flex-shrink-0 items-center rounded-full px-1.5 text-[11px] font-medium leading-4 ${className ?? ''}`}
      style={{ background: 'var(--muted-bg)', color: 'var(--on-surface-variant)' }}
    >
      Agent
    </span>
  );
}
