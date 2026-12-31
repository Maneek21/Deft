'use client';

import { createContext, useContext, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { api, isSameWebSession, readStoredAccessToken, readStoredRefreshToken, saysSessionIsOver, SessionRefreshRateLimitedError, SIGN_IN_CHECK_TIMEOUT_MS, subscribeRefreshWaiting } from './api';
import { clearEnrolToken, exchangeTwoStepChallenge, readTwoStepPending, signedOutDestination, storeEnrolToken, type TwoStepPending } from './two-step';
import { setUserTimezone } from './time';
import { usePathname, useRouter } from 'next/navigation';
import { useSWRConfig } from 'swr';
import { disconnectSocket } from './socket';
import {
  createSessionCacheScope,
  getActiveSessionCacheScope,
  onActiveSessionRoleChange,
  sessionSWRKey,
  setActiveSessionCacheScope,
  setActiveSessionRole,
} from './session-cache';
import { keepOnlyChatDraftsFor } from './chat-drafts';
import { clearSessionLocalData } from './session-local-data';
import { leaveAddressApps, signOutWaits } from './address-app-leave';
import { beginSignIn, endBrowserPush, revokeWebSessionBestEffort } from './browser-push';
import { resumeKeptSends } from './resume-sends';
import { adoptAppearanceFor } from './appearance-sync';
import type { Appearance } from '@deft/shared/appearance';
import { firstReadsFor } from './first-reads';
import { signupRequestBody } from './setup-link';
import { browserZone } from './time-zones';
import { readSignInResponse, STORAGE_REFUSED } from './sign-in-response';
import { parsePausedNotice, type PausedNotice } from './paused-notice';
import { parseMailSettings, type MailSettings } from './mail-settings';
import { oauthMarkerQuery, returnsToOAuthAuthorize } from './oauth-popup-marker';
import { appPushAccount, deftApp, endAppSession, forgetAppDevice } from './deft-app';
import { forgetReturnAddress, keepReturnAddress, sessionSeen, takeReturnAddress } from './return-address';

export { safePostLoginDestination } from './return-address';
export { revokeWebSessionBestEffort } from './browser-push';

type NotificationPreferences = {
  keywords: string[];
  channels: {
    chat: boolean;
    tasks: boolean;
    approvals: boolean;
    calendar: boolean;
    agents: boolean;
  };
  push?: {
    enabled: boolean;
    email: boolean;
    chat: boolean;
    tasks: boolean;
    approvals: boolean;
    calendar: boolean;
    agents: boolean;
    quiet_hours: { enabled: boolean; start: string; end: string };
    message_previews?: boolean;
  };
};

type User = {
  id: string;
  name: string;
  email: string;
  avatar_url: string | null;
  title: string | null;
  profile_summary: string | null;
  expertise_tags: string[] | null;
  status_emoji: string | null;
  status_text: string | null;
  status_expires_at: string | null;
  timezone: string | null;
  notification_keywords: string[] | null;
  notification_preferences: NotificationPreferences | null;
  show_read_receipts: boolean;
  role: 'owner' | 'admin' | 'member' | 'guest';
  /** The saved mode and highlight. Missing or null: not known, so the browser's stays. */
  appearance?: Appearance | null;
};

type Org = {
  id: string;
  name: string;
  slug: string;
  /** The workspace logo's address (lib/avatar-photos.ts reads it); null while it has none. */
  logo_url?: string | null;
  /** Defty's user id (GET /api/auth/me, M9): the web names it "Defty" for every viewer (lib/collab-people.ts). */
  defty_user_id?: string | null;
};

type AuthContextType = {
  user: User | null;
  org: Org | null;
  /** Set while the workspace is paused (read-only), from GET /api/auth/me. */
  paused: PausedNotice | null;
  /** The person's own email settings; null where Deft sends no email (self-hosted). */
  mail?: MailSettings | null;
  loading: boolean;
  sessionCacheScope: string | null;
  /** Resolves with a challenge when the account still needs its code. */
  login: (email: string, password: string) => Promise<TwoStepPending | void>;
  /** Second call of a sign-in: the challenge plus a code or a recovery code. */
  verifyTwoStep: (challengeToken: string, proof: { code: string } | { recovery_code: string }) => Promise<void>;
  signup: (name: string, email: string, password: string, orgName: string, setupToken?: string) => Promise<void>;
  logout: (options?: LogoutOptions) => Promise<void>;
  replaceUser: (nextUser: User) => void;
  refreshUser: () => Promise<void>;
  /**
   * The workspace's name and logo as they are now, from Settings or a live event. Another workspace's are ignored.
   * With `since`, the `org` of when the change was sent: ignored too when a live event came meanwhile, which is newer.
   */
  updateOrg: (next: { id: string; name: string; logo_url: string | null }, since?: Org | null) => void;
  /** Taken before a request that may hand back a session later. */
  sessionTicket: () => SessionTicket;
  /** Installs that session only if nobody signed out or in since the ticket. */
  adoptSession: (ticket: SessionTicket, accessToken: string, refreshToken: string) => boolean;
};

type LogoutOptions = {
  revokeServer?: boolean;
  destination?: string;
};

export class AuthRequestGeneration {
  private value = 0;

  capture(): number {
    return this.value;
  }

  advance(): number {
    this.value += 1;
    return this.value;
  }

  isCurrent(value: number): boolean {
    return value === this.value;
  }
}

function sessionIdentity(token: string | null): string | null {
  if (!token) return null;
  try {
    const segment = token.split('.')[1];
    if (!segment) return null;
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))) as Record<string, unknown>;
    if (typeof payload.id !== 'string' || typeof payload.org_id !== 'string' || typeof payload.sid !== 'string') return null;
    return `${payload.id}:${payload.org_id}:${payload.sid}`;
  } catch {
    return null;
  }
}

export function isCrossTabSessionReplacement(oldRefresh: string | null, newRefresh: string | null): boolean {
  if (!newRefresh) return false;
  const oldIdentity = sessionIdentity(oldRefresh);
  const newIdentity = sessionIdentity(newRefresh);
  return oldIdentity === null || newIdentity === null || oldIdentity !== newIdentity;
}

/** Who was signed in, in this tab and in storage, when a flow began. */
export type SessionTicket = { generation: number; identity: string | null };

/** The signed-in session in shared storage (user, workspace, session), or null. */
export function storedSessionIdentity(): string | null {
  try {
    // The access token first: it is what a request is sent with.
    return sessionIdentity(localStorage.getItem('deft-access-token') ?? localStorage.getItem('deft-refresh-token'));
  } catch {
    return null;
  }
}

/** Whose session is in shared storage, or null. */
export const signedInUserId = (): string | null => storedSessionIdentity()?.split(':')[0] ?? null;

/**
 * A session handed back by a slow request (finishing two-step setup) is
 * installed only if nobody signed out or in since the flow began: in this tab
 * (the generation) and in shared storage (the identity, which another tab
 * changes before this tab hears of it). Otherwise it would bring back a
 * session after logout, or replace someone else's.
 */
export function adoptSessionIfCurrent(generation: AuthRequestGeneration, ticket: SessionTicket, currentIdentity: string | null, install: () => void): boolean {
  if (!generation.isCurrent(ticket.generation) || ticket.identity !== currentIdentity) return false;
  install();
  return true;
}

/**
 * What a failed identity check means for the page. A rate-limited refresh is
 * the sign-in service asking for a pause, not a lost connection: retry quietly
 * after the wait it asked for and keep what is already on screen. Anything
 * else may be a lost connection and shows the reconnect screen.
 */
export function identityCheckFailure(error: unknown): { kind: 'retry-quietly'; afterMs: number } | { kind: 'interrupted' } {
  if (error instanceof SessionRefreshRateLimitedError) return { kind: 'retry-quietly', afterMs: error.retryAfterMs };
  return { kind: 'interrupted' };
}

export function isCurrentRefreshStorageEvent(eventValue: string | null, storedValue: string | null): boolean {
  return eventValue === storedValue;
}

/** Exported so a render test can give a component a signed-in session; the app uses AuthProvider. */
export const AuthContext = createContext<AuthContextType | null>(null);
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}

function AuthGate({
  children,
  connectionInterrupted,
  showReconnectingToast,
  onRetry,
}: {
  children: React.ReactNode;
  connectionInterrupted: boolean;
  showReconnectingToast: boolean;
  onRetry: () => void;
}) {
  const pathname = usePathname();
  // These public forms do not require an authenticated session. Keeping them
  // mounted retains their in-memory credential while identity checks retry.
  const credentialPage = pathname === '/reset-password' || pathname === '/confirm-email' || pathname === '/stop-emails' || pathname === '/invite' || pathname?.startsWith('/invite/') || pathname === '/f/link' || pathname === '/d-shared';
  return (
    <>
      {connectionInterrupted && !credentialPage ? <main className="min-h-dvh flex items-center justify-center bg-[var(--background)] p-6 text-[var(--on-surface)]">
        <div className="max-w-sm space-y-4 text-center" role="status">
          <h1 className="text-xl font-semibold">Reconnecting to Deft</h1>
          <p className="text-sm text-[var(--on-surface-variant)]">We can’t reach your workspace. We’ll try again automatically when the connection returns.</p>
          <button type="button" onClick={onRetry} className="deft-slim min-h-11 rounded-full border border-[var(--outline-variant)] px-5 text-sm">Try again</button>
        </div>
      </main> : children}
      {showReconnectingToast ? (
        <div role="status" className="pointer-events-none fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-full border border-[var(--outline-variant)] bg-[var(--surface-container)] px-4 py-2 text-xs text-[var(--on-surface-variant)] shadow-sm">
          Reconnecting…
        </div>
      ) : null}
    </>
  );
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [org, setOrg] = useState<Org | null>(null);
  const [paused, setPaused] = useState<PausedNotice | null>(null);
  /** Kept with whose they are, so they are never shown for the next person in this tab. */
  const [mailOf, setMailOf] = useState<{ userId: string; settings: MailSettings | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [connectionInterrupted, setConnectionInterrupted] = useState(false);
  /** Set while a rate-limited identity check waits to retry: the delay before it does. */
  const [quietRetryMs, setQuietRetryMs] = useState<number | null>(null);
  /** True while a session refresh waits out a 429 (any request may be held behind it). */
  const [refreshWaiting, setRefreshWaiting] = useState(false);
  const signedIn = useRef(false);
  signedIn.current = user !== null;
  const userRef = useRef<User | null>(null);
  userRef.current = user;
  const orgRef = useRef<Org | null>(null);
  orgRef.current = org;
  const [sessionCacheScope, setSessionCacheScope] = useState<string | null>(null);
  const router = useRouter();
  const firstPathname = useRef<string | null>(typeof window !== 'undefined' ? window.location.pathname : null);
  const authGeneration = useRef(new AuthRequestGeneration());
  const sessionCacheEpoch = useRef(0);
  const identityRequest = useRef<string | null>(null);
  /** The session this window shows or is asking about, as sessionIdentity gives it; null once signed out. */
  const shownSession = useRef<string | null>(null);
  /** Sign-ins of this window that are under way. */
  const ownSignIns = useRef(0);

  const { mutate: mutateCache } = useSWRConfig();

  useEffect(() => onActiveSessionRoleChange((nextRole, _prevRole, scope) => {
    if (!scope || nextRole === 'owner' || nextRole === 'admin' || nextRole === 'member') return;
    const emojiKey = sessionSWRKey(scope, '/api/emoji');
    if (emojiKey) void mutateCache(emojiKey, undefined, { revalidate: false });
  }), [mutateCache]);
  /** True once a signed-in session's cache was dropped, until the next session is established (see fetchMe). */
  const cacheDropped = useRef(false);
  // Every end or change of the signed-in session (sign-out, sign-in, a refused identity check, another tab's switch)
  // passes through here. When a session was signed in, it drops every cached answer too, without fetching again: the
  // keys that aren't session-scoped (the Drive screens' /api/drives…, among others) would otherwise show the person
  // who signs in next, in the same tab, what was cached for the one before (DOCS-UI final review I6, rule C4).
  // The phone app forgets its keys here as well, except at Sign out, which does more than that (forgetAppDevice), and
  // where the sign-in is not over.
  const clearSessionCacheScope = useCallback((keepAppKeys = false) => {
    if (!keepAppKeys) void endAppSession();
    const hadSession = getActiveSessionCacheScope() !== null;
    setActiveSessionCacheScope(null);
    setActiveSessionRole(null);
    // A 401/403 from /me (removed from the workspace) ends the session without clearTokens. A sign-out, here or in
    // another tab, has already said that no draft may stay.
    clearSessionLocalData({ keepDrafts: true });
    setSessionCacheScope(null);
    if (!hadSession) return;
    cacheDropped.current = true;
    void mutateCache(() => true, undefined, { revalidate: false });
  }, [mutateCache]);

  /** Nothing of the session shown until now stays on the page. */
  const leaveSession = useCallback((signingOut = false) => {
    shownSession.current = null;
    sessionCacheEpoch.current += 1;
    disconnectSocket();
    clearSessionCacheScope(signingOut);
    setUser(null);
    setOrg(null);
    setPaused(null);
  }, [clearSessionCacheScope]);

  const fetchMe = useCallback(async () => {
    const generation = authGeneration.current.capture();
    // An invitation accepted over a signed-in browser changes the session without a new generation: an answer counts
    // only for the session that asked, and the new one asks for itself.
    const asked = storedSessionIdentity();
    if (asked && asked !== shownSession.current) {
      if (shownSession.current) {
        leaveSession();
        setLoading(true);
      }
      shownSession.current = asked;
    }
    const request = `${generation}:${asked}`;
    if (identityRequest.current === request) return;
    identityRequest.current = request;
    let retryingQuietly = false;
    let superseded = false;
    const replaced = () => {
      const now = storedSessionIdentity();
      // A missing session counts as gone too.
      superseded = now !== asked;
      return superseded;
    };
    try {
      // Each request times out on its own: a refresh that waits out a 429 must not use up /me's time.
      const res = await api.fetch('/api/auth/me', { requestTimeoutMs: SIGN_IN_CHECK_TIMEOUT_MS });
      // Expired: the refused refresh cleared the tokens. That reply still ends the session, like any 401.
      const expired = res.status === 401 && storedSessionIdentity() === null;
      if (!authGeneration.current.isCurrent(generation) || (!expired && replaced())) return;
      if (res.ok) {
        const data = await res.json();
        if (!authGeneration.current.isCurrent(generation) || replaced()) return;
        const cacheScope = createSessionCacheScope({
          accessToken: localStorage.getItem('deft-access-token'),
          authenticatedUserId: data.user.id,
          authenticatedOrgId: data.org.id,
          authEpoch: sessionCacheEpoch.current,
        });
        setActiveSessionCacheScope(cacheScope);
        setActiveSessionRole(data.user?.role ?? null);
        // Every way into a session ends here (an invitation's direct session too).
        keepOnlyChatDraftsFor({ orgId: data.org.id, userId: data.user.id });
        resumeKeptSends({ orgId: data.org.id, userId: data.user.id }, cacheScope, data.user.avatar_url ?? null);
        adoptAppearanceFor(data.user.id, data.user.appearance);
        setSessionCacheScope(cacheScope);
        if (cacheDropped.current) {
          // The first session after a dropped one: forget the request dedupe the previous session's reads left behind
          // (I6), so what mounts next asks again as this person instead of reusing an answer fetched for the last one.
          cacheDropped.current = false;
          void mutateCache(() => true);
        }
        sessionSeen();
        setUser(data.user);
        setOrg(data.org);
        setPaused(parsePausedNotice(data.paused));
        setMailOf({ userId: data.user.id, settings: parseMailSettings(data.mail) });
        setConnectionInterrupted(false);
        setQuietRetryMs(null);
        // Use browser timezone if DB has default 'UTC' (means not yet auto-detected)
        const storedTz = data.user.timezone;
        const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        setUserTimezone(storedTz && storedTz !== 'UTC' ? storedTz : browserTz);
      } else if (res.status === 401 || res.status === 403) {
        setConnectionInterrupted(false);
        setQuietRetryMs(null);
        if (expired) {
          // Nothing is stored any more: nothing of that session stays in this window either.
          api.useStoredTokens(null, null);
          leaveSession();
        } else {
          const over = await saysSessionIsOver(res);
          if (!authGeneration.current.isCurrent(generation) || replaced()) return;
          // The refused sign-in is still stored.
          if (over) void endBrowserPush(null, { next: readStoredAccessToken() ?? readStoredRefreshToken() });
          clearSessionCacheScope(!over);
          setUser(null);
          setOrg(null);
          setPaused(null);
        }
      } else {
        api.dropReadsAhead();
        setConnectionInterrupted(true);
      }
    } catch (error) {
      if (!authGeneration.current.isCurrent(generation) || replaced()) return;
      const failure = identityCheckFailure(error);
      if (failure.kind === 'retry-quietly') {
        // Keep what is on screen (or the loading screen on a first load, so
        // the page never looks signed out) and try again after the wait.
        retryingQuietly = true;
        // The server answered, so this is not a lost connection.
        setConnectionInterrupted(false);
        // Nobody signed in yet: show the loading screen, never a signed-out page.
        if (!signedIn.current) setLoading(true);
        setQuietRetryMs(Math.max(1000, failure.afterMs));
        return;
      }
      // Unavailable identity checks cannot establish either access or logout.
      // Hide workspace content while retrying, retaining credentials and drafts.
      api.dropReadsAhead();
      setConnectionInterrupted(true);
    } finally {
      if (identityRequest.current === request) identityRequest.current = null;
      if (authGeneration.current.isCurrent(generation) && !retryingQuietly && !superseded) setLoading(false);
    }
  }, [clearSessionCacheScope, leaveSession, mutateCache]);

  useEffect(() => {
    let token: string | null = null;
    try {
      token = localStorage.getItem('deft-access-token') ?? localStorage.getItem('deft-refresh-token');
    } catch {
      // Storage is refused: nobody is signed in here.
    }
    if (token) {
      fetchMe();
      // The room this address names, asked for with the check. Shown only once the check has answered.
      for (const path of firstReadsFor(firstPathname.current ?? window.location.pathname, window.location.search)) api.readAhead(path);
    } else {
      clearSessionCacheScope();
      setLoading(false);
    }
  }, [clearSessionCacheScope, fetchMe]);

  useEffect(() => subscribeRefreshWaiting(setRefreshWaiting), []);

  useEffect(() => {
    if (quietRetryMs === null) return;
    const timer = setTimeout(() => {
      setQuietRetryMs(null);
      void fetchMe();
    }, quietRetryMs);
    return () => clearTimeout(timer);
  }, [quietRetryMs, fetchMe]);

  useEffect(() => {
    if (!connectionInterrupted) return;
    const retry = () => { if (!document.hidden) void fetchMe(); };
    const timer = setInterval(retry, 5000);
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', retry);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', retry);
    };
  }, [connectionInterrupted, fetchMe]);

  /** Goes by the two stored tokens, whichever events this window has heard. They are stored one after the other. */
  const followStorage = useCallback(() => {
    if (ownSignIns.current) return;
    let stored: (string | null)[];
    // Storage is refused: nobody is signed in here.
    try { stored = ['deft-access-token', 'deft-refresh-token'].map((key) => localStorage.getItem(key)); } catch { return; }
    const [accessToken = null, refreshToken = null] = stored;
    if (!refreshToken) {
      // Memory only: the other window has emptied storage, and the next sign-in may be on its way there.
      api.useStoredTokens(null, null);
      // This window's own sign-out is under way: logout ends it, and knows where to go then.
      if (signOutWaits()) return;
      if (!shownSession.current) return;
      setConnectionInterrupted(false);
      authGeneration.current.advance();
      leaveSession();
      setLoading(false);
      // Signed out in another tab: nobody comes back to an address kept here, except to a setup or an outside
      // client's request that is still under way.
      if (signedOutDestination() === '/login' && !returnsToOAuthAuthorize()) forgetReturnAddress();
      // Keeps an outside client's OAuth pop-up opener (lib/oauth-popup-marker.ts).
      router.replace(`${signedOutDestination()}${oauthMarkerQuery()}`);
      return;
    }
    // Until both are of one session, the event for the other one follows.
    if (!isSameWebSession(accessToken, refreshToken)) return;
    // Into memory only: storage may have moved on.
    api.useStoredTokens(accessToken, refreshToken);
    if (sessionIdentity(refreshToken) === shownSession.current) return;
    authGeneration.current.advance();
    setConnectionInterrupted(false);
    setLoading(true);
    void fetchMe();
  }, [fetchMe, leaveSession, router]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      // No key: storage was cleared.
      if (event.storageArea === localStorage && [null, 'deft-access-token', 'deft-refresh-token'].includes(event.key)) followStorage();
    };
    // Events can be missed while the window is in the background or in the back/forward cache.
    const onVisible = () => { if (!document.hidden) followStorage(); };
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) followStorage(); };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [followStorage]);

  /** A sign-in in this window is not disturbed by what other windows store; once it is over, that counts again. */
  const ownSignIn = useCallback(async <T,>(signIn: () => Promise<T>): Promise<T> => {
    ownSignIns.current += 1;
    try {
      return await signIn();
    } finally {
      ownSignIns.current -= 1;
      followStorage();
    }
  }, [followStorage]);

  /** Stores the session of a sign-in that worked. A browser that refuses to keep it says so in words of its own. */
  const keepSession = useCallback((accessToken: string, refreshToken: string) => {
    beginSignIn(accessToken);
    try {
      api.setTokens(accessToken, refreshToken);
    } catch {
      api.clearTokens({ keepDrafts: true });
      throw new Error(STORAGE_REFUSED);
    }
  }, []);

  /** Whoever was signed in in this browser is signed out here: the person who signs in now has a step to go. */
  const endSignInBefore = useCallback((options?: { keepDrafts: boolean }) => {
    void endBrowserPush(readStoredRefreshToken());
    api.clearTokens(options);
    leaveSession();
  }, [leaveSession]);

  // The window leaves the session it showed, but what is stored is replaced only by a sign-in that worked: a mistyped
  // password ends nobody's notifications, and this window goes on with whoever is stored (ownSignIn).
  const login = useCallback((email: string, password: string) => ownSignIn(async () => {
    setConnectionInterrupted(false);
    // A sign-in ends any unfinished two-step setup in this tab.
    clearEnrolToken();
    const generation = authGeneration.current.advance();
    // Drafts wait: /me says whose they are (fetchMe).
    leaveSession();
    setLoading(true);
    try {
      const res = await api.post('/api/auth/login', { email, password });
      if (!authGeneration.current.isCurrent(generation)) return;
      const data = await readSignInResponse(res, 'Login failed');
      if (!authGeneration.current.isCurrent(generation)) return;
      // The password was right but the account needs its second step: there
      // is no session yet. A code is asked for on the sign-in page; an
      // owner or admin who must set it up first is sent to do that.
      const pending = readTwoStepPending(data);
      if (pending) {
        setLoading(false);
        if (pending.status === 'enrolment_required') {
          endSignInBefore({ keepDrafts: true });
          storeEnrolToken(pending.token);
          // Keeps an outside client's OAuth pop-up opener (lib/oauth-popup-marker.ts).
          router.push(`/two-step-setup${oauthMarkerQuery()}`);
          return;
        }
        // Until the code is in, this window asks for nobody.
        shownSession.current = storedSessionIdentity();
        return pending;
      }
      keepSession(data.accessToken, data.refreshToken);
      await fetchMe();
      if (!authGeneration.current.isCurrent(generation)) return;
      router.push(takeReturnAddress(signedInUserId()) ?? '/dashboard');
    } catch (error) {
      if (authGeneration.current.isCurrent(generation)) {
        clearSessionCacheScope();
        setUser(null);
        setOrg(null);
        setPaused(null);
        setLoading(false);
      }
      throw error;
    }
  }), [ownSignIn, leaveSession, endSignInBefore, keepSession, fetchMe, clearSessionCacheScope, router]);

  const sessionTicket = useCallback((): SessionTicket => ({ generation: authGeneration.current.capture(), identity: storedSessionIdentity() }), []);
  const adoptSession = useCallback((ticket: SessionTicket, accessToken: string, refreshToken: string) => adoptSessionIfCurrent(authGeneration.current, ticket, storedSessionIdentity(), () => {
    sessionCacheEpoch.current += 1;
    keepSession(accessToken, refreshToken);
    shownSession.current = storedSessionIdentity();
  }), [keepSession]);

  const verifyTwoStep = useCallback((challengeToken: string, proof: { code: string } | { recovery_code: string }) => ownSignIn(async () => {
    const generation = authGeneration.current.advance();
    const session = await exchangeTwoStepChallenge(challengeToken, proof);
    if (!authGeneration.current.isCurrent(generation)) return;
    // A recovery code: no session yet. A new authenticator comes first.
    if ('token' in session) {
      endSignInBefore({ keepDrafts: true });
      storeEnrolToken(session.token, session.reason);
      router.push(`/two-step-setup${oauthMarkerQuery()}`);
      return;
    }
    sessionCacheEpoch.current += 1;
    keepSession(session.accessToken, session.refreshToken);
    setLoading(true);
    await fetchMe();
    if (!authGeneration.current.isCurrent(generation)) return;
    router.push(takeReturnAddress(signedInUserId()) ?? '/dashboard');
  }), [ownSignIn, endSignInBefore, keepSession, fetchMe, router]);

  const signup = useCallback((name: string, email: string, password: string, orgName: string, setupToken?: string) => ownSignIn(async () => {
    setConnectionInterrupted(false);
    clearEnrolToken();
    const generation = authGeneration.current.advance();
    leaveSession();
    setLoading(true);
    try {
      // Hosted workspaces: the one-time setup token goes in the body, never in a URL.
      const res = await api.post('/api/auth/signup', signupRequestBody(name, email, password, orgName, setupToken, browserZone()));
      if (!authGeneration.current.isCurrent(generation)) return;
      const data = await readSignInResponse(res, 'Signup failed');
      if (!authGeneration.current.isCurrent(generation)) return;
      // Hosted: the first owner sets up two-step verification before anything else.
      const pending = readTwoStepPending(data);
      if (pending) {
        setLoading(false);
        endSignInBefore();
        storeEnrolToken(pending.token);
        keepReturnAddress('/setup-ai');
        router.push('/two-step-setup');
        return;
      }
      clearSessionLocalData();
      keepSession(data.accessToken, data.refreshToken);
      await fetchMe();
      if (!authGeneration.current.isCurrent(generation)) return;
      router.push('/setup-ai');
    } catch (error) {
      if (authGeneration.current.isCurrent(generation)) {
        clearSessionCacheScope();
        setUser(null);
        setOrg(null);
        setPaused(null);
        setLoading(false);
      }
      throw error;
    }
  }), [ownSignIn, leaveSession, endSignInBefore, keepSession, fetchMe, clearSessionCacheScope, router]);

  const logout = useCallback(async (options: LogoutOptions = {}) => {
    setConnectionInterrupted(false);
    setQuietRetryMs(null);
    clearEnrolToken();
    forgetReturnAddress();
    const refreshToken = readStoredRefreshToken();
    const app = deftApp();
    const accessToken = app ? readStoredAccessToken() : null;
    // Before the identity check has answered, the stored session says whose it is.
    const account = app ? appPushAccount(userRef.current, orgRef.current) ?? storedSessionIdentity()?.split(':').slice(0, 2).join(':') ?? null : null;
    const generation = authGeneration.current.advance();
    // From here to the wait everything happens in one step, at the press: the tokens are gone, an app at its own address
    // that is open here is hidden and told, and the notifications of this device begin to end.
    const appsLeft = leaveAddressApps();
    // Named before the tokens go: another tab that sees them go ends the subscription too, and so does this one.
    const ended = app ? undefined : endBrowserPush(refreshToken, { session: options.revokeServer !== false });
    api.clearTokens();
    // Nothing new shows or rings from here on, also while an app is waited for.
    disconnectSocket();
    // In the phone app the session's last request removes this device, for a few seconds at most, before the server
    // ends the session.
    const forgotten = app ? forgetAppDevice(app, { account, accessToken, refreshToken }) : null;
    // Only for such an app, a second at most: it forgets its own session before its frame goes. Nothing else is waited for.
    if (appsLeft) await appsLeft;
    // Unless another window has signed somebody in meanwhile.
    if (authGeneration.current.isCurrent(generation)) {
      leaveSession(true);
      router.replace(options.destination ?? '/login');
    }
    // The page is signed out by now.
    if (!app) return ended;
    await forgotten;
    if (refreshToken && options.revokeServer !== false) await revokeWebSessionBestEffort(refreshToken);
  }, [leaveSession, router]);

  const replaceUser = useCallback((nextUser: User) => {
    // A profile saved under a sign-in that has since gone is not the person now here.
    const signedInAs = signedInUserId();
    if (signedInAs && signedInAs !== nextUser.id) return;
    setActiveSessionRole(nextUser.role ?? null);
    setUser(nextUser);
    adoptAppearanceFor(nextUser.id, nextUser.appearance);
    const storedTz = nextUser.timezone;
    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    setUserTimezone(storedTz && storedTz !== 'UTC' ? storedTz : browserTz);
  }, []);

  const updateOrg = useCallback((next: { id: string; name: string; logo_url: string | null }, since?: Org | null) => {
    setOrg((current) => (current?.id === next.id && (since === undefined || since === current) ? { ...current, name: next.name, logo_url: next.logo_url } : current));
  }, []);

  const handleRetry = useCallback(() => {
    void fetchMe();
  }, [fetchMe]);

  const mail = user && mailOf?.userId === user.id ? mailOf.settings : null;
  const authValue = useMemo<AuthContextType>(() => ({
    user,
    org,
    paused,
    mail,
    loading,
    sessionCacheScope,
    login,
    verifyTwoStep,
    signup,
    logout,
    replaceUser,
    refreshUser: fetchMe,
    updateOrg,
    sessionTicket,
    adoptSession,
  }), [
    user,
    org,
    paused,
    mail,
    loading,
    sessionCacheScope,
    login,
    verifyTwoStep,
    signup,
    logout,
    replaceUser,
    fetchMe,
    updateOrg,
    sessionTicket,
    adoptSession,
  ]);

  return (
    <AuthContext.Provider value={authValue}>
      <AuthGate
        connectionInterrupted={connectionInterrupted}
        showReconnectingToast={(quietRetryMs !== null || refreshWaiting) && Boolean(user) && !connectionInterrupted}
        onRetry={handleRetry}
      >
        {children}
      </AuthGate>
    </AuthContext.Provider>
  );
}
