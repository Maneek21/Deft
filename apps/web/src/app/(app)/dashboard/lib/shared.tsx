'use client';

/**
 * Shared helpers used by multiple widgets. Kept here (not inside /widgets)
 * because importing widget → widget would create cycles and because these are
 * display utilities, not part of the widget contract.
 */
import type { Activity, AgentActivity } from './facade';
import { CheckCircle2, CircleMinus, MessageSquare, FileText, CalendarDays, Zap } from 'lucide-react';
import { statusLabel } from '@/lib/task-status-labels';
import { agentActivityCopy } from '@/lib/agent-activity-copy';
import { PRIORITY_VISUALS, priorityVisual } from '@/lib/task-visuals';

export const PRI_COLOR: Record<string, string> = Object.fromEntries(
  Object.entries(PRIORITY_VISUALS).map(([priority, visual]) => [priority, visual.fg]),
);

export const PRI_LABEL: Record<string, string> = { p0: 'P0', p1: 'P1', p2: 'P2', p3: 'P3' };

/** One row of a Home card: 40px, a hairline under all but the last. */
export const HOME_ROW = 'flex min-h-[40px] w-full min-w-0 items-center gap-2.5 border-b border-[var(--ghost-border)] py-1 text-left text-[14px] leading-5 text-[var(--on-surface)] last:border-b-0';
/** Added to a row that opens something. The ring is inside, where the card cannot cut it off. */
export const HOME_ROW_LINK = 'no-underline hover:bg-[var(--bg-hover)] focus-visible:-outline-offset-2 max-[720px]:min-h-[44px]';
/** The quiet line a card shows while loading, empty or unable to load. */
export const HOME_NOTE = 'm-0 py-2 text-[13px] leading-[18px] text-[var(--on-surface-variant)]';

/** A word on a soft fill, at the end of a row. */
export function HomePill({ tone, children }: { tone: 'blocked'; children: string }) {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-semibold leading-4"
      style={{ color: `var(--status-${tone}-fg)`, background: `var(--status-${tone}-bg)` }}
    >
      <CircleMinus size={12} aria-hidden="true" />
      {children}
    </span>
  );
}

/** The written priority on its fixed pair. P2 and P3 share a colour, so the word is what tells them apart. */
export function PriorityTag({ priority }: { priority: string | null | undefined }) {
  const visual = priorityVisual(priority);
  if (!visual.label) return null;
  return (
    <span
      className="flex-shrink-0 px-1.5 text-[11px] font-semibold"
      style={{ color: visual.fg, background: visual.bg, borderRadius: 'var(--radius-sm)' }}
    >
      {visual.label}
    </span>
  );
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return (
    (parts[0]?.[0] || '') + (parts[1]?.[0] || '')
  ).toUpperCase() || name.slice(0, 2).toUpperCase();
}

export function fmtActivityParts(a: Activity): { who: string; verb: string; task: string } {
  const task = a.task_prefix && a.task_number ? `${a.task_prefix}-${a.task_number}` : '';
  const who = a.user_name?.split(' ')[0] || 'Someone';
  if (a.action === 'created') return { who, verb: 'created', task };
  if (a.action === 'status_changed') return { who, verb: `moved to ${statusLabel(a.new_value || '')}`, task };
  if (a.action === 'assigned') return { who, verb: 'was assigned', task };
  if (a.action === 'priority_changed') return { who, verb: 'changed priority on', task };
  if (a.action === 'commented') return { who, verb: 'commented on', task };
  return { who, verb: 'updated', task };
}

export function fmtAgentAction(a: AgentActivity): string {
  return agentActivityCopy(a);
}

export function agentActionIcon(action: string) {
  if (action.includes('task')) return <CheckCircle2 size={11} />;
  if (action.includes('message')) return <MessageSquare size={11} />;
  if (action.includes('knowledge') || action.includes('wiki')) return <FileText size={11} />;
  if (action.includes('calendar')) return <CalendarDays size={11} />;
  return <Zap size={11} />;
}

export { statusLabel };
