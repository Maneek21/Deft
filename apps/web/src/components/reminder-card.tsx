'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Clock, Trash2 } from 'lucide-react';
import { formatDateTime, formatRelative } from '@/lib/time';

/** A reminder as GET /api/reminders returns it: the text is `message`. */
export type Reminder = {
  id: string;
  message: string;
  remind_at: string;
  source_message_id: string | null;
};

/** The delete had no answer, and neither had the list that could tell. */
export class DeleteUnknown extends Error {}

/** The delete was definitively refused with a message meant for the person (for instance a paused workspace). */
export class DeleteRefused extends Error {}

/** Trimmed non-empty source message ID, or null for plain reminders. */
export function reminderSourceMessageId(sourceMessageId: string | null | undefined): string | null {
  if (typeof sourceMessageId !== 'string') return null;
  const trimmed = sourceMessageId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Message-only deep link resolved and authorized by `/chat` on open (never guessing a space ID). */
export function reminderMessageHref(sourceMessageId: string | null | undefined): string | null {
  const id = reminderSourceMessageId(sourceMessageId);
  return id ? `/chat?message=${encodeURIComponent(id)}` : null;
}

export function ReminderCard({ reminder, onDelete }: { reminder: Reminder; /** Rejects when it was not deleted, and the card says so. */ onDelete: (id: string) => unknown }) {
  const isPast = new Date(reminder.remind_at) <= new Date();
  const messageHref = reminderMessageHref(reminder.source_message_id);
  const [failed, setFailed] = useState<string | null>(null);
  const failedRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (failed) failedRef.current?.scrollIntoView({ block: 'nearest' }); }, [failed]);
  const remove = () => {
    setFailed(null);
    Promise.resolve(onDelete(reminder.id)).catch((error: unknown) => setFailed(
      error instanceof DeleteRefused
        ? error.message
        : error instanceof DeleteUnknown
          ? 'It is not known whether this was deleted. Try again.'
          : 'It was not deleted. Try again.',
    ));
  };
  return (
    <div data-reminder={reminder.id} data-notification={reminder.id} className="deft-soft-card flex min-w-0 items-start gap-3 px-4 py-3">
      <Clock size={16} strokeWidth={1.7} className="mt-0.5 shrink-0" aria-hidden="true"
        style={{ color: isPast ? 'var(--outline)' : 'var(--on-surface-variant)' }} />
      <div className="min-w-0 flex-1">
        <p data-row-words={messageHref ? undefined : ''} tabIndex={messageHref ? undefined : -1} className="text-[14px] leading-5 break-words [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>
          {reminder.message}
        </p>
        <p className="deft-num mt-0.5 text-[12px] font-medium leading-4" style={{ color: 'var(--outline)' }}>
          {isPast ? `Was due ${formatRelative(reminder.remind_at)}` : formatDateTime(reminder.remind_at)}
        </p>
        {messageHref && (
          <div className="mt-1 min-[728px]:mt-1.5">
            <Link
              href={messageHref}
              prefetch={false}
              className="inline-flex items-center text-[13px] font-medium leading-4 underline-offset-2 hover:underline max-[720px]:min-h-11 max-[720px]:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              style={{ color: 'var(--primary)' }}
            >
              Open message
            </Link>
          </div>
        )}
        {failed && (
          <p ref={failedRef} role="alert" className="mt-1 text-[12px] leading-4" style={{ color: 'var(--error)' }}>{failed}</p>
        )}
      </div>
      <button type="button" data-row-action="delete" onClick={remove}
        className="deft-icon-button -my-1 -mr-2 shrink-0" title="Delete" aria-label="Delete reminder">
        <Trash2 size={15} strokeWidth={1.7} aria-hidden="true" />
      </button>
    </div>
  );
}
