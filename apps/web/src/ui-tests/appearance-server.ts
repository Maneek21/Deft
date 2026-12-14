// The server the appearance tests talk to: it keeps looks the way PATCH /api/auth/me/appearance does
// (apps/api/src/routes/auth.ts), and can be slow, unreachable or refuse.
import type { Appearance } from '@deft/shared';

export const token = (userId: string, sid = `${userId}-1`) =>
  `h.${Buffer.from(JSON.stringify({ id: userId, org_id: 'org', sid })).toString('base64url')}.s`;

export const NONE: Appearance = { mode: null, accent: null, rev: 0 };

/**
 * What the next save does. `hang`: nothing happens until released. `slow`: saved at once, answered when released.
 * `removed`: the person is no longer a member (403), for saves and for /me.
 */
export type Behaviour = 'offline' | 'hang' | 'slow' | 'missing' | 'paused' | 'removed';

export function lookServer() {
  const rows = new Map<string, Appearance>();
  const requests: { user: string; body: Record<string, unknown> }[] = [];
  const held: (() => void)[] = [];
  const hold = () => new Promise<void>((resolve) => held.push(resolve));
  const state = { next: [] as Behaviour[], refused: false, holdMe: false };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });
  const session = (user: string) => ({ accessToken: token(user), refreshToken: token(user) });

  const fetch = async (input: unknown, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const sent = init.body ? JSON.parse(String(init.body)) : {};
    const whoIsAsking = () => {
      const access = new Headers(init.headers).get('Authorization')!.split(' ')[1]!;
      return JSON.parse(Buffer.from(access.split('.')[1]!, 'base64url').toString()).id as string;
    };
    // The email address, or the challenge, names the person.
    if (url.pathname === '/api/auth/login') return reply(200, session(sent.email));
    if (url.pathname === '/api/auth/two-step/verify') return reply(200, session(sent.challenge_token));
    if (url.pathname === '/api/auth/me') {
      if (state.refused) return reply(403, { error: 'Removed', code: 'FORBIDDEN' });
      const id = whoIsAsking();
      const appearance = rows.get(id) ?? NONE;
      if (state.holdMe) {
        state.holdMe = false;
        await hold();
      }
      return reply(200, { user: { id, appearance }, org: { id: 'org' } });
    }
    if (url.pathname !== '/api/auth/me/appearance' || init.method !== 'PATCH') return reply(404, { code: 'NOT_FOUND' });
    const user = whoIsAsking();
    const body = sent as { mode?: Appearance['mode']; accent?: Appearance['accent']; if_rev?: number };
    requests.push({ user, body });
    const behaviour = state.next.shift();
    if (behaviour === 'offline') throw new TypeError('offline');
    if (behaviour === 'missing') return reply(404, { error: 'Not found', code: 'NOT_FOUND' });
    if (behaviour === 'paused') return reply(503, { error: 'paused', code: 'PAUSED' });
    if (behaviour === 'removed') {
      state.refused = true;
      return reply(403, { error: 'Removed', code: 'FORBIDDEN' });
    }
    if (behaviour === 'hang') await hold();
    const row = rows.get(user) ?? NONE;
    if (body.if_rev !== undefined && body.if_rev !== row.rev) return reply(409, { error: 'changed', code: 'STALE', appearance: row });
    const saved = { mode: body.mode ?? row.mode, accent: body.accent ?? row.accent, rev: row.rev + 1 };
    rows.set(user, saved);
    if (behaviour === 'slow') await hold();
    return reply(200, saved);
  };

  return {
    rows, requests, state, fetch,
    look: (user: string) => rows.get(user) ?? NONE,
    /** Another device saved this. */
    elsewhere(user: string, change: Partial<Appearance>) {
      const row = rows.get(user) ?? NONE;
      rows.set(user, { ...row, ...change, rev: row.rev + 1 });
    },
    release() { for (const resolve of held.splice(0)) resolve(); },
  };
}

export const settled = () => new Promise((resolve) => setTimeout(resolve, 30));

/** Enough of Next's router for AuthProvider. */
export const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
