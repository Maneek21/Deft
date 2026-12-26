import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
const hashOf = (endpoint: string) => createHash('sha256').update(endpoint).digest('hex');
const token = (user: string, org = 'org') => `h.${Buffer.from(JSON.stringify({ id: user, org_id: org, sid: `${user}-${org}` })).toString('base64url')}.s`;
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
function Page() {
  const auth = useAuth();
  window.__auth = auth;
  if (auth.loading) return h('p', null, 'Loading');
  return auth.user ? h('div', null, h('p', null, 'Signed in as ' + auth.user.id), h(BrowserNotificationSettings)) : h('p', null, 'Nobody is signed in');
}
createRoot(document.getElementById('root')).render(h(AuthProvider, null, h(Page)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{ name: 'next-navigation', setup(b: any) {
      b.onResolve({ filter: /^next\/navigation$/ }, (args: any) => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'js', contents: `const router = { push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} };
export const usePathname = () => '/dashboard'; export const useRouter = () => router; export const useSearchParams = () => new URLSearchParams();` }));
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
};

async function open(t: test.TestContext, { user = 'ana', rows = { [hashOf(HERE)]: 'ana' }, answer, workerSilent = false }: Options = {}) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const log: string[] = [];
  const state = { rows: new Map(Object.entries(rows)), answer };
  await context.exposeFunction('__log', (line: string) => { log.push(line); });
  await context.route('**/*', async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: bundle });
    if (!url.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script src="/app.js"></script>' });
    const bearer = request.headers().authorization?.split(' ')[1];
    const asker = bearer ? who(bearer) : null;
    const { pathname } = url;
    if (['/api/push/unsubscribe', '/api/push/status', '/api/auth/logout'].includes(pathname)) log.push(pathname.slice(5));
    const send = ({ status = 200, body = {} }: { status?: number; body?: unknown }) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const other = state.answer?.(pathname, asker?.id ?? null);
    if (other === 'silent') return;
    if (other === 'cut') return route.abort('connectionreset');
    if (other) return send(other);
    if (pathname === '/api/auth/login') {
      const { email } = request.postDataJSON();
      return send({ body: { accessToken: token(email), refreshToken: token(email) } });
    }
    if (pathname === '/api/auth/me') return send({ body: { user: { id: asker!.id, name: asker!.id, timezone: 'UTC', role: 'member', notification_preferences: { push: { enabled: true } } }, org: { id: asker!.org_id, name: 'Org', slug: 'org' } } });
    if (pathname === '/api/push/status') {
      const own = [...state.rows].filter(([, person]) => person === asker!.id).map(([hash]) => hash);
      return send({ body: { configured: true, public_key: 'c3R1Yg', devices: asker!.org_id === 'org' ? own.map((hash) => ({ id: hash, endpoint_hash: hash })) : [], own_endpoint_hashes: own } });
    }
    if (pathname === '/api/push/unsubscribe') {
      const { endpoint_hash: hash } = request.postDataJSON();
      if (state.rows.get(hash) === asker!.id) state.rows.delete(hash);
    }
    return send({});
  });
  // Text, not a function: what compiles this file wraps functions in a helper the page does not have.
  await context.addInitScript(`
    if (!localStorage.getItem('test-started')) {
      localStorage.setItem('test-started', '1');
      localStorage.setItem('test-push', ${JSON.stringify(HERE)});
      localStorage.setItem('test-notices', '2');
      const session = ${JSON.stringify(user ? token(user) : null)};
      if (session) { localStorage.setItem('deft-access-token', session); localStorage.setItem('deft-refresh-token', session); }
    }
    const subscription = () => { const endpoint = localStorage.getItem('test-push'); return endpoint && {
      endpoint, toJSON: () => ({ keys: {} }),
      async unsubscribe() { const had = localStorage.getItem('test-push') !== null; localStorage.removeItem('test-push'); if (had) window.__log('browser ended'); return had; },
    }; };
    const registration = {
      pushManager: { getSubscription: async () => subscription() },
      getNotifications: async () => Array.from({ length: Number(localStorage.getItem('test-notices')) }, () => ({ close() { localStorage.setItem('test-notices', String(Number(localStorage.getItem('test-notices')) - 1)); } })),
      active: { postMessage() {} },
    };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
      getRegistration: () => ${workerSilent} ? new Promise((resolve) => { window.__workerSpeaks = () => resolve(registration); }) : Promise.resolve(registration),
      addEventListener() {}, removeEventListener() {},
    } });
    Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'granted' });
  `);
  const tab = async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(`${ORIGIN}/dashboard`);
    return page;
  };
  const page = await tab();
  const kept = (on: any = page) => on.evaluate(() => ({ push: localStorage.getItem('test-push'), notices: localStorage.getItem('test-notices') })) as Promise<{ push: string | null; notices: string }>;
  const ended = (on: any = page) => on.waitForFunction(() => localStorage.getItem('test-push') === null && localStorage.getItem('test-notices') === '0');
  const signedIn = (person: string, on: any = page) => on.getByText(`Signed in as ${person}`).waitFor();
  return { page, tab, state, log, kept, ended, signedIn };
}
const GONE = 'Nobody is signed in';
const KEPT = { push: HERE, notices: '2' };
/** Long enough for everything that the page would do by itself. */
const settle = (page: any) => page.waitForTimeout(2600);

test('a log out ends this browser’s subscription on the server, then in the browser, then the session', async (t) => {
  const f = await open(t, { rows: { [hashOf(HERE)]: 'ana', phone: 'ana' } });
  await f.signedIn('ana');
  await f.page.getByText('Enabled').waitFor();
  f.log.length = 0;
  await f.page.evaluate(() => (window as any).__auth.logout());
  assert.deepEqual(f.log, ['push/unsubscribe', 'browser ended', 'auth/logout']);
  assert.deepEqual([...f.state.rows.keys()], ['phone'], 'the other device stays');
  assert.deepEqual(await f.kept(), { push: null, notices: '0' });
  await f.page.getByText(GONE).waitFor();
});

for (const [how, reply] of [['never answers', 'silent'], ['cannot be reached', 'cut'], ['refuses', { status: 503 }]] as [string, Reply][]) {
  test(`a log out while the server ${how}: the page is signed out at once, and the browser’s subscription ends all the same`, async (t) => {
    const f = await open(t, { answer: (path) => (path === '/api/push/unsubscribe' ? reply : undefined) });
    await f.signedIn('ana');
    f.log.length = 0;
    const { shown, over } = await f.page.evaluate(async () => {
      const from = performance.now();
      const done = (window as any).__auth.logout();
      const signedOut = localStorage.getItem('deft-refresh-token') === null;
      await done;
      return { shown: signedOut, over: performance.now() - from };
    });
    assert.equal(shown, true, 'the sign-in is gone before anything answers');
    assert.ok(over < 2500, `${over} ms`);
    assert.deepEqual(f.log, ['push/unsubscribe', 'browser ended', 'auth/logout']);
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
  'ended from outside': (path) => (path === '/api/auth/me' || path === '/api/auth/refresh' ? { status: 401 } : undefined),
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

for (const [fault, reply] of [['a lost connection', 'cut'], ['a 503', { status: 503, body: { code: 'DATABASE_UNAVAILABLE' } }]] as [string, Reply][]) {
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

test('the next person: the subscription of the one before ends, and Settings says that theirs are off', async (t) => {
  // Ana closed the browser; Ben's session is what is stored now.
  const f = await open(t, { user: 'ben' });
  await f.signedIn('ben');
  await f.ended();
  assert.ok(!f.log.includes('push/unsubscribe'));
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
