import { calmPausedRefusal } from './paused-notice';
import { noteApiResponse } from './error-telemetry';
import { clearAllChatDrafts } from './chat-drafts';
const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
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

/** The server could not establish session status; this is not a logout. */
export class SessionRefreshUnavailableError extends Error {
  constructor() {
    super('Connection interrupted. Your session will be checked again when Deft reconnects.');
    this.name = 'SessionRefreshUnavailableError';
  }
}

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
 *
 * Exported so socket.ts can import it directly without coupling to the class.
 */
export async function refreshAccessToken(): Promise<string | null> {
  if (_refreshPromise) return _refreshPromise;
  const observedRefresh = typeof window !== 'undefined'
      ? localStorage.getItem('deft-refresh-token')
      : null;
  const rotate = async () => {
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
  _refreshPromise = locks ? locks.request('deft-web-session-refresh', rotate) : rotate();
  try {
    return await _refreshPromise;
  } finally {
    _refreshPromise = null;
  }
}

class ApiClient {
  private accessToken: string | null = null;
  private refreshToken: string | null = null;

  constructor() {
    if (typeof window !== 'undefined') {
      this.accessToken = localStorage.getItem('deft-access-token');
      this.refreshToken = localStorage.getItem('deft-refresh-token');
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
    // Every sign-out, sign-in and session end passes here: kept chat drafts go too.
    clearAllChatDrafts();
  }

  getAccessToken() {
    return this.accessToken;
  }

  private async fetchWithRetry(url: string, options: RequestInit): Promise<Response> {
    const method = (options.method ?? 'GET').toUpperCase();
    const retries = method === 'GET' || method === 'HEAD' ? 2 : 0;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fetch(url, options);
      } catch (err) {
        // Only retry safe reads after network errors, never ambiguous writes.
        if (attempt === retries || !(err instanceof TypeError)) throw err;
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
    throw new Error('Request failed after retries');
  }

  async fetch(path: string, options: RequestInit = {}): Promise<Response> {
    if (typeof window !== 'undefined') {
      this.accessToken = localStorage.getItem('deft-access-token');
      this.refreshToken = localStorage.getItem('deft-refresh-token');
    }
    const headers = new Headers(options.headers);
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
    const method = (options.method ?? 'GET').toUpperCase();
    if (options.body && !headers.has('Content-Type') && method !== 'GET' && method !== 'HEAD') {
      headers.set('Content-Type', 'application/json');
    }

    let response = await this.fetchWithRetry(`${API_URL}${path}`, { ...options, headers });

    // Reactive 401 interceptor: access token was present but has since expired.
    // Attempt a silent refresh (concurrency-guarded) and retry the original
    // request exactly once. Only an explicitly denied refresh clears tokens.
    if (response.status === 401 && !SESSION_REFRESH_EXEMPT_PATHS.has(path)) {
      const currentAccessToken = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : this.accessToken;
      if (currentAccessToken !== requestAccessToken && !isSameWebSession(requestAccessToken, currentAccessToken)) {
        return response;
      }
      const fresh = await refreshAccessToken();
      if (fresh) {
        if (!isSameWebSession(requestAccessToken, fresh)) return response;
        headers.set('Authorization', `Bearer ${fresh}`);
        response = await this.fetchWithRetry(`${API_URL}${path}`, { ...options, headers });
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
    noteApiResponse(method, path, response);
    return calmPausedRefusal(response, method);
  }

  async get(path: string) {
    return this.fetch(path);
  }

  async post(path: string, body?: unknown, options?: { headers?: HeadersInit }) {
    return this.fetch(path, {
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined,
      headers: options?.headers,
    });
  }

  async patch(path: string, body?: unknown) {
    return this.fetch(path, {
      method: 'PATCH',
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

  async upload(path: string, file: File): Promise<Response> {
    if (typeof window !== 'undefined') {
      this.accessToken = localStorage.getItem('deft-access-token');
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
