import type { AgentStateLabel } from '@/lib/agent-state';

/** Status beside an agent's name. A ready agent needs no note. */
export function AgentStateNote({ state, className }: { state?: AgentStateLabel | null; className?: string }) {
  if (!state) return null;
  return (
    <span className={`flex-shrink-0 text-[11px] font-medium ${className ?? ''}`} style={{ color: 'var(--on-surface-variant)' }}>
      {state}
    </span>
  );
}
