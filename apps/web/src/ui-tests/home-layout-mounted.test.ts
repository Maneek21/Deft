import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';
import { PAUSED_READ_MESSAGE } from '../lib/paused-notice';

// Home (170) in a browser: the real app layout with the real Home page in it, the network, socket and sign-in replaced
// (test/mounted). The whole month is in its card on a laptop, the page has its air, and in one column every card is as
// tall as what is in it. What Home says and links to is in home.test.tsx, which needs no browser.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, onClick, ...rest }) { return createElement('a', { href, onClick: (e) => { onClick?.(e); e.preventDefault(); }, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
  'simple-peer': 'export default class Peer {}',
};
const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { useChatContext } from '@/lib/chat-context';
import AppLayout from ${JSON.stringify(path.join(web, 'src/app/(app)/layout.tsx'))};
import Home from ${JSON.stringify(path.join(web, 'src/app/(app)/dashboard/page.tsx'))};
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
function Page() {
  window.chat = useChatContext();
  return createElement(Home);
}
createRoot(document.getElementById('root')).render(createElement(SWRConfig, { value: { dedupingInterval: 0 } }, createElement(AppLayout, null, createElement(Page))));`;

const task = (n: number) => ({ id: `task-${n}`, title: `Write the notes for week ${n}`, status: 'todo', priority: 'p2', project_prefix: 'DEF', project_name: 'Deft', number: n, due_date: null });
const HOME = {
  '/api/dashboard': {
    greeting: '', standup: null, due_today: [], due_this_week: [], overdue: [task(1)], in_progress: [], my_work: Array.from({ length: 30 }, (_, i) => task(i + 1)),
    unread_spaces: [{ space_id: 'space-a', space_name: 'general', space_type: 'public', unread_count: 22, last_message: 'Ready when you are', last_message_by: 'Person 00', last_message_at: '2026-12-14T10:00:00.000Z' }],
    recent_activity: [], projects: [], attention: [], agent_activity: [],
  },
  '/api/dashboard/my-insights': { activity: { messages_sent: 3, tasks_completed: 2, spaces_active: ['general'] }, expertise: [], pace: [] },
  '/api/dashboard/agent-activity': [],
  '/api/calendar': { tasks: [], events: [], notes: [] },
  '/api/agent/actions/pending': [],
  // Home's unread sentence counts what the Chat badge does (Q18): the same 22 in general.
  '/api/spaces/unread': [{ space_id: 'space-a', unread: 22 }],
};

const LAYOUT_KEY = 'dashboard4:layout:u-priya';
/** A layout as release 169 saved it for a member: no Needs you, a narrow Calendar, the person's own order below 768 px. */
const place = (instanceId: string, x: number, y: number, w: number, h: number) => ({ instanceId, widgetId: `deft.${instanceId}`, x, y, w, h });
const SAVED_169 = JSON.stringify({
  version: 2,
  placements: [place('today', 0, 0, 8, 4), place('calendar', 8, 0, 4, 6), place('unread', 0, 4, 4, 4), place('agent', 4, 4, 4, 4)],
  responsiveLayouts: { sm: [{ i: 'unread', x: 0, y: 0, w: 6, h: 4 }, { i: 'today', x: 0, y: 4, w: 6, h: 4 }], xxs: [{ i: 'unread', x: 0, y: 0, w: 2, h: 4 }, { i: 'today', x: 0, y: 4, w: 2, h: 4 }] },
});

/** The script to run in a page that has a #root. */
async function homeScript(): Promise<string> {
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } }; window.__deftLiveUser = true;' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^(next\/(link|image)|simple-peer)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  return result.outputFiles[0].text;
}

let css = '';
let js = '';
let browser: any;
before(async () => {
  // The grid's own styles come with the script in the app; here they join the page's.
  const grid = await Promise.all(['react-grid-layout/css/styles.css', 'react-resizable/css/styles.css'].map((file) => readFile(require.resolve(file), 'utf8')));
  css = `${await appStyles(['src/app/(app)/layout.tsx', 'src/app/(app)/dashboard', 'src/components'])}\n${grid.join('\n')}`;
  js = await homeScript();
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: any, width: number, height: number, { saved = '', down = false, answers = {} as Record<string, unknown>, touch = width < 768, ready = 'No recent actions.', theme = 'light' as 'light' | 'dark', role = 'member' } = {}) {
  const session = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  t.after(() => session.close());
  // Code handed to the page keeps the names esbuild gives its functions.
  await session.addInitScript('globalThis.__name = (value) => value;');
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) }) : route.abort());
  await page.goto(`${ORIGIN}/dashboard`);
  await page.evaluate((data: any) => { (window as any).__deftTestData = data; }, { spaces: SPACES, people: PEOPLE });
  // While this is set the approvals queue answers with an error.
  await page.evaluate((value: boolean) => { (window as any).__deftDown = value; }, down);
  await page.evaluate((value: string) => { (window as any).__deftTestUser = { role: value }; }, role);
  if (saved) await page.evaluate(([key, value]: string[]) => localStorage.setItem(key!, value!), [LAYOUT_KEY, saved]);
  // A test changes what the server answers through window.__deftHome.
  await page.evaluate((home: Record<string, unknown>) => { (window as any).__deftHome = home; }, { ...HOME, ...answers });
  await page.evaluate(`window.__deftApiOverride = (() => { const home = window.__deftHome; const rest = ${SERVER};
    return (method, bare, full) => window.__deftDown && bare === '/api/agent/actions/pending' ? { status: 502, body: {} }
      : method === 'GET' && bare in home ? { body: home[bare] } : rest(method, bare, full); })()`);
  await page.addScriptTag({ content: js });
  await page.locator('.widget-shell button[aria-pressed]').first().waitFor();
  await page.getByText(ready).first().waitFor();
  return { page, errors };
}
test('chat learns about a newly connected agent, a changed alias and removal without a reload', async t => {
  const owner = { id: 'u-priya', kind: 'human', name: 'Priya', role: 'owner' };
  const agent = { id: 'agent', kind: 'agent', name: 'Coding Buddy', agent_slug: 'claude' };
  const { page, errors } = await open(t, 1190, 820, { answers: { '/api/members': [owner] } });
  await page.waitForFunction(() => (window as any).chat.orgMembers.length === 1);
  for (const members of [[owner, agent], [owner, { ...agent, agent_slug: 'helper', agent_handle_aliases: ['codex'] }], [owner]]) {
    await page.evaluate((rows: unknown[]) => {
      (window as any).__deftHome['/api/members'] = rows;
      (window as any).chat.refreshOrgMembers();
    }, members);
    await page.waitForFunction((rows: unknown[]) => (window as any).chat.orgMembersLoaded
      && JSON.stringify((window as any).chat.orgMembers) === JSON.stringify(rows), members);
  }
  assert.deepEqual(errors, []);
});
test('the standup: a picture from another site is a link, asked for once it is pressed', async (t) => {
  const summary = '## Done\n- Lights are up <img src="https://evil.test/1.png" alt="the lights">\n- <img src="//evil.test/2.png">';
  const { page, errors } = await open(t, 1190, 820, { answers: { '/api/dashboard': { ...HOME['/api/dashboard'], standup: { summary, date: '2026-12-14T09:00:00.000Z', generator: 'agent', model: 'm' } } } });
  const outside: string[] = [];
  page.context().on('request', (request: any) => { if (!request.url().startsWith(`${ORIGIN}/`)) outside.push(request.url()); });
  await page.context().route('https://evil.test/**', (route: any) => route.fulfill({ contentType: 'text/plain', body: '' }));
  await page.getByRole('button', { name: /standup/i }).first().click();
  const panel = page.getByRole('region', { name: 'Daily standup' }).or(page.getByRole('dialog', { name: 'Daily standup' }));
  await panel.getByText('Lights are up').waitFor();
  assert.equal(await panel.locator('img').count(), 0);
  const link = panel.getByRole('link', { name: '[Image] the lights' });
  assert.deepEqual([await link.getAttribute('href'), await link.getAttribute('target'), await link.getAttribute('rel')], ['https://evil.test/1.png', '_blank', 'noopener noreferrer']);
  assert.equal(await link.evaluate((element: Element) => getComputedStyle(element).textDecorationLine), 'underline', 'it looks like a link');
  await link.hover();
  await link.focus();
  assert.equal(outside.length, 0, 'no other site is asked');
  const [opened] = await Promise.all([page.context().waitForEvent('page'), page.keyboard.press('Enter')]);
  await opened.waitForLoadState();
  assert.deepEqual(outside.filter((url) => !url.endsWith('/favicon.ico')), ['https://evil.test/1.png']);
  assert.deepEqual(errors, []);
});
const box = async (locator: any) => { const b = await locator.boundingBox(); assert.ok(b, 'it is on screen'); return b as { x: number; y: number; width: number; height: number }; };
const near = (actual: number, wanted: number, what: string) => assert.ok(Math.abs(actual - wanted) <= 2, `${what}: ${actual}, wanted ${wanted}`);
const card = (page: any, title: string) => page.locator('.widget-shell').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
/** The part of a card under its title, which scrolls when what is in it is taller. */
const body = (page: any, title: string) => card(page, title).locator(':scope > div').last();
/** How many pixels of a card's content are out of view. */
const hidden = (page: any, title: string) => body(page, title).evaluate((el: Element) => el.scrollHeight - el.clientHeight);

for (const [width, height] of [[1440, 900], [1280, 800]]) test(`${width} px: the whole month is in its card, and Needs you stands beside Today`, async (t) => {
  const { page, errors } = await open(t, width!, height!);
  const calendar = card(page, 'Calendar');
  const days = calendar.locator('button[aria-pressed]');
  assert.equal(await days.count(), 42, 'six weeks');
  assert.ok(await hidden(page, 'Calendar') <= 1, `the month needs no scrolling: ${await hidden(page, 'Calendar')} px out of view`);
  const outer = await box(calendar);
  const last = await box(days.last());
  assert.ok(last.y + last.height <= outer.y + outer.height, 'the last week is inside the card');
  const needs = await box(card(page, 'Needs you'));
  const today = await box(card(page, 'Today'));
  near(today.y, needs.y, 'one row');
  assert.ok(today.x >= needs.x + needs.width, 'side by side');
  assert.deepEqual(errors, []);
});

test('there is air above the date, under it, and between a card’s title and what is in it', async (t) => {
  const { page } = await open(t, 1440, 900);
  const panel = await box(page.locator('main'));
  const date = await box(page.getByRole('heading', { level: 1 }));
  near(date.y - panel.y, 40, 'above the date');
  near((await box(page.locator('p.lede'))).y - (date.y + date.height), 16, 'from the date to the sentence');
  for (const title of ['My work', 'Agent', 'My insights']) {
    const head = await box(card(page, title).locator(':scope > header'));
    near((await box(body(page, title).locator(':scope > *').first())).y - (head.y + head.height), 14, `under “${title}”`);
  }
});

test('390 px: every card is as tall as what is in it, and a long list scrolls inside its card', async (t) => {
  const { page, errors } = await open(t, 390, 844);
  const agent = await box(card(page, 'Agent'));
  assert.ok(agent.height < 160, `a card with one line in it is short: ${agent.height}`);
  const work = await box(card(page, 'My work'));
  assert.ok(work.height <= 481, `a long list stops at a height: ${work.height}`);
  assert.ok(await hidden(page, 'My work') > 100, 'and scrolls inside');
  assert.ok(await hidden(page, 'Calendar') <= 1, 'the month is whole here too');
  assert.ok((await box(card(page, 'Calendar').locator('button[aria-pressed]').first())).height >= 44, 'a day is a touch target');
  const view = card(page, 'My work').getByRole('link', { name: 'View My work' });
  assert.ok((await box(view)).height >= 44, '“View” is a touch target');
  const title = await box(card(page, 'My work').getByRole('heading'));
  near((await box(body(page, 'My work').locator(':scope > *').first())).y - (title.y + title.height), 14, 'and the title is no further from its rows for it');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll');
  assert.deepEqual(errors, []);
});

test('a layout saved by 169 is shown as it was saved, with what needs the person above it, and is not rewritten', async (t) => {
  const { page, errors } = await open(t, 1440, 900, { saved: SAVED_169, answers: { '/api/agent/actions/pending': [{ id: 'a' }] } });
  await page.getByRole('heading', { name: 'Needs you' }).waitFor();
  const calendar = await box(card(page, 'Calendar'));
  const today = await box(card(page, 'Today'));
  near(calendar.y, today.y, 'the calendar stays beside Today');
  near(calendar.height, 6 * 72 - 12, 'and keeps its height');
  assert.ok((await box(page.getByRole('heading', { name: 'Needs you' }))).y < today.y, 'the card stands above the grid');
  assert.ok(await hidden(page, 'Calendar') <= 1, 'the month fits the narrow card too');
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate((key: string) => localStorage.getItem(key), LAYOUT_KEY), SAVED_169);
  assert.deepEqual(errors, []);
});

test('the keyboard stays on the card when Retry goes, and on the next card when one is removed', async (t) => {
  const { page } = await open(t, 1440, 900, { down: true });
  const retry = page.getByRole('button', { name: 'Retry' });
  await retry.waitFor();
  await retry.focus();
  await page.evaluate('window.__deftDown = false');
  await page.keyboard.press('Enter');
  await retry.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Needs you');

  await page.getByRole('button', { name: 'Customize dashboard' }).click();
  const remove = page.getByRole('button', { name: 'Remove Today widget' });
  await remove.focus();
  await page.keyboard.press('Enter');
  await remove.waitFor({ state: 'detached' });
  assert.match(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? ''), /^Remove .+ widget$/);
});

test('“Ask Defty” says when it cannot open the chat', async (t) => {
  const { page } = await open(t, 1440, 900);
  await page.getByRole('button', { name: 'Ask Defty' }).click();
  await page.getByRole('alert').filter({ hasText: 'Could not open a chat with Defty.' }).waitFor();
});

/** A saved layout with the cards named, each four columns wide and as high as said, in the order given. */
const layoutOf = (cards: [string, number, Record<string, unknown>?][]) => JSON.stringify({
  version: 2,
  placements: cards.map(([id, h, config], i) => ({ ...place(id, (i % 3) * 4, Math.floor(i / 3) * 6, 4, h), ...(config ? { config } : {}) })),
});
const saved = (page: any) => page.evaluate((key: string) => localStorage.getItem(key), LAYOUT_KEY) as Promise<string>;
const activeText = (page: any) => page.evaluate(() => document.activeElement?.textContent ?? '') as Promise<string>;

test('a running timer and a note just typed survive Customize, Done and a turned phone', async (t) => {
  const { page, errors } = await open(t, 390, 844, { saved: layoutOf([['focus', 4], ['quick-note', 4], ['calendar', 6], ['agent', 4]]) });
  await page.getByRole('button', { name: 'Start focus timer' }).click();
  const note = page.getByRole('textbox', { name: 'Quick note' });
  await note.fill('last words');
  await page.getByRole('button', { name: 'Customize dashboard' }).click();
  await page.getByRole('button', { name: 'Done customizing' }).click();
  for (const [width, height] of [[844, 390], [1280, 800], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(200);
    assert.equal(await page.getByRole('button', { name: 'Pause focus timer' }).count(), 1, `the timer still runs at ${width}`);
    assert.equal(await note.inputValue(), 'last words', `the note stays at ${width}`);
  }
  await page.waitForFunction(([key]: string[]) => localStorage.getItem(key!)?.includes('last words'), [LAYOUT_KEY]);
  assert.deepEqual(errors, []);
});

test('in one column the cards stand in the person’s own order, one under the other', async (t) => {
  const { page } = await open(t, 390, 844, { saved: SAVED_169 });
  // Unread was moved above Today in the narrow layout; the others keep their places by it.
  const boxes = [];
  for (const title of ['Unread', 'Calendar', 'Today', 'Agent']) boxes.push(await box(card(page, title)));
  for (let i = 1; i < boxes.length; i++) assert.ok(boxes[i]!.y >= boxes[i - 1]!.y + boxes[i - 1]!.height, `card ${i} stands under the one before it`);
});

test('Customize then Done with nothing moved saves nothing', async (t) => {
  for (const width of [800, 1440]) {
    const { page } = await open(t, width, 900, { saved: SAVED_169 });
    await page.getByRole('button', { name: 'Customize dashboard' }).click();
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: 'Done customizing' }).click();
    await page.waitForTimeout(200);
    assert.equal(await saved(page), SAVED_169, `at ${width}`);
  }
});

test('a height given to a card in one column is its greatest height there', async (t) => {
  const { page, errors } = await open(t, 800, 900, { saved: layoutOf([['my-work', 5], ['calendar', 6], ['agent', 4]]) });
  near((await box(card(page, 'My work'))).height, 480, 'without one, a long list stops at 480');
  await page.getByRole('button', { name: 'Customize dashboard' }).click();
  const handle = page.locator('.react-grid-item').filter({ has: page.getByRole('heading', { name: 'My work' }) }).locator('.react-resizable-handle-se');
  // Away from the screen's edges, and after the grid's own 200 ms transitions.
  await handle.evaluate((el: Element) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(300);
  const grip = await box(handle);
  const under = await handle.evaluate((el: Element) => {
    const at = el.getBoundingClientRect();
    const top = document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2);
    return top === el ? 'the handle' : `${top?.tagName} ${top?.className}`;
  });
  assert.equal(under, 'the handle', 'nothing covers the handle');
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 - 72, { steps: 12 });
  await page.mouse.up();
  await page.getByRole('button', { name: 'Done customizing' }).click();
  await page.waitForTimeout(200);
  // The narrow height first, so that a failure says whether it was never saved or saved and not read.
  const kept = JSON.parse(await saved(page)).responsiveLayouts ?? {};
  const narrowHeights = Object.fromEntries(['sm', 'xs', 'xxs'].map((name) => [name, kept[name]?.find((entry: { i: string }) => entry.i === 'my-work')?.h]));
  const gridWidth = (await box(page.locator('.dashboard4-grid'))).width;
  assert.ok(Object.values(narrowHeights).includes(4), `a narrow height of 4 was saved: ${JSON.stringify(narrowHeights)} at a grid ${gridWidth} wide`);
  // One row less than it was: four rows is also the smallest this card goes.
  near((await box(card(page, 'My work'))).height, 4 * 72 - 12, `the height the person gave (saved ${JSON.stringify(narrowHeights)}, grid ${gridWidth} wide)`);
  assert.ok(await hidden(page, 'My work') > 100, 'and it scrolls inside');
  assert.equal(JSON.parse(await saved(page)).placements[0].h, 5, 'the two-column height stays');
  assert.deepEqual(errors, []);
});

test('after Remove the keyboard goes to the next card’s own button', async (t) => {
  const links = { items: [{ label: 'Docs', url: 'https://example.com' }] };
  const { page } = await open(t, 1440, 900, { saved: layoutOf([['today', 4], ['links', 4, links], ['calendar', 6], ['agent', 4]]) });
  await page.getByRole('button', { name: 'Customize dashboard' }).click();
  const remove = page.getByRole('button', { name: 'Remove Today widget' });
  await remove.focus();
  await page.keyboard.press('Enter');
  await remove.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Remove Links widget');
});

test('the last link and a dismissed starter card leave the keyboard somewhere', async (t) => {
  const links = { items: [{ label: 'Docs', url: 'https://example.com' }] };
  const { page } = await open(t, 1440, 900, {
    saved: layoutOf([['links', 4, links], ['calendar', 6], ['agent', 4]]),
    answers: { '/api/auth/onboarding': { completed: false }, '/api/members': [] },
  });
  const link = page.getByRole('button', { name: 'Remove Docs' });
  await link.focus();
  await page.keyboard.press('Enter');
  await link.waitFor({ state: 'detached' });
  assert.equal(await activeText(page), 'Links');

  const dismissals = page.getByRole('button', { name: /^Dismiss / });
  await dismissals.first().waitFor();
  for (let left = await dismissals.count(); left > 0; left--) {
    await dismissals.first().focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(100);
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'BODY', `with ${left - 1} cards left`);
  }
});

test('the chosen day is underlined, and what it holds is brought into view', async (t) => {
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const due = { id: 'due-1', number: 7, title: 'Due on the chosen day', status: 'todo', priority: 'p2', due_date: day, project_prefix: 'DEF', project_color: null };
  const { page } = await open(t, 1440, 900, { answers: { '/api/calendar': { tasks: [due], events: [], notes: [] } } });
  const today = card(page, 'Calendar').locator('button[aria-current="date"]');
  // The month has arrived once the day says what it holds.
  await card(page, 'Calendar').locator('button[aria-current="date"][aria-label$="1 item"]').waitFor();
  await today.click();
  assert.equal(await today.locator('span').first().evaluate((el: Element) => getComputedStyle(el).textDecorationLine), 'underline');
  const row = card(page, 'Calendar').getByRole('link', { name: /Due on the chosen day/ });
  await row.waitFor();
  const [shown, outer] = [await box(row), await box(body(page, 'Calendar'))];
  assert.ok(shown.y + shown.height <= outer.y + outer.height + 1, 'the row is inside what the card shows');
});

const BUSY = {
  '/api/dashboard': { ...HOME['/api/dashboard'], attention: [{ kind: 'overdue_task', severity: 'critical', title: 'Write the notes for week 1', href: '/tasks?task=DEF-1', task_id: 'task-1', at: null }] },
  '/api/agent/actions/pending': [{ id: 'a' }],
};

for (const width of [360, 390]) test(`${width} px: no link in the sentence covers another`, async (t) => {
  const { page } = await open(t, width, 780, { answers: BUSY });
  const links = page.locator('p.lede a');
  await links.nth(2).waitFor();
  const boxes: Awaited<ReturnType<typeof box>>[] = [];
  for (let i = 0; i < await links.count(); i++) boxes.push(await box(links.nth(i)));
  for (const [i, a] of boxes.entries()) {
    assert.ok(a.height >= 43.5, `a touch target: ${a.height}`);
    for (const b of boxes.slice(i + 1)) {
      const apart = a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
      assert.ok(apart, `${JSON.stringify(a)} covers ${JSON.stringify(b)}`);
    }
  }
});

test('on a touch screen as wide as a tablet a row is a full touch target', async (t) => {
  const { page } = await open(t, 1024, 768, { touch: true, answers: BUSY });
  const row = card(page, 'Needs you').getByRole('link', { name: /Write the notes for week 1/ });
  assert.ok((await box(row)).height >= 43.5);
});

test('a request decided elsewhere stops being offered on the Agent card', async (t) => {
  const request = { id: 'p1', action: 'post_message', params: {}, approval_status: 'pending', viewer_can_review: true, executed_at: null, created_at: '2026-12-14T08:00:00.000Z', error: null, agent_employee_id: null };
  const { page, errors } = await open(t, 1440, 900, {
    ready: 'Awaiting approval',
    answers: { '/api/agent/actions/pending': [{ id: 'p1' }], '/api/dashboard/agent-activity': [request] },
  });
  await card(page, 'Agent').getByRole('link', { name: 'Review in Notifications' }).waitFor();
  // A return to the window reads again only after the first 5 seconds (SWR's focusThrottleInterval).
  await page.waitForTimeout(5100);
  await page.evaluate((done: unknown) => {
    const home = (window as any).__deftHome;
    home['/api/agent/actions/pending'] = [];
    home['/api/dashboard/agent-activity'] = [done];
    window.dispatchEvent(new Event('focus'));
  }, { ...request, approval_status: 'rejected' });
  await card(page, 'Agent').getByRole('link', { name: 'Review in Notifications' }).waitFor({ state: 'detached' });
  assert.equal(await card(page, 'Agent').getByText('Awaiting approval').count(), 0);
  assert.deepEqual(errors, []);
});

test('390 px: the × on a first-steps card is a full touch target', async (t) => {
  const { page } = await open(t, 390, 844, { answers: { '/api/auth/onboarding': { completed: false }, '/api/members': [] } });
  const dismiss = page.getByRole('button', { name: /^Dismiss / }).first();
  await dismiss.waitFor();
  const size = await box(dismiss);
  assert.ok(size.width >= 43.5 && size.height >= 43.5, JSON.stringify(size));
});

test('a card that scrolls and holds nothing to focus can be scrolled with the keyboard', async (t) => {
  const recent_activity = Array.from({ length: 30 }, (_, i) => ({ id: `a${i}`, action: 'created', user_name: 'Ravi Lund', task_number: i + 1, task_prefix: 'DEF', created_at: '2026-12-14T09:00:00.000Z' }));
  const { page } = await open(t, 1440, 900, {
    saved: layoutOf([['activity', 3], ['calendar', 6], ['agent', 4]]),
    answers: { '/api/dashboard': { ...HOME['/api/dashboard'], recent_activity } },
  });
  const region = page.getByRole('group', { name: 'Activity' });
  await region.waitFor();
  await region.focus();
  await page.keyboard.press('End');
  await page.waitForFunction(() => (document.activeElement?.scrollTop ?? 0) > 0);
  // The calendar scrolls or not, but it has buttons: it needs no stop of its own.
  assert.equal(await page.getByRole('group', { name: 'Calendar' }).count(), 0);
});

// Screen fixes, batch 1 (170), P1: the "All N in Notifications" link at the foot of Needs you was cut in half by the
// card's scroll edge at laptop size. At every size the grid gives the card (from its smallest, 4 by 3, up), the link
// shows whole inside the card, and the rows above it still scroll.
const NEEDS_MANY = {
  '/api/dashboard': {
    ...HOME['/api/dashboard'],
    overdue: [task(1), task(2), task(3)],
    attention: [
      ...[1, 2, 3].map((n) => ({ kind: 'overdue_task', severity: 'critical', title: `Write the notes for week ${n} and send them to everyone on the release list before the Friday call`, href: `/tasks?task=DEF-${n}`, task_id: `task-${n}`, at: null })),
      ...[1, 2, 3].map((n) => ({ kind: 'recent_decision', severity: 'info', title: `Decision ${n}: ship the notes on Fridays`, href: `/knowledge/d${n}`, wiki_page_id: `d${n}`, ...(n === 2 && { is_reversed: true }), at: null })),
    ],
  },
  '/api/attention': { session_scope: 'mounted-session', items: [], counts: { needs_you: { count: 34, unseen: 2 }, updates: { count: 0, unseen: 0 } }, next_cursor: null },
};
for (const [width, height] of [[1440, 900], [1280, 800]]) test(`P1, ${width} px: “All N in Notifications” shows whole at every size of Needs you, and the rows still scroll`, async (t) => {
  for (const [w, h] of [[4, 3], [6, 3], [6, 4], [12, 3], [6, 6]]) {
    const saved = JSON.stringify({ version: 2, placements: [place('needs-you', 0, 0, w!, h!), place('calendar', 0, h!, 4, 6), place('agent', 4, h!, 4, 4)] });
    const { page, errors } = await open(t, width!, height!, { saved, answers: NEEDS_MANY });
    const link = card(page, 'Needs you').getByRole('link', { name: 'All 34 in Notifications' });
    await link.waitFor();
    const where = `${w}x${h}`;
    // A decision that no longer holds says so.
    assert.deepEqual(await card(page, 'Needs you').getByRole('link', { name: /ship the notes on Fridays/ }).allInnerTexts(),
      [1, 2, 3].map((n) => `${n === 2 ? 'Reversed: ' : ''}Decision ${n}: ship the notes on Fridays`), where);
    const seen = async () => link.evaluate((el: Element) => {
      const scroller = el.closest('.widget-shell')!.querySelector(':scope > div')! as HTMLElement;
      const a = el.getBoundingClientRect();
      const s = scroller.getBoundingClientRect();
      const top = document.elementFromPoint(a.x + a.width / 2, a.y + a.height / 2);
      return { inside: a.top >= s.top - 0.5 && a.bottom <= s.bottom + 0.5 && a.height > 0, onTop: Boolean(top && el.contains(top)), at: [a.top, a.bottom, s.top, s.bottom] };
    });
    const first = await seen();
    assert.ok(first.inside, `${where}: the link is whole inside the card ${JSON.stringify(first.at)}`);
    assert.ok(first.onTop, `${where}: nothing lies over the link`);
    const overflow = await hidden(page, 'Needs you');
    if (overflow > 1) {
      // The rows scroll under it, and the link stays whole wherever they are.
      await body(page, 'Needs you').evaluate((el: Element) => { el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(50);
      assert.ok(await body(page, 'Needs you').evaluate((el: Element) => el.scrollTop) > 0, `${where}: the rows still scroll`);
      const last = await seen();
      assert.ok(last.inside && last.onTop, `${where}: still whole at the end of the rows ${JSON.stringify(last.at)}`);
      await body(page, 'Needs you').evaluate((el: Element) => { el.scrollTop = Math.floor(el.scrollHeight / 3); });
      await page.waitForTimeout(50);
      const middle = await seen();
      assert.ok(middle.inside && middle.onTop, `${where}: and in the middle ${JSON.stringify(middle.at)}`);
    }
    // Every row is still reachable: the last decision can be scrolled into view, clear of the footer.
    const lastDecision = card(page, 'Needs you').getByRole('link', { name: 'Decision 3: ship the notes on Fridays' });
    await lastDecision.evaluate((el: Element) => el.scrollIntoView({ block: 'nearest' }));
    await body(page, 'Needs you').evaluate((el: Element) => { el.scrollTop = el.scrollHeight; });
    const clear = await lastDecision.evaluate((el: Element) => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return Boolean(top && el.contains(top));
    });
    assert.ok(clear, `${where}: the last row is not left under the footer`);
    assert.deepEqual(errors, []);
  }
});

// Round 3 (L): the footer stood 4 px above the bottom of the card's scrolling body (its padding), on a box only as
// tall as its line, so a row scrolled under it showed below its link and around it, the two texts reading through
// each other. Now, at every size of the card, in light and dark, wherever the rows are scrolled to: the link takes a
// press at its middle, the footer is drawn on an opaque surface with a line above it, and every point of its band,
// down to the bottom of the body, is the footer's own (no row shows there); the last row still scrolls clear of it.
// Round 4 (G): above the hairline a row going under the footer fades out: with a row's letters standing across the
// hairline, the 3 px just above it show them at most at FADE_MOST of their contrast (without the fade, as much as
// they have elsewhere: the same strip is measured with the fade turned off, to show the letters are there).
/** The most of a row's letter contrast the 3 px just above the footer's hairline may show. */
const FADE_MOST = 0.35;
for (const theme of ['light', 'dark'] as const) test(`L, 1440 px, ${theme}: the Needs you footer hides the rows under it, and fades them out above it, at every size of the card`, async (t) => {
  let faded = 0;
  for (const [w, h] of [[4, 3], [6, 3], [6, 4], [12, 3], [6, 6]]) {
    const saved = JSON.stringify({ version: 2, placements: [place('needs-you', 0, 0, w!, h!), place('calendar', 0, h!, 4, 6), place('agent', 4, h!, 4, 4)] });
    const { page, errors } = await open(t, 1440, 900, { saved, answers: NEEDS_MANY, theme });
    const link = card(page, 'Needs you').getByRole('link', { name: 'All 34 in Notifications' });
    await link.waitFor();
    const where = `${w}x${h} ${theme}`;
    const scrolled = await hidden(page, 'Needs you');
    for (const part of scrolled > 1 ? [0, 1 / 3, 2 / 3, 1] : [0]) {
      await body(page, 'Needs you').evaluate((el: Element, at: number) => { el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * at); }, part);
      await page.waitForTimeout(50);
      const seen = await link.evaluate((el: Element) => {
        const foot = el.closest('[data-needs-you-footer]')! as HTMLElement;
        const scroller = el.closest('.widget-shell')!.querySelector(':scope > div:last-child')! as HTMLElement;
        const a = el.getBoundingClientRect();
        const f = foot.getBoundingClientRect();
        const s = scroller.getBoundingClientRect();
        const middle = document.elementFromPoint(a.x + a.width / 2, a.y + a.height / 2);
        const style = getComputedStyle(foot);
        const alpha = /rgba?\(([^)]+)\)/.exec(style.backgroundColor)?.[1]!.split(',').map(Number)[3] ?? 1;
        // Every point of the footer's band, from its top down to the bottom of the body: the footer's, or the body's
        // own empty padding; never a row.
        const strays: string[] = [];
        for (let y = f.top + 1; y < s.bottom - 0.5; y += 2) {
          for (const x of [f.left + 6, f.left + f.width / 4, f.left + f.width / 2, f.left + (f.width * 3) / 4, f.right - 6]) {
            const hit = document.elementFromPoint(x, y);
            // The body's own padding (empty card surface, at the very end of the scroll) is no row.
            if (!hit || !(foot.contains(hit) || hit === scroller)) strays.push(`${Math.round(x)},${Math.round(y)}: ${hit ? (hit.textContent ?? '').trim().slice(0, 24) || hit.tagName : 'nothing'}`);
          }
        }
        return { onTop: Boolean(middle && el.contains(middle)), background: style.backgroundColor, alpha, line: parseFloat(style.borderTopWidth), strays: strays.slice(0, 4), gap: s.bottom - f.bottom };
      });
      const at = `${where}, scrolled ${Math.round(part * 100)}%`;
      assert.ok(seen.onTop, `${at}: a press at the link's middle reaches it`);
      assert.equal(seen.alpha, 1, `${at}: the footer is opaque (${seen.background})`);
      assert.ok(seen.line >= 1, `${at}: a line above the footer`);
      assert.deepEqual(seen.strays, [], `${at}: nothing of the rows shows in the footer's band (${seen.gap}px below it)`);
    }
    // G: a row's first line 10 px above the hairline, where its letters cross the 3 px just above it.
    const under = await body(page, 'Needs you').evaluate((scroller: Element) => {
      const foot = scroller.querySelector('[data-needs-you-footer]') as HTMLElement;
      const line = foot.getBoundingClientRect().top;
      const most = scroller.scrollHeight - scroller.clientHeight;
      const range = document.createRange();
      const words = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT, { acceptNode: (node) => (node.nodeValue!.trim() && !foot.contains(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT) });
      for (let node = words.nextNode(); node; node = words.nextNode()) {
        range.selectNodeContents(node);
        const first = range.getClientRects()[0];
        if (!first || first.width < 60) continue;
        const to = scroller.scrollTop + first.top - (line - 10);
        if (to < 0 || to > most) continue;
        scroller.scrollTop = to;
        const r = range.getClientRects()[0]!;
        const f = foot.getBoundingClientRect();
        return { line: foot.getBoundingClientRect().top, top: r.top, left: Math.max(r.left, f.left), right: Math.min(r.right, f.right), words: node.nodeValue!.trim().slice(0, 24), ink: getComputedStyle(node.parentElement!).color, surface: getComputedStyle(foot).backgroundColor };
      }
      return null;
    });
    if (under) {
      const strip = { x: Math.ceil(under.left), y: Math.round(under.line) - 3, width: Math.floor(under.right - under.left), height: 3 };
      const contrast = async () => page.evaluate(async ({ png, ink, surface }: { png: string; ink: string; surface: string }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const g = canvas.getContext('2d', { willReadFrequently: true })!;
        // A colour as drawn: the canvas reads any CSS colour.
        const drawn = (colour: string) => { g.clearRect(0, 0, 1, 1); g.fillStyle = colour; g.fillRect(0, 0, 1, 1); return [...g.getImageData(0, 0, 1, 1).data.slice(0, 3)]; };
        const S = drawn(surface);
        const I = drawn(ink);
        g.clearRect(0, 0, canvas.width, canvas.height);
        g.drawImage(image, 0, 0);
        const d = g.getImageData(0, 0, canvas.width, canvas.height).data;
        const far = (p: number[]) => Math.hypot(p[0]! - S[0]!, p[1]! - S[1]!, p[2]! - S[2]!);
        let most = 0;
        for (let i = 0; i < d.length; i += 4) most = Math.max(most, far([d[i]!, d[i + 1]!, d[i + 2]!]));
        return most / far(I);
      }, { png: (await page.screenshot({ clip: strip })).toString('base64'), ink: under.ink, surface: under.surface });
      await page.addStyleTag({ content: '[data-needs-you-footer]::before { display: none !important; }' }).then((tag: any) => tag.evaluate((el: Element) => el.setAttribute('data-no-fade', '')));
      await page.waitForTimeout(50);
      const bare = await contrast();
      await page.evaluate(() => document.querySelector('style[data-no-fade]')!.remove());
      await page.waitForTimeout(50);
      const shown = await contrast();
      console.log(`G ${where}: "${under.words}" line top ${Math.round(under.top - under.line)} px from the hairline; the strip above it at ${shown.toFixed(2)} of the letters' contrast (${bare.toFixed(2)} with no fade)`);
      assert.ok(bare >= 0.6, `${where}: the letters cross the strip (${bare.toFixed(2)} with no fade)`);
      assert.ok(shown <= FADE_MOST, `${where}: the strip just above the hairline fades the letters out (${shown.toFixed(2)} of their contrast)`);
      faded += 1;
    }
    const lastDecision = card(page, 'Needs you').getByRole('link', { name: 'Decision 3: ship the notes on Fridays' });
    await lastDecision.evaluate((el: Element) => el.scrollIntoView({ block: 'nearest' }));
    await body(page, 'Needs you').evaluate((el: Element) => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(50);
    const clear = await lastDecision.evaluate((el: Element) => {
      const r = el.getBoundingClientRect();
      const foot = el.closest('.widget-shell')!.querySelector('[data-needs-you-footer]')!.getBoundingClientRect();
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return { pressed: Boolean(top && el.contains(top)), above: r.bottom <= foot.top + 0.5 };
    });
    assert.deepEqual(clear, { pressed: true, above: true }, `${where}: the last row scrolls fully clear of the footer`);
    assert.deepEqual(errors, []);
  }
  assert.ok(faded >= 3, `a row was brought under the footer at ${faded} sizes`);
});

// Round 2 (F7): with both footer links up ("All N in Notifications" and "N more" approvals, each 44 px under a finger,
// side by side), every row that Tab reaches in a short card shows whole, above the footer, never under it.
const NEEDS_BOTH = {
  '/api/dashboard': {
    ...HOME['/api/dashboard'],
    overdue: [task(1), task(2)],
    attention: [
      { kind: 'agent_approval', severity: 'warning', title: 'Scout needs approval: post_message', href: '/inbox?tab=approvals', action_id: 'p1', at: null },
      ...[1, 2].map((n) => ({ kind: 'overdue_task', severity: 'critical', title: `Write the notes for week ${n} and send them to everyone on the release list before the Friday call`, href: `/tasks?task=DEF-${n}`, task_id: `task-${n}`, at: null })),
      ...[1, 2, 3].map((n) => ({ kind: 'recent_decision', severity: 'info', title: `Decision ${n}: ship the notes on Fridays`, href: `/knowledge/d${n}`, wiki_page_id: `d${n}`, at: null })),
    ],
  },
  '/api/agent/actions/pending': ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) => ({ id })),
  '/api/attention': { session_scope: 'mounted-session', items: [], counts: { needs_you: { count: 34, unseen: 2 }, updates: { count: 0, unseen: 0 } }, next_cursor: null },
};
for (const touch of [false, true]) test(`F7, 1280 px${touch ? ' by touch' : ''}: at 4 by 3, every row Tab reaches shows whole above the footer`, async (t) => {
  const saved = JSON.stringify({ version: 2, placements: [place('needs-you', 0, 0, 4, 3), place('calendar', 0, 3, 4, 6), place('agent', 4, 3, 4, 4)] });
  const { page, errors } = await open(t, 1280, 800, { saved, answers: NEEDS_BOTH, touch });
  const needsYou = card(page, 'Needs you');
  await needsYou.getByRole('link', { name: 'All 34 in Notifications' }).waitFor();
  await needsYou.getByRole('link', { name: '4 more approvals' }).waitFor();
  const foot = await needsYou.locator('[data-needs-you-footer]').evaluate((el: Element) => ({
    height: el.getBoundingClientRect().height, links: [...el.querySelectorAll('a')].map((a) => a.getBoundingClientRect().height),
  }));
  assert.equal(foot.links.length, 2, 'both links');
  if (touch) assert.ok(foot.links.every((h: number) => h >= 44), `both links are 44 px under a finger: ${JSON.stringify(foot)}`);
  // Side by side, on one line: a short card keeps room for its rows.
  assert.ok(foot.height < Math.max(...foot.links) * 2, `the links share one line: ${JSON.stringify(foot)}`);
  // From the card's first row, Tab by Tab, up to the footer.
  await body(page, 'Needs you').locator('a, button').first().focus();
  let seen = 0;
  for (let step = 0; step < 30; step += 1) {
    const where = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      const shell = el.closest('.widget-shell');
      if (!shell) return { done: true };
      if (el.closest('[data-needs-you-footer]')) return { done: true, footer: true };
      const scroller = shell.querySelector(':scope > div:last-child')! as HTMLElement;
      const foot = shell.querySelector('[data-needs-you-footer]')!.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const s = scroller.getBoundingClientRect();
      return { done: false, name: (el.textContent ?? '').slice(0, 40), top: r.top, bottom: r.bottom, scrollTop: s.top, footTop: foot.top };
    });
    if (where.done) { assert.ok(where.footer, 'Tab goes on from the rows to the footer'); break; }
    seen += 1;
    assert.ok(where.bottom! <= where.footTop! + 0.5 && where.top! >= where.scrollTop! - 0.5, `"${where.name}" shows whole above the footer: ${JSON.stringify(where)}`);
    await page.keyboard.press('Tab');
    await page.waitForTimeout(80);
  }
  assert.ok(seen >= 5, `Tab went through the rows: ${seen}`);
  assert.ok(await hidden(page, 'Needs you') > 1, 'the card is short: its rows scroll');
  assert.deepEqual(errors, []);
});

const TEAM = [
  { user_id: 'u1', name: 'Priyanka Venkataraman', overdue: 11, due_this_week: 11, active: 111 }, { user_id: 'u2', name: 'Leo Marchetti', overdue: 88, due_this_week: 88, active: 888 },
  { user_id: 'u3', name: 'Tomas Lindqvist', overdue: 0, due_this_week: 3, active: 4 },
];
const TEAM_ANSWERS = {
  '/api/manager/team-workload': { today: '2026-12-14', yesterday: '2026-12-13', week_end: '2026-12-21', people: TEAM },
  '/api/manager/team-health': { snapshot: { created_at: '2026-12-14T06:00:00.000Z', team_data: { healthCards: [{ userId: 'u1', name: TEAM[0]!.name, status: 'red', activeTasks: 1 }, { userId: 'u2', name: TEAM[1]!.name, status: 'yellow', activeTasks: 1 }] } } },
};
for (const [width, height] of [[1440, 900], [1280, 800], [1190, 820], [390, 844]] as const) test(`${width} px: the Team card has room for the names at its smallest size, and its headings stay on one line`, async (t) => {
  const saved = JSON.stringify({ version: 2, placements: [place('team', 0, 0, 3, 3), place('calendar', 3, 0, 4, 6), place('agent', 7, 0, 4, 4)] });
  const { page, errors } = await open(t, width, height, { saved, answers: TEAM_ANSWERS, role: 'owner' });
  const table = card(page, 'Team').getByRole('table', { name: 'Tasks of each person' });
  await table.waitFor();
  for (const { name, overdue } of TEAM) {
    const shown = await table.getByRole('rowheader').getByText(name, { exact: true }).evaluate((el: Element) => [el.clientWidth, el.scrollWidth, el.scrollHeight - el.clientHeight]);
    assert.ok(shown[1]! <= shown[0]! && shown[2]! <= 1, `${name} is whole: ${shown.join(' ')}`);
    const row = table.getByRole('row').filter({ hasText: name });
    assert.equal(await row.getByRole('cell').count(), 3);
    if (overdue) assert.equal(await row.getByRole('link').first().innerText(), String(overdue));
  }
  for (const heading of ['Overdue', 'This week', 'Active']) {
    assert.equal(await table.getByRole('columnheader', { name: heading }).evaluate((el: Element) => { const range = document.createRange(); range.selectNodeContents(el); return range.getClientRects().length; }), 1, heading);
  }
  assert.equal(await table.getByRole('link').first().evaluate((el: Element) => getComputedStyle(el).fontVariantNumeric), 'tabular-nums');
  assert.ok(await body(page, 'Team').evaluate((el: Element) => el.scrollWidth <= el.clientWidth), 'nothing is cut off at the side');
  if (width === 390) {
    const target = await box(table.getByRole('link').first());
    assert.ok(target.height >= 43.5 && target.width >= 43.5, JSON.stringify(target));
  }
  assert.deepEqual(errors, []);
});
test('Filter by agent has 16 px text on a phone, upright and sideways, and 12 px elsewhere, in the row of the title', async (t) => {
  const agents = [{ id: 'a1', name: 'Atlas', is_active: true }, { id: 'a2', name: 'The one that prints every poster', is_active: true }];
  for (const [width, height, touch, size] of [[390, 844, true, 16], [844, 390, true, 16], [1024, 768, true, 12], [1190, 820, false, 12]] as const) {
    const { page, errors } = await open(t, width, height, { touch, answers: { '/api/agent-employees': agents } });
    const filter = page.getByLabel('Filter by agent');
    await filter.waitFor();
    for (const id of ['all', 'a2']) {
      await filter.selectOption(id);
      const seen = await filter.evaluate((el: HTMLElement) => {
        const row = el.closest('header')!, title = row.querySelector('h3')!;
        const [a, b, r] = [el, title, row].map((one) => one.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
        return { size: Number.parseFloat(getComputedStyle(el).fontSize), row: r.height, line: b.height, apart: Math.abs(a.y + a.height / 2 - b.y - b.height / 2), cut: title.scrollWidth > title.clientWidth, right: a.right <= r.right };
      });
      assert.deepEqual({ ...seen, apart: seen.apart < 1 }, { size, row: seen.line, line: 22, apart: true, cut: false, right: true }, `${width}x${height}, ${id}`);
    }
    assert.deepEqual(errors, []);
  }
});

for (const [width, height] of [[1280, 800], [390, 844]] as const) {
  test(`${width} px: Home shows the paused message without Retry when Notifications is paused, recovers when open, and keeps Retry on another 503`, async (t) => {
    const openHomeWith = async (attentionReply: unknown) => {
      const session = await browser.newContext({ viewport: { width, height }, hasTouch: width < 768, isMobile: width < 768 });
      t.after(() => session.close());
      await session.addInitScript('globalThis.__name = (value) => value;');
      const page = await session.newPage();
      page.setDefaultTimeout(8000);
      const errors: string[] = [];
      page.on('pageerror', (error: Error) => errors.push(error.message));
      await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
        ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort());
      await page.goto(`${ORIGIN}/dashboard`);
      await page.evaluate((data: any) => { (window as any).__deftTestData = data; }, { spaces: SPACES, people: PEOPLE });
      await page.evaluate((home: Record<string, unknown>) => { (window as any).__deftHome = home; }, { ...HOME, '/api/dashboard': { ...HOME['/api/dashboard'], overdue: [] } });
      await page.evaluate((reply: unknown) => { (window as any).__deftAttentionReply = reply; }, attentionReply);
      await page.evaluate(`window.__deftApiOverride = (() => { const home = window.__deftHome; const rest = ${SERVER};
        return (method, bare, full) => { if (bare === '/api/attention') window.__deftAttentionReads = (window.__deftAttentionReads || 0) + 1;
          return bare === '/api/attention' && window.__deftAttentionReply ? window.__deftAttentionReply
          : method === 'GET' && bare in home ? { body: home[bare] } : rest(method, bare, full); }; })()`);
      await page.addScriptTag({ content: js });
      return { page, errors };
    };

    // Paused start on Home: no Retry, shows paused message, then recovers without a click.
    const { page: ro, errors: roErrors } = await openHomeWith({ status: 503, body: { error: PAUSED_READ_MESSAGE, code: 'PAUSED' } });
    const roNeeds = card(ro, 'Needs you');
    await roNeeds.getByText(PAUSED_READ_MESSAGE).waitFor();
    assert.equal(await roNeeds.getByRole('button', { name: 'Retry' }).count(), 0);
    assert.equal(await roNeeds.getByRole('link', { name: 'Open' }).count(), 0);
    assert.equal(await roNeeds.getByText('Couldn’t check what waits in Notifications.').count(), 0);

    // When the workspace opens again, the next reading brings the lane count without a click.
    await ro.evaluate(() => { (window as any).__deftAttentionReply = null; window.dispatchEvent(new Event('online')); });
    await roNeeds.getByText('3 items are waiting in Notifications.').waitFor();
    assert.equal(await roNeeds.getByText(PAUSED_READ_MESSAGE).count(), 0);

    // Pausing after counts loaded keeps the earlier row on Home.
    const readsBefore = await ro.evaluate((msg: string) => {
      const w = window as any;
      w.__deftAttentionReply = { status: 503, body: { error: msg, code: 'PAUSED' } };
      const before = w.__deftAttentionReads;
      window.dispatchEvent(new Event('online'));
      return before;
    }, PAUSED_READ_MESSAGE);
    await ro.waitForFunction((before: number) => (window as any).__deftAttentionReads > before, readsBefore);
    await ro.waitForTimeout(150);
    assert.equal(await roNeeds.getByText('3 items are waiting in Notifications.').count(), 1);
    assert.equal(await roNeeds.getByText(PAUSED_READ_MESSAGE).count(), 0);
    assert.deepEqual(roErrors, []);

    // A 503 without code PAUSED keeps today's error wording and Retry.
    const { page: errPage, errors: errErrors } = await openHomeWith({ status: 503, body: { error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' } });
    const errNeeds = card(errPage, 'Needs you');
    await errNeeds.getByText('Couldn’t check what waits in Notifications.').waitFor();
    assert.equal(await errNeeds.getByRole('button', { name: 'Retry' }).count(), 1);
    assert.equal(await errNeeds.getByRole('link', { name: 'Open', exact: true }).count(), 1);
    assert.equal(await errNeeds.getByText(PAUSED_READ_MESSAGE).count(), 0);
    assert.deepEqual(errErrors, []);
  });
}
