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
// never logged: a failed request logs its status or the error's name only.
//
// CLOUDFLARE_REALTIME_API_URL replaces Cloudflare's address, for tests (a
// stand-in on this machine, over http) or a forwarding proxy (https only).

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
const ICE_URL = /^(stun|turns?):/i;
const MAX_FIELD = 1_024;

type Env = Record<string, string | undefined>;
export type TurnSettings = { keyId: string; token: string; apiUrl: string };

/** The TURN settings in `env`, or null when they are missing or unusable (then calls use STUN only). */
export function turnSettings(env: Env = process.env): TurnSettings | null {
  const keyId = env.CLOUDFLARE_TURN_KEY_ID?.trim() ?? '';
  const token = env.CLOUDFLARE_TURN_KEY_API_TOKEN?.trim() ?? '';
  if (!keyId || !token || !KEY_ID.test(keyId)) return null;
  const apiUrl = realtimeApiUrl(env.CLOUDFLARE_REALTIME_API_URL);
  return apiUrl ? { keyId, token, apiUrl } : null;
}

function realtimeApiUrl(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return CLOUDFLARE_REALTIME_API_URL;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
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
    const kept = (Array.isArray(urls) ? urls : [urls]).filter((url): url is string => shortString(url) && ICE_URL.test(url));
    if (kept.length === 0) continue;
    const server: IceServer = { urls: kept };
    if (shortString(username) && shortString(credential)) {
      server.username = username;
      server.credential = credential;
    }
    servers.push(server);
  }
  const relay = servers.some((server) => server.username && server.urls.some((url) => /^turns?:/i.test(url)));
  return relay ? servers : null;
}

type SourceOptions = {
  env?: Env;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  log?: (message: string) => void;
};

/**
 * A function that answers the ICE servers for a new call. Credentials are
 * shared for TURN_CACHE_MS; calls that arrive together share one request.
 */
export function createIceServerSource(options: SourceOptions = {}): () => Promise<IceServer[]> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = options.now ?? Date.now;
  const log = options.log ?? ((message: string) => console.error(message));
  let cached: { keyId: string; apiUrl: string; servers: IceServer[]; expiresAt: number } | null = null;
  let failedUntil = 0;
  let inflight: { keyId: string; apiUrl: string; promise: Promise<IceServer[]> } | null = null;

  const load = async (settings: TurnSettings): Promise<IceServer[]> => {
    try {
      const response = await fetchImpl(`${settings.apiUrl}/turn/keys/${settings.keyId}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { authorization: `Bearer ${settings.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }),
        signal: AbortSignal.timeout(TURN_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        log(`[huddle-ice] TURN credentials request answered ${response.status}; calls use STUN only for now`);
        failedUntil = now() + TURN_FAILURE_BACKOFF_MS;
        return DEFAULT_STUN_SERVERS;
      }
      const servers = serversFrom(await response.json().catch(() => null));
      if (!servers) {
        log('[huddle-ice] TURN credentials answer held no relay server; calls use STUN only for now');
        failedUntil = now() + TURN_FAILURE_BACKOFF_MS;
        return DEFAULT_STUN_SERVERS;
      }
      cached = { keyId: settings.keyId, apiUrl: settings.apiUrl, servers, expiresAt: now() + TURN_CACHE_MS };
      return servers;
    } catch (error) {
      // The error's name only: a message could repeat what was sent.
      const name = error instanceof Error ? error.name : 'unknown error';
      log(`[huddle-ice] TURN credentials request failed (${name}); calls use STUN only for now`);
      failedUntil = now() + TURN_FAILURE_BACKOFF_MS;
      return DEFAULT_STUN_SERVERS;
    }
  };

  return async () => {
    const settings = turnSettings(env);
    if (!settings) return DEFAULT_STUN_SERVERS;
    const same = (entry: { keyId: string; apiUrl: string } | null) => entry?.keyId === settings.keyId && entry.apiUrl === settings.apiUrl;
    if (cached && same(cached) && now() < cached.expiresAt) return cached.servers;
    if (now() < failedUntil) return DEFAULT_STUN_SERVERS;
    if (inflight && same(inflight)) return inflight.promise;
    const promise = load(settings).finally(() => { if (inflight?.promise === promise) inflight = null; });
    inflight = { keyId: settings.keyId, apiUrl: settings.apiUrl, promise };
    return promise;
  };
}
