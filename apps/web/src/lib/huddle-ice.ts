// The servers a call's peers connect through, from GET /api/huddles/ice-servers
// (apps/api/src/lib/huddle-ice-servers.ts). When the workspace has a relay
// (TURN) set up, the answer lists it with short-lived credentials, and calls
// connect on networks that block direct connections.
//
// Starting a call never waits long on this or fails because of it: a refused,
// broken or slow answer gives null, and the peers keep simple-peer's built-in
// STUN servers, as calls did before relays.

export const HUDDLE_ICE_TIMEOUT_MS = 4_000;

export type HuddleIceServer = { urls: string[]; username?: string; credential?: string };

const ICE_URL = /^(stun|turns?):/i;

/** The usable servers in the route's answer, or null when there are none. */
export function parseIceServers(body: unknown): HuddleIceServer[] | null {
  const raw = (body as { ice_servers?: unknown } | null)?.ice_servers;
  if (!Array.isArray(raw)) return null;
  const servers: HuddleIceServer[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const { urls, username, credential } = entry as { urls?: unknown; username?: unknown; credential?: unknown };
    const kept = (Array.isArray(urls) ? urls : [urls]).filter((url): url is string => typeof url === 'string' && ICE_URL.test(url));
    if (kept.length === 0) continue;
    const server: HuddleIceServer = { urls: kept };
    if (typeof username === 'string' && typeof credential === 'string') {
      server.username = username;
      server.credential = credential;
    }
    servers.push(server);
  }
  return servers.length > 0 ? servers : null;
}

/** Asks the API for this call's servers; null on anything but a good answer within `timeoutMs`. */
export async function fetchHuddleIceServers(
  get: (path: string) => Promise<Response>,
  timeoutMs = HUDDLE_ICE_TIMEOUT_MS,
): Promise<HuddleIceServer[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  const request = (async () => {
    try {
      const response = await get('/api/huddles/ice-servers');
      if (!response.ok) return null;
      return parseIceServers(await response.json());
    } catch {
      return null;
    }
  })();
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The options a new peer takes: the servers when known, else nothing (simple-peer's defaults). */
export function huddlePeerOptions(iceServers: HuddleIceServer[] | null): { config?: { iceServers: HuddleIceServer[] } } {
  return iceServers ? { config: { iceServers } } : {};
}
