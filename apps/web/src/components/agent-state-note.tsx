import type { AgentStateLabel } from '@/lib/agent-state';

/** "Paused", "Stopped" or "Over budget" beside an agent's name; nothing for an agent that can work. */
export function AgentStateNote({ state, className }: { state?: AgentStateLabel | null; className?: string }) {
  if (!state) return null;
  return (
    <span className={`flex-shrink-0 text-[11px] font-medium ${className ?? ''}`} style={{ color: 'var(--on-surface-variant)' }}>
      {state}
    </span>
  );
}
