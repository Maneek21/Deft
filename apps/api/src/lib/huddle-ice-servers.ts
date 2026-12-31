// The servers a call's browsers use to find each other (ICE servers).
//
// A call is peer-to-peer (apps/web/src/hooks/use-huddle.ts). On most networks
// the public STUN servers are enough. On strict office or hotel networks the
// browsers can't reach each other directly, and the call needs a relay (TURN).
//
// With CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_KEY_API_TOKEN set, the API
// asks Cloudflare Realtime TURN for short-lived credentials, shares them with
// every call for 10 minutes, and hands out the servers Cloudflare lists. With
// either unset (every self-hosted Deft by default) a call gets the same public
// STUN servers it has always used, and nothing is fetched.
//
// The key's API token is sent only to Cloudflare. It is never handed out and
// never logged: a failed request logs one fixed line, with its HTTP status at
// most (customer-content-logs.test.ts keeps console arguments fixed).
//
// CLOUDFLARE_REALTIME_API_URL replaces Cloudflare's address for tests only: it
// is honoured outside production, and only for an address on this machine (a
// stand-in). Anywhere else it is ignored, so the token only ever goes to
// Cloudflare.

import { logNumber } from './log-metadata.js';
import { isPausedStart } from './paused-start.js';

/** One ICE server, in the shape RTCPeerConnection takes. */
export type IceServer = { urls: string[]; username?: string; credential?: string };

/** What a call used before relays: simple-peer's own default STUN servers. */
export const DEFAULT_STUN_SERVERS: IceServer[] = [{ urls: ['stun:stun.l.google.com:19302', 'stun:global.stun.twilio.com:3478'] }];

/** How long Cloudflare keeps a credential valid: longer than any one call is expected to need it. */
export const TURN_CREDENTIAL_TTL_SECONDS = 4 * 60 * 60;
/** How long one set of credentials is handed out before new ones are asked for. */
export const TURN_CACHE_MS = 10 * 60 * 1000;
/** After a failed request, calls use STUN for this long before Cloudflare is asked again. */
export const TURN_FAILURE_BACKOFF_MS = 60 * 1000;
const TURN_REQUEST_TIMEOUT_MS = 5_000;
const CLOUDFLARE_REALTIME_API_URL = 'https://rtc.live.cloudflare.com/v1';
const KEY_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_FIELD = 1_024;
// One address a browser accepts: stun:host[:port], or turn(s):host[:port][?transport=udp|tcp]. The host is a name,
// an IPv4 address or a bracketed IPv6 address. Anything else could make the browser refuse the whole configuration.
const ICE_URL = /^(stun|turns?):(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(?::(\d{1,5}))?(\?transport=(?:udp|tcp))?$/;

/** Whether a bracketed host is a real IPv6 address, by the URL parser's own rule (the same in Node and browsers). */
function validIpv6(bracketed: string): boolean {
  try {
    return new URL(`http://${bracketed}/`).hostname.startsWith('[');
  } catch {
    return false;
  }
}

/** Whether `url` is an address the browser accepts, and whether it is a relay (which needs credentials). */
export function iceUrlKind(url: string): 'stun' | 'turn' | null {
  const match = ICE_URL.exec(url);
  if (!match) return null;
  const port = match[3] === undefined ? null : Number(match[3]);
  if (port !== null && (port < 1 || port > 65_535)) return null;
  if (match[2]!.startsWith('[') && !validIpv6(match[2]!)) return null;
  if (match[1] === 'stun') return match[4] ? null : 'stun';
  return 'turn';
}

type Env = Record<string, string | undefined>;
export type TurnSettings = { keyId: string; token: string; apiUrl: string };

/** The TURN settings in `env`, or null when they are missing or unusable (then calls use STUN only). */
export function turnSettings(env: Env = process.env): TurnSettings | null {
  const keyId = env.CLOUDFLARE_TURN_KEY_ID?.trim() ?? '';
  const token = env.CLOUDFLARE_TURN_KEY_API_TOKEN?.trim() ?? '';
  if (!keyId || !token || !KEY_ID.test(keyId)) return null;
  return { keyId, token, apiUrl: testApiUrl(env) ?? CLOUDFLARE_REALTIME_API_URL };
}

/** The tests' stand-in address, when honoured: outside production, http(s) on this machine only. */
function testApiUrl(env: Env): string | null {
  const value = env.CLOUDFLARE_REALTIME_API_URL?.trim();
  if (!value || env.NODE_ENV === 'production') return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (!local || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) return null;
  return url.toString().replace(/\/+$/, '');
}

const shortString = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_FIELD;

/** The usable servers in Cloudflare's answer, or null when it holds no relay. */
function serversFrom(body: unknown): IceServer[] | null {
  const raw = (body as { iceServers?: unknown } | null)?.iceServers;
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const servers: IceServer[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const { urls, username, credential } = entry as { urls?: unknown; username?: unknown; credential?: unknown };
    const credentials = shortString(username) && shortString(credential);
    // A relay address with no credentials is dropped: the browser refuses it.
    const kept = (Array.isArray(urls) ? urls : [urls]).filter((url): url is string => {
      const kind = shortString(url) ? iceUrlKind(url) : null;
      return kind === 'stun' || (kind === 'turn' && credentials);
    });
    if (kept.length === 0) continue;
    const server: IceServer = { urls: kept };
    if (credentials && kept.some((url) => iceUrlKind(url) === 'turn')) {
      server.username = username as string;
      server.credential = credential as string;
    }
    servers.push(server);
  }
  const relay = servers.some((server) => server.username !== undefined);
  return relay ? servers : null;
}

type SourceOptions = {
  env?: Env;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  /** Where a failure's line goes (tests); by default the console. */
  log?: (message: string) => void;
};

/** Why credentials could not be used. Each has one fixed line; a refusal adds its HTTP status, nothing else. */
export type TurnFailure = 'refused' | 'no-relay' | 'token-echo' | 'timed-out' | 'request-failed';

/** The line for a failure, as handed to an injected logger. Kept equal to `logFailure` by a test. */
export function turnFailureMessage(reason: TurnFailure, status: number | null = null): string {
  switch (reason) {
    case 'refused': return `[huddle-ice] TURN credentials request answered ${logNumber(status)}; calls use STUN only for now`;
    case 'no-relay': return '[huddle-ice] TURN credentials answer held no relay server; calls use STUN only for now';
    case 'token-echo': return '[huddle-ice] TURN credentials answer repeated the API token; it was not used and calls use STUN only for now';
    case 'timed-out': return '[huddle-ice] TURN credentials request timed out; calls use STUN only for now';
    case 'request-failed': return '[huddle-ice] TURN credentials request failed; calls use STUN only for now';
  }
}

/** The same lines, to the console, written out in full so the log guard can see each argument is fixed. */
export function logFailure(reason: TurnFailure, status: number | null = null): void {
  switch (reason) {
    case 'refused': console.error(`[huddle-ice] TURN credentials request answered ${logNumber(status)}; calls use STUN only for now`); return;
    case 'no-relay': console.error('[huddle-ice] TURN credentials answer held no relay server; calls use STUN only for now'); return;
    case 'token-echo': console.error('[huddle-ice] TURN credentials answer repeated the API token; it was not used and calls use STUN only for now'); return;
    case 'timed-out': console.error('[huddle-ice] TURN credentials request timed out; calls use STUN only for now'); return;
    case 'request-failed': console.error('[huddle-ice] TURN credentials request failed; calls use STUN only for now'); return;
  }
}

/**
 * A function that answers the ICE servers for a new call. Credentials are
 * shared for TURN_CACHE_MS; calls that arrive together share one request.
 */
export function createIceServerSource(options: SourceOptions = {}): () => Promise<IceServer[]> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = options.now ?? Date.now;
  const fail = (reason: TurnFailure, status: number | null = null): IceServer[] => {
    if (options.log) options.log(turnFailureMessage(reason, status));
    else logFailure(reason, status);
    failedUntil = now() + TURN_FAILURE_BACKOFF_MS;
    return DEFAULT_STUN_SERVERS;
  };
  // Shared credentials belong to one key, token and address: a change to any of them asks again.
  type Identity = { keyId: string; token: string; apiUrl: string };
  let cached: (Identity & { servers: IceServer[]; expiresAt: number }) | null = null;
  let failedUntil = 0;
  let inflight: (Identity & { promise: Promise<IceServer[]> }) | null = null;

  const load = async (settings: TurnSettings): Promise<IceServer[]> => {
    try {
      const response = await fetchImpl(`${settings.apiUrl}/turn/keys/${settings.keyId}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { authorization: `Bearer ${settings.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }),
        signal: AbortSignal.timeout(TURN_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return fail('refused', response.status);
      const servers = serversFrom(await response.json().catch(() => null));
      if (!servers) return fail('no-relay');
      // Never hand the token to a browser, even if an answer were to repeat it.
      if (JSON.stringify(servers).includes(settings.token)) return fail('token-echo');
      cached = { keyId: settings.keyId, token: settings.token, apiUrl: settings.apiUrl, servers, expiresAt: now() + TURN_CACHE_MS };
      return servers;
    } catch (error) {
      // Nothing from the error itself: its message could repeat what was sent.
      return fail(error instanceof Error && error.name === 'TimeoutError' ? 'timed-out' : 'request-failed');
    }
  };

  return async () => {
    // A paused start calls nothing outside, logs nothing and stores no backoff.
    if (isPausedStart()) return DEFAULT_STUN_SERVERS;
    const settings = turnSettings(env);
    if (!settings) return DEFAULT_STUN_SERVERS;
    const same = (entry: Identity | null) => entry?.keyId === settings.keyId && entry.token === settings.token && entry.apiUrl === settings.apiUrl;
    if (cached && same(cached) && now() < cached.expiresAt) return cached.servers;
    if (now() < failedUntil) return DEFAULT_STUN_SERVERS;
    if (inflight && same(inflight)) return inflight.promise;
    const promise = load(settings).finally(() => { if (inflight?.promise === promise) inflight = null; });
    inflight = { keyId: settings.keyId, token: settings.token, apiUrl: settings.apiUrl, promise };
    return promise;
  };
}
