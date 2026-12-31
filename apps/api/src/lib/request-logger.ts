import type { MiddlewareHandler } from 'hono';

// Some paths carry a credential: the published calendar feed, and the legacy
// invite preview (`/api/invites/preview/<token>`, still used by invite links
// issued before the token moved into the link fragment). Their request-log
// lines show a fixed placeholder instead of the requested path. Other targets
// are omitted entirely: paths and queries can both contain customer content.
const REDACTED_FEED_PATH = '/api/ics/feed/<redacted>';
const FEED_PATH = /^\/api\/ics\/feed(?:\/|$)/;
const REDACTED_INVITE_PREVIEW_PATH = '/api/invites/preview/<redacted>';
// Matches `/api/invites/preview/<anything>` but not the bare POST path.
const INVITE_PREVIEW_TOKEN_PATH = /^\/api\/invites\/preview\/./;
const VALID_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE']);
const REDACTED_GENERIC_TARGET = '<redacted>';

/** Decodes each valid %XX escape and leaves malformed ones in place, so a bad
 * escape anywhere in the target cannot hide a secret-bearing path from the check. */
function tolerantDecode(value: string): string {
  let current = value;
  for (let i = 0; i < 3; i += 1) {
    const next = current.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (next === current) break;
    current = next;
  }
  return current;
}

function normalizedPath(target: string): string {
  const qIdx = target.indexOf('?');
  const hIdx = target.indexOf('#');
  let end = target.length;
  if (qIdx !== -1 && qIdx < end) end = qIdx;
  if (hIdx !== -1 && hIdx < end) end = hIdx;
  const raw = end === target.length ? target : target.slice(0, end);
  const decoded = raw.indexOf('%') === -1 ? raw : tolerantDecode(raw);
  const lowered = decoded.toLowerCase();
  return lowered.indexOf('//') === -1 ? lowered : lowered.replace(/\/{2,}/g, '/');
}

export function isPublishedFeedTarget(target: string): boolean {
  return FEED_PATH.test(normalizedPath(target));
}

export function isInvitePreviewTokenTarget(target: string): boolean {
  return INVITE_PREVIEW_TOKEN_PATH.test(normalizedPath(target));
}

/** Returns the target to print for a request-log line. */
export function redactLogTarget(target: string): string {
  const path = normalizedPath(target);
  if (FEED_PATH.test(path)) return REDACTED_FEED_PATH;
  if (INVITE_PREVIEW_TOKEN_PATH.test(path)) return REDACTED_INVITE_PREVIEW_PATH;
  // Any segment or query may contain customer text (searches, filenames,
  // recovery secrets, or an unmatched attacker-controlled path).
  return REDACTED_GENERIC_TARGET;
}

function sanitizeMethod(method: string | undefined): string {
  return method !== undefined && VALID_METHODS.has(method) ? method : 'OTHER';
}

function formatElapsed(startMs: number): string {
  const delta = Date.now() - startMs;
  return delta < 1000 ? `${delta}ms` : `${Math.round(delta / 1000)}s`;
}

/** Prints a pre-formatted `<-- METHOD TARGET` or `--> METHOD TARGET STATUS TIME` line. */
export function printRequestLogLine(line: string): void {
  const parts = line.split(' ');
  const direction = parts[0] === '-->' ? '-->' : '<--';
  const method = sanitizeMethod(parts[1]);
  const target = redactLogTarget(parts[2] ?? '');
  // Strip any SGR sequences if a caller passes colored output, then require a numeric status.
  const plainStatus = (parts[3] ?? '').replace(/\x1b\[[0-9;]*m/g, '');
  const status = /^\d{3}$/.test(plainStatus) ? ` ${plainStatus}` : '';
  const plainElapsed = (parts[4] ?? '').replaceAll(',', '');
  const elapsed = /^\d+(?:\.\d+)?(?:ms|s)$/.test(plainElapsed) ? ` ${plainElapsed}` : '';
  console.log(`${direction} ${method} ${target}${status}${elapsed}`);
}

export const requestLogger: MiddlewareHandler = async (c, next) => {
  const { method: rawMethod, url } = c.req;
  const method = sanitizeMethod(rawMethod);
  const slashIdx = url.indexOf('/', 8);
  const rawTarget = slashIdx === -1 ? '/' : url.slice(slashIdx);
  const target = redactLogTarget(rawTarget);
  console.log(`<-- ${method} ${target}`);
  const start = Date.now();
  await next();
  const rawStatus = c.res.status;
  const status = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 999 ? ` ${rawStatus}` : '';
  console.log(`--> ${method} ${target}${status} ${formatElapsed(start)}`);
};
