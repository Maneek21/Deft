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

// Two windows of one browser: what one of them stores (a sign-in, an invitation, a renewal, a sign-out) and what the
// other one, which hears of it later, shows.
const ACCESS = 'deft-access-token';
const REFRESH = 'deft-refresh-token';
const token = (user: string, jti: string, sid = `${user}-1`, org = 'org') =>
  `h.${Buffer.from(JSON.stringify({ id: user, org_id: org, sid, jti })).toString('base64url')}.s`;
const pair = (user: string, n = 1, sid?: string, org?: string) => ({ access: token(user, `access-${n}`, sid, org), refresh: token(user, `refresh-${n}`, sid, org) });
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
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/api/auth/me')) looks += 1;
    return back.fetch(input, init);
  }) as typeof fetch;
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
    hear: () => run(() => page.deliver()),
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
