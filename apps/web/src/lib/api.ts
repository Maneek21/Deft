import { calmPausedRefusal } from './paused-notice';
import { requestSignal } from './request-signal';
import { noteApiResponse } from './error-telemetry';
import { clearSessionLocalData, onSessionEnd } from './session-local-data';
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

/**
 * After a session ends: remember where to come back to and load the sign-in
 * page. On the MCP authorization page the whole request (its query) is kept,
 * and `from=oauth` keeps the sign-in page without COOP (next.config.ts), so
 * an outside client's pop-up keeps its opener.
 */
function sendToLoginAfterExpiry() {
  const oauth = window.location.pathname === '/oauth/authorize';
  sessionStorage.setItem('deft-redirect-after-login', oauth ? `${window.location.pathname}${window.location.search}` : window.location.pathname);
  window.location.href = oauth ? '/login?expired=1&from=oauth' : '/login?expired=1';
}

// ── Concurrency-guarded token refresh ────────────────────────────────────────
// A burst of concurrent 401 responses must only trigger ONE refresh call.
// Subsequent callers await the same in-flight promise and share the result.
let _refreshPromise: Promise<string | null> | null = null;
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
export function readStoredAccessToken(): string | null {
  return typeof window === 'undefined' ? null : localStorage.getItem('deft-access-token');
}

export function isSameWebSession(first: string | null, second: string | null): boolean {
  const firstIdentity = webSessionIdentity(first);
  return firstIdentity !== null && firstIdentity === webSessionIdentity(second);
}

function hasWebSessionChanged(
  anchor: string | null,
  currentAccessToken: string | null,
  currentRefreshToken: string | null,
): boolean {
  if (!anchor) return false;
  const current = currentAccessToken ?? currentRefreshToken;
  return current !== anchor && !isSameWebSession(anchor, current);
}

/**
 * Silently refresh the access token using the stored refresh token.
 * Updates both the in-memory ApiClient singleton and localStorage.
 * Returns the new access token, or null for missing/denied authority.
 * Throws SessionRefreshUnavailableError for unavailable transport or an
 * unconfirmed response. Callers must not turn that uncertainty into logout.
 * A 429 is waited out (Retry-After, jittered exponential back-off) before
 * SessionRefreshRateLimitedError is thrown.
 *
 * Exported so socket.ts can import it directly without coupling to the class.
 */
export async function refreshAccessToken(): Promise<string | null> {
  if (_refreshPromise) return _refreshPromise;
  const observedRefresh = typeof window !== 'undefined'
      ? localStorage.getItem('deft-refresh-token')
      : null;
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
  const rotateOnce = async (): Promise<string | null | typeof RATE_LIMITED> => {
    const refresh = typeof window !== 'undefined' ? localStorage.getItem('deft-refresh-token') : null;
    if (!refresh) return null;
    // Another tab may have rotated while this caller waited for the lock.
    if (refresh !== observedRefresh) {
      const access = localStorage.getItem('deft-access-token');
      if (access) api.setTokens(access, refresh);
      return access;
    }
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
      if (r.status === 401 || r.status === 403) return null;
      if (!r.ok) throw new SessionRefreshUnavailableError();
      const j = await r.json();
      if (typeof j.accessToken !== 'string' || typeof j.refreshToken !== 'string') throw new SessionRefreshUnavailableError();
      // Logout or a new login during the request must not resurrect this session.
      if (localStorage.getItem('deft-refresh-token') !== refresh) return null;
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
  _refreshPromise = locks ? locks.request('deft-web-session-refresh', rotate) : rotate();
  try {
    return await _refreshPromise;
  } finally {
    _refreshPromise = null;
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
      try {
        this.accessToken = readStoredAccessToken();
        this.refreshToken = localStorage.getItem('deft-refresh-token');
      } catch {
        // Storage is refused: the app still starts, signed out.
      }
    }
  }

  setTokens(access: string, refresh: string) {
    this.accessToken = access;
    this.refreshToken = refresh;
    localStorage.setItem('deft-access-token', access);
    localStorage.setItem('deft-refresh-token', refresh);
  }

  clearTokens() {
    this.accessToken = null;
    this.refreshToken = null;
    localStorage.removeItem('deft-access-token');
    localStorage.removeItem('deft-refresh-token');
    // Every sign-out, sign-in and session end passes here: what was kept for that person goes too.
    clearSessionLocalData();
  }

  getAccessToken() {
    return this.accessToken;
  }

  private async fetchWithRetry(url: string, options: RequestInit, timeoutMs?: number, once = false): Promise<Response> {
    const method = (options.method ?? 'GET').toUpperCase();
    const retries = !once && (method === 'GET' || method === 'HEAD') ? 2 : 0;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        if (!timeoutMs) return await fetch(url, options);
        const { signal, cleanup } = requestSignal(options.signal, timeoutMs);
        try {
          return await fetch(url, { ...options, signal });
        } finally {
          cleanup?.();
        }
      } catch (err) {
        // Only retry safe reads after network errors, never ambiguous writes.
        if (attempt === retries || !(err instanceof TypeError)) throw err;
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
      this.refreshToken = localStorage.getItem('deft-refresh-token');
    }
    const headers = new Headers(options.headers);
    if (!headers.has('Accept')) headers.set('Accept', ACCEPT);
    const requestSessionAnchor = this.accessToken ?? this.refreshToken;

    // Proactive refresh: if we have a refresh token but no access token
    // (e.g. cold page load after access token expired), refresh upfront
    // so the initial request doesn't 401 and force a retry.
    if (!this.accessToken && this.refreshToken) {
      await refreshAccessToken();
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

    const requestAccessToken = this.accessToken;
    if (this.accessToken) {
      headers.set('Authorization', `Bearer ${this.accessToken}`);
    }
    const method = (options.method ?? 'GET').toUpperCase();
    if (options.body && !headers.has('Content-Type') && method !== 'GET' && method !== 'HEAD') {
      headers.set('Content-Type', 'application/json');
    }

    let response = await this.fetchWithRetry(`${API_URL}${path}`, { ...options, headers }, requestTimeoutMs, once);

    // Reactive 401 interceptor: access token was present but has since expired.
    // Attempt a silent refresh (concurrency-guarded) and retry the original
    // request exactly once. Only an explicitly denied refresh clears tokens.
    if (response.status === 401 && !SESSION_REFRESH_EXEMPT_PATHS.has(path)) {
      const currentAccessToken = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : this.accessToken;
      if (currentAccessToken !== requestAccessToken && !isSameWebSession(requestAccessToken, currentAccessToken)) {
        return response;
      }
      // Another request already refreshed this session: use its token before
      // asking for one more.
      if (currentAccessToken && currentAccessToken !== requestAccessToken) {
        headers.set('Authorization', `Bearer ${currentAccessToken}`);
        response = await this.fetchWithRetry(`${API_URL}${path}`, { ...options, headers }, requestTimeoutMs, once);
        const stillSignedIn = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : this.accessToken;
        if (response.status !== 401 || !isSameWebSession(requestAccessToken, stillSignedIn)) {
          if (!ahead) noteApiResponse(method, path, response);
          return calmPausedRefusal(response, method);
        }
      }
      const fresh = await refreshAccessToken();
      if (fresh) {
        if (!isSameWebSession(requestAccessToken, fresh)) return response;
        headers.set('Authorization', `Bearer ${fresh}`);
        response = await this.fetchWithRetry(`${API_URL}${path}`, { ...options, headers }, requestTimeoutMs, once);
      } else {
        const latestAccessToken = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : this.accessToken;
        if (latestAccessToken !== requestAccessToken && !isSameWebSession(requestAccessToken, latestAccessToken)) {
          return response;
        }
        this.clearTokens();
        // Store current path for post-login redirect
        if (typeof window !== 'undefined') {
          console.warn('[auth] Session expired, redirecting to login');
          sendToLoginAfterExpiry();
        }
      }
    }

    // A 5xx is reported to this workspace's own server (lib/error-telemetry.ts).
    if (!ahead) noteApiResponse(method, path, response);
    return calmPausedRefusal(response, method);
  }

  /** Asks for `path` now, once, for the first `get` of it. */
  readAhead(path: string): void {
    const token = readStoredAccessToken() ?? localStorage.getItem('deft-refresh-token');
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

  async post(path: string, body?: unknown, options?: { headers?: HeadersInit; requestTimeoutMs?: number }) {
    return this.fetch(path, {
      method: 'POST',
      requestTimeoutMs: options?.requestTimeoutMs,
      body: body ? JSON.stringify(body) : undefined,
      headers: options?.headers,
    });
  }

  async patch(path: string, body?: unknown, options?: { signal: AbortSignal }) {
    return this.fetch(path, {
      method: 'PATCH',
      ...(options && { signal: options.signal }),
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async put(path: string, body?: unknown) {
    return this.fetch(path, {
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async delete(path: string, body?: unknown) {
    return this.fetch(path, {
      method: 'DELETE',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  /** Sends a file, with other fields of its form in `fields`. */
  async upload(path: string, file: File, options?: { fields?: Record<string, string>; headers?: Record<string, string> }): Promise<Response> {
    if (typeof window !== 'undefined') {
      this.accessToken = readStoredAccessToken();
      this.refreshToken = localStorage.getItem('deft-refresh-token');
    }
    const headers = new Headers();
    const requestSessionAnchor = this.accessToken ?? this.refreshToken;

    // Proactive refresh: if we have a refresh token but no access token
    // (e.g. cold page load after access token expired), refresh upfront
    // so the initial request doesn't 401 and force a retry.
    if (!this.accessToken && this.refreshToken) {
      await refreshAccessToken();
      const currentAccessToken = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : this.accessToken;
      const currentRefreshToken = typeof window !== 'undefined' ? localStorage.getItem('deft-refresh-token') : this.refreshToken;
      this.accessToken = currentAccessToken;
      this.refreshToken = currentRefreshToken;
      if (hasWebSessionChanged(requestSessionAnchor, currentAccessToken, currentRefreshToken)) {
        return new Response(null, { status: 401 });
      }
    }

    const requestAccessToken = this.accessToken;
    if (this.accessToken) {
      headers.set('Authorization', `Bearer ${this.accessToken}`);
    }
    // Don't set Content-Type — let browser set it with boundary for multipart
    const formData = new FormData();
    formData.append('file', file);
    for (const [name, value] of Object.entries(options?.fields ?? {})) formData.append(name, value);
    for (const [name, value] of Object.entries(options?.headers ?? {})) headers.set(name, value);

    let response = await this.fetchWithRetry(`${API_URL}${path}`, {
      method: 'POST',
      headers,
      body: formData,
    });

    // Reactive 401 interceptor (same pattern as fetch() above)
    if (response.status === 401) {
      const currentAccessToken = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : this.accessToken;
      if (currentAccessToken !== requestAccessToken && !isSameWebSession(requestAccessToken, currentAccessToken)) {
        return response;
      }
      const fresh = await refreshAccessToken();
      if (fresh) {
        if (!isSameWebSession(requestAccessToken, fresh)) return response;
        headers.set('Authorization', `Bearer ${fresh}`);
        response = await this.fetchWithRetry(`${API_URL}${path}`, { method: 'POST', headers, body: formData });
      } else {
        const latestAccessToken = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : this.accessToken;
        if (latestAccessToken !== requestAccessToken && !isSameWebSession(requestAccessToken, latestAccessToken)) {
          return response;
        }
        this.clearTokens();
        if (typeof window !== 'undefined') sendToLoginAfterExpiry();
      }
    }

    noteApiResponse('POST', path, response);
    return calmPausedRefusal(response, 'POST');
  }
}

export const api = new ApiClient();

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
  const attempt = (token: string | null) => new Promise<SentFile>((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_URL}${path}`);
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    for (const [name, value] of Object.entries(options.headers ?? {})) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => options.onProgress?.(event.loaded, event.lengthComputable ? event.total : file.size);
    const finish = (aborted: boolean) => {
      let body: unknown = null;
      try { body = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { body = null; }
      resolve({ status: aborted ? 0 : xhr.status, body, aborted });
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
  let token = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : null;
  if (!token && typeof window !== 'undefined' && localStorage.getItem('deft-refresh-token')) token = await refreshAccessToken().catch(() => null);
  const first = await attempt(token);
  if (first.status !== 401 || first.aborted) return first;
  const fresh = await refreshAccessToken().catch(() => null);
  if (!fresh || !isSameWebSession(token, fresh)) return first;
  return attempt(fresh);
}
