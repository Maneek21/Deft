/**
 * Settings → Profile → Security, "Where you're signed in", in Chromium with the API answered by page.route.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const src = (relative: string) => JSON.stringify(path.join(web, 'src', relative));

const NEXT_STUBS: Record<string, string> = {
  'next/navigation': 'const router = { push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }; export const usePathname = () => window.location.pathname; export const useRouter = () => router; export const useSearchParams = () => new URLSearchParams(window.location.search);',
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
};
const SESSION = `header.${Buffer.from(JSON.stringify({ id: 'user-a', org_id: 'org', sid: 's', jti: 'j' })).toString('base64url')}.signature`;

let browser: any;
let script = '';
before(async () => {
  const result = await build({
    stdin: {
      contents: `import { createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from ${src('lib/auth-context.tsx')};
import { SignIns } from ${src('components/sign-ins.tsx')};
import Profile from ${src('app/(app)/settings/profile/page.tsx')};
const Page = () => { const [moved, setMoved] = useState(false); return moved ? h('p', null, 'notification settings') : h(SignIns, { onOpenNotifications: () => setMoved(true) }); };
createRoot(document.getElementById('root')).render(h(AuthProvider, null, h(window.__wholePage ? Profile : Page)));`,
      resolveDir: web, loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^next\/(navigation|link|image)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  script = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const DAY = 86400_000;
const HERE = { id: 'a'.repeat(64), signed_in_at: '2026-12-20T09:15:00.000Z', expires_in_ms: DAY, current: true, workspace: null };
const OLD = { id: 'b'.repeat(64), signed_in_at: '2026-12-18T14:30:00.000Z', expires_in_ms: DAY, current: false, workspace: null };
const OTHER = { id: 'c'.repeat(64), signed_in_at: '2026-12-10T08:05:00.000Z', expires_in_ms: DAY, current: false, workspace: 'Harbor Bakery' };
type Reply = { status?: number; body: unknown };
/** `push`: this browser's notification subscription; `null` has none, 'broken' cannot be read, 'held' waits for window.__tellPush(). `clock`: what the device's clock says. */
type Options = { rows: unknown[]; role?: string; answer?: (method: string, path: string) => Reply | null | Promise<Reply>; push?: string | null; clock?: Date; wholePage?: boolean; app?: PhoneApp; hash?: string };
/** Inside the phone app: what the page remembers of its own device, and the subscription the app has. */
type PhoneApp = { own?: object; toRemove?: object[]; subscription?: string; silent?: boolean };

async function open(t: { after(run: () => Promise<void>): void }, options: Options) {
  const context = await browser.newContext({ timezoneId: 'UTC' });
  t.after(() => context.close());
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  if (options.clock) await tab.clock.install({ time: options.clock });
  const seen: Array<{ method: string; path: string; body: any }> = [];
  await tab.route('**/*', async (route: any) => {
    const request = route.request();
    const target = new URL(request.url());
    const json = (reply: Reply) => route.fulfill({ status: reply.status ?? 200, contentType: 'application/json', body: JSON.stringify(reply.body) });
    if (!target.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (target.pathname === '/api/auth/me') {
      return json({ body: { user: { id: 'user-a', name: 'Ada', email: 'ada@example.test', timezone: 'UTC', role: options.role ?? 'member' }, org: { id: 'org', name: 'Org', slug: 'org' } } });
    }
    if (request.method() !== 'GET') seen.push({ method: request.method(), path: target.pathname, body: request.postDataJSON() });
    return json(await options.answer?.(request.method(), target.pathname) ?? { body: request.method() === 'GET' ? { sign_ins: options.rows } : {} });
  });
  // Text, not a function: what compiles this file wraps functions in a helper the page does not have.
  await tab.addInitScript(`
    window.__wholePage = ${options.wholePage === true};
    const session = ${JSON.stringify(SESSION)}, push = ${JSON.stringify(options.push ?? null)};
    localStorage.setItem('deft-access-token', session);
    localStorage.setItem('deft-refresh-token', session);
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
      async getRegistration() {
        if (push === 'broken') throw new Error('no');
        if (push === 'held') { await new Promise((resolve) => { window.__tellPush = resolve; }); return undefined; }
        return { pushManager: { getSubscription: async () => (push ? { endpoint: push } : null) } };
      },
      addEventListener() {},
    } });
    if (!('PushManager' in window)) window.PushManager = class {};
    const app = ${JSON.stringify(options.app ?? null)};
    if (app) {
      if (app.own) localStorage.setItem('deft-app-push', JSON.stringify(app.own));
      if (app.toRemove) localStorage.setItem('deft-app-push-remove', JSON.stringify(app.toRemove));
      const state = { permission: 'granted', subscription: app.subscription ? { endpoint: app.subscription, keys: {} } : null };
      window.deftApp = { version: 1, platform: 'ios', call: async (method) => {
        if (app.silent) throw { code: 'INTERNAL', message: 'no' };
        return method === 'push.state' ? state : {};
      } };
    }
  `);
  await tab.goto(`http://127.0.0.1/settings/profile${options.hash ?? ''}`);
  await tab.addScriptTag({ content: script });
  return { tab, seen };
}

test('each sign-in shows when, the current one says so and has no button, another workspace is named', async (t) => {
  const { tab, seen } = await open(t, { rows: [HERE, OLD, OTHER] });
  const rows = tab.getByRole('listitem');
  await rows.first().waitFor();
  assert.deepEqual(await rows.allInnerTexts().then((texts: string[]) => texts.map((text) => text.replace(/\s+/g, ' ').trim())), [
    'Dec 20, 9:15 AMThis browser', 'Dec 18, 2:30 PMSign out', 'Dec 10, 8:05 AMHarbor BakerySign out',
  ]);
  assert.equal(await rows.first().getByRole('button').count(), 0);
  assert.equal(await tab.getByRole('link', { name: 'Personal AI connections' }).getAttribute('href'), '/settings/mcp-access');
  assert.equal(await tab.getByRole('link', { name: 'Service API access' }).count(), 0, 'only for owners and admins');
  assert.deepEqual(seen, []);
  await tab.getByRole('button', { name: 'Availability & notifications' }).click();
  await tab.getByText('notification settings').waitFor();
});

test('signing out one asks once; Cancel does nothing, the button ends that one', async (t) => {
  const rows = [HERE, OLD, OTHER];
  const { tab, seen } = await open(t, { rows, role: 'admin', answer: (method) => { if (method === 'DELETE') rows.splice(1, 1); return null; } });
  const button = tab.getByRole('button', { name: 'Sign out: signed in Dec 18, 2:30 PM' });
  await button.click();
  const dialog = tab.getByRole('dialog', { name: 'Sign out there?' });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(seen.length, 0);
  await button.click();
  await dialog.getByRole('button', { name: 'Sign out' }).click();
  await tab.getByText('Signed out there.').waitFor();
  assert.deepEqual(seen.map((call) => [call.method, call.path]), [['DELETE', `/api/auth/sign-ins/${OLD.id}`]]);
  assert.equal(await tab.getByRole('listitem').count(), 2);
  assert.equal(await tab.evaluate(() => document.activeElement?.id), 'sign-ins-heading');
  assert.equal(await tab.getByRole('link', { name: 'Service API access' }).count(), 1);
});

test('everywhere else names this browser’s notifications, or leaves them out when it cannot tell', async (t) => {
  for (const [push, body, text] of [
    ['https://push.example.test/one', null, 'Notifications in the others stop'],
    [null, { this_browser_push: null }, 'Notifications in the others stop'],
    ['broken', {}, 'Notifications there can go on until Deft is next opened in that browser. To stop them now, remove it'],
  ] as const) {
    let rows: unknown[] = [HERE, OLD];
    const f = await open(t, { get rows() { return rows; }, push, answer: (method) => { if (method === 'POST') rows = [HERE]; return null; } });
    await f.tab.getByRole('button', { name: 'Sign out everywhere else' }).click();
    const dialog = f.tab.getByRole('dialog', { name: 'Sign out everywhere else?' });
    await dialog.getByText(text, { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Sign out everywhere else' }).click();
    await f.tab.getByText('Signed out everywhere else.').waitFor();
    await f.tab.getByText('You’re not signed in anywhere else.').waitFor();
    assert.equal(f.seen.length, 1);
    assert.equal(f.seen[0]!.path, '/api/auth/sign-ins/end-others');
    if (body === null) assert.match(f.seen[0]!.body.this_browser_push, /^[0-9a-f]{64}$/);
    else assert.deepEqual(f.seen[0]!.body, body);
    assert.equal(await f.tab.getByRole('button', { name: 'Sign out everywhere else' }).count(), 0);
  }
});

test('everywhere else keeps the phone app’s own notifications, which no browser knows of', async (t) => {
  const row = (account: string, digit: string) => ({ account, endpoint: `https://relay.example.test/v1/push/${digit}`, hash: digit.repeat(64) });
  const ENDPOINT = 'https://relay.example.test/v1/push/new';
  const hashed = createHash('sha256').update(ENDPOINT).digest('hex');
  for (const [name, app, body] of [
    ['its own row', { own: { ...row('user-a:org', '1'), id: 'd1' }, subscription: row('', '1').endpoint }, { this_browser_push: '1'.repeat(64) }],
    ['its own row, whose keys the app forgot', { own: { ...row('user-a:org', '1'), id: 'd1', off: true } }, { this_browser_push: '1'.repeat(64) }],
    ['a subscription nobody remembers', { subscription: ENDPOINT }, { this_browser_push: hashed }],
    ['notifications are off here', {}, { this_browser_push: null }],
    ['a save without an answer: either endpoint may be on the server', { own: { ...row('user-a:org', '1'), id: 'd1' }, toRemove: [{ ...row('user-a:org', '2'), unsure: true }] }, {}],
    ['the app does not say', { silent: true }, {}],
  ] as Array<[string, PhoneApp, object]>) {
    const f = await open(t, { rows: [HERE, OLD], app });
    await f.tab.getByRole('button', { name: 'Sign out everywhere else' }).click();
    const dialog = f.tab.getByRole('dialog', { name: 'Sign out everywhere else?' });
    await dialog.getByText('this_browser_push' in body ? 'Notifications in the others stop' : 'Notifications there can go on until Deft is next opened in that browser. To stop them now, remove it', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: 'Sign out everywhere else' }).click();
    await f.tab.getByText('Signed out everywhere else.').waitFor();
    assert.deepEqual(f.seen.map((call) => call.body), [body], name);
  }
});

test('everywhere else names the phone app’s row as it is at the press, not when the question was asked', async (t) => {
  const row = (digit: string) => ({ account: 'user-a:org', endpoint: `https://relay.example.test/v1/push/${digit}`, hash: digit.repeat(64) });
  for (const [name, key, value, body, done] of [
    ['renewed meanwhile', 'deft-app-push', { ...row('2'), id: 'd1' }, { this_browser_push: '2'.repeat(64) }, 'Signed out everywhere else.'],
    ['a renewal without an answer meanwhile', 'deft-app-push-remove', [{ ...row('2'), unsure: true }], {},
      'Signed out everywhere else. Notifications there can go on until Deft is next opened in that browser. To stop them now, remove it under Availability & notifications.'],
  ] as Array<[string, string, unknown, object, string]>) {
    const f = await open(t, { rows: [HERE, OLD], app: { own: { ...row('1'), id: 'd1' }, subscription: row('1').endpoint } });
    await f.tab.getByRole('button', { name: 'Sign out everywhere else' }).click();
    const dialog = f.tab.getByRole('dialog', { name: 'Sign out everywhere else?' });
    await dialog.getByText('Notifications in the others stop', { exact: false }).waitFor();
    await f.tab.evaluate(([at, kept]: string[]) => localStorage.setItem(at!, kept!), [key, JSON.stringify(value)]);
    await dialog.getByRole('button', { name: 'Sign out everywhere else' }).click();
    await f.tab.getByText(done, { exact: true }).waitFor();
    assert.deepEqual(f.seen.map((call) => call.body), [body], name);
  }
});

test('one that is already over just leaves the list; a refusal is said and keeps it', async (t) => {
  let rows: unknown[] = [HERE, OLD];
  const gone = await open(t, { get rows() { return rows; }, answer: (method) => {
    if (method !== 'DELETE') return null;
    rows = [HERE];
    return { status: 404, body: { error: 'Sign-in not found', code: 'NOT_FOUND' } };
  } });
  const end = async (tab: any) => {
    await tab.getByRole('button', { name: /^Sign out: / }).click();
    await tab.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click();
  };
  await end(gone.tab);
  await gone.tab.getByText('You’re not signed in anywhere else.').waitFor();
  assert.equal(await gone.tab.getByRole('alert').count(), 0);

  const limited = await open(t, { rows: [HERE, OLD], answer: (method) => (method === 'DELETE' ? { status: 429, body: { error: 'Too many requests. Try again in a minute.', code: 'RATE_LIMITED' } } : null) });
  await end(limited.tab);
  await limited.tab.getByRole('alert').filter({ hasText: 'Too many requests' }).waitFor();
  assert.equal(await limited.tab.getByRole('listitem').count(), 2);
});

test('one that runs out while the page is open disappears', async (t) => {
  const { tab } = await open(t, { clock: new Date(), rows: [HERE, { ...OLD, expires_in_ms: 60_000 }] });
  await tab.getByRole('listitem').nth(1).waitFor();
  await tab.clock.runFor(100_000);
  await tab.getByText('You’re not signed in anywhere else.').waitFor();
  assert.equal(await tab.getByRole('listitem').count(), 1);
});

test('a list that could not be loaded says so and can be tried again', async (t) => {
  let fail = true;
  const { tab } = await open(t, { rows: [HERE], answer: () => (fail ? { status: 500, body: { error: 'x', code: 'INTERNAL_ERROR' } } : null) });
  await tab.getByRole('alert').filter({ hasText: 'Could not load where you’re signed in.' }).waitFor();
  fail = false;
  await tab.getByRole('button', { name: 'Try again' }).click();
  await tab.getByRole('listitem').waitFor();
  assert.equal(await tab.getByRole('alert').count(), 0);
});

const END = (tab: any, name: RegExp) => tab.getByRole('button', { name }).click().then(() => tab.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click());

test('an answer that comes late does not bring back what was ended', async (t) => {
  let release: (reply: Reply) => void = () => {};
  let loads = 0;
  const { tab } = await open(t, { rows: [], answer: (method) => {
    if (method !== 'GET') return null;
    loads += 1;
    // The second one is asked for before the sign-out and answered after everything else.
    if (loads === 2) return new Promise((resolve) => { release = resolve; });
    return { body: { sign_ins: loads === 1 ? [HERE, OLD, OTHER] : [HERE, OTHER] } };
  } });
  await tab.getByRole('listitem').nth(2).waitFor();
  await tab.evaluate(() => { window.dispatchEvent(new Event('focus')); });
  await END(tab, /Dec 18/);
  await tab.getByText('Signed out there.').waitFor();
  while (loads < 3) await tab.waitForTimeout(20);
  const late = tab.waitForResponse('**/api/auth/sign-ins');
  release({ body: { sign_ins: [HERE, OLD, OTHER] } });
  await (await late).finished();
  await tab.waitForTimeout(150);
  assert.equal(await tab.getByRole('listitem').count(), 2);
  assert.equal(await tab.getByText('Dec 18, 2:30 PM').count(), 0);
});

test('what was ended leaves the list at once, also when the list cannot be loaded again', async (t) => {
  for (const [status, body] of [[200, {}], [404, { error: 'Sign-in not found', code: 'NOT_FOUND' }]] as const) {
    let loads = 0;
    let release: (reply: Reply) => void = () => {};
    const { tab } = await open(t, { rows: [], answer: (method) => {
      if (method !== 'GET') return { status: method === 'DELETE' ? status : 200, body };
      loads += 1;
      return loads === 1 ? { body: { sign_ins: [HERE, OLD, OTHER] } } : new Promise((resolve) => { release = resolve; });
    } });
    await tab.getByRole('listitem').nth(2).waitFor();
    await END(tab, /Dec 18/);
    await tab.getByText('Dec 18, 2:30 PM').first().waitFor({ state: 'detached' });
    assert.equal(await tab.getByRole('listitem').count(), 2, 'before the new list came');
    while (loads < 2) await tab.waitForTimeout(20);
    release({ status: 500, body: { error: 'x', code: 'INTERNAL_ERROR' } });
    await tab.getByRole('alert').filter({ hasText: 'Could not load where you’re signed in.' }).waitFor();
    assert.equal(await tab.getByRole('listitem').count(), 2);
    await tab.getByRole('button', { name: 'Sign out everywhere else' }).click();
    await tab.getByRole('dialog').getByRole('button', { name: 'Sign out everywhere else' }).click();
    await tab.getByText('You’re not signed in anywhere else.').waitFor();
    assert.equal(await tab.getByRole('listitem').count(), 1);
  }
});

test('notifications of another workspace are not sent to this workspace’s settings', async (t) => {
  const only = await open(t, { rows: [HERE, OTHER] });
  await only.tab.getByText('Notifications of Harbor Bakery can go on until Deft is next opened in that browser').waitFor();
  assert.equal(await only.tab.getByRole('button', { name: 'Availability & notifications' }).count(), 0);
  await only.tab.getByRole('button', { name: /Dec 10/ }).click();
  const text = await only.tab.getByRole('dialog').innerText();
  assert.match(text, /Notifications of Harbor Bakery in that browser can go on until Deft is next opened there\. To stop them now, remove it under Availability & notifications in that workspace, or choose “Sign out everywhere else”\./);

  const both = await open(t, { rows: [HERE, OLD, OTHER] });
  await both.tab.getByRole('button', { name: 'Availability & notifications' }).waitFor();
  assert.equal(await both.tab.getByText('Notifications of Harbor Bakery can go on').count(), 1);
  await both.tab.getByRole('button', { name: /Dec 18/ }).click();
  assert.doesNotMatch(await both.tab.getByRole('dialog').innerText(), /Harbor Bakery/);

  const here = await open(t, { rows: [HERE, OLD] });
  await here.tab.getByRole('button', { name: 'Availability & notifications' }).waitFor();
  assert.equal(await here.tab.getByText(/in that workspace/).count(), 0);

  const unknown = await open(t, { rows: [HERE, OTHER], push: 'broken' });
  await unknown.tab.getByRole('button', { name: 'Sign out everywhere else' }).click();
  await unknown.tab.getByRole('dialog').getByText('under Availability & notifications in each workspace.', { exact: false }).waitFor();
});

test('a device clock that is wrong changes nothing', async (t) => {
  for (const days of [400, -400]) {
    const { tab } = await open(t, { clock: new Date(Date.now() + days * DAY), rows: [HERE, { ...OLD, expires_in_ms: 60_000 }, OTHER] });
    await tab.getByRole('listitem').nth(2).waitFor();
    await tab.clock.runFor(30_000);
    assert.equal(await tab.getByRole('listitem').count(), 3, `${days} days off`);
    await tab.clock.runFor(70_000);
    await tab.getByText('Dec 18, 2:30 PM').waitFor({ state: 'detached' });
    assert.equal(await tab.getByRole('listitem').count(), 2, `${days} days off`);
  }
});

test('with more than five others the button for all of them stands above the list', async (t) => {
  const others = (count: number) => Array.from({ length: count }, (_, n) => ({ ...OLD, id: String(n).repeat(64) }));
  for (const [count, above] of [[5, false], [6, true]] as const) {
    const { tab } = await open(t, { rows: [HERE, ...others(count)] });
    const button = tab.getByRole('button', { name: 'Sign out everywhere else' });
    await button.waitFor();
    assert.equal(await button.count(), 1);
    const [at, list] = [await button.boundingBox(), await tab.getByRole('list').boundingBox()];
    assert.equal(at.y < list.y, above, `${count} others`);
  }
});

test('while this browser’s notifications are looked up, no other question can open', async (t) => {
  const { tab, seen } = await open(t, { rows: [HERE, OLD], push: 'held' });
  const all = tab.getByRole('button', { name: 'Sign out everywhere else' });
  const one = tab.getByRole('button', { name: /Dec 18/ });
  await all.click();
  await tab.waitForFunction(() => 'function' === typeof (window as any).__tellPush);
  assert.equal(await one.isDisabled(), true);
  assert.equal(await all.evaluate((button: Element) => button === document.activeElement), true, 'the pressed one keeps the focus');
  await all.click();
  await tab.evaluate(() => { (window as any).__tellPush(); });
  await tab.getByRole('dialog', { name: 'Sign out everywhere else?' }).waitFor();
  assert.equal(await tab.getByRole('dialog').count(), 1);
  await tab.keyboard.press('Escape');
  await tab.getByRole('dialog').waitFor({ state: 'detached' });
  assert.equal(await one.isDisabled(), false);
  assert.deepEqual(seen, []);
});

test('Availability & notifications opens that section with the focus on its heading', async (t) => {
  const { tab } = await open(t, { rows: [HERE, OLD], wholePage: true });
  await tab.getByRole('tab', { name: 'Security' }).or(tab.getByRole('button', { name: 'Security' })).first().click();
  await tab.getByRole('listitem').nth(1).waitFor();
  const link = tab.locator('section[aria-labelledby="sign-ins-heading"]').getByRole('button', { name: 'Availability & notifications' });
  await link.focus();
  await tab.keyboard.press('Enter');
  const heading = tab.getByRole('heading', { name: 'Availability and preferences' });
  await heading.waitFor();
  assert.equal(await heading.evaluate((element: Element) => element === document.activeElement), true);
});

test('a link to the browser notifications opens them, also on the page itself', async (t) => {
  const there = await open(t, { rows: [HERE], wholePage: true, hash: '#notifications' });
  const card = (tab: any) => tab.getByRole('heading', { name: 'Browser notifications' });
  await card(there.tab).waitFor();
  const here = await open(t, { rows: [HERE], wholePage: true });
  await here.tab.getByRole('button', { name: 'Identity' }).or(here.tab.getByRole('tab', { name: 'Identity' })).first().waitFor();
  assert.equal(await card(here.tab).isVisible(), false);
  await here.tab.evaluate(() => { window.location.hash = 'notifications'; });
  await card(here.tab).waitFor();
  const box = await card(here.tab).boundingBox();
  assert.ok(box.y >= 0 && box.y < 720, `in view: ${box.y}`);
});

test('setting up an authenticator names this browser’s notifications, which go on', async (t) => {
  const { tab, seen } = await open(t, {
    rows: [HERE], wholePage: true, push: 'https://push.example.test/one',
    answer: (_method, path) => (path === '/api/auth/two-step' ? { body: { enabled: false, confirmed_at: null, recovery_codes_remaining: 0, required: false, can_disable: false } }
      : path.endsWith('/enrol/start') ? { body: { secret: 'JBSWY3DPEHPK3PXP', otpauth_url: 'otpauth://totp/Deft:ada' } }
        : path.endsWith('/enrol/confirm') ? { body: { recovery_codes: ['AAAA-BBBB-CCCC-DDDD'] } } : null),
  });
  await tab.getByRole('tab', { name: 'Security' }).or(tab.getByRole('button', { name: 'Security' })).first().click();
  const button = tab.getByRole('button', { name: 'Set up two-step verification', exact: true });
  await button.click();
  await tab.keyboard.type('a password');
  await button.click();
  await tab.getByLabel('Code from the app').fill('123456');
  await tab.getByRole('button', { name: 'Turn on two-step verification' }).click();
  await tab.getByText('I have saved these').waitFor();
  const hash = createHash('sha256').update('https://push.example.test/one').digest('hex');
  assert.deepEqual(seen.filter((call) => call.path.includes('/enrol/')).map((call) => call.body), [
    { current_password: 'a password', this_browser_push: hash }, { code: '123456', this_browser_push: hash },
  ]);
});
