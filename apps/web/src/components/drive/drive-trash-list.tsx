'use client';

// The Drive page's Trash tab (plan U9b, design 3.1): each deleted document
// with when it was deleted and a Restore button, then the 30-day note. Only
// mounted for people who can edit the drive; the page owns the request (its
// count shows on the tab) and the restore write.

import type { JSX } from 'react';
import { FileText } from 'lucide-react';
import { formatDateTime, formatRelative } from '@/lib/time';

export type TrashItem = { id: string; title: string; icon: string | null; deleted_at: string };

export function DriveTrashList({ items, files = 'empty', error, busy, onRetry, onRestore }: {
  /** undefined while loading. */
  items: TrashItem[] | undefined;
  /** The files' half of the trash, listed below: "empty" only when known to hold nothing (or files are off). */
  files?: 'empty' | 'pending' | 'other';
  /** The last read failed: the rows (possibly cached from before) are hidden. */
  error: boolean;
  busy: boolean;
  onRetry: () => void;
  onRestore: (id: string) => void;
}): JSX.Element {
  let body: JSX.Element | null;
  // Error first: SWR keeps the last rows when a re-read fails, and those may be ones the
  // viewer can no longer see (a 403 or 404), so a failed read never shows titles or Restore.
  if (error) {
    body = (
      <div className="flex flex-col items-center gap-3 py-16">
        <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load the trash.</p>
        <button type="button" className="deft-btn deft-btn-secondary" onClick={onRetry}>Try again</button>
      </div>
    );
  } else if (!items || (items.length === 0 && files === 'pending')) {
    body = (
      <div aria-busy="true" aria-label="Loading" className="flex flex-col">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="flex h-[44px] items-center gap-3 px-1">
            <div className="skeleton h-3.5 w-2/5" />
            <div className="skeleton ml-auto h-3 w-24" />
          </div>
        ))}
      </div>
    );
  } else if (items.length === 0) {
    body = files !== 'empty' ? null : <p className="py-16 text-center text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Trash is empty.</p>;
  } else {
    body = (
      <ul className="deft-soft-card flex flex-col px-3 py-1">
        {items.map((item) => {
          const title = item.title || 'Untitled';
          return (
            <li key={item.id} className="flex min-h-[44px] min-w-0 items-center gap-3 border-b border-[var(--ghost-border)] px-1 last:border-b-0 hover:bg-[var(--bg-hover)]">
              <span aria-hidden="true" className="flex w-5 shrink-0 items-center justify-center text-[14px]" style={{ color: 'var(--on-surface-variant)' }}>
                {item.icon ?? <FileText size={15} strokeWidth={1.5} />}
              </span>
              <div className="min-w-0 flex-1 py-1">
                <div title={title} className="truncate text-[14px]" style={{ color: 'var(--on-surface)' }}>{title}</div>
                <div className="truncate text-[12px]" style={{ color: 'var(--on-surface-variant)' }} title={formatDateTime(item.deleted_at)}>
                  Deleted {formatRelative(item.deleted_at)}
                </div>
              </div>
              <button
                type="button"
                disabled={busy}
                aria-label={`Restore ${title}`}
                onClick={() => onRestore(item.id)}
                className="deft-btn deft-btn-secondary deft-btn-sm shrink-0"
              >
                Restore
              </button>
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <section aria-label="Trash" className="flex flex-col gap-2">
      {body}
      <p className="px-1 pt-1 text-[12px]" style={{ color: 'var(--outline)' }}>
        You can restore deleted documents from Trash for 30 days.
      </p>
    </section>
  );
}
