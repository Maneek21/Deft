'use client';

// The files in a drive's trash (lib/drive-files.ts), under the documents in
// the Drive page's Trash tab: each with its size, when it was deleted,
// Restore, and Delete forever for people with full access. Only mounted for
// people who can edit the drive while files in drives are on.

import type { JSX } from 'react';
import { formatDateTime, formatRelative } from '@/lib/time';
import { formatBytes, type DriveFileTrashItem } from '@/lib/drive-files';
import { DriveFileIcon } from './drive-file-icon';

export function DriveFileTrashList({ items, error, busy, canDeleteForever, onRetry, onRestore, onDeleteForever }: {
  /** undefined while loading. */
  items: DriveFileTrashItem[] | undefined;
  error: boolean;
  busy: boolean;
  canDeleteForever: boolean;
  onRetry: () => void;
  onRestore: (id: string) => void;
  onDeleteForever: (id: string) => void;
}): JSX.Element | null {
  // Error first: a failed re-read never shows rows the viewer may no longer see.
  if (error) {
    return (
      <div className="flex flex-col items-center gap-3 py-8">
        <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load the files in the trash.</p>
        <button type="button" className="deft-btn deft-btn-secondary" onClick={onRetry}>Try again</button>
      </div>
    );
  }
  if (!items || items.length === 0) return null;
  return (
    <section aria-labelledby="drive-file-trash-heading" className="flex flex-col gap-1">
      <h2 id="drive-file-trash-heading" className="deft-label px-1 pt-2">Files</h2>
      <ul className="deft-soft-card flex flex-col px-3 py-1">
        {items.map((item) => (
          <li key={item.id} data-file-trash-row="" className="flex min-h-[44px] min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--ghost-border)] px-1 last:border-b-0 hover:bg-[var(--bg-hover)]">
            <span aria-hidden="true" className="flex w-5 shrink-0 items-center justify-center" style={{ color: 'var(--on-surface-variant)' }}>
              <DriveFileIcon name={item.name} mimeType={item.mime_type} />
            </span>
            <div className="min-w-0 flex-1 py-1">
              <div title={item.name} className="truncate text-[14px] max-md:whitespace-normal max-md:[overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{item.name}</div>
              <div className="truncate text-[12px] max-md:whitespace-normal" style={{ color: 'var(--on-surface-variant)' }} title={item.deleted_at ? formatDateTime(item.deleted_at) : undefined}>
                {[formatBytes(item.size_bytes), item.deleted_at ? `Deleted ${formatRelative(item.deleted_at)}` : null].filter(Boolean).join(' · ')}
              </div>
            </div>
            {/* On a phone the two buttons take their own line, so the name beside them can be read. */}
            <div className={`flex shrink-0 gap-2${canDeleteForever ? ' max-md:basis-full max-md:pb-1 max-md:pl-8' : ''}`}>
              <button type="button" disabled={busy} onClick={() => onRestore(item.id)} className="deft-btn deft-btn-secondary" aria-label={`Restore ${item.name}`}>
                Restore
              </button>
              {canDeleteForever && (
                <button type="button" disabled={busy} onClick={() => onDeleteForever(item.id)} className="deft-btn deft-btn-ghost" aria-label={`Delete ${item.name} forever`}
                  style={{ color: 'var(--danger)' }}>
                  Delete forever
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
