import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { readAppAddress } from '@deft/shared/address-apps';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { API, deftScript } from '../../test/address-app/deft-harness';
import { BROWSER_ARGS, serve, standIn, type Manner, type Served } from '../../test/address-app/stand-in';
import { proxy } from '../proxy';

// An app at its own address inside Deft, in Chromium: Deft's real layout, sign-in and holder page on one https address
// and a stand-in for the app on another. The API is answered here; the live connection is test/mounted/deft-socket.ts.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

let css = '';
const scripts = { off: '', on: '' };
let browser: any;
let deft: Served;
let app: Awaited<ReturnType<typeof standIn>>;
const DEFT = () => `https://team.example:${deft.port}`;
const EMAIL = () => `https://email.team.example:${app.port}`;

before(async () => {
  let pageScript = 'off' as keyof typeof scripts;
  deft = await serve((request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    if (url.pathname === '/app-holder') {
      // As Next hands a request to proxy.ts.
      const answer = proxy(new NextRequest(url, { headers: Object.entries(request.headers).map(([name, value]) => [name, String(value)] as [string, string]) }));
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      return void answer.text().then((body) => response.end(body));
    }
    if (url.pathname === '/deft.js') { response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }); return void response.end(scripts[pageScript]); }
    pageScript = url.searchParams.get('packages') === 'on' ? 'on' : 'off';
    // What a page of Deft lets into a frame (next.config.ts): itself, not the app.
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "frame-src 'self'; frame-ancestors 'none'", 'Cross-Origin-Opener-Policy': 'same-origin', 'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=()' });
    response.end(`${appHtml({ theme: url.searchParams.get('theme') === 'dark' ? 'dark' : 'light', css })}<script src="/deft.js"></script>`);
  });
  app = await standIn(DEFT);
  [css, scripts.off, scripts.on] = await Promise.all([appStyles(['src/app/(app)', 'src/components']), deftScript({ apps: false }), deftScript({ apps: true })]);
  browser = await chromium.launch({ headless: true, args: BROWSER_ARGS, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); await Promise.all([deft?.close(), app?.close()]); });

type Role = 'owner' | 'member' | 'guest';
type State = { rows: Array<{ app: string; origin: string }>; role: Role; listStatus: number; deftUrl: string | null; api: string | null; local: boolean; calls: string[]; hold: Promise<void> | null; holdWrite?: Promise<void>; /** What a sign-out sent, when the server never answers it. */ unanswered?: unknown[] };
const token = (id: string) => `h.${Buffer.from(JSON.stringify({ id, org_id: 'org', sid: `s-${id}` })).toString('base64url')}.s`;
const NAMES: Record<string, string> = { ada: 'Ada Park', ben: 'Ben Ode' };

type Options = { at?: string; who?: string | null; manner?: Manner; role?: Role; rows?: State['rows']; width?: number; height?: number; packages?: boolean; theme?: 'light' | 'dark'; clock?: boolean; state?: Partial<State>; touch?: boolean };
async function open(t: test.TestContext, { at = '/tasks', who = 'ada', manner = 'ready', role = 'member', rows, width = 1280, height = 800, packages = false, theme = 'light', clock = false, state: given = {}, touch = false }: Options = {}) {
  app.state.manner = manner;
  app.state.asked.length = 0;
  const state: State = { rows: rows ?? [{ app: 'email', origin: EMAIL() }], role, listStatus: 200, deftUrl: DEFT(), api: null, local: false, calls: [], hold: null, ...given };
  const session = await browser.newContext({ ignoreHTTPSErrors: true, reducedMotion: 'reduce', viewport: { width, height }, hasTouch: touch, isMobile: touch, permissions: ['clipboard-read', 'clipboard-write'] });
  t.after(() => session.close());
  const list = () => ({ apps: state.rows, ...(state.role === 'owner' ? { deft: { url: state.deftUrl, api: state.api, local: state.local, taken: [state.deftUrl, state.api, 'https://live.team.example'].filter(Boolean) } } : {}) });
  await session.route(`${API}/**`, async (route: any) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    const id = JSON.parse(Buffer.from((request.headers().authorization ?? '').split('.')[1] ?? '', 'base64url').toString() || '{}').id ?? null;
    const reply = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) }).catch(() => undefined);
    if (pathname.startsWith('/api/address-apps') || pathname.startsWith('/api/auth/')) state.calls.push(`${method} ${pathname}`);
    if (pathname === '/api/auth/login') { const { email } = JSON.parse(request.postData()); return reply(200, { accessToken: token(email), refreshToken: token(email) }); }
    if (pathname === '/api/auth/logout') return state.unanswered ? void state.unanswered.push(JSON.parse(request.postData())) : reply(200, { ok: true });
    if (!id) return reply(401, { error: 'Not signed in', code: 'UNAUTHORIZED' });
    if (pathname === '/api/auth/me') return reply(200, { user: { id, name: NAMES[id], email: `${id}@team.example`, timezone: 'Europe/Paris', role: state.role, appearance: null }, org: { id: 'org', name: 'Studio', slug: 'studio' } });
    if (pathname === '/api/address-apps') {
      await state.hold;
      return state.role === 'guest' ? reply(403, { error: 'No', code: 'FORBIDDEN' }) : reply(state.listStatus, state.listStatus === 200 ? list() : { error: 'No', code: 'NO' });
    }
    if (pathname === '/api/address-apps/email') {
      if (method === 'DELETE') state.rows = [];
      else {
        const read = readAppAddress(JSON.parse(request.postData()).address, { local: state.local, taken: [state.deftUrl ?? ''] });
        if (!read.ok) return reply(400, { error: read.error, code: 'ADDRESS_REFUSED' });
        state.rows = [{ app: 'email', origin: read.origin }];
      }
      const answer = list();
      await state.holdWrite;
      return reply(200, answer);
    }
    if (pathname === '/api/modules') return reply(200, { modules: [] });
    if (pathname === '/api/modules/bundled') return reply(200, { modules: [] });
    if (pathname === '/api/apps') return reply(200, { apps: [] });
    if (pathname === '/api/apps/navigation') return reply(200, { navigation: [] });
    if (pathname === '/api/auth/onboarding') return reply(200, { completed: true });
    if (pathname === '/api/attention') return reply(200, { items: [], counts: { needs_you: { count: 0, unseen: 0 }, updates: { count: 0, unseen: 0 } }, next_cursor: null });
    if (pathname === '/api/drives') return reply(200, { drives: [] });
    if (pathname === '/api/support') return reply(200, {});
    return reply(200, method === 'GET' ? [] : {});
  });
  if (who) await session.addInitScript(({ value }: { value: string }) => {
    // Only the first page of the window: a sign-out stays one.
    if (window.top !== window || sessionStorage.getItem('begun')) return;
    sessionStorage.setItem('begun', '1');
    if (!location.hostname.startsWith('team.')) return;
    localStorage.setItem('deft-access-token', value);
    localStorage.setItem('deft-refresh-token', value);
  }, { value: token(who) });
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  if (clock) await page.clock.install();
  await page.goto(`${DEFT()}${at}${at.includes('?') ? '&' : '?'}packages=${packages ? 'on' : 'off'}&theme=${theme}`);
  const go = (to: string) => page.evaluate((href: string) => { (window as any).__deftRouter.push(href); }, to);
  return { session, page, state, errors, go };
}

/** The app's own page, inside the holder inside Deft. */
const inside = (page: any) => page.frameLocator('iframe[title="Email"]').frameLocator('iframe');
const appFrame = (page: any) => page.frames().find((frame: any) => frame.url().startsWith(EMAIL()));
/** The app was asked for a moment before its frame is there. */
const answers = (page: any) => until(async () => appFrame(page)?.evaluate(() => typeof (window as any).say), 'function', 'the frame of the app is there');
const heard = (page: any): Promise<any[]> => appFrame(page).evaluate(() => (window as any).heard);
const place = (page: any) => page.locator('[data-address-app="email"]');
const row = (page: any) => page.locator('aside').getByRole('link', { name: 'Email' });
const deliver = (page: any, event: string, payload?: unknown) => page.evaluate(([name, data]: [string, unknown]) => { (window as any).__deftDeliver(name, data); }, [event, payload] as [string, unknown]);
/** Waits until what `read` gives is `wanted`. */
async function until<T>(read: () => Promise<T> | T, wanted: T, what: string) {
  const end = Date.now() + 8000;
  for (;;) {
    const got = await Promise.resolve(read()).catch(() => undefined);
    try { assert.deepEqual(got, wanted); return; } catch (error) { if (Date.now() > end) { (error as Error).message = `${what}: ${(error as Error).message}`; throw error; } }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const now = (shown: boolean, more = {}) => ({ is: 'deft', v: 1, say: 'now', person: 'ada', workspace: 'org', look: 'light', shown, ...more });

for (const packages of [false, true]) test(`it opens beside Deft’s menu, and stands there as it was left (App Kit packages ${packages ? 'on' : 'off'})`, async (t) => {
  const { page, errors, go } = await open(t, { packages });
  assert.equal(app.state.asked.length, 0, 'not loaded before it is opened');
  await row(page).click();
  await inside(page).getByText('ada in org').waitFor();
  assert.deepEqual(await heard(page), [now(true)]);
  await place(page).getByRole('heading', { name: 'Email' }).waitFor();
  assert.equal(await place(page).locator('header span').first().innerText(), new URL(EMAIL()).host, 'its real address');
  assert.equal(await row(page).getAttribute('aria-current'), 'page');
  assert.match(await page.title(), /^Email — Deft$/);
  const own = place(page).getByRole('link', { name: 'Open in its own window' });
  assert.deepEqual([await own.getAttribute('href'), await own.getAttribute('target'), await own.getAttribute('rel')], [`${EMAIL()}/for#ada.org`, '_blank', 'noopener noreferrer']);

  await inside(page).getByLabel('Words').fill('Dear Mara, the lamps');
  await go('/tasks');
  await page.getByRole('heading', { name: 'Page /tasks' }).waitFor();
  await until(() => heard(page), [now(true), now(false)], 'the app is told that it is hidden');
  assert.equal(await place(page).isVisible(), false);
  assert.equal(await place(page).evaluate((el: HTMLElement) => el.inert), true, 'no key and no reader gets into it');
  await row(page).click();
  await place(page).waitFor();
  await until(() => heard(page), [now(true), now(false), now(true)], 'the app is told that it is shown');
  assert.equal(await inside(page).getByLabel('Words').inputValue(), 'Dear Mara, the lamps');
  assert.equal(app.state.asked.length, 1, 'loaded once');
  assert.deepEqual(errors, []);
});

/** What is typed goes to the app: it hears a key that is pressed now. */
const keysReach = async (page: any) => {
  await appFrame(page).evaluate(() => { (window as any).keys ??= (() => { const all: string[] = []; addEventListener('keydown', (event) => all.push(event.key)); return all; })(); (window as any).keys.length = 0; });
  await page.keyboard.press('j');
  return appFrame(page).evaluate(() => (window as any).keys.join());
};

test('the keyboard goes into the app with the press on its row, each time', async (t) => {
  const { page, go } = await open(t);
  await row(page).press('Enter');
  await inside(page).getByText('ada in org').waitFor();
  await until(() => keysReach(page), 'j', 'the app hears a key after the first press');
  await go('/tasks');
  await page.getByRole('heading', { name: 'Page /tasks' }).waitFor();
  await row(page).press('Enter');
  await until(() => keysReach(page), 'j', 'and after the second');
  await page.locator('aside').getByRole('link', { name: 'Tasks', exact: true }).click();
  await page.getByRole('heading', { name: 'Page /tasks' }).waitFor();
  await row(page).click();
  await until(() => keysReach(page), 'j', 'and with a mouse, from another row of the menu');
});

test('an app that is slow does not take the keyboard from what somebody does in Deft meanwhile', async (t) => {
  const { page } = await open(t, { manner: 'silent' });
  await row(page).click();
  const own = place(page).getByRole('link', { name: 'Open in its own window' });
  await own.focus();
  await answers(page);
  await appFrame(page).evaluate(() => { (window as any).say({ say: 'ready' }); });
  await inside(page).getByText('ada in org').waitFor();
  await page.waitForTimeout(200);
  assert.equal(await own.evaluate((el: Element) => el === document.activeElement), true);
});

test('its frame may do what a mail client needs, and nothing of Deft', async (t) => {
  const { page } = await open(t, { at: '/apps/at/email' });
  await inside(page).getByText('ada in org').waitFor();
  assert.equal(await page.locator('iframe').getAttribute('allow'), 'clipboard-write');
  const can = await appFrame(page).evaluate(async () => ({
    deft: (() => { try { return Boolean(window.top!.document); } catch { return false; } })(),
    storage: localStorage.getItem('session'),
    camera: (document as any).featurePolicy.allowsFeature('camera'), microphone: (document as any).featurePolicy.allowsFeature('microphone'),
    place: (document as any).featurePolicy.allowsFeature('geolocation'), screen: (document as any).featurePolicy.allowsFeature('display-capture'),
    copy: (document as any).featurePolicy.allowsFeature('clipboard-write'),
    top: (() => { try { window.top!.location.href = 'https://other.example/'; return true; } catch { return false; } })(),
  }));
  assert.deepEqual(can, { deft: false, storage: 'kept', camera: false, microphone: false, place: false, screen: false, copy: true, top: false });
  assert.equal(new URL(page.url()).pathname, '/apps/at/email');
});

test('the look of Deft is told at once', async (t) => {
  const { page } = await open(t, { at: '/apps/at/email' });
  await inside(page).getByText('ada in org').waitFor();
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('menuitem', { name: 'Dark mode' }).click();
  await until(() => heard(page), [now(true), now(true, { look: 'dark' })], 'the new look');
});

test('it opens a place in Deft by its kind and id, only while it is shown', async (t) => {
  const { page, go } = await open(t, { at: '/apps/at/email' });
  await inside(page).getByText('ada in org').waitFor();
  const url = () => new URL(page.url()).pathname + new URL(page.url()).search;
  await inside(page).getByRole('button', { name: 'Open the task' }).click();
  await until(url, '/tasks?task=DEF-7', 'the task');
  await until(async () => (await heard(page)).length, 2, 'it is hidden now');
  await appFrame(page).evaluate(() => { (window as any).say({ say: 'open', what: 'event' }); (window as any).say({ say: 'ready' }); });
  await until(async () => (await heard(page)).length, 3, 'the word after it was heard');
  assert.equal(url(), '/tasks?task=DEF-7', 'a hidden app leads nowhere');
  await go('/apps/at/email');
  await until(async () => (await heard(page)).at(-1).shown, true, 'shown again');
  await appFrame(page).evaluate(() => { for (const words of [{ what: 'settings' }, { what: 'task', id: 7 }, { what: 'file', id: 'link' }, { what: 'task', id: 'a', to: 'https://other.example' }]) (window as any).say({ say: 'open', ...words }); (window as any).say({ say: 'open', what: 'task', id: 'x&new=1' }); });
  await until(url, '/tasks?task=x%26new%3D1', 'only the last one is a place');
});

test('words from another window, or another address, are not heard', async (t) => {
  const { page } = await open(t, { at: '/apps/at/email' });
  await inside(page).getByText('ada in org').waitFor();
  const words = { is: 'deft-app', v: 1, say: 'open', what: 'task', id: 'DEF-7' };
  // Deft's own window, the holder, a frame of the app inside of the app, and the app's own second window.
  await page.evaluate((data: unknown) => { window.postMessage(data, '*'); }, words);
  await page.frames().find((frame: any) => frame.url().includes('/app-holder'))!.evaluate((data: unknown) => { window.parent.postMessage(data, '*'); }, words).catch(() => undefined);
  await appFrame(page).evaluate((data: string) => new Promise<void>((done) => {
    const inner = document.body.appendChild(document.createElement('iframe'));
    inner.onload = () => { inner.contentWindow!.postMessage('go', '*'); };
    addEventListener('message', (event) => { if (event.data === 'said') done(); });
    inner.srcdoc = `<script>addEventListener('message', () => { window.top.postMessage(${data}, '*'); parent.postMessage('said', '*'); })</scr` + 'ipt>';
  }), JSON.stringify(words));
  assert.equal(new URL(page.url()).pathname, '/apps/at/email');
  // The right window with another address, the right address from another window, and both as they should be.
  const say = (data: unknown, origin: string, fromApp: boolean) => page.evaluate(([data, origin, fromApp]: [unknown, string, boolean]) => {
    const holder = document.querySelector<HTMLIFrameElement>('iframe[title="Email"]')!.contentWindow!;
    window.dispatchEvent(new MessageEvent('message', { data, origin, source: fromApp ? holder[0] : holder }));
  }, [data, origin, fromApp] as [unknown, string, boolean]);
  await say(words, 'https://mail.other.example', true);
  await say(words, EMAIL(), false);
  await say({ ...words, id: 'DEF-8' }, EMAIL(), true);
  await until(() => new URL(page.url()).search, '?task=DEF-8', 'only the last one was heard');
});

test('the frame holds that one address: it can’t be led to another', async (t) => {
  const { page } = await open(t, { at: '/apps/at/email' });
  await inside(page).getByText('ada in org').waitFor();
  const refused = page.waitForEvent('console', { predicate: (line: any) => /frame-src/.test(line.text()) });
  await appFrame(page).evaluate((at: string) => { setTimeout(() => { location.href = at; }, 0); }, `https://mail.other.example:${app.port}/`);
  assert.match((await refused).text(), /mail\.other\.example/);
  assert.ok(!page.frames().some((frame: any) => frame.url().startsWith(`https://mail.other.example:${app.port}/`)));
});

test('the row goes: the frame goes in the window where it is hidden, too', async (t) => {
  const { page, state, go } = await open(t, { at: '/apps/at/email' });
  await inside(page).getByText('ada in org').waitFor();
  await go('/tasks');
  await page.getByRole('heading', { name: 'Page /tasks' }).waitFor();
  state.rows = [];
  await deliver(page, 'address-app:changed', { app: 'email' });
  await place(page).waitFor({ state: 'detached' });
  await row(page).waitFor({ state: 'detached' });
  await go('/apps/at/email');
  await page.getByRole('heading', { name: 'This app is not here' }).waitFor();
  // Added again, it is not loaded before it is opened again.
  app.state.asked.length = 0;
  await go('/tasks');
  state.rows = [{ app: 'email', origin: EMAIL() }];
  await deliver(page, 'address-app:changed', { app: 'email' });
  await row(page).waitFor();
  assert.equal(await place(page).count(), 0);
  assert.equal(app.state.asked.length, 0);
});

test('another address is another frame; the same list, a failed read and a slow one leave it as it is', async (t) => {
  const { page, state } = await open(t, { at: '/apps/at/email' });
  await inside(page).getByText('ada in org').waitFor();
  await inside(page).getByLabel('Words').fill('Half a mail');
  const reads = () => state.calls.filter((call) => call === 'GET /api/address-apps').length;
  const again = async (change: () => void, what: string) => { const before = reads(); change(); await deliver(page, 'address-app:changed'); await until(() => reads() > before, true, what); };
  await again(() => {}, 'the same list');
  await again(() => { state.listStatus = 500; }, 'a failed read');
  let let_go = () => {};
  await again(() => { state.listStatus = 200; state.hold = new Promise((resolve) => { let_go = resolve; }); }, 'a read on its way');
  assert.equal(await inside(page).getByLabel('Words').inputValue(), 'Half a mail');
  assert.equal(app.state.asked.length, 1);
  state.rows = [{ app: 'email', origin: `https://post.team.example:${app.port}` }];
  let_go();
  await until(() => place(page).locator('header span').first().innerText(), `post.team.example:${app.port}`, 'the new address');
  await until(() => app.state.asked.length, 2, 'loaded from there');
  // What was wrong with one address says nothing about the next.
  const apart = await open(t, { at: '/apps/at/email', manner: 'own' });
  await apart.page.getByText(/belong to two sites/).waitFor();
  app.state.manner = 'ready';
  apart.state.rows = [{ app: 'email', origin: `https://post.team.example:${app.port}` }];
  await deliver(apart.page, 'address-app:changed');
  await inside(apart.page).getByText('ada in org').waitFor();
});

test('someone who became a guest, was removed, or missed the word: the list is asked again after a lost connection', async (t) => {
  for (const change of [(state: State) => { state.role = 'guest'; }, (state: State) => { state.listStatus = 403; }, (state: State) => { state.listStatus = 404; }, (state: State) => { state.rows = []; }]) {
    const { page, state, go } = await open(t, { at: '/apps/at/email' });
    await inside(page).getByText('ada in org').waitFor();
    await go('/tasks');
    change(state);
    await deliver(page, 'disconnect', 'transport close');
    await deliver(page, 'connect');
    await deliver(page, 'presence:init', []);
    await place(page).waitFor({ state: 'detached' });
    await row(page).waitFor({ state: 'detached' });
  }
});

test('somebody who was removed is cut off, and not let in again: the app goes all the same', async (t) => {
  const { page, state } = await open(t, { at: '/apps/at/email' });
  await inside(page).getByText('ada in org').waitFor();
  state.listStatus = 403;
  await deliver(page, 'disconnect', 'io server disconnect');
  await page.getByRole('heading', { name: 'This app is not here' }).waitFor();
  await place(page).waitFor({ state: 'detached' });
});

test('coming back while the list does not answer: the page says that it opens, and after three seconds it stands there as it was', async (t) => {
  const { page, state, go } = await open(t, { at: '/apps/at/email', clock: true });
  await inside(page).getByText('ada in org').waitFor();
  await go('/tasks');
  await until(async () => (await heard(page)).length, 2, 'hidden');
  let let_go = () => {};
  state.hold = new Promise((resolve) => { let_go = resolve; });
  await go('/apps/at/email');
  await place(page).getByRole('heading', { name: 'Email' }).waitFor();
  assert.equal(await page.getByText('Opening Email…').count(), 0, 'not for a moment');
  await page.clock.runFor(500);
  await page.getByText('Opening Email…').waitFor();
  await page.clock.runFor(2_600);
  await inside(page).getByText('ada in org').waitFor();
  assert.equal(await page.getByText('Opening Email…').count(), 0);
  state.rows = [];
  let_go();
  await page.getByRole('heading', { name: 'This app is not here' }).waitFor();
});

test('coming back, the frame is shown once the list says that it is still there', async (t) => {
  const { page, state, go } = await open(t, { at: '/apps/at/email' });
  await inside(page).getByText('ada in org').waitFor();
  await go('/tasks');
  await until(async () => (await heard(page)).length, 2, 'hidden');
  let let_go = () => {};
  state.hold = new Promise((resolve) => { let_go = resolve; });
  await go('/apps/at/email');
  await place(page).getByRole('heading', { name: 'Email' }).waitFor();
  assert.equal(await page.locator('iframe[title="Email"]').isVisible(), false);
  assert.equal((await heard(page)).length, 2);
  state.rows = [];
  let_go();
  await page.getByRole('heading', { name: 'This app is not here' }).waitFor();
});

test('an app that answers for the first time while the list is asked again hears who looks only after that', async (t) => {
  const { page, state, go } = await open(t, { at: '/apps/at/email', manner: 'silent', clock: true });
  await until(() => app.state.asked.length, 1, 'loaded');
  await page.clock.runFor(10_100);
  await page.getByText('Nothing answers').waitFor();
  await go('/tasks');
  let let_go = () => {};
  state.hold = new Promise((resolve) => { let_go = resolve; });
  await go('/apps/at/email');
  await until(() => app.state.asked.length, 2, 'loaded again');
  await answers(page);
  await appFrame(page).evaluate(() => { (window as any).say({ say: 'ready' }); });
  await page.waitForTimeout(200);
  assert.deepEqual(await heard(page), []);
  // Not when somebody leaves again before the answer, either.
  await go('/tasks');
  await page.getByRole('heading', { name: 'Page /tasks' }).waitFor();
  await page.waitForTimeout(200);
  assert.deepEqual(await heard(page), []);
  await go('/apps/at/email');
  state.rows = [];
  let_go();
  await page.getByRole('heading', { name: 'This app is not here' }).waitFor();
});

test('nobody else is there: a guest, a hosted install, an unknown app, no row', async (t) => {
  for (const [options, at] of [[{ role: 'guest' }, '/apps/at/email'], [{ state: { listStatus: 404 } }, '/apps/at/email'], [{}, '/apps/at/notes'], [{ rows: [] }, '/apps/at/email']] as Array<[Options, string]>) {
    const { page } = await open(t, { ...options, at });
    await page.getByRole('heading', { name: 'This app is not here' }).waitFor();
    assert.equal(await page.locator('iframe').count(), 0);
    if (at.endsWith('email')) assert.equal(await row(page).count(), 0);
    assert.ok(!(await page.content()).includes('email.team.example'), 'the page knows no address');
    assert.equal(app.state.asked.length, 0);
  }
});

test('an answer that is no list, or holds no address, leaves the rest of the menu as it is', async (t) => {
  for (const rows of [undefined, {}, [{ app: 'email' }], [{ app: 'email', origin: 'javascript:alert(1)' }], [{ app: 'email', origin: 'https://email.team.example/inbox' }]]) {
    const { page, state, errors } = await open(t, { state: { rows: rows as never } });
    await page.locator('aside').getByRole('link', { name: 'Tasks', exact: true }).waitFor();
    await until(() => state.calls.includes('GET /api/address-apps'), true, 'read');
    await page.getByRole('heading', { name: 'Page /tasks' }).waitFor();
    assert.deepEqual([await row(page).count(), errors], [0, []]);
  }
});

test('signing out: the frame is hidden at once, forgets its session, and only then goes', async (t) => {
  const { page, state } = await open(t, { at: '/apps/at/email' });
  await inside(page).getByText('ada in org').waitFor();
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  assert.equal(await page.locator('iframe').count(), 0);
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem('deft-access-token'), localStorage.getItem('deft-refresh-token')]), [null, null]);
  assert.ok(state.calls.includes('POST /api/auth/logout'));
  const own = await page.context().newPage();
  await own.goto(`${EMAIL()}/`);
  assert.equal(await own.evaluate(() => localStorage.getItem('session')), 'forgotten');
  await own.close();
  // The next person in this browser gets a frame of their own, once they open it.
  app.state.asked.length = 0;
  await page.getByRole('button', { name: 'As ben' }).click();
  await row(page).waitFor();
  assert.equal(app.state.asked.length, 0);
  await row(page).click();
  await inside(page).getByText('ben in org').waitFor();
  assert.deepEqual(await heard(page), [now(true, { person: 'ben' })]);
});

test('an app that does not answer holds a sign-out up for a second at most, and Deft’s tokens go at the press', async (t) => {
  const { page, state } = await open(t, { at: '/apps/at/email', manner: 'deaf', clock: true });
  await inside(page).getByText('ada in org').waitFor();
  await page.getByRole('button', { name: 'More options' }).click();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await until(() => page.evaluate(() => localStorage.getItem('deft-access-token')), null, 'no token');
  await until(() => page.locator('iframe[title="Email"]').isVisible(), false, 'hidden');
  await until(async () => (await heard(page)).at(-1), { is: 'deft', v: 1, say: 'out' }, 'the last word');
  assert.equal(await page.getByRole('heading', { name: 'Sign in' }).count(), 0);
  // Whatever still asks in that second does not make a session that ran out of it.
  assert.equal(await page.evaluate(() => document.body.inert), true, 'nothing can be pressed');
  state.calls.length = 0;
  await deliver(page, 'address-app:changed');
  assert.equal(await page.evaluate(() => Object.values(sessionStorage).some((one) => /apps\/at/.test(one))), false, 'the next person is not led here');
  await page.clock.runFor(990);
  assert.equal(await page.getByRole('heading', { name: 'Sign in' }).count(), 0);
  await page.clock.runFor(10);
  await page.clock.resume();
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  assert.deepEqual([new URL(page.url()).search.includes('expired'), state.calls.filter((call) => /address-apps/.test(call)), await page.evaluate(() => document.body.inert)], [false, [], false]);
});

const PUSH = 'https://push.example.test/here';
test('neither the app nor the end of this browser’s notifications answers: the tokens go at the press, and the sign-out is done after a second', async (t) => {
  const { session, page, state } = await open(t, { manner: 'deaf', clock: true, state: { unanswered: [] } });
  // The browser has a subscription, and never says that it has ended either.
  // Text, not a function: what compiles this file wraps functions in a helper the page does not have.
  await session.addInitScript(`
    const subscription = { endpoint: ${JSON.stringify(PUSH)}, toJSON: () => ({ keys: {} }), unsubscribe() { window.__pushEnds = true; return new Promise(() => {}); } };
    const registration = { pushManager: { getSubscription: async () => { window.__pushRead = true; return subscription; } }, getNotifications: async () => [], active: { postMessage() {} } };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { getRegistration: async () => registration, register: async () => registration, ready: Promise.resolve(registration), addEventListener() {}, removeEventListener() {} } });
  `);
  await page.goto(`${DEFT()}/apps/at/email`);
  await inside(page).getByText('ada in org').waitFor();
  await until(() => page.evaluate(() => (window as any).__pushRead), true, 'the page knows the subscription');
  await page.getByRole('button', { name: 'More options' }).click();
  await page.clock.pauseAt(new Date(Date.now() + 120_000));
  // In the step of the press itself, before anything can have answered.
  const atThePress = await page.getByRole('menuitem', { name: 'Log out' }).evaluate((item: HTMLElement) => {
    item.click();
    return { tokens: [localStorage.getItem('deft-access-token'), localStorage.getItem('deft-refresh-token')], pushEnds: (window as any).__pushEnds, inert: document.body.inert };
  });
  assert.deepEqual(atThePress, { tokens: [null, null], pushEnds: true, inert: true });
  await until(() => page.locator('iframe[title="Email"]').isVisible(), false, 'hidden');
  await until(async () => (await heard(page)).at(-1), { is: 'deft', v: 1, say: 'out' }, 'the app is told');
  // The request names the subscription, so the server ends it although the browser says nothing.
  const endpoint_hash = createHash('sha256').update(PUSH).digest('hex');
  await until(() => state.unanswered, [{ refreshToken: token('ada'), endpoint_hash }], 'one request, sent at the press');
  await page.clock.runFor(990);
  assert.equal(await page.getByRole('heading', { name: 'Sign in' }).count(), 0, 'the app has its second');
  await page.clock.runFor(60);
  // The clock stands still from here: what comes now has waited for nothing else.
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  assert.deepEqual([await page.locator('iframe').count(), await page.evaluate(() => document.body.inert)], [0, false]);
});

/** Signed out with the clock standing still, in front of an app that does not answer: the second lasts until the test ends it. */
async function inTheSecond(page: any, options = {}) {
  await inside(page).getByText('ada in org').waitFor();
  await page.clock.pauseAt(new Date(Date.now() + 2_000));
  await page.evaluate((given: object) => { void (window as any).__deftLogout(given); }, options);
  await until(async () => (await heard(page)).at(-1), { is: 'deft', v: 1, say: 'out' }, 'the app is told');
}

test('from the press of a sign-out no call rings and no message shows, and a call that was on ends without a complaint', async (t) => {
  const { page, errors } = await open(t, { at: '/apps/at/email', manner: 'deaf', clock: true });
  const ring = (id: string, by: string) => deliver(page, 'huddle:ring', { huddle_id: id, space_id: `room-${id}`, space_name: 'Studio', created_by_name: by, participants: [{ user_id: 'ben', name: by, muted: false }] });
  await inside(page).getByText('ada in org').waitFor();
  await page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream; });
  await ring('one', 'Ben');
  await page.getByRole('button', { name: 'Join', exact: true }).click();
  await until(() => page.evaluate(() => (window as any).__deftEmitted().includes('huddle:join')), true, 'the call is asked for');
  await inTheSecond(page);
  assert.equal(await page.evaluate(() => (window as any).__deftSocketToken), undefined, 'the connection is closed, and nothing opened it again');
  await ring('two', 'Cleo');
  await page.clock.runFor(500);
  assert.deepEqual([await page.getByText('Cleo').count(), await page.getByText('disconnected').count()], [0, 0]);
  assert.equal(await page.getByRole('heading', { name: 'Sign in' }).count(), 0, 'the app still has its second');
  await page.clock.runFor(600);
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  assert.deepEqual(errors, []);
});

test('a list of apps that comes in while a sign-out waits brings no new frame, and takes none away', async (t) => {
  const { page, state } = await open(t, { at: '/apps/at/email', manner: 'deaf', clock: true });
  await inside(page).getByText('ada in org').waitFor();
  let answer = () => {};
  state.hold = new Promise((resolve) => { answer = resolve; });
  state.calls.length = 0;
  await deliver(page, 'address-app:changed');
  await until(() => state.calls, ['GET /api/address-apps'], 'the list is asked for before the press');
  await inTheSecond(page);
  app.state.asked.length = 0;
  state.rows = [{ app: 'email', origin: `https://post.team.example:${app.port}` }];
  const came = page.waitForResponse(`${API}/api/address-apps`);
  answer();
  await (await came).finished();
  await page.clock.runFor(500);
  // The page has it by now, and a frame of the new address would have been asked for.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual([app.state.asked, await page.locator('iframe[title="Email"]').count(), Boolean(appFrame(page))], [[], 1, true]);
  await page.clock.runFor(600);
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  assert.equal(await page.locator('iframe').count(), 0);
});

test('a window shown again while its sign-out waits leaves the app its second, and goes where the sign-out leads', async (t) => {
  const { page } = await open(t, { at: '/apps/at/email', manner: 'deaf', clock: true });
  await inside(page).getByText('ada in org').waitFor();
  // Where it leads, as asked for: the layout, with nobody signed in, goes to the sign-in page after it.
  await page.evaluate(() => { const went: string[] = (window as any).__went = []; const { replaceState } = history; history.replaceState = (data, title, url) => { went.push(new URL(String(url), location.href).search); replaceState.call(history, data, title, url); }; });
  await inTheSecond(page, { destination: '/login?next=here' });
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await page.clock.runFor(900);
  assert.deepEqual([await page.locator('iframe[title="Email"]').count(), await page.getByRole('heading', { name: 'Sign in' }).count()], [1, 0]);
  await page.clock.runFor(200);
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
  assert.deepEqual(await page.evaluate(() => (window as any).__went), ['?next=here']);
});

test('somebody who signs in in another window while a sign-out waits is shown here, with a frame of their own', async (t) => {
  const { page } = await open(t, { at: '/apps/at/email', manner: 'deaf', clock: true });
  await inTheSecond(page);
  await page.evaluate((value: string) => {
    localStorage.setItem('deft-access-token', value);
    localStorage.setItem('deft-refresh-token', value);
    document.dispatchEvent(new Event('visibilitychange'));
  }, token('ben'));
  await inside(page).getByText('ben in org').waitFor();
  await page.clock.runFor(1000);
  assert.deepEqual([await place(page).count(), await page.getByRole('heading', { name: 'Sign in' }).count(), await page.evaluate(() => Boolean((window as any).__deftSocketToken))], [1, 0, true]);
});

test('without such a frame a sign-out waits for nothing', async (t) => {
  const { page } = await open(t, { clock: true });
  await page.getByRole('button', { name: 'More options' }).click();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  await page.getByRole('menuitem', { name: 'Log out' }).click();
  await page.clock.runFor(1);
  await page.getByRole('heading', { name: 'Sign in' }).waitFor();
});

test('when it can’t be shown inside: the words say why, and the way out names the person', async (t) => {
  const cases: Array<[Options, RegExp]> = [
    [{ manner: 'own' }, /belong to two sites, so a sign-in would not hold in here\. Give it a name next to Deft’s, like email\.team\.example\./],
    [{ rows: [{ app: 'email', origin: 'http://127.0.0.1:8790' }] }, /is on this computer/],
    [{ rows: [{ app: 'email', origin: 'https://team.example:8443' }] }, /same name as Deft/],
  ];
  for (const [options, why] of cases) {
    const { page, state } = await open(t, { ...options, at: '/apps/at/email' });
    await page.getByRole('heading', { name: 'Email opens in its own window.' }).waitFor();
    assert.match(await place(page).innerText(), why);
    const link = place(page).getByRole('link', { name: /^Open Email/ });
    assert.deepEqual([await link.getAttribute('href'), await link.getAttribute('rel')], [`${state.rows[0]!.origin}/for#ada.org`, 'noopener noreferrer']);
    assert.equal(await page.locator('iframe').count(), 0);
  }
});

test('on this computer the row in the menu opens it in its own window', async (t) => {
  const { page } = await open(t, { rows: [{ app: 'email', origin: 'http://127.0.0.1:8790' }] });
  assert.deepEqual([await row(page).getAttribute('href'), await row(page).getAttribute('target'), await row(page).getAttribute('rel')], ['http://127.0.0.1:8790/for#ada.org', '_blank', 'noopener noreferrer']);
});

test('a browser that does not say what it asks for gets the words without a wait', async (t) => {
  const { page, session, go } = await open(t);
  // As such a browser gets it: proxy.ts answers 404, a page of Deft with nothing in it.
  const answer = proxy(new NextRequest(`${DEFT()}/app-holder?at=${encodeURIComponent(EMAIL())}`, { headers: { host: 'team.example' } }));
  assert.equal(answer.status, 404);
  await session.route('**/app-holder**', async (route: any) => route.fulfill({ status: 404, headers: Object.fromEntries(answer.headers), body: await answer.clone().text() }));
  await go('/apps/at/email');
  await page.getByText('This browser can’t show it inside Deft.').waitFor();
  // A page of the proxy in its place, while Deft starts anew, says nothing about the browser.
  await go('/tasks');
  await page.getByRole('heading', { name: 'Page /tasks' }).waitFor();
  await session.unroute('**/app-holder**');
  await session.route('**/app-holder**', (route: any) => route.fulfill({ status: 502, contentType: 'text/html', body: '<title>502 Bad Gateway</title>' }));
  await go('/apps/at/email');
  await until(() => page.frames().find((one: any) => one.url().includes('/app-holder'))?.title(), '502 Bad Gateway', 'its page is there');
  await page.waitForTimeout(200);
  await page.getByText('Opening Email…').waitFor();
  assert.equal(await page.getByText('This browser can’t show it inside Deft.').count(), 0);
  await session.unroute('**/app-holder**');
  await page.reload();
  await inside(page).getByText('ada in org').waitFor();
  // The next time it is opened, it is tried again.
  await session.route('**/app-holder**', async (route: any) => route.fulfill({ status: 404, headers: Object.fromEntries(answer.headers), body: await answer.clone().text() }));
  await page.reload();
  await page.getByText('This browser can’t show it inside Deft.').waitFor();
  await go('/tasks');
  await page.getByRole('heading', { name: 'Page /tasks' }).waitFor();
  await session.unroute('**/app-holder**');
  await go('/apps/at/email');
  await inside(page).getByText('ada in org').waitFor();
});

test('nothing answers for ten seconds: try again, or its own window; a late answer still counts', async (t) => {
  const { page } = await open(t, { at: '/apps/at/email', manner: 'silent', clock: true });
  await page.getByText('Opening Email…').waitFor();
  await until(() => app.state.asked.length, 1, 'loaded');
  await page.clock.runFor(9_000);
  assert.equal(await page.getByText('Nothing answers').count(), 0);
  await page.clock.runFor(1_500);
  await page.getByRole('heading', { name: `Nothing answers at email.team.example:${app.port}. Either it is not running, or it belongs to another Deft.` }).waitFor();
  assert.equal(await place(page).getByRole('link', { name: 'Open in its own window' }).count(), 2);
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('Opening Email…').waitFor();
  await until(() => app.state.asked.length, 2, 'loaded again');
  await answers(page);
  await page.clock.runFor(10_500);
  await page.getByText('Nothing answers').waitFor();
  await appFrame(page).evaluate(() => { (window as any).say({ say: 'ready' }); });
  await inside(page).getByText('ada in org').waitFor();
  assert.equal(await page.getByText('Nothing answers').count(), 0);
});

test('one that did not answer leads nowhere, and is tried again when the person comes back to it', async (t) => {
  const { page, go } = await open(t, { at: '/apps/at/email', manner: 'silent', clock: true });
  await until(() => app.state.asked.length, 1, 'loaded');
  await inside(page).locator('#open').waitFor({ state: 'attached' });
  await appFrame(page).evaluate(() => { (window as any).say({ say: 'open', what: 'task', id: 'DEF-7' }); });
  await page.clock.runFor(10_500);
  await page.getByText('Nothing answers').waitFor();
  assert.equal(new URL(page.url()).pathname, '/apps/at/email', 'nobody sees it yet');
  await go('/tasks');
  app.state.manner = 'ready';
  await go('/apps/at/email');
  await inside(page).getByText('ada in org').waitFor();
  assert.equal(await page.getByText('Nothing answers').count(), 0);
});

const card = (page: any) => page.getByRole('region', { name: 'Runs on your own server' });
const dialog = (page: any) => page.getByRole('dialog');
const SETTINGS = '/settings/apps';

test('an owner sets it up: the address, what to type, a check, and then it is there for everybody', async (t) => {
  const { page, state, errors } = await open(t, { at: SETTINGS, role: 'owner', rows: [], state: { api: 'https://api.team.example' } });
  assert.match(await card(page).innerText(), /Email\n+Not added yet\n+Preview\. Your inbox next to your work, on a server of your own\./);
  assert.equal(await row(page).count(), 0);
  await card(page).getByRole('button', { name: 'Set up Email' }).click();
  const field = dialog(page).getByLabel('Where will Email be?');
  assert.equal(await field.inputValue(), 'https://email.team.example', 'a proposal');
  assert.equal(await field.evaluate((el: Element) => el === document.activeElement), true);
  assert.match(await dialog(page).innerText(), /The name must lead to your server, and your proxy must pass it on to Email\. How: the guide/);
  assert.match(await dialog(page).innerText(), /Email is told which member is looking\. It gets nothing else from Deft unless that member allows it\./);
  assert.equal(await dialog(page).getByRole('button', { name: /^Add it/ }).count(), 0, 'first the check');
  for (const its of ['https://api.team.example', 'https://live.team.example']) {
    await field.fill(its);
    await field.press('Enter');
    await dialog(page).getByText(/^This is an address of Deft itself\./).waitFor();
    assert.equal(await dialog(page).getByRole('region', { name: 'What to type on your server' }).count(), 0);
  }
  await field.fill(` ${EMAIL()}/ `);
  assert.equal(await dialog(page).getByRole('region', { name: 'What to type on your server' }).innerText(), [
    'git clone -c advice.detachedHead=false --branch mail-v0.3.0 https://github.com/Maneek21/deft-email', 'cd deft-email/mail', `echo DEFT_URL=${DEFT()} >> .env`, 'echo DEFT_API_URL=https://api.team.example >> .env',
    `echo DEFT_EMAIL_URL=${EMAIL()} >> .env`, 'echo DEFT_EMAIL_WORKSPACE=org >> .env', 'docker compose up -d --wait',
  ].join('\n'));
  await dialog(page).getByRole('button', { name: 'Copy' }).click();
  await dialog(page).getByRole('button', { name: 'Copied' }).waitFor();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^git clone .*\ncd .*\necho DEFT_URL=/);

  await field.press('Enter');
  await dialog(page).getByText('Email answers.').waitFor();
  assert.equal(app.state.asked.length, 1);
  assert.equal(await page.locator('iframe').count(), 0, 'the check leaves nothing behind');
  await dialog(page).getByRole('button', { name: 'Add it for everybody' }).click();
  await dialog(page).getByText('Keep the key').waitFor();
  assert.match(await dialog(page).innerText(), /Without it nobody can open a backup\./);
  assert.equal(await dialog(page).getByRole('region', { name: 'What to type to see the key' }).innerText(), 'docker compose exec email cat /key/master.key');
  assert.deepEqual(state.rows, [{ app: 'email', origin: EMAIL() }]);
  await dialog(page).getByRole('button', { name: 'Done' }).click();
  await until(() => card(page).getByRole('button', { name: 'Change address of Email' }).evaluate((el: Element) => el === document.activeElement), true, 'the focus stays at its card');
  assert.match(await card(page).innerText(), new RegExp(`Added\\n+email\\.team\\.example:${app.port}`));
  const lines = await card(page).getByRole('link', { name: 'Open' }).evaluate((el: Element) => { const range = document.createRange(); range.selectNodeContents(el); return range.getClientRects().length; });
  assert.equal(lines, 1, 'its button is one line');
  await page.getByRole('link', { name: 'Back to workspace' }).click();
  await row(page).waitFor();
  assert.deepEqual(errors, []);
});

test('what to type on the server wraps inside its box on a phone and a desktop, and is copied as it is', async (t) => {
  const { page } = await open(t, { at: SETTINGS, role: 'owner', rows: [] });
  await card(page).getByRole('button', { name: 'Set up Email' }).click();
  const box = dialog(page).getByRole('region', { name: 'What to type on your server' });
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 800 });
    const [inside, needed] = await box.evaluate((pre: HTMLElement) => [pre.clientWidth, pre.scrollWidth]);
    assert.ok(needed <= inside, `${width}: ${needed} in ${inside}`);
  }
  await dialog(page).getByRole('button', { name: 'Copy' }).click();
  await dialog(page).getByRole('button', { name: 'Copied' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), [
    'git clone -c advice.detachedHead=false --branch mail-v0.3.0 https://github.com/Maneek21/deft-email', 'cd deft-email/mail', `echo DEFT_URL=${DEFT()} >> .env`,
    'echo DEFT_EMAIL_URL=https://email.team.example >> .env', 'echo DEFT_EMAIL_WORKSPACE=org >> .env', 'docker compose up -d --wait',
  ].join('\n'));
});

test('a check that fails says why, and it can be added all the same; another address needs another check', async (t) => {
  const { page, state } = await open(t, { at: SETTINGS, role: 'owner', rows: [], manner: 'silent', clock: true });
  await card(page).getByRole('button', { name: 'Set up Email' }).click();
  const field = dialog(page).getByLabel('Where will Email be?');
  const check = dialog(page).getByRole('button', { name: /^Check/ });
  await field.fill(EMAIL());
  await check.click();
  await until(() => app.state.asked.length, 1, 'asked');
  await page.clock.runFor(10_100);
  await dialog(page).getByText(`Nothing answers at email.team.example:${app.port}. Either it is not running, or it belongs to another Deft.`).waitFor();
  await dialog(page).getByRole('button', { name: 'Add it all the same' }).waitFor();
  await field.fill('https://post.team.example');
  assert.equal(await dialog(page).getByRole('button', { name: /^Add it/ }).count(), 0);
  // Two sites: the app says so itself.
  app.state.manner = 'own';
  await field.fill(EMAIL());
  await check.click();
  await dialog(page).getByText(/belong to two sites/).waitFor();
  // The same name as Deft on another port is not even asked.
  app.state.asked.length = 0;
  await field.fill('https://team.example:8443');
  await check.click();
  await dialog(page).getByText(/It has the same name as Deft/).waitFor();
  assert.equal(app.state.asked.length, 0);
  await dialog(page).getByRole('button', { name: 'Add it all the same' }).click();
  await dialog(page).getByText('Keep the key').waitFor();
  assert.deepEqual(state.rows, [{ app: 'email', origin: 'https://team.example:8443' }]);
});

test('an address that cannot be one is refused with what to do, before anything is asked', async (t) => {
  const { page, state } = await open(t, { at: SETTINGS, role: 'owner', rows: [] });
  await card(page).getByRole('button', { name: 'Set up Email' }).click();
  const field = dialog(page).getByLabel('Where will Email be?');
  for (const [address, says] of [[`${EMAIL()}/inbox`, /only the address itself/], ['http://email.team.example', /begin with https/], ['https://*', /letters, digits, hyphens/], [DEFT(), /address of Deft itself/], ['', /not an address/]] as const) {
    await field.fill(address);
    await field.press('Enter');
    assert.match(await dialog(page).getByRole('alert').innerText(), says, address);
    assert.equal(await field.getAttribute('aria-invalid'), 'true');
    assert.equal(await dialog(page).getByRole('region').count(), 0, 'nothing to type for it');
  }
  await field.fill(EMAIL());
  assert.equal(await dialog(page).getByRole('alert').count(), 0);
  assert.equal(app.state.asked.length, 0);
  assert.deepEqual(state.calls.filter((call) => /PUT/.test(call)), []);
});

test('change the address and remove it, each from the card', async (t) => {
  const { page, state } = await open(t, { at: SETTINGS, role: 'owner' });
  await card(page).getByRole('button', { name: 'Change address of Email' }).click();
  const field = dialog(page).getByLabel('Where will Email be?');
  assert.equal(await field.inputValue(), EMAIL());
  assert.equal(await dialog(page).getByRole('region').count(), 0, 'nothing to type for the address it has');
  await field.fill(`https://post.team.example:${app.port}`);
  assert.equal(await dialog(page).getByRole('region', { name: 'What to type on your server' }).innerText(), ['cd deft-email/mail', `echo DEFT_EMAIL_URL=https://post.team.example:${app.port} >> .env`, 'docker compose up -d --wait'].join('\n'), 'it is there already, and so are its other settings');
  await dialog(page).getByRole('button', { name: 'Check' }).click();
  await dialog(page).getByText('Email answers.').waitFor();
  await dialog(page).getByRole('button', { name: 'Save the address' }).click();
  await dialog(page).waitFor({ state: 'detached' });
  await card(page).getByText(`Email is at post.team.example:${app.port}.`).waitFor();
  await card(page).getByRole('button', { name: 'Remove Email' }).click();
  assert.match(await dialog(page).innerText(), /Nothing on its own server is touched/);
  await dialog(page).getByRole('button', { name: 'Cancel' }).click();
  assert.equal(state.rows.length, 1);
  await card(page).getByRole('button', { name: 'Remove Email' }).click();
  await dialog(page).getByRole('button', { name: 'Remove' }).click();
  await card(page).getByText('Email is removed.').waitFor();
  await card(page).getByRole('button', { name: 'Set up Email' }).waitFor();
  assert.deepEqual(state.rows, []);
});

test('an answer that comes late does not bring back what somebody else has removed meanwhile', async (t) => {
  const { page, state } = await open(t, { at: SETTINGS, role: 'owner' });
  await card(page).getByRole('button', { name: 'Change address of Email' }).click();
  await dialog(page).getByLabel('Where will Email be?').fill(`https://post.team.example:${app.port}`);
  await dialog(page).getByRole('button', { name: 'Check' }).click();
  await dialog(page).getByText('Email answers.').waitFor();
  let let_go = () => {};
  state.holdWrite = new Promise((resolve) => { let_go = resolve; });
  await dialog(page).getByRole('button', { name: 'Save the address' }).click();
  await until(() => state.rows[0]?.origin, `https://post.team.example:${app.port}`, 'saved');
  await dialog(page).getByLabel('Where will Email be?').press('Enter');
  assert.equal(await dialog(page).getByText('Email answers.').count(), 1, 'no other check begins while it is being saved');
  state.rows = [];
  await deliver(page, 'address-app:changed');
  await page.getByText('Not added yet').waitFor();
  let_go();
  await dialog(page).waitFor({ state: 'detached' });
  await card(page).getByText('Not added yet').waitFor();
  assert.equal(await card(page).getByText(/^Email is at/).count(), 0);
});

test('the window looks at Deft’s own address first', async (t) => {
  // Plain http that others can open: https comes first, and there is nothing to type.
  const plain = await open(t, { at: SETTINGS, role: 'owner', rows: [], state: { deftUrl: 'http://192.168.1.5:3000' } });
  await card(plain.page).getByRole('button', { name: 'Set up Email' }).click();
  assert.match(await dialog(plain.page).innerText(), /Email needs your Deft to have https first\. How: the guide/);
  assert.equal(await dialog(plain.page).getByRole('link').getAttribute('href'), 'https://github.com/Maneek21/Deft/blob/master/docs/self-hosting-vps-domain-https.md');
  assert.equal(await dialog(plain.page).getByRole('textbox').count(), 0);

  // A bare number has no name to put another in front of.
  const number = await open(t, { at: SETTINGS, role: 'owner', rows: [], state: { deftUrl: 'https://192.168.1.5' } });
  await card(number.page).getByRole('button', { name: 'Set up Email' }).click();
  assert.equal(await dialog(number.page).getByLabel('Where will Email be?').inputValue(), '');

  // On this computer: no check and nothing for a server.
  const here = await open(t, { at: SETTINGS, role: 'owner', rows: [], state: { deftUrl: 'http://localhost:3000', local: true } });
  await card(here.page).getByRole('button', { name: 'Set up Email' }).click();
  assert.match(await dialog(here.page).innerText(), /Email on this computer: start it with one line \(the guide[\s\S]*\), then type the address that it shows\./);
  assert.match(await dialog(here.page).innerText(), /Email keeps its number\. Should it ever show another one, change it here\./);
  assert.equal(await dialog(here.page).getByRole('button', { name: /^Check/ }).count(), 0);
  assert.equal(await dialog(here.page).getByRole('region').count(), 0);
  await dialog(here.page).getByLabel('Where is Email?').fill('http://127.0.0.1:8790');
  await dialog(here.page).getByRole('button', { name: 'Add it' }).click();
  await dialog(here.page).getByText('Keep the key').waitFor();
  assert.deepEqual(here.state.rows, [{ app: 'email', origin: 'http://127.0.0.1:8790' }]);
  assert.equal(app.state.asked.length, 0);
});

test('a member sees the card without its buttons; a guest and a hosted install see nothing', async (t) => {
  const member = await open(t, { at: SETTINGS });
  assert.deepEqual(await card(member.page).getByRole('button').count(), 0);
  await card(member.page).getByRole('link', { name: 'Open' }).click();
  await inside(member.page).getByText('ada in org').waitFor();
  const none = await open(t, { at: SETTINGS, rows: [] });
  assert.match(await card(none.page).innerText(), /Owners and admins add apps\./);
  for (const options of [{ role: 'guest' }, { state: { listStatus: 404 } }] as Options[]) {
    const { page } = await open(t, { ...options, at: SETTINGS });
    await page.getByRole('heading', { name: 'Apps', exact: true }).waitFor();
    await page.getByText(options.role ? 'Apps aren’t available to guests' : 'No apps installed yet').waitFor();
    assert.equal(await card(page).count(), 0);
  }
});
