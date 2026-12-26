import type { Server } from 'node:http';

// The reverse proxy in front of the API (Caddy on hosted cells) keeps an idle
// upstream connection open for 120 seconds; Node's own default is 5 seconds.
// When the API closes first, the proxy can send a request down a connection
// at the moment it is closed and answer 502 without the request ever arriving.
// Keeping idle connections open longer than the proxy does means the proxy is
// always the one that closes them. headersTimeout stays above keepAliveTimeout,
// as Node recommends.
export const UPSTREAM_KEEP_ALIVE_TIMEOUT_MS = 125_000;
export const UPSTREAM_HEADERS_TIMEOUT_MS = 126_000;

export function applyUpstreamKeepAlive(server: { keepAliveTimeout: number; headersTimeout: number }): void {
  server.keepAliveTimeout = UPSTREAM_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = UPSTREAM_HEADERS_TIMEOUT_MS;
}

/**
 * Closes the server at a stop. close() ends the connections that are idle at that moment; one that was busy is kept open
 * for its next request, which outlasts the 10 seconds a container gets to stop. So it is ended once it has answered.
 */
export function closeUpstreamServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    const answered = setInterval(() => server.closeIdleConnections(), 50);
    server.close(() => {
      clearInterval(answered);
      resolve();
    });
  });
}
