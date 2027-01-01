// The live-editing client for documents (plan Task F12): one Hocuspocus
// provider, with its own WebSocket, per open document. F7's server takes only
// the exact address `doc:<id>` on a socket and refuses the multiplexed
// `name\0session` form, so a socket is never shared between documents.
//
// Address: NEXT_PUBLIC_WS_URL's origin with the scheme switched to ws/wss,
// plus /api/collab (that origin is already in the page's connect-src).
//
// Token: the signed-in session's access token, refreshed first when it is
// about to run out; without one nothing is sent; a token sync sends a fresh one every 10 minutes, since the
// server closes the socket when the token it holds expires.
//
// What each close means (F7's COLLAB_CLOSE, mirrored below):
// - 4401 the token was refused or ran out: refresh it and reconnect quietly
//   (status `connecting`); after three refusals in a row, stop and say
//   `offline`, then try again on the read-only interval;
// - 4403 lost access, 4404 not this socket's document: `no_access`, stop;
// - 4409 the role changed: reconnect (`connecting`); the server sets the new
//   read-only flag on the new connection;
// - 4413, or 1009 (a frame over 4 MiB, refused by the socket itself): the
//   update would make the document too large. Stop; the page throws away this
//   Y.Doc and starts again from the server (`too_large`);
// - 4429 busy, 4430 crowded, 4503 live editing off: the page shows the stored
//   JSON read-only, and the client tries again every 15 s;
// - 4503 with reason `paused`: the workspace is paused (`read_only`); nothing
//   is tried again until the page asks for it, once the workspace is open;
// - anything else (a dropped network): `offline`, while the socket reconnects
//   on its own with backoff.
// `live` follows each completed sync.
//
// A connection that is gone does not always close: the browser says that it is
// offline, or the server was quiet for a while and does not pass on that this
// person is here (every message of the document counts, also of others). Both are `offline` too, until it answers again.
// A gap shorter than SHORT_GAP_MS in a live document is not reported.

import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import * as Y from 'yjs';
import { hasWebSessionChanged, isLeavingForLogin, readStoredAccessToken, refreshAccessToken } from './api';
import { reportPausedRefusal } from './paused-notice';

/** F7's close codes (apps/api/src/collab/limits.ts), mirrored. */
export const COLLAB_CLOSE = {
  unauthenticated: 4401, forbidden: 4403, notFound: 4404, roleChanged: 4409,
  tooLarge: 4413, busy: 4429, crowded: 4430, liveOff: 4503,
} as const;

/** A frame over the server's 4 MiB limit is refused by the WebSocket itself with this code. */
export const FRAME_TOO_LARGE_CLOSE = 1009;

/** How often busy, crowded and live-off are tried again, and the read-only copy re-read. */
export const READ_ONLY_RETRY_MS = 15_000;

/** How often a fresh token is sent on an open connection. */
export const TOKEN_SYNC_MS = 10 * 60_000;

/** A live document is reported offline only after this long without its connection. */
export const SHORT_GAP_MS = 3_000;
/** How long the server is quiet before it is asked for a sign of life, and before it counts as gone. */
export const QUIET_ASK_MS = 5_000;
export const QUIET_GONE_MS = 12_000;

/** Refused tokens in a row (each after a refresh) before the client stops and says it is offline. */
const MAX_TOKEN_REFUSALS = 3;

/** A token with less than this left is refreshed before it is sent. */
const MIN_TOKEN_LIFE_MS = 60_000;

export type CollabStatus = 'connecting' | 'live' | 'read_only' | 'busy' | 'crowded' | 'too_large' | 'no_access' | 'live_off' | 'offline';

/** The statuses that show the stored JSON read-only. */
export const READ_ONLY_STATUSES: ReadonlySet<CollabStatus> = new Set(['busy', 'crowded', 'live_off', 'read_only']);

const RETRYING: ReadonlySet<CollabStatus> = new Set(['busy', 'crowded', 'live_off']);

/** What a /collab close code means for the page. */
export function collabStatusFromClose(code: number, reason?: string): CollabStatus {
  switch (code) {
    case COLLAB_CLOSE.unauthenticated:
    case COLLAB_CLOSE.roleChanged:
      return 'connecting';
    case COLLAB_CLOSE.forbidden:
    case COLLAB_CLOSE.notFound:
      return 'no_access';
    case COLLAB_CLOSE.tooLarge:
    case FRAME_TOO_LARGE_CLOSE:
      return 'too_large';
    case COLLAB_CLOSE.busy:
      return 'busy';
    case COLLAB_CLOSE.crowded:
      return 'crowded';
    case COLLAB_CLOSE.liveOff:
      return reason === 'paused' ? 'read_only' : 'live_off';
    default:
      return 'offline';
  }
}

/**
 * The live-editing address for a configured live-connection URL (http(s) or ws(s)). It stays under /api/: a proxy that
 * sends /api/* to the API and everything else to the web app (as a hosted install's does) would hand a bare /collab
 * to the web app, which never answers the upgrade, and the editor would wait on "Connecting…" for good.
 */
export function collabUrl(base: string): string {
  const url = new URL(base);
  const secure = url.protocol === 'https:' || url.protocol === 'wss:';
  return `${secure ? 'wss' : 'ws'}://${url.host}/api/collab`;
}

const WS_URL = process.env.NEXT_PUBLIC_WS_URL || 'http://localhost:3001';

/** Milliseconds a JWT has left, or null when it can't be read. */
function tokenLifeMs(token: string): number | null {
  try {
    const segment = token.split('.')[1];
    if (!segment) return null;
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 - Date.now() : null;
  } catch {
    return null;
  }
}

/** Test seams; production passes none. */
export type DocumentProviderSeams = {
  url?: string;
  WebSocketPolyfill?: unknown;
  getAccessToken?: () => string | null;
  refreshAccessToken?: () => Promise<string | null>;
  reconnectDelayMs?: number;
  readOnlyRetryMs?: number;
  tokenSyncMs?: number;
  /** The window that says whether the browser is online. */
  page?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
};

export function createDocumentProvider(i: { documentId: string; onStatus: (s: CollabStatus) => void; seams?: DocumentProviderSeams }): {
  provider: HocuspocusProvider; ydoc: Y.Doc; openedBy(): string | null; retry(): void; end(): void; destroy(): void;
} {
  const seams = i.seams ?? {};
  // The browser's own, as every request reads it: another tab may have signed out.
  const currentToken = seams.getAccessToken ?? readStoredAccessToken;
  const refresh = seams.refreshAccessToken ?? refreshAccessToken;
  const readOnlyRetryMs = seams.readOnlyRetryMs ?? READ_ONLY_RETRY_MS;
  const tokenSyncMs = seams.tokenSyncMs ?? TOKEN_SYNC_MS;
  const reconnectDelayMs = seams.reconnectDelayMs ?? 1000;

  const ydoc = new Y.Doc();
  let destroyed = false;
  /** Set by `end`: it never connects again. */
  let ended = false;
  /** Set by a 4401: the next token is a refreshed one. */
  let mustRefresh = false;
  let tokenRefusals = 0;
  /** While a token sync runs, the token must outlive the next sync. */
  let syncing = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  let shown: CollabStatus | null = null;
  let gap: ReturnType<typeof setTimeout> | null = null;
  const report = (status: CollabStatus) => {
    if (gap) clearTimeout(gap);
    gap = null;
    if (destroyed) return;
    shown = status;
    i.onStatus(status);
  };
  /** The connection is not there now. In a live document that may be over in a moment. */
  const reportGap = () => {
    if (shown !== 'live') report('offline');
    else gap ??= setTimeout(() => report('offline'), SHORT_GAP_MS);
  };

  /** A token of the session the document was opened by. */
  let openedBy = currentToken();
  /**
   * Another session's token is never sent, and nothing is without one: the document stops here, and the next session
   * opens its own. Opened before any token was there, it looks for one again. A promise that stays open sends nothing.
   */
  const own = (candidate: string | null): string | Promise<never> => {
    if (candidate && !hasWebSessionChanged(openedBy, candidate, null)) {
      openedBy ??= candidate;
      return candidate;
    }
    stop();
    if (!openedBy) retryLater();
    return new Promise<never>(() => {});
  };

  const token = async (): Promise<string> => {
    if (isLeavingForLogin()) return own(null);
    const held = mustRefresh ? null : currentToken();
    const minLife = syncing ? tokenSyncMs + MIN_TOKEN_LIFE_MS : MIN_TOKEN_LIFE_MS;
    const life = held ? tokenLifeMs(held) : null;
    if (held && (life === null || life > minLife)) return own(held);
    mustRefresh = false;
    try {
      const fresh = await refresh();
      if (fresh) return own(fresh);
    } catch {
      // The refresh endpoint is out of reach: send what we hold; a refusal comes back as 4401.
    }
    return own(currentToken());
  };

  const socket = new HocuspocusProviderWebsocket({
    url: seams.url ?? collabUrl(WS_URL),
    delay: reconnectDelayMs,
    minDelay: reconnectDelayMs,
    ...(seams.WebSocketPolyfill ? { WebSocketPolyfill: seams.WebSocketPolyfill } : {}),
  });
  const provider = new HocuspocusProvider({ websocketProvider: socket, name: `doc:${i.documentId}`, document: ydoc, token });
  provider.attach();

  /** Stops reconnecting; `connect()` starts again. */
  const stop = () => socket.disconnect();
  const retryLater = () => {
    if (retryTimer) clearTimeout(retryTimer);
    if (ended || isLeavingForLogin()) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!destroyed && !ended && !isLeavingForLogin()) void socket.connect();
    }, readOnlyRetryMs);
  };

  provider.on('authenticated', () => { tokenRefusals = 0; });
  provider.on('synced', () => { heardAt = Date.now(); report('live'); });

  // Whether the connection still works, while it is open.
  const page = seams.page ?? (typeof window === 'undefined' ? undefined : window);
  let browserOffline = false;
  let heardAt = Date.now();
  let askedAt = 0;
  /** Says again that this person is here: the server passes that on to everyone in the document, also back to this page. */
  const ask = () => {
    askedAt = Date.now();
    const { awareness } = provider;
    awareness?.setLocalState(awareness.getLocalState());
  };
  socket.on('message', () => {
    heardAt = Date.now();
    if (browserOffline || !provider.synced || (shown !== 'offline' && !gap)) return;
    report('live');
  });
  const goesOffline = () => { browserOffline = true; if (shown === 'live') reportGap(); };
  const comesBack = () => {
    browserOffline = false;
    // Still connected: its answer says so.
    if (provider.synced) ask();
  };
  page?.addEventListener('offline', goesOffline);
  page?.addEventListener('online', comesBack);
  const LOOK_MS = 2_500;
  let lookedAt = Date.now();
  const lookTimer = setInterval(() => {
    const now = Date.now();
    // The page was asleep: what it did not hear meanwhile says nothing.
    if (now - lookedAt > 2 * LOOK_MS) heardAt = Math.max(heardAt, now - QUIET_ASK_MS);
    lookedAt = now;
    if (!provider.synced || now - heardAt < QUIET_ASK_MS) return;
    if (now - heardAt >= QUIET_GONE_MS && shown === 'live') report('offline');
    if (now - askedAt >= QUIET_ASK_MS) ask();
  }, LOOK_MS);
  provider.on('close', ({ event }: { event: { code?: number; reason?: string } }) => {
    if (destroyed) return;
    const code = event?.code ?? 1006;
    const status = collabStatusFromClose(code, event?.reason);
    if (code === COLLAB_CLOSE.unauthenticated) {
      if (isLeavingForLogin()) {
        stop();
        report('offline');
        return;
      }
      mustRefresh = true;
      tokenRefusals += 1;
      if (tokenRefusals > MAX_TOKEN_REFUSALS) {
        tokenRefusals = 0;
        stop();
        report('offline');
        retryLater();
        return;
      }
      report('connecting');
      return;
    }
    // The socket reconnects on its own (4409 picks up the new read-only flag).
    if (status === 'offline') return reportGap();
    if (status === 'connecting') return report(status);
    stop();
    report(status);
    if (status === 'read_only') reportPausedRefusal();
    if (RETRYING.has(status)) retryLater();
  });

  const syncTimer = setInterval(() => {
    if (destroyed || !provider.isAuthenticated) return;
    syncing = true;
    void provider.sendToken().finally(() => { syncing = false; });
  }, tokenSyncMs);

  return {
    provider,
    ydoc,
    /** A token of the session the document belongs to; null until it had one. */
    openedBy: () => openedBy,
    /** Connects now, instead of at the next try. */
    retry() {
      if (!destroyed && !ended && !isLeavingForLogin()) void socket.connect();
    },
    /** Sends and receives nothing from here on; the document stays readable here until `destroy`. */
    end() {
      ended = true;
      clearInterval(syncTimer);
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      stop();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearInterval(syncTimer);
      clearInterval(lookTimer);
      if (gap) clearTimeout(gap);
      page?.removeEventListener('offline', goesOffline);
      page?.removeEventListener('online', comesBack);
      if (retryTimer) clearTimeout(retryTimer);
      provider.destroy();
      socket.destroy();
      ydoc.destroy();
    },
  };
}
