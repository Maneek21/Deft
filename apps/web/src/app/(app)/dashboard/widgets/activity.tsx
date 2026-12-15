'use client';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import { fmtActivityParts, HOME_NOTE, HOME_ROW } from '../lib/shared';
import { PersonAvatar } from '@/components/person-avatar';
import { RecordKey } from '@/components/record-key';
import { formatRelativeCompact } from '@/lib/time';

function ActivityWidget(_props: WidgetProps) {
  const { core, coreError } = useDashboardData();
  if (coreError || !core) {
    return (
      <p role="alert" className={HOME_NOTE}>
        Couldn’t load activity.
      </p>
    );
  }
  if (core.recent_activity.length === 0) {
    return <p className={HOME_NOTE}>No recent activity.</p>;
  }
  return (
    <div className="flex flex-col">
      {core.recent_activity.slice(0, 8).map(a => {
        const { who, verb, task } = fmtActivityParts(a);
        return (
          <div key={a.id} className={HOME_ROW}>
            <PersonAvatar name={a.user_name ?? who} kind={a.user_kind} size={22} />
            <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--on-surface-variant)]">
              <span className="font-medium text-[var(--on-surface)]">{who}</span>
              {' '}{verb}{' '}
              {task && <RecordKey value={task} />}
            </span>
            <span className="deft-label deft-num shrink-0">{formatRelativeCompact(a.created_at)}</span>
          </div>
        );
      })}
    </div>
  );
}

export const activityDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.activity',
  title: 'Activity',
  description: 'Recent workspace activity from teammates.',
  category: 'activity',
  defaultSize: { w: 4, h: 4 },
  minSize: { w: 3, h: 3 },
  Component: ActivityWidget,
};
