'use client';

import { Loader2, RotateCcw } from 'lucide-react';
import { APP_RESTORE_DAYS, bringBackUntilText, RECENTLY_DELETED_ID, type DeletedApp } from '@/lib/deleted-apps';
import { formatDateTime } from '@/lib/time';
import { SectionHeading } from './apps-home';

/** The apps that were deleted and can still be brought back; nothing when there is none. */
export function RecentlyDeletedApps({ apps, busyKey, onRestore }: {
  apps: DeletedApp[];
  busyKey: string | null;
  onRestore: (app: { id: string; name: string }) => void;
}) {
  if (apps.length === 0) return null;
  return (
    <section id={RECENTLY_DELETED_ID} aria-labelledby="recently-deleted-title" className="scroll-mt-4">
      <SectionHeading id="recently-deleted-title" title="Recently deleted" count={apps.length} hint={`Bring an app back within ${APP_RESTORE_DAYS} days.`} />
      <ul className="space-y-2">
        {apps.map((app) => (
          <li key={app.id} className="deft-soft-card flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1">
              <h3 className="text-[0.875rem] font-semibold [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{app.name}</h3>
              <p className="mt-1 text-[0.75rem] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>Deleted{app.deleted_by ? ` by ${app.deleted_by.name}` : ''} on {formatDateTime(app.deleted_at)}</p>
              <p className="mt-0.5 text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>{bringBackUntilText(app.erase_on)}</p>
            </div>
            <button type="button" onClick={() => onRestore(app)} disabled={busyKey !== null} aria-label={`Bring back ${app.name}`} className="deft-btn deft-btn-secondary shrink-0">
              {busyKey === app.id ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <RotateCcw size={14} aria-hidden />} Bring back
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
