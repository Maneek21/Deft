'use client';

// Settings → Drives, "Drives without a manager" (plan U11, design 3.10): the
// private drives no member holds full access on, from GET
// /api/drives/without-manager. A pure list: the page reads the list (owners
// and admins only) and passes it in. Each row opens the drive's Members tab,
// where the admin chooses who manages it.

import Link from 'next/link';
import { ChevronRight, Lock } from 'lucide-react';

export type DriveWithoutManager = { id: string; name: string; icon: string | null; member_count: number };

export const membersText = (n: number) => `${n} member${n === 1 ? '' : 's'}`;

export function DrivesWithoutManager({ drives, error, onRetry }: {
  /** undefined while loading or after an error. */
  drives: ReadonlyArray<DriveWithoutManager> | undefined;
  error?: boolean;
  onRetry?: () => void;
}) {
  return (
    <section aria-labelledby="drives-without-manager-heading" className="min-w-0">
      <h2 id="drives-without-manager-heading" className="text-[15px] font-semibold" style={{ color: 'var(--on-surface)', fontFamily: 'var(--font-heading)' }}>
        Drives without a manager
      </h2>
      <p className="mt-1 text-[13px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
        Nobody in these private drives has full access. Open one to choose who manages it.
      </p>
      <div className="mt-4">
        {drives ? (
          drives.length === 0 ? (
            <p className="rounded-xl border px-4 py-5 text-[13px]" style={{ borderColor: 'var(--outline-variant)', color: 'var(--on-surface-variant)' }}>
              Every private drive has a manager.
            </p>
          ) : (
            <ul className="overflow-hidden rounded-xl border" style={{ borderColor: 'var(--outline-variant)', background: 'var(--surface-container-low)' }}>
              {drives.map((drive, index) => (
                <li key={drive.id} style={index > 0 ? { borderTop: '1px solid var(--outline-variant)' } : undefined}>
                  <Link
                    href={`/drive/${encodeURIComponent(drive.id)}?tab=members`}
                    data-unmanaged-drive=""
                    className="flex h-16 items-center gap-3 px-4 hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--on-surface)' }}
                  >
                    <span
                      aria-hidden="true"
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[16px] leading-none"
                      style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}
                    >
                      {drive.icon ?? <Lock size={16} strokeWidth={1.5} />}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span title={drive.name} className="truncate text-[14px] font-medium">{drive.name}</span>
                      <span className="truncate text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{membersText(drive.member_count)}</span>
                    </span>
                    <ChevronRight size={16} aria-hidden="true" className="shrink-0" style={{ color: 'var(--outline)' }} />
                  </Link>
                </li>
              ))}
            </ul>
          )
        ) : error ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
            <span>Couldn&apos;t load the drives without a manager.</span>
            {onRetry && <button type="button" className="deft-btn deft-btn-secondary" onClick={onRetry}>Try again</button>}
          </div>
        ) : (
          <div aria-busy="true" aria-label="Loading" className="flex flex-col gap-2">
            {[0, 1, 2].map((i) => <div key={i} className="skeleton h-16 rounded-xl" />)}
          </div>
        )}
      </div>
    </section>
  );
}
