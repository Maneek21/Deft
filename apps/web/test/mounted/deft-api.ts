/**
 * Network boundary for the mounted chat tests. The production `api` client is
 * replaced so the real chat surfaces render against deterministic fixtures
 * without reaching the Deft API. Everything else about the module is the real
 * implementation.
 */
export * from '../../src/lib/api';

import { isUnanswered, noteSentWrite, noteUnsentWrite, UnansweredWriteError, watchWrite } from '../../src/lib/unsent-write';
import {
  CHANNEL_MESSAGES,
  DESTINATION_MESSAGE_ID,
  SPACE_ID,
  THREAD_REPLY,
  THREAD_ROOT,
  THREAD_ROOT_ID,
} from './deft-chat-fixtures';

type Route = { status?: number; body: unknown };

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function route(path: string, method: string): Route {
  if (path === `/api/messages/${SPACE_ID}` && method === 'GET') return { body: { messages: CHANNEL_MESSAGES } };
  if (path === `/api/messages/${THREAD_ROOT_ID}/thread` && method === 'GET') {
    return { body: { parent: THREAD_ROOT, replies: [THREAD_REPLY] } };
  }
  if (path === `/api/agent/actions/pending-by-space` && method === 'GET') return { body: [] };
  if (path === '/api/work-intents' && method === 'GET') return { body: { intents: [] } };
  if (path === '/api/bookmarks' && method === 'GET') return { body: [] };
  if (path === `/api/spaces/${SPACE_ID}/members` && method === 'GET') return { body: [] };
  if (path === `/api/spaces/${SPACE_ID}/pins` && method === 'GET') return { body: [] };
  if (path === `/api/spaces/${SPACE_ID}/documents` && method === 'GET') {
    return { body: { linked_drive: null, can_link: false, shared: [], next_cursor: null } };
  }
  if (path === '/api/members' && method === 'GET') {
    return { body: [{ id: 'u-rahul', name: 'Rahul Mehta', avatar_url: null, kind: 'human' }] };
  }
  if (path === '/api/groups' && method === 'GET') return { body: [] };
  if (path === '/api/tasks/search' && method === 'GET') return { body: [] };
  if (/^\/api\/tasks\/[^/]+\/sign-offs$/.test(path) && method === 'GET') return { body: { requests: [], can_ask: true } };
  return { body: {} };
}

const calls: Array<{ method: string; path: string; once?: boolean; body?: string }> = [];

async function call(method: string, path: string, once?: boolean, body?: unknown): Promise<Response> {
  calls.push({ method, path, ...(once && { once }), ...(typeof body === 'string' && { body }) });
  const bare = path.split('?')[0]!;
  // Tests can replace one route at a time (a failed read, or new server data
  // after a reconnect). The override sees the full path (with query) as its
  // third argument and may return a promise, so a test can hold a response
  // and release it later. 'network-error' models a failed fetch.
  const override = typeof window !== 'undefined' ? await window.__deftApiOverride?.(method, bare, path) : undefined;
  if (override === 'network-error') {
    const error = new TypeError('Failed to fetch');
    noteUnsentWrite(method, error, path); // as the real client does
    throw error;
  }
  // A whole answer, for a test that reads its headers or its bytes.
  if ((override as unknown) instanceof Response) {
    const answer = override as unknown as Response;
    if (method !== 'GET' && method !== 'HEAD') {
      if (await isUnanswered(answer)) {
        const error = new UnansweredWriteError();
        noteUnsentWrite(method, error, path);
        throw error;
      }
      if (answer.ok) noteSentWrite(method, path);
    }
    return answer;
  }
  const found: Route & { headers?: Record<string, string> } = override ?? route(bare, method);
  const answer = jsonResponse(found.body, found.status ?? 200, found.headers);
  if (method !== 'GET' && answer.ok) noteSentWrite(method, path);
  return answer;
}

export const api = {
  fetch: async (path: string, options: RequestInit & { once?: boolean } = {}) => call((options.method ?? 'GET').toUpperCase(), path, options.once, options.body),
  get: async (path: string) => call('GET', path),
  post: async (path: string, body?: unknown, options?: { headers?: HeadersInit; requestTimeoutMs?: number }) => {
    window.__deftLastPost = body;
    window.__deftLastPostKey = (options?.headers as Record<string, string> | undefined)?.['Idempotency-Key'];
    const answer = call('POST', path);
    const limit = options?.requestTimeoutMs;
    // As the browser gives up on a request that has a limit.
    return limit ? Promise.race([answer, new Promise<never>((_, refuse) => {
      setTimeout(() => refuse(new DOMException('signal timed out', 'TimeoutError')), limit);
    })]) : answer;
  },
  patch: async (path: string, body?: unknown) => {
    // What a task may hold before the change, and when it was made, is no part of it.
    const { expected, order, ...change } = (body ?? {}) as { expected?: Record<string, unknown>; order?: { browser: string; at: number } };
    window.__deftLastPatch = expected || order ? change : body;
    window.__deftLastExpected = expected;
    window.__deftLastOrder = order;
    const answer = call('PATCH', path);
    return window.__deftWatchesWrites ? watchWrite(path, answer) : answer;
  },
  put: async (path: string, body?: unknown) => { window.__deftLastPut = body; return call('PUT', path); },
  delete: async (path: string, _body?: unknown) => call('DELETE', path),
  upload: async (path: string, file?: File, options?: { fields?: Record<string, string>; headers?: Record<string, string> }) => {
    window.__deftUploads = [...(window.__deftUploads ?? []), { path, name: file?.name, fields: options?.fields, headers: options?.headers }];
    return call('POST', path);
  },
  getAccessToken: () => window.__deftAccessToken ?? 'mounted-test-token',
  setTokens: () => {},
  clearTokens: () => {},
  dispose: () => {},
};

declare global {
  interface Window {
    __deftApiCalls?: Array<{ method: string; path: string }>;
    /** What the last PATCH sent. */
    __deftLastPatch?: unknown;
    /** The values that the last PATCH of a task named for its fields. */
    __deftLastExpected?: Record<string, unknown>;
    __deftLastOrder?: { browser: string; at: number };
    /** A change that waits long for its answer is said, as with the real client. */
    __deftWatchesWrites?: boolean;
    /** What the last PUT sent. */
    __deftLastPut?: unknown;
    /** What was sent with each file. */
    __deftUploads?: Array<{ path: string; name?: string; fields?: Record<string, string>; headers?: Record<string, string> }>;
    /** What the last POST sent. */
    __deftLastPost?: unknown;
    /** The Idempotency-Key it was sent with. */
    __deftLastPostKey?: string;
    /** The session's token, for a page that reads who it is for. */
    __deftAccessToken?: string;
    __deftApiOverride?: (method: string, path: string, fullPath: string) =>
      Route | 'network-error' | undefined | Promise<Route | 'network-error' | undefined>;
  }
}

if (typeof window !== 'undefined') window.__deftApiCalls = calls;

export const DESTINATION = DESTINATION_MESSAGE_ID;
