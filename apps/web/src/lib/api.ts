import { calmPausedBody, calmPausedRefusal } from './paused-notice';
import { requestSignal } from './request-signal';
import { noteApiResponse } from './error-telemetry';
import { isUnanswered, noteSentWrite, noteUnsentWrite, UnansweredWriteError, watchWrite } from './unsent-write';
import { clearSessionLocalData, onSessionEnd } from './session-local-data';
import { forgetChatDraftOwner } from './chat-drafts';
import { endAppSession } from './deft-app-bridge';
import { rememberReturnAddress } from './return-address';
import { signOutWaits } from './address-app-leave';
const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
/**
 * Asks lists for a short photo address instead of the photo itself
 * (lib/avatar-photos.ts). An API that does not know it answers as before, and
 * Accept needs no cross-origin permission of its own.
 */
const ACCEPT = 'application/json;avatars=address, */*';
const SESSION_REFRESH_EXEMPT_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/signup',
]);

const LEAVING_FOR_LOGIN_TTL_MS = 10_000;
let leavingForLogin = false;
let leavingForLoginTimer: ReturnType<typeof setTimeout> | null = null;
const leavingForLoginListeners = new Set<() => void>();

function clearLeavingForLogin(): void {
  leavingForLogin = false;
  if (leavingForLoginTimer !== null) {
    clearTimeout(leavingForLoginTimer);
    leavingForLoginTimer = null;
  }
}

/**
 * True once this page has started leaving for /login after a refused session,
 * and only while no sign-in is stored in this browser (so any new sign-in in
 * this window or another ends it at once).
 */
export function isLeavingForLogin(): boolean {
  if (!leavingForLogin) return false;
  if (readStoredAccessToken() || readStoredRefreshToken()) {
    clearLeavingForLogin();
    return false;
  }
  return true;
}

/** Hear when this page starts leaving for /login after a refused session. Returns how to stop. */
export function onLeavingForLogin(listener: () => void): () => void {
  leavingForLoginListeners.add(listener);
  return () => { leavingForLoginListeners.delete(listener); };
}

/**
 * After a session ends: remember where to come back to and load the sign-in
 * page. `session` is a token of the session that ended: the address is only
 * for that person. A request on the MCP authorization page belongs to the
 * outside client, whoever signs in, and `from=oauth` keeps the sign-in page
 * without COOP (next.config.ts), so the client's pop-up keeps its opener.
 * In the phone app the page leaves once the app has forgotten its keys, a second later at most: the promise is that wait.
 */
function sendToLoginAfterExpiry(session: string | null): Promise<void> | undefined {
  if (isLeavingForLogin()) return undefined;
  leavingForLogin = true;
  if (leavingForLoginTimer !== null) clearTimeout(leavingForLoginTimer);
  // If the browser stayed on the page (for example after "Leave site?"), stop suppressing requests after 10 s.
  leavingForLoginTimer = setTimeout(clearLeavingForLogin, LEAVING_FOR_LOGIN_TTL_MS);
  (leavingForLoginTimer as unknown as { unref?: () => void })?.unref?.();
  for (const listener of leavingForLoginListeners) {
    try { listener(); } catch { /* a listener must not block leaving for /login */ }
  }
  const oauth = window.location.pathname === '/oauth/authorize';
  rememberReturnAddress(oauth ? null : webSessionIdentity(session)?.split(':')[0] ?? null);
  const leave = () => { window.location.href = oauth ? '/login?expired=1&from=oauth' : '/login?expired=1'; };
  const forgotten = endAppSession();
  if (forgotten) return forgotten.then(leave);
  leave();
}

// ── Concurrency-guarded token refresh ────────────────────────────────────────
// A burst of concurrent 401 responses must only trigger ONE refresh call.
// Subsequent callers await the same in-flight promise and share the result,
// as long as they are of the same session (`of`: its refresh token).
let _refresh: { of: string | null; access: string | null; promise: Promise<string | null> } | null = null;
const RATE_LIMITED = Symbol('refresh-rate-limited');

/** The server could not establish session status; this is not a logout. */
export class SessionRefreshUnavailableError extends Error {
  constructor() {
    super('Connection interrupted. Your session will be checked again when Deft reconnects.');
    this.name = 'SessionRefreshUnavailableError';
  }
}

/**
 * The server asked this browser to wait before refreshing again (429). Still a
 * SessionRefreshUnavailableError, so every caller keeps the login and tries
 * later; `retryAfterMs` says when the next refresh may be sent.
 */
export class SessionRefreshRateLimitedError extends SessionRefreshUnavailableError {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super();
    this.retryAfterMs = retryAfterMs;
  }
}

export const REFRESH_BACKOFF_CAP_MS = 30_000;
/** The longest Retry-After honoured: the server's limit windows are a minute. */
const REFRESH_RETRY_AFTER_MAX_MS = 60_000;
/** Refresh requests one refreshAccessToken call sends while answered 429. */
const REFRESH_RATE_LIMIT_TRIES = 4;
// After a 429 no refresh is sent before this time, by any caller in this tab
// or (through storage) in another tab of this browser.
const REFRESH_NOT_BEFORE_KEY = 'deft-refresh-not-before';
// No wait this client sets is longer than this, so a stored time further
// ahead (the clock moved back since) is never honoured beyond it.
const REFRESH_NOT_BEFORE_MAX_AHEAD_MS = REFRESH_RETRY_AFTER_MAX_MS + 1000;
let refreshNotBefore = 0;
let refreshRateLimitStreak = 0;

function sharedRefreshNotBefore(): number {
  let stored = 0;
  try {
    stored = Number(typeof window !== 'undefined' ? localStorage.getItem(REFRESH_NOT_BEFORE_KEY) : null) || 0;
  } catch { /* storage unavailable: this tab's own wait still applies */ }
  // A time further ahead than any wait this client sets (the clock moved
  // back) is kept no later than that. Each is brought back on its own, so
  // this tab's own value never overwrites another tab's shorter wait.
  const latest = Date.now() + REFRESH_NOT_BEFORE_MAX_AHEAD_MS;
  if (refreshNotBefore > latest) refreshNotBefore = latest;
  if (stored > latest) {
    stored = latest;
    try { localStorage.setItem(REFRESH_NOT_BEFORE_KEY, String(latest)); } catch { /* storage unavailable */ }
  }
  return Math.max(refreshNotBefore, stored);
}

type RefreshWaitingListener = (waiting: boolean) => void;
const refreshWaitingListeners = new Set<RefreshWaitingListener>();

/**
 * Hear when a refresh starts waiting out a 429 (true) and when that refresh
 * is over (false), so a signed-in page can show a quiet note at once.
 * Returns the unsubscribe function.
 */
export function subscribeRefreshWaiting(listener: RefreshWaitingListener): () => void {
  refreshWaitingListeners.add(listener);
  return () => { refreshWaitingListeners.delete(listener); };
}

function announceRefreshWaiting(waiting: boolean) {
  for (const listener of refreshWaitingListeners) {
    try { listener(waiting); } catch { /* a listener must not break refresh */ }
  }
}

function setSharedRefreshNotBefore(at: number) {
  refreshNotBefore = at;
  try {
    if (typeof window === 'undefined') return;
    if (at > 0) localStorage.setItem(REFRESH_NOT_BEFORE_KEY, String(at));
    else localStorage.removeItem(REFRESH_NOT_BEFORE_KEY);
  } catch { /* storage unavailable */ }
}

/** A Retry-After header (seconds or an HTTP date) in milliseconds; 0 when absent or unreadable. */
export function parseRetryAfterMs(header: string | null, now = Date.now()): number {
  const value = header?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : 0;
}

/**
 * How long to wait before the next refresh after `attempt` earlier 429s:
 * exponential from 1 s with jitter (half to all of it), capped at 30 s, and
 * never sooner than Retry-After (honoured up to a minute, the server's limit
 * window, plus up to a second of spread so limited browsers do not return
 * together). Retrying before Retry-After would only be refused again.
 */
export function refreshBackoffDelayMs(attempt: number, retryAfterMs: number, random: () => number = Math.random): number {
  const r = Math.min(1, Math.max(0, random()));
  const exponential = Math.min(REFRESH_BACKOFF_CAP_MS, 1000 * 2 ** Math.max(0, attempt));
  const jittered = exponential * (0.5 + 0.5 * r);
  const floor = retryAfterMs > 0
    ? Math.min(retryAfterMs, REFRESH_RETRY_AFTER_MAX_MS) + r * 1000
    : 0;
  return Math.round(Math.max(floor, jittered));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function webSessionIdentity(token: string | null): string | null {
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

// The request reads this again on each send because a different tab may have signed out.
export const readStoredAccessToken = (): string | null => readStoredToken('deft-access-token');
export const readStoredRefreshToken = (): string | null => readStoredToken('deft-refresh-token');

/** The server's own words for a sign-in that is over. Any other 401 or 403 may be of something in between. */
const SESSION_OVER_CODES = new Set(['INVALID_TOKEN', 'NO_TOKEN', 'ORG_MEMBERSHIP_INACTIVE', 'TWO_STEP_REQUIRED', 'TWO_STEP_ENROLMENT_REQUIRED']);
export async function saysSessionIsOver(response: Response): Promise<boolean> {
  return (response.status === 401 || response.status === 403) && SESSION_OVER_CODES.has((await response.json().catch(() => null))?.code);
}

/** Null too where the browser refuses storage: nobody is signed in there. */
function readStoredToken(key: string): string | null {
  if (typeof window === 'undefined') return null;
  try { return localStorage.getItem(key); } catch { return null; }
}

export function isSameWebSession(first: string | null, second: string | null): boolean {
  const firstIdentity = webSessionIdentity(first);
  return firstIdentity !== null && firstIdentity === webSessionIdentity(second);
}

/** Whose session is stored, as `user id:workspace id`. */
export const storedAccount = (): string | null =>
  webSessionIdentity(readStoredAccessToken() ?? readStoredRefreshToken())?.split(':').slice(0, 2).join(':') ?? null;

export function isSamePerson(first: string, second: string): boolean {
  const person = webSessionIdentity(first)?.split(':')[0];
  return person !== undefined && person === webSessionIdentity(second)?.split(':')[0];
}

/**
 * Whether what is stored now is no longer the session of `anchor`: both tokens are gone, or one of them is of another
 * session (they are stored one after the other). Without an anchor there is nothing to compare.
 */
export function hasWebSessionChanged(
  anchor: string | null,
  currentAccessToken: string | null,
  currentRefreshToken: string | null,
): boolean {
  if (!anchor) return false;
  const stored = [currentAccessToken, currentRefreshToken].filter((token) => token !== null);
  // A token that names no session is only the same as itself.
  if (!webSessionIdentity(anchor)) return !stored.includes(anchor);
  return !stored.length || stored.some((token) => !isSameWebSession(anchor, token));
}

/** The same for the two tokens in this browser's storage. With nobody signed in before, any sign-in is a change. */
export function hasStoredSessionChanged(anchor: string | null): boolean {
  if (typeof window === 'undefined') return false;
  let access: string | null;
  let refresh: string | null;
  try {
    [access, refresh] = [localStorage.getItem('deft-access-token'), localStorage.getItem('deft-refresh-token')];
  } catch {
    // Storage is refused: there is nothing to compare with.
    return false;
  }
  return anchor ? hasWebSessionChanged(anchor, access, refresh) : Boolean(access ?? refresh);
}

/**
 * Silently refresh the access token using the stored refresh token.
 * Updates both the in-memory ApiClient singleton and localStorage.
 * Returns the new access token, or null for missing/denied authority. Null also
 * means that another session is signed in by now: callers must check that
 * before they end a session (hasWebSessionChanged).
 * Throws SessionRefreshUnavailableError for unavailable transport or an
 * unconfirmed response. Callers must not turn that uncertainty into logout.
 * A 429 is waited out (Retry-After, jittered exponential back-off) before
 * SessionRefreshRateLimitedError is thrown.
 *
 * Exported so socket.ts can import it directly without coupling to the class.
 */
export async function refreshAccessToken(): Promise<string | null> {
  const observedRefresh = readStoredRefreshToken();
  if (_refresh && (_refresh.of === observedRefresh || isSameWebSession(_refresh.of, observedRefresh))) return _refresh.promise;
  let announcedWaiting = false;
  const announceWaiting = () => {
    if (announcedWaiting) return;
    announcedWaiting = true;
    announceRefreshWaiting(true);
  };
  const rotate = async () => {
    for (let tries = 1; ; tries++) {
      const wait = sharedRefreshNotBefore() - Date.now();
      if (wait > 0) {
        announceWaiting();
        await sleep(wait);
      }
      const outcome = await rotateOnce();
      if (outcome !== RATE_LIMITED) return outcome;
      if (tries >= REFRESH_RATE_LIMIT_TRIES) {
        throw new SessionRefreshRateLimitedError(Math.max(0, sharedRefreshNotBefore() - Date.now()));
      }
    }
  };
  // Another window has stored other tokens meanwhile. They are used only when both belong to the session this call is
  // for: it may have signed out, and someone else in, even between the two reads. Otherwise nothing changes here.
  const takeStoredRenewal = (refresh: string | null): string | null => {
    const access = readStoredAccessToken();
    if (!refresh || !access || !isSameWebSession(observedRefresh, refresh) || !isSameWebSession(observedRefresh, access)) return null;
    api.useStoredTokens(access, refresh);
    return access;
  };
  const rotateOnce = async (): Promise<string | null | typeof RATE_LIMITED> => {
    const refresh = readStoredRefreshToken();
    if (!refresh) return null;
    // Another tab may have rotated while this caller waited for the lock.
    if (refresh !== observedRefresh) return takeStoredRenewal(refresh);
    try {
      const r = await fetch(`${API_URL}/api/auth/refresh`, {
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: refresh }),
      });
      if (r.status === 429) {
        // Busy, not unreachable: wait as asked, longer each time, then try again.
        const delay = refreshBackoffDelayMs(refreshRateLimitStreak, parseRetryAfterMs(r.headers.get('Retry-After')));
        refreshRateLimitStreak += 1;
        setSharedRefreshNotBefore(Date.now() + delay);
        announceWaiting();
        return RATE_LIMITED;
      }
      refreshRateLimitStreak = 0;
      setSharedRefreshNotBefore(0);
      if (!r.ok && await saysSessionIsOver(r)) return null;
      if (!r.ok) throw new SessionRefreshUnavailableError();
      const j = await r.json();
      if (typeof j.accessToken !== 'string' || typeof j.refreshToken !== 'string') throw new SessionRefreshUnavailableError();
      // Logout or a new login during the request must not resurrect this session.
      const stored = localStorage.getItem('deft-refresh-token');
      if (stored !== refresh) return takeStoredRenewal(stored);
      // The access token of a new sign-in is stored before its refresh token.
      if (hasStoredSessionChanged(refresh)) return null;
      // Mirror into the singleton instance and localStorage.
      // `api` is initialised before this closure ever runs (module-level const).
      api.setTokens(j.accessToken, j.refreshToken);
      return j.accessToken as string;
    } catch {
      throw new SessionRefreshUnavailableError();
    }
  };
  const locks = typeof window !== 'undefined' ? window.navigator?.locks : undefined;
  // Another tab may hold the lock while it waits out a 429: say so now, not
  // only once this tab gets the lock.
  if (sharedRefreshNotBefore() > Date.now()) announceWaiting();
  const mine = { of: observedRefresh, access: readStoredAccessToken(), promise: locks ? locks.request('deft-web-session-refresh', rotate) : rotate() };
  _refresh = mine;
  try {
    return await mine.promise;
  } finally {
    if (_refresh === mine) _refresh = null;
    if (announcedWaiting) announceRefreshWaiting(false);
  }
}

// ── Reads started ahead ──────────────────────────────────────────────────────
// Answers asked for with the sign-in check, before the screen that needs them
// exists (lib/first-reads.ts). Nothing is shown from here: a screen gets one
// only by asking for the same path (api.get), and screens wait for the check.
type ReadAhead = { token: string; response: Promise<Response>; answeredAt: number | null };
const readsAhead = new Map<string, ReadAhead>();
/** An answer older than this when it is asked for is read again. One nobody asked for is dropped. */
const READ_AHEAD_MAX_AGE_MS = 5_000;
/** How long the sign-in check, and a read sent with it, waits for its answer. */
export const SIGN_IN_CHECK_TIMEOUT_MS = 10_000;
onSessionEnd(() => readsAhead.clear());
/** Whether `path` was asked for ahead and not taken yet: a `get` of it then answers sooner than any other read. */
export const hasReadAhead = (path: string): boolean => readsAhead.has(path);

class ApiClient {
  private accessToken: string | null = null;
  private refreshToken: string | null = null;

  constructor() {
    if (typeof window !== 'undefined') {
      this.accessToken = readStoredAccessToken();
      this.refreshToken = readStoredRefreshToken();
    }
  }

  setTokens(access: string, refresh: string) {
    this.accessToken = access;
    this.refreshToken = refresh;
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', refresh);
    clearLeavingForLogin();
  }

  /** Takes over what another window stored. Never written back: storage may have moved on since it was read. */
  useStoredTokens(access: string | null, refresh: string | null) {
    this.accessToken = access;
    this.refreshToken = refresh;
  }

  /** `keepDrafts`: the session ended by itself, so chat drafts wait for the same person. Otherwise it is a sign-out. */
  clearTokens({ keepDrafts = false }: { keepDrafts?: boolean } = {}) {
    // Before the tokens: another tab that hears of the sign-out must already see that no draft may stay.
    if (!keepDrafts) forgetChatDraftOwner();
    this.accessToken = null;
    this.refreshToken = null;
    try {
      localStorage.removeItem('deft-access-token');
      localStorage.removeItem('deft-refresh-token');
    } catch { /* storage is refused: nothing was stored */ }
    // Every sign-out, sign-in and session end passes here: what was kept for that person goes too.
    clearSessionLocalData({ keepDrafts });
  }

  getAccessToken() {
    return this.accessToken;
  }

  /** Renews the session for a request of `method`: when the server is not reached here, the request is not sent either. */
  private async refreshFor(method: string | undefined, path: string): Promise<string | null> {
    try {
      return await refreshAccessToken();
    } catch (error) {
      if (!(error instanceof SessionRefreshUnavailableError)) throw error;
      // Requests at the same moment wait for one renewal and get one error. Each gets its own, so a read's says nothing of a change.
      const own = error instanceof SessionRefreshRateLimitedError ? new SessionRefreshRateLimitedError(error.retryAfterMs) : new SessionRefreshUnavailableError();
      noteUnsentWrite(method, own, path);
      throw own;
    }
  }

  /** An answer as the screens get it. A change that only a server on the way answered is one without an answer. */
  private async answer(method: string, path: string, response: Response): Promise<Response> {
    if (method !== 'GET' && method !== 'HEAD') {
      if (await isUnanswered(response)) {
        const error = new UnansweredWriteError();
        noteUnsentWrite(method, error, path);
        throw error;
      }
      if (response.ok) noteSentWrite(method, path);
    }
    return calmPausedRefusal(response, method);
  }

  private async fetchWithRetry(path: string, options: RequestInit, timeoutMs?: number, once = false): Promise<Response> {
    const method = (options.method ?? 'GET').toUpperCase();
    const retries = !once && (method === 'GET' || method === 'HEAD') ? 2 : 0;

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0 && !SESSION_REFRESH_EXEMPT_PATHS.has(path) && isLeavingForLogin()) {
        return new Response(null, { status: 401 });
      }
      try {
        if (!timeoutMs) return await fetch(`${API_URL}${path}`, options);
        const { signal, cleanup } = requestSignal(options.signal, timeoutMs);
        try {
          return await fetch(`${API_URL}${path}`, { ...options, signal });
        } finally {
          cleanup?.();
        }
      } catch (err) {
        // Only retry safe reads after network errors, never ambiguous writes.
        if (attempt === retries || !(err instanceof TypeError)) {
          if (!options.signal?.aborted) noteUnsentWrite(method, err, path); // called off by the page: no news
          throw err;
        }
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
    throw new Error('Request failed after retries');
  }

  /**
   * `requestTimeoutMs` times out each network request on its own, so waiting
   * for a session refresh (which can take a while after a 429) never uses up
   * the time of the request sent after it. `once`: no retry
   * after a network error, for a read that is work to answer. `ahead` is for
   * readAhead: that, and no error report, since the screen asks again.
   */
  async fetch(path: string, requestOptions: RequestInit & { requestTimeoutMs?: number; once?: boolean; ahead?: boolean } = {}): Promise<Response> {
    const { requestTimeoutMs, ahead = false, once = ahead, ...options } = requestOptions;
    if (typeof window !== 'undefined') {
      this.accessToken = readStoredAccessToken();
      this.refreshToken = readStoredRefreshToken();
    }
    const headers = new Headers(options.headers);
    if (!headers.has('Accept')) headers.set('Accept', ACCEPT);
    const requestSessionAnchor = this.accessToken ?? this.refreshToken;
    // A sign-in has nothing to do with whoever is signed in still.
    const signingIn = SESSION_REFRESH_EXEMPT_PATHS.has(path);
    if (!signingIn && isLeavingForLogin()) return new Response(null, { status: 401 });

    // Proactive refresh: if we have a refresh token but no access token
    // (e.g. cold page load after access token expired), refresh upfront
    // so the initial request doesn't 401 and force a retry.
    if (!signingIn && !this.accessToken && this.refreshToken) {
      await this.refreshFor(options.method, path);
      const currentAccessToken = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : this.accessToken;
      const currentRefreshToken = typeof window !== 'undefined' ? localStorage.getItem('deft-refresh-token') : this.refreshToken;
      this.accessToken = currentAccessToken;
      this.refreshToken = currentRefreshToken;
      if (hasWebSessionChanged(requestSessionAnchor, currentAccessToken, currentRefreshToken)) {
        return new Response(null, { status: 401 });
      }
      // Refused: the sign-in check, sent with this read, ends the session.
      if (ahead && !currentAccessToken) return new Response(null, { status: 401 });
    }
    // Nobody is signed in, and no session ran out: the next person is not led to this page.
    if (!this.accessToken && signOutWaits()) return new Response(null, { status: 401 });

    const requestAccessToken = this.accessToken;
    if (this.accessToken && !signingIn) {
      headers.set('Authorization', `Bearer ${this.accessToken}`);
    }
    const method = (options.method ?? 'GET').toUpperCase();
    if (options.body && !headers.has('Content-Type') && method !== 'GET' && method !== 'HEAD') {
      headers.set('Content-Type', 'application/json');
    }

    let response = await this.fetchWithRetry(path, { ...options, headers }, requestTimeoutMs, once);

    // Reactive 401 interceptor: access token was present but has since expired.
    // Attempt a silent refresh (concurrency-guarded) and retry the original
    // request exactly once. Only an explicitly denied refresh clears tokens.
    if (response.status === 401 && !signingIn) {
      if (hasStoredSessionChanged(requestSessionAnchor) || isLeavingForLogin()) return response;
      // Another request already refreshed this session: use its token before
      // asking for one more.
      const currentAccessToken = typeof window !== 'undefined' ? readStoredAccessToken() : this.accessToken;
      if (currentAccessToken && currentAccessToken !== requestAccessToken) {
        headers.set('Authorization', `Bearer ${currentAccessToken}`);
        response = await this.fetchWithRetry(path, { ...options, headers }, requestTimeoutMs, once);
        if (response.status !== 401 || hasStoredSessionChanged(requestSessionAnchor)) {
          if (!ahead) noteApiResponse(method, path, response);
          return this.answer(method, path, response);
        }
      }
      const fresh = await this.refreshFor(options.method, path);
      if (fresh) {
        if (!isSameWebSession(requestAccessToken, fresh)) return response;
        headers.set('Authorization', `Bearer ${fresh}`);
        response = await this.fetchWithRetry(path, { ...options, headers }, requestTimeoutMs, once);
      } else {
        if (hasStoredSessionChanged(requestSessionAnchor)) return response;
        this.clearTokens({ keepDrafts: true });
        // Store current path for post-login redirect
        if (typeof window !== 'undefined') {
          console.warn('[auth] Session expired, redirecting to login');
          const leaving = sendToLoginAfterExpiry(requestSessionAnchor);
          if (leaving) await leaving;
        }
      }
    }

    // A 5xx is reported to this workspace's own server (lib/error-telemetry.ts).
    if (!ahead) noteApiResponse(method, path, response);
    return this.answer(method, path, response);
  }

  /** Asks for `path` now, once, for the first `get` of it. */
  readAhead(path: string): void {
    const token = readStoredAccessToken() ?? readStoredRefreshToken();
    if (!token || !isSameWebSession(token, token)) return;
    const waiting = readsAhead.get(path);
    if (waiting && isSameWebSession(waiting.token, token)) return;
    const drop = () => { if (readsAhead.get(path) === read) readsAhead.delete(path); };
    const read: ReadAhead = { token, answeredAt: null, response: this.fetch(path, { requestTimeoutMs: SIGN_IN_CHECK_TIMEOUT_MS, ahead: true }).then(async (response) => {
      // The body too, handed over without another turn of the event loop: a
      // chat's catch-up read, which starts moments later, replaces an opening
      // read that is still being read out.
      const body = await response.text();
      read.answeredAt = Date.now();
      setTimeout(drop, READ_AHEAD_MAX_AGE_MS);
      const whole = new Response(body, { status: response.status, headers: response.headers });
      whole.json = async () => JSON.parse(body);
      return whole;
    }) };
    // A failure is not reported here: `get` asks again.
    read.response.catch(drop);
    readsAhead.set(path, read);
  }

  /** Forgets what was asked for ahead: each `get` asks for itself. */
  dropReadsAhead(): void {
    readsAhead.clear();
  }

  async get(path: string) {
    const ahead = readsAhead.get(path);
    if (!ahead) return this.fetch(path);
    readsAhead.delete(path);
    if (ahead.answeredAt === null || Date.now() - ahead.answeredAt <= READ_AHEAD_MAX_AGE_MS) {
      const response = await ahead.response.catch(() => null);
      // An answer, or being told to wait (429). Any other refusal may no longer hold and is asked again.
      if (response && (response.ok || response.status === 429) && isSameWebSession(ahead.token, readStoredAccessToken())) return response;
    }
    return this.fetch(path);
  }

  async post(path: string, body?: unknown, options?: { headers?: HeadersInit; requestTimeoutMs?: number; keepalive?: boolean; signal?: AbortSignal }) {
    const sent = this.fetch(path, {
      method: 'POST',
      ...(options?.keepalive ? { keepalive: true } : {}),
      requestTimeoutMs: options?.requestTimeoutMs,
      body: body ? JSON.stringify(body) : undefined,
      headers: options?.headers,
      signal: options?.signal,
    });
    // One with a time limit ends by itself, and its screen says so.
    return options?.requestTimeoutMs ? sent : watchWrite(path, sent);
  }

  async patch(path: string, body?: unknown, options?: { signal?: AbortSignal; keepalive?: boolean }) {
    return watchWrite(path, this.fetch(path, {
      method: 'PATCH',
      ...options,
      body: body ? JSON.stringify(body) : undefined,
    }));
  }

  async put(path: string, body?: unknown) {
    return watchWrite(path, this.fetch(path, {
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined,
    }));
  }

  async delete(path: string, body?: unknown) {
    return watchWrite(path, this.fetch(path, {
      method: 'DELETE',
      body: body ? JSON.stringify(body) : undefined,
    }));
  }

  /** Sends a file, with other fields of its form in `fields`. */
  async upload(path: string, file: File, options?: { fields?: Record<string, string>; headers?: Record<string, string> }): Promise<Response> {
    if (isLeavingForLogin()) return new Response(null, { status: 401 });
    if (typeof window !== 'undefined') {
      this.accessToken = readStoredAccessToken();
      this.refreshToken = readStoredRefreshToken();
    }
    const headers = new Headers();
    const requestSessionAnchor = this.accessToken ?? this.refreshToken;

    // Proactive refresh: if we have a refresh token but no access token
    // (e.g. cold page load after access token expired), refresh upfront
    // so the initial request doesn't 401 and force a retry.
    if (!this.accessToken && this.refreshToken) {
      await this.refreshFor('POST', path);
      const currentAccessToken = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : this.accessToken;
      const currentRefreshToken = typeof window !== 'undefined' ? localStorage.getItem('deft-refresh-token') : this.refreshToken;
      this.accessToken = currentAccessToken;
      this.refreshToken = currentRefreshToken;
      if (hasWebSessionChanged(requestSessionAnchor, currentAccessToken, currentRefreshToken)) {
        return new Response(null, { status: 401 });
      }
    }
    if (!this.accessToken && signOutWaits()) return new Response(null, { status: 401 });

    const requestAccessToken = this.accessToken;
    if (this.accessToken) {
      headers.set('Authorization', `Bearer ${this.accessToken}`);
    }
    // Don't set Content-Type — let browser set it with boundary for multipart
    const formData = new FormData();
    formData.append('file', file);
    for (const [name, value] of Object.entries(options?.fields ?? {})) formData.append(name, value);
    for (const [name, value] of Object.entries(options?.headers ?? {})) headers.set(name, value);

    let response = await this.fetchWithRetry(path, {
      method: 'POST',
      headers,
      body: formData,
    });

    // Reactive 401 interceptor (same pattern as fetch() above)
    if (response.status === 401) {
      if (hasStoredSessionChanged(requestSessionAnchor)) return response;
      const fresh = await this.refreshFor('POST', path);
      if (fresh) {
        if (!isSameWebSession(requestAccessToken, fresh)) return response;
        headers.set('Authorization', `Bearer ${fresh}`);
        response = await this.fetchWithRetry(path, { method: 'POST', headers, body: formData });
      } else {
        if (hasStoredSessionChanged(requestSessionAnchor)) return response;
        this.clearTokens({ keepDrafts: true });
        const leaving = typeof window !== 'undefined' ? sendToLoginAfterExpiry(requestSessionAnchor) : undefined;
        if (leaving) await leaving;
      }
    }

    noteApiResponse('POST', path, response);
    return this.answer('POST', path, response);
  }
}

export const api = new ApiClient();

/** A refusal belongs only to the sign-in that asked. Another tab may have renewed it meanwhile. */
async function renewForFile(session: string): Promise<string | null> {
  const renewal = refreshAccessToken();
  // A parallel upload may have joined an earlier renewal. Compare both tokens
  // from its start, even if another window has only written the new access token.
  const attempt = _refresh;
  const fresh = await renewal;
  if (!fresh && attempt && attempt.of === readStoredRefreshToken()
    && attempt.access === readStoredAccessToken() && !hasStoredSessionChanged(session)) {
    api.clearTokens({ keepDrafts: true });
    await sendToLoginAfterExpiry(session);
  }
  return fresh;
}

/** What sendFile answers: the HTTP status (0 when the request never completed) and the parsed JSON body, if any. */
export type SentFile = { status: number; body: unknown; aborted: boolean };

/**
 * Sends `file` as the raw body of a POST to `path` (never multipart), with
 * upload progress, the signed-in session's Bearer token and `headers`.
 * On a 401 it refreshes the session once and sends again, as api.fetch
 * does. Used for files in drives (lib/drive-files.ts), whose API streams
 * the body to disk.
 */
export async function sendFile(path: string, file: Blob, options: {
  headers?: Record<string, string>; onProgress?: (sent: number, total: number) => void; signal?: AbortSignal;
} = {}): Promise<SentFile> {
  const cancelled = { status: 0, body: null, aborted: true };
  if (options.signal?.aborted) return cancelled;
  if (isLeavingForLogin()) return { status: 401, body: null, aborted: false };
  const attempt = (token: string) => new Promise<SentFile>((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_URL}${path}`);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    for (const [name, value] of Object.entries(options.headers ?? {})) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => options.onProgress?.(event.loaded, event.lengthComputable ? event.total : file.size);
    const finish = (aborted: boolean) => {
      let body: unknown = null;
      try { body = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { body = null; }
      const status = aborted ? 0 : xhr.status;
      resolve({ status, body: aborted ? body : calmPausedBody(status, body, 'POST'), aborted });
    };
    xhr.onload = () => finish(false);
    xhr.onerror = () => finish(false);
    xhr.onabort = () => finish(true);
    xhr.ontimeout = () => finish(false);
    if (options.signal) {
      if (options.signal.aborted) { finish(true); return; }
      options.signal.addEventListener('abort', () => xhr.abort(), { once: true });
    }
    xhr.send(file);
  });
  // A failed renewal must reach the caller before any file bytes are sent or retried.
  try {
    let token = readStoredAccessToken();
    const refresh = readStoredRefreshToken();
    if (!token && refresh) token = await renewForFile(refresh);
    if (options.signal?.aborted) return cancelled;
    if (!token || isLeavingForLogin()) return { status: 401, body: null, aborted: false };
    const first = await attempt(token);
    if (first.status !== 401 || first.aborted || hasStoredSessionChanged(token)) return first;
    const fresh = await renewForFile(token);
    if (options.signal?.aborted) return cancelled;
    if (!fresh || !isSameWebSession(token, fresh) || isLeavingForLogin()) return first;
    return attempt(fresh);
  } catch (error) {
    if (options.signal?.aborted) return cancelled;
    throw error;
  }
}
