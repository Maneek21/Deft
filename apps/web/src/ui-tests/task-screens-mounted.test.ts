import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The Tasks screens (170) in a browser: the real page, with the network, socket and sign-in replaced (test/mounted).
// Measured here: how wide the columns are, a drop on a folded column, where the open task sits, what a failed read
// shows, and the project key as it is typed and pasted.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const ORIGIN = 'http://127.0.0.1';
const STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
  'next/dynamic': 'export default function dynamic() { return () => null; }',
};
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const TOKEN = `${part({ alg: 'none' })}.${part({ id: 'u-priya', org_id: 'org-1', sid: 'mounted-session' })}.x`;
const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { api } from '@/lib/api';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { Toasts } from '@/components/toast';
import TasksPage from ${JSON.stringify(path.join(web, 'src/app/(app)/tasks/page.tsx'))};
setActiveSessionCacheScope('mounted-session');
// The page drops an answer that is not for the session that asked, so the token has to name one.
api.getAccessToken = () => ${JSON.stringify(TOKEN)};
localStorage.setItem('deft-access-token', api.getAccessToken());
createRoot(document.getElementById('root')).render(createElement(SWRConfig, { value: { dedupingInterval: 0 } },
  createElement('div', { id: 'panel', style: { width: window.__deftTestData.width + 'px', height: '760px', overflow: 'hidden' } }, createElement(TasksPage)),
  createElement(Toasts)));`;

const PROJECT = { id: 'p1', name: 'Harbor Lit Fest', prefix: 'FEST', color: '#336699', task_counter: 3, total_tasks: 3, done_tasks: 0 };
const task = (number: number, title: string, status: string) => ({
  id: `t${number}`, number, title, status, description: '<p>Two colours, coated stock.</p>', priority: 'p1', assignee_id: null, assignee_name: null, assignee_avatar: null,
  created_by: 'u-priya', creator_name: 'Priya Shah', due_date: null, start_date: null, estimation: null, sort_order: number, source_message_id: null, is_deleted: false,
  project_id: 'p1', project_prefix: 'FEST', project_name: PROJECT.name, project_color: PROJECT.color, labels: [], parent_task_id: null, subtask_count: 0, subtask_done_count: 0,
  recurrence: null, metadata: null, subtasks: [], created_at: '2026-12-01T09:00:00.000Z', updated_at: '2026-12-01T09:00:00.000Z',
});
const TASKS = [task(4, 'Saddle stitch and trim', 'todo'), task(3, 'Print run on Press 2', 'in_progress'), task(7, 'Spot-check colour against the proof', 'in_review')];

// What the server answers. `failing` holds the paths that answer 500 until the test clears them.
const SERVER = `(() => { const data = window.__deftTestData; return (method, bare) => {
  if (data.failing.includes(method + ' ' + bare)) return { status: 500, body: { error: 'Unavailable' } };
  const one = data.tasks.find((t) => bare === '/api/tasks/' + t.id);
  if (one) return { body: method === 'PATCH' ? { ...one, ...window.__deftLastPatch, expected_updated_at: undefined } : one };
  if (method !== 'GET') return { body: {} };
  if (bare === '/api/projects') return { body: data.projects };
  if (bare === '/api/projects/p1/tasks' || bare === '/api/tasks/my') return { body: data.tasks };
  if (bare === '/api/projects/p1/velocity') return { body: { average: 0 } };
  if (bare.endsWith('/dependencies')) return { body: { blocks: [], blocked_by: [], relates_to: [] } };
  if (bare.endsWith('/references')) return { body: { references: [] } };
  if (bare.endsWith('/module-records')) return { body: { links: [], total: 0, limit: 25, offset: 0, next_offset: null } };
  if (bare.startsWith('/api/')) return { body: [] };
  return undefined; }; })()`;

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/tasks', 'src/components']);
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'),
      '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/socket': path.join(web, 'test/mounted/deft-socket.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'),
      '@': path.join(web, 'src'),
    },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^next\/(link|image|dynamic)$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

// 1190 px is the page's panel on a 1440 px screen with the side menu open, 1030 px on a 1280 px screen.
type Options = { at?: string; width?: number; folded?: string[]; projects?: unknown[]; failing?: string[] };
async function open(t: any, { at = '/tasks?project=p1&view=board', width = 1190, folded = [], projects = [PROJECT], failing = [] }: Options = {}) {
  const session = await browser.newContext({ viewport: { width: Math.max(width, 390), height: 800 } });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate((data: any) => {
    (window as any).__deftTestData = data;
    localStorage.setItem('tasks:folded-columns', JSON.stringify(data.folded));
  }, { width, folded, projects, failing, tasks: TASKS });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  return { page, errors };
}
const works = (page: any) => page.evaluate(() => { (window as any).__deftTestData.failing = []; });
const column = (page: any, id: string) => page.locator(`[data-column="${id}"]`);
const box = async (locator: any) => { const b = await locator.boundingBox(); assert.ok(b, 'it is on screen'); return b as { x: number; y: number; width: number; height: number }; };
const STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'];

test('all six columns fit unfolded beside the open side menu at 1440; at 1280 the board scrolls inside itself', async (t) => {
  for (const [width, fits] of [[1190, true], [1030, false]] as const) {
    const { page, errors } = await open(t, { width });
    await column(page, 'cancelled').waitFor();
    for (const id of STATUSES) {
      const { width: wide } = await box(column(page, id));
      assert.ok(wide >= 179.5 && wide <= 320.5, `${id} is ${wide} px wide`);
    }
    const board = await column(page, 'todo').evaluate((el: Element) => { const p = el.parentElement!; return [p.scrollWidth, p.clientWidth]; });
    assert.equal(board[0] <= board[1], fits, `${width}: ${board.join(' in ')}`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the page itself does not scroll sideways');
    assert.deepEqual(errors, []);
  }
});

test('a folded column is a 44 px strip that takes a dropped card and opens with the keyboard', async (t) => {
  const { page } = await open(t, { folded: ['cancelled'] });
  const strip = column(page, 'cancelled');
  await strip.waitFor();
  assert.equal(Math.round((await box(strip)).width), 44);
  const card = page.locator('[data-task-card="t4"]').first();
  await card.hover();
  const from = await box(card.getByLabel('Drag to move task'));
  const to = await box(strip);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 40, from.y + 30, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + 200, { steps: 12 });
  await page.mouse.up();
  await page.waitForFunction(() => (window as any).__deftLastPatch?.status === 'cancelled');
  await strip.focus();
  await page.keyboard.press('Enter');
  await column(page, 'cancelled').getByRole('button', { name: 'Fold Cancelled' }).waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('tasks:folded-columns')!)), [], 'the choice is remembered');
});

test('projects that cannot load say so with a Retry, and never offer a first project', async (t) => {
  const { page } = await open(t, { failing: ['GET /api/projects'] });
  await page.getByText('Projects could not load').waitFor();
  assert.equal(await page.getByText('Create a project to start tracking work').count(), 0);
  await works(page);
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.locator('[data-task-card="t4"]').first().waitFor();
});

test('tasks that cannot load say so, and no column says 0', async (t) => {
  const { page } = await open(t, { failing: ['GET /api/projects/p1/tasks'] });
  await page.getByText('Tasks could not load').first().waitFor();
  assert.equal(await column(page, 'todo').count(), 0);
  await works(page);
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.locator('[data-task-card="t4"]').first().waitFor();
});

test('a project key takes two to six letters, typed or pasted', async (t) => {
  const { page } = await open(t, { projects: [] });
  await page.getByRole('button', { name: 'Create project' }).click();
  const dialog = page.getByRole('dialog');
  const key = dialog.getByLabel(/^Prefix/);
  await key.pressSequentially('harborlit');
  assert.equal(await key.inputValue(), 'HARBOR');
  // A fill is one input event with the whole text, as a paste is.
  await key.fill('  bea con  ');
  assert.equal(await key.inputValue(), 'BEACON');
  await dialog.getByLabel('Name').fill('Beacon');
  assert.equal(await key.inputValue(), 'BEACON', 'a name typed later does not replace the chosen key');
  await key.fill('b');
  await dialog.getByRole('button', { name: 'Create project' }).click();
  await dialog.getByText('Prefix must be at least 2 characters').waitFor();
  assert.equal(await page.evaluate(() => (window as any).__deftApiCalls.filter((c: any) => c.method === 'POST' && c.path === '/api/projects').length), 0);
});

const panelOf = (page: any) => page.getByRole('region', { name: 'Task', exact: true });
test('an open task sits beside the list while the list keeps 640 px, else it lies over it', async (t) => {
  for (const [width, beside] of [[1190, true], [1030, false]] as const) {
    const { page, errors } = await open(t, { width });
    const list = column(page, 'todo').locator('xpath=ancestor::div[@role="tabpanel"]');
    await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
    await panelOf(page).getByRole('heading', { name: 'Saddle stitch and trim', exact: true }).waitFor();
    const [panel, held] = [await box(panelOf(page)), await box(list)];
    assert.equal(Math.round(panel.width), 450);
    assert.equal(Math.round(panel.x + panel.width), width, 'the panel ends at the edge');
    assert.ok(held.width >= 640, `${width}: the list keeps ${held.width}`);
    assert.equal(Math.round(held.x + held.width) <= Math.round(panel.x), beside, `${width}: ${beside ? 'beside' : 'over'}`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    await panelOf(page).waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  }
});

test('on a phone the open task fills the screen', async (t) => {
  const { page } = await open(t, { width: 390, at: '/tasks?project=p1&view=board&task=FEST-4' });
  await panelOf(page).getByRole('heading', { name: 'Saddle stitch and trim', exact: true }).waitFor();
  const at = await box(panelOf(page));
  assert.deepEqual([at.x, at.y, at.width, at.height].map(Math.round), [0, 0, 390, 800]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('a task that cannot load ends in an error with Retry; a part of it that cannot load says so', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', failing: ['GET /api/tasks/t4', 'GET /api/tasks/t4/dependencies'] });
  await panelOf(page).getByText('This task could not load').waitFor();
  await page.evaluate(() => { (window as any).__deftTestData.failing = ['GET /api/tasks/t4/dependencies']; });
  await panelOf(page).getByRole('button', { name: 'Retry' }).click();
  await panelOf(page).getByRole('tab', { name: /^Dependencies/ }).click();
  await panelOf(page).getByText('Dependencies could not load.').waitFor();
  assert.equal(await panelOf(page).getByText('No dependencies').count(), 0);
  await works(page);
  await panelOf(page).getByRole('button', { name: 'Retry' }).click();
  await panelOf(page).getByText('No dependencies').waitFor();
});

test('a field opens its choices and saves the one picked, with the keyboard', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4' });
  const status = panelOf(page).getByRole('group', { name: 'Status', exact: true }).getByRole('button');
  await status.click();
  const choices = page.getByRole('dialog', { name: 'Status' });
  await choices.getByRole('button', { name: 'To Do', pressed: true }).waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-pressed') === 'true');
  await choices.getByRole('button', { name: 'In Progress' }).press('Enter');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.status === 'in_progress');
  await choices.waitFor({ state: 'detached' });
});

test('in Select, a card has a real checkbox, and ticking it does not open the task', async (t) => {
  const { page } = await open(t);
  await page.locator('[data-task-card="t4"]').first().waitFor();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  const tick = page.getByRole('checkbox', { name: 'Select FEST-4' });
  await tick.focus();
  await page.keyboard.press('Space');
  assert.equal(await tick.isChecked(), true);
  await page.getByRole('region', { name: 'Selected tasks' }).getByText('1 selected').waitFor();
  assert.equal(await panelOf(page).count(), 0);
});
