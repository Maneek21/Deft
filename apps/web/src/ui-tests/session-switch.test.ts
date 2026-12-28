import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { act, createElement } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { openPage, sharedStorage } from './appearance-dom';
import { lookServer, router, settled } from './appearance-server';
import { api } from '@/lib/api';
import { AuthProvider, useAuth } from '@/lib/auth-context';
import { getSocket, disconnectSocket } from '@/lib/socket';
import { clearEnrolToken, storeEnrolToken } from '@/lib/two-step';

// Two windows of one browser: what one of them stores (a sign-in, an invitation, a renewal, a sign-out) and what the
// other one, which hears of it later, shows.
const ACCESS = 'deft-access-token';
const REFRESH = 'deft-refresh-token';
const token = (user: string, jti: string, sid = `${user}-1`, org = 'org') =>
  `h.${Buffer.from(JSON.stringify({ id: user, org_id: org, sid, jti })).toString('base64url')}.s`;
const pair = (user: string, n = 1, sid?: string, org?: string) => ({ access: token(user, `access-${n}`, sid, org), refresh: token(user, `refresh-${n}`, sid, org) });
const who = (stored: string | null) => (stored ? JSON.parse(atob(stored.split('.')[1]!)).id as string : null);
type Pair = ReturnType<typeof pair>;

async function twoWindows(t: TestContext) {
  const shared = sharedStorage();
  const page = openPage({ shared });
  const other = openPage({ shared });
  const elsewhere = globalThis.localStorage;
  page.activate();
  const back = lookServer();
  const realFetch = globalThis.fetch;
  let looks = 0;
  /** Whoever a request was sent as, last. */
  let sentAs: string | null = null;
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/api/auth/me')) looks += 1;
    const wait = held.get(new URL(String(input)).pathname);
    if (wait) return wait.then((status) => (status ? Response.json({ code: 'INVALID_TOKEN' }, { status }) : back.fetch(input, init)));
    const bearer = new Headers(init?.headers).get('Authorization');
    if (bearer) sentAs = who(bearer);
    return back.fetch(input, init);
  }) as typeof fetch;
  const held = new Map<string, Promise<number>>();
  /** The answer of `path` waits until it is let go, and may be a refusal. */
  const hold = (path: string, status = 0) => {
    let go!: (status: number) => void;
    held.set(path, new Promise((resolve) => { go = resolve; }));
    return () => { held.delete(path); go(status); };
  };
  const first = pair('a');
  api.setTokens(first.access, first.refresh);
  let auth!: ReturnType<typeof useAuth>;
  const Probe = () => { auth = useAuth(); return null; };
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(page.window.document.body);
  const run = (fn: () => unknown) => act(async () => { await fn(); await settled(); });
  await run(() => root.render(createElement(AppRouterContext.Provider, { value: router },
    createElement(PathnameContext.Provider, { value: '/dashboard' }, createElement(AuthProvider, null, createElement(Probe))))));
  t.after(async () => {
    await act(async () => { root.unmount(); });
    disconnectSocket();
    api.clearTokens();
    globalThis.fetch = realFetch;
    other.close();
    page.close();
  });
  assert.equal(auth.user?.id, 'a');
  /** This window writes to the shared storage only what is listed here. */
  const written: string[] = [];
  const own = globalThis.localStorage;
  for (const method of ['setItem', 'removeItem'] as const) {
    const real = own[method] as (...args: string[]) => void;
    own[method] = (...args: string[]) => { if (args[0]!.endsWith('-token')) written.push(args.join('=')); real(...args); };
  }
  return {
    elsewhere, written, run,
    auth: () => auth,
    looks: () => looks,
    /** This window hears of everything the other one has written. */
    hear: (events?: number) => run(() => page.deliver(events)),
    /** This window misses what the other one has written, and is looked at again. */
    miss: () => page.miss(),
    look: () => run(() => page.window.document.dispatchEvent(new page.window.Event('visibilitychange'))),
    back: () => run(() => page.window.dispatchEvent(Object.assign(new page.window.Event('pageshow'), { persisted: true }))),
    sentAs: () => sentAs,
    server: { hold },
    store: ({ access, refresh }: Pair) => { elsewhere.setItem(ACCESS, access); elsewhere.setItem(REFRESH, refresh); },
    signOut: () => { elsewhere.removeItem(ACCESS); elsewhere.removeItem(REFRESH); },
    stored: () => ({ access: elsewhere.getItem(ACCESS), refresh: elsewhere.getItem(REFRESH) }),
  };
}

test('a renewal in another window is used from memory, and the page stays as it is', async (t) => {
  const f = await twoWindows(t);
  const scope = f.auth().sessionCacheScope;
  f.store(pair('a', 2));
  await f.hear();
  assert.equal(api.getAccessToken(), pair('a', 2).access);
  assert.deepEqual(f.written, [], 'nothing is written back');
  assert.equal(f.auth().sessionCacheScope, scope);
  assert.equal(f.looks(), 1);
});

// The same person signed in again, or in another workspace, is another session too.
const NEXT = { 'another person': pair('b'), 'another workspace': pair('a', 1, 'a-2', 'org-2'), 'the same person again': pair('a', 1, 'a-3') };
for (const [who, next] of Object.entries(NEXT)) {
  for (const [writer, write] of [
    ['a sign-in', (f: Awaited<ReturnType<typeof twoWindows>>) => { f.signOut(); f.store(next); }],
    ['an invitation, over the sign-in that was there', (f) => f.store(next)],
    ['a writer that stores the access token last', (f) => { f.elsewhere.setItem(REFRESH, next.refresh); f.elsewhere.setItem(ACCESS, next.access); }],
  ] as [string, (f: Awaited<ReturnType<typeof twoWindows>>) => void][]) {
    for (const [pace, atOnce] of [['heard late', true], ['heard step by step', false]] as const) {
      test(`${who}, by ${writer}, ${pace}: this window changes over`, async (t) => {
        const f = await twoWindows(t);
        const scope = f.auth().sessionCacheScope;
        const socket = getSocket(pair('a').access);
        if (atOnce) {
          write(f);
          await f.hear();
        } else {
          // Every single write is heard before the next one.
          const { setItem, removeItem } = f.elsewhere;
          const steps: (() => void)[] = [];
          f.elsewhere.setItem = (key, value) => { steps.push(() => setItem(key, value)); };
          f.elsewhere.removeItem = (key) => { steps.push(() => removeItem(key)); };
          write(f);
          for (const step of steps) { step(); await f.hear(); }
        }
        assert.equal(api.getAccessToken(), next.access);
        assert.equal(f.auth().user?.id, JSON.parse(atob(next.access.split('.')[1]!)).id);
        assert.notEqual(f.auth().sessionCacheScope, scope, 'nothing kept for the session before is shown');
        assert.equal(f.auth().loading, false);
        assert.equal(socket.active, false, 'the connection of the session before is closed');
        assert.deepEqual(f.stored(), next, 'the new sign-in stays');
      });
    }
  }
}

test('a sign-in that was renewed before this window heard of it is still noticed', async (t) => {
  const f = await twoWindows(t);
  const socket = getSocket(pair('a').access);
  f.signOut();
  f.store(pair('b', 1));
  f.store(pair('b', 2));
  f.store(pair('b', 3));
  await f.hear();
  assert.equal(f.auth().user?.id, 'b');
  assert.equal(socket.active, false);
  assert.equal(api.getAccessToken(), pair('b', 3).access);
  assert.deepEqual(f.stored(), pair('b', 3));
  assert.equal(f.looks(), 2, 'asked once who it is');
  f.store(pair('b', 4));
  await f.hear();
  assert.equal(f.looks(), 2, 'a later renewal changes nothing on the page');
});

test('two tokens of different sessions are never used together', async (t) => {
  const f = await twoWindows(t);
  f.elsewhere.setItem(ACCESS, pair('b').access);
  f.elsewhere.setItem(REFRESH, pair('a', 2).refresh);
  await f.hear();
  assert.equal(api.getAccessToken(), pair('a').access);
  assert.deepEqual(f.written, []);
  f.elsewhere.setItem(REFRESH, pair('b').refresh);
  await f.hear();
  assert.equal(f.auth().user?.id, 'b', 'once both are there, it changes over');
});

test('someone else’s sign-in, then a sign-in here: the later renewal of this one keeps the page', async (t) => {
  const f = await twoWindows(t);
  f.store(pair('b'));
  await f.run(() => f.auth().verifyTwoStep('c', { code: '123456' }));
  assert.equal(f.auth().user?.id, 'c');
  await f.hear();
  const looks = f.looks();
  f.store(pair('c', 2));
  await f.hear();
  assert.equal(f.auth().user?.id, 'c');
  assert.equal(f.looks(), looks);
});

test('a sign-out in another window signs this one out', async (t) => {
  const f = await twoWindows(t);
  f.signOut();
  await f.hear();
  assert.equal(f.auth().user, null);
  assert.equal(api.getAccessToken(), null);
});

test('a sign-out heard while the next sign-in is being stored takes nothing from it', async (t) => {
  const f = await twoWindows(t);
  f.signOut();
  f.elsewhere.setItem(ACCESS, pair('b').access);
  await f.hear();
  assert.equal(f.auth().user, null);
  assert.deepEqual(f.written, []);
  f.elsewhere.setItem(REFRESH, pair('b').refresh);
  await f.hear();
  assert.equal(f.auth().user?.id, 'b');
  assert.deepEqual(f.stored(), pair('b'));
});

test('a token read while signed out here is not kept once the other window has signed out', async (t) => {
  const f = await twoWindows(t);
  await f.run(() => f.auth().logout({ revokeServer: false }));
  f.store(pair('b'));
  await f.run(() => api.get('/api/tasks'));
  f.signOut();
  await f.hear();
  assert.equal(api.getAccessToken(), null);
});

test('storage cleared in another window signs this one out', async (t) => {
  const f = await twoWindows(t);
  const socket = getSocket(pair('a').access);
  f.elsewhere.clear();
  await f.hear();
  assert.equal(f.auth().user, null);
  assert.equal(api.getAccessToken(), null);
  assert.equal(socket.active, false);
  assert.deepEqual(f.written, []);
});

test('the events of a sign-in were missed: its next renewal changes this window over', async (t) => {
  const f = await twoWindows(t);
  f.signOut();
  f.store(pair('b'));
  f.miss();
  f.store(pair('b', 2));
  await f.hear();
  assert.equal(f.auth().user?.id, 'b');
  assert.equal(api.getAccessToken(), pair('b', 2).access);
  assert.deepEqual(f.stored(), pair('b', 2));
});

for (const how of ['look', 'back'] as const) {
  test(`the events were missed, and the window is ${how === 'look' ? 'looked at again' : 'back from the history'}: it follows what is stored`, async (t) => {
    const f = await twoWindows(t);
    await f[how]();
    assert.equal(f.looks(), 1, 'nothing changed: no request');
    f.store(pair('a', 2));
    f.miss();
    await f[how]();
    assert.equal(f.looks(), 1, 'a renewal: no request');
    f.store(pair('b'));
    f.miss();
    await f[how]();
    assert.equal(f.auth().user?.id, 'b');
    assert.equal(f.looks(), 2);
    f.signOut();
    f.miss();
    await f[how]();
    assert.equal(f.auth().user, null);
    await f[how]();
    assert.equal(f.looks(), 2, 'signed out: no request');
  });
}

for (const heard of [1, 2, 3]) {
  test(`a sign-in here after ${heard} of the 4 events of another window’s sign-in stays`, async (t) => {
    const f = await twoWindows(t);
    f.signOut();
    f.store(pair('b'));
    await f.hear(heard);
    await f.run(() => f.auth().login('c', 'password'));
    assert.equal(f.auth().user?.id, 'c');
    const looks = f.looks();
    await f.hear();
    assert.equal(f.auth().user?.id, 'c');
    assert.equal(f.looks(), looks);
  });
}

test('a sign-in here after the refresh token of another window’s sign-in was heard alone stays, and is asked for once', async (t) => {
  const f = await twoWindows(t);
  f.elsewhere.setItem(REFRESH, pair('b').refresh);
  await f.hear();
  f.elsewhere.setItem(ACCESS, pair('b').access);
  await f.run(() => f.auth().login('c', 'password'));
  const looks = f.looks();
  await f.hear();
  assert.equal(f.auth().user?.id, 'c');
  assert.equal(f.looks(), looks);
});

test('while a sign-in here waits for its answer, another window’s sign-in does not end it', async (t) => {
  const f = await twoWindows(t);
  const answer = f.server.hold('/api/auth/login');
  let done!: Promise<unknown>;
  await f.run(() => { done = f.auth().login('c', 'password'); });
  f.store(pair('b'));
  await f.hear();
  await f.look();
  await f.run(async () => { answer(); await done; });
  assert.equal(f.auth().user?.id, 'c');
  assert.equal(who(f.stored().access), 'c');
});

test('a sign-in here that fails while another window signs in: this window goes on with theirs', async (t) => {
  const f = await twoWindows(t);
  const answer = f.server.hold('/api/auth/login', 401);
  let done!: Promise<unknown>;
  await f.run(() => { done = assert.rejects(f.auth().login('c', 'wrong')); });
  f.store(pair('b'));
  await f.hear();
  assert.equal(f.auth().user, null);
  await f.run(async () => { answer(); await done; });
  assert.equal(f.auth().user?.id, 'b');
  assert.deepEqual(f.stored(), pair('b'));
});

test('a session that two-step setup hands back is not asked for until the person goes on', async (t) => {
  const f = await twoWindows(t);
  await f.run(() => f.auth().logout({ revokeServer: false }));
  const looks = f.looks();
  await f.run(() => { assert.equal(f.auth().adoptSession(f.auth().sessionTicket(), pair('c').access, pair('c').refresh), true); });
  await f.look();
  assert.equal(f.looks(), looks);
  assert.equal(f.auth().loading, false);
});

test('two-step setup of an invitation: the window is looked at again, and the new person is signed in at the end', async (t) => {
  const f = await twoWindows(t);
  const went: string[] = [];
  t.mock.method(router as { replace(to: string): void }, 'replace', (to: string) => { went.push(to); });
  // As invite-accept.tsx does it; invite-two-step-mounted.test.ts mounts the page itself.
  await f.run(async () => {
    const signedOut = f.auth().logout({ revokeServer: false, destination: '/two-step-setup' });
    storeEnrolToken('setup');
    await signedOut;
  });
  const ticket = f.auth().sessionTicket();
  await f.look();
  assert.deepEqual(went.filter((to) => to !== '/two-step-setup'), []);
  await f.run(() => { assert.equal(f.auth().adoptSession(ticket, pair('b').access, pair('b').refresh), true); });
  clearEnrolToken();
  assert.deepEqual(f.stored(), pair('b'));
  await f.look();
  assert.deepEqual(went.filter((to) => to !== '/two-step-setup'), []);
});

test('the answer that nobody is signed in any more ends the whole session', async (t) => {
  const f = await twoWindows(t);
  const went: string[] = [];
  t.mock.method(router as { replace(to: string): void }, 'replace', (to: string) => { went.push(to); });
  const socket = getSocket(pair('a').access);
  const answer = f.server.hold('/api/auth/me', 401);
  let done!: Promise<unknown>;
  await f.run(() => { done = f.auth().refreshUser(); });
  f.signOut();
  f.miss();
  await f.run(async () => { answer(); await done; });
  assert.equal(f.auth().user, null);
  assert.equal(socket.active, false, 'the connection is closed');
  assert.equal(api.getAccessToken(), null);
  await f.look();
  assert.deepEqual(went, [], 'the page that is open stays');
  f.store(pair('b'));
  await f.hear();
  assert.equal(f.auth().user?.id, 'b');
  assert.equal(f.auth().loading, false);
});

test('this window learns of another session from its own request: what was kept for the one before goes', async (t) => {
  const f = await twoWindows(t);
  const socket = getSocket(pair('a').access);
  f.store(pair('b'));
  await f.run(() => f.auth().refreshUser());
  assert.equal(f.auth().user?.id, 'b');
  assert.equal(socket.active, false);
  await f.hear();
  assert.equal(f.auth().user?.id, 'b');
  assert.equal(f.looks(), 2);
});

test('any order of two windows’ steps: once the events are in, the page and the requests are of one person', async (t) => {
  for (const start of [11, 12, 13]) {
    let seed = start;
    const next = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
    for (let round = 0; round < 25; round += 1) {
      await t.test(`seed ${start}, round ${round + 1}`, async (t) => {
        const f = await twoWindows(t);
        const path: string[] = [];
        let n = 1;
        let there: string | null = 'a';
        /** What the other window still has to write: one step at a time. */
        const waiting: (() => void)[] = [];
        const other = (write: () => void) => { waiting.push(write); };
        const steps: Record<string, () => unknown> = {
          'the other window signs in': () => {
            const user = ['a', 'b', 'c'][next(3)]!;
            const signIn = pair(user, n += 1, `${user}-${n}`);
            while (waiting.length) waiting.shift()!();
            other(() => f.elsewhere.removeItem(ACCESS));
            other(() => f.elsewhere.removeItem(REFRESH));
            other(() => f.elsewhere.setItem(ACCESS, signIn.access));
            other(() => f.elsewhere.setItem(REFRESH, signIn.refresh));
          },
          'the other window signs out': () => { other(() => f.elsewhere.removeItem(ACCESS)); other(() => f.elsewhere.removeItem(REFRESH)); },
          'the other window renews': () => {
            const { refresh } = f.stored();
            if (!refresh || waiting.length) return;
            const claims = JSON.parse(atob(refresh.split('.')[1]!));
            const renewed = pair(claims.id, n += 1, claims.sid);
            other(() => f.elsewhere.setItem(ACCESS, renewed.access));
            other(() => f.elsewhere.setItem(REFRESH, renewed.refresh));
          },
          'storage is cleared': () => { waiting.length = 0; f.elsewhere.clear(); },
          'the other window writes': () => waiting.shift()?.(),
          'one event': () => f.hear(1),
          'all events': () => f.hear(),
          'the events are missed': () => f.miss(),
          'looked at again': () => f.look(),
          // A sign-in is one piece of work in a browser: the other window's two writes are not split by it.
          'a sign-in here': async () => { while (waiting.length) waiting.shift()!(); await f.run(() => f.auth().login(['a', 'b', 'c'][next(3)]!, 'password')); },
          'a sign-out here': async () => { while (waiting.length) waiting.shift()!(); await f.run(() => f.auth().logout({ revokeServer: false })); },
          // Without an access token it asks for a renewal first, which this server never gives.
          'a request': () => f.run(() => api.get('/api/tasks').catch(() => {})),
          'a request is refused while the other window signs in': async () => {
            steps['the other window signs in']!();
            if (!f.stored().access) return;
            const [refuse, refuseRenewal] = [f.server.hold('/api/tasks', 401), f.server.hold('/api/auth/refresh', 401)];
            const answer = api.get('/api/tasks');
            for (let writes = 2 + next(2); writes > 0; writes -= 1) waiting.shift()!();
            await f.run(async () => { refuse(); refuseRenewal(); assert.equal((await answer).status, 401); });
          },
          'an old token asks for the connection': () => { getSocket(pair('a').access); },
        };
        const names = Object.keys(steps);
        /** Since the last check this window has heard, or will hear, every event. */
        let heardAll = true;
        const isOfOnePerson = async (how: string) => {
          const steps = `${path.join(', ')}; ${how}`;
          assert.equal(f.auth().user?.id ?? null, there, steps);
          assert.equal(who(api.getAccessToken()), there, steps);
          await f.run(() => api.get('/api/tasks'));
          if (there) assert.equal(f.sentAs(), there, steps);
        };
        /** Now everything is written and heard. */
        const check = async () => {
          while (waiting.length) waiting.shift()!();
          there = who(f.stored().refresh);
          await f.hear();
          if (heardAll) await isOfOnePerson('heard');
          await f.look();
          await isOfOnePerson('looked at again');
          heardAll = true;
        };
        const mayClear = new Set(['a sign-in here', 'a sign-out here']);
        for (let step = 0; step < 14; step += 1) {
          const name = names[next(names.length)]!;
          path.push(name);
          const before = f.written.length;
          await steps[name]!();
          if (!mayClear.has(name)) assert.deepEqual(f.written.slice(before), [], `${path.join(', ')}: this window writes and clears nothing`);
          if (name === 'the events are missed') heardAll = false;
          if (!next(3)) await check();
        }
        await check();
      });
    }
  }
});
