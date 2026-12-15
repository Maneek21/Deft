'use client';
import Link from 'next/link';
import { Hash } from 'lucide-react';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import { HOME_NOTE, HOME_ROW, HOME_ROW_LINK } from '../lib/shared';
import { PersonAvatar } from '@/components/person-avatar';
// The Notifications preview's plain text: Markdown such as **bold** reads as words, not marks (Q01).
// The text is sent cut to length with its markup, so a tag cut in half is dropped before the
// markup is stripped, and only then is it cut to the card's length (unreadPreview).
import { unreadPreview } from '@/lib/attention-preview';

function UnreadWidget(_props: WidgetProps) {
  const { core, coreError } = useDashboardData();
  if (coreError || !core) {
    return (
      <p role="alert" className={HOME_NOTE}>
        Couldn’t load unread messages.
      </p>
    );
  }
  if (core.unread_spaces.length === 0) {
    return <p className={HOME_NOTE}>All caught up.</p>;
  }
  return (
    <div className="flex flex-col">
      {core.unread_spaces.slice(0, 6).map(s => (
        <Link key={s.space_id} href={`/chat?space=${encodeURIComponent(s.space_id)}`} className={`${HOME_ROW} ${HOME_ROW_LINK}`}>
          {s.space_type === 'dm' ? (
            <PersonAvatar name={s.space_name} kind={s.dm_kind} size={22} />
          ) : (
            <span className="grid h-[22px] w-[22px] shrink-0 place-items-center rounded-[var(--radius-sm)] bg-[var(--surface-container-high)] text-[var(--on-surface-variant)]">
              <Hash size={13} aria-hidden="true" />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold">{s.space_name}</div>
            {s.last_message && (
              <div className="truncate text-[12px] leading-4 text-[var(--on-surface-variant)]">
                {s.last_message_by ? `${s.last_message_by.split(' ')[0]}: ` : ''}{unreadPreview(s.last_message)}
              </div>
            )}
          </div>
          <span className="deft-count">{s.unread_count}</span>
        </Link>
      ))}
    </div>
  );
}

export const unreadDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.unread',
  title: 'Unread',
  description: 'Channels and DMs with unread messages.',
  category: 'activity',
  defaultSize: { w: 4, h: 4 },
  minSize: { w: 3, h: 3 },
  Component: UnreadWidget,
};
