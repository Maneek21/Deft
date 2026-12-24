// Server-side HTTP fetch for URLs that members supply (calendar feeds, link
// previews). Closed rule: http/https only, no userinfo, ports 80/443 only;
// the hostname is resolved once and EVERY answer must be a public unicast
// address; the connection is pinned to the validated address (Host header
// and TLS server name keep the original hostname); at most three redirects,
// each re-checked, never https -> http; entity bodies are capped while
// streaming (encoded and decoded); one deadline covers DNS, every hop and
// the body. Failures before a response surface as one neutral error.
//
// Calendar feeds only: on a self-hosted install (DEFT_SELF_HOSTED exactly
// "true") the operator may list exact feed URLs in
// DEFT_CALENDAR_PRIVATE_URL_ALLOWLIST (a JSON array). A listed URL, and only
// that URL, may use its own port and resolve to loopback, RFC 1918 or IPv6
// unique-local addresses; metadata addresses stay refused, and its redirects
// are followed only to other listed URLs. Link previews never use the list.
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  isAllowedSelfHostedPrivateAddress,
  isNeverAllowedMetadataAddress,
  isPublicNetworkAddress,
  normalizeMappedIPv4,
} from '@deft/mcp';
import { assertNotPaused } from './paused-start.js';
import { takeOutgoingRequest, WorkspaceLimitError } from './workspace-limits.js';

export const PUBLIC_FETCH_MAX_REDIRECTS = 3;
const ALLOWED_PORTS = new Set([80, 443]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_PENDING_LOOKUPS = 32;
const CALENDAR_FEED_MAX_BYTES = 5 * 1024 * 1024;
const CALENDAR_FEED_TIMEOUT_MS = 20_000;

// IPv6 must sit inside global unicast 2000::/3 and outside the non-global
// special-purpose blocks below; the shared classifier then removes the rest.
const IPV6_GLOBAL_UNICAST = new BlockList();
IPV6_GLOBAL_UNICAST.addSubnet('2000::', 3, 'ipv6');
const IPV6_SPECIAL_PURPOSE = new BlockList();
IPV6_SPECIAL_PURPOSE.addSubnet('2001::', 23, 'ipv6');
IPV6_SPECIAL_PURPOSE.addSubnet('3fff::', 20, 'ipv6');

export type PublicFetchErrorKind = 'unreachable' | 'too_large' | 'timeout' | 'http_status' | 'bad_encoding';

const ERROR_MESSAGES: Record<Exclude<PublicFetchErrorKind, 'http_status'>, string> = {
  unreachable: 'Could not reach the URL',
  too_large: 'Response body too large',
  timeout: 'Request timed out',
  bad_encoding: 'Unsupported response encoding',
};

export class PublicFetchError extends Error {
  constructor(readonly kind: PublicFetchErrorKind, readonly status?: number) {
    super(kind === 'http_status' ? `HTTP ${status}` : ERROR_MESSAGES[kind]);
    this.name = 'PublicFetchError';
  }
}

export type PublicFetchDeps = {
  lookup: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  request: (protocol: 'http:' | 'https:', options: RequestOptions & { servername?: string }) => ClientRequest;
};

/** Network seams; tests replace these fields. */
export const publicFetchDeps: PublicFetchDeps = {
  lookup: (hostname) => dnsLookup(hostname, { all: true, verbatim: true }),
  request: (protocol, options) => (protocol === 'https:' ? httpsRequest(options) : httpRequest(options)),
};

export type PublicFetchOptions = { maxBytes: number; timeoutMs: number; accept: string; userAgent: string };

export function isPublicFetchAddress(rawAddress: string): boolean {
  const address = normalizeMappedIPv4(rawAddress);
  const family = isIP(address);
  if (family === 0 || address.includes('%')) return false;
  if (isNeverAllowedMetadataAddress(address)) return false;
  if (family === 6 && (!IPV6_GLOBAL_UNICAST.check(address, 'ipv6') || IPV6_SPECIAL_PURPOSE.check(address, 'ipv6'))) {
    return false;
  }
  return isPublicNetworkAddress(address);
}

/** Loopback, RFC 1918 or IPv6 unique-local; never metadata. Listed calendar feeds only. */
function isListedFeedPrivateAddress(rawAddress: string): boolean {
  const address = normalizeMappedIPv4(rawAddress);
  if (isIP(address) === 0 || address.includes('%')) return false;
  if (isNeverAllowedMetadataAddress(address)) return false;
  return isAllowedSelfHostedPrivateAddress(address);
}

const unreachable = () => new PublicFetchError('unreachable');

type FeedAllowlist = ReadonlySet<string>;
const NO_ENTRIES: FeedAllowlist = new Set();

/** Scheme, lower-cased host, explicit port, exact path and query; no fragment. */
function feedUrlKey(url: URL): string {
  return `${url.protocol}//${url.hostname}:${targetPort(url)}${url.pathname}${url.search}`;
}

function parseAllowlistEntry(entry: unknown): string | null {
  if (typeof entry !== 'string') return null;
  let url: URL;
  try {
    url = new URL(entry.trim().replace(/^webcal:\/\//i, 'https://'));
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
  url.hash = '';
  // Port 0 and an empty query delimiter would name a different request target than the one sent.
  if (targetPort(url) === 0 || (!url.search && url.href.endsWith('?'))) return null;
  return feedUrlKey(url);
}

let allowlistCache: { raw: string; entries: FeedAllowlist } | null = null;

/** Operator-listed internal feed URLs; empty unless self-hosted. Any invalid entry disables the list. */
export function calendarPrivateUrlAllowlist(): FeedAllowlist {
  if (process.env.DEFT_SELF_HOSTED !== 'true') return NO_ENTRIES;
  const raw = (process.env.DEFT_CALENDAR_PRIVATE_URL_ALLOWLIST ?? '').trim();
  if (!raw) return NO_ENTRIES;
  if (allowlistCache?.raw === raw) return allowlistCache.entries;
  let entries: FeedAllowlist | null = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const keys = Array.isArray(parsed) ? parsed.map(parseAllowlistEntry) : [null];
    if (keys.every((key): key is string => key !== null)) entries = new Set(keys);
  } catch {
    entries = null;
  }
  if (!entries) {
    console.warn('[calendar-feeds] DEFT_CALENDAR_PRIVATE_URL_ALLOWLIST must be a JSON array of http(s) or webcal URLs without credentials; internal feed URLs are disabled');
  }
  allowlistCache = { raw, entries: entries ?? NO_ENTRIES };
  return allowlistCache.entries;
}

function parseTarget(input: string, base: URL | undefined, allowlist: FeedAllowlist): { url: URL; listed: boolean } {
  let url: URL;
  try {
    url = base ? new URL(input, base) : new URL(input);
  } catch {
    throw unreachable();
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw unreachable();
  if (url.username || url.password) throw unreachable();
  url.hash = '';
  const listed = allowlist.has(feedUrlKey(url));
  if (!listed && !ALLOWED_PORTS.has(targetPort(url))) throw unreachable();
  return { url, listed };
}

function targetPort(url: URL): number {
  return url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
}

function bareHostname(url: URL): string {
  const host = url.hostname;
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

let pendingLookups = 0;

function untilDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(new PublicFetchError('timeout'));
    const onAbort = () => reject(new PublicFetchError('timeout'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

type Pinned = { address: string; family: 4 | 6; literal: boolean };

/** Every validated address, in resolver order (at most four are tried). */
async function resolvePinned(url: URL, signal: AbortSignal, listed: boolean): Promise<Pinned[]> {
  const allowed = (address: string) => isPublicFetchAddress(address) || (listed && isListedFeedPrivateAddress(address));
  const hostname = bareHostname(url);
  const literalFamily = isIP(hostname);
  if (literalFamily) {
    if (!allowed(hostname)) throw unreachable();
    return [{ address: hostname, family: literalFamily as 4 | 6, literal: true }];
  }
  if (pendingLookups >= MAX_PENDING_LOOKUPS) throw unreachable();
  pendingLookups += 1;
  const lookup = Promise.resolve()
    .then(() => publicFetchDeps.lookup(hostname))
    .finally(() => { pendingLookups -= 1; });
  lookup.catch(() => {});
  let answers: Array<{ address: string; family: number }>;
  try {
    answers = await untilDeadline(lookup, signal);
  } catch (err) {
    throw err instanceof PublicFetchError ? err : unreachable();
  }
  if (!answers.length || !answers.every((entry) => allowed(entry.address))) throw unreachable();
  return answers.slice(0, 4).map((entry) => ({ address: entry.address, family: isIP(entry.address) as 4 | 6, literal: false }));
}

function requestOnce(
  url: URL,
  pinned: Pinned,
  options: PublicFetchOptions,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new PublicFetchError('timeout'));
    const protocol = url.protocol as 'http:' | 'https:';
    const req = publicFetchDeps.request(protocol, {
      method: 'GET',
      hostname: pinned.address,
      family: pinned.family,
      port: targetPort(url),
      path: `${url.pathname}${url.search}`,
      agent: false,
      headers: {
        host: url.host,
        accept: options.accept,
        'accept-encoding': 'identity',
        'user-agent': options.userAgent,
      },
      ...(protocol === 'https:' && !pinned.literal ? { servername: bareHostname(url).replace(/\.$/, '') } : {}),
    });
    const onAbort = () => {
      req.destroy();
      reject(new PublicFetchError('timeout'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    req.once('response', (res) => {
      signal.removeEventListener('abort', onAbort);
      resolve(res);
    });
    req.on('error', () => {
      signal.removeEventListener('abort', onAbort);
      reject(signal.aborted ? new PublicFetchError('timeout') : unreachable());
    });
    req.end();
  });
}

function decoderFor(encoding: string): Transform | null | undefined {
  switch (encoding) {
    case '':
    case 'identity': return null;
    case 'gzip':
    case 'x-gzip': return createGunzip();
    case 'deflate': return createInflate();
    case 'br': return createBrotliDecompress();
    default: return undefined;
  }
}

function readBody(res: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<string> {
  const declared = Number(res.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    res.destroy();
    return Promise.reject(new PublicFetchError('too_large'));
  }
  const decoder = decoderFor(String(res.headers['content-encoding'] ?? '').trim().toLowerCase());
  if (decoder === undefined) {
    res.destroy();
    return Promise.reject(new PublicFetchError('bad_encoding'));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let encodedBytes = 0;
    let decodedBytes = 0;
    let settled = false;
    const settle = (err: PublicFetchError | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      // Close the connection in every case: a decoder can end before the
      // HTTP body does, and nothing after this point is read or counted.
      res.destroy();
      decoder?.destroy();
      if (err) {
        reject(err);
      } else {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    };
    const onAbort = () => settle(new PublicFetchError('timeout'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    const onDecoded = (chunk: Buffer) => {
      if (settled) return;
      decodedBytes += chunk.length;
      if (decodedBytes > maxBytes) return settle(new PublicFetchError('too_large'));
      chunks.push(chunk);
    };
    res.on('data', (chunk: Buffer) => {
      if (settled) return;
      encodedBytes += chunk.length;
      if (encodedBytes > maxBytes) return settle(new PublicFetchError('too_large'));
      if (decoder) decoder.write(chunk);
      else onDecoded(chunk);
    });
    res.on('error', () => settle(unreachable()));
    res.once('close', () => {
      if (!res.complete) settle(signal.aborted ? new PublicFetchError('timeout') : unreachable());
    });
    if (decoder) {
      decoder.on('data', onDecoded);
      decoder.on('error', () => settle(new PublicFetchError('bad_encoding')));
      decoder.once('end', () => settle(null));
      res.once('end', () => decoder.end());
    } else {
      res.once('end', () => settle(null));
    }
  });
}

/** Fetch a member-supplied URL under the closed public-only rule above. */
export function fetchPublicHttpText(
  rawUrl: string,
  options: PublicFetchOptions,
): Promise<{ text: string; contentType: string; url: string }> {
  return fetchHttpText(rawUrl, options, NO_ENTRIES);
}

async function fetchHttpText(
  rawUrl: string,
  options: PublicFetchOptions,
  allowlist: FeedAllowlist,
): Promise<{ text: string; contentType: string; url: string }> {
  // Link previews and calendar feeds: nothing is fetched while paused.
  assertNotPaused('a public URL fetch');
  const signal = AbortSignal.timeout(options.timeoutMs);
  let { url, listed } = parseTarget(rawUrl, undefined, allowlist);
  // A chain that starts at a listed URL may only continue to listed URLs; a
  // chain that starts elsewhere keeps the public rule on every hop.
  const listedChain = listed;
  for (let hop = 0; ; hop += 1) {
    let res: IncomingMessage | undefined;
    // A hosted workspace's limit on outside requests (workspace-limits.ts): looked at before the lookup, and each request counted.
    takeOutgoingRequest(Date.now(), { peek: true });
    for (const pinned of await resolvePinned(url, signal, listed)) {
      try {
        takeOutgoingRequest();
        res = await requestOnce(url, pinned, options, signal);
        break;
      } catch (err) {
        if (!(err instanceof PublicFetchError) || err.kind !== 'unreachable') throw err;
      }
    }
    if (!res) throw unreachable();
    const status = res.statusCode ?? 0;
    if (REDIRECT_STATUSES.has(status)) {
      const location = res.headers.location;
      res.destroy();
      if (!location || hop >= PUBLIC_FETCH_MAX_REDIRECTS) throw unreachable();
      const next = parseTarget(location, url, listedChain ? allowlist : NO_ENTRIES);
      if (listedChain && !next.listed) throw unreachable();
      if (url.protocol === 'https:' && next.url.protocol !== 'https:') throw unreachable();
      ({ url, listed } = next);
      continue;
    }
    if (status < 200 || status >= 300) {
      res.destroy();
      throw new PublicFetchError('http_status', status);
    }
    const text = await readBody(res, options.maxBytes, signal);
    return { text, contentType: String(res.headers['content-type'] ?? ''), url: url.href };
  }
}

/** Calendar feeds: `webcal://` is fetched as `https://`. */
export function calendarFeedFetchUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/^webcal:\/\//i, 'https://');
}

const CALENDAR_FEED_SAVE_CHECK_TIMEOUT_MS = 5_000;

/**
 * The calendar feed rule above, checked when a feed address is saved, before
 * anything is stored (defence in depth: every fetch checks it again). True
 * only when a fetch could start: http(s) or webcal, no credentials, port 80
 * or 443, and the name resolves now and every answer is public. An address
 * the operator listed in DEFT_CALENDAR_PRIVATE_URL_ALLOWLIST (self-hosted
 * only) keeps its exception. A name that does not resolve, or not within the
 * time limit, is refused with the same status and body as one that points
 * inward, so the answer does not say which internal names exist (the time it
 * takes may differ). Nothing is fetched and no outside request is counted, but
 * a hosted workspace at its outside-request limit is refused before the name
 * is looked up, as a fetch would be: that WorkspaceLimitError is thrown.
 */
export async function isAllowedCalendarFeedAddress(rawUrl: string): Promise<boolean> {
  let target: { url: URL; listed: boolean };
  try {
    target = parseTarget(calendarFeedFetchUrl(rawUrl), undefined, calendarPrivateUrlAllowlist());
  } catch {
    return false;
  }
  takeOutgoingRequest(Date.now(), { peek: true });
  try {
    await resolvePinned(target.url, AbortSignal.timeout(CALENDAR_FEED_SAVE_CHECK_TIMEOUT_MS), target.listed);
    return true;
  } catch {
    return false;
  }
}

export async function fetchCalendarFeedText(rawUrl: string): Promise<string> {
  const url = calendarFeedFetchUrl(rawUrl);
  const { text } = await fetchHttpText(url, {
    maxBytes: CALENDAR_FEED_MAX_BYTES,
    timeoutMs: CALENDAR_FEED_TIMEOUT_MS,
    accept: 'text/calendar, text/plain, application/octet-stream, */*',
    userAgent: 'Deft-Calendar/1.0',
  }, calendarPrivateUrlAllowlist());
  return text;
}

calendarPrivateUrlAllowlist();

/**
 * An https address that receives messages (lib/task-rule-web-sends.ts),
 * checked when it is saved: https on port 443, no credentials, and the name
 * resolves now and every answer is public. Every send checks it again. Like
 * the calendar check above, it does not say why an address is refused.
 */
export async function isAllowedPublicHttpsAddress(rawUrl: string): Promise<boolean> {
  try {
    const target = parseHttpsTarget(rawUrl);
    takeOutgoingRequest(Date.now(), { peek: true });
    await resolvePinned(target, AbortSignal.timeout(CALENDAR_FEED_SAVE_CHECK_TIMEOUT_MS), false);
    return true;
  } catch (err) {
    if (err instanceof WorkspaceLimitError) throw err;
    return false;
  }
}

function parseHttpsTarget(rawUrl: string): URL {
  const { url } = parseTarget(rawUrl, undefined, NO_ENTRIES);
  if (url.protocol !== 'https:' || targetPort(url) !== 443) throw unreachable();
  return url;
}

/**
 * Posts `body` to a public https address and gives the answer's status, any
 * status: a redirect is not followed, and the answer's text is never read.
 * The name is resolved here and the connection is made to an address checked
 * here, so a name that changes to a private address reaches nothing. One
 * deadline covers all of it. Throws PublicFetchError without an answer.
 */
export async function postPublicHttps(
  rawUrl: string,
  options: { body: string; headers: Record<string, string>; timeoutMs: number; userAgent: string },
): Promise<number> {
  assertNotPaused('a post to a public URL');
  const signal = AbortSignal.timeout(options.timeoutMs);
  const url = parseHttpsTarget(rawUrl);
  takeOutgoingRequest(Date.now(), { peek: true });
  for (const pinned of await resolvePinned(url, signal, false)) {
    takeOutgoingRequest();
    const answer = await postOnce(url, pinned, options, signal);
    if (answer !== 'not_connected') return answer;
  }
  throw unreachable();
}

/** One post to one address. Only one that was never reached may be followed by another. */
function postOnce(
  url: URL, pinned: Pinned, options: { body: string; headers: Record<string, string>; userAgent: string }, signal: AbortSignal,
): Promise<number | 'not_connected'> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new PublicFetchError('timeout'));
    const body = Buffer.from(options.body, 'utf8');
    const req = publicFetchDeps.request('https:', {
      method: 'POST',
      hostname: pinned.address,
      family: pinned.family,
      port: 443,
      path: `${url.pathname}${url.search}`,
      agent: false,
      headers: {
        ...options.headers,
        host: url.host,
        accept: '*/*',
        'content-length': String(body.length),
        'user-agent': options.userAgent,
      },
      ...(pinned.literal ? {} : { servername: bareHostname(url).replace(/\.$/, '') }),
    });
    let connected = false;
    const onAbort = () => {
      req.destroy();
      reject(new PublicFetchError('timeout'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    req.once('socket', (socket) => { socket.once('secureConnect', () => { connected = true; }); });
    req.once('response', (res) => {
      signal.removeEventListener('abort', onAbort);
      const status = res.statusCode ?? 0;
      res.on('error', () => undefined);
      res.destroy();
      resolve(status);
    });
    req.on('error', () => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) reject(new PublicFetchError('timeout'));
      else if (connected) reject(unreachable());
      else resolve('not_connected');
    });
    req.end(body);
  });
}
