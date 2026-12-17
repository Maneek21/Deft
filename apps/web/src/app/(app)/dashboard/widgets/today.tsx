'use client';
import Link from 'next/link';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import type { Task } from '../lib/facade';
import { HOME_NOTE, HOME_ROW, HOME_ROW_LINK, HomePill, PriorityTag } from '../lib/shared';
import { RecordKey } from '@/components/record-key';
import { StatusMark } from '@/components/status-mark';
import { dueDateAsLocalDay } from '@/lib/due-date';

function TaskRow({ t, overdue }: { t: Task; overdue: boolean }) {
  const due = dueDateAsLocalDay(t.due_date);
  return (
    <Link href={`/tasks?task=${t.project_prefix}-${t.number}`} className={`today-task-row ${HOME_ROW} ${HOME_ROW_LINK}`}>
      <StatusMark status={t.status} size={15} />
      <div className="today-task-body">
        <span className="today-task-title">{t.title}</span>
        <div className="today-task-meta">
          <PriorityTag priority={t.priority} />
          {overdue && <HomePill tone="blocked">Overdue</HomePill>}
          <RecordKey value={`${t.project_prefix}-${t.number}`} />
          {due && <span className="deft-label">{due.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>}
        </div>
      </div>
    </Link>
  );
}

function TodayWidget(_props: WidgetProps) {
  const { core, coreError } = useDashboardData();
  if (coreError || !core) {
    return (
      <p role="alert" className={HOME_NOTE}>
        Couldn’t load today’s tasks.
      </p>
    );
  }
  const seen = new Set<string>();
  const todayUnique = [...core.overdue, ...core.due_today]
    .filter(t => { if (seen.has(t.id)) return false; seen.add(t.id); return true; })
    .sort((a, b) => {
      const o: Record<string, number> = { p0: 0, p1: 1, p2: 2, p3: 3 };
      return (o[a.priority] ?? 3) - (o[b.priority] ?? 3);
    });
  const laterThisWeek = core.due_this_week.filter(t => t.status !== 'done').length;

  if (todayUnique.length === 0) {
    return (
      <div className="py-7 text-center">
        <p className="m-0 text-[14px] font-medium text-[var(--on-surface)]">
          Nothing due today.
        </p>
        <p className="mb-0 mt-1 text-[13px] text-[var(--on-surface-variant)]">
          {laterThisWeek > 0
            ? `${laterThisWeek} task${laterThisWeek === 1 ? '' : 's'} due later this week.`
            : 'Nothing else on the horizon.'}
        </p>
      </div>
    );
  }
  return (
    <div className="today-widget-container">
      {todayUnique.slice(0, 10).map(t => (
        <TaskRow key={t.id} t={t} overdue={core.overdue.some(o => o.id === t.id)} />
      ))}
    </div>
  );
}

export const todayDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.today',
  title: 'Today',
  description: 'Overdue + tasks due today, priority-sorted.',
  category: 'work',
  defaultSize: { w: 8, h: 4 },
  minSize: { w: 4, h: 3 },
  Component: TodayWidget,
};
