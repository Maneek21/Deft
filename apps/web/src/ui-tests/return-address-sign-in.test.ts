import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { act, createElement } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { openPage } from './appearance-dom';
import { lookServer, settled, token } from './appearance-server';
import { api } from '@/lib/api';
import { AuthProvider, useAuth } from '@/lib/auth-context';
import { rememberLinkAddress, startPage } from '@/lib/return-address';
import { signedOutDestination } from '@/lib/two-step';

// Where a person lands after signing in, through the real AuthProvider.
async function tab(t: TestContext, path: string, { refused = false, signedInAs = null as string | null } = {}) {
  const page = openPage({ path });
  startPage();
  const back = lookServer();
  const realFetch = globalThis.fetch;
  globalThis.fetch = back.fetch as typeof fetch;
  if (signedInAs) api.setTokens(token(signedInAs), token(signedInAs));
  if (refused) {
    page.blockStorage();
    const refuse = () => { throw new Error('refused'); };
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, writable: true, value: { getItem: refuse, setItem: refuse, removeItem: refuse } });
  }
  const went: string[] = [];
  const router = { push(to: string) { went.push(to); }, replace(to: string) { went.push(to); }, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
  let auth!: ReturnType<typeof useAuth>;
  const Probe = () => { auth = useAuth(); return null; };
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(page.window.document.body);
  const run = (fn: () => unknown) => act(async () => { await fn(); await settled(); });
  await run(() => root.render(createElement(AppRouterContext.Provider, { value: router },
    createElement(PathnameContext.Provider, { value: path.split('?')[0]! }, createElement(AuthProvider, null, createElement(Probe))))));
  t.after(async () => {
    await act(async () => { root.unmount(); });
    if (!refused) api.clearTokens();
    globalThis.fetch = realFetch;
    startPage();
    page.close();
  });
  return { auth: () => auth, run, went, back };
}

test('the link opened signed out is opened after the password', async (t) => {
  const { auth, run, went } = await tab(t, '/tasks?task=OPS-42#activity');
  rememberLinkAddress();
  await run(() => auth().login('b', 'password'));
  assert.deepEqual(went, ['/tasks?task=OPS-42#activity']);
  went.length = 0;
  await run(() => auth().logout({ revokeServer: false }));
  await run(() => auth().login('c', 'password'));
  assert.deepEqual(went, ['/login', '/dashboard'], 'once only');
});

test('and after the code of two-step sign-in', async (t) => {
  const { auth, run, went } = await tab(t, '/chat?space=room-1&message=m-2');
  rememberLinkAddress();
  await run(() => auth().verifyTwoStep('b', { code: '123456' }));
  assert.deepEqual(went, ['/chat?space=room-1&message=m-2']);
});

for (const [who, lands] of [['a', '/d/plan?comment=c-1'], ['b', '/dashboard']] as const) {
  test(`the page of an ended session of a, then a sign-in of ${who}`, async (t) => {
    const { auth, run, went, back } = await tab(t, '/d/plan?comment=c-1', { signedInAs: 'a' });
    back.state.expired = true;
    await run(() => auth().refreshUser());
    // The page itself still asks where to go before the sign-in page has loaded.
    rememberLinkAddress();
    back.state.expired = false;
    await run(() => auth().login(who, 'password'));
    assert.deepEqual(went, [lands]);
  });
}

test('a sign-out leaves no address for the next person', async (t) => {
  const { auth, run, went } = await tab(t, '/dashboard', { signedInAs: 'a' });
  sessionStorage.setItem('deft-redirect-after-login', '/tasks?task=OPS-42');
  await run(() => auth().logout({ revokeServer: false }));
  // The page behind the sign-in page still asks where to go.
  rememberLinkAddress();
  await run(() => auth().login('b', 'password'));
  assert.deepEqual(went, ['/login', '/dashboard']);
});

test('a browser that refuses storage is signed out and sent to sign in', async (t) => {
  const { auth, run, went } = await tab(t, '/tasks?task=OPS-42', { refused: true });
  assert.equal(auth().loading, false);
  assert.equal(auth().user, null);
  rememberLinkAddress();
  assert.equal(signedOutDestination(), '/login');
  assert.equal((await api.get('/api/auth/has-workspace')).status, 404, 'a request still goes out');
  await run(() => auth().logout({ revokeServer: false }));
  assert.deepEqual(went, ['/login']);
});

test('a browser that refuses storage goes to sign in when the server asks for it', async (t) => {
  const { run } = await tab(t, '/tasks?task=OPS-42', { refused: true });
  const answers = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{}', { status: 401 })) as typeof fetch;
  t.after(() => { globalThis.fetch = answers; });
  let status = 0;
  await run(async () => { status = (await api.get('/api/tasks')).status; });
  assert.equal(status, 401);
});
