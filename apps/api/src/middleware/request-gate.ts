import { Hono, type MiddlewareHandler } from 'hono';
import { isRecoveryResetToken, RECOVERY_RESET_REFUSAL } from '../lib/two-step.js';

/**
 * Request gate that runs before routing. It holds two invariants that do not
 * depend on how the router matches a path:
 *
 * 1. A request whose path contains a control character, DEL or a backslash
 *    (percent-encoded in any case, or literal after decoding) is refused with 400.
 * 2. A request under `/api` that does not match one of the session-exempt
 *    routes below is refused unless it carries a valid web session. The
 *    route-level auth middleware still runs and reuses the same result.
 *
 * 3. When a `refuse` check is given (the paused start), a request it names is
 *    refused before routing, whatever the path and whether or not it is public.
 *
 * 4. A request under `/api` carrying the token a recovery-code sign-in earns
 *    is refused with 401 TWO_STEP_ENROLMENT_REQUIRED, public routes and a
 *    paused start included, except the two calls that set up the new
 *    authenticator (check 15.1), which go on to the checks above.
 *
 * Responses the gate produces pass through the same edge middleware as the
 * app (logging, CORS, security headers), so browsers can read them.
 */

export type GateAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 403 | 503; error: string; code: string };

export type GateAuthenticate = (request: Request) => Promise<GateAuthResult>;
export type GateIsPublic = (method: string, path: string) => boolean;

const DECODED_FORBIDDEN = /[\u0000-\u001f\u007f\\]/;
const ENCODED_FORBIDDEN = /%(?:[01][0-9a-f]|7f|5c)/i;

/**
 * Routes mounted ahead of the session middleware in index.ts. Each one
 * authenticates its callers with its own credential or is deliberately open.
 * `:name` matches one segment; a trailing `*` matches zero or more segments.
 */
export const SESSION_EXEMPT_ROUTES: ReadonlyArray<{ methods?: readonly string[]; path: string }> = [
  { path: '/api/auth/*' },
  { path: '/api/mcp/v1/*' },
  { path: '/api/mcp/hermes/v1/*' },
  { path: '/api/agent-channel/v1/*' },
  { path: '/api/metrics/*' },
  { path: '/api/webhooks/*' },
  { path: '/api/invites/*' },
  { path: '/api/app-developer/*' },
  { path: '/api/app-runtime/channel/*' },
  { path: '/api/app-resource-sync/channel/*' },
  { path: '/api/app-resource-sync-channel/v3/*' },
  { path: '/api/public/apps/*' },
  // App Runtime and operator credentials. The owner routes beside them in the
  // same routers take a web session, so they stay gated.
  { path: '/api/app-connection-sessions/runtime/*' },
  { path: '/api/app-connection-forms/runtime/*' },
  { path: '/api/app-local-jobs/runtime/*' },
  { path: '/api/app-data/runtime/*' },
  { path: '/api/app-integration-tools/runtime/*' },
  { path: '/api/app-resource-observations/runtime/*' },
  // Exact routes that share a prefix with session-gated routers.
  { methods: ['POST'], path: '/api/agent-webhooks/:slug' },
  // Single-use HMAC ticket-authenticated binary staging for MCP Drive uploads.
  { methods: ['PUT'], path: '/api/mcp-drive-upload/:uploadId' },
  // Incoming channel webhooks: the token in the path is the credential.
  { methods: ['POST'], path: '/api/hooks/:id/:token' },
  // Download links for files in drives: the token in the body is the credential.
  { methods: ['POST'], path: '/api/file-links/open' },
  { methods: ['POST'], path: '/api/file-links/download' },
  // A person's download of their own data: the pass in the form is the credential.
  { methods: ['POST'], path: '/api/member-exports/download' },
  // The same for links to a copy of a document.
  { methods: ['POST'], path: '/api/file-links/document' },
  { methods: ['POST'], path: '/api/file-links/document-image' },
  { methods: ['GET', 'HEAD'], path: '/api/ics/feed/:token' },
  // Browser error reports (routes/telemetry.ts): signed in or not, changes nothing.
  { methods: ['POST'], path: '/api/telemetry/client-error' },
];

function segments(path: string): string[] {
  return path.split('/').slice(1);
}

const COMPILED_EXEMPT_ROUTES = SESSION_EXEMPT_ROUTES.map((route) => ({
  methods: route.methods ? new Set(route.methods) : null,
  segments: segments(route.path),
}));

function matchesSegments(t: readonly string[], p: readonly string[]): boolean {
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '*' && i === t.length - 1) return true;
    if (i >= p.length) return false;
    if (t[i]!.startsWith(':')) {
      if (p[i] === '') return false;
    } else if (t[i] !== p[i]) {
      return false;
    }
  }
  return t.length === p.length;
}

/** True when `path` (a concrete request path) matches the template. */
export function matchesTemplate(template: string, path: string): boolean {
  return matchesSegments(segments(template), segments(path));
}

export function isGatedApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

export function isPublicApiRequest(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  const pathSegments = segments(path);
  return COMPILED_EXEMPT_ROUTES.some((route) =>
    (!route.methods || route.methods.has(verb)) && matchesSegments(route.segments, pathSegments));
}

/** The only calls the token from a recovery-code sign-in may make. */
const RECOVERY_RESET_ROUTES = new Set(['/api/auth/two-step/enrol/start', '/api/auth/two-step/enrol/confirm']);

export function refusesRecoveryResetToken(request: Request, path: string): boolean {
  const authorization = request.headers.get('Authorization');
  if (!isGatedApiPath(path) || !authorization?.startsWith('Bearer ') || !isRecoveryResetToken(authorization.slice(7))) return false;
  return !(request.method === 'POST' && RECOVERY_RESET_ROUTES.has(path));
}

export function hasForbiddenPathCharacters(rawPathname: string, routedPath: string): boolean {
  return DECODED_FORBIDDEN.test(routedPath) || ENCODED_FORBIDDEN.test(rawPathname);
}

function rawPathname(url: string): string {
  const start = url.indexOf('/', url.indexOf(':') + 3);
  if (start === -1) return '/';
  const end = url.slice(start).search(/[?#]/);
  return end === -1 ? url.slice(start) : url.slice(start, start + end);
}

type Denial = { error: string; code: string; status: 400 | 401 | 403 | 404 | 500 | 503 };

export function installRequestGate(
  app: Hono,
  options: {
    isPublic: GateIsPublic;
    authenticate: GateAuthenticate;
    /** Called once the request is answered; ends any per-request reuse of the auth result. */
    release?: (request: Request) => void;
    edgeMiddleware?: MiddlewareHandler[];
    /** Refuses a request before routing and before any session check (the paused start). */
    refuse?: (method: string, path: string, rawPath: string) => Denial | null;
  },
): void {
  const routedFetch = app.fetch;
  const responses = new Hono<{ Bindings: { denial: Denial } }>();
  for (const middleware of options.edgeMiddleware ?? []) responses.use('*', middleware);
  responses.all('*', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ error: c.env.denial.error, code: c.env.denial.code }, c.env.denial.status);
  });
  const deny = (request: Request, denial: Denial) => responses.fetch(request, { denial });

  const gatedFetch: typeof app.fetch = async (request, ...rest) => {
    let gated = false;
    try {
      let path: string;
      try {
        path = app.getPath(request, { env: rest[0] });
      } catch {
        return await deny(request, { error: 'Invalid request path', code: 'INVALID_PATH', status: 400 });
      }
      const rawPath = rawPathname(request.url);
      if (hasForbiddenPathCharacters(rawPath, path)) {
        // A preflight would be answered 204 by the CORS policy; answer it as a plain request instead.
        const target = request.method === 'OPTIONS' ? new Request(request.url, { headers: request.headers }) : request;
        return await deny(target, { error: 'Invalid request path', code: 'INVALID_PATH', status: 400 });
      }
      if (refusesRecoveryResetToken(request, path)) return await deny(request, { ...RECOVERY_RESET_REFUSAL, status: 401 });
      const refusal = options.refuse?.(request.method, path, rawPath);
      if (refusal) return await deny(request, refusal);
      gated = isGatedApiPath(path) && !options.isPublic(request.method, path);
      if (gated && request.method === 'OPTIONS') {
        // Preflight is answered by the CORS policy alone; it never reaches a route.
        return await deny(request, { error: 'Not found', code: 'NOT_FOUND', status: 404 });
      }
      if (gated) {
        const result = await options.authenticate(request);
        if (!result.ok) return await deny(request, result);
      }
      return await routedFetch(request, ...rest);
    } finally {
      if (gated) options.release?.(request);
    }
  };
  app.fetch = gatedFetch;
}
