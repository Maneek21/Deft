'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { AlertTriangle, BookOpen, OctagonMinus } from 'lucide-react';
import { PersonAvatar } from '@/components/person-avatar';
import { getAgentActionProposerName } from '@/lib/agent-action-presentation';
import { StatusMark } from '@/components/status-mark';
import { attentionChipKeys } from './lib/attention-chip-key';
import { formatAttentionTitle } from './lib/dashboard-helpers';
import { HOME_ROW, HOME_ROW_LINK, HomePill, PriorityTag } from './lib/shared';
import type { DashboardAgentActivity, DashboardAttention, Task } from './lib/facade';

/** The mark at the start of a row: whose request it is, or the task's status. */
function mark(item: DashboardAttention, task: Task | undefined, action: DashboardAgentActivity | undefined): ReactNode {
  if (item.kind === 'agent_approval') {
    if (action?.proposer === 'user') return <PersonAvatar name={action.requested_by_name || 'Workspace user'} size={22} />;
    // Defty only where the server says so. Without its word, an agent.
    return <PersonAvatar kind="agent" isDefty={action?.proposer === 'defty'} size={22} />;
  }
  if (item.kind === 'agent_error') return <AlertTriangle size={15} aria-hidden="true" className="shrink-0 text-[var(--danger)]" />;
  if (task) return <StatusMark status={task.status} size={15} />;
  if (item.kind === 'overdue_task') return <OctagonMinus size={15} aria-hidden="true" className="shrink-0 text-[var(--status-blocked-fg)]" />;
  return <BookOpen size={15} aria-hidden="true" className="shrink-0 text-[var(--outline)]" />;
}

/**
 * The row's words. Who asks is named from what the server says about the request, the same one the picture shows:
 * the title the dashboard sends calls every asker without an employee name "Agent".
 */
function words(item: DashboardAttention, action: DashboardAgentActivity | undefined): string {
  const title = formatAttentionTitle(item);
  const match = item.kind === 'agent_approval' || item.kind === 'agent_error' ? /^(.+?)( (?:needs approval|action failed)(?::.*)?)$/.exec(title) : null;
  if (!match) return title;
  const [, said, rest] = match as unknown as [string, string, string];
  const named = said === 'Agent' ? null : said;
  const who = action?.proposer ? getAgentActionProposerName({ ...action, params: {}, employee_name: action.employee_name || named }) : named ?? 'An agent';
  return `${who}${rest}`;
}

/** What the end of a row says: overdue, what to do about a request, or what kind of thing it is. */
function end(item: DashboardAttention): ReactNode {
  if (item.kind === 'overdue_task') return <HomePill tone="blocked">Overdue</HomePill>;
  if (item.kind === 'agent_approval') return <span className="deft-btn deft-btn-secondary deft-btn-sm shrink-0">Review</span>;
  if (item.kind === 'recent_decision') return <span className="deft-label shrink-0">Decision</span>;
  return null;
}

/**
 * The rows of Home's "Needs you" card: an overdue task, an agent action waiting
 * for approval or failed, a recent decision. A row with a link opens it; one
 * without is plain text. Each is keyed on the row it stands for
 * (attentionChipKey), so two rows that read the same stay two rows.
 */
export function AttentionChips({ items, tasks = [], activity = [] }: {
  items: readonly DashboardAttention[];
  tasks?: readonly Task[];
  /** The recent actions, which say who proposed the one a row stands for. */
  activity?: readonly DashboardAgentActivity[];
}) {
  if (items.length === 0) return null;
  const keys = attentionChipKeys(items);
  return (
    <div aria-label="Workspace attention" className="flex min-w-0 flex-col">
      {items.map((item, position) => {
        const task = item.task_id ? tasks.find((candidate) => candidate.id === item.task_id) : undefined;
        const action = item.action_id ? activity.find((candidate) => candidate.id === item.action_id) : undefined;
        const displayTitle = words(item, action);
        const title = <span data-row-title className="line-clamp-2 min-w-0 flex-1 break-words">{displayTitle}</span>;
        // A request that wants the whole of it read says so in words, not by a colour alone.
        const full = item.kind === 'agent_approval' && item.severity === 'critical';
        const row = (
          <>
            {mark(item, task, action)}
            {full ? (
              <span className="min-w-0 flex-1">
                {title}
                <span className="block text-[12px] font-semibold leading-4 text-[var(--status-blocked-fg)]">Full review</span>
              </span>
            ) : title}
            {task && <PriorityTag priority={task.priority} />}
            {end(item)}
          </>
        );
        const key = keys[position]!;

        if (!item.href) {
          return (
            <span key={key} className={HOME_ROW} title={displayTitle}>
              {row}
            </span>
          );
        }

        return (
          <Link key={key} href={item.href} className={`${HOME_ROW} ${HOME_ROW_LINK}`} title={displayTitle}>
            {row}
          </Link>
        );
      })}
    </div>
  );
}
