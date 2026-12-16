'use client';
import Link from 'next/link';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import { bucketMyWorkTasks, MY_WORK_STATUSES } from '../lib/dashboard-helpers';
import { HOME_NOTE, PRI_COLOR, PRI_LABEL, statusLabel } from '../lib/shared';
import { RecordKey } from '@/components/record-key';
import { formatDueDate } from '@/lib/due-date';
import { StatusMark } from '@/components/status-mark';

function MyWorkWidget(_props: WidgetProps) {
  const { core, coreError } = useDashboardData();
  if (coreError || !core) {
    return (
      <p role="alert" className={HOME_NOTE}>
        Couldn’t load your tasks.
      </p>
    );
  }
  const kanban = bucketMyWorkTasks(core.my_work ?? []);

  return (
    <div className="my-work-container" style={{ height: '100%' }}>
      <div className="my-work-grid">
      {MY_WORK_STATUSES.map(status => {
        const items = kanban[status] || [];
        return (
          <div key={status} style={{ minWidth: 0 }}>
            <div className="mb-2.5 flex items-center gap-2 border-b border-[var(--ghost-border)] pb-2">
              <StatusMark status={status} size={13} decorative />
              <span className="text-[13px] font-semibold text-[var(--on-surface)]">{statusLabel(status)}</span>
              <span className="flex-1" />
              <span className="deft-count">{items.length}</span>
            </div>
            <div className="flex flex-col gap-1.5">
              {items.slice(0, 5).map(t => (
                <Link key={t.id} href={`/tasks?task=${t.project_prefix}-${t.number}`} className="block rounded-[var(--radius-md)] border border-[var(--ghost-border)] bg-[var(--surface)] px-2.5 py-2 text-[var(--on-surface)] no-underline hover:border-[var(--outline-variant)]">
                  <div className="mb-1 flex items-center gap-1.5">
                    <span className="h-1 w-1 rounded-full" style={{ background: PRI_COLOR[t.priority] }} />
                    <RecordKey value={`${t.project_prefix}-${t.number}`} />
                    <span className="flex-1" />
                    <span className="text-[11px] font-semibold" style={{ color: PRI_COLOR[t.priority] }}>{PRI_LABEL[t.priority]}</span>
                  </div>
                  <div className="line-clamp-2 text-[13px] leading-[18px]">{t.title}</div>
                  {t.due_date && (
                    <div className="deft-label mt-1">
                      {formatDueDate(t.due_date, { month: 'short', day: 'numeric' })}
                    </div>
                  )}
                </Link>
              ))}
              {items.length === 0 && (
                <p className="m-0 py-3.5 text-center text-[12px] text-[var(--on-surface-variant)]">
                  {status === 'backlog' ? 'Nothing in backlog' :
                    status === 'todo' ? 'Nothing queued' :
                    status === 'in_progress' ? 'Nothing in flight' : 'Nothing in review'}
                </p>
              )}
              {items.length > 5 && (
                <p className="m-0.5 text-center text-[11px] text-[var(--on-surface-variant)]">
                  + {items.length - 5} more
                </p>
              )}
            </div>
          </div>
        );
      })}
      </div>
    </div>
  );
}

export const myWorkDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.my-work',
  title: 'My work',
  description: 'Your kanban — backlog, to do, in progress, in review.',
  category: 'work',
  defaultSize: { w: 8, h: 5 },
  minSize: { w: 5, h: 4 },
  Component: MyWorkWidget,
};
