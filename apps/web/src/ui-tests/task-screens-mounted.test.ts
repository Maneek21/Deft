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

// What the server answers. `failing` holds the paths that answer 500 until the test clears them, `refused` another refusal
// or 'network-error', `answers` what a test sets itself.
// The table sends one page at a time when the test gives `pages`, by the cursor that asks for each.
const SERVER = `(() => { const data = window.__deftTestData; return (method, bare, full) => {
  if (data.failing.includes(method + ' ' + bare)) return { status: 500, body: { error: 'Unavailable' } };
  if (method + ' ' + bare in data.refused) return data.refused[method + ' ' + bare];
  if (method + ' ' + bare in data.answers) return { body: data.answers[method + ' ' + bare] };
  if (bare === '/api/tasks/table') return { body: data.pages ? data.pages[new URLSearchParams(full.split('?')[1]).get('cursor') ?? 'first'] : { data: data.tasks, total: data.tasks.length, next_cursor: null } };
  const one = data.tasks.find((t) => bare === '/api/tasks/' + t.id);
  if (one) return { body: method === 'PATCH' ? { ...one, ...window.__deftLastPatch, expected_updated_at: undefined } : one };
  if (bare === '/api/native-mentions/backlinks') return { body: { backlinks: [], limited: false } };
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
type Options = { at?: string; width?: number; folded?: string[]; projects?: unknown[]; failing?: string[]; tasks?: unknown[]; refused?: Record<string, unknown>; answers?: Record<string, unknown>; pages?: Record<string, unknown> };
async function open(t: any, { at = '/tasks?project=p1&view=board', width = 1190, folded = [], projects = [PROJECT], failing = [], tasks = TASKS, refused = {}, answers = {}, pages }: Options = {}) {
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
  }, { width, folded, projects, failing, tasks, refused, answers, pages });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  return { page, errors };
}
const works = (page: any) => page.evaluate(() => { Object.assign((window as any).__deftTestData, { failing: [], refused: {} }); });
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
  // The drag library swallows every click for 50 ms after a drop, also the one the keyboard makes.
  await page.waitForTimeout(150);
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

// ── Council round 2 ──────────────────────────────────────────────────────────

/** Nothing in it is cut short: an ellipsis shows only when the words are wider than their box. */
const whole = async (locator: any, what: string) => {
  const [words, room] = await locator.evaluate((el: Element) => [el.scrollWidth, el.clientWidth]);
  assert.ok(words <= room + 1, `${what}: ${words} px in ${room}`);
};
const goTo = (page: any, address: string) => page.evaluate((url: string) => { (window as any).__deftRouter.push(url); }, address);
const heading = (page: any, name: string) => panelOf(page).getByRole('heading', { name, exact: true });
const dragFirstCard = async (page: any) => {
  const card = page.locator('[data-task-card="t4"]').first();
  await card.hover();
  const from = await box(card.getByLabel('Drag to move task'));
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 40, from.y + 30, { steps: 4 });
};

test('a file belongs to the task it was chosen on: its progress, its late answer and the question about its size', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4' });
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  const sentTo: string[] = [];
  await page.route(/\/api\/upload\?/, async (route: any) => {
    sentTo.push(route.request().url());
    await held;
    await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 'f1', name: 'proof.pdf', type: 'application/pdf', size: 12, url: 'proof' }) });
  });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await panelOf(page).getByRole('tab', { name: /^Attachments/ }).click();
  const file = panelOf(page).locator('input[type="file"]');
  await file.setInputFiles({ name: 'proof.pdf', mimeType: 'application/pdf', buffer: Buffer.from('twelve bytes') });
  await panelOf(page).getByText('proof.pdf').waitFor();

  await page.getByRole('button', { name: 'Open FEST-3: Print run on Press 2' }).click();
  await heading(page, 'Print run on Press 2').waitFor();
  await panelOf(page).getByText('No attachments yet').waitFor();
  assert.equal(await panelOf(page).getByText('proof.pdf').count(), 0, 'its progress stays with its own task');
  const answered = page.waitForResponse(/\/api\/upload\?/);
  answer();
  await answered;
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
  assert.equal(await panelOf(page).getByText('proof.pdf').count(), 0, 'the file is not on the next task');
  assert.deepEqual(sentTo.map((url) => new URL(url).searchParams.get('task_id')), ['t4']);

  // A large file is asked about: on the task it was chosen on, and nowhere else.
  await file.setInputFiles({ name: 'film.mov', mimeType: 'video/quicktime', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) });
  await page.getByText('Upload a large file?').waitFor();
  await goTo(page, '/tasks?project=p1&view=board&task=FEST-4');
  await heading(page, 'Saddle stitch and trim').waitFor();
  assert.equal(await page.getByText('Upload a large file?').count(), 0);
  assert.equal(sentTo.length, 1);
  assert.deepEqual(errors, []);
});

test('a paused agent is an agent everywhere, and never among the ones to choose', async (t) => {
  const bot = { assignee_id: 'u-bot', assignee_name: 'Build helper', assignee_avatar: null, assignee_kind: 'agent' };
  const t4 = {
    ...task(4, 'Saddle stitch and trim', 'todo'), ...bot, source_message_id: 'm1',
    source_message: { id: 'm1', content: 'Please trim it', space_id: 's1', space_name: 'press', user_id: 'u-bot', author_name: 'Build helper', author_avatar: null, author_kind: 'agent', created_at: '2026-12-01T09:00:00.000Z' },
    subtasks: [{ ...task(9, 'Fold the cover', 'todo'), ...bot, parent_task_id: 't4' }],
  };
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', tasks: [t4], answers: {
    'GET /api/members': [{ id: 'u-priya', name: 'Priya Shah', avatar_url: null, kind: 'human' }],
    'GET /api/agent-employees': [{ id: 'e1', user_id: 'u-bot', name: 'Build helper', avatar_url: null, is_active: false }, { id: 'e2', user_id: 'u-run', name: 'Night runner', avatar_url: null, is_active: true }],
    'GET /api/tasks/t4/comments': [{ id: 'c1', content: '<p>Trimmed.</p>', user_id: 'u-bot', user_name: 'Build helper', user_avatar: null, user_kind: 'agent', created_at: '2026-12-01T09:00:00.000Z' }],
    'GET /api/tasks/t4/references': { references: [{ id: 'r1', source_type: 'message', source_id: 'm2', context: null, message_preview: 'Ready', message_space_id: 's1', space_name: 'press', author_name: 'Build helper', author_avatar: null, author_kind: 'agent', created_at: '2026-12-01T09:00:00.000Z' }] },
  } });
  const square = (locator: any) => locator.locator('[data-avatar="agent"]');
  const panel = panelOf(page);
  await heading(page, 'Saddle stitch and trim').waitFor();
  const assignee = panel.getByRole('group', { name: 'Assignee' }).getByRole('button');
  await square(assignee).waitFor();
  await whole(assignee.getByText('Build helper'), 'the assignee');
  await square(page.locator('[data-task-card="t4"]')).first().waitFor();
  await assignee.click();
  const choices = page.getByRole('dialog', { name: 'Assignee' });
  await choices.getByRole('button', { name: 'Night runner' }).waitFor();
  await choices.getByText('Agents', { exact: true }).waitFor();
  assert.equal(await choices.getByRole('button', { name: 'Priya Shah' }).count(), 1);
  assert.equal(await choices.getByRole('button', { name: 'Build helper' }).count(), 0);
  await page.keyboard.press('Escape');
  await choices.waitFor({ state: 'detached' });

  await panel.getByRole('tab', { name: /^Comments/ }).click();
  await square(panel.locator('#task-comment-c1')).waitFor();
  await panel.locator('#task-comment-c1').getByText('Agent', { exact: true }).waitFor();
  await panel.getByRole('tab', { name: /^Subtasks/ }).click();
  assert.match(await panel.getByLabel('Assigned to Build helper').getAttribute('class'), /rounded-\[6px\]/);
  await panel.getByRole('tab', { name: /^References/ }).click();
  await square(panel.getByRole('button', { name: /Work capture source/ })).waitFor();
  await square(panel.getByRole('button', { name: /Ready/ })).waitFor();
  await panel.getByText('2 other references').waitFor();
  assert.deepEqual(errors, []);
});

test('References says neither "none" nor a total before everything is read', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4#references', failing: ['GET /api/tasks/t4/module-records'] });
  const panel = panelOf(page);
  await panel.getByRole('alert').waitFor();
  await panel.getByText('Loading references...').waitFor({ state: 'detached' });
  await panel.getByRole('heading', { name: 'Other references' }).waitFor();
  assert.equal(await panel.getByText('No other references are linked to this task yet.').count(), 0);
  await works(page);
  await panel.getByRole('button', { name: 'Try again' }).click();
  await panel.getByText('No other references are linked to this task yet.').waitFor();
});

test('a project that is not here ends in a plain line with a way on', async (t) => {
  for (const at of ['/tasks?project=gone&view=board', '/tasks?view=board&task=GONE-1']) {
    const { page } = await open(t, { at });
    await page.getByText('This project or task is not here, or you may not have access').waitFor();
    assert.equal(await page.getByRole('status', { name: 'Loading tasks' }).count(), 0);
    await page.getByRole('button', { name: 'Choose a project' }).click();
    const chooser = page.getByRole('dialog', { name: 'Choose a project' });
    await page.waitForFunction(() => document.activeElement?.textContent?.includes('Harbor Lit Fest'));
    await chooser.getByRole('button', { name: /Harbor Lit Fest/ }).press('Enter');
    await page.locator('[data-task-card="t4"]').first().waitFor();
    assert.equal(await page.getByText('This project or task is not here').count(), 0);
  }
});

test('a task that is not here says so above its project, until it is dismissed', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-99' });
  await page.getByRole('alert').getByText('This project or task is not here, or you may not have access.').waitFor();
  await page.locator('[data-task-card="t4"]').first().waitFor();
  await page.getByRole('button', { name: 'Dismiss' }).click();
  await page.getByText('This project or task is not here').waitFor({ state: 'detached' });
  assert.equal(new URL(page.url()).searchParams.get('task'), null);
});

test('a linked task whose read fails offers Retry, and opens then', async (t) => {
  const id = '0123456789abcdef0123456789abcdef';
  const { page } = await open(t, { at: `/tasks?view=board&task=${id}`, failing: [`GET /api/tasks/${id}`], answers: { [`GET /api/tasks/${id}`]: { ...task(12, 'Proof the cover', 'todo'), id } } });
  await page.getByText('The task in this link could not load').waitFor();
  await works(page);
  await page.getByRole('button', { name: 'Retry' }).click();
  await heading(page, 'Proof the cover').waitFor();
  await page.locator('[data-task-card="t4"]').first().waitFor();
});

test('Next moves when its rows are there; a page that fails says so and offers Retry', async (t) => {
  const pages = { first: { data: TASKS.slice(0, 2), total: 3, next_cursor: 'c1' }, c1: { data: TASKS.slice(2), total: 3, next_cursor: null } };
  const { page } = await open(t, { at: '/tasks?project=p1&view=table', pages });
  await page.getByText('Page 1 · 3 tasks').waitFor();
  await page.evaluate(() => { (window as any).__deftTestData.failing = ['GET /api/tasks/table']; });
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByText('That page did not load.').waitFor();
  await page.getByText('Page 1 · 3 tasks').waitFor();
  assert.equal(await page.getByRole('row', { name: /Saddle stitch and trim/ }).count(), 1, 'the rows stay');
  await works(page);
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.getByText('Page 2 · 3 tasks').waitFor();
  await page.getByRole('row', { name: /Spot-check colour against the proof/ }).waitFor();
  assert.equal(await page.getByText('That page did not load.').count(), 0);
  await page.getByRole('button', { name: 'Previous', exact: true }).click();
  await page.getByText('Page 1 · 3 tasks').waitFor();
});

test('Escape while dragging puts the card back, and closes nothing else', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4' });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await dragFirstCard(page);
  const over = await box(column(page, 'in_progress'));
  await page.mouse.move(over.x + over.width / 2, over.y + 120, { steps: 8 });
  await page.waitForFunction(() => document.querySelectorAll('[data-task-card="t4"]').length > 1);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelectorAll('[data-task-card="t4"]').length === 1);
  await page.mouse.up();
  assert.equal(await column(page, 'todo').locator('[data-task-card="t4"]').count(), 1);
  assert.equal(await page.evaluate(() => (window as any).__deftLastPatch), undefined);
  assert.equal(await panelOf(page).count(), 1, 'the open task stays open');
});

test('two folds keep each other, on every board, and the keyboard stays on the column', async (t) => {
  const mine = { assignee_id: 'u-priya', assignee_name: 'Priya Shah' };
  const other = { ...task(1, 'Book the hall', 'todo'), ...mine, id: 'b1', project_id: 'p2', project_prefix: 'BCN', project_name: 'Beacon' };
  const { page } = await open(t, { at: '/tasks?view=my', tasks: [{ ...task(4, 'Saddle stitch and trim', 'todo'), ...mine }, other] });
  const [first, second] = [page.getByRole('region', { name: 'Harbor Lit Fest' }), page.getByRole('region', { name: 'Beacon' })];
  await first.getByRole('button', { name: 'Fold Backlog' }).press('Enter');
  await first.getByRole('button', { name: 'Open Backlog, 0 tasks' }).waitFor();
  assert.equal(await first.getByRole('button', { name: 'Open Backlog, 0 tasks' }).evaluate((el: Element) => el === document.activeElement), true);
  await second.getByRole('button', { name: 'Fold Done' }).press('Enter');
  for (const board of [first, second]) for (const name of ['Backlog', 'Done']) await board.getByRole('button', { name: `Open ${name}, 0 tasks` }).waitFor();
  assert.equal(await second.getByRole('button', { name: 'Open Done, 0 tasks' }).evaluate((el: Element) => el === document.activeElement), true);
  await second.getByRole('button', { name: 'Open Done, 0 tasks' }).press('Enter');
  assert.equal(await second.getByRole('button', { name: 'Fold Done' }).evaluate((el: Element) => el === document.activeElement), true);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('tasks:folded-columns')!)), ['backlog']);
});

test('on a phone a row of buttons says which column is open and jumps to another', async (t) => {
  const { page, errors } = await open(t, { width: 390 });
  const row = page.getByRole('group', { name: 'Statuses' });
  await row.getByRole('button', { name: 'In Progress, 1 task', pressed: true }).waitFor();
  for (const button of await row.getByRole('button').all()) assert.ok((await box(button)).height >= 43.5);
  await row.getByRole('button', { name: 'Done, 0 tasks' }).click();
  await row.getByRole('button', { name: 'Done, 0 tasks', pressed: true }).waitFor();
  assert.equal(await row.getByRole('button', { pressed: true }).count(), 1);
  await page.waitForFunction(() => { const b = document.querySelector('[data-column="done"]')!.getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth + 1; });
  await whole(page.getByRole('heading', { level: 1 }).locator('span').first(), 'the project name');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
});

test('on a phone the open task takes the keyboard, the board behind it is out of reach, and closing gives it back', async (t) => {
  const { page } = await open(t, { width: 390 });
  const title = page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' });
  await title.press('Enter');
  await heading(page, 'Saddle stitch and trim').waitFor();
  await page.waitForFunction(() => document.querySelector('section[aria-label="Task"]')?.contains(document.activeElement));
  assert.equal(await column(page, 'todo').evaluate((el: Element) => el.closest('[inert]') !== null), true);
  await panelOf(page).getByRole('button', { name: 'Back to tasks' }).press('Enter');
  await panelOf(page).waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Open FEST-4: Saddle stitch and trim');
});

test('a day with four or five tasks shows what fits, and always how many more', async (t) => {
  const now = new Date();
  const day = (date: number) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(date).padStart(2, '0')}`;
  const tasks = [10, 10, 10, 10, 11, 11, 11, 11, 11].map((date, index) => ({ ...task(20 + index, `Task number ${index}`, 'todo'), due_date: day(date) }));
  const { page } = await open(t, { at: '/tasks?project=p1&view=calendar', tasks });
  for (const [date, count] of [[10, 4], [11, 5]]) {
    const add = page.getByRole('button', { name: `Add task on ${day(date)}` });
    await add.waitFor({ state: 'attached' });
    const cell = add.locator('xpath=ancestor::div[contains(@class,"group")][1]');
    const day0 = await cell.evaluate((el: Element) => {
      const edge = el.getBoundingClientRect();
      const chips = [...el.querySelectorAll('[aria-roledescription="draggable"]')].map((chip) => chip.getBoundingClientRect());
      const more = [...el.querySelectorAll('button')].find((button) => /^\+\d+ more$/.test(button.textContent!));
      return { chips: chips.length, inside: [...chips, ...(more ? [more.getBoundingClientRect()] : [])].every((box) => box.height > 10 && box.bottom <= edge.bottom + 1), more: more ? Number(more.textContent!.match(/\d+/)![0]) : 0, priority: el.textContent!.includes('P1') };
    });
    assert.equal(day0.chips + day0.more, count, JSON.stringify(day0));
    assert.ok(day0.chips >= 1 && day0.inside && day0.priority, JSON.stringify(day0));
  }
});

test('two rows of the table, one by a press and one by Space, get one change after a question', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=table' });
  await page.getByRole('row', { name: /Saddle stitch and trim/ }).waitFor();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  // The box a person presses is drawn beside the real checkbox, which has the name.
  await page.getByRole('checkbox', { name: 'Select Saddle stitch and trim' }).locator('xpath=..').click();
  await page.getByRole('checkbox', { name: 'Select Print run on Press 2' }).focus();
  await page.keyboard.press('Space');
  const bar = page.getByRole('region', { name: 'Selected tasks' });
  await bar.getByText('2 selected').waitFor();
  await bar.getByRole('button', { name: 'More' }).click();
  const more = page.getByRole('dialog', { name: 'More changes' });
  await more.waitFor();
  for (const field of ['Due date', 'Start date', 'Estimate']) assert.equal(await more.getByRole('group', { name: field, exact: true }).count(), 1, field);
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Due date');
  await page.keyboard.press('Escape');
  await more.waitFor({ state: 'detached' });
  await bar.getByText('2 selected').waitFor();
  for (const menu of ['Assignee', 'Priority']) assert.equal(await bar.getByRole('button', { name: menu }).count(), 1, menu);
  await bar.getByRole('button', { name: 'Status' }).click();
  await page.getByRole('menuitem', { name: 'Done' }).click();
  await page.getByText('Move them to Done for 2 selected tasks?').waitFor();
  assert.equal(await page.evaluate(() => (window as any).__deftLastPatch), undefined, 'nothing is sent before the answer');
  await page.getByRole('button', { name: 'Apply change' }).click();
  await page.waitForFunction(() => (window as any).__deftLastPatch !== undefined);
  assert.deepEqual(await page.evaluate(() => (window as any).__deftLastPatch), { task_ids: ['t4', 't3'], updates: { status: 'done' } });
});

/** Writes a comment on FEST-4 that the server does not take, and checks that its words stay and the button is free. */
async function refusedComment(t: any, options: Options, says: string) {
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', ...options });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  const words = panel.getByRole('textbox', { name: 'Add a comment' });
  await words.click();
  await page.keyboard.type('Use the coated stock');
  await panel.getByRole('button', { name: 'Comment', exact: true }).click();
  await panel.getByRole('alert').getByText(says).waitFor();
  assert.equal((await words.textContent())!.trim(), 'Use the coated stock');
  assert.equal(await panel.getByRole('button', { name: 'Comment', exact: true }).isEnabled(), true);
  return { page, panel };
}
const NOT_SAVED = 'Your comment was not saved. What you wrote is still here.';

test('a comment that is not saved keeps its words and says so, also without a connection; Retry saves it', async (t) => {
  for (const refused of [{ status: 500, body: { error: 'Unavailable' } }, 'network-error']) {
    const { page, panel } = await refusedComment(t, { refused: { 'POST /api/tasks/t4/comments': refused } }, NOT_SAVED);
    await works(page);
    await panel.getByRole('button', { name: 'Retry' }).click();
    await panel.getByText(NOT_SAVED).waitFor({ state: 'detached' });
    await page.waitForFunction(() => !document.querySelector('[aria-label="Add a comment"]')?.textContent?.includes('coated'));
  }
});

test('a comment that is too long shows the sentence of the server', async (t) => {
  const sentence = 'This comment is too long. Keep it under 20,000 characters.';
  const { panel } = await refusedComment(t, { refused: { 'POST /api/tasks/t4/comments': { status: 413, body: { error: sentence, code: 'TEXT_TOO_LONG' } } } }, sentence);
  assert.equal(await panel.getByText(NOT_SAVED).count(), 0);
  assert.equal(await panel.getByRole('button', { name: 'Retry' }).count(), 0, 'the same words would be refused again');
});
