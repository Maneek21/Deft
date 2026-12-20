'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';

/** Where someone who may not open an admin-only settings page is sent: the Settings overview, which says why. */
export const UNAVAILABLE_SETTINGS_HREF = '/settings?unavailable=1';

export type AdminRouteAccess = 'wait' | 'allow' | 'deny';

/**
 * Who may open an admin-only settings page: an owner or an admin. Everyone
 * else (a member, a guest, or any other role) is turned away; nothing is
 * decided while the session is still loading.
 */
export function adminRouteAccess(role: string | null | undefined, loading: boolean): AdminRouteAccess {
  if (loading) return 'wait';
  return role === 'owner' || role === 'admin' ? 'allow' : 'deny';
}

/** The plain state shown instead of an admin-only page. */
export function SettingsPageNotAvailable() {
  return (
    <div className="h-full overflow-y-auto">
      <div role="status" data-testid="settings-page-not-available" className="mx-auto max-w-5xl px-5 py-8 md:px-8 md:py-10">
        <p className="text-[14px]" style={{ color: 'var(--text-secondary)' }}>This page is not available.</p>
      </div>
    </div>
  );
}

/** Renders `children` only for an owner or admin; sends anyone else to the Settings overview. */
export function AdminOnlyRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();
  const access = adminRouteAccess(user?.role, loading);
  useEffect(() => {
    if (access === 'deny') router.replace(UNAVAILABLE_SETTINGS_HREF);
  }, [access, router]);
  if (access === 'allow') return <>{children}</>;
  return access === 'deny' ? <SettingsPageNotAvailable /> : null;
}
