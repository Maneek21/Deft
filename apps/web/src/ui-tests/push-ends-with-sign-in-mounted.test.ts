import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Browser notifications end with the sign-in, in Chromium with the app's own sign-in code. The browser's push service
// and the server are stand-ins; the subscription is kept in storage, so every tab of the browser has the same one.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';
const HERE = 'https://push.example.test/here';
const NEW = 'https://push.example.test/new';
const hashOf = (endpoint: string) => createHash('sha256').update(endpoint).digest('hex');
const token = (user: string, org = 'org', sid = `${user}-${org}`) => `h.${Buffer.from(JSON.stringify({ id: user, org_id: org, sid })).toString('base64url')}.s`;
const who = (value: string) => JSON.parse(Buffer.from(value.split('.')[1]!, 'base64url').toString()) as { id: string; org_id: string };

let bundle = '';
let browser: any;
before(async () => {
  const at = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const result = await build({
    stdin: {
      contents: `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from ${at('lib/auth-context.tsx')};
import { BrowserNotificationSettings } from ${at('components/browser-notification-settings.tsx')};
import { InviteAccept } from ${at('app/invite/invite-accept.tsx')};
import { PushOffNotice } from ${at('components/push-off-notice.tsx')};
import { Toasts } from ${at('components/toast.tsx')};
function Page() {
  const auth = useAuth();
  window.__auth = auth;
  if (location.pathname === '/invite') return h(InviteAccept, { token: 'invitation' });
  if (auth.loading) return h('p', null, 'Loading');
  return auth.user ? h('div', null, h('p', null, 'Signed in as ' + auth.user.id), h(BrowserNotificationSettings), h(Toasts, { key: auth.user.id }), h(PushOffNotice)) : h('p', null, 'Nobody is signed in');
}
createRoot(document.getElementById('root')).render(h(AuthProvider, null, h(Page)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': 'window.location.origin' },
    plugins: [{ name: 'next', setup(b: any) {
      b.onResolve({ filter: /^next\/(navigation|image|link)$/ }, (args: any) => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path: name }: any) => ({ loader: 'js', contents: name !== 'next/navigation' ? 'export default () => null;' : `const router = { push(to) { window.__went = to; }, replace() {}, refresh() {}, back() {}, prefetch() {} };
export const usePathname = () => location.pathname; export const useRouter = () => router; export const useSearchParams = () => new URLSearchParams();` }));
    } }],
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Reply = { status?: number; body?: unknown } | 'silent' | 'cut';
type Options = {
  /** Who is signed in when the first tab opens. */
  user?: string | null;
  /** Whose subscriptions the server has: hash to person. */
  rows?: Record<string, string>;
  /** Another answer than the stand-in server's own. */
  answer?: (path: string, user: string | null) => Reply | undefined;
  /** The browser never says which worker it has. */
  workerSilent?: boolean;
  /** The address of the first tab. */
  at?: string;
  /** What the browser says about notifications, and what the person and the server have set. */
  permission?: string; setting?: boolean; configured?: boolean;
};

/** What the pages of one browser share. Text, not a function: what compiles this file wraps functions in a helper the page does not have. */
const browserStandIn = (user: string | null, workerSilent = false, permission = 'granted') => `
    if (!localStorage.getItem('test-started')) {
      localStorage.setItem('test-started', '1');
      localStorage.setItem('test-push', ${JSON.stringify(HERE)});
      localStorage.setItem('test-notices', '2');
      const session = ${JSON.stringify(user ? token(user) : null)};
      if (session) { localStorage.setItem('deft-access-token', session); localStorage.setItem('deft-refresh-token', session); }
    }
    const subscription = () => { const endpoint = localStorage.getItem('test-push'); return endpoint && {
      endpoint, toJSON: () => ({ keys: {} }),
      async unsubscribe() {
        // One that takes its time ends whatever subscription the browser has by then.
        if (window.__slowEnd) { await new Promise((resolve) => setTimeout(resolve, window.__slowEnd)); localStorage.removeItem('test-push'); window.__log?.('browser ended'); return true; }
        const had = localStorage.getItem('test-push') === endpoint; if (had) { localStorage.removeItem('test-push'); window.__log?.('browser ended'); } return had; },
    }; };
    const registration = {
      pushManager: {
        getSubscription: async () => { if (window.__slowRead) await new Promise((resolve) => setTimeout(resolve, window.__slowRead)); return subscription(); },
        async subscribe() { localStorage.setItem('test-push', ${JSON.stringify(NEW)}); window.__log?.('browser subscribed'); return subscription(); },
      },
      getNotifications: async () => Array.from({ length: Number(localStorage.getItem('test-notices')) }, () => ({ close() { localStorage.setItem('test-notices', String(Number(localStorage.getItem('test-notices')) - 1)); } })),
      active: { postMessage() {} },
    };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
      getRegistration: () => ${workerSilent} ? new Promise((resolve) => { const before = window.__workerSpeaks; window.__workerSpeaks = () => { before?.(); resolve(registration); }; }) : Promise.resolve(registration),
      register: async () => registration, ready: Promise.resolve(registration),
      addEventListener() {}, removeEventListener() {},
    } });
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => ${JSON.stringify(permission)} });
    Notification.requestPermission = async () => 'granted';
`;

async function open(t: test.TestContext, { user = 'ana', rows = { [hashOf(HERE)]: 'ana' }, answer, workerSilent = false, at = '/dashboard', permission, setting = true, configured = true }: Options = {}) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const log: string[] = [];
  const state = { rows: new Map(Object.entries(rows)), answer, slow: {} as Record<string, number>, signIns: 0, setting, configured };
  await context.exposeFunction('__log', (line: string) => { log.push(line); });
  await context.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
    if (!url.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script src="/app.js"></script>' });
    const bearer = request.headers().authorization?.split(' ')[1];
    const asker = bearer ? who(bearer) : null;
    const { pathname } = url;
    if (['/api/push/unsubscribe', '/api/push/status', '/api/push/subscribe', '/api/auth/logout'].includes(pathname)) log.push(pathname.slice(5));
    const send = ({ status = 200, body = {} }: { status?: number; body?: unknown }) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (state.slow[pathname]) await new Promise((resolve) => setTimeout(resolve, state.slow[pathname]));
    const other = state.answer?.(pathname, asker?.id ?? null);
    if (other === 'silent') return;
    if (other === 'cut') return route.abort('connectionreset');
    if (other) return send(other);
    if (pathname === '/api/auth/login') {
      const { email, password } = request.postDataJSON();
      if (password === 'mistyped') return send({ status: 401, body: { error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' } });
      const next = token(email, 'org', `${email}-${++state.signIns}`);
      return send({ body: { accessToken: next, refreshToken: next } });
    }
    if (pathname === '/api/auth/logout') {
      // With the refresh token, which outlives the access token.
      const { refreshToken, endpoint_hash: hash } = request.postDataJSON();
      if (state.rows.get(hash) === who(refreshToken).id) state.rows.delete(hash);
    }
    if (pathname === '/api/auth/me') return send({ body: { user: { id: asker!.id, name: asker!.id, timezone: 'UTC', role: 'member', notification_preferences: { push: { enabled: state.setting } } }, org: { id: asker!.org_id, name: 'Org', slug: 'org' } } });
    if (pathname === '/api/push/status') {
      const own = [...state.rows].filter(([, person]) => person === asker!.id).map(([hash]) => hash);
      return send({ body: { configured: state.configured, public_key: 'c3R1Yg', devices: asker!.org_id === 'org' ? own.map((hash) => ({ id: hash, endpoint_hash: hash })) : [], own_endpoint_hashes: own } });
    }
    if (pathname === '/api/push/unsubscribe') {
      const { endpoint_hash: hash } = request.postDataJSON();
      if (state.rows.get(hash) === asker!.id) state.rows.delete(hash);
    }
    if (pathname === '/api/push/subscribe') {
      const hash = hashOf(request.postDataJSON().endpoint);
      // As the server has it: a row is of one person in one workspace, and stays theirs.
      if (state.rows.has(hash) && (state.rows.get(hash) !== asker!.id || asker!.org_id !== 'org')) return send({ status: 409, body: CONFLICT });
      state.rows.set(hash, asker!.id);
    }
    return send({});
  });
  await context.addInitScript(browserStandIn(user, workerSilent, permission));
  const tab = async (path = '/dashboard') => {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(`${ORIGIN}${path}`);
    return page;
  };
  const page = await tab(at);
  const kept = (on: any = page) => on.evaluate(() => ({ push: localStorage.getItem('test-push'), notices: localStorage.getItem('test-notices') })) as Promise<{ push: string | null; notices: string }>;
  const ended = (on: any = page) => on.waitForFunction(() => localStorage.getItem('test-push') === null && localStorage.getItem('test-notices') === '0');
  const signedIn = (person: string, on: any = page) => on.getByText(`Signed in as ${person}`).waitFor();
  return { page, tab, state, log, kept, ended, signedIn };
}
const GONE = 'Nobody is signed in';
/** What a log out does, sorted. */
const ENDED = ['auth/logout', 'browser ended'];
const CONFLICT = { error: 'This browser subscription belongs to another account', code: 'SUBSCRIPTION_CONFLICT' };
const KEPT = { push: HERE, notices: '2' };
/** Long enough for everything that the page would do by itself. */
const settle = (page: any) => page.waitForTimeout(2600);

test('a log out ends this browser’s subscription on the server, with the session, and in the browser', async (t) => {
  const f = await open(t, { rows: { [hashOf(HERE)]: 'ana', phone: 'ana' } });
  await f.signedIn('ana');
  await f.page.getByText('Enabled').waitFor();
  f.log.length = 0;
  await f.page.evaluate(() => (window as any).__auth.logout());
  assert.deepEqual(f.log.sort(), ENDED, 'each once');
  assert.deepEqual([...f.state.rows.keys()], ['phone'], 'the other device stays');
  assert.deepEqual(await f.kept(), { push: null, notices: '0' });
  await f.page.getByText(GONE).waitFor();
});

for (const [how, reply] of [['never answers', 'silent'], ['cannot be reached', 'cut'], ['refuses', { status: 503 }]] as [string, Reply][]) {
  test(`a log out while the server ${how}: the page is signed out at once, and the browser’s subscription ends all the same`, async (t) => {
    const f = await open(t, { answer: (path) => (path === '/api/auth/logout' ? reply : undefined) });
    await f.signedIn('ana');
    // The page's own first read of the notification state is done.
    await f.page.getByText('Enabled').waitFor();
    f.log.length = 0;
    const { shown, gone, over } = await f.page.evaluate(async () => {
      const from = performance.now();
      const done = (window as any).__auth.logout();
      const signedOut = localStorage.getItem('deft-refresh-token') === null;
      while (localStorage.getItem('test-push')) await new Promise((resolve) => setTimeout(resolve, 5));
      const gone = performance.now() - from;
      await done;
      return { shown: signedOut, gone, over: performance.now() - from };
    });
    assert.equal(shown, true, 'the sign-in is gone before anything answers');
    assert.ok(gone < 500, `the subscription does not wait for the server: ${gone} ms`);
    assert.ok(over < 2500, `${over} ms`);
    assert.deepEqual(f.log.sort(), ENDED);
    await f.ended();
  });
}

test('a log out does not wait for a service worker that never answers', async (t) => {
  const f = await open(t, { workerSilent: true });
  await f.signedIn('ana');
  const over = await f.page.evaluate(async () => { const from = performance.now(); await (window as any).__auth.logout(); return performance.now() - from; });
  assert.ok(over < 2500, `${over} ms`);
  assert.ok(f.log.includes('auth/logout'));
  await f.page.evaluate(() => (window as any).__workerSpeaks());
  await f.ended();
});

const ENDS: Record<string, (path: string) => Reply | undefined> = {
  'ended from outside': (path) => (path === '/api/auth/me' || path === '/api/auth/refresh' ? { status: 401, body: { code: 'INVALID_TOKEN' } } : undefined),
  'of a person who was removed': (path) => (path === '/api/auth/me' ? { status: 403, body: { code: 'ORG_MEMBERSHIP_INACTIVE' } } : undefined),
};
for (const [how, answer] of Object.entries(ENDS)) {
  test(`a sign-in ${how} takes the browser’s subscription with it`, async (t) => {
    const f = await open(t);
    await f.signedIn('ana');
    f.state.answer = answer;
    await f.page.evaluate(() => { void (window as any).__auth.refreshUser(); });
    await f.ended();
  });
}

test('a sign-in that ended with no page open: the subscription ends when the page opens', async (t) => {
  const f = await open(t, { user: null });
  await f.page.getByText(GONE).waitFor();
  await f.ended();
});

test('a log out in one tab ends it, whichever tab is quicker', async (t) => {
  const f = await open(t);
  const other = await f.tab();
  await f.signedIn('ana');
  await f.signedIn('ana', other);
  await f.page.evaluate(() => (window as any).__auth.logout());
  await other.getByText(GONE).waitFor();
  await f.ended(other);
});

for (const [fault, reply] of [['a lost connection', 'cut'], ['a 401 of something in between', { status: 401 }], ['a 503', { status: 503, body: { code: 'DATABASE_UNAVAILABLE' } }]] as [string, Reply][]) {
  test(`${fault} is no end of the sign-in: everything stays`, async (t) => {
    const f = await open(t);
    await f.signedIn('ana');
    f.state.answer = () => reply;
    await f.page.evaluate(() => { void (window as any).__auth.refreshUser(); });
    await f.page.getByText('Reconnecting to Deft').waitFor();
    await settle(f.page);
    assert.deepEqual(await f.kept(), KEPT);
  });
}

test('the sign-in check refused by something in between: nobody is shown, and the notifications stay', async (t) => {
  const f = await open(t);
  await f.signedIn('ana');
  f.state.answer = (path) => (path === '/api/auth/me' ? { status: 403 } : undefined);
  await f.page.evaluate(() => { void (window as any).__auth.refreshUser(); });
  await f.page.getByText(GONE).waitFor();
  await settle(f.page);
  assert.deepEqual(await f.kept(), KEPT);
  assert.equal(f.state.rows.size, 1);
  f.state.answer = undefined;
  await f.page.reload();
  await f.signedIn('ana');
});

test('the next person: the subscription of the one before ends, and Settings says that theirs are off', async (t) => {
  // Ana closed the browser; Ben's session is what is stored now.
  const f = await open(t, { user: 'ben' });
  await f.signedIn('ben');
  await f.ended();
  assert.ok(!f.log.includes('auth/logout'));
  await f.page.reload();
  await f.page.getByRole('button', { name: 'Enable' }).waitFor();
  assert.equal(await f.page.getByText('Enabled').count(), 0);
});

test('one person signs in over another in the same tab: the subscription ends', async (t) => {
  const f = await open(t);
  await f.signedIn('ana');
  await f.page.evaluate(() => (window as any).__auth.login('ben', 'x'));
  await f.signedIn('ben');
  await f.ended();
  assert.equal(f.state.rows.size, 0, 'on the server too');
});

for (const [how, reply] of [['fails', { status: 500 }], ['is not whole', { body: { devices: [] } }], ['is cut off', 'cut']] as [string, Reply][]) {
  test(`a list that ${how} ends nothing, and the next one that comes decides`, async (t) => {
    const f = await open(t, { user: 'ben', answer: (path) => (path === '/api/push/status' ? reply : undefined) });
    await f.signedIn('ben');
    // A read that is cut off is tried three times.
    await f.page.waitForTimeout(6000);
    assert.deepEqual(await f.kept(), KEPT);
    f.state.answer = undefined;
    // The same page, with its next sign-in check.
    await f.page.evaluate(() => (window as any).__auth.refreshUser());
    await f.ended();
  });
}

test('a person’s own subscription stays: on a new page, in another workspace, and when it is being turned on', async (t) => {
  const f = await open(t);
  await f.signedIn('ana');
  await f.page.getByText('Enabled').waitFor();
  await settle(f.page);
  assert.deepEqual(await f.kept(), KEPT);
  // An invitation to another workspace, accepted over this sign-in.
  await f.page.evaluate((next: string) => { localStorage.setItem('deft-access-token', next); localStorage.setItem('deft-refresh-token', next); return (window as any).__auth.refreshUser(); }, token('ana', 'org-2'));
  await f.signedIn('ana');
  await settle(f.page);
  assert.deepEqual(await f.kept(), KEPT);
  // Turned on in another tab: the browser has it a moment before the server does.
  f.state.rows.clear();
  const asked = f.log.length;
  await f.page.reload();
  while (!f.log.slice(asked).includes('push/status')) await f.page.waitForTimeout(20);
  await f.page.waitForTimeout(500);
  f.state.rows.set(hashOf(HERE), 'ana');
  await settle(f.page);
  assert.deepEqual(await f.kept(), KEPT);
});

// Somebody else comes in over a sign-in that is still there.
const session = (person: string, org?: string) => ({ body: { accessToken: token(person, org), refreshToken: token(person, org) } });
const TWO_STEP = { body: { two_step: { status: 'enrolment_required', token: 'setup', expires_at: '' } } };
const invitation = (accepted: Reply, server?: Reply) => (path: string): Reply | undefined => {
  if (path === '/api/invites/preview') return { body: { org_name: 'Org', org_slug: 'org', inviter_name: 'Owner', email: 'ben@example.test', role: 'member', already_accepted: false, expires_at: null } };
  if (path === '/api/invites/accept') return accepted;
  return path === '/api/auth/logout' ? server : undefined;
};
async function accept(f: Awaited<ReturnType<typeof open>>) {
  await f.page.waitForFunction(() => (window as any).__auth?.user?.id === 'ana');
  await f.page.getByPlaceholder('At least 8 characters').fill('a-long-password');
  f.log.length = 0;
  await f.page.getByRole('button', { name: 'Join Org' }).click();
}
const isIn = (f: Awaited<ReturnType<typeof open>>, person: string, timeout = 8000) => f.page.waitForFunction((id: string) => (window as any).__auth.user?.id === id, person, { timeout });

for (const [how, accepted] of [['signs in at once', session('ben')], ['is sent to set up two-step', TWO_STEP]] as [string, Reply][]) {
  test(`an invitation accepted over somebody else’s sign-in, where the new person ${how}: the notifications of the one before end`, async (t) => {
    const f = await open(t, { at: '/invite', rows: { [hashOf(HERE)]: 'ana', phone: 'ana' }, answer: invitation(accepted) });
    await accept(f);
    await f.ended();
    assert.deepEqual([...f.state.rows.keys()], ['phone']);
    assert.deepEqual(f.log.filter((line) => line !== 'push/status').sort(), ENDED);
    if (accepted !== TWO_STEP) await isIn(f, 'ben');
  });
}

test('an invitation accepted while the server does not answer about notifications: the new person is in at once', async (t) => {
  const f = await open(t, { at: '/invite', answer: invitation(session('ben'), 'silent') });
  await accept(f);
  await isIn(f, 'ben', 1000);
  await f.ended();
});

test('an invitation to another workspace of the same person, accepted over their own sign-in, ends nothing', async (t) => {
  const f = await open(t, { at: '/invite', answer: invitation(session('ana', 'org-2')) });
  await accept(f);
  await f.page.waitForFunction(() => (window as any).__auth.org?.id === 'org-2');
  await settle(f.page);
  assert.deepEqual(await f.kept(), KEPT);
  assert.ok(!f.log.includes('auth/logout'));
});

test('a two-step sign-in over somebody else’s: the notifications of the one before end, on the server too', async (t) => {
  const f = await open(t, { answer: (path) => (path === '/api/auth/two-step/verify' ? session('ben') : undefined) });
  await f.signedIn('ana');
  await f.page.evaluate(() => (window as any).__auth.verifyTwoStep('challenge', { code: '123456' }));
  await f.signedIn('ben');
  await f.ended();
  assert.equal(f.state.rows.size, 0);
});

// Turning notifications on where the person before left a subscription.
/** Ben is signed in and has been looked at; then the subscription of Ana is here. */
async function benAfterAna(t: test.TestContext, answer?: Options['answer']) {
  const f = await open(t, { user: null, rows: { [hashOf(HERE)]: 'ana' }, answer });
  await f.ended();
  await f.page.evaluate(() => (window as any).__auth.login('ben', 'x'));
  await f.page.getByRole('button', { name: 'Enable' }).waitFor();
  await f.page.waitForTimeout(300);
  await f.page.evaluate((endpoint: string) => localStorage.setItem('test-push', endpoint), HERE);
  f.log.length = 0;
  return f;
}
const enable = (page: any) => page.getByRole('button', { name: 'Enable' }).click();

test('a tab that has not heard yet of a subscription made in another one ends it too when somebody else signs in', async (t) => {
  const f = await open(t, { rows: {} });
  await f.signedIn('ana');
  await f.ended();
  f.state.rows.set(hashOf(NEW), 'ana');
  await f.page.evaluate((endpoint: string) => { localStorage.setItem('test-push', endpoint); return (window as any).__auth.login('ben', 'x'); }, NEW);
  await f.signedIn('ben');
  await f.ended();
  await settle(f.page);
  assert.equal(f.state.rows.size, 0, 'on the server too');
});

test('the next person turns notifications on at the first try, with a subscription of their own', async (t) => {
  const f = await benAfterAna(t);
  await enable(f.page);
  await f.page.getByText('Browser notifications enabled').waitFor();
  assert.deepEqual(f.log.filter((line) => line !== 'push/status'), ['browser ended', 'browser subscribed', 'push/subscribe']);
  assert.deepEqual([...f.state.rows], [[hashOf(HERE), 'ana'], [hashOf(NEW), 'ben']], 'nobody takes over the row of another person');
  assert.equal((await f.kept()).push, NEW);
});

test('a conflict that shows only when the server is asked is settled once, and the second try works', async (t) => {
  let refuse = false;
  const f = await benAfterAna(t, (path) => {
    if (path !== '/api/push/status' || !refuse) return undefined;
    refuse = false;
    return { status: 500 };
  });
  refuse = true;
  await enable(f.page);
  await f.page.getByText('Browser notifications enabled').waitFor();
  assert.deepEqual(f.log.filter((line) => line !== 'push/status'), ['push/subscribe', 'browser ended', 'browser subscribed', 'push/subscribe']);
  assert.equal((await f.kept()).push, NEW);
});

test('a person’s own subscription of another workspace is not ended by turning notifications on here', async (t) => {
  const f = await open(t);
  await f.signedIn('ana');
  await f.page.evaluate((next: string) => { localStorage.setItem('deft-access-token', next); localStorage.setItem('deft-refresh-token', next); return (window as any).__auth.refreshUser(); }, token('ana', 'org-2'));
  await enable(f.page);
  await f.page.getByText(CONFLICT.error).waitFor();
  assert.deepEqual(await f.kept(), KEPT);
  assert.deepEqual([...f.state.rows], [[hashOf(HERE), 'ana']]);
});

/** The server of the version before: no list of a person’s own, and a log out that ends the session alone. */
const older = (path: string, user: string | null): Reply | undefined => {
  if (path === '/api/auth/logout') return { body: { ok: true } };
  return path === '/api/push/status' ? { body: { configured: true, public_key: 'c3R1Yg', devices: user === 'ana' ? [{ id: 'here', endpoint_hash: hashOf(HERE) }] : [] } } : undefined;
};
test('with the server of the version before: nothing of a person’s own ends while they are signed in, and a log out is quick', async (t) => {
  const f = await open(t, { answer: older });
  await f.signedIn('ana');
  await f.page.getByText('Enabled').waitFor();
  await settle(f.page);
  assert.deepEqual(await f.kept(), KEPT);
  f.log.length = 0;
  const over = await f.page.evaluate(async () => { const from = performance.now(); await (window as any).__auth.logout(); return performance.now() - from; });
  assert.ok(over < 1000, `${over} ms`);
  assert.deepEqual(f.log.sort(), ENDED);
  // Whose a left subscription is cannot be told there: it stays, and Settings says why it does not work.
  const next = await benAfterAna(t, older);
  await enable(next.page);
  await next.page.getByText(CONFLICT.error).waitFor();
  assert.equal((await next.kept()).push, HERE);
});

for (const how of ['the server never answers', 'the server answers']) {
  test(`a page that is closed at once after the click, and ${how}: the session and the subscription end all the same`, async (t) => {
    // A real server: what a closed page still sends does not pass the stand-in one.
    const asked: { path: string; body: any }[] = [];
    const server = createServer((request, response) => {
      const path = request.url!;
      if (request.method === 'POST') {
        let sent = '';
        request.on('data', (part) => { sent += part; }).on('end', () => asked.push({ path, body: JSON.parse(sent) }));
        if (how === 'the server never answers') return;
      }
      const json = path.startsWith('/api/');
      response.setHeader('content-type', json ? 'application/json' : path === '/app.js' ? 'text/javascript' : 'text/html');
      if (path === '/api/auth/me') return response.end(JSON.stringify({ user: { id: 'ana', name: 'ana', timezone: 'UTC', role: 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } }));
      if (path === '/api/push/status') return response.end(JSON.stringify({ configured: true, devices: [], own_endpoint_hashes: [hashOf(HERE)] }));
      return response.end(json ? '{}' : path === '/app.js' ? bundle : '<div id="root"></div><script src="/app.js"></script>');
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const context = await browser.newContext();
    t.after(async () => { await context.close(); server.closeAllConnections(); server.close(); });
    await context.addInitScript(browserStandIn('ana'));
    const page = await context.newPage();
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await page.goto(`${origin}/dashboard`);
    await page.getByText('Signed in as ana').waitFor();
    await page.waitForTimeout(100);
    await page.evaluate(() => { void (window as any).__auth.logout(); window.close(); });
    if (!page.isClosed()) await page.close();
    for (let i = 0; i < 100 && !asked.length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(asked, [{ path: '/api/auth/logout', body: { refreshToken: token('ana'), endpoint_hash: hashOf(HERE) } }]);
    const next = await context.newPage();
    await next.route('**/*', (route: any) => route.fulfill({ contentType: 'text/html', body: '' }));
    await next.goto(`${origin}/`);
    assert.equal(await next.evaluate(() => localStorage.getItem('test-push')), null);
  });
}

// The access token lasts a quarter of an hour; the refresh token says who logs out.
const runOut: Options['answer'] = (path, user) => (path === '/api/push/unsubscribe' && user ? { status: 401 } : undefined);

test('a log out after the access token has run out ends the subscription on the server too', async (t) => {
  const f = await open(t, { rows: { [hashOf(HERE)]: 'ana', phone: 'ana' }, answer: runOut });
  await f.signedIn('ana');
  await f.page.evaluate(() => (window as any).__auth.logout());
  assert.deepEqual([...f.state.rows.keys()], ['phone']);
  assert.deepEqual(await f.kept(), { push: null, notices: '0' });
});

test('one person signs in over another whose access token has run out: the subscription ends on the server too', async (t) => {
  const f = await open(t, { answer: runOut });
  await f.signedIn('ana');
  await f.page.evaluate(() => { localStorage.removeItem('deft-access-token'); return (window as any).__auth.login('ben', 'x'); });
  await f.signedIn('ben');
  await f.ended();
  assert.equal(f.state.rows.size, 0);
});

test('another tab that is quicker to end the subscription does not keep the server from hearing of it', async (t) => {
  const f = await open(t);
  const other = await f.tab();
  await f.signedIn('ana');
  await f.signedIn('ana', other);
  await settle(f.page);
  await f.page.evaluate(() => { (window as any).__slowRead = 800; void (window as any).__auth.logout(); });
  await other.getByText(GONE).waitFor();
  await f.ended(other);
  await settle(f.page);
  assert.equal(f.state.rows.size, 0);
  assert.equal(f.log.filter((line) => line === 'auth/logout').length, 1);
});

test('a subscription turned on in another tab meanwhile ends with the log out here, on the server too', async (t) => {
  const f = await open(t, { rows: { [hashOf(NEW)]: 'ana' } });
  await f.signedIn('ana');
  await f.page.evaluate((endpoint: string) => { localStorage.setItem('test-push', endpoint); return (window as any).__auth.logout(); }, NEW);
  await settle(f.page);
  assert.equal(f.state.rows.size, 0);
  assert.equal((await f.kept()).push, null);
});

// Work that goes on after the log out has returned.
test('the next person turns notifications on while the end of the ones before still runs: theirs stay', async (t) => {
  const f = await open(t);
  await f.signedIn('ana');
  await f.page.evaluate(async () => { (window as any).__slowEnd = 4000; await (window as any).__auth.logout(); await (window as any).__auth.login('ben', 'x'); });
  await f.signedIn('ben');
  await enable(f.page);
  await f.page.getByText('Browser notifications enabled').waitFor();
  await settle(f.page);
  assert.equal((await f.kept()).push, NEW);
  assert.deepEqual([...f.state.rows], [[hashOf(NEW), 'ben']]);
});

test('what still runs after a log out stops when the next person has signed in', async (t) => {
  const f = await open(t, { workerSilent: true });
  await f.signedIn('ana');
  await f.page.evaluate(async () => { await (window as any).__auth.logout(); await (window as any).__auth.login('ben', 'x'); });
  await f.signedIn('ben');
  f.state.rows.set(hashOf(NEW), 'ben');
  await f.page.evaluate((endpoint: string) => { localStorage.setItem('test-push', endpoint); (window as any).__workerSpeaks(); }, NEW);
  await settle(f.page);
  assert.equal((await f.kept()).push, NEW);
  assert.equal(f.state.rows.get(hashOf(NEW)), 'ben');
});

test('a subscription that takes long to reach the server is not ended by a tab opened meanwhile', async (t) => {
  const f = await open(t, { user: null, rows: {} });
  await f.ended();
  await f.page.evaluate(() => (window as any).__auth.login('ana', 'x'));
  await f.signedIn('ana');
  f.state.slow['/api/push/subscribe'] = 5000;
  await enable(f.page);
  await f.page.waitForFunction((endpoint: string) => localStorage.getItem('test-push') === endpoint, NEW);
  const other = await f.tab();
  await f.signedIn('ana', other);
  await f.page.getByText('Browser notifications enabled').waitFor();
  await settle(other);
  assert.equal((await f.kept()).push, NEW);
  assert.deepEqual([...f.state.rows], [[hashOf(NEW), 'ana']]);
});

// Signing in where a sign-in still is.
test('the same person signs in again: their notifications stay, in every tab', async (t) => {
  const f = await open(t);
  const other = await f.tab();
  await f.signedIn('ana');
  await f.signedIn('ana', other);
  await f.page.evaluate(() => (window as any).__auth.login('ana', 'x'));
  await f.signedIn('ana');
  await settle(f.page);
  assert.deepEqual(await f.kept(), KEPT);
  assert.deepEqual([...f.state.rows], [[hashOf(HERE), 'ana']]);
  assert.equal(await other.getByText(OFF).count() + await f.page.getByText(OFF).count(), 0);
});

test('a mistyped password ends nothing; then the same person keeps their notifications, and another ends them', async (t) => {
  const f = await open(t);
  const other = await f.tab();
  await f.signedIn('ana');
  await f.signedIn('ana', other);
  const login = (person: string, password: string) => f.page.evaluate(([who, what]: string[]) => (window as any).__auth.login(who, what).then(() => 'in', (error: Error) => error.message), [person, password]);
  assert.equal(await login('ana', 'mistyped'), 'Invalid credentials');
  await settle(f.page);
  await f.signedIn('ana', other);
  assert.deepEqual(await f.kept(), KEPT);
  assert.equal(await login('ana', 'x'), 'in');
  await settle(f.page);
  assert.deepEqual(await f.kept(), KEPT);
  assert.equal(f.state.rows.size, 1);
  assert.equal(await login('ben', 'mistyped'), 'Invalid credentials');
  assert.equal(f.state.rows.size, 1);
  assert.equal(await login('ben', 'x'), 'in');
  await f.ended();
  assert.equal(f.state.rows.size, 0);
  await f.signedIn('ben');
  await f.signedIn('ben', other);
});

test('somebody else signs in with a password and a code: nothing of the person before stays', async (t) => {
  const f = await open(t, { answer: (path) => (path === '/api/auth/login' ? { body: { two_step: { status: 'code_required', token: 'challenge', expires_at: '' } } } : path === '/api/auth/two-step/verify' ? session('ben') : undefined) });
  await f.signedIn('ana');
  assert.equal(await f.page.evaluate(async () => (await (window as any).__auth.login('ben', 'x')).status), 'code_required');
  assert.deepEqual(await f.kept(), KEPT);
  await f.page.evaluate(() => (window as any).__auth.verifyTwoStep('challenge', { code: '123456' }));
  await f.signedIn('ben');
  await f.ended();
  assert.equal(f.state.rows.size, 0);
});

for (const how of ['the password', 'a recovery code']) {
  test(`two-step has to be set up after ${how}: whoever was signed in is signed out, with their notifications`, async (t) => {
    const f = await open(t, { answer: (path) => (path === '/api/auth/login' || path === '/api/auth/two-step/verify' ? TWO_STEP : undefined) });
    await f.signedIn('ana');
    await f.page.evaluate((first: boolean) => (first ? (window as any).__auth.login('ben', 'x') : (window as any).__auth.verifyTwoStep('challenge', { recovery_code: 'x' })), how === 'the password');
    await f.page.getByText(GONE).waitFor();
    await f.ended();
    assert.equal(f.state.rows.size, 0);
    assert.equal(await f.page.evaluate(() => localStorage.getItem('deft-refresh-token')), null);
  });
}

// One line after a sign-in, where the person's notifications are off in this browser.
const OFF = 'Notifications are off in this browser.';
/** The sign-in before ran out and took the subscription along; then `person` signs in. */
async function backIn(t: test.TestContext, person: string, options: Options = {}) {
  const f = await open(t, { user: null, rows: {}, ...options });
  await f.ended();
  await f.page.evaluate((id: string) => (window as any).__auth.login(id, 'x'), person);
  await f.signedIn(person);
  return f;
}
for (const person of ['ana', 'ben']) {
  test(`after a sign-in that ran out, ${person} hears once that notifications are off here`, async (t) => {
    const f = await backIn(t, person);
    await f.page.getByText(OFF).waitFor();
    await f.page.getByRole('button', { name: 'Turn on' }).click();
    assert.equal(await f.page.evaluate(() => (window as any).__went), '/settings/profile#notifications');
    await f.page.reload();
    await f.signedIn(person);
    const other = await f.tab();
    await f.signedIn(person, other);
    await settle(other);
    assert.equal(await f.page.getByText(OFF).count() + await other.getByText(OFF).count(), 0);
    // The next sign-in says it again.
    await f.page.evaluate(async (id: string) => { await (window as any).__auth.logout(); await (window as any).__auth.login(id, 'x'); }, person);
    await f.page.getByText(OFF).waitFor();
    assert.equal(await f.page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }).includes('push-off')), false);
  });
}
for (const [why, options] of Object.entries({
  'whose setting is off': { setting: false }, 'where the browser does not allow them': { permission: 'default' },
  'where the browser refuses them': { permission: 'denied' }, 'where the server has none': { configured: false },
} as Record<string, Options>)) {
  test(`nobody hears it ${why}`, async (t) => {
    const f = await backIn(t, 'ana', options);
    await settle(f.page);
    assert.equal(await f.page.getByText(OFF).count(), 0);
  });
}
test('nobody hears it who had notifications here at the sign-in and turned them off since', async (t) => {
  const f = await open(t);
  await f.signedIn('ana');
  await f.page.evaluate(() => (window as any).__auth.login('ana', 'x'));
  await f.signedIn('ana');
  await settle(f.page);
  f.state.rows.clear();
  await f.page.evaluate(() => localStorage.removeItem('test-push'));
  await f.page.reload();
  await f.signedIn('ana');
  await settle(f.page);
  assert.equal(await f.page.getByText(OFF).count(), 0);
});
test('a sign-in that was there when the page opened says nothing', async (t) => {
  const f = await open(t, { rows: {} });
  await f.ended();
  await settle(f.page);
  assert.equal(await f.page.getByText(OFF).count(), 0);
});
