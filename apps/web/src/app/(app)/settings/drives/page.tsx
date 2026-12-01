'use client';

// Settings → Drives (plan U11, design 3.10), owners and admins only. The list
// of private drives with no manager moved here from /drive (U10). Rule C4:
// members and guests never request GET /api/drives/without-manager and never
// see a private drive's name, even on a direct visit. The key is scoped to
// the signed-in session and is null until /api/auth/me has said who this is,
// and null for anyone but an owner or admin; rows are drawn only while the
// viewer is an admin, never from data cached for an earlier session.

import useSWR from 'swr';
import { useAuth } from '@/lib/auth-context';
import { fetchScopedJson, withoutManagerKey } from '@/components/documents/document-keys';
import { DrivesWithoutManager, type DriveWithoutManager } from '@/components/drive/drives-without-manager';

export default function SettingsDrivesPage() {
  const { user, sessionCacheScope } = useAuth();
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  const key = isAdmin && user && sessionCacheScope ? withoutManagerKey(sessionCacheScope) : null;
  const unmanaged = useSWR<{ drives: DriveWithoutManager[] }>(key, fetchScopedJson, { revalidateOnFocus: false });
  const drives = isAdmin ? unmanaged.data?.drives : undefined;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-8">
        <div className="mb-6 border-b pb-6" style={{ borderColor: 'var(--border)' }}>
          <h1 className="text-2xl font-semibold tracking-tight" style={{ color: 'var(--foreground)', fontFamily: 'var(--font-heading)' }}>
            Drives
          </h1>
          <p className="mt-2 max-w-2xl text-[14px] leading-6" style={{ color: 'var(--foreground-secondary)' }}>
            Private drives that need a manager.
          </p>
        </div>
        <div className="rounded-xl p-5" style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}>
          {!user ? (
            <div aria-busy="true" aria-label="Loading" className="flex flex-col gap-2" data-settings-drives-loading="">
              {[0, 1, 2].map((i) => <div key={i} className="skeleton h-16 rounded-xl" />)}
            </div>
          ) : !isAdmin ? (
            <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
              Only workspace owners and admins can see this page.
            </p>
          ) : (
            <DrivesWithoutManager
              drives={Array.isArray(drives) ? drives : undefined}
              error={Boolean(unmanaged.error) && !drives}
              onRetry={() => { void unmanaged.mutate(); }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
