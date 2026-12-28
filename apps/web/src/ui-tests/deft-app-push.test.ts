// Notifications inside the Deft phone app: the settings card, sign-out and a changed device token, with a stand-in for
// the bridge the app adds (mobile/CONTRACT.md) and for the server's push routes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { act, createElement, Fragment, useEffect } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { openPage } from './appearance-dom';
import { settled } from './appearance-server';
import { BrowserNotificationSettings } from '@/components/browser-notification-settings';
import { IosInstallHint } from '@/components/ios-install-hint';
import { api, readStoredAccessToken } from '@/lib/api';
import { AuthProvider, useAuth } from '@/lib/auth-context';
import { appPushAccount, endAppSession, keepAppPushCurrent } from '@/lib/deft-app';

/** `expired`: Apple or Google ended its device token. */
type Row = { id: string; user: string; endpoint: string; endpoint_hash: string; device_name: string; expired?: boolean };
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
/** `ana` is Ana in the first workspace, `ana/two` the same person in another. */
const token = (who: string) => {
  const [id, org_id = 'org'] = who.split('/');
  return `h.${Buffer.from(JSON.stringify({ id, org_id, sid: `${who}-1` })).toString('base64url')}.s`;
};
const whoHas = (value: string) => {
  const { id, org_id } = JSON.parse(Buffer.from(value.split('.')[1]!, 'base64url').toString());
  return (org_id === 'org' ? id : `${id}/${org_id}`) as string;
};
/** Whose request it is; null without a session, as when a page asks again just after a sign-out. */
const userOf = (init: RequestInit) => {
  const value = new Headers(init.headers).get('Authorization');
  return value ? whoHas(value) : null;
};

/** The server's push routes, and enough of sign-in. */
function pushServer() {
  const rows: Row[] = [];
  const requests: string[] = [];
  const preferences = new Map<string, Record<string, unknown>>();
  const state = { delete: 'ok' as 'ok' | 'fail' | 'hang' | 'offline' | 'expired', subscribe: 'ok' as 'ok' | 'fail' | 'lost' | 'cut', configured: true,
    me: 200, meCode: null as null | string, refresh: 'ok' as 'ok' | 'refused', status: 'ok' as 'ok' | 'fail', holdStatus: null as null | Array<() => void>,
    holdSubscribe: null as null | Array<() => void> };
  let made = 0;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetch = async (input: unknown, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input));
    const method = init.method ?? 'GET';
    const sent = init.body ? JSON.parse(String(init.body)) : {};
    if (pathname.startsWith('/api/push') || pathname === '/api/auth/logout' || pathname === '/api/auth/refresh') requests.push(`${method} ${pathname}`);
    if (pathname === '/api/auth/login') return reply(200, { accessToken: token(sent.email), refreshToken: token(sent.email) });
    if (pathname === '/api/auth/logout') {
      const at = rows.findIndex((row) => row.endpoint_hash === sent.endpoint_hash && row.user === whoHas(sent.refreshToken));
      if (at >= 0) rows.splice(at, 1);
      return reply(200, { ok: true });
    }
    if (pathname === '/api/auth/refresh') {
      if (state.refresh === 'refused' || !sent.refreshToken) return reply(401, { code: 'INVALID_TOKEN' });
      const id = whoHas(sent.refreshToken);
      if (state.delete === 'expired') state.delete = 'ok';
      return reply(200, { accessToken: token(id), refreshToken: token(id) });
    }
    const user = userOf(init);
    if (!user) return reply(401, { code: 'INVALID_TOKEN' });
    if (pathname === '/api/auth/me') {
      if (state.me !== 200) return reply(state.me, { code: state.meCode ?? (state.me === 403 ? 'ORG_MEMBERSHIP_INACTIVE' : 'INVALID_TOKEN') });
      if (method === 'PATCH') preferences.set(user, sent.notification_preferences);
      const [id, org = 'org'] = user.split('/');
      return reply(200, { user: { id, notification_preferences: preferences.get(user) ?? null }, org: { id: org } });
    }
    if (pathname === '/api/push/status') {
      if (state.status === 'fail') return reply(500, { code: 'INTERNAL' });
      const own = rows.filter((row) => row.user === user);
      const answer = reply(200, { configured: state.configured, public_key: state.configured ? 'BServerKey' : null,
        devices: own.filter((row) => !row.expired).map(({ endpoint: _, ...row }) => row), expired: own.filter((row) => row.expired).map((row) => row.endpoint_hash) });
      if (state.holdStatus) await new Promise<void>((resolve) => state.holdStatus!.push(resolve));
      return answer;
    }
    if (pathname === '/api/push/test') return reply(200, { sent: 1 });
    if (pathname === '/api/push/subscribe') {
      if (state.holdSubscribe) await new Promise<void>((resolve) => state.holdSubscribe!.push(resolve));
      if (state.subscribe === 'fail') return reply(500, { error: 'Something broke', code: 'INTERNAL' });
      const existing = rows.find((row) => row.endpoint === sent.endpoint);
      if (existing && existing.user !== user) return reply(409, { error: 'belongs to another account', code: 'SUBSCRIPTION_CONFLICT' });
      // A renewal changes its own row, and only while that is there.
      const renewed = sent.renews ? existing ?? rows.find((row) => row.user === user && row.endpoint_hash === sent.renews) : undefined;
      if (sent.renews && !renewed) return reply(409, { error: 'This phone was removed on another device', code: 'DEVICE_REMOVED' });
      if (renewed) Object.assign(renewed, { endpoint: sent.endpoint, endpoint_hash: sha(sent.endpoint) });
      const row: Row = renewed ?? existing ?? { id: `device-${++made}`, user, endpoint: sent.endpoint, endpoint_hash: sha(sent.endpoint), device_name: sent.device_name };
      if (!rows.includes(row)) rows.push(row);
      row.expired = false;
      for (const endpoint of (sent.replaces ?? []) as string[]) {
        const at = rows.findIndex((one) => one.endpoint === endpoint);
        if (at >= 0) rows.splice(at, 1);
      }
      if (state.subscribe === 'cut') state.status = 'fail';
      if (state.subscribe !== 'ok') throw new TypeError('the answer never came');
      return reply(201, { device: { id: row.id } });
    }
    if (pathname.startsWith('/api/push/') && method === 'DELETE') {
      if (state.delete === 'fail') return reply(500, { code: 'INTERNAL' });
      if (state.delete === 'expired') return reply(401, { code: 'INVALID_TOKEN' });
      if (state.delete === 'offline') throw new TypeError('offline');
      if (state.delete === 'hang') return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
      const name = pathname.split('/').pop();
      const at = rows.findIndex((row) => (row.id === name || row.endpoint_hash === name) && row.user === user);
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
    /** The device token changed, and the app finds out when it is asked for a subscription. */
    stale: false,
    /** The app is slow to make a subscription. */
    enabling: null as null | Promise<void>,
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
        await app.enabling;
        if (app.stale) app.tokenChanged();
        app.stale = false;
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

function setup(t: TestContext, app: ReturnType<typeof fakeApp> | null, { oneCard = false } = {}) {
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
    const account = appPushAccount(user, org);
    useEffect(() => keepAppPushCurrent(account), [account]);
    // `oneCard`: the card stays on the screen while the person changes.
    if (oneCard) return createElement(BrowserNotificationSettings);
    return user ? createElement(Fragment, { key: account }, createElement(BrowserNotificationSettings), createElement(IosInstallHint)) : null;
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
  return { open, close, page, server, places, seen, run, start, signIn, button, click, text, changed };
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

test('sign-out makes the app forget its keys, then removes this device, then ends the session', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  const [{ endpoint_hash: hash }] = f.server.rows as [Row];
  const steps: string[] = f.server.requests;
  steps.length = 0;
  const answer = app.call;
  app.call = (method, params) => { steps.push(method); return answer(method, params); };
  await f.run(() => f.seen.auth.logout());
  assert.deepEqual(steps.slice(0, 3), ['push.disable', `DELETE /api/push/${hash}`, 'POST /api/auth/logout']);
  assert.equal(steps.filter((step) => step === 'push.disable').length, 1);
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

for (const waits of ['its own', 'an earlier one']) test(`sign-out while the server does not answer (${waits}): the app has already forgotten its keys`, async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  let done!: Promise<void>;
  const held: Array<() => void> = [];
  if (waits === 'an earlier one') {
    // A renewal that has the new keys and waits for the server.
    f.server.state.holdSubscribe = held;
    app.tokenChanged();
    await f.changed();
    assert.equal(held.length, 1);
    assert.ok(app.subscription);
  }
  f.server.state.delete = 'hang';
  await act(async () => { done = f.seen.auth.logout(); await settled(); });
  assert.equal(app.subscription, null);
  assert.equal(f.server.requests.includes('POST /api/auth/logout'), false, 'the requests are not through');
  f.server.state.holdSubscribe = null;
  const asked = f.server.requests.length;
  held.forEach((answer) => answer());
  await act(async () => { await done; });
  assert.equal(app.subscription, null);
  assert.equal(f.server.requests.slice(asked).includes('GET /api/push/status'), false, 'nothing is asked without a session');
});

test('an Enable still on its way when its person signs out makes no new keys', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  const answer = app.call;
  let go!: () => void;
  const held = new Promise<void>((resolve) => { go = resolve; });
  app.call = async (method, params) => { if (method === 'push.state') await held; return answer(method, params); };
  await f.click('Enable');
  let done!: Promise<void>;
  await act(async () => { done = f.seen.auth.logout(); await settled(); });
  go();
  await act(async () => { await done; });
  assert.deepEqual(app.keys, [], 'the app is not asked for a subscription');
  assert.equal(app.subscription, null);
  assert.deepEqual(f.server.rows, []);
});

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

const EXPIRED_PAGE = /\/login\?expired=1$/;
/** The three ways a session ends without Sign out, each as the page meets it. */
const ENDINGS: Record<string, (f: ReturnType<typeof setup>) => Promise<void>> = {
  'the refresh is refused': async (f) => {
    f.server.state.me = 401;
    f.server.state.refresh = 'refused';
    await f.run(() => f.seen.auth.refreshUser());
    assert.match(f.page.window.location.href, EXPIRED_PAGE);
  },
  'the identity check says 401': async (f) => { f.server.state.me = 401; await f.run(() => f.seen.auth.refreshUser()); },
  'the identity check says 403': async (f) => { f.server.state.me = 403; await f.run(() => f.seen.auth.refreshUser()); },
  'another tab signed out': async (f) => {
    await f.run(() => f.page.otherTab('deft-refresh-token', null));
    assert.equal(f.places.at(-1), '/login');
  },
};
for (const [how, end] of Object.entries(ENDINGS)) {
  test(`a session that ends without Sign out (${how}): the app forgets its keys, and the same account gets its notifications back`, async (t) => {
    const app = fakeApp();
    const f = setup(t, app);
    await f.start('ana');
    await f.click('Enable');
    const before = app.endpoint();
    await end(f);
    assert.equal(f.seen.auth.user, null);
    assert.equal(app.subscription, null, 'nothing can be read here any more');
    assert.equal(app.calls.at(-1), 'push.disable');
    Object.assign(f.server.state, { me: 200, refresh: 'ok' });
    await f.signIn('ana');
    assert.deepEqual(f.server.rows.map((row) => row.endpoint), [app.endpoint()], 'one row, for the new keys');
    assert.notEqual(app.endpoint(), before);
    assert.match(f.text(), /Enabled/);
  });
}

for (const status of [401, 403]) {
  test(`the sign-in check refused with ${status} by something in between: the app keeps its keys, and the notifications go on`, async (t) => {
    const app = fakeApp();
    const f = setup(t, app);
    await f.start('ana');
    await f.click('Enable');
    const before = app.endpoint(), asked = app.calls.filter((call) => call === 'push.disable').length;
    Object.assign(f.server.state, { me: status, meCode: 'BLOCKED' });
    await f.run(() => f.seen.auth.refreshUser());
    assert.equal(f.seen.auth.user?.id, undefined);
    assert.equal(app.calls.filter((call) => call === 'push.disable').length, asked);
    assert.equal(app.endpoint(), before);
    f.server.state.me = 200;
    await f.run(() => f.seen.auth.refreshUser());
    assert.equal(f.seen.auth.user?.id, 'ana');
    assert.deepEqual(f.server.rows.map((row) => row.endpoint), [before]);
    assert.match(f.text(), /Enabled/);
  });
}

test('an app that does not answer holds the way to the sign-in page up for a second at most', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  Object.assign(f.server.state, { me: 401, refresh: 'refused' });
  const answer = app.call;
  const held: Array<() => void> = [];
  app.call = async (method, params) => {
    if (method === 'push.disable') await new Promise<void>((resolve) => { held.push(resolve); });
    return answer(method, params);
  };
  const started = Date.now();
  await act(async () => { await f.seen.auth.refreshUser(); });
  const took = Date.now() - started;
  assert.match(f.page.window.location.href, EXPIRED_PAGE);
  assert.ok(took > 500 && took < 1700, `${took} ms`);
  // Whoever comes next waits for these.
  app.call = answer;
  await f.run(() => held.forEach((resolve) => resolve()));
});

test('in a browser the way to the sign-in page waits for nothing', async (t) => {
  const f = setup(t, null);
  await f.start('ana');
  Object.assign(f.server.state, { me: 401, refresh: 'refused' });
  await f.run(() => f.seen.auth.refreshUser());
  assert.match(f.page.window.location.href, EXPIRED_PAGE);
});

test('two sessions end and the app answers the first last: the next person waits for both', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  const answer = app.call;
  let asked = 0;
  let answerFirst = () => {};
  app.call = async (method, params) => {
    if (method === 'push.disable' && ++asked === 1) await new Promise<void>((resolve) => { answerFirst = resolve; });
    return answer(method, params);
  };
  await ENDINGS['another tab signed out']!(f);
  await f.run(() => { void endAppSession(); });
  await f.signIn('ana');
  assert.equal(app.subscription, null, 'no new keys while an old request to forget them is still open');
  await f.run(() => answerFirst());
  assert.ok(app.subscription);
  assert.deepEqual(f.server.rows.map((row) => row.endpoint), [app.endpoint()]);
});

test('Sign out while Deft cannot say who is signed in still removes this phone', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  await f.close();
  f.server.state.me = 500;
  await f.open();
  assert.equal(f.seen.auth.user, null);
  await f.run(() => f.seen.auth.logout());
  assert.deepEqual(f.server.rows, []);
  assert.equal(app.subscription, null);
  f.server.state.me = 200;
  await f.signIn('ana');
  assert.equal(app.subscription, null, 'an explicit Sign out keeps them off');
});

test('leaving a page with nobody signed in does not count as the last person\'s Sign out', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  await ENDINGS['the refresh is refused']!(f);
  Object.assign(f.server.state, { me: 200, refresh: 'ok' });
  // As an invitation does before it sets up a second step.
  await f.run(() => f.seen.auth.logout({ revokeServer: false, destination: '/two-step-setup' }));
  await f.signIn('ana');
  assert.deepEqual(f.server.rows.map((row) => [row.user, row.endpoint]), [['ana', app.endpoint()]]);
});

test('a phone that starts signed out has no keys left, whatever happened before', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  await f.close();
  api.clearTokens();
  await f.open();
  assert.equal(app.subscription, null);
});

test('notifications do not come back when the permission was taken away meanwhile, nor after an explicit Sign out', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  await ENDINGS['another tab signed out']!(f);
  app.permission = 'denied';
  await f.signIn('ana');
  assert.equal(app.subscription, null);
  app.permission = 'granted';
  await f.click('Enable');
  await f.run(() => f.seen.auth.logout());
  await f.signIn('ana');
  assert.equal(app.subscription, null);
  assert.deepEqual(f.server.rows, []);
  assert.ok(f.button('Enable'));
});

test('a session ended without Sign out is still remembered after somebody else was here without turning anything on', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  await ENDINGS['another tab signed out']!(f);
  await f.signIn('ben');
  assert.equal(app.subscription, null);
  await f.run(() => f.seen.auth.logout());
  await f.signIn('ana');
  assert.deepEqual(f.server.rows.map((row) => [row.user, row.endpoint]), [['ana', app.endpoint()]]);
});

test('the page no longer knows whose subscription the app has: the server says whether it is this account\'s', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  assert.equal(f.server.requests.filter((request) => request === 'GET /api/push/status').length, 2, 'the card\'s own two; none for the missing name');
  await f.click('Enable');
  const known = f.page.stored('deft-app-push');
  const forget = async () => { await f.close(); f.page.otherTab('deft-app-push', null); };
  // The shell alone, without the card.
  const start = async () => { let stop: (() => void) | undefined; await f.run(() => { stop = keepAppPushCurrent('ana:org'); }); stop!(); };

  await forget();
  await start();
  assert.equal(f.page.stored('deft-app-push'), known, 'listed: remembered again');
  assert.ok(app.subscription);

  await forget();
  f.server.state.status = 'fail';
  await start();
  assert.ok(app.subscription, 'no answer: nothing is dropped');
  assert.equal(f.page.stored('deft-app-push'), null);

  f.server.state.status = 'ok';
  f.server.rows.length = 0;
  await start();
  assert.equal(app.subscription, null, 'not listed: dropped');

  f.server.requests.length = 0;
  await start();
  assert.deepEqual(f.server.requests, [], 'no subscription: the server is not asked');
});

for (const next of ['ben', 'ana/two']) test(`a row a sign-out left behind goes as soon as ${next} turns notifications on here`, async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  f.server.state.delete = 'offline';
  await act(async () => { await f.seen.auth.logout(); });
  f.server.state.delete = 'ok';
  await f.signIn(next);
  assert.deepEqual(f.server.rows.map((row) => row.user), ['ana']);
  await f.click('Enable');
  assert.deepEqual(f.server.rows.map((row) => row.user), [next], 'or this phone would still be sent what is for Ana');
  assert.equal(f.page.stored('deft-app-push-remove'), null, 'and nothing of hers is kept here');
  await f.run(() => f.seen.auth.logout());
  assert.deepEqual(f.server.rows, []);
  await f.signIn('ana');
  assert.equal(f.page.stored('deft-app-push-remove'), null, 'nothing is left to remove');
  assert.equal(app.subscription, null);
});

test('the row of a session that ended without Sign out goes when the next person turns notifications on here', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  await ENDINGS['another tab signed out']!(f);
  await f.signIn('ben');
  assert.deepEqual(f.server.rows.map((row) => row.user), ['ana'], 'kept for her as long as nobody else wants any');
  await f.click('Enable');
  assert.deepEqual(f.server.rows.map((row) => row.user), ['ben']);
});

for (const next of [null, 'ben']) test(`an Enable answered only after its person signed out changes nothing for ${next ?? 'the sign-in page'}`, async (t) => {
  const app = fakeApp();
  const f = setup(t, app, { oneCard: true });
  await f.start('ana');
  const held: Array<() => void> = f.server.state.holdSubscribe = [];
  await f.click('Enable');
  assert.equal(held.length, 1);
  let done!: Promise<void>;
  await f.run(() => { done = f.seen.auth.logout(); });
  if (next) await f.signIn(next);
  f.server.state.holdSubscribe = null;
  await f.run(() => held[0]!());
  await act(async () => { await done; });
  assert.deepEqual([...f.server.preferences], [], 'nobody\'s settings were saved');
  assert.deepEqual(f.server.rows, [], 'the row that was made late is removed again');
  assert.equal(app.subscription, null);
  assert.equal(EXPIRED_PAGE.test(f.page.window.location.href), false);
  assert.doesNotMatch(f.text(), /signed out|Notifications enabled/);
});

test('a Sign out counts at once: the page may close while a renewal is still on its way', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  const old = app.endpoint();
  app.tokenChanged();
  const held: Array<() => void> = f.server.state.holdSubscribe = [];
  await f.changed();
  assert.equal(held.length, 1);
  const renewed = app.endpoint();
  let done!: Promise<void>;
  await f.run(() => { done = f.seen.auth.logout(); });
  assert.equal(f.page.stored('deft-app-push'), null, 'nothing would turn them on again');
  assert.deepEqual(JSON.parse(f.page.stored('deft-app-push-remove')!), [renewed, old].map((endpoint) => ({ account: 'ana:org', endpoint, hash: sha(endpoint!) })));
  f.server.state.holdSubscribe = null;
  await f.run(() => held[0]!());
  await act(async () => { await done; });
  assert.deepEqual(f.server.rows, [], 'the old row and the renewed one');
  await f.signIn('ana');
  assert.equal(app.subscription, null);
  assert.ok(f.button('Enable'));
});

test('what names this phone\'s row to the server is sent while no renewal can change it, and never waits for one that hangs', async (t) => {
  const { withThisAppPush } = await import('@/lib/deft-app');
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  const before = app.endpoint()!;
  const named: unknown[] = [];
  let end!: () => void;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const answer = withThisAppPush(app, 'ana:org', async (push) => { named.push(push); await ended; return 'done'; });
  app.tokenChanged();
  await f.changed();
  assert.deepEqual([...named], [sha(before)]);
  assert.deepEqual(f.server.rows.map((row) => row.endpoint), [before], 'the renewal waits');
  await f.run(end);
  assert.equal(await answer, 'done');
  assert.deepEqual(f.server.rows.map((row) => row.endpoint), [app.endpoint()], 'and comes after it');

  const held: Array<() => void> = [];
  f.server.state.holdSubscribe = held;
  app.tokenChanged();
  await f.changed();
  assert.equal(held.length, 1, 'the server does not answer');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = withThisAppPush(app, 'ana:org', async (push) => { named.push(push); return 'done'; });
  t.mock.timers.tick(10_000);
  t.mock.timers.reset();
  assert.equal(await late, 'done');
  f.server.state.holdSubscribe = null;
  await f.run(() => held.forEach((resolve) => resolve()));
  assert.deepEqual(named, [sha(before), undefined], 'sent once, without the hash: every row stays');
});

test('a call rings by the phone\'s own alert only where the server sends one here, as it is when the call comes', async (t) => {
  const { appPushRings } = await import('@/lib/deft-app');
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  assert.equal(await appPushRings('ana:org'), false, 'not turned on here');
  await f.click('Enable');
  assert.equal(await appPushRings('ana:org'), true);
  assert.equal(await appPushRings('ana:two'), false, 'another workspace');
  assert.equal(await appPushRings('ben:org'), false);
  app.permission = 'denied';
  assert.equal(await appPushRings('ana:org'), false, 'turned off in the phone\'s settings');
  app.permission = 'granted';

  // On another device, while the page here stays open.
  const wants = (push: object) => f.server.preferences.set('ana', { push });
  wants({ enabled: true, chat: false });
  assert.equal(await appPushRings('ana:org'), false);
  wants({ enabled: true });
  assert.equal(await appPushRings('ana:org'), true, 'chat alerts are on until somebody turns them off');
  wants({ enabled: false, chat: true });
  assert.equal(await appPushRings('ana:org'), false);
  wants({ enabled: true, chat: true });
  assert.equal(await appPushRings('ana:org'), true);
  f.server.rows[0]!.expired = true;
  assert.equal(await appPushRings('ana:org'), false, 'the server has given its address up');
  f.server.rows[0]!.expired = false;
  f.server.state.status = 'fail';
  assert.equal(await appPushRings('ana:org'), false, 'the server does not say');
  f.server.state.status = 'ok';
  const call = app.call;
  for (const silent of ['the server', 'the app']) {
    const held: Array<() => void> = [];
    if (silent === 'the server') f.server.state.holdStatus = held;
    else app.call = async (method, params) => { await new Promise<void>((resolve) => { held.push(resolve); }); return call(method, params); };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const late = assert.rejects(appPushRings('ana:org'), /did not answer/, `${silent} takes too long`);
    while (!held.length) await new Promise((resolve) => { setImmediate(resolve); });
    t.mock.timers.tick(3_000);
    t.mock.timers.reset();
    await late;
    f.server.state.holdStatus = null;
    app.call = call;
    held.forEach((resolve) => resolve());
  }
  f.server.rows.length = 0;
  assert.equal(await appPushRings('ana:org'), false, 'removed');
});

for (const how of ['its turn comes', 'the wait is over']) test(`what one person asked for is not sent as the next one: ${how}`, async (t) => {
  const { withThisAppPush } = await import('@/lib/deft-app');
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  const held: Array<() => void> = f.server.state.holdSubscribe = [];
  app.tokenChanged();
  await f.changed();
  assert.equal(held.length, 1, 'a renewal is on its way');
  if (how === 'the wait is over') t.mock.timers.enable({ apis: ['setTimeout'] });
  const sentAs: Array<string | null> = [];
  const answer = withThisAppPush(app, 'ana:org', async () => { sentAs.push(readStoredAccessToken()); return 'done'; });
  api.clearTokens();
  api.setTokens(token('ben'), token('ben'));
  if (how === 'the wait is over') {
    t.mock.timers.tick(10_000);
    t.mock.timers.reset();
  }
  f.server.state.holdSubscribe = null;
  await f.run(() => held.forEach((resolve) => resolve()));
  assert.equal(await answer, null);
  assert.deepEqual(sentAs, []);
});

test('Remove while this phone\'s subscription is being renewed also removes the new row', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  app.tokenChanged();
  const held: Array<() => void> = f.server.state.holdSubscribe = [];
  await f.changed();
  assert.equal(held.length, 1);
  await f.click('Remove device');
  f.server.state.holdSubscribe = null;
  await f.run(() => held[0]!());
  assert.deepEqual(f.server.rows, []);
  assert.equal(app.subscription, null);
  assert.equal(f.page.stored('deft-app-push'), null);
  assert.ok(f.button('Enable'));
});

test('a phone removed on another device stays off, also with a new token and a new session', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  const again = async () => { await f.close(); await f.open(); };
  f.server.rows.length = 0;
  f.server.state.status = 'fail';
  await again();
  assert.ok(app.subscription, 'no answer: nothing is known');
  f.server.state.status = 'ok';
  await again();
  assert.equal(app.subscription, null);
  assert.ok(f.button('Enable'));
  app.tokenChanged();
  await f.changed();
  await ENDINGS['another tab signed out']!(f);
  await f.signIn('ana');
  assert.equal(app.subscription, null);
  assert.deepEqual(f.server.rows, []);
});

test('a phone removed on another device while its session here had ended stays off after the next sign-in', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  await ENDINGS['another tab signed out']!(f);
  f.server.rows.length = 0;
  f.server.requests.length = 0;
  await f.signIn('ana');
  assert.equal(app.subscription, null);
  assert.equal(f.server.requests.includes('POST /api/push/subscribe'), false);
  assert.deepEqual(f.server.rows, []);
  assert.ok(f.button('Enable'));
});

for (const knows of ['before the page starts', 'when the page asks', 'only after it']) test(`a device token that ended while Deft was closed, and the app hears of it ${knows}: this phone is registered again`, async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  await f.close();
  const old = app.endpoint();
  f.server.rows[0]!.expired = true;
  if (knows === 'before the page starts') app.tokenChanged();
  app.stale = knows === 'when the page asks';
  await f.open();
  if (knows === 'only after it') {
    assert.equal(app.endpoint(), old, 'an ended token is not a removal');
    app.tokenChanged();
    await f.changed();
  }
  assert.notEqual(app.endpoint(), old);
  assert.deepEqual(f.server.rows.map((row) => [row.endpoint, row.expired]), [[app.endpoint(), false]], 'and the old row is gone');
  assert.match(f.text(), /Enabled/);
});

test('the server gave a phone up, and its device token is still the same: it is used again', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  await f.close();
  const old = app.endpoint();
  // As after a fault of the relay that is over: Apple or Google gives the same token, so the app the same subscription.
  f.server.rows[0]!.expired = true;
  await f.open();
  assert.deepEqual(f.server.rows.map((row) => [row.id, row.endpoint, row.expired]), [['device-1', old, false]]);
  assert.equal(app.endpoint(), old);
  assert.match(f.text(), /Enabled/);
  f.server.requests.length = 0;
  await f.close();
  await f.open();
  assert.equal(f.server.requests.includes('POST /api/push/subscribe'), false, 'once is enough');
});

for (const when of ['while the app makes it', 'while it is on its way to the server']) test(`a phone removed on another device during its renewal (${when}) stays removed`, async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  const held: Array<() => void> = [];
  if (when === 'while the app makes it') app.enabling = new Promise<void>((resolve) => { held.push(resolve); });
  else f.server.state.holdSubscribe = held;
  await f.close();
  app.tokenChanged();
  // The shell alone, as on every page without the card.
  let stop!: (() => void) | undefined;
  await f.run(() => { stop = keepAppPushCurrent('ana:org'); });
  assert.equal(held.length, 1);
  f.server.rows.length = 0;
  f.server.state.holdSubscribe = null;
  await f.run(() => held[0]!());
  stop!();
  assert.deepEqual(f.server.rows, []);
  assert.equal(app.endpoint(), undefined, 'nothing can be read here any more');
  assert.equal(f.page.stored('deft-app-push'), null);
  assert.equal(f.page.stored('deft-app-push-remove'), null);
  await f.open();
  assert.deepEqual(f.server.rows, []);
  assert.ok(f.button('Enable'));
  await f.click('Enable');
  assert.deepEqual(f.server.rows.map((row: Row) => row.endpoint), [app.endpoint()], 'its person can turn it on again');
});

for (const removed of [true, false]) for (const session of ['the same session', 'a new sign-in']) test(`a renewal whose answer never came, then ${removed ? 'a removal on another device' : 'nothing'} (${session}): the phone is ${removed ? 'off' : 'on'}`, async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  app.tokenChanged();
  f.server.state.subscribe = 'cut';
  await f.changed();
  Object.assign(f.server.state, { subscribe: 'ok', status: 'ok' });
  assert.deepEqual(f.server.rows.map((row) => [row.id, row.endpoint]), [['device-1', app.endpoint()]], 'saved in the place of the old one');
  if (removed) f.server.rows.length = 0;
  if (session === 'a new sign-in') {
    await ENDINGS['another tab signed out']!(f);
    assert.equal(app.subscription, null);
    await f.signIn('ana');
  } else {
    await f.close();
    await f.open();
  }
  assert.deepEqual(f.server.rows.map((row) => row.endpoint), removed ? [] : [app.endpoint()]);
  assert.equal(app.subscription === null, removed);
  assert.equal(f.page.stored('deft-app-push-remove'), null);
  assert.equal(Boolean(f.button('Enable')), removed);
});

test('a renewal whose answer never came is kept while the server does not say which rows it has', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  app.tokenChanged();
  f.server.state.subscribe = 'cut';
  await f.changed();
  f.server.state.subscribe = 'ok';
  await ENDINGS['another tab signed out']!(f);
  await f.signIn('ana');
  assert.equal(app.subscription, null);
  assert.deepEqual(f.server.rows.map((row) => row.id), ['device-1'], 'removing works, but this may be the phone\'s own row');
  f.server.state.status = 'ok';
  await f.changed();
  assert.deepEqual(f.server.rows.map((row) => [row.id, row.endpoint]), [['device-1', app.endpoint()]]);
  assert.equal(f.page.stored('deft-app-push-remove'), null);
});

test('the same subscription saved again without an answer: the next look at the server settles it', async (t) => {
  const { refreshAppPush, thisAppPush } = await import('@/lib/deft-app');
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  // On another page than the card's, which would ask by itself.
  await f.close();
  f.server.rows[0]!.expired = true;
  f.server.state.subscribe = 'lost';
  await assert.rejects(refreshAppPush(app, 'ana:org'), /never came/);
  assert.equal(f.server.rows[0]!.expired, false, 'saved');
  assert.equal(await thisAppPush(app, 'ana:org'), undefined, 'not known yet');
  f.server.state.subscribe = 'ok';
  await refreshAppPush(app, 'ana:org');
  assert.equal(await thisAppPush(app, 'ana:org'), sha(app.endpoint()!));
  assert.equal(f.page.stored('deft-app-push-remove'), null);
  assert.equal(f.server.rows.length, 1);
});

test('Remove on this phone\'s row before the card knows that it is this phone\'s: notifications stay off', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  f.server.preferences.set('ana', { push: { enabled: true } });
  await f.start('ana');
  await f.click('Enable');
  await f.close();
  const answer = app.call;
  const held: Array<() => void> = [];
  app.call = async (method, params) => { if (method === 'push.state') await new Promise<void>((resolve) => { held.push(resolve); }); return answer(method, params); };
  await f.open();
  assert.equal(f.button('Remove device'), undefined, 'the list waits for the app');
  // The app fails: the list is there, and nothing says which row is this phone's.
  app.call = async (method, params) => { if (method === 'push.state') throw { code: 'PUSH_UNAVAILABLE', message: 'native text' }; return answer(method, params); };
  await f.close();
  held.forEach((resolve) => resolve());
  await f.open();
  await f.click('Remove device');
  assert.deepEqual(f.server.rows, []);
  assert.equal(app.subscription, null, 'the app forgot its keys');
  app.call = answer;
  await f.changed();
  assert.deepEqual(f.server.rows, [], 'and does not come back');
});

for (const [first, then] of [[true, 'sign-out'], [true, 'a new start'], [false, 'sign-out'], [false, 'a new start'], [false, 'Remove']] as const) test(`${first ? 'an Enable' : 'a renewal'} the server saved and whose answer never came, then ${then}`, async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  f.server.rows.push({ id: 'desktop', user: 'ana', endpoint: 'https://push.example.test/1', endpoint_hash: 'other', device_name: 'Google Chrome' });
  f.server.preferences.set('ana', { push: { enabled: true } });
  await f.start('ana');
  if (!first) {
    await f.click('Enable');
    app.tokenChanged();
  }
  // Saved, and from then on the server cannot be reached.
  f.server.state.subscribe = 'cut';
  await (first ? f.click('Enable') : f.changed());
  f.server.state.subscribe = 'ok';
  const phones = () => f.server.rows.filter((row) => row.id !== 'desktop').map((row) => row.endpoint);
  assert.ok(phones().includes(app.endpoint()!));
  if (then === 'sign-out') {
    await f.run(() => f.seen.auth.logout());
    assert.deepEqual(phones(), []);
    assert.equal(f.page.stored('deft-app-push-remove'), null);
    return;
  }
  await f.changed();
  assert.ok(phones().includes(app.endpoint()!), 'not removed while the app has it');
  f.server.state.status = 'ok';
  if (then === 'Remove') {
    const { removeAppDevice } = await import('@/lib/deft-app');
    await f.run(() => removeAppDevice(app, 'ana:org', 'device-1'));
    assert.deepEqual(phones(), []);
    assert.equal(app.subscription, null);
    return;
  }
  await f.close();
  await f.open();
  assert.deepEqual(phones(), [app.endpoint()], 'one row, for what the app has');
  assert.equal(f.page.stored('deft-app-push-remove'), null);
  assert.match(f.text(), /Enabled/);
});

for (const next of ['ben', 'cy']) test(`a subscription whose answer never came is ${next === 'ben' ? 'known again at the next start' : 'dropped for the next person'}, also after somebody else was here`, async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  await ENDINGS['another tab signed out']!(f);
  await f.signIn('ben');
  f.server.state.subscribe = 'lost';
  await f.click('Enable');
  f.server.state.subscribe = 'ok';
  assert.deepEqual(f.server.rows.map((row) => row.user), ['ben']);
  if (next === 'ben') {
    await f.close();
    await f.open();
    assert.ok(app.subscription);
    await f.run(() => f.seen.auth.logout());
    assert.deepEqual(f.server.rows, [], 'known, so the sign-out removes it');
    return;
  }
  // The app did not hear of the end of Ben's session.
  app.disableFails = true;
  await ENDINGS['another tab signed out']!(f);
  app.disableFails = false;
  assert.ok(app.subscription);
  await f.signIn(next);
  assert.equal(app.subscription, null, 'Ben\'s messages can no longer be read here');
});

test('the rows still to be removed are kept up to ten, the newest ones', async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  f.server.state.subscribe = 'fail';
  const made: unknown[] = [];
  for (let i = 0; i < 12; i += 1) {
    await f.click('Enable');
    made.push(app.endpoint());
  }
  assert.equal(new Set(made).size, 12);
  const kept = JSON.parse(f.page.stored('deft-app-push-remove')!) as Array<{ endpoint: string }>;
  assert.deepEqual(kept.map((row) => row.endpoint), made.slice(2));
});

test('the card loads again when the account changes under it, and an older answer does not come over a newer one', async (t) => {
  const app = fakeApp();
  const f = setup(t, app, { oneCard: true });
  for (const user of ['ana', 'ben']) {
    f.server.rows.push({ id: `${user}s-desktop`, user, endpoint: `https://push.example.test/${user}`, endpoint_hash: user, device_name: `${user}'s desktop` });
    f.server.preferences.set(user, { push: { enabled: true } });
  }
  await f.start('ana');
  assert.match(f.text(), /ana's desktop/);
  await f.signIn('ben');
  assert.match(f.text(), /ben's desktop/);
  assert.doesNotMatch(f.text(), /ana's desktop/);

  const held: Array<() => void> = f.server.state.holdStatus = [];
  const look = () => f.run(() => f.page.window.document.dispatchEvent(new f.page.window.Event('visibilitychange')));
  await look();
  f.server.rows.find((row) => row.user === 'ben')!.device_name = "ben's laptop";
  await look();
  assert.equal(held.length, 2);
  await f.run(() => held[1]!());
  assert.match(f.text(), /ben's laptop/);
  await f.run(() => held[0]!());
  assert.match(f.text(), /ben's laptop/);
});

for (const kind of ['a changed token', 'a new sign-in']) test(`this phone does not look unregistered while its subscription is renewed (${kind})`, async (t) => {
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  let made!: () => void;
  app.enabling = new Promise<void>((resolve) => { made = resolve; });
  const looksEnabled = (when: string) => {
    assert.match(f.text(), /Enabled/, when);
    assert.equal(f.button('Enable'), undefined, when);
  };
  if (kind === 'a changed token') {
    app.tokenChanged();
    await f.changed();
    await f.run(() => f.page.window.document.dispatchEvent(new f.page.window.Event('visibilitychange')));
  } else {
    await ENDINGS['another tab signed out']!(f);
    app.tokenChanged();
    await f.signIn('ana');
  }
  looksEnabled('while the app is still at it');
  const held: Array<() => void> = f.server.state.holdStatus = [];
  await f.run(() => made());
  assert.ok(held.length > 0);
  looksEnabled('saved, and the new list of devices not here yet');
  f.server.state.holdStatus = null;
  await f.run(() => held.forEach((answer) => answer()));
  looksEnabled('at the end');
  assert.deepEqual(f.server.rows.map((row) => row.endpoint), [app.endpoint()]);
});

test('with the permission refused the card still says how other things went, and an error is told apart by more than its words', async (t) => {
  const app = fakeApp();
  app.answer = 'denied';
  const f = setup(t, app);
  f.server.rows.push({ id: 'desktop', user: 'ana', endpoint: 'https://push.example.test/1', endpoint_hash: 'other', device_name: 'Google Chrome' });
  f.server.preferences.set('ana', { push: { enabled: true } });
  await f.start('ana');
  const said = (role: string) => [...f.page.window.document.querySelectorAll(`p[role="${role}"]`)].map((node: any) => [node.textContent, node.style.color]);
  await f.click('Enable');
  assert.deepEqual([...said('alert'), ...said('status')], [], 'the refusal is said once, by its own line');
  assert.match(f.text(), /off for Deft in this phone’s settings/);
  await f.click('Send test');
  assert.deepEqual(said('status'), [['Test notification sent', 'var(--on-surface-variant)']]);
  await f.click('Tasks');
  assert.deepEqual(said('status'), [['Preferences saved', 'var(--on-surface-variant)']]);
  app.permission = 'granted';
  await f.run(() => f.page.window.document.dispatchEvent(new f.page.window.Event('visibilitychange')));
  f.server.state.subscribe = 'fail';
  await f.click('Enable');
  assert.deepEqual(said('alert'), [['Something broke', 'var(--danger)']], 'no word in it says that it is an error');
  assert.deepEqual(said('status'), []);
  const icon = f.page.window.document.querySelector('button[aria-label="Remove device"]').parentElement.querySelector('svg');
  assert.equal(icon.getAttribute('aria-hidden'), 'true');
  assert.ok(icon.classList.contains('shrink-0'));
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
      subscribe: async () => (subscription = { endpoint, toJSON: () => ({ endpoint, keys: { p256dh: 'BBrowser', auth: 'auth' } }),
        unsubscribe: async () => { subscription = null; return true; } }),
    }, getNotifications: async () => [] };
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
    assert.deepEqual(f.server.requests, ['POST /api/auth/logout'], 'sign-out needs one request');
    assert.deepEqual([f.server.rows, subscription], [[], null], 'and ends the notifications of this browser');
    assert.equal(f.page.stored('deft-app-push'), null);
    if (bridge) assert.deepEqual(bridge.calls, []);
  });
}

test('setting up an authenticator in the phone app names this phone, so its notifications go on', async (t) => {
  const { twoStepApi } = await import('@/lib/two-step');
  const app = fakeApp();
  const f = setup(t, app);
  await f.start('ana');
  await f.click('Enable');
  const sent: unknown[] = [];
  const answer = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).includes('/enrol/')) return answer(input, init);
    sent.push(JSON.parse(String(init!.body)).this_browser_push);
    return Response.json({});
  }) as typeof fetch;
  await twoStepApi.startEnrolment({ current_password: 'pw' });
  await twoStepApi.confirmEnrolment('123456');
  // Before anybody is signed in there is nothing to keep.
  await twoStepApi.confirmEnrolment('123456', 'enrol-token');
  assert.deepEqual(sent, [sha(app.endpoint()!), sha(app.endpoint()!), undefined]);
});
