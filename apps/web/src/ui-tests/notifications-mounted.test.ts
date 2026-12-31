import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44, tapFaults } from '../../test/mounted/tap-area';
import { PAUSED_PANEL_MESSAGE, PAUSED_READ_MESSAGE } from '../lib/paused-notice';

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
  return createElement('a', { href, ...(prefetch === false ? { 'data-prefetch': 'false' } : {}), ...rest, onClick: (event) => { onClick?.(event); if (!event.defaultPrevented) { event.preventDefault(); window.opened = [...(window.opened ?? []), href]; go(href); } } }, children);
}`,
  '@/lib/api': `export const storedAccount = () => null; const track = (p, request) => request.then(
  (res) => { window.__settled = { ...(window.__settled ?? {}), [p]: ((window.__settled ?? {})[p] ?? 0) + 1 }; return res; },
  (err) => { window.__settled = { ...(window.__settled ?? {}), [p]: ((window.__settled ?? {})[p] ?? 0) + 1 }; throw err; },
);
export const api = {
  get: (p) => track(p, fetch(p)),
  delete: (p) => track(p, fetch(p, { method: 'DELETE' })),
  post: (p, body, options) => track(p, fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}), signal: options?.signal })),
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
import RemindersPage from './src/app/(app)/reminders/page';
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
      pathname === '/inbox' ? createElement(InboxPage) : pathname === '/reminders' ? createElement(RemindersPage) : createElement('h1', null, 'Page ' + pathname)),
    // As in the app, the bell stays while the page under it changes.
    bell ? createElement(Bell) : null);
}
createRoot(document.getElementById('root')).render(createElement(SWRConfig,
  { value: { shouldRetryOnError: Boolean(window.retrying), errorRetryInterval: 100, dedupingInterval: window.deduping ?? 0, refreshInterval: 0, revalidateOnFocus: false } }, createElement(App)));`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components', 'src/app/(app)/inbox', 'src/app/(app)/reminders']);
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

/** An approval at the place `hoursAgo` gives it. */
const approval = (id: string, hoursAgo: number): Row => ({
  ...listOf(1)[0]!, id: `i-${id}`, kind: 'approval', source_type: 'agent_action', source_id: id, title: 'Approval', body: null, link: null,
  last_event_at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
  approval: { id, action: 'post_message', params: { space_id: 'room-9', content: `Words of ${id}.` }, approval_tier: 'quick', approval_status: 'pending', result: null, error: null,
    proposer: 'defty', source: 'mention', requested_by_name: 'Nadia', has_receipt: false, review_level: 'card', connected_tool: false, content_withheld: false, content_redacted: false,
    target: { kind: 'space', id: 'room-9', name: 'beacon-2-launch' }, viewer_can_approve: true, viewer_can_reject: true },
});
const ran = () => ({ success: true, result: { message_id: 'm9', space_id: 'room-9' }, executed_at: new Date().toISOString(),
  receipt: { approved_by_name: 'Nadia', ran_without_approval: false, executed_at: new Date().toISOString(), undone_at: null, undone_by_name: null,
    can_undo: true, undo_until: new Date(Date.now() + 240_000).toISOString(), handed_to_name: null } });
const request = (hoursAgo: number): Row => ({ ...listOf(1)[0]!, id: 'ask', kind: 'document_access_request', source_type: 'document_access_request', source_id: 'req-1', link: '/d/doc-1',
  last_event_at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
  metadata: { document_id: 'doc-1', access_request_id: 'req-1', document_title: 'Board deck', role_requested: 'edit' } });
type ReminderItem = { id: string; message: string; remind_at: string; source_message_id: string | null };
const reminders = (length: number): ReminderItem[] => Array.from({ length }, (_, i) => ({ id: `r${i + 1}`, message: `Call hotel ${i + 1}`, remind_at: new Date(Date.now() + (i + 1) * 3_600_000).toISOString(), source_message_id: null }));
const reminder = (id: string, message: string, offsetMs: number, source_message_id: string | null = null): ReminderItem => ({
  id,
  message,
  remind_at: new Date(Date.now() + offsetMs).toISOString(),
  source_message_id,
});

/** `fails`: true is a 500, a number is that answer, or a status and body. `gate` holds every read of the list until it is settled. `retry`: a failed read is tried again by itself, as in the app. `deduping`: a list read this short ago is not read again. */
type Failure = boolean | number | { status: number; body: unknown };
type Options = { retry?: boolean; deduping?: number; width: number; height: number; touch?: boolean; mobile?: boolean; at?: string; rows?: Row[]; reminderList?: ReminderItem[]; fails?: (path: string) => Failure; theme?: 'light' | 'dark'; unseen?: number; gate?: Promise<void> };
async function open(t: any, { width, height, touch = false, mobile = false, at = '/inbox', rows = listOf(14), reminderList, fails = () => false, theme = 'light', unseen = 0, gate, retry = false, deduping = 0 }: Options) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: mobile });
  await context.addInitScript('globalThis.__name = (value) => value;');
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const server = { rows, unseen, reminders: reminderList ? reminderList.map((one) => ({ ...one })) : reminders(14), decided: [] as string[], posted: [] as string[], errors: [] as string[] };
  page.on('pageerror', (e: Error) => server.errors.push(e.message));
  const reply = (route: any, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/*', async (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) });
    const changed = /^\/api\/attention\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
    if (changed) server.posted.push([changed[1], changed[2], route.request().postDataJSON()?.feedback].filter(Boolean).join(' '));
    const failure = fails(url.pathname);
    if (failure) {
      if (typeof failure === 'object') return reply(route, failure.body, failure.status);
      return reply(route, { error: 'The list is resting', code: 'TEST' }, failure === true ? 500 : failure);
    }
    const decided = /^\/api\/agent\/actions\/([^/]+)\/(approve|reject)$/.exec(url.pathname);
    if (decided) {
      server.decided.push(`${decided[2]} ${decided[1]}`);
      server.rows = server.rows.filter((row) => row.source_id !== decided[1]);
      return reply(route, decided[2] === 'approve' ? ran() : { success: true });
    }
    if (url.pathname.startsWith('/api/documents/doc-1/access-requests/')) {
      server.decided.push(url.pathname.split('/').pop()!);
      server.rows = server.rows.filter((row) => row.id !== 'ask');
      return reply(route, { success: true });
    }
    if (url.pathname.startsWith('/api/reminders')) {
      if (route.request().method() === 'DELETE') server.reminders = server.reminders.filter((one) => !url.pathname.endsWith(`/${one.id}`));
      return reply(route, server.reminders);
    }
    if (url.pathname === '/api/attention/mark-all-seen') { server.unseen = 0; return reply(route, { updated: 1 }); }
    if (changed) {
      const [, id, action] = changed;
      if (action === 'resolve' || action === 'snooze') server.rows = server.rows.filter((row) => row.id !== id);
      if (action === 'acknowledge') server.rows = server.rows.map((row) => (row.id === id ? { ...row, state: 'acknowledged' } : row));
      return reply(route, { item: {} });
    }
    if (url.pathname === '/api/attention') {
      await gate;
      return reply(route, { items: server.rows, counts: { needs_you: { count: server.rows.length, unseen: server.unseen }, updates: { count: 0, unseen: 0 } }, next_cursor: null });
    }
    return reply(route, []);
  });
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate(([on, ms]: [boolean, number]) => { Object.assign(window, { retrying: on, deduping: ms }); }, [retry, deduping]);
  await page.addScriptTag({ content: js });
  return { page, server };
}
const row = (page: any, id: string) => page.locator(`[data-notification="${id}"]`);
const opened = (page: any): Promise<string[]> => page.evaluate(() => (window as any).opened ?? []);
const focusedRow = (page: any): Promise<string | undefined> => page.evaluate(() => (document.activeElement?.closest('[data-notification]') as HTMLElement | null)?.dataset.notification);

for (const [width, height, least] of [[390, 844, 5], [360, 800, 4]] as const) {
  test(`${width}x${height}: at least ${least} rows start on the first screen, and every target takes 44 px with none overlapping`, async (t) => {
    const { page, server } = await open(t, { width, height, touch: true });
    await row(page, 'n1').waitFor();
    const tops: number[] = await page.locator('[data-notification]').evaluateAll((all: HTMLElement[]) => all.map((el) => el.getBoundingClientRect().top));
    const shown = tops.filter((top) => top < height).length;
    assert.ok(shown >= least, `${shown} rows start above ${height} px: ${tops.slice(0, 7).map(Math.round)}`);
    const boxes: Array<{ name: string; x: number; y: number; w: number; h: number }> = await page.locator('[data-notification="n2"] :is(a, button), [data-notification="n3"] :is(a, button), [role="tab"], [aria-label="What the buttons do"]')
      .evaluateAll((all: HTMLElement[]) => all.map((el) => { const b = el.getBoundingClientRect(); return { name: el.innerText.slice(0, 20), x: b.x, y: b.y, w: b.width, h: b.height }; }));
    assert.ok(boxes.length >= 12, `${boxes.length} targets`);
    // The tabs and the rounded buttons are slim (170): 32 px to the eye, 44 by 44 to a finger. The rest is 44 px in its own box.
    const tabs = await page.getByRole('tab').all();
    assert.ok(tabs.length >= 2, `${tabs.length} tabs`);
    for (const tab of tabs) {
      assert.equal(Math.round((await tab.boundingBox()).height), 32);
      assert.ok(await takes44(tab), `the tab "${await tab.innerText()}" takes a tap over 44 by 44`);
    }
    const others = await page.locator('[data-notification="n2"] :is(a, button), [data-notification="n3"] :is(a, button), [aria-label="What the buttons do"]').all();
    for (const other of others) {
      const box = await other.boundingBox();
      const slim = await other.evaluate((el: Element) => el.classList.contains('deft-btn'));
      assert.ok(box.width >= 43.5 && (slim ? Math.round(box.height) === 32 : box.height >= 43.5), JSON.stringify(box));
      assert.ok(await takes44(other), `takes a tap over 44 by 44: ${await other.innerText()}`);
    }
    // What a finger reaches, not what is painted: each box widened to its 44 px tap area.
    const taps = boxes.map((b) => ({ ...b, x: b.x - Math.max(0, 44 - b.w) / 2, y: b.y - Math.max(0, 44 - b.h) / 2, w: Math.max(b.w, 44), h: Math.max(b.h, 44) }));
    for (const [i, a] of taps.entries()) for (const b of taps.slice(i + 1)) {
      const apart = a.x + a.w <= b.x + 0.5 || b.x + b.w <= a.x + 0.5 || a.y + a.h <= b.y + 0.5 || b.y + b.h <= a.y + 0.5;
      assert.ok(apart, `${a.name} and ${b.name} overlap`);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scroll');
    assert.deepEqual(server.errors, []);
  });
}

test('390x844: no tap on one button of a row reaches its neighbour, on one line or across two; "Mark seen" is slim with 44 to tap', async (t) => {
  const { page, server } = await open(t, { width: 390, height: 844, touch: true, unseen: 3, rows: listOf(3, { metadata: { classification_source: 'bounded_ai' }, priority: 'high' }) });
  const buttons = row(page, 'n2').locator('[data-row-action]');
  await buttons.first().waitFor();
  assert.deepEqual(await buttons.evaluateAll((all: HTMLElement[]) => all.map((el) => Math.round(el.getBoundingClientRect().height))), [32, 32, 32, 32, 32]);
  assert.ok(new Set(await buttons.evaluateAll((all: HTMLElement[]) => all.map((el) => Math.round(el.getBoundingClientRect().top)))).size > 1, 'the five buttons wrap');
  assert.deepEqual(await tapFaults(buttons), []);
  assert.deepEqual(await tapFaults(row(page, 'n2').locator('a, [data-row-action]')), [], 'and none lies over the row\'s link');
  const seen = page.getByRole('button', { name: 'Mark seen' });
  assert.equal(Math.round((await seen.boundingBox()).height), 32);
  assert.ok(await takes44(seen), 'Mark seen takes a tap over 44 by 44');
  assert.deepEqual(server.errors, []);
});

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

const inView = (target: any): Promise<boolean> => target.evaluate((el: HTMLElement) => { const box = el.getBoundingClientRect(); return box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight; });
const button = (at: any, name: string) => at.getByRole('button', { name, exact: true });
/** The list is read again, as when the connection comes back. */
const readAgain = async (page: any, path = '/api/attention') => {
  const answered = page.waitForResponse((r: any) => new URL(r.url()).pathname === path);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await answered;
  await page.waitForTimeout(150);
};

for (const at of ['/inbox', '/bell']) {
  test(`${at}: a press that fails far down the list says so in its own row, on the screen, and the row stays`, async (t) => {
    const { page } = await open(t, { width: 390, height: 844, at, fails: (p) => p.endsWith('/resolve') });
    if (at === '/bell') await button(page, 'Bell').click();
    const target = row(page, 'n12');
    await button(target, 'Clear').scrollIntoViewIfNeeded();
    await button(target, 'Clear').click();
    const said = target.getByRole('alert');
    await said.getByText('That did not go through. Try again.').waitFor();
    await page.waitForTimeout(100);
    assert.equal(await inView(said), true);
    assert.equal(await page.getByRole('alert').count(), 1);
    assert.equal(await target.count(), 1);
  });
}

test('Mark seen that fails says so; the seen nobody pressed tries again with the next read, and says nothing', async (t) => {
  const pressed = await open(t, { width: 1280, height: 800, unseen: 3, fails: (p) => p.endsWith('/mark-all-seen') });
  await button(pressed.page, 'Mark seen').click();
  const said = pressed.page.getByRole('alert').getByText('These were not marked as seen. Try again.');
  await said.waitFor();
  assert.equal(await inView(said), true);

  let failures = 1;
  const { page, server } = await open(t, { width: 1280, height: 800, rows: listOf(3, { state: 'open_unseen' }), fails: (p) => p.endsWith('/mark-all-seen') && failures-- > 0 });
  await row(page, 'n1').waitFor();
  const sent = () => server.posted.filter((one) => one === 'mark-all-seen').length;
  await page.waitForTimeout(200);
  assert.equal(sent(), 1);
  // Drawn again, and not read again: it waits.
  for (let i = 0; i < 2; i += 1) await button(page, 'What the buttons do').click();
  await page.waitForTimeout(100);
  assert.equal(sent(), 1, 'only a new read tries again');
  await readAgain(page);
  assert.equal(sent(), 2, 'tried again');
  await readAgain(page);
  assert.equal(sent(), 2, 'and once is enough when it worked');
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(server.errors, []);
});

test('what arrives while the page is behind another app is not seen until the page is on the screen again', async (t) => {
  const { page, server } = await open(t, { width: 390, height: 844, rows: listOf(1) });
  await row(page, 'n1').waitFor();
  const show = (state: string) => page.evaluate((now: string) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: now });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  // Read again just before the person leaves, and answered after that.
  let answer!: () => void;
  const left = new Promise<void>((done) => { answer = done; });
  await page.route('**/api/attention?*', async (route: any) => { await left; await route.fallback(); });
  const asked = page.waitForRequest((r: any) => new URL(r.url()).pathname === '/api/attention');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await asked;
  await show('hidden');
  server.rows = listOf(2, { state: 'open_unseen' });
  answer();
  await row(page, 'n2').waitFor();
  await page.waitForTimeout(150);
  assert.equal(server.posted.includes('mark-all-seen'), false, 'nobody saw it: its phone alert must still be sent');
  await show('visible');
  await page.waitForTimeout(150);
  assert.equal(server.posted.filter((one) => one === 'mark-all-seen').length, 1);
});

test('back from behind another app: what came meanwhile is seen with the first read, and what comes after that stays new', async (t) => {
  const { page, server } = await open(t, { width: 390, height: 844, rows: listOf(1) });
  await row(page, 'n1').waitFor();
  await readAgain(page);
  const show = (state: string, alsoRead = false) => page.evaluate(([now, read]: [string, boolean]) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: now });
    document.dispatchEvent(new Event('visibilitychange'));
    if (read) window.dispatchEvent(new Event('online'));
  }, [state, alsoRead]);
  const marked = () => server.posted.filter((one) => one === 'mark-all-seen').length;
  await show('hidden');
  await page.waitForTimeout(150);
  const come = (id: string) => {
    server.rows = [{ ...listOf(1, { state: 'open_unseen' })[0]!, id, title: `${id} was given to you` }, ...server.rows];
    server.unseen = 1;
  };
  come('BCN-30');
  await show('visible', true);
  await row(page, 'BCN-30').waitFor();
  await page.waitForTimeout(200);
  assert.equal(marked(), 1);
  // The page marked it; from now on nobody has pressed anything.
  server.rows = server.rows.map((one) => ({ ...one, state: 'open_seen' }));
  await readAgain(page);
  come('BCN-31');
  await readAgain(page);
  await row(page, 'BCN-31').getByText('New', { exact: true }).waitFor();
  await page.waitForTimeout(200);
  assert.equal(marked(), 1);
  assert.deepEqual(server.errors, []);
});

test('what the page marks by itself is given up when it leaves the screen, and marked when it is back; a press is not given up', async (t) => {
  const { page, server } = await open(t, { width: 390, height: 844, rows: listOf(1, { state: 'open_unseen' }), unseen: 1 });
  const show = (state: string) => page.evaluate((now: string) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: now });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await row(page, 'n1').waitFor();
  await page.waitForTimeout(150);
  // From here on an answer takes until it is let go, as when the session has to be renewed first.
  let answer!: () => void;
  const held = new Promise<void>((done) => { answer = done; });
  const ended: string[] = [];
  page.on('requestfailed', (r: any) => { if (r.url().endsWith('/mark-all-seen')) ended.push('given up'); });
  page.on('requestfinished', (r: any) => { if (r.url().endsWith('/mark-all-seen')) ended.push('sent'); });
  await page.route('**/mark-all-seen', async (route: any) => { await held; await route.fallback().catch(() => undefined); });
  const asks = () => page.waitForRequest((r: any) => r.url().endsWith('/mark-all-seen'));
  await show('hidden');
  let asked = asks();
  await show('visible');
  await asked;
  await show('hidden');
  await page.waitForTimeout(150);
  assert.deepEqual(ended, ['given up']);
  asked = asks();
  await show('visible');
  await asked;
  await show('hidden');
  await page.waitForTimeout(150);
  assert.deepEqual(ended, ['given up', 'given up']);

  asked = asks();
  await show('visible');
  await asked;
  // Nothing in the list is left for the page to mark by itself.
  server.rows = listOf(1);
  server.unseen = 1;
  await readAgain(page);
  asked = asks();
  await button(page, 'Mark seen').click();
  await asked;
  await show('hidden');
  await page.waitForTimeout(150);
  answer();
  await page.waitForTimeout(150);
  assert.deepEqual(ended.slice(2), ['given up', 'sent'], 'somebody pressed the last one');
});

test('what the page marks by itself is also given up when the person goes to the other list or to another page; a press is not', async (t) => {
  const { page, server } = await open(t, { width: 390, height: 844, rows: listOf(1, { state: 'open_unseen' }), unseen: 1 });
  await row(page, 'n1').waitFor();
  await page.waitForTimeout(150);
  let answer!: () => void;
  const held = new Promise<void>((done) => { answer = done; });
  const ended: string[] = [];
  const isMark = (r: any) => r.url().endsWith('/mark-all-seen');
  page.on('requestfailed', (r: any) => { if (isMark(r)) ended.push(`given up ${r.postDataJSON().lane}`); });
  page.on('requestfinished', (r: any) => { if (isMark(r)) ended.push(`sent ${r.postDataJSON().lane}`); });
  await page.route('**/mark-all-seen', async (route: any) => { await held; await route.fallback().catch(() => undefined); });
  const go = (href: string) => page.evaluate((to: string) => { history.pushState({}, '', to); window.dispatchEvent(new PopStateEvent('popstate')); }, href);
  for (const [to, wanted] of [['/inbox?lane=updates', []], ['/inbox', ['given up updates']], ['/reminders', ['given up updates', 'given up needs_you']]] as const) {
    const asked = to === '/reminders' ? null : page.waitForRequest(isMark);
    await go(to);
    await asked;
    await page.waitForTimeout(150);
    assert.deepEqual(ended, wanted, to);
  }

  server.unseen = 1;
  let asked = page.waitForRequest(isMark);
  await go('/inbox');
  await asked;
  await button(page, 'Mark seen').waitFor();
  asked = page.waitForRequest(isMark);
  await button(page, 'Mark seen').click();
  await asked;
  await go('/reminders');
  await page.waitForTimeout(150);
  answer();
  await page.waitForTimeout(150);
  assert.deepEqual(ended.slice(2), ['given up needs_you', 'sent needs_you'], 'somebody pressed the last one');
});

test('a page that marked its list as seen once marks what arrived out of sight when it is on the screen again, once', async (t) => {
  let refuse = false;
  const { page, server } = await open(t, { width: 390, height: 844, rows: listOf(1, { state: 'open_unseen' }), fails: (p) => refuse && p.endsWith('/mark-all-seen') });
  const sent = () => server.posted.filter((one) => one === 'mark-all-seen').length;
  const show = (state: string) => page.evaluate((now: string) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: now });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  let held: Promise<void> | null = null;
  await page.route('**/api/attention?*', async (route: any) => { await held; await route.fallback(); });
  // Read again just before the person leaves, and answered after that.
  const leaveAndGet = async (rows: Row[], last: string) => {
    let answer!: () => void;
    held = new Promise<void>((done) => { answer = done; });
    const asked = page.waitForRequest((r: any) => new URL(r.url()).pathname === '/api/attention');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await asked;
    await show('hidden');
    server.rows = rows;
    held = null;
    answer();
    await row(page, last).waitFor();
    await page.waitForTimeout(150);
  };
  await row(page, 'n1').waitFor();
  await page.waitForTimeout(150);
  assert.equal(sent(), 1);
  await leaveAndGet([...listOf(1), ...listOf(2, { state: 'open_unseen' }).slice(1)], 'n2');
  assert.equal(sent(), 1, 'nobody saw it');
  await show('visible');
  await page.waitForTimeout(150);
  assert.equal(sent(), 2);
  await readAgain(page);
  assert.equal(sent(), 2, 'once is enough');

  await leaveAndGet(listOf(3, { state: 'open_unseen' }), 'n3');
  refuse = true;
  await show('visible');
  await page.waitForTimeout(400);
  assert.equal(sent(), 3, 'a refused one is not sent again and again');
});

for (const at of ['/inbox', '/bell']) {
  test(`${at}: a person whose access ended sees that, and none of the old rows`, async (t) => {
    let ended = false;
    const { page } = await open(t, { width: 1280, height: 800, at, rows: [...listOf(2), approval('one', 5)], fails: (p) => ended && p === '/api/attention' && 403 });
    if (at === '/bell') await button(page, 'Bell').click();
    await row(page, 'n1').waitFor();
    ended = true;
    await readAgain(page);
    await page.getByText("You don't have access to these notifications.").waitFor();
    assert.equal(await page.locator('[data-notification]').count(), 0);
    assert.equal(await button(page, 'Try again').count(), 0);
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /BCN-17|Words of one|resting|403/);
  });

  test(`${at}: refused, then a read that only failed: still no access, until one works`, async (t) => {
    let answer: boolean | number = false;
    const { page } = await open(t, { width: 1280, height: 800, at, rows: listOf(2), fails: (p) => p === '/api/attention' && answer });
    if (at === '/bell') await button(page, 'Bell').click();
    await row(page, 'n1').waitFor();
    for (const next of [403, 500] as const) {
      answer = next;
      await readAgain(page);
      await page.getByText("You don't have access to these notifications.").waitFor();
      assert.equal(await page.locator('[data-notification]').count(), 0, String(next));
      assert.equal(await page.getByText('Could not load your notifications.').count(), 0, String(next));
    }
    answer = false;
    await readAgain(page);
    await row(page, 'n1').waitFor();
    assert.equal(await page.getByText("You don't have access to these notifications.").count(), 0);
  });

  test(`${at}: the second of two approvals made at the same moment keeps its place when it is decided`, async (t) => {
    const same = new Date(Date.now() - 3_600_000).toISOString();
    const { page } = await open(t, { width: 1280, height: 900, at, rows: ['c', 'b', 'a'].map((id) => ({ ...approval(id, 1), last_event_at: same })) });
    if (at === '/bell') await button(page, 'Bell').click();
    const second = row(page, 'approval:b');
    await button(second, 'Post message').click();
    await button(second, 'Undo post').waitFor();
    await page.waitForTimeout(100);
    assert.deepEqual(await ids(page), ['approval:c', 'approval:b', 'approval:a']);
  });
}

test('Needs you was refused, Updates works: a failed read of Needs you still shows none of its old rows', async (t) => {
  let needsYou: boolean | number = false;
  const { page } = await open(t, { width: 1280, height: 800, rows: listOf(2) });
  await page.route((url: URL) => url.pathname === '/api/attention' && url.searchParams.get('lane') === 'needs_you', (route: any) => (needsYou
    ? route.fulfill({ status: needsYou, contentType: 'application/json', body: '{"error":"x","code":"TEST"}' }) : route.fallback()));
  await row(page, 'n1').waitFor();
  needsYou = 403;
  await readAgain(page);
  await page.getByText("You don't have access to these notifications.").waitFor();
  await page.getByRole('tab', { name: /^Updates/ }).click();
  await row(page, 'n1').waitFor();
  needsYou = 500;
  await page.getByRole('tab', { name: /^Needs you/ }).click();
  await page.waitForTimeout(100);
  await readAgain(page);
  assert.equal(await page.locator('[data-notification]').count(), 0);
  await page.getByText("You don't have access to these notifications.").waitFor();
});

test('in Activity a read that only failed does not hide that the other was refused', async (t) => {
  for (const [notifications, work] of [[500, 403], [403, 500]]) {
    const { page } = await open(t, { width: 1280, height: 800, at: '/inbox?lane=activity', fails: (p) => (p === '/api/attention' ? notifications! : p === '/api/work-intents' && work!) });
    await page.getByText("You don't have access to this activity.").waitFor();
    assert.equal(await page.locator('[data-notification]').count(), 0);
    assert.equal(await button(page, 'Try again').count(), 0);
  }
});

test('a notice that comes while the page is open stays new: only what was new when the page opened is marked by itself', async (t) => {
  const { page, server } = await open(t, { width: 1280, height: 800, rows: listOf(3) });
  await row(page, 'n3').waitFor();
  await readAgain(page);
  server.rows = [{ ...listOf(1, { state: 'open_unseen' })[0]!, id: 'back', title: 'BCN-30 was given to you' }, ...server.rows];
  server.unseen = 1;
  await readAgain(page);
  await row(page, 'back').getByText('New', { exact: true }).waitFor({ state: 'attached' });
  await readAgain(page);
  await page.waitForTimeout(200);
  assert.deepEqual(server.posted, []);
  // Opened again, it has been on screen.
  const again = await open(t, { width: 1280, height: 800, rows: server.rows, unseen: 1 });
  await row(again.page, 'back').waitFor();
  await again.page.waitForTimeout(200);
  assert.deepEqual(again.server.posted, ['mark-all-seen']);
  assert.deepEqual(server.errors, []);
});

for (const soon of [true, false]) {
  test(`the page opened again ${soon ? 'at once, its list not read again: what comes then stays new' : 'later: what came meanwhile is marked by itself, what comes then stays new'}`, async (t) => {
    const { page, server } = await open(t, { width: 1280, height: 800, rows: listOf(3), deduping: 2_000 });
    const to = (path: string) => page.evaluate((href: string) => { window.history.pushState({}, '', href); window.dispatchEvent(new PopStateEvent('popstate')); }, path);
    const comes = (id: string) => { server.rows = [{ ...listOf(1, { state: 'open_unseen' })[0]!, id, title: 'BCN-30 was given to you' }, ...server.rows]; server.unseen = 1; };
    await row(page, 'n3').waitFor();
    await to('/elsewhere');
    await page.getByText('Page /elsewhere').waitFor();
    if (!soon) { await page.waitForTimeout(2_100); comes('meanwhile'); }
    await to('/inbox');
    await row(page, soon ? 'n3' : 'meanwhile').waitFor();
    await page.waitForTimeout(300);
    assert.deepEqual(server.posted, soon ? [] : ['mark-all-seen']);
    server.rows = server.rows.map((one) => ({ ...one, state: 'open_seen' }));
    await page.waitForTimeout(2_000);
    comes('back');
    await readAgain(page);
    await row(page, 'back').getByText('New', { exact: true }).waitFor({ state: 'attached' });
    await page.waitForTimeout(200);
    assert.deepEqual(server.posted, soon ? [] : ['mark-all-seen']);
    assert.deepEqual(server.errors, []);
  });
}

test('the page opened again in a tab nobody looks at: what comes then stays new', async (t) => {
  const { page, server } = await open(t, { width: 1280, height: 800, rows: listOf(3), deduping: 2_000 });
  const to = (path: string) => page.evaluate((href: string) => { window.history.pushState({}, '', href); window.dispatchEvent(new PopStateEvent('popstate')); }, path);
  await row(page, 'n3').waitFor();
  await to('/elsewhere');
  await page.getByText('Page /elsewhere').waitFor();
  // A hidden tab draws no frames.
  await page.evaluate(() => { window.requestAnimationFrame = () => 0; });
  await to('/inbox');
  await row(page, 'n3').waitFor({ state: 'attached' });
  await page.waitForTimeout(2_000);
  server.rows = [{ ...listOf(1, { state: 'open_unseen' })[0]!, id: 'back', title: 'BCN-30 was given to you' }, ...server.rows];
  server.unseen = 1;
  await readAgain(page);
  await row(page, 'back').getByText('New', { exact: true }).waitFor({ state: 'attached' });
  await page.waitForTimeout(200);
  assert.deepEqual(server.posted, []);
  assert.deepEqual(server.errors, []);
});

test('"These were not marked as seen" stands on its own tab, and goes when a retry works', async (t) => {
  let broken = true;
  const { page } = await open(t, { width: 1280, height: 800, unseen: 3, fails: (p) => broken && p.endsWith('/mark-all-seen') });
  const said = page.getByText('These were not marked as seen. Try again.');
  await button(page, 'Mark seen').click();
  await said.waitFor();
  await page.getByRole('tab', { name: /^Updates/ }).click();
  await said.waitFor({ state: 'detached' });
  await page.getByRole('tab', { name: /^Needs you/ }).click();
  await said.waitFor();
  broken = false;
  await button(page, 'Mark seen').click();
  await button(page, 'Mark seen').waitFor({ state: 'detached' });
  assert.equal(await said.count(), 0);
});

for (const at of ['/inbox', '/bell']) {
  test(`${at}: "These were not marked as seen" goes when nothing is new any more, and when the list is refused`, async (t) => {
    for (const ends of ['seen', 'refused']) {
      let refused = false;
      const { page, server } = await open(t, { width: 1280, height: 800, at, unseen: 3, fails: (p) => p.endsWith('/mark-all-seen') || (refused && p === '/api/attention' && 403) });
      if (at === '/bell') await button(page, 'Bell').click();
      await button(page, 'Mark seen').click();
      const said = page.getByText('These were not marked as seen. Try again.');
      await said.waitFor();
      if (ends === 'seen') server.unseen = 0;
      else refused = true;
      await readAgain(page);
      await said.waitFor({ state: 'detached' });
    }
  });
}

test('in Activity, Try again reads both lists when both failed', async (t) => {
  let broken = true;
  const { page } = await open(t, { width: 1280, height: 800, at: '/inbox?lane=activity', fails: (p) => broken && (p === '/api/attention' || p === '/api/work-intents') });
  await button(page, 'Try again').waitFor();
  broken = false;
  const both = ['/api/attention', '/api/work-intents'].map((path) => page.waitForResponse((r: any) => new URL(r.url()).pathname === path));
  await button(page, 'Try again').click();
  await Promise.all(both);
  await button(page, 'Try again').waitFor({ state: 'detached' });
});

test('after Mark seen a later read does not take the keyboard back to the tab', async (t) => {
  const { page } = await open(t, { width: 1280, height: 600, unseen: 3 });
  await button(page, 'Mark seen').click();
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'tab');
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await readAgain(page);
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
});

test('in the bell, Clear above a row without a link, and on the last row, never leads to a button', async (t) => {
  const [first, second, third] = listOf(3);
  const { page, server } = await open(t, { width: 1280, height: 800, at: '/bell', rows: [first!, { ...second!, link: null }, third!] });
  await button(page, 'Bell').click();
  for (const [from, to] of [['n1', 'n2'], ['n3', 'n2']] as const) {
    await button(row(page, from), 'Clear').focus();
    await page.keyboard.press('Enter');
    await row(page, from).waitFor({ state: 'detached' });
    await page.waitForFunction((id: string) => document.activeElement?.matches(`[data-notification="${id}"] [data-row-words]`), to);
    await page.keyboard.press('Enter');
  }
  await page.waitForTimeout(100);
  assert.deepEqual(server.posted, ['n1 resolve', 'n3 resolve']);
});

test('Enter on Clear and Enter again: the keyboard is on the approval\'s card, and nothing is approved', async (t) => {
  const { page, server } = await open(t, { width: 1280, height: 800, rows: [listOf(1)[0]!, approval('one', 5)] });
  await button(row(page, 'n1'), 'Clear').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.matches('[data-approval-card]'));
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  assert.deepEqual(server.decided, []);
  assert.deepEqual(server.posted, ['n1 resolve']);
  // Dismissed, the last one gives the keyboard to the list's tab.
  await button(page, 'Dismiss').focus();
  await page.keyboard.press('Enter');
  await page.getByText('Nothing is waiting on you.').waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'tab');
  assert.deepEqual(server.decided, ['reject one']);
});

const MIXED = () => [listOf(1)[0]!, approval('one', 1.5), { ...listOf(3)[2]!, id: 'n3' }, approval('two', 2.5), approval('three', 3.5), ...listOf(9).slice(4)];
const ids = (page: any): Promise<string[]> => page.locator('[data-notification]').evaluateAll((all: HTMLElement[]) => all.map((el) => el.dataset.notification));
for (const at of ['/inbox', '/bell']) {
  test(`${at}: an approved card turns into its receipt where it stood, on the screen, with the keyboard`, async (t) => {
    const { page, server } = await open(t, { width: 1280, height: 600, at, rows: MIXED() });
    if (at === '/bell') await button(page, 'Bell').click();
    await row(page, 'n1').waitFor();
    const order = await ids(page);
    assert.deepEqual(order.slice(0, 5), ['n1', 'approval:one', 'n3', 'approval:two', 'approval:three']);
    const third = row(page, 'approval:three');
    await button(third, 'Post message').scrollIntoViewIfNeeded();
    await button(third, 'Post message').click();
    const receipt = third.getByRole('status').filter({ hasText: 'Nadia approved' });
    await receipt.waitFor();
    await button(third, 'Undo post').waitFor();
    await page.waitForTimeout(100);
    assert.deepEqual(await ids(page), order, 'nothing moved');
    assert.equal(await inView(receipt), true);
    assert.equal(await focusedRow(page), 'approval:three');
    // What comes in later goes above, and everything else stays in its order.
    server.rows = [{ ...listOf(1)[0]!, id: 'new', title: 'A new one' }, ...server.rows];
    await readAgain(page);
    assert.deepEqual(await ids(page), ['new', ...order]);
    assert.deepEqual(server.decided, ['approve three']);
    assert.deepEqual(server.errors, []);
  });
}

for (const [what, rows] of [['among other rows', MIXED], ['with nothing else left', () => [approval('three', 3.5)]]] as const) {
  test(`${what}: approve, open what was posted, go back: the receipt is where it was, with the keyboard on its link`, async (t) => {
    const { page, server } = await open(t, { width: 1280, height: 600, rows: rows() });
    const third = row(page, 'approval:three');
    await button(third, 'Post message').click();
    await button(third, 'Undo post').waitFor();
    const top = () => third.evaluate((el: HTMLElement) => Math.round(el.getBoundingClientRect().top));
    await page.waitForTimeout(100);
    const before = await top();
    await third.getByRole('link', { name: 'Open post' }).click();
    await page.getByText('Page /chat').waitFor();
    if (server.rows.length > 0) server.rows = [{ ...listOf(1)[0]!, id: 'new', title: 'A new one' }, ...server.rows];
    await page.goBack();
    await page.waitForFunction(() => document.activeElement?.tagName === 'A');
    await page.waitForTimeout(200);
    assert.equal(await focusedRow(page), 'approval:three');
    assert.match(await page.evaluate(() => (document.activeElement as HTMLElement).innerText), /Open post/);
    assert.equal(await inView(third), true);
    assert.ok(Math.abs(await top() - before) <= 2, `${await top()} px, was ${before}`);
    assert.deepEqual(server.errors, []);
  });
}

test('approve, read on and press an empty spot: the list stays where it is when it is read again', async (t) => {
  const { page, server } = await open(t, { width: 1280, height: 600, rows: [...MIXED(), ...listOf(20).slice(9)] });
  const third = row(page, 'approval:three');
  await button(third, 'Post message').click();
  await button(third, 'Undo post').waitFor();
  const box = page.locator('.overflow-y-auto').filter({ has: page.getByRole('tabpanel') }).first();
  await box.evaluate((el: HTMLElement) => { el.scrollTop = el.scrollHeight; });
  await page.mouse.click(1275, 300);
  const before = await box.evaluate((el: HTMLElement) => el.scrollTop);
  assert.ok(before > 300, `${before} px down`);
  assert.equal(await inView(third), false);
  for (let i = 0; i < 2; i += 1) {
    await readAgain(page);
    await page.waitForTimeout(150);
    assert.equal(await box.evaluate((el: HTMLElement) => el.scrollTop), before);
    assert.equal(await focusedRow(page), undefined);
  }
  assert.deepEqual(server.errors, []);
});

test('a chosen role, and a press that failed, stay when the approval under them goes', async (t) => {
  let broken = false;
  const { page, server } = await open(t, { width: 1280, height: 900, rows: [request(0), { ...listOf(2)[1]!, id: 'n2' }, approval('one', 5), { ...listOf(1)[0]!, id: 'n9' }], fails: (p) => broken && p.startsWith('/api/attention/n2') });
  await row(page, 'ask').getByRole('button', { name: /^Role to grant/ }).click();
  await page.getByRole('menu').getByText('Can view', { exact: true }).click();
  broken = true;
  await button(row(page, 'n2'), 'Clear').click();
  await row(page, 'n2').getByText('That did not go through. Try again.').waitFor();
  server.rows = server.rows.filter((one) => one.id !== 'i-one');
  await readAgain(page);
  await row(page, 'approval:one').waitFor({ state: 'detached' });
  assert.equal(await row(page, 'ask').getByRole('button', { name: 'Role to grant: Can view' }).count(), 1);
  assert.equal(await row(page, 'n2').getByRole('alert').count(), 1);
  const sent = page.waitForRequest((r: any) => /\/access-requests\//.test(r.url()));
  await button(row(page, 'ask'), 'Grant').click();
  assert.match((await sent).postData() ?? '', /"view"/);
});

for (const at of ['/inbox', '/bell']) {
  test(`${at}: after "Own this" by keyboard, Enter again opens the row and hides nothing`, async (t) => {
    const { page, server } = await open(t, { width: 1280, height: 800, at, rows: listOf(3) });
    if (at === '/bell') await button(page, 'Bell').click();
    await button(row(page, 'n2'), 'Own this').focus();
    await page.keyboard.press('Enter');
    await row(page, 'n2').getByText('Yours').waitFor();
    await page.waitForFunction(() => document.activeElement?.tagName === 'A');
    assert.equal(await focusedRow(page), 'n2');
    assert.deepEqual(server.posted, ['n2 acknowledge']);
  });

  test(`${at}: a first read that failed stays readable while it is tried again, and the keyboard stays on Try again`, async (t) => {
    let broken = true;
    const { page } = await open(t, { width: 1280, height: 800, at, rows: listOf(3), retry: true, fails: (p) => broken && p === '/api/attention' });
    if (at === '/bell') await button(page, 'Bell').click();
    const again = button(page, 'Try again');
    await again.waitFor();
    await page.evaluate(() => {
      (window as any).flickers = 0;
      new MutationObserver(() => { if (document.body.innerText.includes('Loading…')) (window as any).flickers += 1; }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await again.focus();
    await page.keyboard.press('Enter');
    for (let i = 0; i < 3; i += 1) await page.waitForResponse((r: any) => new URL(r.url()).pathname === '/api/attention');
    assert.equal(await page.evaluate(() => (window as any).flickers), 0);
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.innerText), 'Try again');
    broken = false;
    await row(page, 'n1').waitFor();
    await page.waitForFunction(() => document.activeElement !== document.body);
  });
}

test('a Grant that worked stays off when the list cannot be read again', async (t) => {
  let broken = false;
  const { page, server } = await open(t, { width: 1280, height: 800, rows: [request(0), { ...listOf(2)[1]!, id: 'n2' }], fails: (p) => broken && p === '/api/attention' });
  await button(row(page, 'ask'), 'Grant').waitFor();
  broken = true;
  await button(row(page, 'ask'), 'Grant').click();
  await page.getByText('Could not load your notifications.').waitFor();
  assert.deepEqual(server.decided, ['grant']);
  for (const name of ['Grant', 'Decline']) assert.equal(await button(row(page, 'ask'), name).isDisabled(), true, name);
});

test('the same refusal a second time is on the screen and has the keyboard again', async (t) => {
  const { page } = await open(t, { width: 1280, height: 600, rows: [...listOf(9), request(20)] });
  await page.route('**/access-requests/**', async (route: any) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'x', code: 'TEST' }) });
  });
  const ask = row(page, 'ask');
  for (let i = 0; i < 2; i += 1) {
    await button(ask, 'Grant').focus();
    const answered = page.waitForResponse('**/access-requests/**');
    await page.keyboard.press('Enter');
    await answered;
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'alert');
    assert.equal(await inView(ask.getByRole('alert')), true);
  }
});

test('after Grant the keyboard is on the next row, and never on its button', async (t) => {
  const { page, server } = await open(t, { width: 1280, height: 800, rows: [request(0), approval('one', 5)] });
  await button(row(page, 'ask'), 'Grant').focus();
  await page.keyboard.press('Enter');
  await row(page, 'ask').waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.matches('[data-approval-card]'));
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  assert.deepEqual(server.decided, ['grant']);
});

test('a request someone else answered: the keyboard is on that message, stays with it when the row goes, and OK passes it on', async (t) => {
  const { page, server } = await open(t, { width: 1280, height: 800, rows: [request(0), { ...listOf(2)[1]!, id: 'n2' }] });
  await page.route('**/access-requests/**', (route: any) => {
    server.rows = server.rows.filter((one) => one.id !== 'ask');
    return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Answered', code: 'ALREADY_DECIDED' }) });
  });
  const onMessage = () => page.waitForFunction(() => /already answered/.test((document.activeElement as HTMLElement | null)?.innerText ?? '') && document.activeElement !== document.body);
  await button(row(page, 'ask'), 'Decline').focus();
  await page.keyboard.press('Enter');
  await onMessage();
  await readAgain(page);
  await page.locator('[data-closed-access-request]').waitFor();
  await onMessage();
  assert.deepEqual(await ids(page), ['ask', 'n2'], 'in its own place');
  await button(page, 'OK').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.tagName === 'A');
  assert.equal(await focusedRow(page), 'n2');
});

test('Reminders: a delete that fails says so on its card; one that worked passes the keyboard on; no access shows no old list', async (t) => {
  let broken = true;
  const { page, server } = await open(t, { width: 390, height: 844, at: '/reminders', fails: (p) => broken && p === '/api/reminders/r12' });
  const twelfth = row(page, 'r12');
  const remove = (of: any) => button(of, 'Delete reminder');
  await remove(twelfth).scrollIntoViewIfNeeded();
  await remove(twelfth).focus();
  await page.keyboard.press('Enter');
  const said = twelfth.getByRole('alert');
  await said.getByText('It was not deleted. Try again.').waitFor();
  await page.waitForTimeout(100);
  assert.equal(await inView(said), true);
  broken = false;
  await page.keyboard.press('Enter');
  await twelfth.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.textContent === 'Call hotel 13');
  assert.deepEqual(server.errors, []);

  // Deleted, and only the answer was lost: the list knows.
  await page.route('**/api/reminders/r13', (route: any) => {
    server.reminders = server.reminders.filter((each) => each.id !== 'r13');
    return route.abort();
  });
  await remove(row(page, 'r13')).click();
  await row(page, 'r13').waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('alert').count(), 0);

  const one = await open(t, { width: 1280, height: 800, at: '/inbox' });
  one.server.reminders = reminders(1);
  await one.page.evaluate(() => { window.history.pushState({ next: true }, '', '/reminders'); window.dispatchEvent(new PopStateEvent('popstate')); });
  await remove(row(one.page, 'r1')).focus();
  await one.page.keyboard.press('Enter');
  await one.page.getByText('No reminders').waitFor();
  await one.page.waitForFunction(() => document.activeElement?.id === 'reminders-title');

  const none = await open(t, { width: 1280, height: 800, at: '/reminders', fails: (p) => p === '/api/reminders' && 403 });
  await none.page.getByText("You don't have access to these reminders.").waitFor();
  assert.equal(await button(none.page, 'Try again').count(), 0);
});

test('Reminders: a late check of one brings no other back, and a check that fails says that nobody knows', async (t) => {
  let broken = false;
  const { page, server } = await open(t, { width: 1280, height: 800, at: '/reminders', fails: (p) => broken && p.startsWith('/api/reminders') });
  const remove = (id: string) => button(row(page, id), 'Delete reminder').click();
  await row(page, 'r1').waitFor();
  // The first one's answer is lost, and the list that tells is held: it was read while the second was still there.
  let go = () => {};
  const held = new Promise<void>((resolve) => { go = resolve; });
  await page.route('**/api/reminders/r1', (route: any) => {
    server.reminders = server.reminders.filter((each) => each.id !== 'r1');
    return route.abort();
  });
  await page.route('**/api/reminders', async (route: any) => {
    const read = JSON.stringify(server.reminders);
    await held;
    return route.fulfill({ contentType: 'application/json', body: read });
  });
  const asked = page.waitForRequest((r: any) => r.method() === 'GET' && r.url().endsWith('/api/reminders'));
  await remove('r1');
  await asked;
  await remove('r2');
  await row(page, 'r2').waitFor({ state: 'detached' });
  go();
  await row(page, 'r1').waitFor({ state: 'detached' });
  assert.equal(await row(page, 'r2').count(), 0);
  await page.unroute('**/api/reminders');
  broken = true;
  await remove('r3');
  await row(page, 'r3').getByRole('alert').getByText('It is not known whether this was deleted. Try again.').waitFor();
  assert.equal(await row(page, 'r4').count(), 1);
});

test('a touch tablet: every row is a 44 px target, a short one too, and Mark seen is slim with 44 to tap', async (t) => {
  const { page } = await open(t, { width: 768, height: 1024, touch: true, mobile: true, unseen: 3, rows: listOf(3, { body: null }) });
  assert.equal(await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches), true);
  await row(page, 'n1').waitFor();
  const link = await row(page, 'n1').getByRole('link').boundingBox();
  assert.ok(link.height >= 43.5 && link.width >= 43.5, JSON.stringify(link));
  for (const target of [button(row(page, 'n1'), 'Clear'), button(page, 'Mark seen')]) {
    assert.equal(Math.round((await target.boundingBox()).height), 32);
    assert.ok(await takes44(target), await target.innerText());
  }
});

test('on a phone the buttons stand close under their text; on a laptop at the right, and every card has the same edges', async (t) => {
  const phone = await open(t, { width: 390, height: 844, touch: true });
  const gap = await row(phone.page, 'n2').evaluate((el: HTMLElement) => {
    return el.querySelector('button')!.getBoundingClientRect().top - [...el.querySelectorAll('a p')].at(-1)!.getBoundingClientRect().bottom;
  });
  assert.ok(gap >= 2 && gap <= 9, `${gap} px`);
  const pieces: Array<{ top: number; bottom: number; left: number; right: number }> = await phone.page.locator('[data-card-row]').evaluateAll((all: HTMLElement[]) =>
    all.map((el) => { const box = el.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, left: box.left, right: box.right }; }));
  assert.equal(pieces.length, 14);
  for (const [i, piece] of pieces.slice(1).entries()) assert.ok(Math.abs(piece.top - pieces[i]!.bottom) < 0.1 && piece.left === pieces[i]!.left && piece.right === pieces[i]!.right, 'the rows stand together in one card');
  const lines: number[] = await phone.page.locator('[data-card-row] > div').evaluateAll((all: HTMLElement[]) => all.map((el) => parseFloat(getComputedStyle(el).borderBottomWidth)));
  assert.deepEqual([lines.slice(0, -1).every((line) => line > 0), lines.at(-1)], [true, 0], 'a line between rows, and none under the last');
  const { page } = await open(t, { width: 1280, height: 800, rows: [...listOf(2), approval('one', 5), { ...listOf(1)[0]!, id: 'last' }] });
  const edges = async (at: any) => { const box = await at.boundingBox(); return [box.x, box.x + box.width].map(Math.round); };
  const cards = page.locator('[data-card-row], .deft-soft-card');
  await cards.nth(3).waitFor();
  assert.equal(await cards.count(), 4, 'two rows, an approval, a row');
  const first = await edges(cards.nth(0));
  for (const at of [1, 2, 3]) assert.deepEqual(await edges(cards.nth(at)), first);
  const [line, clear] = [await row(page, 'n1').boundingBox(), await button(row(page, 'n1'), 'Clear').boundingBox()];
  assert.ok(line.x - first[0]! >= 8 && first[1]! - (line.x + line.width) >= 8, 'the line between rows ends before the edges');
  assert.ok(line.x + line.width - (clear.x + clear.width) <= 2, 'at the right end');
  assert.ok(Math.abs((clear.y + clear.height / 2) - (line.y + line.height / 2)) <= 3, 'at the middle');
  await button(page, 'Post message').click();
  await button(page, 'Undo post').waitFor();
  assert.deepEqual(await edges(row(page, 'approval:one').getByRole('status')), first, 'its receipt too');
});

test('"Loading…" is said once, and the list does not jump when it comes', async (t) => {
  for (const at of ['/inbox', '/bell']) {
    let go = () => {};
    const gate = new Promise<void>((resolve) => { go = resolve; });
    const { page } = await open(t, { width: 1280, height: 800, at, gate });
    if (at === '/bell') await button(page, 'Bell').click();
    await page.getByText('Loading…').waitFor();
    const top = () => page.locator(at === '/bell' ? '[role="dialog"] .overflow-y-auto' : '[role="tabpanel"]').evaluate((el: HTMLElement) => el.getBoundingClientRect().top);
    const before = await top();
    assert.equal(await page.getByText('Loading…').count(), 1);
    go();
    await row(page, 'n1').waitFor();
    if (at === '/inbox') assert.ok(Math.abs(await top() - before) <= 1, `${await top()} px, was ${before}`);
  }
});

test('a list that did not load says so, and never counts zero', async (t) => {
  for (const at of ['/inbox', '/bell']) {
    const { page } = await open(t, { width: 1280, height: 800, at, fails: (p) => p === '/api/attention' });
    if (at === '/bell') await page.getByRole('button', { name: 'Bell' }).click();
    await page.getByRole('button', { name: 'Try again' }).waitFor();
    const text = await page.evaluate(() => document.body.innerText);
    assert.match(text, /Could not load the count/);
    assert.match(text, /Could not load your notifications\./);
    assert.doesNotMatch(text, /Nothing is waiting on you|\b0 (items|open)|resting|500/, at);
  }
});

for (const at of ['/inbox', '/bell']) {
  test(`${at}: a read that fails later says so with Try again, and the rows stay`, async (t) => {
    let broken = false;
    const { page } = await open(t, { width: 1280, height: 800, at, rows: listOf(3), unseen: 2, fails: (p) => broken && p === '/api/attention' });
    if (at === '/bell') await button(page, 'Bell').click();
    await row(page, 'n1').waitFor();
    const [seen, help] = [await button(page, 'Mark seen').boundingBox(), await button(page, 'What the buttons do').boundingBox()];
    assert.ok(seen.x < help.x, 'Mark seen, then what the buttons do');
    broken = true;
    await readAgain(page);
    await page.getByText('Could not load your notifications.').waitFor();
    assert.equal(await page.locator('[data-notification]').count(), 3);
    broken = false;
    await button(page, 'Try again').click();
    await page.getByText('Could not load your notifications.').waitFor({ state: 'detached' });
  });
}

test('a load without a connection leaves no unhandled rejection', async (t) => {
  const { page, server } = await open(t, { width: 1280, height: 800, rows: listOf(2, { state: 'open_unseen' }), fails: (p) => p.endsWith('/mark-all-seen') });
  await row(page, 'n1').waitFor();
  await page.waitForTimeout(300);
  assert.deepEqual(server.errors, []);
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

const settledCount = (page: any, targetPath: string): Promise<number> => page.evaluate((p: string) => (window as any).__settled?.[p] ?? 0, targetPath);
const waitSettled = async (page: any, targetPath: string, want: number, pendingResponse?: Promise<any>) => {
  if (pendingResponse) await (await pendingResponse).finished();
  await page.waitForFunction(([p, n]: [string, number]) => ((window as any).__settled?.[p] ?? 0) >= n, [targetPath, want]);
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
};
const refreshReminders = async (page: any) => {
  const before = await settledCount(page, '/api/reminders');
  const answered = page.waitForResponse((r: any) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await waitSettled(page, '/api/reminders', before + 1, answered);
};

test('Reminders: All and Snoozed filter message reminders, show Open message only on sourced cards, and handle empty lists', async (t) => {
  const mixed = [
    reminder('p1', 'Call hotel', 3_600_000, null),
    reminder('s1', 'Review the launch copy', 3_600_000, 'msg/a b?x=1'),
    reminder('s2', 'Confirm venue deposit', -3_600_000, 'msg-past'),
    reminder('p2', 'Check badges', 7_200_000, '   '),
  ];
  const { page, server } = await open(t, { width: 1440, height: 900, at: '/reminders', reminderList: mixed });
  const allTab = page.getByRole('tab', { name: 'All', exact: true });
  const snoozedTab = page.getByRole('tab', { name: 'Snoozed', exact: true });
  await row(page, 's1').waitFor();

  assert.equal(await allTab.getAttribute('aria-selected'), 'true');
  assert.equal(await snoozedTab.getAttribute('aria-selected'), 'false');
  assert.match(await allTab.evaluate((el: HTMLElement) => getComputedStyle(el).textDecorationLine), /underline/);
  assert.equal(await snoozedTab.evaluate((el: HTMLElement) => getComputedStyle(el).textDecorationLine), 'none');

  // All shows both plain and sourced reminders; Open message appears only on non-empty source_message_id with prefetch disabled.
  assert.equal(await row(page, 'p1').getByRole('link').count(), 0);
  assert.equal(await row(page, 'p2').getByRole('link').count(), 0);
  const s1LinkAll = row(page, 's1').getByRole('link', { name: 'Open message', exact: true });
  const s2LinkAll = row(page, 's2').getByRole('link', { name: 'Open message', exact: true });
  assert.equal(await s1LinkAll.getAttribute('href'), '/chat?message=msg%2Fa%20b%3Fx%3D1');
  assert.equal(await s2LinkAll.getAttribute('href'), '/chat?message=msg-past');
  assert.equal(await s1LinkAll.getAttribute('data-prefetch'), 'false');
  assert.equal(await s2LinkAll.getAttribute('data-prefetch'), 'false');

  // Switching to Snoozed filters before grouping into Upcoming/Past and updates the URL.
  await snoozedTab.click();
  await row(page, 'p1').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.location.pathname + window.location.search), '/reminders?tab=snoozed');
  assert.equal(await snoozedTab.getAttribute('aria-selected'), 'true');
  assert.equal(await allTab.getAttribute('aria-selected'), 'false');
  assert.match(await snoozedTab.evaluate((el: HTMLElement) => getComputedStyle(el).textDecorationLine), /underline/);
  assert.equal(await row(page, 'p2').count(), 0);
  const s1LinkSnoozed = row(page, 's1').getByRole('link', { name: 'Open message', exact: true });
  const s2LinkSnoozed = row(page, 's2').getByRole('link', { name: 'Open message', exact: true });
  assert.equal(await s1LinkSnoozed.getAttribute('href'), '/chat?message=msg%2Fa%20b%3Fx%3D1');
  assert.equal(await s2LinkSnoozed.getAttribute('href'), '/chat?message=msg-past');
  assert.equal(await s1LinkSnoozed.getAttribute('data-prefetch'), 'false');
  assert.equal(await s2LinkSnoozed.getAttribute('data-prefetch'), 'false');
  assert.equal(await page.getByRole('heading', { name: 'Upcoming', level: 2 }).count(), 1);
  assert.equal(await page.getByRole('heading', { name: 'Past', level: 2 }).count(), 1);

  // Clicking Open message navigates directly to /chat?message=<encoded> with no extra lookups.
  const lookups: string[] = [];
  page.on('request', (req: any) => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith('/api/') && pathname !== '/api/reminders') lookups.push(pathname);
  });
  await row(page, 's1').getByRole('link', { name: 'Open message', exact: true }).click();
  await page.getByText('Page /chat').waitFor();
  assert.deepEqual(await opened(page), ['/chat?message=msg%2Fa%20b%3Fx%3D1']);
  assert.deepEqual(lookups, []);
  assert.deepEqual(server.errors, []);

  // Plain-only list shows an empty Snoozed tab; completely empty list shows each tab's empty copy.
  const plainOnly = await open(t, { width: 1280, height: 800, at: '/reminders', reminderList: [reminder('p1', 'Call hotel', 3_600_000, null)] });
  await row(plainOnly.page, 'p1').waitFor();
  await plainOnly.page.getByRole('tab', { name: 'Snoozed', exact: true }).click();
  await plainOnly.page.getByText('No snoozed messages').waitFor();
  await plainOnly.page.getByText('Choose Remind me on a message.').waitFor();
  assert.equal(await plainOnly.page.locator('[data-notification]').count(), 0);
  assert.deepEqual(plainOnly.server.errors, []);

  const empty = await open(t, { width: 1280, height: 800, at: '/reminders?tab=snoozed', reminderList: [] });
  await empty.page.getByText('No snoozed messages').waitFor();
  await empty.page.getByText('Choose Remind me on a message.').waitFor();
  await empty.page.getByRole('tab', { name: 'All', exact: true }).click();
  await empty.page.getByText('No reminders').waitFor();
  assert.equal(await empty.page.evaluate(() => window.location.pathname + window.location.search), '/reminders');
  assert.deepEqual(empty.server.errors, []);
});

test('Reminders: /reminders?tab=snoozed direct link, Back scroll/focus restoration, tab Back, and refresh on return', async (t) => {
  const list: ReminderItem[] = [
    reminder('p1', 'Call hotel', 120_000, null),
    ...Array.from({ length: 24 }, (_, i) => reminder(`s${i + 1}`, `Review note ${i + 1}`, (i + 1) * 3_600_000, `msg-${i + 1}`)),
  ];
  const { page, server } = await open(t, { width: 1280, height: 600, at: '/reminders?tab=snoozed', reminderList: list });
  await row(page, 's20').waitFor();
  assert.equal(await page.getByRole('tab', { name: 'Snoozed', exact: true }).getAttribute('aria-selected'), 'true');
  assert.equal(await row(page, 'p1').count(), 0);

  await row(page, 's20').scrollIntoViewIfNeeded();
  const top = () => row(page, 's20').evaluate((el: HTMLElement) => Math.round(el.getBoundingClientRect().top));
  const before = await top();
  await row(page, 's20').getByRole('link', { name: 'Open message', exact: true }).click();
  await page.getByText('Page /chat').waitFor();
  assert.deepEqual(await opened(page), ['/chat?message=msg-20']);

  // Another snoozed message arrives above s20 while away; Back restores Snoozed, scroll place, and link focus.
  server.reminders = [reminder('s0', 'Urgent reply', 60_000, 'msg-0'), ...server.reminders];
  await page.goBack();
  await row(page, 's20').waitFor();
  await row(page, 's0').waitFor({ state: 'attached' });
  await page.waitForFunction(() => document.activeElement?.tagName === 'A');
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  assert.equal(await page.evaluate(() => window.location.pathname + window.location.search), '/reminders?tab=snoozed');
  assert.equal(await page.getByRole('tab', { name: 'Snoozed', exact: true }).getAttribute('aria-selected'), 'true');
  assert.equal(await focusedRow(page), 's20');
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLAnchorElement | null)?.getAttribute('href')), '/chat?message=msg-20');
  assert.ok(Math.abs(await top() - before) <= 2, `${await top()} px, was ${before}`);

  // Switching to All then going Back returns to Snoozed.
  await page.getByRole('tab', { name: 'All', exact: true }).click();
  await row(page, 'p1').waitFor();
  assert.equal(await page.evaluate(() => window.location.pathname + window.location.search), '/reminders');
  await page.goBack();
  await row(page, 'p1').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.location.pathname + window.location.search), '/reminders?tab=snoozed');
  assert.equal(await page.getByRole('tab', { name: 'Snoozed', exact: true }).getAttribute('aria-selected'), 'true');

  // Deleting a snoozed card passes focus to the next card's Open message link; returning after sources vanish shows empty copy.
  const two = await open(t, {
    width: 1280,
    height: 800,
    at: '/reminders?tab=snoozed',
    reminderList: [
      reminder('s1', 'First snooze', 3_600_000, 'm1'),
      reminder('s2', 'Second snooze', 7_200_000, 'm2'),
    ],
  });
  await button(row(two.page, 's1'), 'Delete reminder').focus();
  await two.page.keyboard.press('Enter');
  await row(two.page, 's1').waitFor({ state: 'detached' });
  await two.page.waitForFunction(() => document.activeElement?.tagName === 'A'
    && (document.activeElement.closest('[data-notification]') as HTMLElement | null)?.dataset.notification === 's2');

  two.server.reminders = [];
  const refreshed = two.page.waitForResponse((r: any) => new URL(r.url()).pathname === '/api/reminders');
  await two.page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await refreshed;
  await two.page.getByText('No snoozed messages').waitFor();
  assert.equal(await two.page.locator('[data-notification]').count(), 0);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(two.server.errors, []);
});

test('Reminders: cancel/delete prevents a late in-flight read from restoring the deleted row', async (t) => {
  const { page, server } = await open(t, {
    width: 1280,
    height: 800,
    at: '/reminders?tab=snoozed',
    reminderList: [
      reminder('s1', 'Review the launch copy', 3_600_000, 'm1'),
      reminder('s2', 'Follow up with venue', 7_200_000, 'm2'),
    ],
  });
  await row(page, 's1').waitFor();

  let releaseStale!: () => void;
  const held = new Promise<void>((resolve) => { releaseStale = resolve; });
  let heldOnce = false;
  let settledStale = 0;
  await page.route('**/api/reminders', async (route: any) => {
    if (route.request().method() !== 'GET' || heldOnce) return route.fallback();
    heldOnce = true;
    const staleSnapshot = JSON.stringify(server.reminders);
    await held;
    settledStale += 1;
    return route.fulfill({ status: 200, contentType: 'application/json', body: staleSnapshot });
  });

  const beforeGets = await settledCount(page, '/api/reminders');
  const refreshAsked = page.waitForRequest((r: any) => r.method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const staleRequest = await refreshAsked;
  const staleResponse = page.waitForResponse((r: any) => r.request() === staleRequest);

  await button(row(page, 's1'), 'Delete reminder').click();
  await row(page, 's1').waitFor({ state: 'detached' });

  releaseStale();
  await waitSettled(page, '/api/reminders', beforeGets + 1, staleResponse);
  assert.equal(settledStale, 1);
  assert.equal(await row(page, 's1').count(), 0, 'deleted row must not be restored by a late read');
  assert.equal(await row(page, 's2').count(), 1);
  assert.deepEqual(server.errors, []);
});

test('Reminders: stale tab-switch responses (data and errors) are discarded', async (t) => {
  const { page, server } = await open(t, {
    width: 1280,
    height: 800,
    at: '/reminders',
    reminderList: [
      reminder('p1', 'Call hotel', 3_600_000, null),
      reminder('s1', 'Initial snooze', 7_200_000, 'm1'),
    ],
  });
  await row(page, 'p1').waitFor();

  // Case 1: slow read from All resolves after Snoozed has already loaded fresh data.
  let releaseOldData!: () => void;
  const oldDataGate = new Promise<void>((resolve) => { releaseOldData = resolve; });
  let readCount = 0;
  let settledOldData = 0;
  await page.route('**/api/reminders', async (route: any) => {
    if (route.request().method() !== 'GET') return route.fallback();
    readCount += 1;
    if (readCount === 1) {
      await oldDataGate;
      settledOldData += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([reminder('s-stale', 'Stale snooze from All', 3_600_000, 'm-stale')]),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([reminder('s-fresh', 'Fresh snoozed item', 3_600_000, 'm-fresh')]),
    });
  });

  const beforeDataGets = await settledCount(page, '/api/reminders');
  const firstAsked = page.waitForRequest((r: any) => r.method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const firstRequest = await firstAsked;
  const firstResponse = page.waitForResponse((r: any) => r.request() === firstRequest);

  await page.getByRole('tab', { name: 'Snoozed', exact: true }).click();
  await row(page, 's-fresh').waitFor();

  releaseOldData();
  await waitSettled(page, '/api/reminders', beforeDataGets + 2, firstResponse);
  assert.equal(settledOldData, 1);
  assert.equal(await row(page, 's-fresh').count(), 1);
  assert.equal(await row(page, 's-stale').count(), 0);

  // Case 2: slow failing read from Snoozed settles after switching back to All.
  await page.unroute('**/api/reminders');
  let releaseOldError!: () => void;
  const oldErrorGate = new Promise<void>((resolve) => { releaseOldError = resolve; });
  let errReadCount = 0;
  let settledOldError = 0;
  await page.route('**/api/reminders', async (route: any) => {
    if (route.request().method() !== 'GET') return route.fallback();
    errReadCount += 1;
    if (errReadCount === 1) {
      await oldErrorGate;
      settledOldError += 1;
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Old tab boom', code: 'TEST' }) });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([reminder('p-fresh', 'Fresh all item', 3_600_000, null)]),
    });
  });

  const beforeErrorGets = await settledCount(page, '/api/reminders');
  const failingAsked = page.waitForRequest((r: any) => r.method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const failingRequest = await failingAsked;
  const failingResponse = page.waitForResponse((r: any) => r.request() === failingRequest);

  await page.getByRole('tab', { name: 'All', exact: true }).click();
  await row(page, 'p-fresh').waitFor();

  releaseOldError();
  await waitSettled(page, '/api/reminders', beforeErrorGets + 2, failingResponse);
  assert.equal(settledOldError, 1);
  assert.equal(await row(page, 'p-fresh').count(), 1);
  assert.equal(await page.getByText("Couldn't load your reminders.").count(), 0);
  assert.deepEqual(server.errors, []);
});

for (const deleteStatus of [403, 401] as const) {
  test(`Reminders: DELETE ${deleteStatus} immediately clears visible reminders while a GET is held and discards the late GET`, async (t) => {
    const { page, server } = await open(t, {
      width: 1280,
      height: 800,
      at: '/reminders?tab=snoozed',
      reminderList: [
        reminder('s1', 'Review the launch copy', 3_600_000, 'm1'),
        reminder('s2', 'Follow up with venue', 7_200_000, 'm2'),
      ],
    });
    await row(page, 's1').waitFor();
    await row(page, 's2').waitFor();

    let releaseHeldGet!: () => void;
    const heldGetGate = new Promise<void>((resolve) => { releaseHeldGet = resolve; });
    let getCount = 0;
    let settledHeldGet = 0;
    await page.route('**/api/reminders**', async (route: any) => {
      const req = route.request();
      if (req.method() === 'DELETE') {
        return route.fulfill({
          status: deleteStatus,
          contentType: 'application/json',
          body: JSON.stringify({ error: deleteStatus === 401 ? 'Unauthorized' : 'Forbidden', code: deleteStatus === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN' }),
        });
      }
      if (req.method() === 'GET') {
        getCount += 1;
        const snapshot = JSON.stringify(server.reminders);
        await heldGetGate;
        settledHeldGet += 1;
        return route.fulfill({ status: 200, contentType: 'application/json', body: snapshot });
      }
      return route.fallback();
    });

    const beforeGets = await settledCount(page, '/api/reminders');
    const heldAsked = page.waitForRequest((r: any) => r.method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const heldRequest = await heldAsked;
    const heldResponse = page.waitForResponse((r: any) => r.request() === heldRequest);

    await button(row(page, 's1'), 'Delete reminder').click();
    // Immediately wiped and refused before the held GET finishes, with no extra recovery GET.
    await page.getByText("You don't have access to these reminders.").waitFor();
    assert.equal(getCount, 1);
    assert.equal(await page.locator('[data-notification]').count(), 0);
    assert.equal(await button(page, 'Try again').count(), 0);
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /Review the launch copy|Follow up with venue/);

    // Releasing the older in-flight GET must not restore any row.
    releaseHeldGet();
    await waitSettled(page, '/api/reminders', beforeGets + 1, heldResponse);
    assert.equal(settledHeldGet, 1);
    assert.equal(await page.getByText("You don't have access to these reminders.").count(), 1);
    assert.equal(await page.locator('[data-notification]').count(), 0);
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /Review the launch copy|Follow up with venue/);
    assert.deepEqual(server.errors, []);
  });
}

test('Reminders: navigating away and remounting before a pending DELETE returns 403 clears the remounted page immediately', async (t) => {
  const { page, server } = await open(t, {
    width: 1280,
    height: 800,
    at: '/reminders?tab=snoozed',
    reminderList: [
      reminder('s1', 'Review the launch copy', 3_600_000, 'm1'),
      reminder('s2', 'Follow up with venue', 7_200_000, 'm2'),
    ],
  });
  await row(page, 's1').waitFor();
  await row(page, 's2').waitFor();

  let releaseDelete!: () => void;
  const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
  let settledDelete = 0;
  await page.route('**/api/reminders/s1', async (route: any) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    await deleteGate;
    settledDelete += 1;
    return route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Forbidden', code: 'FORBIDDEN' }),
    });
  });

  const beforeDeletes = await settledCount(page, '/api/reminders/s1');
  const deleteAsked = page.waitForRequest((r: any) => r.method() === 'DELETE' && new URL(r.url()).pathname === '/api/reminders/s1');
  await button(row(page, 's1'), 'Delete reminder').click();
  const deleteRequest = await deleteAsked;
  const deleteResponse = page.waitForResponse((r: any) => r.request() === deleteRequest);

  // Navigate to Chat and back before DELETE settles so a fresh RemindersPage instance is mounted.
  await row(page, 's2').getByRole('link', { name: 'Open message', exact: true }).click();
  await page.getByText('Page /chat').waitFor();
  await page.goBack();
  await row(page, 's1').waitFor();
  await row(page, 's2').waitFor();

  releaseDelete();
  await waitSettled(page, '/api/reminders/s1', beforeDeletes + 1, deleteResponse);
  assert.equal(settledDelete, 1);
  await page.getByText("You don't have access to these reminders.").waitFor();
  assert.equal(await page.locator('[data-notification]').count(), 0);
  assert.equal(await button(page, 'Try again').count(), 0);
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /Review the launch copy|Follow up with venue/);
  assert.deepEqual(server.errors, []);
});

test('Reminders: a delayed recovery GET (403 or stale empty 200) is discarded after a newer successful tab refresh', async (t) => {
  const { page, server } = await open(t, {
    width: 1280,
    height: 800,
    at: '/reminders?tab=snoozed',
    reminderList: [
      reminder('p1', 'Call hotel', 3_600_000, null),
      reminder('s1', 'Review the launch copy', 3_600_000, 'm1'),
    ],
  });
  await row(page, 's1').waitFor();

  // Case 1: delayed recovery GET returning 403 does not erase the newer All tab refresh.
  let releaseRecovery!: () => void;
  const recoveryGate = new Promise<void>((resolve) => { releaseRecovery = resolve; });
  let getCount = 0;
  let settledRecovery = 0;
  await page.route('**/api/reminders**', async (route: any) => {
    const req = route.request();
    if (req.method() === 'DELETE') return route.abort();
    if (req.method() === 'GET') {
      getCount += 1;
      if (getCount === 1) {
        await recoveryGate;
        settledRecovery += 1;
        return route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Forbidden', code: 'FORBIDDEN' }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([reminder('p-fresh', 'Fresh after tab switch', 3_600_000, null)]),
      });
    }
    return route.fallback();
  });

  const beforeGets = await settledCount(page, '/api/reminders');
  const recoveryAsked = page.waitForRequest((r: any) => r.method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  await button(row(page, 's1'), 'Delete reminder').click();
  const recoveryRequest = await recoveryAsked;
  const recoveryResponse = page.waitForResponse((r: any) => r.request() === recoveryRequest);

  await page.getByRole('tab', { name: 'All', exact: true }).click();
  await row(page, 'p-fresh').waitFor();

  releaseRecovery();
  await waitSettled(page, '/api/reminders', beforeGets + 2, recoveryResponse);
  assert.equal(settledRecovery, 1);
  assert.equal(await row(page, 'p-fresh').count(), 1);
  assert.equal(await page.getByText("You don't have access to these reminders.").count(), 0);
  assert.deepEqual(server.errors, []);

  // Case 2: delayed successful recovery GET (missing s1) superseded by a newer tab refresh must not recordDeleted or hide s1.
  const initialList = [
    reminder('p1', 'Call hotel', 3_600_000, null),
    reminder('s1', 'Keep when newer refresh returns it', 3_600_000, 'm1'),
  ];
  const newerList = [
    ...initialList,
    reminder('p-fresh', 'Fresh sentinel from All refresh', 7_200_000, null),
  ];
  const superseded = await open(t, { width: 1280, height: 800, at: '/reminders?tab=snoozed', reminderList: initialList });
  await row(superseded.page, 's1').waitFor();

  let releaseStaleRecovery!: () => void;
  const staleRecoveryGate = new Promise<void>((resolve) => { releaseStaleRecovery = resolve; });
  let staleGetCount = 0;
  let settledStaleRecovery = 0;
  await superseded.page.route('**/api/reminders**', async (route: any) => {
    const req = route.request();
    if (req.method() === 'DELETE') return route.abort();
    if (req.method() === 'GET') {
      staleGetCount += 1;
      if (staleGetCount === 1) {
        await staleRecoveryGate;
        settledStaleRecovery += 1;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(newerList) });
    }
    return route.fallback();
  });

  const beforeSupersededGets = await settledCount(superseded.page, '/api/reminders');
  const staleAsked = superseded.page.waitForRequest((r: any) => r.method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  await button(row(superseded.page, 's1'), 'Delete reminder').click();
  const staleRequest = await staleAsked;
  const staleResponse = superseded.page.waitForResponse((r: any) => r.request() === staleRequest);

  await superseded.page.getByRole('tab', { name: 'All', exact: true }).click();
  // Wait for the refresh-only sentinel so we know the newer tab GET settled before releasing recovery.
  await row(superseded.page, 'p-fresh').waitFor();
  assert.equal(await row(superseded.page, 's1').count(), 1);

  releaseStaleRecovery();
  await waitSettled(superseded.page, '/api/reminders', beforeSupersededGets + 2, staleResponse);
  assert.equal(settledStaleRecovery, 1);
  assert.equal(await row(superseded.page, 'p-fresh').count(), 1);
  assert.equal(await row(superseded.page, 'p1').count(), 1);
  assert.equal(await row(superseded.page, 's1').count(), 1, 'superseded recovery must not remove or overwrite rows from newer refresh');

  // Switching back to Snoozed proves recordDeleted was not called for s1.
  const snoozedResponse = superseded.page.waitForResponse((r: any) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  await superseded.page.getByRole('tab', { name: 'Snoozed', exact: true }).click();
  await waitSettled(superseded.page, '/api/reminders', beforeSupersededGets + 3, snoozedResponse);
  assert.equal(await row(superseded.page, 's1').count(), 1);
  assert.deepEqual(superseded.server.errors, []);
});

test('Reminders: cross-mount recovery broadcasts 403 when latest and discards stale empty recovery after remount GET', async (t) => {
  // (a) Remounted RemindersPage clears its rows when an earlier mount's recovery GET returns 403 as the latest request on the feed.
  const latest403 = await open(t, {
    width: 1280,
    height: 800,
    at: '/reminders?tab=snoozed',
    reminderList: [
      reminder('s1', 'Review the launch copy', 3_600_000, 'm1'),
      reminder('s2', 'Follow up with venue', 7_200_000, 'm2'),
    ],
  });
  await row(latest403.page, 's1').waitFor();
  await row(latest403.page, 's2').waitFor();

  let releaseAbortDelete!: () => void;
  const abortDeleteGate = new Promise<void>((resolve) => { releaseAbortDelete = resolve; });
  let latestGetCount = 0;
  let settledRecovery403 = 0;
  await latest403.page.route('**/api/reminders**', async (route: any) => {
    const req = route.request();
    if (req.method() === 'DELETE' && new URL(req.url()).pathname === '/api/reminders/s1') {
      await abortDeleteGate;
      return route.abort();
    }
    if (req.method() === 'GET') {
      latestGetCount += 1;
      if (latestGetCount === 1) return route.fallback();
      settledRecovery403 += 1;
      return route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Forbidden', code: 'FORBIDDEN' }),
      });
    }
    return route.fallback();
  });

  const deleteAsked = latest403.page.waitForRequest((r: any) => r.method() === 'DELETE' && new URL(r.url()).pathname === '/api/reminders/s1');
  await button(row(latest403.page, 's1'), 'Delete reminder').click();
  await deleteAsked;

  await row(latest403.page, 's2').getByRole('link', { name: 'Open message', exact: true }).click();
  await latest403.page.getByText('Page /chat').waitFor();

  const beforeRemountGets = await settledCount(latest403.page, '/api/reminders');
  const remountResponse = latest403.page.waitForResponse((r: any) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  await latest403.page.goBack();
  await waitSettled(latest403.page, '/api/reminders', beforeRemountGets + 1, remountResponse);
  await row(latest403.page, 's1').waitFor();

  // Now the earlier mount's pending DELETE aborts and runs recovery GET as the newest request on the feed -> 403 wipes remounted page.
  const beforeRecoveryGets = await settledCount(latest403.page, '/api/reminders');
  const recovery403Response = latest403.page.waitForResponse((r: any) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  releaseAbortDelete();
  await waitSettled(latest403.page, '/api/reminders', beforeRecoveryGets + 1, recovery403Response);
  assert.equal(settledRecovery403, 1);
  await latest403.page.getByText("You don't have access to these reminders.").waitFor();
  assert.equal(await latest403.page.locator('[data-notification]').count(), 0);
  assert.equal(await button(latest403.page, 'Try again').count(), 0);
  assert.doesNotMatch(await latest403.page.evaluate(() => document.body.innerText), /Review the launch copy|Follow up with venue/);
  assert.deepEqual(latest403.server.errors, []);

  // (b) An older recovery GET returning [] after a remount's fresher GET does not delete the row returned on remount.
  const initialCross = [
    reminder('s1', 'Keep on remount', 3_600_000, 'm1'),
    reminder('s2', 'Navigate via me', 7_200_000, 'm2'),
  ];
  const remountedList = [
    ...initialCross,
    reminder('s-remount', 'Fresh sentinel on remount', 10_800_000, 'm3'),
  ];
  const staleCross = await open(t, { width: 1280, height: 800, at: '/reminders?tab=snoozed', reminderList: initialCross });
  await row(staleCross.page, 's1').waitFor();
  await row(staleCross.page, 's2').waitFor();

  let releaseOldRecovery!: () => void;
  const oldRecoveryGate = new Promise<void>((resolve) => { releaseOldRecovery = resolve; });
  let crossGetCount = 0;
  let settledOldRecovery = 0;
  await staleCross.page.route('**/api/reminders**', async (route: any) => {
    const req = route.request();
    if (req.method() === 'DELETE') return route.abort();
    if (req.method() === 'GET') {
      crossGetCount += 1;
      if (crossGetCount === 1) {
        await oldRecoveryGate;
        settledOldRecovery += 1;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(remountedList) });
    }
    return route.fallback();
  });

  const beforeCrossGets = await settledCount(staleCross.page, '/api/reminders');
  const oldRecoveryAsked = staleCross.page.waitForRequest((r: any) => r.method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  await button(row(staleCross.page, 's1'), 'Delete reminder').click();
  const oldRecoveryRequest = await oldRecoveryAsked;
  const oldRecoveryResponse = staleCross.page.waitForResponse((r: any) => r.request() === oldRecoveryRequest);

  await row(staleCross.page, 's2').getByRole('link', { name: 'Open message', exact: true }).click();
  await staleCross.page.getByText('Page /chat').waitFor();

  await staleCross.page.goBack();
  await row(staleCross.page, 's-remount').waitFor();
  assert.equal(await row(staleCross.page, 's1').count(), 1);

  releaseOldRecovery();
  await waitSettled(staleCross.page, '/api/reminders', beforeCrossGets + 2, oldRecoveryResponse);
  assert.equal(settledOldRecovery, 1);
  assert.equal(await row(staleCross.page, 's-remount').count(), 1);
  assert.equal(await row(staleCross.page, 's1').count(), 1, 'older recovery GET must not erase rows returned by remount');

  await refreshReminders(staleCross.page);
  assert.equal(await row(staleCross.page, 's1').count(), 1, 'older recovery GET must not call recordDeleted for s1');
  assert.deepEqual(staleCross.server.errors, []);
});

test('Reminders: a failing latest recovery GET clears Loading on a remounted page and recovers on Try again', async (t) => {
  const { page, server } = await open(t, {
    width: 1280,
    height: 800,
    at: '/reminders?tab=snoozed',
    reminderList: [
      reminder('s1', 'Review the launch copy', 3_600_000, 'm1'),
      reminder('s2', 'Follow up with venue', 7_200_000, 'm2'),
    ],
  });
  await row(page, 's1').waitFor();
  await row(page, 's2').waitFor();

  let releaseDelete!: () => void;
  const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
  let releaseMountBInitialGet!: () => void;
  const mountBInitialGetGate = new Promise<void>((resolve) => { releaseMountBInitialGet = resolve; });
  let getCount = 0;
  let settledMountBInitialGet = 0;
  let settledRecovery500 = 0;
  const freshAfterRetry = [reminder('s-recovered', 'Fresh after retry', 3_600_000, 'm-recovered')];

  await page.route('**/api/reminders**', async (route: any) => {
    const req = route.request();
    if (req.method() === 'DELETE' && new URL(req.url()).pathname === '/api/reminders/s1') {
      await deleteGate;
      return route.abort();
    }
    if (req.method() === 'GET') {
      getCount += 1;
      if (getCount === 1) {
        await mountBInitialGetGate;
        settledMountBInitialGet += 1;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([reminder('s-stale-init', 'Stale initial GET', 3_600_000, 'm-stale')]),
        });
      }
      if (getCount === 2) {
        settledRecovery500 += 1;
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Recovery failed', code: 'TEST' }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(freshAfterRetry),
      });
    }
    return route.fallback();
  });

  const deleteAsked = page.waitForRequest((r: any) => r.method() === 'DELETE' && new URL(r.url()).pathname === '/api/reminders/s1');
  await button(row(page, 's1'), 'Delete reminder').click();
  await deleteAsked;

  await row(page, 's2').getByRole('link', { name: 'Open message', exact: true }).click();
  await page.getByText('Page /chat').waitFor();

  const beforeGets = await settledCount(page, '/api/reminders');
  const mountBInitialAsked = page.waitForRequest((r: any) => r.method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  await page.goBack();
  const mountBInitialRequest = await mountBInitialAsked;
  const mountBInitialResponse = page.waitForResponse((r: any) => r.request() === mountBInitialRequest);
  await page.getByText('Loading…').waitFor();

  // Mount A's DELETE aborts and its recovery GET supersedes Mount B's initial GET, then fails with 500.
  const recovery500Response = page.waitForResponse((r: any) => r.request().method() === 'GET' && r.request() !== mountBInitialRequest && new URL(r.url()).pathname === '/api/reminders');
  releaseDelete();
  await waitSettled(page, '/api/reminders', beforeGets + 1, recovery500Response);
  assert.equal(settledRecovery500, 1);
  assert.equal(await page.getByText('Loading…').count(), 0);
  await page.getByText("Couldn't load your reminders.").waitFor();
  await button(page, 'Try again').waitFor();

  // Try again recovers and shows fresh reminders cleanly.
  const retryResponse = page.waitForResponse((r: any) => r.request().method() === 'GET' && r.request() !== mountBInitialRequest && new URL(r.url()).pathname === '/api/reminders');
  await button(page, 'Try again').click();
  await waitSettled(page, '/api/reminders', beforeGets + 2, retryResponse);
  await row(page, 's-recovered').waitFor();
  assert.equal(await page.getByText("Couldn't load your reminders.").count(), 0);

  // Releasing Mount B's stale initial GET afterward does not corrupt state.
  releaseMountBInitialGet();
  await waitSettled(page, '/api/reminders', beforeGets + 3, mountBInitialResponse);
  assert.equal(settledMountBInitialGet, 1);
  assert.equal(await row(page, 's-recovered').count(), 1);
  assert.equal(await row(page, 's-stale-init').count(), 0);
  assert.deepEqual(server.errors, []);
});

test('Reminders: navigating away while DELETE is pending keeps the deleted row suppressed against a stale GET after returning', async (t) => {
  const { page, server } = await open(t, {
    width: 1280,
    height: 800,
    at: '/reminders?tab=snoozed',
    reminderList: [
      reminder('s1', 'Delete me while leaving', 3_600_000, 'm1'),
      reminder('s2', 'Keep me open', 7_200_000, 'm2'),
    ],
  });
  await row(page, 's1').waitFor();
  await row(page, 's2').waitFor();

  let releaseDelete!: () => void;
  const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve; });
  let releaseRemountGet!: () => void;
  const remountGetGate = new Promise<void>((resolve) => { releaseRemountGet = resolve; });
  let settledDelete = 0;
  let settledRemountGet = 0;
  let heldRemountGet = false;

  await page.route('**/api/reminders**', async (route: any) => {
    const req = route.request();
    if (req.method() === 'DELETE' && new URL(req.url()).pathname === '/api/reminders/s1') {
      await deleteGate;
      server.reminders = server.reminders.filter((one) => one.id !== 's1');
      settledDelete += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true }) });
    }
    if (req.method() === 'GET' && !heldRemountGet) {
      heldRemountGet = true;
      const staleSnapshot = JSON.stringify(server.reminders);
      await remountGetGate;
      settledRemountGet += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: staleSnapshot });
    }
    return route.fallback();
  });

  const beforeDeletes = await settledCount(page, '/api/reminders/s1');
  const beforeGets = await settledCount(page, '/api/reminders');
  const deleteAsked = page.waitForRequest((r: any) => r.method() === 'DELETE' && new URL(r.url()).pathname === '/api/reminders/s1');
  await button(row(page, 's1'), 'Delete reminder').click();
  const deleteRequest = await deleteAsked;
  const deleteResponse = page.waitForResponse((r: any) => r.request() === deleteRequest);

  // Navigate to Chat while DELETE is still pending, unmounting RemindersPage.
  await row(page, 's2').getByRole('link', { name: 'Open message', exact: true }).click();
  await page.getByText('Page /chat').waitFor();

  // Return to Reminders: remounted page issues a GET that captures the pre-delete snapshot.
  const remountGetAsked = page.waitForRequest((r: any) => r.method() === 'GET' && new URL(r.url()).pathname === '/api/reminders');
  await page.goBack();
  const remountGetRequest = await remountGetAsked;
  const remountGetResponse = page.waitForResponse((r: any) => r.request() === remountGetRequest);

  // Pending DELETE completes first (from the unmounted page), then the remounted page's stale GET resolves.
  releaseDelete();
  await waitSettled(page, '/api/reminders/s1', beforeDeletes + 1, deleteResponse);
  assert.equal(settledDelete, 1);

  releaseRemountGet();
  await waitSettled(page, '/api/reminders', beforeGets + 1, remountGetResponse);
  assert.equal(settledRemountGet, 1);

  await row(page, 's2').waitFor();
  assert.equal(await row(page, 's1').count(), 0, 'remounted page must not restore a row whose delete completed cross-mount');
  assert.equal(await row(page, 's2').count(), 1);
  assert.deepEqual(server.errors, []);
});

test('Reminders: paused, offline, and access-loss errors show fresh error states without stale rows', async (t) => {
  const initial = [reminder('s1', 'Review the launch copy', 3_600_000, 'm1')];
  const { page, server } = await open(t, { width: 1280, height: 800, at: '/reminders?tab=snoozed', reminderList: initial });
  await row(page, 's1').waitFor();

  // Paused 503 on delete: calm refusal copy, no extra GET retry, row stays.
  let getsDuringPausedDelete = 0;
  await page.route('**/api/reminders**', async (route: any) => {
    const req = route.request();
    if (req.method() === 'DELETE') {
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'This Deft install started paused: DEFT_PAUSED_START', code: 'PAUSED' }),
      });
    }
    getsDuringPausedDelete += 1;
    return route.fallback();
  });
  await button(row(page, 's1'), 'Delete reminder').click();
  await row(page, 's1').getByRole('alert').getByText('Nothing was changed: this workspace is paused. See the notice at the top of the page.').waitFor();
  assert.equal(getsDuringPausedDelete, 0);
  assert.equal(await row(page, 's1').count(), 1);
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /DEFT_PAUSED_START/);

  // Paused 503 on list read: shows calm paused message, hides stale rows, recovers on Try again.
  await page.unroute('**/api/reminders**');
  let pausedRead = true;
  await page.route('**/api/reminders', async (route: any) => {
    if (route.request().method() === 'GET' && pausedRead) {
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'This Deft install started paused: DEFT_PAUSED_START', code: 'PAUSED' }),
      });
    }
    return route.fallback();
  });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.getByText('This is not available while the workspace is paused. See the notice at the top of the page.').waitFor();
  assert.equal(await page.locator('[data-notification]').count(), 0);
  assert.equal(await page.getByText('No snoozed messages').count(), 0);
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /DEFT_PAUSED_START|Review the launch copy/);
  pausedRead = false;
  await button(page, 'Try again').click();
  await row(page, 's1').waitFor();

  // Offline error on read: shows offline copy, hides stale rows, recovers on online event.
  await page.unroute('**/api/reminders');
  let offline = true;
  await page.route('**/api/reminders', async (route: any) => {
    if (route.request().method() === 'GET' && offline) return route.abort('internetdisconnected');
    return route.fallback();
  });
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('focus'));
  });
  await page.getByText("You're offline. Couldn't load your reminders.").waitFor();
  assert.equal(await page.locator('[data-notification]').count(), 0);
  assert.equal(await page.getByText('No snoozed messages').count(), 0);
  offline = false;
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));
  });
  await row(page, 's1').waitFor();

  // Access loss (403) clears old rows and stays refused across a subsequent 500 until a read works.
  await page.unroute('**/api/reminders');
  let accessStatus: number | null = 403;
  await page.route('**/api/reminders', async (route: any) => {
    if (route.request().method() === 'GET' && accessStatus !== null) {
      return route.fulfill({ status: accessStatus, contentType: 'application/json', body: JSON.stringify({ error: 'Forbidden', code: 'FORBIDDEN' }) });
    }
    return route.fallback();
  });
  for (const status of [403, 500] as const) {
    accessStatus = status;
    await refreshReminders(page);
    await page.getByText("You don't have access to these reminders.").waitFor();
    assert.equal(await page.locator('[data-notification]').count(), 0, String(status));
    assert.equal(await button(page, 'Try again').count(), 0, String(status));
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /Review the launch copy|Forbidden/);
  }
  accessStatus = null;
  server.reminders = [];
  await refreshReminders(page);
  await page.getByText('No snoozed messages').waitFor();
  assert.deepEqual(server.errors, []);
});

test('Reminders on phone (390x844): equal-width tabs and separate 44 px touch targets for Open message and trash', async (t) => {
  const { page, server } = await open(t, {
    width: 390,
    height: 844,
    touch: true,
    mobile: true,
    at: '/reminders?tab=snoozed',
    reminderList: [
      reminder('s1', 'Review the launch copy before the evening handoff with marketing and engineering', 3_600_000, 'msg-launch'),
      reminder('s2', 'Confirm hotel block count', 7_200_000, 'msg-hotel'),
      reminder('p1', 'Call hotel', 10_800_000, null),
    ],
  });
  await row(page, 's1').waitFor();
  await row(page, 's2').waitFor();

  const allTab = page.getByRole('tab', { name: 'All', exact: true });
  const snoozedTab = page.getByRole('tab', { name: 'Snoozed', exact: true });
  const [allBox, snoozedBox] = [await allTab.boundingBox(), await snoozedTab.boundingBox()];
  assert.ok(Math.abs(allBox.width - snoozedBox.width) <= 1, `tabs should be equal width: ${allBox.width} vs ${snoozedBox.width}`);
  assert.ok(allBox.height >= 43.5 && snoozedBox.height >= 43.5, `tabs should be >=44 px tall: ${allBox.height}, ${snoozedBox.height}`);
  assert.ok(await takes44(allTab), 'All tab takes a 44 px tap');
  assert.ok(await takes44(snoozedTab), 'Snoozed tab takes a 44 px tap');
  assert.deepEqual(await tapFaults(page.locator('[role="tab"]')), []);

  const openLink = row(page, 's1').getByRole('link', { name: 'Open message', exact: true });
  const trashBtn = button(row(page, 's1'), 'Delete reminder');
  const [linkBox, trashBox] = [await openLink.boundingBox(), await trashBtn.boundingBox()];
  assert.ok(linkBox.width >= 43.5 && linkBox.height >= 43.5, JSON.stringify(linkBox));
  assert.ok(trashBox.width >= 43.5 && trashBox.height >= 43.5, JSON.stringify(trashBox));
  assert.ok(await takes44(openLink), 'Open message takes a 44 px tap');
  assert.ok(await takes44(trashBtn), 'Delete reminder takes a 44 px tap');

  // Verify expanded 44 px tap areas across tabs and card controls never overlap.
  const boxes: Array<{ name: string; x: number; y: number; w: number; h: number }> = await page
    .locator('[role="tab"], [data-notification] a, [data-notification] [data-row-action]')
    .evaluateAll((all: HTMLElement[]) => all.map((el) => {
      const b = el.getBoundingClientRect();
      return { name: (el.getAttribute('aria-label') || el.innerText).trim().slice(0, 24), x: b.x, y: b.y, w: b.width, h: b.height };
    }));
  assert.equal(boxes.length, 6);
  const taps = boxes.map((b) => ({
    ...b,
    x: b.x - Math.max(0, 44 - b.w) / 2,
    y: b.y - Math.max(0, 44 - b.h) / 2,
    w: Math.max(b.w, 44),
    h: Math.max(b.h, 44),
  }));
  for (const [i, a] of taps.entries()) for (const b of taps.slice(i + 1)) {
    const apart = a.x + a.w <= b.x + 0.5 || b.x + b.w <= a.x + 0.5 || a.y + a.h <= b.y + 0.5 || b.y + b.h <= a.y + 0.5;
    assert.ok(apart, `${a.name} and ${b.name} overlap`);
  }

  // Single-column layout with no horizontal overflow.
  const [card1Box, card2Box] = [await row(page, 's1').boundingBox(), await row(page, 's2').boundingBox()];
  assert.ok(card2Box.y >= card1Box.y + card1Box.height - 0.5, 'cards stack in one column');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scroll');

  // Tapping Open message navigates without triggering delete.
  await openLink.tap();
  await page.getByText('Page /chat').waitFor();
  assert.deepEqual(await opened(page), ['/chat?message=msg-launch']);
  assert.equal(server.reminders.some((one) => one.id === 's1'), true);
  assert.deepEqual(server.errors, []);
});

const PAUSED_REPLY: Failure = { status: 503, body: { error: PAUSED_READ_MESSAGE, code: 'PAUSED' } };
const OTHER_503: Failure = { status: 503, body: { error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' } };

for (const [width, height] of [[1280, 800], [390, 844]] as const) {
  for (const at of ['/inbox', '/bell'] as const) {
    test(`${width} px ${at}: paused refusal shows an info notice without Try again, keeps older rows, and recovers when open`, async (t) => {
      let state: 'paused' | 'open' = 'paused';
      const { page, server } = await open(t, {
        width, height, at, rows: listOf(3), retry: true,
        fails: (p) => state === 'paused' && p === '/api/attention' && PAUSED_REPLY,
      });
      if (at === '/bell') await button(page, 'Bell').click();
      // The panel can cover the notice at the top, so it does not send anybody there.
      const said = at === '/bell' ? PAUSED_PANEL_MESSAGE : PAUSED_READ_MESSAGE;
      const notice = page.getByRole('status').filter({ hasText: PAUSED_PANEL_MESSAGE });
      await notice.waitFor();
      assert.equal(await button(page, 'Try again').count(), 0);
      const text = await page.evaluate(() => document.body.innerText);
      assert.doesNotMatch(text, /Could not load the count|Could not load your notifications\.|Nothing is waiting on you/);
      assert.equal((await notice.innerText()).trim(), said);
      const infoBorder = await notice.evaluate((el: HTMLElement) => getComputedStyle(el).borderColor);
      const expectedInfo = await notice.evaluate(() => {
        const probe = document.createElement('div');
        probe.style.borderColor = 'color-mix(in srgb, var(--callout-info) 35%, transparent)';
        document.body.appendChild(probe);
        const color = getComputedStyle(probe).borderColor;
        probe.remove();
        return color;
      });
      assert.equal(infoBorder, expectedInfo, 'info callout colour');
      const subline = at === '/bell'
        ? page.locator('[role="dialog"] p').nth(1)
        : page.locator('h1 + p');
      assert.equal((await subline.innerText()).trim(), '');

      // When the workspace opens again, the list arrives without clicking anything.
      state = 'open';
      await row(page, 'n1').waitFor();
      await notice.waitFor({ state: 'detached' });
      assert.equal(await page.locator('[data-notification]').count(), 3);

      // Pausing after rows were loaded keeps those rows on screen under the info notice.
      state = 'paused';
      await readAgain(page);
      await notice.waitFor();
      assert.equal(await button(page, 'Try again').count(), 0);
      assert.equal(await page.locator('[data-notification]').count(), 3);
      assert.equal((await subline.innerText()).trim(), '');
      assert.deepEqual(server.errors, []);
    });

    test(`${width} px ${at}: Mark seen rests while the workspace is paused`, async (t) => {
      let paused = false;
      const { page, server } = await open(t, {
        width, height, at, rows: listOf(3), unseen: 2,
        fails: (p) => p === '/api/attention/mark-all-seen' ? (paused ? PAUSED_REPLY : 500) : paused && p === '/api/attention' && PAUSED_REPLY,
      });
      if (at === '/bell') await button(page, 'Bell').click();
      const markSeen = button(page, 'Mark seen');
      await markSeen.click();
      const refused = page.getByRole('alert').filter({ hasText: 'These were not marked as seen. Try again.' });
      await refused.waitFor();
      paused = true;
      await readAgain(page);
      await page.getByRole('status').filter({ hasText: PAUSED_PANEL_MESSAGE }).waitFor();
      // The page takes the button away, the panel keeps its place.
      if (at === '/bell') assert.equal(await markSeen.isDisabled(), true);
      else assert.equal(await markSeen.count(), 0);
      assert.equal(await refused.count(), 0, 'nothing to try again now');
      paused = false;
      await readAgain(page);
      assert.equal(await markSeen.isEnabled(), true);
      assert.deepEqual(server.errors, []);
    });

    test(`${width} px ${at}: a 503 without PAUSED keeps the error wording and Try again`, async (t) => {
      const { page, server } = await open(t, {
        width, height, at, rows: listOf(2),
        fails: (p) => p === '/api/attention' && OTHER_503,
      });
      if (at === '/bell') await button(page, 'Bell').click();
      await button(page, 'Try again').waitFor();
      const text = await page.evaluate(() => document.body.innerText);
      assert.match(text, /Could not load the count/);
      assert.match(text, /Could not load your notifications\./);
      assert.equal(text.includes(PAUSED_PANEL_MESSAGE), false);
      assert.deepEqual(server.errors, []);
    });
  }
}

test('Activity: a history that failed for another reason keeps its words and Try again while the workspace is paused', async (t) => {
  let history = true;
  const { page, server } = await open(t, {
    width: 1280, height: 800, at: '/inbox?lane=activity',
    fails: (p) => (p === '/api/attention' ? PAUSED_REPLY : p === '/api/work-intents' && history && OTHER_503),
  });
  await button(page, 'Try again').waitFor();
  // Both answers are in after this, whichever came first.
  await readAgain(page);
  assert.equal(await page.getByRole('status').filter({ hasText: PAUSED_PANEL_MESSAGE }).count(), 0);
  await page.getByText('Could not load your activity.').first().waitFor();
  history = false;
  await button(page, 'Try again').click();
  await page.getByRole('status').filter({ hasText: PAUSED_READ_MESSAGE }).waitFor();
  assert.equal(await button(page, 'Try again').count(), 0);
  assert.deepEqual(server.errors, []);
});
