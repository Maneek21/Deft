'use client';
import Link from 'next/link';
import { Inbox } from 'lucide-react';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import { HOME_NOTE, HOME_ROW, HOME_ROW_LINK, PriorityTag } from '../lib/shared';
import { RecordKey } from '@/components/record-key';
import { StatusMark } from '@/components/status-mark';

function ReviewWidget(_props: WidgetProps) {
  const { core, coreError } = useDashboardData();
  if (coreError || !core) {
    return (
      <p role="alert" className={HOME_NOTE}>
        Couldn’t load tasks in review.
      </p>
    );
  }

  const items = core.my_work.filter(t => t.status === 'in_review').slice(0, 8);

  if (items.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-3 text-center text-[var(--on-surface-variant)]">
        <Inbox size={18} strokeWidth={1.6} className="mb-2 text-[var(--outline)]" />
        <p className="m-0 text-[13px] leading-[18px]">
          None of your tasks are in review.<br/>Tasks assigned to you in review appear here.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      {items.map(t => (
        <Link key={t.id} href={`/tasks?task=${t.project_prefix}-${t.number}`} className={`${HOME_ROW} ${HOME_ROW_LINK}`}>
          <StatusMark status={t.status} size={15} />
          <span className="min-w-0 flex-1 truncate">{t.title}</span>
          <PriorityTag priority={t.priority} />
          <RecordKey value={`${t.project_prefix}-${t.number}`} />
        </Link>
      ))}
    </div>
  );
}

export const reviewDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.review',
  title: 'In review',
  description: 'Your tasks currently in review.',
  icon: Inbox,
  category: 'work',
  defaultSize: { w: 4, h: 3 },
  minSize: { w: 3, h: 2 },
  Component: ReviewWidget,
};
