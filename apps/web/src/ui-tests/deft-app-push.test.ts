// Notifications inside the Deft phone app: the settings card, sign-out and a changed device token, with a stand-in for
// the bridge the app adds (mobile/CONTRACT.md) and for the server's push routes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { act, createElement, Fragment, useEffect } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { openPage } from './appearance-dom';
import { settled, token } from './appearance-server';
import { BrowserNotificationSettings } from '@/components/browser-notification-settings';
import { IosInstallHint } from '@/components/ios-install-hint';
import { api } from '@/lib/api';
import { AuthProvider, useAuth } from '@/lib/auth-context';
import { keepAppPushCurrent } from '@/lib/deft-app';

type Row = { id: string; user: string; endpoint: string; endpoint_hash: string; device_name: string };
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const userOf = (init: RequestInit) => JSON.parse(Buffer.from(new Headers(init.headers).get('Authorization')!.split('.')[1]!, 'base64url').toString()).id as string;

/** The server's push routes, and enough of sign-in. */
function pushServer() {
  const rows: Row[] = [];
  const requests: string[] = [];
  const preferences = new Map<string, Record<string, unknown>>();
  const state = { delete: 'ok' as 'ok' | 'fail' | 'hang' | 'offline' | 'expired', subscribe: 'ok' as 'ok' | 'fail', configured: true };
  let made = 0;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetch = async (input: unknown, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input));
    const method = init.method ?? 'GET';
    const sent = init.body ? JSON.parse(String(init.body)) : {};
    if (pathname.startsWith('/api/push') || pathname === '/api/auth/logout' || pathname === '/api/auth/refresh') requests.push(`${method} ${pathname}`);
    if (pathname === '/api/auth/login') return reply(200, { accessToken: token(sent.email), refreshToken: token(sent.email) });
    if (pathname === '/api/auth/logout') return reply(200, { ok: true });
    if (pathname === '/api/auth/refresh') {
      const id = JSON.parse(Buffer.from(sent.refreshToken.split('.')[1], 'base64url').toString()).id;
      state.delete = 'ok';
      return reply(200, { accessToken: token(id), refreshToken: token(id) });
    }
    const user = userOf(init);
    if (pathname === '/api/auth/me') {
      if (method === 'PATCH') preferences.set(user, sent.notification_preferences);
      return reply(200, { user: { id: user, notification_preferences: preferences.get(user) ?? null }, org: { id: 'org' } });
    }
    if (pathname === '/api/push/status') {
      return reply(200, { configured: state.configured, public_key: state.configured ? 'BServerKey' : null, devices: rows.filter((row) => row.user === user) });
    }
    if (pathname === '/api/push/subscribe') {
      if (state.subscribe === 'fail') return reply(500, { error: 'Something broke', code: 'INTERNAL' });
      const existing = rows.find((row) => row.endpoint === sent.endpoint);
      if (existing && existing.user !== user) return reply(409, { error: 'belongs to another account', code: 'SUBSCRIPTION_CONFLICT' });
      const row = existing ?? { id: `device-${++made}`, user, endpoint: sent.endpoint, endpoint_hash: sha(sent.endpoint), device_name: sent.device_name };
      if (!existing) rows.push(row);
      return reply(201, { device: { id: row.id } });
    }
    if (pathname.startsWith('/api/push/') && method === 'DELETE') {
      if (state.delete === 'fail') return reply(500, { code: 'INTERNAL' });
      if (state.delete === 'expired') return reply(401, { code: 'UNAUTHORIZED' });
      if (state.delete === 'offline') throw new TypeError('offline');
      if (state.delete === 'hang') return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
      const at = rows.findIndex((row) => row.id === pathname.split('/').pop() && row.user === user);
      if (at < 0) return reply(404, { code: 'NOT_FOUND' });
      rows.splice(at, 1);
      return reply(200, { success: true });
    }
    return reply(404, { code: 'NOT_FOUND' });
  };
  return { rows, requests, state, fetch, preferences };
}

/** The app's side of the contract: one subscription, new keys and a new endpoint after each push.disable. */
function fakeApp(platform: 'ios' | 'android' = 'ios') {
  const calls: string[] = [];
  const keys: unknown[] = [];
  let made = 0;
  const next = () => ({ endpoint: `https://relay.example.test/v1/push/k1.${++made}`, keys: { p256dh: `BPhoneKey${made}`, auth: `auth${made}` } });
  const app = {
    version: 1 as const,
    platform,
    permission: 'prompt' as 'granted' | 'denied' | 'prompt',
    answer: 'granted' as 'granted' | 'denied',
    fail: null as null | { code: string; message: string },
    disableFails: false,
    subscription: null as null | ReturnType<typeof next>,
    calls, keys,
    async call(method: string, params?: { applicationServerKey?: string }) {
      calls.push(method);
      if (method === 'push.state') return { permission: app.permission, subscription: app.subscription };
      if (method === 'push.enable') {
        keys.push(params?.applicationServerKey);
        if (app.permission === 'prompt') app.permission = app.answer;
        if (app.permission === 'denied') throw { code: 'PERMISSION_DENIED', message: 'native text' };
        if (app.fail) throw app.fail;
        app.subscription ??= next();
        return { subscription: app.subscription };
      }
      if (method === 'push.disable') {
        if (app.disableFails) throw { code: 'PUSH_UNAVAILABLE', message: 'native text' };
        app.subscription = null;
        return {};
      }
      throw { code: 'UNKNOWN_METHOD', message: method };
    },
    endpoint: () => app.subscription?.endpoint,
    /** The apps drop the old subscription and wait for push.enable; the contract also allows a new one in push.state. */
    tokenChanged(ready = false) { app.subscription = ready ? next() : null; },
  };
  return app;
}

function setup(t: TestContext, app: ReturnType<typeof fakeApp> | null) {
  const page = openPage({ path: '/settings/profile' });
  const server = pushServer();
  const realFetch = globalThis.fetch;
  globalThis.fetch = server.fetch as typeof fetch;
  if (app) page.window.deftApp = app;
  const places: string[] = [];
  const router = { push: (to: string) => places.push(to), replace: (to: string) => places.push(to), refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
  let root: { unmount(): void } | null = null;
  // Each round lets React draw; it goes on until a round asks nothing of the server or the app.
  const run = async (work: () => unknown) => {
    await act(async () => { await work(); await settled(); });
    const asked = () => server.requests.length + (app?.calls.length ?? 0);
    for (let before = -1; before !== asked();) { before = asked(); await act(settled); }
  };
  const close = () => act(async () => { root?.unmount(); root = null; });
  const seen = { auth: null as unknown as ReturnType<typeof useAuth> };
  // The signed-in shell's part (app/(app)/layout.tsx) and the card.
  const Shell = () => {
    seen.auth = useAuth();
    const { user, org } = seen.auth;
    const account = user ? `${user.id}:${org?.id ?? ''}` : null;
    useEffect(() => keepAppPushCurrent(account), [account]);
    return user ? createElement(Fragment, { key: user.id }, createElement(BrowserNotificationSettings), createElement(IosInstallHint)) : null;
  };
  const open = async () => {
    const { createRoot } = await import('react-dom/client');
    const created = createRoot(page.window.document.body.appendChild(page.window.document.createElement('div')));
    root = created;
    await run(() => created.render(createElement(AppRouterContext.Provider, { value: router },
      createElement(PathnameContext.Provider, { value: '/settings/profile' }, createElement(AuthProvider, null, createElement(Shell))))));
  };
  t.after(async () => {
    await act(async () => { root?.unmount(); });
    await settled();
    api.clearTokens();
    globalThis.fetch = realFetch;
    page.close();
  });
  const signIn = (user: string) => run(() => seen.auth.login(user, 'pw'));
  const button = (label: string) => [...page.window.document.querySelectorAll('button')].find((node: HTMLElement) => (node.textContent?.trim() || node.getAttribute('aria-label')) === label) as HTMLButtonElement | undefined;
  const click = (label: string) => run(() => { assert.ok(button(label), `there is a "${label}" button`); button(label)!.click(); });
  const text = () => page.window.document.body.textContent as string;
  const start = async (user: string) => { api.setTokens(token(user), token(user)); await open(); };
  const changed = () => run(() => page.window.dispatchEvent(new page.window.Event('deft-app:push-changed')));
  return { close, page, server, places, seen, run, start, signIn, button, click, text, changed };
}

test('Enable: asks the app, saves its subscription under the phone\'s name, and shows this device', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  assert.match(f.text(), /Phone notifications/);
  assert.doesNotMatch(f.text(), /does not support|browser/i);
  await f.click('Enable');
  assert.deepEqual(app.keys, ['BServerKey']);
  assert.equal(f.server.rows.length, 1);
  assert.equal(f.server.rows[0]!.endpoint, app.subscription!.endpoint);
  assert.equal(f.server.rows[0]!.device_name, 'iPhone app');
  assert.match(f.text(), /Enabled/);
  assert.match(f.text(), /iPhone app/);
  assert.equal(f.button('Enable'), undefined);
});

test('an Android phone is named as one', async (t) => {
  const f = setup(t, fakeApp('android'));
  await f.start('ana');
  await f.click('Enable');
  assert.equal(f.server.rows[0]!.device_name, 'Android app');
});

test('a refused permission: nothing is saved, the card says where to allow it, and notices when it was', async (t) => {
  const app = fakeApp();
  app.answer = 'denied';
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  assert.equal(f.server.rows.length, 0);
  assert.match(f.text(), /off for Deft in this phone’s settings/);
  assert.doesNotMatch(f.text(), /native text/);
  assert.equal(f.button('Enable')!.disabled, true);
  app.permission = 'granted';
  await f.run(() => f.page.window.document.dispatchEvent(new f.page.window.Event('visibilitychange')));
  assert.equal(f.button('Enable')!.disabled, false);
});

test('the relay fails: the card says so and Enable works the next time', async (t) => {
  const app = fakeApp();
  app.fail = { code: 'RELAY_FAILED', message: 'native text' };
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  assert.equal(f.server.rows.length, 0);
  assert.match(f.text(), /Could not reach the notification service/);
  assert.equal(f.server.preferences.size, 0, 'alerts are not marked as on');
  app.fail = null;
  await f.click('Enable');
  assert.equal(f.server.rows.length, 1);
});

test('the server refuses the subscription: Enable starts over with new keys', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  f.server.state.subscribe = 'fail';
  await f.start('ana');
  await f.click('Enable');
  assert.match(f.text(), /Something broke/);
  const first = app.subscription!.endpoint;
  f.server.state.subscribe = 'ok';
  await f.click('Enable');
  assert.deepEqual(f.server.rows.map((row) => row.endpoint), [app.subscription!.endpoint]);
  assert.notEqual(app.subscription!.endpoint, first);
});

for (const ready of [false, true]) test(`a changed device token (${ready ? 'new subscription ready' : 'old subscription dropped'}) replaces this device's row, once, and only where notifications were turned on`, async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  app.permission = 'granted';
  app.tokenChanged(ready);
  await f.changed();
  assert.equal(f.server.rows.length, 0, 'never turned on here');
  await f.click('Enable');
  app.tokenChanged(ready);
  await f.changed();
  assert.deepEqual(f.server.rows.map((row) => row.endpoint), [app.subscription!.endpoint]);
  assert.match(f.text(), /Enabled/, 'the card follows');
  const saved = f.server.requests.length;
  await f.changed();
  assert.equal(f.server.requests.slice(saved).includes('POST /api/push/subscribe'), false);
});

test('a token that changed while Deft was closed is saved at the next start', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  await f.close();
  app.tokenChanged();
  await f.start('ana');
  assert.deepEqual(f.server.rows.map((row) => row.endpoint), [app.subscription!.endpoint]);
  assert.match(f.text(), /Enabled/, 'the card knows its own row at once');
});

test('Remove on this phone\'s own row also makes the app forget its keys; on another device\'s row it does not', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  f.server.rows.push({ id: 'desktop', user: 'ana', endpoint: 'https://push.example.test/1', endpoint_hash: 'other', device_name: 'Google Chrome' });
  f.server.preferences.set('ana', { push: { enabled: true } });
  await f.start('ana');
  await f.click('Remove device');
  assert.deepEqual(f.server.rows, []);
  assert.equal(app.calls.includes('push.disable'), false);
  await f.click('Enable');
  await f.click('Remove device');
  assert.deepEqual(f.server.rows, []);
  assert.equal(app.subscription, null);
  assert.ok(f.button('Enable'));
});

test('sign-out removes this device, then the app\'s keys, then ends the session', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  f.server.requests.length = 0;
  await f.run(() => f.seen.auth.logout());
  assert.deepEqual(f.server.requests, ['DELETE /api/push/device-1', 'POST /api/auth/logout']);
  assert.deepEqual(f.server.rows, []);
  assert.equal(app.subscription, null);
  assert.equal(f.places.at(-1), '/login');
});

test('sign-out with an access token that has run out renews it to remove the device', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  f.server.state.delete = 'expired';
  await f.run(() => f.seen.auth.logout());
  assert.deepEqual(f.server.rows, []);
  assert.equal(f.page.stored('deft-access-token'), null, 'the renewed session is not kept');
  assert.equal(f.server.requests.at(-1), 'POST /api/auth/logout');
});

for (const failure of ['fail', 'offline', 'hang'] as const) {
  test(`sign-out when the removal does not work (${failure}): signed out at once, keys forgotten, the row goes at the next sign-in`, async (t) => {
    const app = fakeApp();
    const f = setup(t, app);
    await f.start('ana');
    await f.click('Enable');
    f.server.state.delete = failure;
    let done!: Promise<void>;
    await f.run(() => { done = f.seen.auth.logout(); });
    assert.equal(f.places.at(-1), '/login', 'the page has left already');
    assert.equal(f.seen.auth.user, null);
    assert.equal(f.page.stored('deft-access-token'), null);
    await act(async () => { await done; });
    assert.equal(app.subscription, null, 'the app forgot its keys all the same');
    assert.equal(f.server.requests.at(-1), 'POST /api/auth/logout');
    assert.equal(f.server.rows.length, 1);
    f.server.state.delete = 'ok';
    await f.signIn('ana');
    assert.deepEqual(f.server.rows, []);
    assert.ok(f.button('Enable'));
  });
}

test('sign-out when the app does not answer still ends', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  app.call = () => new Promise(() => {});
  const started = Date.now();
  await act(async () => { await f.seen.auth.logout(); });
  assert.ok(Date.now() - started < 6000);
  assert.equal(f.server.requests.at(-1), 'POST /api/auth/logout');
  // The queue goes on once the app's own time is up.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); });
});

test('another person signs in on the same phone: new keys and endpoint, and nothing of the first person\'s', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  const [anas] = f.server.rows;
  // The worst sign-out: neither the server nor the app did its part.
  f.server.state.delete = 'offline';
  app.disableFails = true;
  await f.run(() => f.seen.auth.logout());
  assert.ok(app.subscription);
  f.server.state.delete = 'ok';
  app.disableFails = false;
  await f.signIn('ben');
  assert.equal(app.subscription, null, 'Ana\'s messages can no longer be read here');
  assert.equal(f.server.rows.some((row) => row.user === 'ben'), false, 'Ben has not turned anything on');
  await f.changed();
  assert.equal(f.server.rows.some((row) => row.user === 'ben'), false);
  await f.click('Enable');
  const bens = f.server.rows.find((row) => row.user === 'ben')!;
  assert.equal(bens.endpoint, app.endpoint());
  assert.notEqual(bens.endpoint, anas!.endpoint);
  assert.match(f.text(), /Enabled/);
});

test('a row the first person\'s sign-out left behind goes when they come back, also after someone else was here', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  f.server.state.delete = 'offline';
  await f.run(() => f.seen.auth.logout());
  f.server.state.delete = 'ok';
  await f.signIn('ben');
  await f.run(() => f.seen.auth.logout());
  assert.equal(f.server.rows.length, 1);
  await f.signIn('ana');
  assert.deepEqual(f.server.rows, []);
});

test('someone signing in while the last sign-out is still being tidied up keeps their own subscription', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  f.server.state.delete = 'hang';
  let done!: Promise<void>;
  await f.run(() => { done = f.seen.auth.logout(); });
  await f.signIn('ben');
  await f.click('Enable');
  await act(async () => { await done; await new Promise((resolve) => setTimeout(resolve, 200)); });
  const bens = f.server.rows.find((row) => row.user === 'ben');
  assert.ok(bens, 'saved once the sign-out was through');
  assert.equal(app.endpoint(), bens.endpoint);
});

for (const inApp of [false, true]) test(`the install hint is ${inApp ? 'not shown inside the app' : 'still shown in a browser'}`, async (t) => {
  const before = process.env.NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL;
  process.env.NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL = 'true';
  t.after(() => { if (before === undefined) delete process.env.NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL; else process.env.NEXT_PUBLIC_FEATURE_WEB_APP_INSTALL = before; });
  const userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent } });
  t.after(() => Object.defineProperty(globalThis, 'navigator', real));
  const f = setup(t, inApp ? fakeApp() : null);
  await f.start('ana');
  assert.match(f.text(), inApp ? /Phone notifications/ : /Browser notifications/);
  assert.equal(f.text().includes('Add Deft to your Home Screen'), !inApp);
});

for (const [name, bridge] of [['no bridge', undefined], ['a bridge of another version', { ...fakeApp(), version: 2 }]] as const) {
  test(`a normal browser (${name}) works as before`, async (t) => {
    const f = setup(t, null);
    if (bridge) f.page.window.deftApp = bridge;
    let asked = 0;
    let subscription: object | null = null;
    const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
    const registration = { pushManager: {
      getSubscription: async () => subscription,
      subscribe: async () => (subscription = { endpoint, toJSON: () => ({ endpoint, keys: { p256dh: 'BBrowser', auth: 'auth' } }) }),
    } };
    const notification = { permission: 'default', requestPermission: async () => { asked += 1; notification.permission = 'granted'; return 'granted'; } };
    const serviceWorker = { register: async () => registration, ready: Promise.resolve(registration), getRegistration: async () => registration };
    const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Chrome/131.0', serviceWorker } });
    Object.defineProperty(globalThis, 'Notification', { configurable: true, value: notification });
    Object.assign(f.page.window, { Notification: notification, PushManager: class {} });
    t.after(() => { Object.defineProperty(globalThis, 'navigator', real); Reflect.deleteProperty(globalThis, 'Notification'); });

    await f.start('ana');
    assert.match(f.text(), /Browser notifications/);
    await f.click('Enable');
    assert.equal(asked, 1);
    assert.deepEqual(f.server.rows.map((row) => [row.endpoint, row.device_name]), [[endpoint, 'Google Chrome']]);
    assert.match(f.text(), /Browser notifications enabled/);
    f.server.requests.length = 0;
    await f.changed();
    assert.deepEqual(f.server.requests, []);
    await f.run(() => f.seen.auth.logout());
    assert.deepEqual(f.server.requests, ['POST /api/auth/logout'], 'sign-out sends what it always sent');
    assert.equal(f.server.rows.length, 1);
    assert.equal(f.page.stored('deft-app-push'), null);
    if (bridge) assert.deepEqual(bridge.calls, []);
  });
}
