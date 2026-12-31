/**
 * Auth boundary for the mounted chat tests. The real auth provider would need
 * a session round-trip; the surfaces under test only read the current user and
 * session scope.
 */
'use client';

import { useSyncExternalStore } from 'react';
import type { useAuth as realUseAuth } from '../../src/lib/auth-context';
import { setActiveSessionCacheScope } from '../../src/lib/session-cache';

export * from '../../src/lib/auth-context';

let user = {
  id: 'u-priya',
  name: 'Priya Shah',
  email: 'priya@deft.test',
  avatar_url: null,
  title: null,
  profile_summary: null,
  expertise_tags: null,
  status_emoji: null,
  status_text: null,
  status_expires_at: null,
  timezone: 'UTC',
  notification_keywords: null,
  notification_preferences: null,
  show_read_receipts: true,
  role: 'member' as const,
  // A test sets this before the page's script runs.
  ...(typeof window === 'undefined' ? {} : (window as { __deftTestUser?: { status_text?: string; status_emoji?: string } }).__deftTestUser),
};

// Only for a page that asks for it (the frame's): then a saved status is on every part of the screen, as in the app.
// Other tests read the person outside a component, where no hook can run.
const LIVE = typeof window !== 'undefined' && (window as { __deftLiveUser?: boolean }).__deftLiveUser === true;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
let org: { id: string; name: string; slug: string; logo_url?: string | null } = {
  id: 'org-1', name: 'Deft', slug: 'deft',
  ...(typeof window === 'undefined' ? {} : (window as { __deftTestOrg?: object }).__deftTestOrg),
};
const updateOrg = (next: { id: string; name: string; logo_url: string | null }) => { if (next.id !== org.id) return; org = { ...org, ...next }; listeners.forEach((listener) => listener()); };
const replaceUser = (next: unknown) => { if (!LIVE) return; user = next as typeof user; listeners.forEach((listener) => listener()); };
// As signing out does: the session ends first, then nobody is on the screen.
if (LIVE) (window as { __deftSignOut?: () => void }).__deftSignOut = () => { setActiveSessionCacheScope(null); replaceUser(null); };

const useLivePerson = () => useSyncExternalStore(subscribe, () => user, () => user);
const usePerson = LIVE ? useLivePerson : () => user;
const useLiveOrg = () => useSyncExternalStore(subscribe, () => org, () => org);
const useOrg = LIVE ? useLiveOrg : () => org;

/** Another role or name for the person on the screen, as a fresh read of the account brings it. */
if (LIVE) (window as { __deftChangeUser?: (change: object) => void }).__deftChangeUser = (change) => replaceUser({ ...user, ...change });

export function useAuth(): ReturnType<typeof realUseAuth> {
  const shownOrg = useOrg();
  return {
    user: usePerson(),
    // A test sets this for a session whose workspace is not known.
    org: typeof window !== 'undefined' && (window as { __deftTestNoOrg?: boolean }).__deftTestNoOrg ? null : shownOrg,
    paused: (typeof window === 'undefined' ? null : (window as { __deftTestPaused?: ReturnType<typeof realUseAuth>['paused'] }).__deftTestPaused) ?? null,
    loading: false,
    // A test that has another person sign in names their session.
    sessionCacheScope: (typeof window === 'undefined' ? undefined : (window as { __deftSessionScope?: string }).__deftSessionScope) ?? 'mounted-session',
    login: async () => {},
    verifyTwoStep: async () => {},
    signup: async () => {},
    // For a test that asks whether it was called, and how.
    logout: async (options) => { const page = window as { __deftLogOuts?: unknown[] }; page.__deftLogOuts = [...page.__deftLogOuts ?? [], options ?? null]; },
    replaceUser,
    refreshUser: async () => {},
    updateOrg,
    sessionTicket: () => ({ generation: 0, identity: null }),
    adoptSession: () => true,
  };
}
