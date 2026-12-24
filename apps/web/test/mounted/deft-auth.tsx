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
const replaceUser = (next: unknown) => { if (!LIVE) return; user = next as typeof user; listeners.forEach((listener) => listener()); };
// As signing out does: the session ends first, then nobody is on the screen.
if (LIVE) (window as { __deftSignOut?: () => void }).__deftSignOut = () => { setActiveSessionCacheScope(null); replaceUser(null); };

const useLivePerson = () => useSyncExternalStore(subscribe, () => user, () => user);
const usePerson = LIVE ? useLivePerson : () => user;

/** Another role or name for the person on the screen, as a fresh read of the account brings it. */
if (LIVE) (window as { __deftChangeUser?: (change: object) => void }).__deftChangeUser = (change) => replaceUser({ ...user, ...change });

export function useAuth(): ReturnType<typeof realUseAuth> {
  return {
    user: usePerson(),
    org: { id: 'org-1', name: 'Deft', slug: 'deft' },
    paused: null,
    loading: false,
    // A test that has another person sign in names their session.
    sessionCacheScope: (typeof window === 'undefined' ? undefined : (window as { __deftSessionScope?: string }).__deftSessionScope) ?? 'mounted-session',
    login: async () => {},
    verifyTwoStep: async () => {},
    signup: async () => {},
    logout: async () => {},
    replaceUser,
    refreshUser: async () => {},
    sessionTicket: () => ({ generation: 0, identity: null }),
    adoptSession: () => true,
  };
}
