/**
 * Auth boundary for the mounted chat tests. The real auth provider would need
 * a session round-trip; the surfaces under test only read the current user and
 * session scope.
 */
'use client';

import { useSyncExternalStore } from 'react';
import type { useAuth as realUseAuth } from '../../src/lib/auth-context';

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

const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** As the app does: a changed person is on every part of the screen. */
const replaceUser = (next: unknown) => { user = next as typeof user; listeners.forEach((listener) => listener()); };

export function useAuth(): ReturnType<typeof realUseAuth> {
  return {
    user: useSyncExternalStore(subscribe, () => user, () => user),
    org: { id: 'org-1', name: 'Deft', slug: 'deft' },
    paused: null,
    loading: false,
    sessionCacheScope: 'mounted-session',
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
