import { io, Socket } from 'socket.io-client';
import { hasStoredSessionChanged, hasWebSessionChanged, isSameWebSession, refreshAccessToken, SessionRefreshRateLimitedError, SessionRefreshUnavailableError, readStoredRefreshToken } from './api';
import { endBrowserPush } from './browser-push';
import { reportPausedRefusal } from './paused-notice';
import { noteRoomApprovalEventsDown, noteRoomApprovalEventsReady } from './room-approvals-read';

const WS_URL = process.env.NEXT_PUBLIC_WS_URL || 'http://localhost:3001';

let socket: Socket | null = null;
// Whose connection it is: a token of the session it was opened for.
let socketToken: string | null = null;
let connectionListeners: Array<(connected: boolean) => void> = [];
// Set when the server refused realtime because the workspace is paused. A
// paused server refuses every attempt, so retrying is only noise until the
// page is reloaded.
let refusedWhilePaused = false;

export function onConnectionChange(listener: (connected: boolean) => void) {
  connectionListeners.push(listener);
  return () => {
    connectionListeners = connectionListeners.filter(l => l !== listener);
  };
}

function notifyConnectionChange(connected: boolean) {
  connectionListeners.forEach(l => l(connected));
}

/** Update a shared socket without interrupting an in-progress reconnect cycle. */
export function prepareSocketForUse(existing: Socket, token: string): Socket {
  // Socket.IO reads `auth` for every new connection attempt, so keep it current
  // even when the singleton was created with an older access token.
  existing.auth = { token };

  // `active` means Socket.IO is connected or will reconnect automatically.
  // An inactive socket (for example after a denied namespace connection) needs
  // an explicit connect, while calling connect during backoff would race it.
  if (!existing.active && !refusedWhilePaused) existing.connect();

  return existing;
}

/**
 * The server refuses realtime with the error `PAUSED` while the workspace is
 * paused (the banner says so). Stop reconnecting quietly instead of retrying
 * and logging; later `getSocket` calls do not restart it until a reload.
 */
export function stopIfPaused(target: Socket, message: string): boolean {
  if (message !== 'PAUSED') return false;
  refusedWhilePaused = true;
  target.disconnect();
  reportPausedRefusal();
  return true;
}

/**
 * Socket.IO retries a connection it lost, not one the server refused (for
 * example because someone's access changed during the handshake): ask again.
 */
export function reconnectAfterRefusal(target: Socket, message: string, wanted: () => boolean, delayMs = 2000): void {
  if (target.active || message === 'Authentication required') return;
  setTimeout(() => {
    if (wanted() && !target.active) target.connect();
  }, delayMs);
}

export function getSocket(token: string): Socket {
  // Reuse a disconnected socket while Socket.IO performs its configured
  // reconnect cycle. Replacing it would strand listeners on the old instance.
  // Another session never goes on with it: that one gets its own.
  if (socket && hasWebSessionChanged(socketToken, token, null)) {
    // An older token, still in memory somewhere, does not end the connection of the session stored now.
    if (hasStoredSessionChanged(token)) return socket;
    disconnectSocket();
  }
  if (socket) return prepareSocketForUse(socket, token);

  const createdSocket = io(WS_URL, {
    auth: { token },
    // Live messages carry the short photo address, as the lists do (lib/avatar-photos.ts).
    query: { avatars: 'address' },
    transports: ['websocket', 'polling'],
    // For as long as the page is open: giving up left every open channel
    // silent after a longer outage, until a reload.
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10000,
  });
  socket = createdSocket;
  socketToken = token;
  let authRetry: ReturnType<typeof setTimeout> | null = null;

  createdSocket.on('connect', () => {
    if (socket !== createdSocket) return;
    // Connected is not ready: the server joins the room approval events go to only after its checks, then says
    // so with presence:init. Until then every conversation's catch-up reads its approval lists afresh.
    noteRoomApprovalEventsDown();
    if (authRetry) clearTimeout(authRetry);
    authRetry = null;
    notifyConnectionChange(true);
  });

  // Sent once the server has joined this connection's rooms, approval events' included (apps/api/src/socket.ts).
  createdSocket.on('presence:init', () => {
    if (socket !== createdSocket) return;
    noteRoomApprovalEventsReady();
  });

  createdSocket.on('disconnect', (reason) => {
    if (socket !== createdSocket) return;
    noteRoomApprovalEventsDown();
    notifyConnectionChange(false);
    if (reason === 'io server disconnect' && !refusedWhilePaused) {
      // Server forced disconnect (commonly 15m JWT expiry): refresh first with
      // jitter so 60 tabs do not stampede with expired tokens simultaneously.
      const delay = 150 + Math.floor(Math.random() * 850);
      if (authRetry) clearTimeout(authRetry);
      authRetry = setTimeout(async () => {
        authRetry = null;
        if (socket !== createdSocket || refusedWhilePaused || createdSocket.active) return;
        try {
          const fresh = await refreshAccessToken();
          if (socket !== createdSocket || refusedWhilePaused) return;
          if (isSameWebSession(token, fresh)) {
            createdSocket.auth = { token: fresh };
            createdSocket.connect();
            return;
          }
          if (!fresh && !hasStoredSessionChanged(token)) {
            void endBrowserPush(readStoredRefreshToken(), { next: token });
          }
        } catch (error) {
          if (socket !== createdSocket || refusedWhilePaused) return;
          if (error instanceof SessionRefreshUnavailableError && !authRetry) {
            const retryMs = error instanceof SessionRefreshRateLimitedError ? Math.max(5000, error.retryAfterMs) : 5000;
            authRetry = setTimeout(() => {
              authRetry = null;
              if (socket === createdSocket && !refusedWhilePaused && !createdSocket.active) createdSocket.connect();
            }, retryMs);
          }
        }
      }, delay);
    }
  });

  createdSocket.on('reconnect', () => {
    if (socket !== createdSocket) return;
    notifyConnectionChange(true);
  });

  createdSocket.on('connect_error', async (err) => {
    const msg = err?.message ?? '';
    if (stopIfPaused(createdSocket, msg)) return;
    if (/invalid token|expired|unauthori[sz]ed/i.test(msg)) {
      // Auth-shaped error: attempt a silent token refresh and reconnect once.
      // The server key for socket auth is `token` (confirmed via socket.handshake.auth.token).
      let fresh: string | null;
      try {
        fresh = await refreshAccessToken();
      } catch (error) {
        if (socket !== createdSocket) return;
        if (error instanceof SessionRefreshUnavailableError && !authRetry) {
          notifyConnectionChange(false);
          // A rate-limited refresh says how long to wait; never retry sooner.
          const delay = error instanceof SessionRefreshRateLimitedError ? Math.max(5000, error.retryAfterMs) : 5000;
          authRetry = setTimeout(() => {
            authRetry = null;
            if (socket === createdSocket && !refusedWhilePaused) createdSocket.connect();
          }, delay);
        }
        return;
      }
      // A logout/login may have replaced the singleton while refresh was in
      // flight. Never mutate or disconnect that newer socket from this handler.
      if (socket !== createdSocket || refusedWhilePaused) return;
      if (isSameWebSession(token, fresh)) {
        createdSocket.auth = { token: fresh };
        createdSocket.connect();
        return;
      }
      // Refresh failed — stop reconnect attempts to avoid a login-redirect loop. Or someone else is signed in by
      // now: this connection ends, and theirs is opened when this window changes over (auth-context.tsx).
      console.warn('[socket] no renewed token for this session; stopping reconnect attempts');
      createdSocket.disconnect();
      // This sign-in was ended on another device: the notifications here end now, not when Deft is opened next.
      if (!fresh && !hasStoredSessionChanged(token)) void endBrowserPush(readStoredRefreshToken(), { next: token });
      return;
    }
    console.warn('[socket] Connection error:', msg);
    reconnectAfterRefusal(createdSocket, msg, () => socket === createdSocket && !refusedWhilePaused);
  });

  return createdSocket;
}

export function disconnectSocket() {
  refusedWhilePaused = false;
  noteRoomApprovalEventsDown();
  if (socket) {
    socket.disconnect();
    socket = null;
  }
  socketToken = null;
}
