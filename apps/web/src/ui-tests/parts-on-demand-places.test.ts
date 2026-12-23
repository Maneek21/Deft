/** CI only (a browser). The places that fetch a part when it is needed, each with its real part held back, refused or let through: the bell, a call, the side menu's apps, and /task in Chat. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { build } = require('esbuild');
const { chromium } = require('playwright');
const { response: APPS } = JSON.parse(readFileSync(path.join(web, 'src/lib/fixtures/email-e2-2-app-navigation.json'), 'utf8'))['/api/apps'];

const SHELL = `
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { setActiveSessionCacheScope } from './src/lib/session-cache';
import { NotificationBell } from './src/components/notification-bell';
import { Toasts } from './src/components/toast';
import { callParts, loadCallParts } from './src/lib/call-parts';
import { useHuddle } from './src/hooks/use-huddle';
import { useAppNavigation, useAppRealtime } from './src/hooks/use-app-navigation';
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
window.loadCallParts = loadCallParts;
window.microphones = [];
navigator.mediaDevices.getUserMedia = async () => {
  const { stream } = new AudioContext().createMediaStreamDestination();
  window.microphones.push(...stream.getTracks());
  return stream;
};
function Call() {
  const { active, error, busy, startHuddle } = useHuddle(true, 'u-priya');
  return <section aria-label="Call"><button disabled={busy} onClick={() => startHuddle('s1')}>Start a call</button>
    <p>{active && callParts()?.Screen ? 'In the call' : error?.message}</p></section>;
}
function Apps() {
  const { navigation, error, isLoading } = useAppNavigation();
  useAppRealtime();
  return <nav aria-label="Apps" aria-busy={isLoading}>{error ? 'Failed' : navigation.map((item) => <a key={item.key}>{item.app_name}</a>)}</nav>;
}
createRoot(document.getElementById('root')).render(<><NotificationBell /><input aria-label="Elsewhere" /><Call /><Apps /><div style={{ position: 'fixed', right: 16, bottom: 16, width: 'min(360px, calc(100vw - 32px))' }}><Toasts /></div></>);`;
const CHAT = `import './test/mounted/defty-chat-harness'; import './test/mounted/toasts';
import { SPACES } from './test/mounted/deft-chat-fixtures';
import { keepOnlyChatDraftsFor } from './src/lib/chat-drafts';
SPACES.push({ ...SPACES[0], id: 's2', name: 'press' });
keepOnlyChatDraftsFor({ orgId: 'org-1', userId: 'u-priya' });`;

let browser: any;
let css = '';
/** What a page may ask for, and which source file each piece begins with. */
const served = new Map<string, { text: string; part?: string }>();
before(async () => {
  for (const [name, contents] of [['shell', SHELL], ['chat', CHAT]] as const) {
    const { outputFiles, metafile } = await build({
      stdin: { contents, resolveDir: web, sourcefile: `${name}.tsx`, loader: 'tsx' }, entryNames: name, chunkNames: `${name}-[name]-[hash]`,
      bundle: true, write: false, metafile: true, splitting: true, outdir: path.join(web, 'out'), absWorkingDir: web, platform: 'browser', format: 'esm', jsx: 'automatic', logLevel: 'silent', loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_FEATURE_APPS': '"true"' },
      alias: {
        'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
        '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
        '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
        '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
        '@': path.join(web, 'src'),
      },
      // It needs Node's own modules, which Next adds. No call here has a second person to connect to.
      plugins: [{ name: 'no-peers', setup(b: any) {
        b.onResolve({ filter: /^simple-peer$/ }, () => ({ path: 'simple-peer', namespace: 'no-peers' }));
        b.onLoad({ filter: /.*/, namespace: 'no-peers' }, () => ({ contents: 'export default class {}' }));
      } }],
    });
    for (const file of outputFiles) {
      served.set(path.basename(file.path), { text: file.text, part: metafile.outputs[path.relative(web, file.path)]?.entryPoint });
    }
  }
  css = `${await appStyles(['src/components', 'src/app/(app)/chat'])}\n#root{height:100dvh}`;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

const PANEL = 'src/components/notification-panel.tsx';
const FORM = 'src/components/task-from-chat.tsx';
const SCREEN = 'src/components/huddle-overlay.tsx';
const CHECK = 'src/lib/apps.ts';

/** Opens a page where the source file `part` comes only as `answer` says; `asked` counts how often it was asked for. */
async function open(t: any, entry: 'shell' | 'chat', part: string, { apps = { apps: [] } as unknown, width = 1280, first = 'come' as 'come' | 'fail' | 'wait' } = {}) {
  assert.ok([...served.values()].some((file) => file.part === part), `${part} is a piece of its own`);
  const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { width, height: 800 } });
  t.after(() => context.close());
  await context.addInitScript('globalThis.__name = (value) => value; globalThis.process = { env: { NODE_ENV: "test" } };');
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  const net = { answer: first, asked: 0, release: () => {} };
  const released = new Promise<void>((resolve) => { net.release = resolve; });
  await page.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    const file = served.get(path.basename(url.pathname));
    if (!file) {
      return route.fulfill(url.pathname === '/chat' ? { contentType: 'text/html', body: appHtml({ theme: 'light', css }).replace('</body>', `<script type="module" src="/${entry}.js"></script></body>`) } : { status: 404, body: '' });
    }
    if (file.part === part) {
      net.asked += 1;
      if (net.answer === 'fail') return route.fulfill({ status: 404, body: '' });
      if (net.answer === 'wait') await released;
    }
    return route.fulfill({ contentType: 'text/javascript', body: file.text }).catch(() => {});
  });
  await page.addInitScript((answer: unknown) => {
    (window as any).read = [];
    (window as any).apps = answer;
    (window as any).__deftApiOverride = (_method: string, url: string) => {
      (window as any).read.push(url);
      if (url === '/api/apps') return (window as any).apps === 'refused' ? { status: 500, body: {} } : { body: structuredClone((window as any).apps) };
      if (url === '/api/apps/navigation') return { body: { navigation: [] } };
      if (url === '/api/attention') return { body: { items: [], next_cursor: null, counts: { needs_you: { count: 0, unseen: 0 }, updates: { count: 0, unseen: 0 } } } };
      if (url === '/api/projects') return { body: [{ id: 'p1', name: 'Book fair', prefix: 'FAIR', linked_to_space: true }] };
      return undefined;
    };
  }, apps);
  await page.goto('http://127.0.0.1/chat?space=s1');
  return { page, net, errors };
}
const settle = (page: any) => page.waitForTimeout(150);
const until = async (done: () => boolean) => { for (let i = 0; i < 160 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 50)); assert.ok(done()); };

// ── The bell ──

const bellOf = (page: any) => ({ bell: page.getByRole('button', { name: 'Notifications', exact: true }), panel: page.getByRole('dialog', { name: 'Notifications' }) });

test('the bell: the pointer on it fetches the panel, and the press opens it without asking again', async (t) => {
  const { page, net, errors } = await open(t, 'shell', PANEL);
  const { bell, panel } = bellOf(page);
  await bell.waitFor();
  assert.equal(net.asked, 0);
  await bell.hover();
  await until(() => net.asked === 1);
  await settle(page);
  assert.equal(await panel.count(), 0);
  await bell.click();
  await panel.getByText('Nothing is waiting on you.').waitFor();
  assert.equal(await bell.getAttribute('aria-expanded'), 'true');
  await bell.click();
  await panel.waitFor({ state: 'detached' });
  assert.equal(net.asked, 1);
  assert.deepEqual(errors, []);
});

test('the bell on a slow network: it shows that it is busy, and a second press does not take the first one back', async (t) => {
  const { page, net, errors } = await open(t, 'shell', PANEL, { first: 'wait' });
  const { bell, panel } = bellOf(page);
  await bell.click();
  await page.locator('[aria-label="Notifications"][aria-busy="true"]').waitFor();
  assert.equal(await bell.evaluate((el: Element) => getComputedStyle(el, '::before').width), '12px', 'a ring in place of the bell');
  assert.equal(await bell.getAttribute('aria-expanded'), 'false');
  await bell.click();
  await settle(page);
  assert.equal(await bell.getAttribute('aria-busy'), 'true');
  net.release();
  await panel.waitFor();
  assert.equal(await bell.getAttribute('aria-busy'), null);
  assert.equal(await bell.locator('svg').isVisible(), true);
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'dialog');
  assert.equal(net.asked, 1);
  // Search closes it as it always did.
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('deft:search-opened')));
  await panel.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

for (const [what, goOn] of [
  ['a press elsewhere', async (page: any) => { await page.getByLabel('Elsewhere').click(); }],
  ['typing elsewhere', async (page: any) => { await page.getByLabel('Elsewhere').focus(); await page.keyboard.type('Hello'); }],
  ['Search', async (page: any) => { await page.evaluate(() => document.dispatchEvent(new CustomEvent('deft:search-opened'))); }],
  ['another page', async (page: any) => { await page.evaluate(() => (window as any).__deftRouter.push('/tasks')); }],
] as const) {
  test(`the bell on a slow network: ${what} means that the panel does not open later`, async (t) => {
    const { page, net, errors } = await open(t, 'shell', PANEL, { first: 'wait' });
    const { bell, panel } = bellOf(page);
    await bell.click();
    await page.locator('[aria-label="Notifications"][aria-busy="true"]').waitFor();
    await goOn(page);
    await page.locator('[aria-label="Notifications"]:not([aria-busy])').waitFor();
    const at = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    net.release();
    await settle(page);
    assert.equal(await panel.count(), 0);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), at);
    // Wanted again, it is there.
    await bell.click();
    await panel.waitFor();
    assert.deepEqual(errors, []);
  });
}

for (const width of [1280, 320]) {
  test(`${width} px: when the bell's panel did not load, "Try again" opens it without a new page`, async (t) => {
    const { page, net } = await open(t, 'shell', PANEL, { first: 'fail', width });
    const { bell, panel } = bellOf(page);
    await page.evaluate(() => { (window as any).samePage = true; });
    await bell.click();
    const notice = page.getByRole('alert');
    await notice.getByRole('button', { name: 'Reload' }).waitFor();
    const [card, ...buttons] = await Promise.all([notice, ...['Try again', 'Reload', 'Dismiss message'].map((name) => notice.getByRole('button', { name }))].map((at) => at.boundingBox()));
    for (const box of buttons) assert.ok(box.x >= card.x && box.x + box.width <= card.x + card.width && box.y + box.height <= card.y + card.height, JSON.stringify([card, box]));
    if (process.env.DEFT_TEST_SHOTS) await page.screenshot({ path: `${process.env.DEFT_TEST_SHOTS}/part-missing-${width}.png` });
    net.answer = 'come';
    await notice.getByRole('button', { name: 'Try again' }).click();
    await panel.waitFor();
    await notice.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => (window as any).samePage), true);
  });
}

// ── A call ──

test('a call: its parts come with the press, once for all who ask, and are there when the call begins', async (t) => {
  const { page, net, errors } = await open(t, 'shell', SCREEN);
  const start = page.getByRole('button', { name: 'Start a call' });
  await start.waitFor();
  assert.equal(net.asked, 0);
  assert.equal(await page.evaluate(() => (window as any).loadCallParts() === (window as any).loadCallParts()), true);
  await start.click();
  await page.waitForFunction(() => (window as any).__deftEmitted().includes('huddle:create'));
  await page.evaluate(() => (window as any).__deftDeliver('huddle:joined', { huddle_id: 'h1', space_id: 's1', participants: [{ user_id: 'u-priya', user_name: 'Priya Shah', muted: false }] }));
  await page.getByText('In the call').waitFor();
  assert.deepEqual(await page.evaluate(() => (window as any).microphones.map((track: MediaStreamTrack) => track.readyState)), ['live']);
  assert.equal(net.asked, 1);
  assert.deepEqual(errors, []);
});

test('a call whose parts did not load: the microphone is let go, nothing is joined, and the button works again', async (t) => {
  const { page, net } = await open(t, 'shell', SCREEN, { first: 'fail' });
  const start = page.getByRole('button', { name: 'Start a call' });
  await start.click();
  await page.getByRole('region', { name: 'Call' }).getByText('This part of Deft did not load.').waitFor();
  assert.deepEqual(await page.evaluate(() => (window as any).microphones.map((track: MediaStreamTrack) => track.readyState)), ['ended']);
  assert.equal(await page.evaluate(() => (window as any).__deftEmitted().includes('huddle:create')), false);
  assert.equal(await start.isEnabled(), true);
  net.answer = 'come';
  await start.click();
  await page.waitForFunction(() => (window as any).__deftEmitted().includes('huddle:create'));
  assert.deepEqual(await page.evaluate(() => (window as any).microphones.map((track: MediaStreamTrack) => track.readyState)), ['ended', 'live']);
});

// ── The side menu's apps ──

const read = (page: any) => page.evaluate(() => (window as any).read.filter((url: string) => url === '/api/apps').length);
const appsRead = async (page: any, times: number) => { await page.waitForFunction((n: number) => (window as any).read.filter((url: string) => url === '/api/apps').length >= n, times); await settle(page); };

test("the side menu: without an app installed the Apps check is not fetched, with one it is, and shows the app", async (t) => {
  const none = await open(t, 'shell', CHECK);
  await appsRead(none.page, 1);
  assert.equal(await none.page.locator('nav[aria-busy="false"]').textContent(), '');
  assert.equal(none.net.asked, 0);
  const one = await open(t, 'shell', CHECK, { apps: APPS });
  await one.page.getByRole('navigation', { name: 'Apps' }).getByText('Email').first().waitFor();
  assert.equal(one.net.asked, 1);
  assert.deepEqual([...none.errors, ...one.errors], []);
});

test('the side menu: an Apps check that did not load is asked for after the next read that worked, though it says the same, and not in between', async (t) => {
  const { page, net } = await open(t, 'shell', CHECK, { apps: APPS, first: 'fail' });
  const menu = page.getByRole('navigation', { name: 'Apps' });
  await menu.getByText('Failed').waitFor();
  assert.equal(net.asked, 2, 'asked for, and once more');
  await page.waitForTimeout(800);
  assert.equal(net.asked, 2, 'no loop');
  // A read that fails is no reason.
  await page.evaluate(() => { (window as any).apps = 'refused'; (window as any).__deftDeliver('app:changed'); });
  await appsRead(page, 2);
  await page.waitForTimeout(400);
  assert.equal(net.asked, 2);
  // One that works is, and it may fail again.
  await page.evaluate((apps: unknown) => { (window as any).apps = apps; (window as any).__deftDeliver('app:changed'); }, APPS);
  await until(() => net.asked === 4);
  await page.waitForTimeout(800);
  assert.equal(net.asked, 4, 'no loop');
  net.answer = 'come';
  const before = await read(page);
  await page.evaluate(() => (window as any).__deftDeliver('app:changed'));
  await menu.getByText('Email').first().waitFor();
  assert.equal(await read(page), before + 1);
});

// ── /task ──

async function typeTask(page: any, title: string) {
  const box = page.locator('.deft-editor').first();
  await box.click();
  await page.keyboard.type(`/task ${title}`);
  const send = page.getByRole('button', { name: 'Send message from composer toolbar', exact: true });
  await send.click();
  return { box, send, form: page.getByRole('dialog', { name: 'New task' }), waiting: page.getByRole('status').getByText('Opening the task form…') };
}
const drafts = (page: any) => page.evaluate(() => Object.entries(sessionStorage).filter(([key]) => /draft/i.test(key)).map(([, kept]) => kept).join());

test('/task: the person sees that the form is on its way, the box is free meanwhile, and the form has the title', async (t) => {
  const { page, net, errors } = await open(t, 'chat', FORM, { first: 'wait' });
  const { box, form, waiting } = await typeTask(page, 'Order the crates');
  await waiting.waitFor();
  assert.equal(await box.textContent(), '');
  await box.click();
  await page.keyboard.type('And the labels');
  net.release();
  await form.waitFor();
  assert.equal(await form.getByRole('textbox', { name: 'Task title' }).inputValue(), 'Order the crates');
  assert.equal(await waiting.count(), 0);
  assert.equal(await box.textContent(), 'And the labels');
  assert.deepEqual(errors, []);
});

test('/task: a form that did not load leaves the title in the box and in the draft, and Send tries again', async (t) => {
  const { page, net } = await open(t, 'chat', FORM, { first: 'fail' });
  const { box, send, form, waiting } = await typeTask(page, 'Order the crates');
  await page.getByText('This part of Deft did not load.').waitFor();
  assert.equal(await box.textContent(), '/task Order the crates');
  assert.match(await drafts(page), /Order the crates/);
  assert.equal(await waiting.count(), 0);
  assert.equal(await form.count(), 0);
  net.answer = 'come';
  await send.click();
  await form.waitFor();
  assert.equal(await form.getByRole('textbox', { name: 'Task title' }).inputValue(), 'Order the crates');
  assert.equal(await box.textContent(), '');
});

test('/task: a person who asks for the form of a message meanwhile gets that one, and keeps what they typed', async (t) => {
  const { page, net } = await open(t, 'chat', FORM, { first: 'wait' });
  const { box, form } = await typeTask(page, 'Order the crates');
  const message = page.locator('[data-message-id]').first();
  await message.hover();
  await message.getByRole('button', { name: 'Create task' }).click();
  await settle(page);
  net.release();
  await form.waitFor();
  assert.notEqual(await form.getByRole('textbox', { name: 'Task title' }).inputValue(), 'Order the crates');
  assert.equal(await box.textContent(), '/task Order the crates');
});

for (const [where, leave] of [
  ['another chat', async (page: any) => {
    await page.evaluate(() => (window as any).__deftRouter.push('/chat?space=s2'));
    await page.locator('.deft-editor[aria-label="Message #press"]').waitFor();
  }],
  ['another page', async (page: any) => { await page.evaluate(() => (window as any).__deftLeaveChat()); }],
] as const) {
  test(`/task: a person who has gone to ${where} meanwhile gets no form there, and what they typed is kept`, async (t) => {
    const { page, net, errors } = await open(t, 'chat', FORM, { first: 'wait' });
    const { form, waiting } = await typeTask(page, 'Order the crates');
    await waiting.waitFor();
    await leave(page);
    net.release();
    await page.waitForFunction(() => Object.values(sessionStorage).some((kept) => kept.includes('Order the crates')));
    await settle(page);
    assert.equal(await form.count(), 0);
    assert.deepEqual(errors, []);
  });
}
