import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';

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
import AppLayout from ${JSON.stringify(path.join(web, 'src/app/(app)/layout.tsx'))};
import Home from ${JSON.stringify(path.join(web, 'src/app/(app)/dashboard/page.tsx'))};
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
createRoot(document.getElementById('root')).render(createElement(SWRConfig, { value: { dedupingInterval: 0 } }, createElement(AppLayout, null, createElement(Home))));`;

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
};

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

async function open(t: any, width: number, height: number) {
  const touch = width < 768;
  const session = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}/dashboard`);
  await page.evaluate((data: any) => { (window as any).__deftTestData = data; }, { spaces: SPACES, people: PEOPLE });
  await page.evaluate(`window.__deftApiOverride = (() => { const home = ${JSON.stringify(HOME)}; const rest = ${SERVER};
    return (method, bare, full) => method === 'GET' && bare in home ? { body: home[bare] } : rest(method, bare, full); })()`);
  await page.addScriptTag({ content: js });
  await page.locator('.widget-shell button[aria-pressed]').first().waitFor();
  await page.getByText('No recent actions.').waitFor();
  return { page, errors };
}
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
    near((await box(body(page, title))).y - (head.y + head.height), 14, `under “${title}”`);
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
  const view = card(page, 'My work').getByRole('link', { name: 'View →' });
  assert.ok((await box(view)).height >= 44, '“View” is a touch target');
  const title = await box(card(page, 'My work').getByRole('heading'));
  near((await box(body(page, 'My work'))).y - (title.y + title.height), 14, 'and the title is no further from its rows for it');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll');
  assert.deepEqual(errors, []);
});
