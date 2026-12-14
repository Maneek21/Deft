import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Notifications (170) in a browser: one press does one thing by mouse, touch and keyboard, how many rows a phone shows,
// the way back from a task, and the bell. The real page, panel and hooks; the API is answered here. Links change the
// address as Next's do, so Back is the browser's own.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';

const STUBS: Record<string, string> = {
  'next/navigation': `import { useSyncExternalStore } from 'react';
const listeners = new Set();
const tell = () => listeners.forEach((listener) => listener());
window.addEventListener('popstate', tell);
export const go = (href) => { window.history.pushState({ next: true }, '', href); tell(); };
const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
const useHref = () => useSyncExternalStore(subscribe, () => window.location.pathname + window.location.search);
const router = { push: go, replace(href) { window.history.replaceState({ next: true }, '', href); tell(); }, refresh() {}, back() { window.history.back(); }, prefetch() {} };
export const useRouter = () => router;
export const usePathname = () => useHref().split('?')[0];
export const useSearchParams = () => new URLSearchParams(useHref().split('?')[1] ?? '');
export const useParams = () => ({});`,
  'next/image': "import { createElement } from 'react'; export default function Image({ priority, ...rest }) { return createElement('img', rest); }",
  'next/dynamic': "export default function dynamic() { return () => null; }",
  'next/link': `import { createElement } from 'react';
import { go } from 'next/navigation';
export default function Link({ href, children, prefetch, onClick, ...rest }) {
  return createElement('a', { href, ...rest, onClick: (event) => { onClick?.(event); if (!event.defaultPrevented) { event.preventDefault(); window.opened = [...(window.opened ?? []), href]; go(href); } } }, children);
}`,
  '@/lib/api': `export const api = {
  get: (p) => fetch(p),
  post: (p, body) => fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
};`,
  '@/lib/socket': 'export const getSocket = () => ({ on() {}, off() {} });',
  '@/lib/auth-context': "export const useAuth = () => ({ sessionCacheScope: 'scope-1', user: { id: 'me', org_id: 'org' }, org: null });",
};
const HARNESS = `
import { createElement, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { usePathname } from 'next/navigation';
import InboxPage from './src/app/(app)/inbox/page';
import { NotificationPanel } from './src/components/notification-panel';
import { setActiveSessionCacheScope } from './src/lib/session-cache';
setActiveSessionCacheScope('scope-1');
function Bell() {
  const ref = useRef(null);
  const [open, setOpen] = useState(false);
  const [close] = useState(() => () => setOpen(false));
  // At the top of the window, as in the app: the panel starts beside it and is as tall as what is left under it.
  return createElement('div', { style: { position: 'fixed', left: 8, top: 8, zIndex: 1 } }, createElement('button', { ref, onClick: () => setOpen(!open) }, 'Bell'),
    open ? createElement(NotificationPanel, { onClose: close, anchorRef: ref }) : null);
}
function App() {
  const pathname = usePathname();
  const [bell] = useState(window.location.pathname === '/bell');
  // The phone's bar is 48 px; from 768 px the page starts at the top.
  return createElement('div', { style: { height: '100dvh', display: 'flex', flexDirection: 'column' } },
    createElement('div', { className: 'h-12 shrink-0 md:hidden' }),
    createElement('main', { style: { flex: 1, minHeight: 0 } },
      pathname === '/inbox' ? createElement(InboxPage) : createElement('h1', null, 'Page ' + pathname)),
    // As in the app, the bell stays while the page under it changes.
    bell ? createElement(Bell) : null);
}
createRoot(document.getElementById('root')).render(createElement(SWRConfig,
  { value: { shouldRetryOnError: false, dedupingInterval: 0, refreshInterval: 0, revalidateOnFocus: false } }, createElement(App)));`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components', 'src/app/(app)/inbox']);
  const result = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: HARNESS },
    bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' }, alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN), 'process.env.NEXT_PUBLIC_WS_URL': JSON.stringify(ORIGIN) },
    plugins: [{
      name: 'notification-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^(next\/(navigation|link|image|dynamic)|@\/lib\/(api|socket|auth-context))$/ }, (args: any) => ({ path: args.path, namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

const TITLES = [
  'Forge gave you BCN-17 in Beacon', 'Ana Ortiz mentioned you in #beacon-2-launch', 'Ravi Lund replied in #print-floor',
  'BCN-21 is overdue: agree the final guest count with the hotel', 'Tobi Achterberg mentioned you in #orders', 'Reminder: call the hotel',
];
type Row = Record<string, unknown> & { id: string; state: string };
const listOf = (length: number, extra: Record<string, unknown> = {}): Row[] => Array.from({ length }, (_, i) => ({
  id: `n${i + 1}`, org_id: 'org', user_id: 'me', kind: i % 2 ? 'mention' : 'task_assigned', lane: 'needs_you', priority: 'normal', state: 'open_seen',
  source_type: 'task', source_id: `t${i + 1}`, title: i < TITLES.length ? TITLES[i] : `BCN-${i + 1} was given to you`,
  body: 'Can you tell the front desk the programmes will be ready on Thursday, and book the van for the morning?',
  link: `/tasks?task=t${i + 1}`, metadata: {}, last_event_at: new Date(Date.now() - i * 3_600_000).toISOString(), event_count: 1,
  snoozed_until: null, created_at: new Date().toISOString(), approval: null, ...extra,
}));

type Options = { width: number; height: number; touch?: boolean; at?: string; rows?: Row[]; fails?: (path: string) => boolean; theme?: 'light' | 'dark'; unseen?: number };
async function open(t: any, { width, height, touch = false, at = '/inbox', rows = listOf(14), fails = () => false, theme = 'light', unseen = 0 }: Options) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const server = { rows, unseen, posted: [] as string[], errors: [] as string[] };
  page.on('pageerror', (e: Error) => server.errors.push(e.message));
  const reply = (route: any, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/*', (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) });
    const changed = /^\/api\/attention\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
    if (changed) server.posted.push([changed[1], changed[2], route.request().postDataJSON()?.feedback].filter(Boolean).join(' '));
    if (fails(url.pathname)) return reply(route, { error: 'The list is resting', code: 'TEST' }, 500);
    if (url.pathname === '/api/attention/mark-all-seen') { server.unseen = 0; return reply(route, { updated: 1 }); }
    if (changed) {
      const [, id, action] = changed;
      if (action === 'resolve' || action === 'snooze') server.rows = server.rows.filter((row) => row.id !== id);
      if (action === 'acknowledge') server.rows = server.rows.map((row) => (row.id === id ? { ...row, state: 'acknowledged' } : row));
      return reply(route, { item: {} });
    }
    if (url.pathname === '/api/attention') {
      return reply(route, { items: server.rows, counts: { needs_you: { count: server.rows.length, unseen: server.unseen }, updates: { count: 0, unseen: 0 } }, next_cursor: null });
    }
    return reply(route, []);
  });
  await page.goto(`${ORIGIN}${at}`);
  await page.addScriptTag({ content: js });
  return { page, server };
}
const row = (page: any, id: string) => page.locator(`[data-notification="${id}"]`);
const opened = (page: any): Promise<string[]> => page.evaluate(() => (window as any).opened ?? []);
const focusedRow = (page: any): Promise<string | undefined> => page.evaluate(() => (document.activeElement?.closest('[data-notification]') as HTMLElement | null)?.dataset.notification);

for (const [width, height, least] of [[390, 844, 5], [360, 800, 4]] as const) {
  test(`${width}x${height}: at least ${least} rows start on the first screen, and every target is 44 px with none overlapping`, async (t) => {
    const { page, server } = await open(t, { width, height, touch: true });
    await row(page, 'n1').waitFor();
    const tops: number[] = await page.locator('[data-notification]').evaluateAll((all: HTMLElement[]) => all.map((el) => el.getBoundingClientRect().top));
    const shown = tops.filter((top) => top < height).length;
    assert.ok(shown >= least, `${shown} rows start above ${height} px: ${tops.slice(0, 7).map(Math.round)}`);
    const boxes: Array<{ name: string; x: number; y: number; w: number; h: number }> = await page.locator('[data-notification="n2"] :is(a, button), [data-notification="n3"] :is(a, button), [role="tab"], header button, [aria-label="What the buttons do"]')
      .evaluateAll((all: HTMLElement[]) => all.map((el) => { const b = el.getBoundingClientRect(); return { name: el.innerText.slice(0, 20), x: b.x, y: b.y, w: b.width, h: b.height }; }));
    assert.ok(boxes.length >= 12, `${boxes.length} targets`);
    for (const box of boxes) assert.ok(box.h >= 43.5 && box.w >= 43.5, JSON.stringify(box));
    for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
      const apart = a.x + a.w <= b.x + 0.5 || b.x + b.w <= a.x + 0.5 || a.y + a.h <= b.y + 0.5 || b.y + b.h <= a.y + 0.5;
      assert.ok(apart, `${a.name} and ${b.name} overlap`);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scroll');
    assert.deepEqual(server.errors, []);
  });
}

for (const how of ['mouse', 'touch', 'keyboard'] as const) {
  test(`${how}: each button does its one thing and never opens the row; the row opens its page and does nothing else`, async (t) => {
    const feedback = { metadata: { classification_source: 'bounded_ai' }, priority: 'high' };
    const { page, server } = await open(t, { width: how === 'touch' ? 390 : 1280, height: 900, touch: how === 'touch', rows: listOf(6, feedback) });
    const act = async (target: any) => {
      if (how === 'touch') await target.tap();
      else if (how === 'mouse') await target.click();
      else { await target.focus(); await page.keyboard.press('Enter'); }
    };
    for (const [id, label, posted] of [
      ['n1', 'Own this', 'n1 acknowledge'], ['n2', 'Later', 'n2 snooze'], ['n3', 'Clear', 'n3 resolve'],
      ['n4', 'Not for me', 'n4 feedback not_for_me'], ['n5', 'Not urgent', 'n5 feedback not_urgent'],
    ] as const) {
      server.posted.length = 0;
      const answered = page.waitForResponse((r: any) => new URL(r.url()).pathname.startsWith(`/api/attention/${id}/`));
      await act(row(page, id).getByRole('button', { name: label, exact: true }));
      await answered;
      await page.waitForTimeout(100);
      assert.deepEqual(server.posted, [posted], label);
      assert.deepEqual(await opened(page), [], `${label} opens nothing`);
    }
    await row(page, 'n1').getByText('Yours').waitFor();
    server.posted.length = 0;
    await act(row(page, 'n6').getByRole('link'));
    await page.getByText('Page /tasks').waitFor();
    assert.deepEqual(await opened(page), ['/tasks?task=t6']);
    assert.deepEqual(server.posted, []);
    assert.deepEqual(server.errors, []);
  });
}

test('the keyboard keeps its place when a row goes', async (t) => {
  const { page } = await open(t, { width: 1280, height: 900, rows: listOf(3) });
  for (const [id, label, next] of [['n2', 'Clear', 'n3'], ['n3', 'Later', 'n1'], ['n1', 'Own this', 'n1']] as const) {
    await row(page, id).getByRole('button', { name: label, exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction((want: string) => {
      const at = document.activeElement;
      return at?.tagName === 'A' && (at.closest('[data-notification]') as HTMLElement | null)?.dataset.notification === want;
    }, next);
  }
  await row(page, 'n1').getByRole('button', { name: 'Clear', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByText('Nothing is waiting on you.').waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'tab');
});

for (const [width, height] of [[390, 844], [1280, 800]] as const) {
  test(`${width} px: open a task far down, go back: the same place, the keyboard on the same row`, async (t) => {
    const { page, server } = await open(t, { width, height, rows: listOf(40) });
    await row(page, 'n25').scrollIntoViewIfNeeded();
    const top = () => row(page, 'n25').evaluate((el: HTMLElement) => Math.round(el.getBoundingClientRect().top));
    const before = await top();
    await row(page, 'n25').getByRole('link').click();
    await page.getByText('Page /tasks').waitFor();
    // Something new came in above it meanwhile.
    server.rows = [{ ...listOf(1)[0]!, id: 'new', title: 'A new one' }, ...server.rows];
    await page.goBack();
    await row(page, 'n25').waitFor();
    await page.waitForFunction(() => document.activeElement?.tagName === 'A');
    await row(page, 'new').waitFor({ state: 'attached' });
    await page.waitForTimeout(100);
    assert.equal(await focusedRow(page), 'n25');
    assert.ok(Math.abs(await top() - before) <= 2, `${await top()} px, was ${before}`);

    // Coming here another way starts at the top.
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
    await row(page, 'n25').getByRole('link').click();
    await page.getByText('Page /tasks').waitFor();
    await page.evaluate(() => { window.history.pushState({ next: true }, '', '/inbox'); window.dispatchEvent(new PopStateEvent('popstate')); });
    await row(page, 'n1').waitFor();
    await page.waitForTimeout(200);
    assert.equal(await focusedRow(page), undefined);
    assert.ok(await row(page, 'n1').evaluate((el: HTMLElement) => el.getBoundingClientRect().top > 0));
    assert.deepEqual(server.errors, []);
  });
}

test('Mark seen goes once all is seen, and the keyboard goes to the list\'s tab', async (t) => {
  const { page } = await open(t, { width: 1280, height: 800, unseen: 3 });
  const seen = page.getByRole('button', { name: 'Mark seen' });
  await seen.focus();
  await page.keyboard.press('Enter');
  await seen.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'tab');
});

test('a press that fails says so, and the row stays', async (t) => {
  const { page } = await open(t, { width: 390, height: 844, fails: (p) => p.endsWith('/resolve') });
  await row(page, 'n2').getByRole('button', { name: 'Clear', exact: true }).click();
  await page.getByRole('alert').getByText('That did not go through. Try again.').waitFor();
  assert.equal(await row(page, 'n2').count(), 1);
});

test('a list that did not load says so, and never counts zero', async (t) => {
  for (const at of ['/inbox', '/bell']) {
    const { page } = await open(t, { width: 1280, height: 800, at, fails: (p) => p === '/api/attention' });
    if (at === '/bell') await page.getByRole('button', { name: 'Bell' }).click();
    await page.getByRole('button', { name: 'Try again' }).waitFor();
    const text = await page.evaluate(() => document.body.innerText);
    assert.match(text, /Could not load the count/);
    assert.doesNotMatch(text, /Nothing is waiting on you|\b0 (items|open)/, at);
  }
});

test('what the buttons do can be read on a phone', async (t) => {
  const { page } = await open(t, { width: 390, height: 844, touch: true });
  const help = page.getByRole('button', { name: 'What the buttons do' });
  await help.tap();
  await page.getByText('Hides it for about an hour, then shows it again as new.').waitFor();
  assert.equal(await help.getAttribute('aria-expanded'), 'true');
  await help.tap();
  await page.getByText('Hides it for about an hour, then shows it again as new.').waitFor({ state: 'detached' });
});

for (const width of [1280, 390]) {
  test(`${width} px: the bell's list keeps open for a button, closes for a row, and long names stay inside`, async (t) => {
    const long = { title: `Ana mentioned you in #${'launch-week-'.repeat(10)}` };
    const { page, server } = await open(t, { width, height: 844, at: '/bell', rows: listOf(4, long) });
    await page.getByRole('button', { name: 'Bell' }).click();
    const panel = page.getByRole('dialog', { name: 'Notifications' });
    await panel.getByText('Needs you: 4 open').waitFor();
    assert.equal(await panel.evaluate((el: HTMLElement) => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)', 'a white card');
    const cut = await panel.locator('[data-notification] p').evaluateAll((all: HTMLElement[]) => all.filter((el) => el.scrollWidth > el.clientWidth + 1).length);
    assert.equal(cut, 0, 'long names wrap');
    await row(page, 'n1').getByRole('button', { name: 'Clear', exact: true }).click();
    await panel.getByText('Needs you: 3 open').waitFor();
    assert.deepEqual(server.posted, ['n1 resolve']);
    await row(page, 'n2').getByRole('link').click();
    await page.getByText('Page /tasks').waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    await page.goBack();
    await page.getByRole('button', { name: 'Bell' }).click();
    await panel.getByRole('link', { name: 'Open Notifications' }).click();
    await page.getByRole('heading', { name: 'Notifications', level: 1 }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.deepEqual(server.errors, []);
  });
}
