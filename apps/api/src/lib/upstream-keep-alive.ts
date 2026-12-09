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
