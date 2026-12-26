// Browser push endpoints are URLs a member hands us; the server then sends
// requests to them. So, in every mode: https only, no credentials, port 443,
// and the hostname must resolve only to public addresses (the same rule as
// link previews and calendar feeds, lib/public-http-fetch.ts). The request
// is pinned to the checked addresses through an https.Agent whose lookup
// permits fallback only within that set. The Host header and TLS server name
// keep the original hostname. In hosted mode the endpoint must also belong to one of
// the known browser push services below, or to the push relay of the phone apps
// that this server's PUSH_RELAY_HOST names, there only on its push path (mobile/CONTRACT.md).
import { Agent } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { isHostedMode } from './hosted-mode.js';
import { isPublicFetchAddress, publicFetchDeps } from './public-http-fetch.js';

/** The browser push services a hosted cell will contact. Keep the list here only. */
export const KNOWN_PUSH_SERVICES = {
  // Google FCM (Chrome, Edge on Android), Mozilla autopush (Firefox), Apple (Safari).
  hosts: ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'],
  // Apple documents *.push.apple.com; Microsoft WNS (Edge on Windows) uses *.notify.windows.com.
  suffixes: ['.push.apple.com', '.notify.windows.com'],
} as const;

export const PUSH_ENDPOINT_REFUSED = 'PUSH_ENDPOINT_REFUSED';

export class PushEndpointRefusedError extends Error {
  readonly code = PUSH_ENDPOINT_REFUSED;
  constructor(message = 'This push endpoint is not allowed') {
    super(message);
    this.name = 'PushEndpointRefusedError';
  }
}

export function isKnownPushService(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, '');
  return (KNOWN_PUSH_SERVICES.hosts as readonly string[]).includes(host)
    || KNOWN_PUSH_SERVICES.suffixes.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}

const PUSH_RELAY_HOST = 'PUSH_RELAY_HOST';
const HOST_NAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/u;

/** The phone apps' push relay this server trusts, from PUSH_RELAY_HOST, or null when none is set. Read at call time. */
export function pushRelayHost(source: NodeJS.ProcessEnv = process.env): string | null {
  const host = source[PUSH_RELAY_HOST]?.trim().toLowerCase();
  return host && HOST_NAME.test(host) ? host : null;
}

/** Startup check, called from env.ts: a value that names no host would leave phones without alerts and nobody told. */
export function validatePushRelayEnvironment(source: NodeJS.ProcessEnv = process.env): void {
  if (source[PUSH_RELAY_HOST]?.trim() && !pushRelayHost(source)) {
    throw new Error(`${PUSH_RELAY_HOST} must be a host name only, such as push.example.com: no https://, port or path.`);
  }
}

/** The relay's own `/v1/push/{sealed}`, with nothing after it. */
const hasRelayPath = (url: URL) => /^\/v1\/push\/[\w.-]+$/u.test(url.pathname) && url.href === url.origin + url.pathname;

function isPushRelay(url: URL): boolean {
  const relay = pushRelayHost();
  return relay !== null && url.hostname.toLowerCase().replace(/\.$/u, '') === relay && hasRelayPath(url);
}

/** Whether a saved endpoint is a Deft phone app's. By its path: a self-hosted server need not name the relay. */
export const isPhoneEndpoint = (endpoint: string) => hasRelayPath(new URL(endpoint));

/** Shape checks that need no network: returns the parsed URL or throws. */
export function checkPushEndpointShape(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new PushEndpointRefusedError();
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw new PushEndpointRefusedError();
  if (url.port && url.port !== '443') throw new PushEndpointRefusedError();
  if (isHostedMode() && !isKnownPushService(url.hostname) && !isPushRelay(url)) {
    throw new PushEndpointRefusedError('Only browser push services are allowed');
  }
  return url;
}

export type PinnedPushAddress = { address: string; family: 4 | 6 };

/** Resolves the endpoint's host; every answer must be a public address. */
export async function resolvePushEndpoint(endpoint: string): Promise<PinnedPushAddress[]> {
  const url = checkPushEndpointShape(endpoint);
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  const literal = isIP(host);
  if (literal) {
    if (!isPublicFetchAddress(host)) throw new PushEndpointRefusedError();
    return [{ address: host, family: literal as 4 | 6 }];
  }
  let answers: Array<{ address: string; family: number }>;
  try {
    answers = await publicFetchDeps.lookup(host);
  } catch {
    throw new PushEndpointRefusedError('The push endpoint could not be resolved');
  }
  if (answers.length === 0 || !answers.every((answer) => isPublicFetchAddress(answer.address))) {
    throw new PushEndpointRefusedError();
  }
  return answers.map(answer => ({ address: answer.address, family: answer.family === 6 ? 6 : 4 }));
}

/** An https.Agent that can connect only to the checked addresses. */
export function pinnedPushAgent(pinned: readonly PinnedPushAddress[]): Agent {
  const lookup = ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options?.all) callback(null, [...pinned]);
    else callback(null, pinned[0]!.address, pinned[0]!.family);
  }) as unknown as LookupFunction;
  return new Agent({ lookup, keepAlive: false });
}

/** Check, resolve and pin in one step, for the places that are about to send. */
export async function pushAgentFor(endpoint: string): Promise<Agent> {
  return pinnedPushAgent(await resolvePushEndpoint(endpoint));
}
