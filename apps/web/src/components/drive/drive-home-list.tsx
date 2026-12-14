'use client';

// Drive Home's tables (Recent on /drive, /drive/favorites, /drive/shared):
// Name, Location and Edited, with a star on each row. On a phone the
// location and time move under the name. Nothing names a person, so no
// /api/members read is needed.

import { useState, type JSX } from 'react';
import Link from 'next/link';
import { FileSpreadsheet, FileText } from 'lucide-react';
import { itemLocation, type HomeItem } from '@/lib/drive-home';
import type { DriveListItem } from '@/lib/drive-tree';
import { formatDateTime, formatRelative } from '@/lib/time';
import { DriveFileIcon } from './drive-file-icon';
import { StarButton, type DriveFavorites } from './drive-favorites';

export function ItemIcon({ item }: { item: HomeItem }): JSX.Element {
  return (
    <span aria-hidden="true" className="flex w-5 shrink-0 items-center justify-center text-[14px]" style={{ color: 'var(--on-surface-variant)' }}>
      {item.kind === 'file'
        ? <DriveFileIcon name={item.title} mimeType={item.file?.mimeType ?? ''} />
        : item.icon ?? (item.documentKind === 'spreadsheet' ? <FileSpreadsheet size={15} strokeWidth={1.5} /> : <FileText size={15} strokeWidth={1.5} />)}
    </span>
  );
}

/** The status line for a star that didn't change. */
export function useStarStatus(favorites: Pick<DriveFavorites, 'toggle'>) {
  const [status, setStatus] = useState('');
  const toggle = async (item: HomeItem) => {
    setStatus('');
    const outcome = await favorites.toggle(item.kind, item.id);
    if (!outcome.ok) setStatus(outcome.message);
  };
  return { status, toggle };
}

export function HomeItemTable({ label, items, drives, favorites }: {
  /** The table's accessible name. */
  label: string;
  items: HomeItem[];
  drives: ReadonlyMap<string, DriveListItem>;
  favorites: DriveFavorites;
}): JSX.Element {
  const { status, toggle } = useStarStatus(favorites);
  const head = 'px-1 py-1.5 text-left text-[12px] font-medium';
  return (
    <div className="flex min-w-0 flex-col">
      <div className="deft-soft-card min-w-0 px-3 py-1">
      <table aria-label={label} className="w-full table-fixed border-collapse">
        <thead>
          <tr className="border-b" style={{ borderColor: 'var(--ghost-border)', color: 'var(--on-surface-variant)' }}>
            <th scope="col" className={head}>Name</th>
            <th scope="col" className={`${head} hidden w-[200px] lg:table-cell`}>Location</th>
            <th scope="col" className={`${head} hidden w-[110px] lg:table-cell`}>Edited</th>
            <th scope="col" className={`${head} w-[52px]`}><span className="sr-only">Favourite</span></th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, index) => {
            const location = itemLocation(item, drives);
            const edited = formatRelative(item.editedAt);
            return (
              <tr key={`${item.kind}:${item.id}`} data-home-row="" className="relative hover:bg-[var(--bg-hover)]">
                {/* The hairline lets taps through: a real border would take the row's last pixel from its link.
                    It hangs on the first cell and spans the row, which holds it. */}
                <td className={`min-w-0 px-1 py-1.5${index < items.length - 1 ? ' before:pointer-events-none before:absolute before:inset-x-0 before:bottom-0 before:h-px before:bg-[var(--ghost-border)]' : ''}`}>
                  <div className="flex min-h-[32px] min-w-0 items-center gap-2">
                    <ItemIcon item={item} />
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-baseline gap-2">
                        <Link href={item.href} title={item.title} data-home-open={item.kind} className="deft-row-link truncate text-[14px]" style={{ color: 'var(--on-surface)' }}>
                          {item.title}
                        </Link>
                        <span className="shrink-0 text-[11px]" style={{ color: 'var(--outline)' }}>{item.typeLabel}</span>
                      </div>
                      <div data-l2="" className="truncate text-[12px] lg:hidden" title={`${location} · ${formatDateTime(item.editedAt)}`} style={{ color: 'var(--on-surface-variant)' }}>{`${location} · ${edited}`}</div>
                    </div>
                  </div>
                </td>
                <td className="hidden truncate px-1 text-[13px] lg:table-cell" style={{ color: 'var(--on-surface-variant)' }} title={location}>{location}</td>
                <td className="hidden truncate px-1 text-[13px] lg:table-cell" style={{ color: 'var(--on-surface-variant)' }} title={formatDateTime(item.editedAt)}>{edited}</td>
                <td className="px-1 text-right">
                  <StarButton on={favorites.isStarred(item.kind, item.id)} busy={favorites.isBusy(item.kind, item.id)} name={item.title} onToggle={() => { void toggle(item); }} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
      <p role="status" aria-live="polite" className="px-1 pt-2 text-[13px] empty:hidden" style={{ color: 'var(--on-surface-variant)' }}>{status}</p>
    </div>
  );
}

/** Loading: rows at the table's height. */
export function HomeItemTableSkeleton({ rows = 4 }: { rows?: number }): JSX.Element {
  return (
    <ul aria-busy="true" aria-label="Loading" className="deft-soft-card flex flex-col px-3 py-1">
      {Array.from({ length: rows }, (_, i) => <li key={i} className="flex h-[44px] items-center px-1"><span className="skeleton h-3.5 w-3/5" /></li>)}
    </ul>
  );
}

/** A section that couldn't load: what failed and a way to ask again. */
export function HomeLoadError({ text, onRetry }: { text: string; onRetry: () => void }): JSX.Element {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-[0.875rem]" style={{ color: 'var(--on-surface-variant)' }}>
      <span>{text}</span>
      <button type="button" className="deft-btn deft-btn-secondary" onClick={onRetry}>Try again</button>
    </div>
  );
}

/** The drives the caller can see, by id, for each item's location. */
export function drivesById(drives: readonly DriveListItem[] | undefined): ReadonlyMap<string, DriveListItem> {
  return new Map((drives ?? []).map((drive) => [drive.id, drive]));
}
