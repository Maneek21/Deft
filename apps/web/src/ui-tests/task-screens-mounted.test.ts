import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { dateKeys } from '../../test/mounted/date-keys';
import { takes44, tapFaults } from '../../test/mounted/tap-area';
import { chatDraftKey } from '../lib/chat-drafts';
import { personTasksHref } from '../lib/task-surface-url';
import { descriptionImports, literalDescriptions } from '../../../../packages/shared/test/helpers/description-imports';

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
import { keepOnlyChatDraftsFor } from '@/lib/chat-drafts';
import { clearSessionLocalData } from '@/lib/session-local-data';
import { deliver } from '@/lib/socket';
import { forgetBoards, keptBoard } from '@/lib/task-board-memory';
import { announceProjectChange } from '@/lib/project-changes';
import { Toasts } from '@/components/toast';
import { unsavedNow } from '@/lib/unsaved-changes';
import { CopyByHand } from '@/components/copy-by-hand';
import TasksPage from ${JSON.stringify(path.join(web, 'src/app/(app)/tasks/page.tsx'))};
setActiveSessionCacheScope('mounted-session');
keepOnlyChatDraftsFor({ orgId: 'org-1', userId: 'u-priya' });
window.__deftDeliver = deliver;
window.__unsaved = unsavedNow;
window.__endSession = () => { const before = api.getAccessToken; api.getAccessToken = () => null; window.__sessionBack = () => { api.getAccessToken = before; }; };
// The page drops an answer that is not for the session that asked, so the token has to name one.
api.getAccessToken = () => ${JSON.stringify(TOKEN)};
localStorage.setItem('deft-access-token', api.getAccessToken());
const root = createRoot(document.getElementById('root'));
// Another page in its place, and back: \`null\` leaves Tasks.
window.__deftTasks = (shown) => root.render(createElement(SWRConfig, { value: { dedupingInterval: window.__deftTestData.sharesReads ? 2000 : 0 } },
  createElement('div', { id: 'panel', style: { width: window.__deftTestData.width + 'px', height: '760px', overflow: 'hidden' } }, shown && createElement(TasksPage)),
  createElement(Toasts), createElement(CopyByHand)));
window.__deftSessionEnds = () => { clearSessionLocalData(); };
window.__deftForgetBoards = forgetBoards;
window.__deftProjectChange = announceProjectChange;
window.__deftKept = (board) => keptBoard(window.__deftSessionScope ?? 'mounted-session', board);
// Another session on the same page.
window.__deftSession = (scope) => { window.__deftSessionScope = scope; setActiveSessionCacheScope(scope); window.__deftTasks(true); };
window.__deftTasks(true);`;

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
// The table sends one page at a time when the test gives `pages`, by the cursor that asks for each; `records` does that
// for app records, by their offset. `unlisted` are tasks no list holds (subtasks): a read and a search find them.
// `projectsLater` is what the projects are from the second read on, or null when that read fails. An answer named in
// __deftHold waits for its promise. With `keeps` the server keeps what a change sends, and refuses one that names an older
// version of the task, as the real one does.
// Like the real one it also refuses a change of a field that holds neither a value the change names nor the new one.
const EXPECTS = `const unexpected = (one, change, expected = {}) => {
  const same = (field, a, b) => field.endsWith('_date') ? (a && Date.parse(a)) == (b && Date.parse(b)) : JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const differ = (held, next, lists) => Object.fromEntries(Object.entries(lists ?? {}).filter(([field, values]) => ![...values, next[field]].some((value) => same(field, held?.[field], value))).map(([field]) => [field, held?.[field] ?? null]));
  const { metadata, ...lists } = expected;
  const current = differ(one, change, lists), own = differ(one.metadata, change.metadata ?? {}, metadata);
  if (Object.keys(own).length) current.metadata = own;
  return Object.keys(current).length ? { status: 409, body: { error: 'This was changed by someone else meanwhile', code: 'FIELD_CHANGED', current } } : null;
};`;
const SERVER = `(() => { ${EXPECTS} const data = window.__deftTestData; const all = [...data.tasks, ...data.unlisted]; let projectReads = 0;
  const asked = (rows, full) => {
    const query = new URLSearchParams(full.split('?')[1]);
    const ids = query.get('ids')?.split(',');
    const some = ids ? rows.filter((row) => ids.includes(row.id) || data.unlisted.some((child) => child.parent_task_id === row.id && ids.includes(child.id))) : rows;
    return query.get('without') === 'description' ? some.map(({ description, ...row }) => row) : [...some];
  };
  const answer = (method, bare, full) => {
  if (data.failing.includes(method + ' ' + bare)) return { status: 500, body: { error: 'Unavailable' } };
  if (method + ' ' + bare in data.refused) return data.refused[method + ' ' + bare];
  if (method + ' ' + bare in data.answers) return { body: data.answers[method + ' ' + bare] };
  if (bare === '/api/tasks/table') return { body: data.pages ? data.pages[new URLSearchParams(full.split('?')[1]).get('cursor') ?? 'first'] : { data: asked(data.tasks, full), total: data.tasks.length, next_cursor: null } };
  if (bare === '/api/tasks/search') { const key = new URLSearchParams(full.split('?')[1]).get('q'); return { body: all.filter((t) => t.project_prefix + '-' + t.number === key) }; }
  if (data.records && bare.endsWith('/module-records')) return { body: data.records[new URLSearchParams(full.split('?')[1]).get('offset')] };
  const one = all.find((t) => bare === '/api/tasks/' + t.id);
  if (one && data.keeps && method === 'PATCH') {
    const { expected_updated_at: version, ...change } = window.__deftLastPatch;
    if (version && version !== one.updated_at) return { status: 409, body: { error: 'Task changed after it was loaded', code: 'TASK_STALE', current_task: { ...one } } };
    const other = unexpected(one, change, window.__deftLastExpected);
    if (other) return other;
    const { after_task_id: afterId } = change;
    delete change.after_task_id;
    Object.assign(one, change, { updated_at: new Date(Date.parse(one.updated_at) + 1000).toISOString() });
    if (!afterId) return { body: { ...one } };
    const others = data.tasks.filter((t) => t !== one && t.status === one.status).sort((a, b) => a.sort_order - b.sort_order || a.number - b.number);
    const at = others.findIndex((t) => t.id === afterId);
    one.sort_order = others[at].sort_order + 1;
    const moved = others.slice(at + 1).map((t, n) => { t.sort_order = one.sort_order + n + 1; return { id: t.id, sort_order: t.sort_order }; });
    return { body: { ...one, moved } };
  }
  if (one) return { body: method === 'PATCH' ? { ...one, ...window.__deftLastPatch, expected_updated_at: undefined } : one };
  if (bare === '/api/native-mentions/backlinks') return { body: { backlinks: [], limited: false } };
  if (method !== 'GET') return { body: {} };
  if (bare === '/api/projects') {
    projectReads += 1;
    if (data.projectsLater === undefined || projectReads === 1) return { body: data.projects };
    data.saidBefore = document.body.textContent.includes('not here');
    return data.projectsLater ? { body: data.projectsLater } : { status: 500, body: { error: 'Unavailable' } };
  }
  const ofProject = /^\\/api\\/projects\\/([^/]+)\\/tasks$/.exec(bare);
  if (ofProject || bare === '/api/tasks/my') return { body: asked(ofProject ? data.tasks.filter((t) => t.project_id === ofProject[1]) : data.tasks, full) };
  if (bare === '/api/projects/p1/velocity') return { body: { average: 0 } };
  if (bare.endsWith('/dependencies')) return { body: { blocks: [], blocked_by: [], relates_to: [] } };
  if (bare.endsWith('/sign-offs')) return { body: { requests: [], can_ask: true } };
  if (bare.endsWith('/references')) return { body: { references: [] } };
  if (bare.endsWith('/module-records')) return { body: { links: [], total: 0, limit: 25, offset: 0, next_offset: null } };
  if (bare.startsWith('/api/')) return { body: [] };
  return undefined; };
  return (method, bare, full) => { const held = window.__deftHold?.[method + ' ' + bare]; return held ? held.then(() => answer(method, bare, full)) : answer(method, bare, full); }; })()`;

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
      // No project has fields of its own now; a test can give some.
      b.onLoad({ filter: /use-project-resolved-config\.ts$/ }, (args: any) => ({ loader: 'ts',
        contents: readFileSync(args.path, 'utf8').replace('custom_fields: [],', 'custom_fields: (window as any).__deftTestData.customFields,') }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: STUBS[args.path], loader: 'js', resolveDir: web }));
    } }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

// 1190 px is the page's panel on a 1440 px screen with the side menu open, 1030 px on a 1280 px screen.
type Options = { touch?: boolean; height?: number; at?: string; width?: number; folded?: string[]; projects?: unknown[]; failing?: string[]; tasks?: unknown[]; refused?: Record<string, unknown>; answers?: Record<string, unknown>; pages?: Record<string, unknown>; records?: Record<string, unknown>; unlisted?: unknown[]; projectsLater?: unknown[] | null; keeps?: boolean; offline?: boolean; user?: { role?: string }; held?: string; sharesReads?: boolean; customFields?: unknown[]; zone?: string; /** The test can move the page's clock on. */ clock?: boolean; beside?: any };
async function open(t: any, { at = '/tasks?project=p1&view=board', width = 1190, height = 800, folded = [], projects = [PROJECT], failing = [], tasks = TASKS, refused = {}, answers = {}, unlisted = [], pages, records, projectsLater, touch = false, keeps = false, offline = false, user = {}, held, sharesReads = false, customFields = [], zone, clock = false, beside }: Options = {}) {
  // Another tab of the same browser, `beside` a page of it.
  const session = beside?.context() ?? await browser.newContext({ viewport: { width: Math.max(width, 390), height }, hasTouch: touch, ...(zone && { timezoneId: zone }) });
  if (!beside) t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  if (clock) await page.clock.install();
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate((data: any) => {
    (window as any).__deftTestData = data;
    (window as any).__deftOffline = data.offline;
    (window as any).__deftTestUser = data.user;
    localStorage.setItem('tasks:folded-columns', JSON.stringify(data.folded));
  }, { width, folded, projects, failing, tasks, refused, answers, unlisted, pages, records, projectsLater, keeps, offline, user, sharesReads, customFields });
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  if (held) await hold(page, held);
  await page.addScriptTag({ content: js });
  return { page, errors };
}
const works = (page: any) => page.evaluate(() => { Object.assign((window as any).__deftTestData, { failing: [], refused: {} }); });
/** Keeps one answer back until `letGo`. */
const hold = (page: any, request: string) => page.evaluate((key: string) => { (window as any).__deftHold = { [key]: new Promise((resolve) => { (window as any).__deftLetGo = resolve; }) }; }, request);
const letGo = (page: any) => page.evaluate(() => { (window as any).__deftHold = undefined; (window as any).__deftLetGo(); });
const sent = (page: any, method: string, path: string): Promise<number> => page.evaluate(([m, p]: string[]) => (window as any).__deftApiCalls.filter((c: any) => c.method === m && c.path.split('?')[0] === p).length, [method, path]);
const NOT_HERE = 'This project or task is not here';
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
  // On a slow machine the board learns only later what is under the card. The strip shows it with a ring.
  await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-column="cancelled"][data-folded]')?.style.boxShadow);
  await page.mouse.up();
  await page.waitForFunction(() => (window as any).__deftLastPatch?.status === 'cancelled');
  // The drag library swallows every click for 50 ms after a drop, also the one the keyboard makes.
  await page.waitForTimeout(150);
  await strip.focus();
  await page.keyboard.press('Enter');
  await column(page, 'cancelled').getByRole('button', { name: 'Fold Cancelled' }).waitFor();
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('tasks:folded-columns')!)), [], 'the choice is remembered');
});

test('a long column draws its first cards, the open task, and the rest as its end comes near', async (t) => {
  const tasks = Array.from({ length: 180 }, (_, n) => ({ ...task(n + 1, `Finished ${n + 1}`, 'done'), sort_order: n * 1000 }));
  const { page, errors } = await open(t, { tasks, at: '/tasks?project=p1&view=board&task=FEST-150' });
  const done = column(page, 'done');
  const cards = done.locator('[data-task-card]');
  await done.locator('[data-task-card="t150"]').waitFor();
  assert.equal(await cards.count(), 51, 'the first fifty and the open one');
  assert.equal(await done.getAttribute('aria-label'), 'Done, 180 tasks');
  await done.getByRole('button', { name: 'Show more in Done' }).press('Enter');
  await done.locator('[data-task-card="t60"]').waitFor();
  while (await cards.count() < 180) {
    const before = await cards.count();
    await done.getByRole('button', { name: 'Show more in Done' }).scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForFunction((n: number) => document.querySelectorAll('[data-column="done"] [data-task-card]').length > n, before);
  }
  assert.equal(await done.getByRole('button', { name: 'Show more in Done' }).count(), 0);
  assert.deepEqual(await cards.evaluateAll((all: Element[]) => all.map((card) => card.getAttribute('data-task-card')).slice(148, 151)), ['t149', 't150', 't151'], 'each stands in its place');
  assert.deepEqual(errors, []);
});

test('in a long column the card of a closed task keeps the keyboard, and a card dropped there stays drawn', async (t) => {
  const tasks = [{ ...TASKS[0], sort_order: 1_000_000 }, ...Array.from({ length: 180 }, (_, n) => ({ ...task(n + 11, `Finished ${n + 11}`, 'done'), sort_order: n * 1000 }))];
  const { page, errors } = await open(t, { tasks, keeps: true, at: '/tasks?project=p1&view=board&task=FEST-150' });
  const done = column(page, 'done');
  await done.locator('[data-task-card="t150"]').waitFor();
  await panelOf(page).getByRole('button', { name: 'Close task' }).press('Enter');
  await page.waitForFunction(() => document.activeElement?.closest('[data-task-card]')?.getAttribute('data-task-card') === 't150');
  // A folded column takes a card at the place it has, which is behind all others there.
  await done.getByRole('button', { name: 'Fold Done' }).click();
  await dragFirstCard(page);
  const to = await box(done);
  await page.mouse.move(to.x + to.width / 2, to.y + 200, { steps: 12 });
  await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-column="done"][data-folded]')?.style.boxShadow);
  await page.mouse.up();
  await page.waitForFunction(() => (window as any).__deftLastPatch?.status === 'done');
  // The drag library swallows every click for 50 ms after a drop, also the one the keyboard makes.
  await page.waitForTimeout(150);
  await done.press('Enter');
  await done.getByRole('button', { name: 'Fold Done' }).waitFor();
  const drawn = await done.locator('[data-task-card]').evaluateAll((all: Element[]) => all.map((card) => card.getAttribute('data-task-card')));
  assert.deepEqual(drawn.slice(-2), ['t150', 't4']);
  assert.ok(drawn.length < 181, `${drawn.length} are drawn`);
  assert.deepEqual(errors, []);
});

test('My Tasks, where the page scrolls and not the column, draws the first cards of a long column too', async (t) => {
  const tasks = Array.from({ length: 180 }, (_, n) => ({ ...task(n + 1, `Finished ${n + 1}`, 'done'), sort_order: n * 1000 }));
  const { page, errors } = await open(t, { tasks, at: '/tasks?view=my&layout=board' });
  const cards = column(page, 'done').locator('[data-task-card]');
  await cards.first().waitFor();
  await page.waitForTimeout(500);
  assert.equal(await cards.count(), 50);
  await column(page, 'done').getByRole('button', { name: 'Show more in Done' }).scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelectorAll('[data-column="done"] [data-task-card]').length === 100);
  assert.deepEqual(errors, []);
});

test('Import CSV is in a project, on My Tasks and where there is no project yet, and not in a project that takes no tasks from this person', async (t) => {
  const { page } = await open(t);
  await page.getByRole('button', { name: 'Import CSV' }).click();
  await page.getByRole('dialog', { name: 'Import tasks from CSV' }).waitFor();
  assert.equal(await page.getByLabel('Add the tasks to').inputValue(), 'p1');
  const { page: mine } = await open(t, { at: '/tasks?view=my' });
  await mine.getByRole('button', { name: 'Import CSV' }).waitFor();
  const { page: none } = await open(t, { at: '/tasks', projects: [], tasks: [] });
  await none.getByRole('button', { name: 'Import tasks from CSV' }).waitFor();
  const { page: seen } = await open(t, { projects: [{ ...PROJECT, can_add_tasks: false }] });
  await seen.locator('[data-task-card="t4"]').first().waitFor();
  assert.equal(await seen.getByRole('button', { name: 'Import CSV' }).count(), 0);
});

test('on a phone Import CSV is in the menu of a project beside Save as template, and a button on My Tasks', async (t) => {
  const { page } = await open(t, { width: 390 });
  await page.getByRole('button', { name: 'Project actions' }).click();
  await page.getByRole('menuitem', { name: 'Save as template' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Import CSV' }).count(), 0);
  await page.getByRole('menuitem', { name: 'Import CSV' }).click();
  await page.getByRole('dialog', { name: 'Import tasks from CSV' }).waitFor();
  assert.equal(await page.getByLabel('Add the tasks to').inputValue(), 'p1');
  const { page: mine } = await open(t, { at: '/tasks?view=my', width: 390 });
  await mine.getByRole('button', { name: 'Import CSV' }).waitFor();
});

test('import, export, hours and the project update stand together at each width, and a phone has one main button and one menu', async (t) => {
  const update = { id: 'pu1', health: 'at_risk', note: '<p>The paper is late, and the press has asked for a new date twice this week already.</p>', author_id: 'u-priya', author_name: 'Priya Shah',
    author_avatar: null, edited: false, created_at: new Date().toISOString(), can_edit: false, can_delete: false };
  const answers = { 'GET /api/projects/p1/updates': { updates: [update], next_cursor: null, can_post: true, archived: false } };
  // The page's panel on screens of 1440 and 1024 px with the side menu open, and a phone.
  for (const width of [1190, 774, 390]) {
    const phone = width === 390;
    const { page, errors } = await open(t, { width, answers, touch: phone, at: '/tasks?project=p1&view=table' });
    const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
    const row = [button('New task'), button('Project actions'), button('Add an update'), page.getByText('At risk')];
    if (phone) {
      for (const name of ['Import CSV', 'Paste tasks', 'Templates']) assert.equal(await button(name).filter({ visible: true }).count(), 0, name);
      assert.equal(await page.locator('header .deft-btn').filter({ visible: true }).count(), 1);
      await button(/view/i).filter({ hasText: 'Table' }).click();
      await page.getByRole('menuitem', { name: 'Hours' }).or(page.getByRole('menuitemradio', { name: 'Hours' })).waitFor();
      await page.keyboard.press('Escape');
    } else row.push(button('Import CSV'), button('Paste tasks'), button('Export CSV'), page.getByRole('link', { name: 'Hours' }));
    const places = [];
    for (const one of row) places.push(await box(one.first()));
    for (const [i, a] of places.entries()) {
      assert.ok(a.x >= 0 && a.x + a.width <= width, `${width}: ${i} is inside`);
      for (const b of places.slice(i + 1)) assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, `${width}: nothing covers ${i}`);
    }
    assert.deepEqual(errors, []);
  }
});

test('Import CSV on an address that names no project is there only for someone it works for', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=gone' });
  await page.getByRole('button', { name: 'Import CSV' }).click();
  await page.getByRole('dialog', { name: 'Import tasks from CSV' }).waitFor();
  const { page: guest } = await open(t, { at: '/tasks?project=gone', user: { role: 'guest' }, projects: [{ ...PROJECT, can_add_tasks: false }] });
  await guest.getByText('This project or task is not here').waitFor();
  assert.equal(await guest.getByRole('button', { name: 'Import CSV' }).count(), 0);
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
  // A box gives its first field the focus one frame after it opens. Typed before that, the rest of the letters go there.
  const name = await dialog.getByLabel('Name').elementHandle();
  await page.waitForFunction((field: Element) => field === document.activeElement, name);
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

test('the Attachments tab shows without scrolling, in the panel and on a phone, also with numbers on the tabs', async (t) => {
  const files = [1, 2, 3].map((n) => ({ id: `f${n}`, filename: `proof-${n}.pdf`, size_bytes: 12, can_remove: true }));
  const children = [1, 2, 3].map((n) => ({ ...task(20 + n, `Part ${n}`, 'todo'), id: `s${n}`, parent_task_id: 't4' }));
  for (const width of [1190, 390]) {
    const { page, errors } = await open(t, { width, at: '/tasks?project=p1&view=board&task=FEST-4', tasks: [{ ...task(4, 'Saddle stitch and trim', 'todo'), subtasks: children }], unlisted: children, answers: { 'GET /api/tasks/t4/attachments': files } });
    const list = panelOf(page).getByRole('tablist', { name: 'Task sections' });
    const tab = list.getByRole('tab', { name: 'Attachments 3' });
    await tab.waitFor();
    assert.deepEqual((await list.getByRole('tab').evaluateAll((tabs: Element[]) => tabs.map((el) => el.querySelector('[data-label]')!.getAttribute('data-label')))).slice(0, 4), ['Description', 'Subtasks', 'Attachments', 'Comments']);
    const [strip, at] = [await box(list), await box(tab)];
    assert.equal(await list.evaluate((el: Element) => el.scrollLeft), 0);
    assert.ok(at.x + at.width <= strip.x + strip.width, `${width}: the tab ends at ${at.x + at.width}, the strip at ${strip.x + strip.width}`);
    await tab.click();
    await panelOf(page).getByText('proof-2.pdf').waitFor();
    assert.deepEqual(errors, []);
  }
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

test('a task in Backlog or To Do goes straight to Done, and In Progress, In Review, Done or Cancelled can return to To Do', async (t) => {
  const statusLabelById: Record<string, string> = {
    backlog: 'Backlog', todo: 'To Do', in_progress: 'In Progress', in_review: 'In Review', done: 'Done', cancelled: 'Cancelled',
  };
  for (const [from, choices, nextLabel, nextStatus] of [
    ['backlog', ['Backlog', 'To Do', 'In Progress', 'Done', 'Cancelled'], 'Done', 'done'],
    ['todo', ['Backlog', 'To Do', 'In Progress', 'Done', 'Cancelled'], 'Done', 'done'],
    ['in_progress', ['Backlog', 'To Do', 'In Progress', 'In Review', 'Done', 'Cancelled'], 'To Do', 'todo'],
    ['in_review', ['To Do', 'In Progress', 'In Review', 'Done', 'Cancelled'], 'To Do', 'todo'],
    ['done', ['Backlog', 'To Do', 'In Progress', 'Done'], 'To Do', 'todo'],
    ['cancelled', ['Backlog', 'To Do', 'In Progress', 'Cancelled'], 'To Do', 'todo'],
  ] as const) {
    const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', tasks: [task(4, 'Saddle stitch and trim', from)] });
    await panelOf(page).getByRole('group', { name: 'Status', exact: true }).getByRole('button').click();
    const menu = page.getByRole('dialog', { name: 'Status' });
    await menu.getByRole('button', { name: statusLabelById[from], pressed: true }).waitFor();
    assert.deepEqual(await menu.getByRole('button').allInnerTexts().then((names: string[]) => names.map((name: string) => name.trim())), choices, from);
    await menu.getByRole('button', { name: nextLabel, exact: true }).click();
    await page.waitForFunction((wanted: string) => (window as any).__deftLastPatch?.status === wanted, nextStatus);
  }

  const subtask = (id: string, title: string, status: string) => ({ ...task(9, title, status), id, parent_task_id: 't4' });
  const children = [subtask('s1', 'Fold the sheets', 'todo'), subtask('s2', 'Order more staples', 'backlog'), subtask('s3', 'Laminate the cover', 'cancelled')];
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', tasks: [{ ...task(4, 'Saddle stitch and trim', 'todo'), subtasks: children }], unlisted: children });
  await panelOf(page).getByRole('tab', { name: /^Subtasks/ }).click();
  for (const title of ['Fold the sheets', 'Order more staples']) {
    await panelOf(page).getByRole('button', { name: `Complete ${title}` }).click();
    await panelOf(page).getByRole('button', { name: `Reopen ${title}` }).waitFor();
  }
  const cancelled = panelOf(page).getByRole('button', { name: 'Complete Laminate the cover' });
  assert.equal(await cancelled.isDisabled(), true);
  assert.equal(await cancelled.getAttribute('title'), 'Choose Backlog, To Do or In Progress before completing this subtask.');
  const subtaskSelect = panelOf(page).getByLabel('Status of Laminate the cover');
  assert.deepEqual(await subtaskSelect.locator('option').allInnerTexts(), ['Cancelled', 'Backlog', 'To Do', 'In Progress']);
  await subtaskSelect.selectOption('in_progress');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.status === 'in_progress');
  await page.waitForFunction(() => {
    const btn = document.querySelector('button[aria-label="Complete Laminate the cover"]') as HTMLButtonElement | null;
    return btn !== null && !btn.disabled;
  });
  assert.equal(await subtaskSelect.inputValue(), 'in_progress');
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

test('a task given to an agent says which program it is and what waits for approval, in plain words', async (t) => {
  const agent = (number: number, more: object) => ({ id: `e${number}`, user_id: `u-bot${number}`, name: `Helper ${number}`, avatar_url: null, is_active: true, wake_mode: 'polling', certification_status: 'token_issued', ...more });
  const given = (number: number, title: string, to: number) => ({ ...task(number, title, 'todo'), assignee_id: `u-bot${to}`, assignee_name: `Helper ${to}`, assignee_kind: 'agent' });
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', tasks: [given(4, 'Saddle stitch and trim', 1), given(5, 'Order the paper', 2)], answers: {
    'GET /api/agent-employees': [agent(1, { runtime_kind: 'claude_code', pending_action_count: 2 }), agent(2, { runtime_kind: 'custom_mcp', pending_action_count: 0 })],
  } });
  const panel = panelOf(page);
  await panel.getByText('Claude Code · 2 waiting for approval', { exact: true }).waitFor();
  await page.locator('[data-task-card="t5"]').click();
  await heading(page, 'Order the paper').waitFor();
  await panel.getByText('Custom MCP', { exact: true }).waitFor();
  assert.doesNotMatch(await panel.innerText(), /token_issued|polling|pending/);
  // The answer that carries the count, without the reads only the agents page needs.
  const asked: string[] = await page.evaluate(() => (window as any).__deftApiCalls.map((call: any) => call.path).filter((path: string) => path.startsWith('/api/agent-employees')));
  assert.deepEqual([...new Set(asked)], ['/api/agent-employees?expand=sidebar']);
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
    // C has no project to add to: nothing opens now, and nothing with the next project.
    await page.keyboard.press('c');
    await page.getByRole('button', { name: 'Choose a project' }).click();
    const chooser = page.getByRole('dialog', { name: 'Choose a project' });
    await page.waitForFunction(() => document.activeElement?.textContent?.includes('Harbor Lit Fest'));
    await chooser.getByRole('button', { name: /Harbor Lit Fest/ }).press('Enter');
    await page.locator('[data-task-card="t4"]').first().waitFor();
    assert.equal(await page.getByRole('dialog', { name: 'New task' }).count(), 0);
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

test('a link to a task draws the task first, and its list right after in the same screen', async (t) => {
  for (const view of ['board', 'table']) {
    const { page, errors } = await open(t, { at: `/tasks?project=p1&view=${view}&task=FEST-4`, held: 'GET /api/tasks/t4' });
    const row = page.locator('#task-view').getByText('Print run on Press 2').first();
    await panelOf(page).getByRole('status', { name: 'Loading the task' }).waitFor();
    await page.locator('#task-view [aria-busy="true"]').getByRole('status', { name: 'Loading tasks' }).waitFor();
    assert.equal(await row.count(), 0);
    assert.doesNotMatch(await page.locator('#task-view').textContent(), /no tasks/i);
    // The moment the task is there, its Close button gets the keyboard; the list comes after that.
    await page.evaluate(() => {
      const steps: string[] = (window as any).__steps = [];
      new MutationObserver(() => {
        const panel = document.querySelector<any>('section[aria-label="Task"]');
        if (steps.length === 0 && panel?.textContent.includes('Saddle stitch and trim')) {
          steps.push('task');
          panel.__first = true;
          panel.querySelector('button').focus();
        }
        if (!steps.includes('list') && document.getElementById('task-view')!.textContent!.includes('Print run on Press 2')) steps.push('list');
      }).observe(document.body, { childList: true, subtree: true });
    });
    await letGo(page);
    await row.waitFor();
    assert.deepEqual(await page.evaluate(() => (window as any).__steps), ['task', 'list']);
    assert.equal(await panelOf(page).evaluate((panel: any) => panel.__first && panel.contains(document.activeElement)), true);
    assert.equal(await page.locator('#task-view [aria-busy="true"]').count(), 0);
    assert.deepEqual(errors, []);
  }
});

test('a linked task closed before its list shows the list at once, with the keyboard on its card or the project', async (t) => {
  for (const [view, control] of [['board', 'Open FEST-4: Saddle stitch and trim'], ['table', 'Harbor Lit Fest']] as const) {
    const { page } = await open(t, { at: `/tasks?project=p1&view=${view}&task=FEST-4`, held: 'GET /api/tasks/t4' });
    await panelOf(page).getByRole('status', { name: 'Loading the task' }).waitFor();
    await panelOf(page).getByRole('button', { name: 'Close task' }).press('Enter');
    await page.locator('#task-view').getByText('Print run on Press 2').first().waitFor({ timeout: 1000 });
    await page.waitForFunction((name: string) => (document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent) === name, control);
    await letGo(page);
  }
});

test('the page and its open task read the people of the workspace together', async (t) => {
  const people = [{ id: 'u-priya', name: 'Priya Shah', avatar_url: null, kind: 'human' }, { id: 'u-mei', name: 'Mei Tan', avatar_url: null, kind: 'human' }];
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', answers: { 'GET /api/members': people }, sharesReads: true });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await card(page, 't3').waitFor();
  // The filters read their own list, with a Retry of its own.
  assert.equal(await sent(page, 'GET', '/api/members'), 2);
  await panelOf(page).getByRole('group', { name: 'Assignee' }).getByRole('button').click();
  await page.getByRole('dialog', { name: 'Assignee' }).getByRole('button', { name: 'Mei Tan' }).waitFor();
});

test('the list waits only for the task of the link it was opened with, and not for long', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', held: 'GET /api/tasks/t4' });
  await panelOf(page).getByRole('status', { name: 'Loading the task' }).waitFor();
  assert.equal(await card(page, 't3').count(), 0);
  await card(page, 't3').waitFor({ timeout: 4000 });
  assert.equal(await panelOf(page).getByRole('status', { name: 'Loading the task' }).count(), 1);

  const missing = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-99' });
  await missing.page.getByRole('alert').getByText(NOT_HERE).waitFor();
  await card(missing.page, 't3').waitFor({ timeout: 1000 });
  await missing.page.getByRole('button', { name: 'Dismiss' }).click();
  await hold(missing.page, 'GET /api/tasks/t4');
  await missing.page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
  await panelOf(missing.page).waitFor();
  assert.equal(await card(missing.page, 't3').count(), 1);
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

test('INVALID_CURSOR in the middle of a list restarts at page one without emptying or doubling rows', async (t) => {
  const pages = {
    first: { data: TASKS.slice(0, 2), total: 3, next_cursor: 'c1' },
    c1: { data: TASKS.slice(2), total: 3, next_cursor: 'c2' },
  };
  const { page } = await open(t, { at: '/tasks?project=p1&view=table', pages });
  await page.getByText('Page 1 · 3 tasks').waitFor();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByText('Page 2 · 3 tasks').waitFor();
  await page.evaluate(() => {
    const w = window as any;
    const prev = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, bare: string, full: string) => {
      if (method === 'GET' && bare === '/api/tasks/table' && new URLSearchParams(full.split('?')[1]).get('cursor') === 'c2') {
        return { status: 400, body: { error: 'Cursor does not match query', code: 'INVALID_CURSOR' } };
      }
      return prev(method, bare, full);
    };
  });
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByText('Page 1 · 3 tasks').waitFor();
  assert.equal(await page.getByText('That page did not load.').count(), 0);
  assert.equal(await page.getByRole('row', { name: /Saddle stitch and trim/ }).count(), 1, 'page one rows shown once');
  assert.equal(await page.getByRole('row', { name: /Spot-check colour against the proof/ }).count(), 0, 'page two rows replaced');
  assert.equal(await page.getByRole('button', { name: 'Previous', exact: true }).isDisabled(), true);
});

const EXPORT = '/api/tasks/table/export';
/** Answers the export with a file, or with `refusal`; keeps it back until `letGo`. */
const answerExport = (page: any, refusal?: { status: number; body: unknown }) => page.evaluate(([path, no]: any[]) => {
  const w = window as any;
  const rest = w.__deftApiOverride;
  const held = new Promise((resolve) => { w.__deftLetGo = resolve; });
  w.__deftApiOverride = (method: string, bare: string, full: string) => bare !== path ? rest(method, bare, full) : held.then(() => no
    ?? new Response('\uFEFFKey,Title\r\nFEST-4,Saddle stitch and trim\r\n', { headers: { 'Content-Disposition': `attachment; filename="harbor-tasks-2026-12-23.csv"; filename*=UTF-8''harbor-lit-tasks-2026-12-23.csv` } }));
}, [EXPORT, refusal ?? null]);
const exportQuery = (page: any) => page.evaluate((path: string) => Object.fromEntries(new URLSearchParams((window as any).__deftApiCalls.find((c: any) => c.path.startsWith(path)).path.split('?')[1])), EXPORT);

test('Export CSV sends the filters and the sort of the table, says it is busy, and saves the file once', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table&status=todo&priority=p1' });
  await answerExport(page);
  await page.getByRole('columnheader').getByRole('button', { name: 'Title' }).click();
  const button = page.getByRole('button', { name: 'Export CSV' });
  await button.focus();
  await page.keyboard.press('Enter');
  const busy = page.getByRole('button', { name: 'Exporting...' });
  await busy.waitFor();
  assert.equal(await busy.getAttribute('aria-busy'), 'true');
  assert.ok(await busy.evaluate((el: Element) => el === document.activeElement), 'the keyboard stays on it');
  await page.keyboard.press('Enter');
  assert.equal(await sent(page, 'GET', EXPORT), 1, 'a second press starts nothing');
  assert.equal(await page.evaluate((path: string) => (window as any).__deftApiCalls.find((c: any) => c.path.startsWith(path)).once, EXPORT), true, 'and a lost connection repeats nothing');
  const { tz, ...asked } = await exportQuery(page);
  assert.ok(tz);
  assert.deepEqual(asked, { project_id: 'p1', status: 'todo', priority: 'p1', sort: 'title:asc:last' });
  const download = page.waitForEvent('download');
  await letGo(page);
  assert.equal((await download).suggestedFilename(), 'harbor-lit-tasks-2026-12-23.csv');
  await page.getByText('Tasks exported to harbor-lit-tasks-2026-12-23.csv').waitFor();
  await button.waitFor();
  assert.deepEqual(errors, []);
});

test('an export that arrives after another tab signed somebody else in is not saved, and nothing is said', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table' });
  await answerExport(page);
  await page.getByRole('button', { name: 'Export CSV' }).click();
  await page.getByRole('button', { name: 'Exporting...' }).waitFor();
  await page.evaluate((token: string) => {
    localStorage.setItem('deft-access-token', token);
    (window as any).__saved = 0;
    URL.createObjectURL = () => { (window as any).__saved += 1; return 'blob:none'; };
  }, `x.${Buffer.from(JSON.stringify({ id: 'u-rahul', org_id: 'org-1', sid: 'other' })).toString('base64url')}.x`);
  await letGo(page);
  await page.getByRole('button', { name: 'Export CSV' }).waitFor();
  assert.equal(await page.evaluate(() => (window as any).__saved), 0);
  assert.equal(await page.getByText('Tasks exported to').count(), 0);
  assert.deepEqual(errors, []);
});

test('an export that has nothing in it, is too large or fails says so', async (t) => {
  for (const [status, body, shown] of [
    [422, { error: 'No tasks match. Change the filters and try again.', code: 'NOTHING_TO_EXPORT' }, 'No tasks match. Change the filters and try again.'],
    [422, { error: 'This is more than 10,000 tasks, subtasks included. Add a filter, then export again.', code: 'EXPORT_TOO_LARGE' }, 'This is more than 10,000 tasks'],
    [503, { error: 'Other exports are running. Wait a moment, then try again.', code: 'EXPORT_BUSY' }, 'Other exports are running. Wait a moment, then try again.'],
    [500, { error: 'Unavailable', code: 'INTERNAL_ERROR' }, 'The export did not finish. Try again.'],
  ] as const) {
    const { page } = await open(t, { at: '/tasks?project=p1&view=table' });
    await answerExport(page, { status, body });
    await page.getByRole('button', { name: 'Export CSV' }).click();
    await letGo(page);
    await page.getByRole('region', { name: 'Messages' }).getByText(shown).waitFor();
    await page.getByRole('button', { name: 'Export CSV' }).waitFor();
  }
});

test('Export CSV is on the Table view and My Tasks, also on a phone, and nowhere else', async (t) => {
  for (const [at, width, shown] of [['view=table&project=p1', 390, 1], ['view=my', 390, 1], ['view=my', 1190, 1], ['view=board&project=p1', 1190, 0], ['view=calendar&project=p1', 1190, 0]] as const) {
    const { page } = await open(t, { at: `/tasks?${at}`, width });
    await page.getByRole('button', { name: 'Priority', exact: true }).first().waitFor();
    assert.equal(await page.getByRole('button', { name: 'Export CSV' }).count(), shown, `${at} at ${width}`);
    if (at !== 'view=my') continue;
    await answerExport(page);
    await page.getByRole('button', { name: 'Export CSV' }).click();
    await page.getByRole('button', { name: 'Exporting...' }).waitFor();
    const { tz: _tz, ...asked } = await exportQuery(page);
    assert.deepEqual(asked, { mine: 'true', group: 'project:asc' });
  }
});

test('the export of My Tasks has no sort, also after a project was sorted', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=table', tasks: TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' })) });
  await page.getByRole('columnheader').getByRole('button', { name: 'Title' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('sort=title')));
  await goTo(page, '/tasks?view=my');
  await page.getByRole('region', { name: 'Harbor Lit Fest' }).waitFor();
  await answerExport(page);
  await page.getByRole('button', { name: 'Export CSV' }).click();
  await page.getByRole('button', { name: 'Exporting...' }).waitFor();
  const { tz: _tz, ...asked } = await exportQuery(page);
  assert.deepEqual(asked, { mine: 'true', group: 'project:asc' });
});

test('My Tasks shows, counts and moves a task where this person is a further assignee, until they are taken off it', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?view=my', keeps: true, tasks: [
    { ...task(4, 'Saddle stitch and trim', 'todo'), assignee_id: 'u-priya' }, { ...task(3, 'Print run on Press 2', 'in_progress'), assignee_id: 'u-rahul' },
  ] });
  const board = page.getByRole('region', { name: 'Harbor Lit Fest' });
  await card(page, 't3').waitFor();
  await board.getByText('2 tasks', { exact: true }).waitFor();
  await page.locator('header, main, #panel').getByText('2 tasks').first().waitFor();
  await dropOn(page, 't3', 't4');
  await page.mouse.up();
  await column(page, 'todo').locator('[data-task-card="t3"]').waitFor();
  assert.equal(await page.evaluate(() => (window as any).__deftLastPatch.status), 'todo');
  await page.waitForTimeout(300);
  await changed(page, 't3', null);
  await card(page, 't3').waitFor({ state: 'detached' });
  await changed(page, 't4', null);
  await page.getByText('No tasks assigned to you').waitFor();
  assert.deepEqual(errors, []);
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
  for (const button of await row.getByRole('button').all()) {
    assert.equal(Math.round((await box(button)).height), 32, 'a slim pill');
    assert.ok(await takes44(button), 'that takes a tap over 44 by 44');
  }
  await row.getByRole('button', { name: 'Done, 0 tasks' }).click();
  await row.getByRole('button', { name: 'Done, 0 tasks', pressed: true }).waitFor();
  assert.equal(await row.getByRole('button', { pressed: true }).count(), 1);
  await page.waitForFunction(() => { const b = document.querySelector('[data-column="done"]')!.getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth + 1; });
  await whole(page.getByRole('heading', { level: 1 }).locator('span').first(), 'the project name');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
});

// Motion (170): the open status's pill slides to the next one, as the tabs' pill does; the group keeps aria-pressed.
test('on a phone the row of statuses slides its pill to the status that opens', async (t) => {
  const { page, errors } = await open(t, { width: 390 });
  const row = page.getByRole('group', { name: 'Statuses' });
  await row.getByRole('button', { name: 'In Progress, 1 task', pressed: true }).waitFor();
  // Pressed and read in one step, the slide paused: a slow runner cannot miss it.
  const flight = await row.evaluate(async (el: HTMLElement) => {
    el.querySelector<HTMLElement>('[aria-label="Done, 0 tasks"]')!.click();
    // React applies a click's update in a microtask: let it commit, then read before a frame passes.
    await Promise.resolve();
    await Promise.resolve();
    const pill = el.querySelector<HTMLElement>('.deft-tab-indicator')!;
    const run = pill.getAnimations()[0];
    run?.pause();
    const done = el.querySelector<HTMLElement>('[aria-label="Done, 0 tasks"]')!;
    const frames = run ? (run.effect as KeyframeEffect).getKeyframes() : [];
    return { sliding: el.hasAttribute('data-sliding'), pressed: done.getAttribute('aria-pressed'), fill: getComputedStyle(done).backgroundColor,
      last: frames.at(-1) && [frames.at(-1)!.transform, frames.at(-1)!.width], at: [`translateX(${done.offsetLeft}px)`, `${done.offsetWidth}px`] };
  });
  assert.equal(flight.sliding, true);
  assert.equal(flight.pressed, 'true', 'the group keeps its pressed button');
  assert.equal(flight.fill, 'rgba(0, 0, 0, 0)', 'one pill while it slides');
  assert.deepEqual(flight.last, flight.at, 'it ends on the open status, even far along the row');
  await row.evaluate((el: HTMLElement) => el.querySelector<HTMLElement>('.deft-tab-indicator')!.getAnimations()[0]!.finish());
  await page.waitForFunction(() => !document.querySelector('[aria-label="Statuses"]')!.hasAttribute('data-sliding'));
  assert.notEqual(await row.getByRole('button', { name: 'Done, 0 tasks', pressed: true }).evaluate((el: Element) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)', 'at rest it draws its own pill again');
  assert.equal(await row.getByRole('button', { pressed: true }).count(), 1);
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
  await hold(page, 'PATCH /api/tasks/bulk');
  const apply = page.getByRole('button', { name: 'Apply change' });
  await apply.click();
  await apply.click();
  // While it runs the question stays.
  await page.keyboard.press('Escape');
  assert.equal(await apply.count(), 1);
  assert.deepEqual(await page.evaluate(() => (window as any).__deftLastPatch), { task_ids: ['t4', 't3'], updates: { status: 'done' } });
  await letGo(page);
  await apply.waitFor({ state: 'detached' });
  assert.equal(await sent(page, 'PATCH', '/api/tasks/bulk'), 1);
});

test('several tasks given to an agent that hears of none of them: the notice says so in plain words', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=table', answers: {
    'GET /api/members': [{ id: 'u-scout', name: 'Scout', avatar_url: null, kind: 'agent' }],
    'PATCH /api/tasks/bulk': { success: true, agent_dispatch_notices: [{ task_id: 't4', message: 'Scout was not told about this task.' }, { task_id: 't3', message: 'Scout was not told about this task.' }] },
  } });
  await page.getByRole('row', { name: /Saddle stitch and trim/ }).waitFor();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  for (const title of ['Saddle stitch and trim', 'Print run on Press 2']) await page.getByRole('checkbox', { name: `Select ${title}` }).locator('xpath=..').click();
  await page.getByRole('region', { name: 'Selected tasks' }).getByRole('button', { name: 'Assignee' }).click();
  await page.getByRole('menuitem', { name: /Scout/ }).click();
  await page.getByRole('button', { name: 'Apply change' }).click();
  await page.getByText('2 tasks were assigned. Scout was not told about this task.', { exact: true }).waitFor();
});

test('a change of several tasks says how many the server changed', async (t) => {
  for (const [updated, says] of [[1, '1 task moved to Done. 1 stayed as it was.'], [2, '2 tasks moved to Done'], [0, 'Nothing changed. The selected tasks stayed as they were.']] as const) {
    const { page } = await open(t, { at: '/tasks?project=p1&view=table', answers: { 'PATCH /api/tasks/bulk': { success: true, requested: 2, updated, updated_ids: ['t4', 't3'].slice(0, updated) } } });
    await page.getByRole('row', { name: /Saddle stitch and trim/ }).waitFor();
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    for (const title of ['Saddle stitch and trim', 'Print run on Press 2']) await page.getByRole('checkbox', { name: `Select ${title}` }).locator('xpath=..').click();
    await page.getByRole('region', { name: 'Selected tasks' }).getByRole('button', { name: 'Status' }).click();
    await page.getByRole('menuitem', { name: 'Done' }).click();
    await page.getByRole('button', { name: 'Apply change' }).click();
    await messages(page).getByText(says, { exact: true }).waitFor();
  }
});

test('task comments show plain instructions literally and retain editor formatting', async (t) => {
  const plain = 'Check Array<string> when 3 < 5. 键盘优先 🌿\nRead Map<number> &amp; <sample> aloud.';
  const author = { user_id: 'u-priya', user_name: 'Priya Shah', user_avatar: null, user_kind: 'human', created_at: '2026-12-01T09:00:00.000Z' };
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', answers: {
    'GET /api/tasks/t4/comments': [
      { ...author, id: 'plain', content: plain },
      { ...author, id: 'rich', content: '<p><strong>Check</strong> Map&lt;number&gt; &amp; 3 &lt; 5</p>' },
      { ...author, id: 'marks', content: '<p><s>Before</s> <u>Now</u></p>' },
    ],
  } });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  const comment = (id: string) => panel.locator(`#task-comment-${id} .deft-editor`);
  assert.equal(await comment('plain').innerText(), plain);
  assert.equal(await comment('rich').innerText(), 'Check Map<number> & 3 < 5');
  assert.equal(await comment('rich').locator('strong').textContent(), 'Check');
  assert.deepEqual(await comment('marks').locator('s, u').allTextContents(), ['Before', 'Now']);
});

const deliverUpdate = (page: any, ...changed_fields: string[]) => page.evaluate((fields: string[]) =>
  (window as any).__deftDeliver('task:updated', { id: 't4', project_id: 'p1', changed_fields: fields }), changed_fields);

test('a comment and a file somebody else adds appear in the open task, and what is being typed stays', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4' });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  await panel.getByText('No comments yet').waitFor();
  await panel.getByRole('textbox', { name: 'Add a comment' }).click();
  await page.keyboard.type('Half a thought');
  const lists = await sent(page, 'GET', '/api/projects/p1/tasks');
  await page.evaluate(() => { (window as any).__deftTestData.answers['GET /api/tasks/t4/comments'] = [{ id: 'c1', content: '<p>The proof is here</p>', user_id: 'u-mei', user_name: 'Mei Lin Zhang', user_avatar: null, user_kind: 'human', created_at: '2026-12-01T10:00:00.000Z' }]; });
  await deliverUpdate(page, 'comments');
  await panel.getByText('The proof is here').waitFor();
  await panel.getByRole('tab', { name: 'Comments 1' }).waitFor();
  assert.equal((await panel.getByRole('textbox', { name: 'Add a comment' }).textContent())!.trim(), 'Half a thought');
  await page.waitForTimeout(600);
  assert.equal(await sent(page, 'GET', '/api/projects/p1/tasks'), lists, 'no list shows a comment, so none reads again');

  // A burst is read once more after the read under way, and a later answer that fails keeps what is shown.
  const before = await sent(page, 'GET', '/api/tasks/t4/comments');
  await hold(page, 'GET /api/tasks/t4/comments');
  for (let i = 0; i < 5; i += 1) await deliverUpdate(page, 'comments');
  await letGo(page);
  await page.waitForTimeout(300);
  assert.equal(await sent(page, 'GET', '/api/tasks/t4/comments') - before, 2);
  await page.evaluate(() => { (window as any).__deftTestData.failing = ['GET /api/tasks/t4/comments']; });
  await deliverUpdate(page, 'comments');
  await page.waitForTimeout(300);
  assert.equal(await panel.getByText('The proof is here').count(), 1);
  assert.equal(await panel.getByText('Comments could not be loaded.').count(), 0);
  await works(page);

  await panel.getByRole('tab', { name: /^Files|^Attachments/ }).click();
  await page.evaluate(() => { (window as any).__deftTestData.answers['GET /api/tasks/t4/attachments'] = [{ id: 'f1', filename: 'proof.pdf', mime_type: 'application/pdf', size_bytes: 2048, created_at: '2026-12-01T10:00:00.000Z', can_remove: false }]; });
  await deliverUpdate(page, 'attachments');
  await panel.getByText('proof.pdf').waitFor();
  assert.deepEqual(errors, []);
});

test('files stay on screen while they are read again, a burst is read twice at most, and a comment does not read the task', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', answers: { 'GET /api/tasks/t4/attachments': [{ id: 'f1', filename: 'proof.pdf', mime_type: 'application/pdf', size_bytes: 2048, created_at: '2026-12-01T10:00:00.000Z', can_remove: false }] } });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Attachments/ }).click();
  const file = panel.getByRole('tabpanel').getByText('proof.pdf');
  await file.waitFor();
  const before = await sent(page, 'GET', '/api/tasks/t4/attachments');
  await hold(page, 'GET /api/tasks/t4/attachments');
  for (let i = 0; i < 5; i += 1) await deliverUpdate(page, 'attachments');
  await page.waitForTimeout(100);
  assert.equal(await file.count(), 1);
  await letGo(page);
  await page.waitForTimeout(500);
  assert.equal(await sent(page, 'GET', '/api/tasks/t4/attachments') - before, 2);
  await page.evaluate(() => { (window as any).__deftTestData.failing = ['GET /api/tasks/t4/attachments']; });
  await deliverUpdate(page, 'attachments');
  await page.waitForTimeout(300);
  assert.equal(await file.count(), 1, 'a read that fails takes nothing away');
  await works(page);
  const whole = await sent(page, 'GET', '/api/tasks/t4');
  await deliverUpdate(page, 'comments');
  await page.waitForTimeout(300);
  assert.equal(await sent(page, 'GET', '/api/tasks/t4'), whole);
  await deliverUpdate(page, 'comments', 'status');
  await page.waitForTimeout(300);
  assert.equal(await sent(page, 'GET', '/api/tasks/t4'), whole + 1);
});

test('comments and files added while the connection was lost are read once when it is back', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4' });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  await panel.getByText('No comments yet').waitFor();
  const reads = async () => [await sent(page, 'GET', '/api/tasks/t4/comments'), await sent(page, 'GET', '/api/tasks/t4/attachments')];
  const before = await reads();
  await page.evaluate(() => { const deliver = (window as any).__deftDeliver; deliver('disconnect', 'transport close'); deliver('connect'); deliver('presence:init', []); deliver('presence:init', []); });
  await page.waitForTimeout(3_600);
  assert.deepEqual(await reads(), before.map((count) => count + 1));
});

test("an agent's comment is drawn as its messages are: formatted, and asking no other site for a picture", async (t) => {
  const says = (id: string, content: string, user_kind: string) => ({ id, content, user_id: `u-${user_kind}`, user_name: user_kind === 'agent' ? 'Build helper' : 'Mei Lin Zhang', user_avatar: null, user_kind, created_at: '2026-12-01T09:00:00.000Z' });
  const words = 'The **press** is free.\n\n- Monday\n- Tuesday\n\n![plan](https://pictures.example/plan.png)\n\nSee FEST-3';
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', answers: {
    'GET /api/tasks/t4/comments': [says('bot', words, 'agent'), says('html', '<p>Already <strong>set</strong></p>', 'agent'), says('person', 'I typed **stars**', 'human')],
  } });
  const asked: string[] = [];
  page.on('request', (request: any) => asked.push(request.url()));
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  const comment = (id: string) => panel.locator(`#task-comment-${id}`);
  assert.equal(await comment('bot').locator('strong').textContent(), 'press');
  assert.deepEqual(await comment('bot').locator('li').allTextContents(), ['Monday', 'Tuesday']);
  assert.equal(await comment('bot').getByRole('link', { name: 'FEST-3' }).getAttribute('href'), '/tasks?task=FEST-3');
  assert.equal(await comment('bot').locator('.message-content img').count(), 0);
  assert.equal(await comment('html').locator('strong').textContent(), 'set');
  assert.equal(await comment('person').getByText('I typed **stars**').count(), 1, 'what a person typed stays as typed');
  assert.deepEqual(asked.filter((url) => url.includes('pictures.example')), []);
  assert.deepEqual(errors, []);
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

test('a comment whose answer was lost is sent again with the same key, also on a page of a plain http address', async (t) => {
  for (const plain of [true, false]) {
    const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', refused: { 'POST /api/tasks/t4/comments': 'network-error' } });
    if (plain) await page.evaluate(() => Object.defineProperty(crypto, 'subtle', { value: undefined }));
    assert.equal(await page.evaluate(() => !crypto.subtle), plain);
    const panel = panelOf(page);
    await panel.getByRole('tab', { name: /^Comments/ }).click();
    const words = panel.getByRole('textbox', { name: 'Add a comment' });
    const key = () => page.evaluate(() => (window as any).__deftLastPostKey as string | undefined);
    const write = async (text: string) => { await words.click(); await page.keyboard.type(text); await panel.getByRole('button', { name: 'Comment', exact: true }).click(); };
    await write('Use the coated stock');
    await panel.getByText(NOT_SAVED).waitFor();
    const first = await key();
    assert.ok(first, 'it has a key');
    await works(page);
    await page.evaluate(() => { (window as any).__deftLastPostKey = undefined; });
    await panel.getByRole('button', { name: 'Retry' }).click();
    await panel.getByText(NOT_SAVED).waitFor({ state: 'detached' });
    assert.equal(await key(), first, 'the same comment');
    await page.waitForFunction(() => !document.querySelector('[aria-label="Add a comment"]')?.textContent?.trim());
    await write('Use the coated stock');
    await page.waitForFunction((old: string) => (window as any).__deftLastPostKey !== old, first);
    assert.ok(await key(), 'the same words written anew are a comment of their own');
  }
});

test('a comment that is too long shows the sentence of the server', async (t) => {
  const sentence = 'This comment is too long. Keep it under 20,000 characters.';
  const { panel } = await refusedComment(t, { refused: { 'POST /api/tasks/t4/comments': { status: 413, body: { error: sentence, code: 'TEXT_TOO_LONG' } } } }, sentence);
  assert.equal(await panel.getByText(NOT_SAVED).count(), 0);
  assert.equal(await panel.getByRole('button', { name: 'Retry' }).count(), 0, 'the same words would be refused again');
});

test('a comment the server explains is shown its sentence without Retry; a bare refusal offers Retry', async (t) => {
  const sentence = 'A comment can mention up to 50 things.';
  const explained = await refusedComment(t, { refused: { 'POST /api/tasks/t4/comments': { status: 400, body: { error: sentence, code: 'NATIVE_MENTION_LIMIT' } } } }, sentence);
  assert.equal(await explained.panel.getByRole('button', { name: 'Retry' }).count(), 0);
  const bare = await refusedComment(t, { refused: { 'POST /api/tasks/t4/comments': { status: 400, body: { error: 'Invalid input', code: 'VALIDATION_ERROR' } } } }, NOT_SAVED);
  assert.equal(await bare.panel.getByRole('button', { name: 'Retry' }).count(), 1);
});

test('a task open on a project that somebody has just deleted says so, whatever is changed in it', async (t) => {
  const sentence = "This project has been deleted. Its tasks can't be changed, and no new ones can be added.";
  const gone = { status: 409, body: { error: sentence, code: 'PROJECT_DELETED' } };
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', refused: {
    'PATCH /api/tasks/t4': gone, 'POST /api/tasks/t4/comments': gone, 'POST /api/projects/p1/tasks': gone,
  } });
  const panel = panelOf(page);
  await heading(page, 'Saddle stitch and trim').waitFor();
  const said = page.getByRole('region', { name: 'Messages' }).getByText(sentence);

  // A field, which used to answer nothing at all.
  await panel.getByRole('group', { name: 'Status', exact: true }).getByRole('button').click();
  await page.getByRole('dialog', { name: 'Status' }).getByRole('button', { name: 'In Progress' }).click();
  await said.first().waitFor();
  await untilUnsaved(page, []);

  // A description, with its words kept.
  await typeAtEnd(page, ' Twice.');
  await panel.getByText(sentence).waitFor();
  assert.equal(await panel.getByRole('button', { name: 'Save description' }).count(), 0, 'the same words would be refused again');

  // A comment.
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  await panel.getByRole('textbox', { name: 'Add a comment' }).click();
  await page.keyboard.type('Use the coated stock');
  await panel.getByRole('button', { name: 'Comment', exact: true }).click();
  await panel.getByRole('alert').getByText(sentence).waitFor();
  assert.equal(await panel.getByRole('button', { name: 'Retry' }).count(), 0);
  assert.deepEqual(errors, []);
});

// "No" is sent. While it is on its way the box is changed; `left` is what it holds once the comment is saved.
const WHILE_SENT = [
  { how: 'replaced', keys: ['Control+A'], type: 'Yes, all of it', left: 'Yes, all of it' },
  { how: 'replaced with the same beginning', keys: ['Control+A'], type: 'Nothing is ready', left: 'Nothing is ready' },
  { how: 'changed in the middle', keys: ['Control+End', 'ArrowLeft'], type: 'ot', left: 'Noto' },
  { how: 'typed on in the last line', keys: ['Control+End'], type: ' and trim it', left: 'and trim it' },
  { how: 'a new line after it', keys: ['Control+End', 'Enter'], type: 'Then trim it', left: 'Then trim it' },
];
for (const retry of [false, true]) {
  test(`what is written while a comment is on its way is never lost, ${retry ? 'after Retry' : 'the first time'}`, async (t) => {
    const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4' });
    const panel = panelOf(page);
    await panel.getByRole('tab', { name: /^Comments/ }).click();
    const words = panel.getByRole('textbox', { name: 'Add a comment' });
    const send = panel.getByRole('button', { name: 'Comment', exact: true });
    for (const { how, keys, type, left } of WHILE_SENT) {
      await words.click();
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Delete');
      await page.keyboard.type('No');
      if (retry) {
        await page.evaluate(() => { (window as any).__deftTestData.refused = { 'POST /api/tasks/t4/comments': { status: 500, body: { error: 'Unavailable' } } }; });
        await send.click();
        await panel.getByText(NOT_SAVED).waitFor();
        await works(page);
      }
      await hold(page, 'POST /api/tasks/t4/comments');
      await (retry ? panel.getByRole('button', { name: 'Retry' }) : send).click();
      await panel.getByRole('button', { name: 'Sending...' }).waitFor();
      // Not where the first click was: two clicks there this soon are a double click, which selects the word.
      await words.click({ position: { x: 60, y: 12 } });
      for (const key of keys) await page.keyboard.press(key);
      // The browser tells the editor of a moved cursor a moment after the key, on a slow machine later than this can type.
      await page.waitForFunction(() => {
        const { focusNode, focusOffset, isCollapsed } = document.getSelection()!;
        const { state, view } = (document.activeElement as any).editor;
        return isCollapsed ? state.selection.empty && view.posAtDOM(focusNode, focusOffset) === state.selection.head : !state.selection.empty;
      });
      await page.keyboard.type(type);
      await letGo(page);
      await send.waitFor();
      assert.equal((await words.textContent()).trim(), left, how);
      assert.equal(await words.locator('p').count(), 1, how);
      assert.equal(await send.isEnabled(), true, how);
    }
    assert.equal(await sent(page, 'POST', '/api/tasks/t4/comments'), WHILE_SENT.length * (retry ? 2 : 1));
  });
}

test('no list reads the descriptions, and an open task shows its own', async (t) => {
  for (const view of ['board', 'table', 'timeline', 'calendar', 'my']) {
    const { page, errors } = await open(t, { at: `/tasks?${view === 'my' ? '' : 'project=p1&'}view=${view}&task=FEST-4` });
    await panelOf(page).getByText('Two colours, coated stock.').waitFor();
    const lists: string[] = await page.evaluate(() => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && /^\/api\/(projects\/p1\/tasks|tasks\/(my|table))(\?|$)/.test(c.path)).map((c: any) => c.path));
    assert.ok(lists.length > 0, view);
    for (const path of lists) assert.equal(new URLSearchParams(path.split('?')[1]).get('without'), 'description', path);
    assert.deepEqual(errors, []);
  }
});

/** Every read of the board since `from`: 'all', or the tasks it asked for. */
const boardReads = (page: any, from = 0): Promise<string[]> => page.evaluate((start: number) => (window as any).__deftApiCalls
  .filter((c: any) => c.method === 'GET' && /^\/api\/(projects\/p1\/tasks|tasks\/my)\?/.test(c.path)).slice(start)
  .map((c: any) => new URLSearchParams(c.path.split('?')[1]).get('ids') ?? 'all'), from);
/** Changes what the server has, then says so as it does: the change and the event in one step. */
const changed = (page: any, id: string, change: Record<string, unknown> | null, event = 'task:updated', more: Record<string, unknown> = {}) => page.evaluate(([taskId, fields, name, extra]: any[]) => {
  const data = (window as any).__deftTestData;
  if (!fields) data.tasks = data.tasks.filter((row: any) => row.id !== taskId);
  else if (data.tasks.some((row: any) => row.id === taskId)) data.tasks = data.tasks.map((row: any) => (row.id === taskId ? { ...row, ...fields, updated_at: new Date(Date.parse(row.updated_at) + 1000).toISOString() } : row));
  else data.tasks = [...data.tasks, { ...data.tasks[0], id: taskId, ...fields }];
  (window as any).__deftDeliver(name, { id: taskId, project_id: 'p1', ...extra });
}, [id, change, event, more]);

test('a changed task is read alone, those of one second together, on the board and in My Tasks', async (t) => {
  for (const at of ['/tasks?project=p1&view=board', '/tasks?view=my']) {
    const { page, errors } = await open(t, { at, tasks: TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' })) });
    await card(page, 't3').waitFor();
    await page.waitForTimeout(300);
    const before = (await boardReads(page)).length;
    await changed(page, 't4', { title: 'Trim, then stitch', status: 'done' });
    await changed(page, 't50', { title: 'Pack the boxes', number: 50, sort_order: 50 }, 'task:created');
    await column(page, 'done').getByText('Trim, then stitch').waitFor();
    await card(page, 't50').getByText('Pack the boxes').waitFor();
    // One that this person may not see any more is not answered.
    await changed(page, 't3', null);
    await card(page, 't3').waitFor({ state: 'detached' });
    // A deleted one is named by its event: nothing to read.
    await changed(page, 't50', null, 'task:deleted');
    await card(page, 't50').waitFor({ state: 'detached' });
    await page.waitForTimeout(1200);
    assert.deepEqual(await boardReads(page, before), ['t4,t50', 't3'], at);
    assert.equal(await card(page, 't7').count(), 1);
    assert.deepEqual(errors, []);
  }
});

test('a subtask changed by someone else counts at once in its parent, on the board and in My Tasks', async (t) => {
  const child = { ...task(9, 'Fold the cover', 'todo'), parent_task_id: 't4' };
  const mine = { assignee_id: 'u-priya' };
  // In My Tasks the subtask is of another project than its parent.
  for (const [at, project] of [['/tasks?project=p1&view=board', 'p1'], ['/tasks?view=my', 'p2']]) {
    const { page, errors } = await open(t, { at, tasks: [{ ...task(4, 'Saddle stitch and trim', 'todo'), ...mine, subtask_count: 2 }, { ...task(3, 'Print run on Press 2', 'todo'), ...mine }], unlisted: [child] });
    const counts = (text: string) => card(page, 't4').getByText(text, { exact: true }).waitFor();
    /** What the server counts now, then the event of the subtask, which no list shows. */
    const childChanged = (count: object, field: string) => page.evaluate(([now, name, of]: any[]) => {
      const data = (window as any).__deftTestData;
      data.tasks = data.tasks.map((row: any) => (row.id === 't4' ? { ...row, ...now } : row));
      // Hidden from this person: a read that asks for it does not find its parent.
      if (name === 'metadata') data.unlisted.length = 0;
      (window as any).__deftDeliver('task:updated', { id: 't9', project_id: of, changed_fields: [name] });
    }, [count, field, project]);
    await counts('0/2');
    await page.waitForTimeout(300);
    const before = (await boardReads(page)).length;
    await childChanged({ subtask_done_count: 1 }, 'status');
    await counts('1/2');
    await childChanged({ subtask_count: 1, subtask_done_count: 0 }, 'metadata');
    await counts('0/1');
    assert.deepEqual(await boardReads(page, before), ['t9', 'all'], at);
    assert.deepEqual(errors, []);
  }
});

test('the whole board is read again after a lost connection, a new parent and a change of more than 50 tasks', async (t) => {
  const { page } = await open(t);
  await page.locator('[data-task-card="t3"]').first().waitFor();
  await page.waitForTimeout(300);
  const before = (await boardReads(page)).length;
  const steps: Array<() => Promise<unknown>> = [
    () => page.evaluate(() => { const say = (window as any).__deftDeliver; say('disconnect'); say('connect'); say('presence:init', []); }),
    () => changed(page, 't4', {}, 'task:updated', { changed_fields: ['parent_task_id'] }),
    () => page.evaluate(() => (window as any).__deftDeliver('task:bulk_updated', { project_id: 'p1', task_ids: Array.from({ length: 51 }, (_, n) => `t${n + 100}`) })),
  ];
  for (const [index, step] of steps.entries()) {
    await step();
    await page.waitForFunction(([start]: number[]) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path.startsWith('/api/projects/p1/tasks?')).length > start, [before + index]);
  }
  await page.evaluate(() => (window as any).__deftDeliver('presence:init', []));
  await page.waitForTimeout(1300);
  assert.deepEqual(await boardReads(page, before), ['all', 'all', 'all'], 'and not when no connection was lost');
});

test('a read that began before a task was deleted does not bring it back, and one that fails is followed by the whole board', async (t) => {
  const { page } = await open(t);
  const card = page.locator('[data-task-card="t4"]').first();
  await card.waitFor();
  await page.waitForTimeout(300);
  const before = (await boardReads(page)).length;
  // The answer is made before the deletion and arrives after it.
  await page.evaluate(() => {
    const w = window as any;
    const server = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, bare: string, full: string) => {
      const answer = server(method, bare, full);
      return full.includes('ids=t4') ? new Promise((resolve) => { w.__late = () => { w.__deftApiOverride = server; resolve(answer); }; }) : answer;
    };
  });
  await changed(page, 't4', { title: 'Too late' });
  await page.waitForFunction(() => (window as any).__late);
  await changed(page, 't4', null, 'task:deleted');
  await card.waitFor({ state: 'detached' });
  await page.evaluate(() => (window as any).__late());
  await page.waitForTimeout(200);
  assert.equal(await card.count(), 0);
  await page.evaluate(() => {
    const w = window as any;
    const server = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, bare: string, full: string) => (full.includes('ids=') ? { status: 500, body: {} } : server(method, bare, full));
  });
  await changed(page, 't3', { title: 'Read with the rest' });
  await page.getByText('Read with the rest').first().waitFor();
  assert.deepEqual(await boardReads(page, before), ['t4', 't3', 'all']);
});

/** Leaves Tasks for another page and comes back while every read waits: what is drawn then was remembered. */
const comeBack = async (page: any, between?: () => Promise<unknown>) => {
  await page.evaluate(() => (window as any).__deftTasks(null));
  await page.locator('[data-column]').first().waitFor({ state: 'detached' });
  await between?.();
  await page.evaluate(() => {
    const w = window as any;
    const server = w.__deftApiOverride;
    const open = new Promise<void>((resolve) => { w.__answer = () => { w.__deftApiOverride = server; resolve(); }; });
    w.__deftApiOverride = (...asked: any[]) => open.then(() => server(...asked));
    w.__deftTasks(true);
  });
  await page.waitForTimeout(100);
};
const answer = (page: any) => page.evaluate(() => (window as any).__answer());
const card = (page: any, id: string) => page.locator(`[data-task-card="${id}"]`).first();

test('coming back to Tasks shows the last board at once and reads it again behind it', async (t) => {
  for (const at of ['/tasks?project=p1&view=board&priority=p1', '/tasks?view=my']) {
    const { page, errors } = await open(t, { at, tasks: TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' })) });
    await card(page, 't4').waitFor();
    await page.waitForTimeout(300);
    await comeBack(page, () => page.evaluate(() => {
      const data = (window as any).__deftTestData;
      data.tasks = data.tasks.filter((row: any) => row.id !== 't3').map((row: any) => (row.id === 't4' ? { ...row, title: 'Changed meanwhile' } : row));
    }));
    for (const id of ['t4', 't3', 't7']) assert.equal(await card(page, id).count(), 1, `${id} ${at}`);
    assert.equal(await page.getByRole('status', { name: 'Loading tasks' }).count(), 0);
    await answer(page);
    await card(page, 't4').getByText('Changed meanwhile').waitFor();
    assert.equal(await card(page, 't3').count(), 0);
    assert.equal(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]).includes('Changed meanwhile')), false, 'not in browser storage');
    assert.deepEqual(errors, []);
  }
});

test('a remembered board that cannot be read again gives way to the error with Retry', async (t) => {
  for (const [at, path] of [['/tasks?project=p1&view=board', '/api/projects/p1/tasks'], ['/tasks?view=my', '/api/tasks/my']]) {
    const { page } = await open(t, { at, tasks: TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' })) });
    await card(page, 't4').waitFor();
    await page.waitForTimeout(300);
    await comeBack(page, () => page.evaluate((read: string) => { (window as any).__deftTestData.failing = [read]; }, `GET ${path}`));
    assert.equal(await card(page, 't4').count(), 1, 'shown while it is read');
    await answer(page);
    await page.getByRole('alert').getByText('Tasks could not load').waitFor();
    assert.equal(await page.locator('[data-task-card]').count(), 0);
    await works(page);
    await page.getByRole('button', { name: 'Retry' }).click();
    await card(page, 't4').waitFor();
  }
});

test('a board that opens or changes its address while the connection is lost is read again once it is back', async (t) => {
  const { page } = await open(t);
  await card(page, 't4').waitFor();
  const say = (...events: string[]) => page.evaluate((names: string[]) => { for (const name of names) (window as any).__deftDeliver(name, []); }, events);
  const rename = (title: string) => page.evaluate((now: string) => {
    const data = (window as any).__deftTestData;
    data.tasks = data.tasks.map((row: any) => (row.id === 't4' ? { ...row, title: now } : row));
  }, title);
  await say('disconnect');
  await card(page, 't3').click();
  await panelOf(page).waitFor();
  await page.waitForTimeout(300);
  await rename('Missed with a task open');
  await say('connect', 'presence:init');
  await card(page, 't4').getByText('Missed with a task open').waitFor();
  await say('disconnect');
  await comeBack(page);
  await answer(page);
  await page.waitForTimeout(300);
  await rename('Missed after coming back');
  await say('connect', 'presence:init');
  await card(page, 't4').getByText('Missed after coming back').waitFor();
});

test('the end of a session forgets the board, and so does a project that is not this person\'s any more', async (t) => {
  const ended = await open(t);
  await card(ended.page, 't4').waitFor();
  await comeBack(ended.page, () => ended.page.evaluate(() => (window as any).__deftSessionEnds()));
  assert.equal(await ended.page.locator('[data-task-card]').count(), 0);
  await answer(ended.page);
  await card(ended.page, 't4').waitFor();
  for (const how of ['the board is refused', 'the project is gone from the list']) {
    const { page } = await open(t);
    await card(page, 't4').waitFor();
    await comeBack(page, () => page.evaluate((refused: boolean) => {
      const data = (window as any).__deftTestData;
      data.refused = { 'GET /api/projects/p1/tasks': { status: 404, body: { error: 'Project not found' } } };
      if (!refused) data.projects = [{ ...data.projects[0], id: 'p2', name: 'Beacon', prefix: 'BCN' }];
    }, how === 'the board is refused'));
    assert.equal(await card(page, 't4').count(), 1);
    await answer(page);
    await card(page, 't4').waitFor({ state: 'detached' });
    await comeBack(page);
    assert.equal(await page.locator('[data-task-card]').count(), 0, how);
  }
});

const BEACON = { ...PROJECT, id: 'p2', name: 'Beacon', prefix: 'BCN' };
const HALL = { ...task(1, 'Book the hall', 'todo'), id: 'b1', project_id: 'p2', project_prefix: 'BCN', project_name: 'Beacon' };
const h1 = (page: any, name: string) => page.getByRole('heading', { level: 1 }).getByText(name);
/** Counts every moment in which a task of one board stands under the name of another. */
const watchTitles = (page: any) => page.evaluate(() => {
  const w = window as any;
  w.__mixed = 0;
  new MutationObserver(() => {
    const [title, first, second] = [document.querySelector('h1')?.textContent ?? '', ...['t4', 'b1'].map((id) => document.querySelector(`[data-task-card="${id}"]`))];
    if ((title.includes('Beacon') && first) || (title.includes('Harbor') && second)) w.__mixed += 1;
  }).observe(document.getElementById('root')!, { subtree: true, childList: true, characterData: true });
});
const choose = async (page: any, from: string, to: string) => {
  await page.getByRole('heading', { level: 1 }).getByRole('button', { name: from }).click();
  await page.getByRole('dialog', { name: 'Choose a project' }).getByRole('button', { name: to }).click();
};

test('another project from the list shows its own board, its remembered one or an error, never the tasks of the one before', async (t) => {
  const { page, errors } = await open(t, { projects: [PROJECT, BEACON], tasks: [...TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' })), HALL], failing: ['GET /api/projects/p2/tasks'] });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  await watchTitles(page);
  await choose(page, 'Harbor Lit Fest', 'Beacon');
  await h1(page, 'Beacon').waitFor();
  await page.getByRole('alert').getByText('Tasks could not load').waitFor();
  assert.equal(await page.locator('[data-task-card]').count(), 0);
  await works(page);
  await page.getByRole('button', { name: 'Retry' }).click();
  await card(page, 'b1').waitFor();
  // Back: the board it showed last, while the server has not answered.
  await hold(page, 'GET /api/projects/p1/tasks');
  await choose(page, 'Beacon', 'Harbor Lit Fest');
  await h1(page, 'Harbor Lit Fest').waitFor();
  assert.deepEqual([await card(page, 't4').count(), await card(page, 'b1').count()], [1, 0]);
  await letGo(page);
  // My Tasks was not open yet: nothing of the project stands in for it.
  await hold(page, 'GET /api/tasks/my');
  await goTo(page, '/tasks?view=my');
  await h1(page, 'My Tasks').waitFor();
  await page.getByRole('status', { name: 'Loading tasks' }).waitFor();
  assert.equal(await page.locator('[data-task-card]').count(), 0);
  await letGo(page);
  await card(page, 't4').waitFor();
  assert.equal(await page.evaluate(() => (window as any).__mixed), 0);
  assert.deepEqual(errors, []);
});

test('plain Tasks whose remembered first project is gone opens the first one there is', async (t) => {
  const { page, errors } = await open(t, { projects: [PROJECT, BEACON], tasks: [...TASKS, HALL] });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  const before = (await boardReads(page)).length;
  await comeBack(page, () => page.evaluate(() => {
    history.replaceState(null, '', '/tasks');
    const data = (window as any).__deftTestData;
    data.projects = data.projects.slice(1);
    data.refused = { 'GET /api/projects/p1/tasks': { status: 404, body: { error: 'Project not found' } } };
    (window as any).__said = 0;
    new MutationObserver(() => { if (document.body.textContent!.includes('is not here')) (window as any).__said += 1; }).observe(document.body, { subtree: true, childList: true, characterData: true });
  }));
  assert.equal(await card(page, 't4').count(), 1, 'the remembered board');
  assert.equal(await page.evaluate(() => location.search), '', 'a guess names itself nowhere');
  await answer(page);
  await h1(page, 'Beacon').waitFor();
  await card(page, 'b1').waitFor();
  assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get('project')), 'p2');
  assert.deepEqual([await boardReads(page, before), await page.evaluate(() => (window as any).__said)], [[], 0], 'the gone project was not asked for');
  assert.deepEqual(errors, []);
});

test('opening a board asks for the projects once, and for nothing about their updates', async (t) => {
  const listed = { ...PROJECT, can_post_update: true, newest_update: { id: 'n1', health: 'at_risk', note: '<p>Proofs are late</p>', created_at: new Date().toISOString(), edited_at: null, author_id: 'u-priya', author_name: 'Priya Shah' } };
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=board', projects: [listed] });
  await card(page, 't4').waitFor();
  const line = page.getByRole('region', { name: 'How this project is doing' });
  await line.getByText('Proofs are late').waitFor();
  await line.getByRole('button', { name: 'Add an update' }).waitFor();
  await page.waitForTimeout(200);
  assert.deepEqual([await sent(page, 'GET', '/api/projects'), await sent(page, 'GET', '/api/project-health'), await sent(page, 'GET', '/api/projects/p1/updates')], [1, 0, 0]);
  assert.deepEqual(errors, []);
});

test('a remembered first project is read, and not named, when the list of projects cannot be read', async (t) => {
  const { page } = await open(t);
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  await comeBack(page, () => page.evaluate(() => {
    history.replaceState(null, '', '/tasks');
    const data = (window as any).__deftTestData;
    data.failing = ['GET /api/projects'];
    data.tasks = data.tasks.map((row: any) => ({ ...row, title: `${row.title}, again` }));
  }));
  await answer(page);
  await card(page, 't4').getByText('Saddle stitch and trim, again').waitFor();
  assert.equal(await page.evaluate(() => location.search), '');
});

test('a read still running for a project that is gone is thrown away and not remembered', async (t) => {
  const { page } = await open(t, { projects: [PROJECT, BEACON], tasks: [...TASKS, HALL] });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  await page.evaluate(() => (window as any).__deftTasks(null));
  await hold(page, 'GET /api/projects/p1/tasks');
  await page.evaluate(() => {
    const w = window as any;
    w.__deftTestData.projects = w.__deftTestData.projects.slice(1);
    w.__deftTasks(true);
  });
  await page.getByText(NOT_HERE).first().waitFor();
  await letGo(page);
  await page.waitForTimeout(200);
  assert.equal(await page.locator('[data-task-card]').count(), 0);
  assert.equal(await page.evaluate(() => (window as any).__deftKept('p1')), null);
});

test('My Tasks that is refused is cleared and forgotten', async (t) => {
  for (const status of [403, 404]) {
    const { page } = await open(t, { at: '/tasks?view=my', tasks: TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' })) });
    await card(page, 't4').waitFor();
    await comeBack(page, () => page.evaluate((code: number) => {
      (window as any).__deftTestData.refused = { 'GET /api/tasks/my': { status: code, body: { error: 'Not found' } } };
    }, status));
    assert.equal(await card(page, 't4').count(), 1);
    await answer(page);
    await card(page, 't4').waitFor({ state: 'detached' });
    await page.getByText('Tasks could not load').first().waitFor();
    await comeBack(page);
    assert.equal(await page.locator('[data-task-card]').count(), 0, String(status));
  }
});

test('a member made guest: the open board and the projects are read again, and nothing read before is remembered', async (t) => {
  const { page } = await open(t, { projects: [PROJECT, BEACON] });
  await card(page, 't3').waitFor();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const w = window as any;
    w.__deftTestData.projects = w.__deftTestData.projects.slice(0, 1);
    w.__deftTestData.tasks = w.__deftTestData.tasks.filter((row: any) => row.id !== 't3');
    w.__deftForgetBoards();
  });
  // A change here before the new answer must not bring the old board back into memory.
  await changed(page, 't4', null, 'task:deleted');
  await card(page, 't4').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => (window as any).__deftKept('p1')), null);
  await card(page, 't3').waitFor({ state: 'detached' });
  await page.waitForFunction(() => (window as any).__deftKept('p1')?.length === 1);
  await page.getByRole('heading', { level: 1 }).getByRole('button', { name: PROJECT.name }).click();
  await page.getByRole('dialog', { name: 'Choose a project' }).waitFor();
  assert.equal(await page.getByRole('dialog', { name: 'Choose a project' }).getByRole('button', { name: 'Beacon' }).count(), 0);
});

test('a board read in one session is neither shown nor kept in the next', async (t) => {
  const { page } = await open(t);
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  await hold(page, 'GET /api/projects/p1/tasks');
  await page.evaluate(() => (window as any).__deftSession('next-session'));
  await page.getByRole('status', { name: 'Loading tasks' }).waitFor();
  assert.equal(await page.locator('[data-task-card]').count(), 0);
  assert.equal(await page.evaluate(() => (window as any).__deftKept('p1')), null);
  await letGo(page);
  await card(page, 't4').waitFor();
  assert.equal(await page.evaluate(() => (window as any).__deftKept('p1').length), 3);
});

test('the table reads its page for its own project only, soon after one change and then at most every two seconds', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=table', projects: [PROJECT, BEACON] });
  await page.getByText('Saddle stitch and trim').first().waitFor();
  await page.waitForTimeout(300);
  const before = await sent(page, 'GET', '/api/tasks/table');
  const say = (payload: unknown, event = 'task:updated') => page.evaluate(([name, body]: any[]) => { (window as any).__deftDeliver(name, body); }, [event, payload]);
  await say({ id: 'b1', project_id: 'p2', changed_fields: ['title', 'assignee_id'] });
  await say({ task_ids: ['b1'], project_id: 'p2', changed_fields: ['status'] }, 'task:bulk_updated');
  await say({ id: 't4', project_id: 'p1', changed_fields: ['sort_order'] });
  await page.waitForTimeout(2300);
  assert.equal(await sent(page, 'GET', '/api/tasks/table'), before);
  for (let n = 0; n < 8; n += 1) {
    await say({ id: 't4', project_id: 'p1', changed_fields: ['title'] });
    await page.waitForTimeout(400);
    if (n === 0) assert.equal(await sent(page, 'GET', '/api/tasks/table'), before + 1, 'the first change is read at once');
  }
  assert.equal(await sent(page, 'GET', '/api/tasks/table'), before + 2);
  await page.waitForTimeout(1300);
  assert.equal(await sent(page, 'GET', '/api/tasks/table'), before + 3);
});

test('My Tasks reads a task it does not show only when it changed hands or parent, or is new', async (t) => {
  const { page } = await open(t, { at: '/tasks?view=my', tasks: TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' })) });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  const before = (await boardReads(page)).length;
  const say = (id: string, fields?: string[], event = 'task:updated') => page.evaluate(([name, body]: any[]) => { (window as any).__deftDeliver(name, body); }, [event, { id, project_id: 'p1', changed_fields: fields }]);
  await say('t90', ['status', 'title']);
  await page.waitForTimeout(1200);
  assert.deepEqual(await boardReads(page, before), []);
  for (const [n, [id, fields, event, read]] of ([['t90', ['assignee_id'], 'task:updated', 't90'], ['t4', ['status'], 'task:updated', 't4'], ['t91', undefined, 'task:created', 't91'], ['t90', ['parent_task_id'], 'task:updated', 'all']] as Array<[string, string[] | undefined, string, string]>).entries()) {
    await say(id, fields, event);
    await page.waitForTimeout(1200);
    assert.equal((await boardReads(page, before))[n], read);
  }
});

/** Drags one card onto another. */
const dropOn = async (page: any, id: string, onto: string) => {
  const moving = card(page, id);
  await moving.hover();
  const [own, grip, target] = [await box(moving), await box(moving.getByLabel('Drag to move task')), await box(card(page, onto))];
  const [dx, dy] = [grip.x + grip.width / 2 - own.x, grip.y + grip.height / 2 - own.y];
  await page.mouse.move(own.x + dx, own.y + dy);
  await page.mouse.down();
  await page.mouse.move(own.x + dx + 20, own.y + dy + 10, { steps: 4 });
  await page.mouse.move(target.x + dx, target.y + dy, { steps: 12 });
  await page.mouse.move(target.x + dx, target.y + dy - 2, { steps: 2 });
  await page.mouse.up();
};
/** From here, how often the card stands in that column. */
const watchColumn = (page: any, id: string, name: string) => page.evaluate(([task, col]: string[]) => {
  const w = window as any;
  w.__seenThere = 0;
  new MutationObserver(() => { if (document.querySelector(`[data-column="${col}"] [data-task-card="${task}"]`)) w.__seenThere += 1; }).observe(document.getElementById('root')!, { subtree: true, childList: true });
}, [id, name]);

test('while a move is on its way no read puts the card back, and its task is read again afterwards', async (t) => {
  for (const whole of [false, true]) {
    const { page } = await open(t, { keeps: true });
    await card(page, 't4').waitFor();
    await page.waitForTimeout(300);
    const before = (await boardReads(page)).length;
    await hold(page, 'PATCH /api/tasks/t4');
    await dropOn(page, 't4', 't3');
    await column(page, 'in_progress').locator('[data-task-card="t4"]').waitFor();
    await watchColumn(page, 't4', 'todo');
    // Somebody else's change of the same task and of another one: the answer still has the old place of the first.
    if (whole) await page.evaluate(() => { const say = (window as any).__deftDeliver; say('disconnect'); say('connect'); });
    else await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4', project_id: 'p1' }));
    await changed(page, 't7', { title: 'Read beside it' });
    if (whole) await page.evaluate(() => (window as any).__deftDeliver('presence:init', []));
    await card(page, 't7').getByText('Read beside it').waitFor();
    assert.equal(await column(page, 'in_progress').locator('[data-task-card="t4"]').count(), 1);
    assert.deepEqual(await boardReads(page, before), [whole ? 'all' : 't4,t7']);
    await page.evaluate(() => { const data = (window as any).__deftTestData; data.tasks.find((row: any) => row.id === 't4').title = 'Named by somebody else'; });
    await letGo(page);
    await column(page, 'in_progress').getByText('Named by somebody else').waitFor();
    await page.waitForTimeout(1200);
    assert.deepEqual(await boardReads(page, before), [whole ? 'all' : 't4,t7', 't4']);
    assert.equal(await page.evaluate(() => (window as any).__seenThere), 0);
  }
});

test('two quick drags of one card are two changes, one after the other, and it stays where the second put it', async (t) => {
  const { page } = await open(t, { keeps: true });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  await hold(page, 'PATCH /api/tasks/t4');
  await dropOn(page, 't4', 't3');
  await column(page, 'in_progress').locator('[data-task-card="t4"]').waitFor();
  await dropOn(page, 't4', 't7');
  await column(page, 'in_review').locator('[data-task-card="t4"]').waitFor();
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1, 'the second waits for the first');
  await watchColumn(page, 't4', 'in_progress');
  await letGo(page);
  await page.waitForFunction(() => (window as any).__deftApiCalls.filter((c: any) => c.method === 'PATCH').length === 2);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').status), 'in_review');
  assert.equal(await column(page, 'in_review').locator('[data-task-card="t4"]').count(), 1);
  assert.equal(await page.evaluate(() => (window as any).__seenThere), 0);
  assert.equal(await page.getByText('This task changed elsewhere').count(), 0);
});

test('a task whose time on the server went back is still shown as it is now', async (t) => {
  const { page } = await open(t);
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const w = window as any;
    w.__deftTestData.tasks = w.__deftTestData.tasks.map((row: any) => (row.id === 't4' ? { ...row, title: 'After the clock was set back', updated_at: '2026-11-30T09:00:00.000Z' } : row));
    w.__deftDeliver('task:updated', { id: 't4', project_id: 'p1' });
  });
  await card(page, 't4').getByText('After the clock was set back').waitFor();
});

/** The next read for which `match` holds is answered at once and arrives when the test says so. */
const lateRead = (page: any, match: string) => page.evaluate((words: string) => {
  const w = window as any;
  const server = w.__deftApiOverride;
  w.__late = undefined;
  w.__deftApiOverride = (method: string, bare: string, full: string) => {
    const now = server(method, bare, full);
    if (method !== 'GET' || !full.startsWith('/api/projects/p1/tasks?') || !new RegExp(words).test(full)) return now;
    return new Promise((resolve) => { w.__late = () => { w.__deftApiOverride = server; resolve(now); }; });
  };
}, match);

test('a task deleted while the whole board, or one new task, is read does not come back', async (t) => {
  const { page } = await open(t, { answers: { 'POST /api/tasks/t3/duplicate': { id: 't60' } } });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  await lateRead(page, 'description$');
  await page.evaluate(() => { const say = (window as any).__deftDeliver; say('disconnect'); say('connect'); say('presence:init', []); });
  await page.waitForFunction(() => (window as any).__late);
  await changed(page, 't7', { title: 'Came with the whole board' });
  await changed(page, 't4', null, 'task:deleted');
  await card(page, 't4').waitFor({ state: 'detached' });
  await page.evaluate(() => (window as any).__late());
  await card(page, 't7').getByText('Came with the whole board').waitFor();
  assert.equal(await card(page, 't4').count(), 0, 'after the whole board');

  await page.evaluate(() => { const data = (window as any).__deftTestData; data.tasks = [...data.tasks, { ...data.tasks[0], id: 't60', number: 60, title: 'A copy' }]; });
  await lateRead(page, 'ids=t60');
  await card(page, 't3').hover();
  await card(page, 't3').getByRole('button', { name: /actions|more|menu/i }).first().click();
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await page.waitForFunction(() => (window as any).__late);
  await changed(page, 't60', null, 'task:deleted');
  await page.evaluate(() => (window as any).__late());
  await page.waitForTimeout(300);
  assert.equal(await card(page, 't60').count(), 0, 'after the read of one task');
});

test('a board opened first without a connection is read again once there is one, and only then', async (t) => {
  const { page } = await open(t, { offline: true });
  await card(page, 't4').waitFor();
  await page.evaluate(() => { const data = (window as any).__deftTestData; data.tasks = data.tasks.map((row: any) => (row.id === 't4' ? { ...row, title: 'Changed before the connection' } : row)); });
  await page.evaluate(() => { const say = (window as any).__deftDeliver; say('connect'); say('presence:init', []); });
  await card(page, 't4').getByText('Changed before the connection').waitFor();
});

test('no row of the board keeps a description, whoever changed the task', async (t) => {
  const { page } = await open(t, { keeps: true, at: '/tasks?project=p1&view=board&task=FEST-4' });
  const status = panelOf(page).getByRole('group', { name: 'Status', exact: true }).getByRole('button');
  await status.click();
  await page.getByRole('dialog', { name: 'Status' }).getByRole('button', { name: 'In Progress' }).click();
  await column(page, 'in_progress').locator('[data-task-card="t4"]').waitFor();
  const kept = () => page.evaluate(() => (window as any).__deftKept('p1').filter((row: any) => 'description' in row).map((row: any) => row.id));
  assert.deepEqual(await kept(), [], 'changed in the open task');
  await panelOf(page).getByRole('button', { name: /^Close/ }).first().click();
  await panelOf(page).waitFor({ state: 'detached' });
  await dropOn(page, 't4', 't7');
  await column(page, 'in_review').locator('[data-task-card="t4"]').waitFor();
  await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').status === 'in_review');
  await page.waitForTimeout(100);
  assert.deepEqual(await kept(), [], 'moved on the board');
});

test('an open task that the person may no longer see closes and says so; a half-written comment is kept', async (t) => {
  // Told of the task itself, or only of a list that no longer holds it.
  const told: Array<[string, unknown]> = [['task:updated', { id: 't4' }], ['task:bulk_updated', { task_ids: ['t4'], project_id: 'p1' }]];
  for (const [event, payload] of told) for (const status of [403, 404]) for (const writing of [false, true]) {
    const { page, errors } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4' });
    await heading(page, 'Saddle stitch and trim').waitFor();
    await page.locator('[data-task-card="t4"]').first().waitFor();
    if (writing) {
      await panelOf(page).getByRole('tab', { name: /^Comments/ }).click();
      await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).click();
      await page.keyboard.type('Half a thought');
    }
    await page.evaluate(([name, body, code]: any[]) => {
      const data = (window as any).__deftTestData;
      data.refused = { 'GET /api/tasks/t4': { status: code, body: { error: 'Task not found' } } };
      data.tasks = data.tasks.filter((row: any) => row.id !== 't4');
      (window as any).__deftDeliver(name, body);
    }, [event, payload, status]);
    if (writing) {
      await panelOf(page).getByText('This task is no longer available').waitFor();
      assert.equal((await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).textContent()).trim(), 'Half a thought');
      assert.equal(await heading(page, 'Saddle stitch and trim').count(), 0);
    } else {
      await page.getByText('FEST-4 is no longer available.').waitFor();
      await panelOf(page).waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get('task')), null);
    }
    assert.deepEqual(errors, []);
  }
});

const refuseTask = (page: any) => page.evaluate(() => {
  const gone = { status: 404, body: { error: 'Task not found' } };
  (window as any).__deftTestData.refused = { 'GET /api/tasks/t4': gone, 'PATCH /api/tasks/t4': gone };
  (window as any).__deftDeliver('task:updated', { id: 't4' });
});

test('a task that went away is not brought back by an answer that was slower, only by opening it again', async (t) => {
  for (const slow of ['a read', 'a change']) {
    const { page, errors } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4' });
    const panel = panelOf(page);
    await panel.getByRole('tab', { name: /^Comments/ }).click();
    await panel.getByRole('textbox', { name: 'Add a comment' }).click();
    await page.keyboard.type('Half a thought');
    await hold(page, slow === 'a read' ? 'GET /api/tasks/t4' : 'PATCH /api/tasks/t4');
    if (slow === 'a read') await page.evaluate(() => { (window as any).__deftDeliver('task:updated', { id: 't4' }); });
    else {
      await panel.getByRole('group', { name: 'Status', exact: true }).getByRole('button').click();
      await page.getByRole('dialog', { name: 'Status' }).getByRole('button', { name: 'In Progress' }).click();
      await page.waitForFunction(() => (window as any).__deftLastPatch?.status === 'in_progress');
    }
    // The first one waits. What is asked from here on is answered at once.
    await page.evaluate(() => { (window as any).__deftHold = undefined; });
    await refuseTask(page);
    await panel.getByText('This task is no longer available').waitFor();
    // The older one arrives, with the task in it; and a newer event asks for nothing more.
    await works(page);
    await letGo(page);
    const reads = await sent(page, 'GET', '/api/tasks/t4');
    await page.evaluate(() => { (window as any).__deftDeliver('task:updated', { id: 't4' }); });
    await page.waitForTimeout(400);
    assert.equal(await sent(page, 'GET', '/api/tasks/t4'), reads, slow);
    assert.equal(await heading(page, 'Saddle stitch and trim').count(), 0, slow);
    assert.equal(await panel.getByText('This task is no longer available').count(), 1, slow);
    await panel.getByRole('button', { name: 'Retry' }).click();
    await heading(page, 'Saddle stitch and trim').waitFor();
    assert.equal((await panel.getByRole('textbox', { name: 'Add a comment' }).textContent()).trim(), 'Half a thought', slow);
    assert.deepEqual(errors, []);
  }
});

test('a change that answers after the task closed or was opened again changes nothing', async (t) => {
  for (const since of ['closed', 'opened again']) {
    const { page, errors } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4' });
    const panel = panelOf(page);
    const status = panel.getByRole('group', { name: 'Status', exact: true }).getByRole('button');
    await heading(page, 'Saddle stitch and trim').waitFor();
    if (since === 'opened again') {
      await panel.getByRole('tab', { name: /^Comments/ }).click();
      await panel.getByRole('textbox', { name: 'Add a comment' }).click();
      await page.keyboard.type('Half a thought');
    }
    await hold(page, 'PATCH /api/tasks/t4');
    await status.click();
    await page.getByRole('dialog', { name: 'Status' }).getByRole('button', { name: 'In Progress' }).click();
    await page.waitForFunction(() => (window as any).__deftLastPatch?.status === 'in_progress');
    await page.evaluate(() => { (window as any).__deftHold = undefined; });
    await refuseTask(page);
    if (since === 'closed') await panel.waitFor({ state: 'detached' });
    else await panel.getByText('This task is no longer available').waitFor();
    await works(page);
    if (since === 'opened again') {
      await panel.getByRole('button', { name: 'Retry' }).click();
      await heading(page, 'Saddle stitch and trim').waitFor();
    }
    // A panel that opened for a moment would read the task again.
    const reads = await sent(page, 'GET', '/api/tasks/t4');
    await letGo(page);
    await page.waitForTimeout(400);
    assert.equal(await sent(page, 'GET', '/api/tasks/t4'), reads, since);
    assert.equal(await panel.count(), since === 'closed' ? 0 : 1);
    if (since === 'opened again') assert.match(await status.textContent(), /To Do/);
    assert.deepEqual(errors, []);
  }
});

test('on a phone held sideways the notice, Retry and two long drafts are all in reach below Close', async (t) => {
  // The description is not saved, so it is still a draft when the task goes away.
  const { page } = await open(t, { width: 740, at: '/tasks?project=p1&view=board&task=FEST-4', failing: ['PATCH /api/tasks/t4'] });
  const panel = panelOf(page);
  const long = 'The cover goes on the heavier stock and the inside pages on the lighter one. '.repeat(30);
  const write = async (name: string, end: string) => {
    await panel.getByRole('textbox', { name }).click();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText(long);
    await page.keyboard.press('Enter');
    await page.keyboard.type(end);
  };
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  await write('Add a comment', 'End of the comment');
  await panel.getByRole('tab', { name: /^Description/ }).click();
  await write('Task description', 'End of the description');
  await refuseTask(page);
  await panel.getByText('This task is no longer available').waitFor();
  await page.setViewportSize({ width: 740, height: 360 });
  const close = await box(panel.getByRole('button', { name: 'Close task' }));
  await page.mouse.move(370, 200);
  // Down to the end and up again, with the wheel alone.
  for (const [part, step] of [[panel.getByText('End of the description'), 120], [panel.getByText('End of the comment'), 120], [panel.getByRole('button', { name: 'Retry' }), -120], [panel.getByText('This task is no longer available'), -120]] as const) {
    const inReach = () => part.evaluate((el: Element) => { const r = el.getBoundingClientRect(); return r.top >= 52 && r.bottom <= innerHeight && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); });
    let reached = await inReach();
    for (let turn = 0; turn < 60 && !reached; turn += 1) {
      await page.mouse.wheel(0, step);
      await page.waitForTimeout(50);
      reached = await inReach();
    }
    assert.ok(reached, await part.textContent());
  }
  assert.deepEqual(await box(panel.getByRole('button', { name: 'Close task' })), close, 'Close stays where it is');
});

test('a description that is being written when the task goes away stays to be copied, and nothing else of the task', async (t) => {
  const assigned = { ...task(4, 'Saddle stitch and trim', 'todo'), assignee_id: 'u-mei', assignee_name: 'Mei Lin Zhang', assignee: { id: 'u-mei', name: 'Mei Lin Zhang', avatar_url: null } };
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', tasks: [assigned, TASKS[1]], answers: {
    'GET /api/tasks/t4/comments': [{ id: 'c1', content: '<p>The proof is in the post</p>', user_id: 'u-mei', user_name: 'Mei Lin Zhang', user_avatar: null, user_kind: 'human', created_at: '2026-12-01T10:00:00.000Z' }],
  } });
  const panel = panelOf(page);
  await heading(page, 'Saddle stitch and trim').waitFor();
  await panel.getByText('Mei Lin Zhang').first().waitFor();
  const writing = panel.getByRole('textbox', { name: 'Task description' });
  await writing.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' Bring two samples.');
  await refuseTask(page);
  const words = panel.getByRole('group', { name: 'Your description, not saved' });
  const only = async (title: string) => {
    await panel.getByText(title).waitFor();
    assert.match(await words.textContent(), /Bring two samples\./);
    for (const part of ['Saddle stitch and trim', 'FEST-4', 'Mei Lin Zhang', 'The proof is in the post']) assert.equal(await panel.getByText(part).count(), 0, part);
  };
  await only('This task is no longer available');
  // The read was refused before the debounce expired. Nothing else should be sent.
  await page.waitForTimeout(950);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  await only('This task is no longer available');
  // Without a connection nobody knows whether the task is there.
  await page.evaluate(() => { (window as any).__deftTestData.refused = { 'GET /api/tasks/t4': 'network-error' }; });
  await panel.getByRole('button', { name: 'Retry' }).click();
  await only('This task could not load');
  await works(page);
  await panel.getByRole('button', { name: 'Retry' }).click();
  await heading(page, 'Saddle stitch and trim').waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="Task description"]')?.textContent?.includes('Bring two samples.'));
  assert.deepEqual(errors, []);
});

test('the first project of a workspace, made in the side menu, opens', async (t) => {
  const { page } = await open(t, { at: '/tasks', projects: [], projectsLater: [PROJECT] });
  const none = page.getByText('Create a project to start tracking work');
  await none.waitFor();
  await goTo(page, '/tasks?project=p1');
  await page.locator('[data-task-card="t4"]').first().waitFor();
  assert.equal(await none.count(), 0);
  assert.equal(await sent(page, 'GET', '/api/projects'), 2);
});

test('a comment that fails after another task was opened, or the task was closed, says so', async (t) => {
  for (const leave of ['another', 'closed']) {
    const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4', refused: { 'POST /api/tasks/t4/comments': { status: 500, body: { error: 'Unavailable' } } } });
    await panelOf(page).getByRole('tab', { name: /^Comments/ }).click();
    await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).click();
    await page.keyboard.type('Use the coated stock');
    await hold(page, 'POST /api/tasks/t4/comments');
    await panelOf(page).getByRole('button', { name: 'Comment', exact: true }).click();
    if (leave === 'another') {
      await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
      await heading(page, 'Print run on Press 2').waitFor();
    } else {
      await panelOf(page).getByRole('button', { name: 'Close task' }).click();
      await panelOf(page).waitFor({ state: 'detached' });
    }
    await letGo(page);
    await page.getByText('Your comment on FEST-4 was not saved.').waitFor();
    assert.equal(await page.getByText(NOT_SAVED).count(), 0);
  }
});

const COMMENT_GONE = 'Your comment was not saved. This task was deleted, or is no longer open to you. What you wrote is still here to copy.';

test('a comment on a task that is not there any more says so, offers no other try, and its words stay to be copied', async (t) => {
  for (const first of ['the answer', 'an event']) {
    const { page, errors } = await open(t, { at: AT_T4 });
    await panelOf(page).getByRole('tab', { name: /^Comments/ }).click();
    const words = panelOf(page).getByRole('textbox', { name: 'Add a comment' });
    await words.click();
    await page.keyboard.type('Use the coated stock');
    await page.evaluate(() => { (window as any).__deftTestData.refused = { 'POST /api/tasks/t4/comments': { status: 404, body: { error: 'Task not found', code: 'NOT_FOUND' } } }; });
    await hold(page, 'POST /api/tasks/t4/comments');
    await panelOf(page).getByRole('button', { name: 'Comment', exact: true }).click();
    if (first === 'an event') {
      await page.evaluate(() => {
        (window as any).__deftTestData.refused['GET /api/tasks/t4'] = { status: 404, body: { error: 'Task not found' } };
        (window as any).__deftDeliver('task:updated', { id: 't4' });
      });
      await panelOf(page).getByText('This task is no longer available').waitFor();
      assert.equal(await panelOf(page).getByText(COMMENT_GONE).count(), 0);
    }
    await letGo(page);
    const said = panelOf(page).getByRole('alert').filter({ hasText: COMMENT_GONE });
    await said.waitFor();
    assert.equal(await said.getByRole('button').count(), 0);
    assert.equal((await words.textContent()).trim(), 'Use the coated stock', first);
    assert.equal(await page.getByText(NOT_SAVED).count(), 0);
    // It opens again, as after a mistake that somebody undid: nothing is left of the message.
    await works(page);
    await panelOf(page).getByRole('button', { name: 'Retry' }).click();
    await heading(page, 'Saddle stitch and trim').waitFor();
    assert.equal(await said.count(), 0);
    assert.equal((await words.textContent()).trim(), 'Use the coated stock', first);
    assert.deepEqual(errors, []);
  }
});

test('a comment that is refused after its task was closed, because the task is not there any more, can be copied, only by the person who wrote it', async (t) => {
  for (const person of ['u-priya', 'u-mira']) {
    const { page } = await open(t, { at: AT_T4, refused: { 'POST /api/tasks/t4/comments': { status: 404, body: { error: 'Task not found', code: 'NOT_FOUND' } } } });
    await page.evaluate("Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.__copied = text; } } })");
    await panelOf(page).getByRole('tab', { name: /^Comments/ }).click();
    await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).click();
    await page.keyboard.type('Use the coated stock');
    await hold(page, 'POST /api/tasks/t4/comments');
    await panelOf(page).getByRole('button', { name: 'Comment', exact: true }).click();
    await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    await panelOf(page).waitFor({ state: 'detached' });
    await storeToken(page, person);
    await letGo(page);
    if (person === 'u-priya') {
      await messages(page).getByText('Your comment on FEST-4 was not saved. This task was deleted, or is no longer open to you.').waitFor();
      await messages(page).getByRole('button', { name: 'Copy your comment' }).click();
      await page.waitForFunction(() => (window as any).__copied === 'Use the coated stock');
    } else {
      await page.waitForTimeout(300);
      assert.equal(await page.locator('[data-toast]').count(), 0);
    }
  }
});

test('a comment that is refused after its writer signed out says nothing of the task', async (t) => {
  const { page } = await open(t, { at: AT_T4, refused: { 'POST /api/tasks/t4/comments': { status: 404, body: { error: 'Task not found', code: 'NOT_FOUND' } } } });
  await panelOf(page).getByRole('tab', { name: /^Comments/ }).click();
  await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).click();
  await page.keyboard.type('Use the coated stock');
  await hold(page, 'POST /api/tasks/t4/comments');
  await panelOf(page).getByRole('button', { name: 'Comment', exact: true }).click();
  await page.evaluate(() => { localStorage.removeItem('deft-access-token'); });
  await letGo(page);
  await page.waitForTimeout(300);
  assert.equal(await page.getByText('no longer').count(), 0);
});

test('a subtask opens from its parent and by a link, and stays open with a half-written comment when the list is read again', async (t) => {
  const child = { ...task(9, 'Fold the cover', 'todo'), parent_task_id: 't4' };
  const parent = { ...task(4, 'Saddle stitch and trim', 'todo'), subtasks: [child] };
  for (const at of ['/tasks?project=p1&view=board&task=FEST-4', '/tasks?project=p1&view=board&task=FEST-9', '/tasks?view=board&task=FEST-9']) {
    const { page, errors } = await open(t, { at, tasks: [parent, TASKS[1]], unlisted: [child] });
    if (at.endsWith('FEST-4')) {
      await panelOf(page).getByRole('tab', { name: /^Subtasks/ }).click();
      await panelOf(page).getByRole('button', { name: 'Fold the cover', exact: true }).click();
    }
    await heading(page, 'Fold the cover').waitFor();
    await page.waitForFunction(() => new URLSearchParams(location.search).get('task') === 'FEST-9');
    await page.locator('[data-task-card="t3"]').first().waitFor();
    await panelOf(page).getByRole('tab', { name: /^Comments/ }).click();
    await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).click();
    await page.keyboard.type('Half a thought');
    // The very box that is being written in: a panel that closed and opened again would have another one.
    await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).evaluate((el: any) => { el.__written = true; });
    // Looking the task up again takes a while, as it does over a network.
    await hold(page, 'GET /api/tasks/search');
    await changed(page, 't50', { title: 'Pack the boxes', number: 50, sort_order: 50 }, 'task:created');
    await card(page, 't50').getByText('Pack the boxes').waitFor();
    await page.waitForTimeout(150);
    assert.equal(await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).evaluate((el: any) => el.__written), true);
    assert.match(await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).textContent(), /Half a thought/);
    assert.equal(await heading(page, 'Fold the cover').count(), 1);
    assert.equal(await page.getByText(NOT_HERE).count(), 0);
    assert.deepEqual(errors, []);
  }
});

test('a task of another project opens from a dependency, and its project with it', async (t) => {
  const beacon = { ...PROJECT, id: 'p2', name: 'Beacon', prefix: 'BCN' };
  const other = { ...task(1, 'Book the hall', 'todo'), id: 'b1', project_id: 'p2', project_prefix: 'BCN', project_name: 'Beacon', parent_task_id: 'b0' };
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4#dependencies', projects: [PROJECT, beacon], unlisted: [other], answers: {
    'GET /api/tasks/t4/dependencies': { blocks: [], relates_to: [], blocked_by: [{ relationship_id: 'd1', task_id: 'b1', number: 1, title: 'Book the hall', status: 'todo', priority: 'p2', assignee_name: null, project_prefix: 'BCN' }] },
  } });
  await panelOf(page).getByRole('button', { name: /Book the hall/ }).first().click();
  await heading(page, 'Book the hall').waitFor();
  await page.waitForFunction(() => new URLSearchParams(location.search).get('project') === 'p2');
  await page.getByRole('heading', { level: 1 }).getByText('Beacon').waitFor();
  assert.equal(await heading(page, 'Book the hall').count(), 1);
  assert.equal(await page.getByText(NOT_HERE).count(), 0);
});

test('a project made a moment ago opens: the projects are read once more before anything is said', async (t) => {
  const beacon = { ...PROJECT, id: 'p2', name: 'Beacon', prefix: 'BCN' };
  const { page } = await open(t, { at: '/tasks?project=p2&view=board', projectsLater: [PROJECT, beacon] });
  await page.getByRole('heading', { level: 1 }).getByText('Beacon').waitFor();
  await column(page, 'todo').waitFor();
  assert.equal(await page.evaluate(() => (window as any).__deftTestData.saidBefore), false);
  assert.equal(await page.getByText(NOT_HERE).count(), 0);
  assert.equal(await sent(page, 'GET', '/api/projects'), 2);

  // That second read fails: it says so, and Retry reads again.
  const failed = (await open(t, { at: '/tasks?project=p2&view=board', projectsLater: null })).page;
  await failed.getByText('The project in this link could not load').waitFor();
  assert.equal(await failed.getByText(NOT_HERE).count(), 0);
  await failed.evaluate((projects: unknown[]) => { (window as any).__deftTestData.projectsLater = projects; }, [PROJECT, beacon]);
  await failed.getByRole('button', { name: 'Retry' }).click();
  await failed.getByRole('heading', { level: 1 }).getByText('Beacon').waitFor();
});

test('a drop on a card in another column is one change, and one that fails puts both back', async (t) => {
  const { page } = await open(t, {});
  const drop = async () => {
    const card = page.locator('[data-task-card="t4"]').first();
    await card.hover();
    const [own, grip, target] = [await box(card), await box(card.getByLabel('Drag to move task')), await box(page.locator('[data-task-card="t3"]').first())];
    const [dx, dy] = [grip.x + grip.width / 2 - own.x, grip.y + grip.height / 2 - own.y];
    await page.mouse.move(own.x + dx, own.y + dy);
    await page.mouse.down();
    await page.mouse.move(own.x + dx + 20, own.y + dy + 10, { steps: 4 });
    await page.mouse.move(target.x + dx, target.y + dy, { steps: 12 });
    await page.mouse.move(target.x + dx, target.y + dy - 2, { steps: 2 });
    await page.mouse.up();
  };
  await page.locator('[data-task-card="t4"]').first().waitFor();
  await page.evaluate(() => { (window as any).__deftTestData.refused = { 'PATCH /api/tasks/t4': { status: 500, body: { error: 'Unavailable' } } }; });
  await drop();
  await page.getByText('Update failed. Your previous value was restored.').waitFor();
  assert.equal(await column(page, 'todo').locator('[data-task-card="t4"]').count(), 1);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
  await works(page);
  await page.waitForTimeout(150);
  await drop();
  await column(page, 'in_progress').locator('[data-task-card="t4"]').waitFor();
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 2);
  const [{ status, sort_order: place }, expected] = await page.evaluate(() => [(window as any).__deftLastPatch, (window as any).__deftLastExpected]);
  // The one that failed may have arrived after all.
  assert.deepEqual([status, typeof place, expected], ['in_progress', 'number', { status: ['todo', 'in_progress'] }]);
  assert.ok(place < 3, 'it stands before the card it was dropped on');
});

test('a card goes to the column under the pointer: empty, short or tall, at any height, and beside it', async (t) => {
  const tall = Array.from({ length: 12 }, (_, i) => task(20 + i, `Finished job ${i + 1}`, 'done'));
  for (const width of [1440, 820]) {
    const { page, errors } = await open(t, { width, keeps: true, tasks: [{ ...task(4, 'Saddle stitch and trim', 'todo'), recurrence: 'weekly' }, task(3, 'Print run on Press 2', 'in_progress'), ...tall] });
    const statuses = () => page.evaluate(() => (window as any).__deftTestData.patches ?? []);
    await page.evaluate(() => {
      const w = window as any; const before = w.__deftApiOverride; w.__deftTestData.patches = [];
      w.__deftApiOverride = (method: string, path: string, full: string) => { if (method === 'PATCH' && path === '/api/tasks/t4') w.__deftTestData.patches.push(w.__deftLastPatch.status ?? null); return before(method, path, full); };
    });
    const dropped: Array<string | null> = [];
    // In review is empty and stands between a short column and a tall one.
    for (const [to, height, beside] of [['in_review', 0.03, 0], ['in_progress', 0.9, 0], ['in_review', 0.5, 0], ['done', 0.5, 0], ['in_review', 0.95, 0], ['in_progress', 0.1, 0], ['in_review', 0.5, -4]] as const) {
      await column(page, to).scrollIntoViewIfNeeded();
      const card = page.locator('[data-task-card="t4"]').first();
      await card.scrollIntoViewIfNeeded();
      await card.hover();
      const grip = await box(card.getByLabel('Drag to move task'));
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(grip.x + 20, grip.y + 20, { steps: 3 });
      const target = await box(column(page, to));
      const [x, y] = [beside ? target.x + beside : target.x + target.width * 0.5, target.y + target.height * height];
      await page.mouse.move(x, y, { steps: 10 });
      // A board wider than the screen scrolls under a card held near its edge. What counts is what is there at the end.
      const scrolled = () => column(page, to).evaluate((el: Element) => el.parentElement!.scrollLeft);
      for (let before = -1, i = 0; i < 40 && before !== (before = await scrolled()); i += 1) await page.waitForTimeout(100);
      const under = beside ? to : await page.evaluate(([left, top]: number[]) => document.elementsFromPoint(left, top).map((el) => el.closest('[data-column]')).find(Boolean)?.getAttribute('data-column'), [x, y]);
      const from = await page.evaluate(() => (window as any).__deftTestData.tasks.find((one: any) => one.id === 't4').status);
      await page.mouse.up();
      await page.waitForTimeout(150);
      if (width === 1440) assert.equal(under, to);
      if (under !== from) dropped.push(under);
      assert.deepEqual(await statuses(), dropped, `${width} px: a drop on ${under} at ${height * 100}% of its height`);
    }
    assert.deepEqual(errors, []);
  }
});

test('the row of statuses on a phone names the first open column of an empty board, and none when all are folded', async (t) => {
  for (const [folded, chosen] of [[[], 'Backlog, 0 tasks'], [['backlog', 'todo'], 'In Progress, 0 tasks'], [STATUSES, null]] as const) {
    const { page } = await open(t, { width: 390, tasks: [], folded: [...folded] });
    const row = page.getByRole('group', { name: 'Statuses' });
    await row.getByRole('button', { name: 'Backlog, 0 tasks' }).waitFor();
    if (chosen) await row.getByRole('button', { name: chosen, pressed: true }).waitFor();
    assert.equal(await row.getByRole('button', { pressed: true }).count(), chosen ? 1 : 0, folded.join());
  }
});

test('an assigned task in a narrow day beside an open task keeps a title to read', async (t) => {
  const now = new Date();
  const due = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-10`;
  const tasks = [20, 21].map((number) => ({ ...task(number, `Proofread part ${number}`, 'todo'), assignee_id: 'u-priya', assignee_name: 'Priya Shah', assignee_kind: 'human', due_date: due }));
  // 1090 px is the narrowest page with the task beside the list, 1216 px the page on a 1280 px screen with the menu folded.
  for (const width of [1090, 1216]) {
    const { page } = await open(t, { width, at: '/tasks?project=p1&view=calendar&task=FEST-20', tasks });
    await heading(page, 'Proofread part 20').waitFor();
    const chips = page.locator('[aria-roledescription="draggable"]');
    await chips.first().waitFor();
    const titles: number[] = await chips.evaluateAll((all: Element[]) => all.map((chip) => chip.querySelector('button > .truncate')!.getBoundingClientRect().width));
    assert.equal(titles.length, 2);
    assert.ok(titles.every((wide) => wide >= 45), `${width}: ${titles.join()}`);
    assert.equal(await page.getByRole('img', { name: 'Assigned to Priya Shah' }).count() > 0, true, 'who has it is still read');
  }
});

test('the open project is in view when a long list of projects opens', async (t) => {
  const projects = Array.from({ length: 40 }, (_, index) => ({ ...PROJECT, id: `p${index + 1}`, name: `Project ${index + 1}`, prefix: `P${index + 1}` }));
  const { page } = await open(t, { at: '/tasks?project=p40&view=board', projects });
  await page.getByRole('heading', { level: 1 }).getByRole('button', { name: 'Project 40' }).click();
  await page.getByRole('dialog', { name: 'Choose a project' }).waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent?.includes('Project 40') && document.activeElement.closest('[role="dialog"]'));
  const seen = await page.evaluate(() => { const item = document.activeElement!.getBoundingClientRect(); const list = document.activeElement!.closest('[role="dialog"]')!; const view = list.getBoundingClientRect(); return { scrolls: list.scrollHeight > list.clientHeight, inside: item.top >= view.top && item.bottom <= view.bottom }; });
  assert.deepEqual(seen, { scrolls: true, inside: true });
});

test('References shows no number while app records have another page', async (t) => {
  const link = (id: string) => ({ edge_id: `e-${id}`, resource_id: `module_record:${id}`, record_id: id, module_slug: 'crm', module_name: 'Customers', collection_key: 'people', collection_name: 'People', title: `Record ${id}`, url: `/apps/crm/${id}`, created_at: '2026-12-01T09:00:00.000Z' });
  const { page } = await open(t, { at: '/tasks?project=p1&view=board&task=FEST-4#references', records: {
    0: { links: [link('a')], total: 2, limit: 25, offset: 0, next_offset: 25 }, 25: { links: [link('b')], total: 2, limit: 25, offset: 25, next_offset: null },
  } });
  const panel = panelOf(page);
  const tab = panel.getByRole('tab', { name: /^References/ });
  const more = panel.getByRole('button', { name: /^Load more records/ });
  await more.waitFor();
  assert.doesNotMatch(await tab.textContent(), /\d/);
  await page.evaluate(() => { (window as any).__deftTestData.failing = ['GET /api/tasks/t4/module-records']; });
  await more.click();
  await panel.getByRole('alert').waitFor();
  assert.doesNotMatch(await tab.textContent(), /\d/);
  await works(page);
  await more.click();
  await panel.getByRole('heading', { name: '2 other references' }).waitFor();
  assert.match(await tab.textContent(), /2/);
});

test('on a touch tablet the slim buttons of app records take no tap from a record or from each other', async (t) => {
  const link = (id: string) => ({ edge_id: `e-${id}`, resource_id: `module_record:${id}`, record_id: id, module_slug: 'crm', module_name: 'Customers', collection_key: 'people', collection_name: 'People', title: `Record ${id}`, url: `/apps/crm/${id}`, created_at: '2026-12-01T09:00:00.000Z' });
  const at = '/tasks?project=p1&view=board&task=FEST-4#references';
  const listed = await open(t, { width: 820, height: 1024, touch: true, at, records: { 0: { links: [link('a')], total: 2, limit: 25, offset: 0, next_offset: 25 } } });
  const records = panelOf(listed.page).getByRole('region', { name: 'App records' });
  await records.getByRole('button', { name: /^Load more records/ }).waitFor();
  // Attach stands above the record, "Load more" below it: a tap on either edge of the record stays the record's.
  const whole = await records.getByRole('link', { name: /Record a/ }).evaluate((el: HTMLElement) => {
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return [r.top + 1, r.bottom - 1].map((y) => [0.1, 0.5, 0.95].every((across) => el.contains(document.elementFromPoint(r.left + r.width * across, y))));
  });
  assert.deepEqual(whole, [true, true], 'the top and the bottom edge of the record');

  const unread = await open(t, { width: 820, height: 1024, touch: true, at, failing: ['GET /api/tasks/t4/module-records'] });
  const alone = panelOf(unread.page).getByRole('region', { name: 'App records' });
  const pair = alone.getByRole('button', { name: 'Attach' }).or(alone.getByRole('button', { name: 'Try again' }));
  await alone.getByRole('button', { name: 'Try again' }).waitFor();
  assert.deepEqual(await tapFaults(pair), []);
});

test('Repeats opens its choices like the other fields, as a sheet on a phone', async (t) => {
  for (const width of [1190, 390]) {
    const { page } = await open(t, { width, at: '/tasks?project=p1&view=board&task=FEST-4' });
    const panel = panelOf(page);
    if (width === 390) await panel.getByRole('button', { name: 'More details' }).click();
    const repeats = panel.getByRole('group', { name: 'Repeats', exact: true }).getByRole('button');
    assert.equal((await repeats.textContent()).trim(), 'None');
    await repeats.click();
    const choices = page.getByRole('dialog', { name: 'Repeats' });
    await choices.getByRole('button', { name: 'None', pressed: true }).waitFor();
    await choices.getByRole('button', { name: 'Every 2 weeks' }).click();
    await page.waitForFunction(() => (window as any).__deftLastPatch?.recurrence === 'biweekly');
    await choices.waitFor({ state: 'detached' });
    await repeats.getByText('Every 2 weeks').waitFor();
  }
});

test('My Tasks marks each project with its own colour', async (t) => {
  const mine = { ...task(4, 'Saddle stitch and trim', 'todo'), assignee_id: 'u-priya', assignee_name: 'Priya Shah', project_color: null };
  const { page } = await open(t, { at: '/tasks?view=my', tasks: [mine] });
  const name = page.getByRole('region', { name: 'Harbor Lit Fest' }).getByRole('heading', { name: 'Harbor Lit Fest' });
  await name.waitFor();
  assert.equal(await name.evaluate((el: Element) => getComputedStyle(el.previousElementSibling!).backgroundColor), 'rgb(51, 102, 153)');
});

test('on a phone one status stays marked when a filter leaves the board empty', async (t) => {
  const { page } = await open(t, { width: 390 });
  const row = page.getByRole('group', { name: 'Statuses' });
  await row.getByRole('button', { name: 'In Progress, 1 task', pressed: true }).waitFor();
  await page.getByRole('button', { name: 'Priority', exact: true }).click();
  await page.getByRole('dialog', { name: 'Priority' }).getByRole('checkbox', { name: /^P3/ }).click();
  await page.keyboard.press('Escape');
  await row.getByRole('button', { name: 'In Progress, 0 tasks' }).waitFor();
  assert.equal(await row.getByRole('button', { pressed: true }).count(), 1);
});

test('on a phone the open task keeps the keyboard when another one opens in it', async (t) => {
  const child = { ...task(9, 'Fold the cover', 'todo'), parent_task_id: 't4' };
  const { page } = await open(t, { width: 390, at: '/tasks?project=p1&view=board&task=FEST-4', tasks: [{ ...task(4, 'Saddle stitch and trim', 'todo'), subtasks: [child] }], unlisted: [child] });
  await panelOf(page).getByRole('tab', { name: /^Subtasks/ }).click();
  await panelOf(page).getByRole('button', { name: 'Fold the cover', exact: true }).press('Enter');
  await heading(page, 'Fold the cover').waitFor();
  await page.waitForFunction(() => document.querySelector('section[aria-label="Task"]')?.contains(document.activeElement));
});

test('on a phone the view picker is a slim pill beside Assignee and Priority, and New task is slim too: each takes 44 by 44', async (t) => {
  const { page, errors } = await open(t, { width: 390 });
  const picker = page.getByRole('button', { name: /^Task view:/ });
  await picker.waitFor();
  for (const [name, button] of [['the view picker', picker], ['Assignee', page.getByRole('button', { name: /^Assignee/ })], ['Priority', page.getByRole('button', { name: /^Priority/ })], ['New task', page.getByRole('button', { name: /New task/ })]] as const) {
    assert.equal(Math.round((await box(button)).height), 32, name);
    assert.ok(await takes44(button), `${name} takes a tap over 44 by 44`);
  }
  const filtered = await open(t, { width: 390, at: '/tasks?project=p1&view=board&priority=p1' });
  const clear = filtered.page.getByRole('button', { name: 'Clear all' });
  await clear.waitFor();
  assert.equal(Math.round((await box(clear)).height), 32, 'Clear all');
  assert.ok(await takes44(clear), 'Clear all takes a tap over 44 by 44');
  assert.deepEqual(errors, []);
});

// The fields are one grid and the bulk bar's labels one stack of rows: a button in each takes a tap past what it shows,
// so the rows keep 12 px between them.
for (const [where, size] of [['a phone', { width: 390, height: 844, touch: true }], ['a touch tablet', { width: 820, height: 1024, touch: true }]] as const) {
  test(`on ${where} no tap on one field of an open task reaches the field above or below it`, async (t) => {
    const { page, errors } = await open(t, { ...size, at: '/tasks?project=p1&view=board&task=FEST-4' });
    await heading(page, 'Saddle stitch and trim').waitFor();
    // On a phone the later fields wait behind "More details".
    if (size.width < 768) await page.getByRole('button', { name: 'More details' }).click();
    const fields = page.locator('div.grid', { has: page.getByRole('group', { name: 'Priority', exact: true }) }).getByRole('button');
    await fields.first().waitFor();
    await page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => null))));
    assert.ok(await fields.count() >= 5, `${await fields.count()} field buttons`);
    assert.deepEqual(await tapFaults(fields), []);
    assert.deepEqual(errors, []);
  });
}

// A phone's filter bar offers no Select, so the bulk bar is measured where a finger can reach it: a touch tablet.
test('on a touch tablet the bulk bar\'s label rows keep their taps apart', async (t) => {
  const labels = [{ id: 'l1', name: 'Print', color: '#336699' }, { id: 'l2', name: 'Venue', color: '#996633' }, { id: 'l3', name: 'Press', color: '#669933' }];
  const { page, errors } = await open(t, { width: 820, touch: true, answers: { 'GET /api/tasks/labels': labels } });
  await page.locator('[data-task-card="t4"]').first().waitFor();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Select FEST-4' }).focus();
  await page.keyboard.press('Space');
  await page.getByRole('region', { name: 'Selected tasks' }).getByRole('button', { name: 'More' }).click();
  const rows = page.getByRole('dialog', { name: 'More changes' }).getByRole('button', { name: /^(Add|Remove) (Print|Venue|Press)$/ });
  await rows.first().waitFor();
  await page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => null))));
  assert.equal(await rows.count(), 6);
  assert.deepEqual(await tapFaults(rows), []);
  for (const button of await rows.all()) assert.ok(await takes44(button), `${await button.getAttribute('aria-label')} takes a tap over 44 by 44`);
  assert.deepEqual(errors, []);
});

test('"Add a comment…" puts the cursor in the comment box at once, so no key is taken for a shortcut', async (t) => {
  const talk = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, content: `<p>Comment ${i}</p>`, user_id: 'u-lee', user_name: 'Lee Moreau', user_kind: 'human', created_at: '2026-12-01T09:00:00.000Z' }));
  for (const width of [1190, 390]) {
    const { page, errors } = await open(t, { width, at: '/tasks?project=p1&view=board&task=FEST-4', answers: { 'GET /api/tasks/t4/comments': talk } });
    await heading(page, 'Saddle stitch and trim').waitFor();
    const button = panelOf(page).getByRole('button', { name: /^Add a comment/ });
    await button.scrollIntoViewIfNeeded();
    // In the click itself, before the next key can come.
    assert.equal(await button.evaluate((el: HTMLElement) => { el.click(); return document.activeElement?.getAttribute('aria-label'); }), 'Add a comment');
    await page.keyboard.type('cut it to A5');
    const written = panelOf(page).getByRole('textbox', { name: 'Add a comment' });
    assert.equal((await written.textContent()).trim(), 'cut it to A5');
    assert.equal(await page.getByRole('dialog', { name: 'New task' }).count(), 0);
    const [at, view] = [await box(written), page.viewportSize()];
    assert.ok(at.y >= 0 && at.y < view.height, 'the box is in view');
    assert.deepEqual(errors, []);
  }
});

// ── Two people in one description ────────────────────────────────────────────

const AT_T4 = '/tasks?project=p1&view=board&task=FEST-4';
const descriptionOf = (page: any) => panelOf(page).getByRole('textbox', { name: 'Task description' });
const onServer = (page: any) => page.evaluate(() => (window as any).__deftTestData.tasks.find((one: any) => one.id === 't4').description);
/** Someone else changes the task. `told`: this screen hears of it, as it does over the socket. */
const elsewhere = (page: any, change: Record<string, unknown>, told = 'task:description_changed') => page.evaluate(([fields, event]: any[]) => {
  const one = (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4');
  Object.assign(one, fields, { updated_at: new Date(Date.parse(one.updated_at) + 1000).toISOString() });
  if (event) (window as any).__deftDeliver(event, { id: 't4', project_id: 'p1' });
}, [change, told]);
const typeAtEnd = async (page: any, words: string) => {
  await descriptionOf(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(words);
};
const otherVersion = (page: any) => panelOf(page).getByRole('region', { name: 'Another version of this description' });

const picture = '<p>Venue handout <img src="/brand/deft-192.png" alt="Logo"></p>';
const table = '<table><tbody><tr><td><p>Desk</p></td><td><p>Reception</p></td></tr></tbody></table>';
const checklist = '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Books packed</p></li></ul>';
const handout = picture + table + checklist + '<p>End</p>';
const savedView = (page: any) => panelOf(page).getByRole('group', { name: 'Task description', exact: true });

test('literal task descriptions open as editable text and save their angle brackets', async t => {
  const { page } = await open(t, { at: AT_T4, keeps: true, tasks: [{ ...TASKS[0], description: literalDescriptions[0] }] });
  await panelOf(page).locator('[aria-label="Task description"]').waitFor();
  assert.equal(await descriptionOf(page).count(), 1);
  for (const text of literalDescriptions) {
    if (text !== literalDescriptions[0]) await elsewhere(page, { description: text });
    await descriptionOf(page).getByText(text, { exact: true }).waitFor();
    assert.equal(await descriptionOf(page).textContent(), text);
    assert.equal(await onServer(page), text);
  }
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  await typeAtEnd(page, ' edited');
  await panelOf(page).getByText('Description saved').waitFor();
  assert.equal(await onServer(page), '<p>&lt;config&gt;&lt;host&gt;db&lt;/host&gt;&lt;/config&gt; edited</p>');
});

for (const [kind, description, sample] of descriptionImports) {
  test(`imported description survives a field change and Keep both (${kind})`, async t => {
    const { page } = await open(t, { keeps: true, tasks: [{ ...TASKS[0], description }] });
    const outside: string[] = [];
    page.on('request', (request: { url(): string }) => {
      if (request.url().includes('outside.example')) outside.push(request.url());
    });
    await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
    const panel = panelOf(page);
    const shown = panel.locator('[aria-label="Task description"]');
    const checkPreview = async () => {
      await shown.waitFor();
      if (kind === 'GFM aligned table') {
        assert.deepEqual(await shown.locator('th').allTextContents(), ['Name', 'Count']);
        assert.deepEqual(await shown.locator('td').allTextContents(), ['Paper', '5']);
      }
      if (kind === 'relative link') assert.equal(await shown.locator('a').getAttribute('href'), 'guide.html');
      else if (kind === 'formatted relative directory link') assert.equal(await shown.locator('a').getAttribute('href'), 'guide/');
      else assert.equal(await descriptionOf(page).count(), 0, kind);
      const text = await shown.textContent();
      assert.doesNotMatch(text, /<\/?[a-z!]/i);
      if (sample === null) assert.equal(await shown.locator('img').count(), 1);
      else assert.ok(text.includes(sample), text);
      assert.equal(await shown.locator('script, source, [srcset], [src*="outside.example"], .MsoNormal, .hidden').count(), 0);
      // The one inline style that comes through here: the `<b>` Google Docs puts around everything is not bold.
      assert.deepEqual(await shown.locator('[style]').evaluateAll((all: Element[]) => all.map(node => `${node.localName} ${node.getAttribute('style')}`)),
        kind === 'Docs wrapper' ? ['b font-weight:normal'] : [], kind);
    };
    await checkPreview();
    assert.equal(await onServer(page), description);
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
    const repeats = panel.getByRole('group', { name: 'Repeats', exact: true }).getByRole('button');
    await repeats.click();
    await page.getByRole('dialog', { name: 'Repeats' }).getByRole('button', { name: 'Every 2 weeks' }).click();
    await repeats.getByText('Every 2 weeks').waitFor();
    await page.waitForFunction(() => (window as any).__deftLastPatch?.recurrence === 'biweekly');
    assert.equal(await onServer(page), description);

    await elsewhere(page, { description: '<p>Start</p>' });
    await descriptionOf(page).getByText('Start').waitFor();
    await typeAtEnd(page, ' here.');
    await elsewhere(page, { description });
    await otherVersion(page).getByRole('button', { name: 'Keep both' }).click();
    await panel.getByText('Description saved').waitFor();
    assert.equal(await onServer(page), '<p>Start here.</p>' + description);
    await checkPreview();
    assert.deepEqual(outside, []);
  });
}

test('protected description keeps local images and never requests outside images', async t => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await descriptionOf(page).waitFor();
  const requests: string[] = [];
  page.on('request', (request: { url(): string }) => {
    if (request.url().includes('outside.example')) requests.push(request.url());
  });
  const description = picture + '<p><img src="https://outside.example/logo.png" alt="Remote logo">'
    + '<img src="//outside.example/photo.png" alt="Remote photo"></p>';
  await elsewhere(page, { description });
  await savedView(page).getByAltText('Logo', { exact: true }).waitFor({ state: 'attached' });
  assert.equal(await savedView(page).locator('img').count(), 1);
  assert.match(await savedView(page).textContent(), /Remote logo.*Remote photo/);
  await panelOf(page).getByRole('button', { name: 'Close task' }).click();
  assert.deepEqual(requests, []);
  assert.equal(await onServer(page), description);
});

test('protected description preserves imported blocks in the reader, conflict and Keep both', async t => {
  const imported = '<div data-callout data-emoji="💡"><p>Import</p></div>'
    + '<p><img src="/brand/deft-192.png" alt="Logo" style="max-width:100%;height:auto" srcset="/large.png 2x" referrerpolicy="no-referrer"></p>'
    + '<table><thead><tr><th scope="col">Name</th></tr></thead></table>'
    + '<p style="font-size:16px"><a href="/help" aria-label="Support">Help</a> <time datetime="10:00">ten</time> <small>local</small></p>';
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await typeAtEnd(page, ' My notes.');
  await elsewhere(page, { description: imported });
  await otherVersion(page).waitFor();
  assert.equal(await otherVersion(page).locator('.deft-callout-emoji').count(), 1);
  await otherVersion(page).getByRole('button', { name: 'Keep both' }).click();
  await panelOf(page).getByText('Description saved').waitFor();
  assert.equal(await onServer(page), '<p>Two colours, coated stock. My notes.</p>' + imported);
  assert.equal(await savedView(page).getByAltText('Logo').count(), 1);
  assert.equal(await savedView(page).locator('th').textContent(), 'Name');
  assert.doesNotMatch(await savedView(page).textContent(), /<\/?[a-z]/);
  assert.equal(await descriptionOf(page).count(), 0);
});

for (const reopen of [false, true]) {
  test(`Use mine retries a protected description after a failed save ${reopen ? 'on reopen' : 'in place'}`, async t => {
    const task = { ...TASKS[0]!, description: table };
    const { page } = await open(t, { keeps: true, tasks: [task], failing: ['PATCH /api/tasks/t4'] });
    const key = chatDraftKey({ orgId: 'org-1', userId: 'u-priya' }, 'task-description:t4')!;
    const draft = { html: picture, base: { description: '<p>Before</p>', updated_at: task.updated_at } };
    await page.evaluate(({ key, draft }: any) => {
      sessionStorage.setItem(key, JSON.stringify({ v: 1, savedAt: Date.now(), doc: { type: 'doc', attrs: draft } }));
    }, { key, draft });
    const openTask = () => page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
    await openTask();
    await otherVersion(page).getByRole('button', { name: 'Use mine' }).click();
    await panelOf(page).getByText('Description not saved. Try again before leaving.').waitFor();
    if (reopen) {
      await panelOf(page).getByRole('button', { name: 'Close task' }).click();
      await openTask();
      await panelOf(page).getByText('Your draft has not been saved.').waitFor();
    }
    assert.equal(await onServer(page), table);
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
    const save = panelOf(page).getByRole('button', { name: 'Save description' });
    assert.equal(await save.count(), 1);
    await works(page);
    await save.click();
    await panelOf(page).getByText('Description saved').waitFor();
    assert.equal(await onServer(page), picture);
    assert.equal(await savedView(page).getByAltText('Logo').count(), 1);
    assert.equal(await page.evaluate((key: string) => sessionStorage.getItem(key), key), null);
  });
}

test('Use mine can retry an editable draft over a protected description after reopening', async t => {
  const { page } = await open(t, { at: AT_T4, keeps: true, failing: ['PATCH /api/tasks/t4'] });
  await typeAtEnd(page, ' My notes.');
  await elsewhere(page, { description: table });
  await otherVersion(page).getByRole('button', { name: 'Use mine' }).click();
  await panelOf(page).getByText('Description not saved. Try again before leaving.').waitFor();
  await panelOf(page).getByRole('button', { name: 'Close task' }).click();
  await works(page);
  await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
  await panelOf(page).getByText('Your draft has not been saved.').waitFor();
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
  assert.equal(await onServer(page), table);
  const save = panelOf(page).getByRole('button', { name: 'Save description' });
  assert.equal(await save.count(), 1);
  await save.click();
  await panelOf(page).getByText('Description saved').waitFor();
  assert.equal(await onServer(page), '<p>Two colours, coated stock. My notes.</p>');
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 2);
});

for (const reopen of [false, true]) {
  test(`Keep both retries a protected description after a failed save ${reopen ? 'on reopen' : 'in place'}`, async t => {
    const { page, errors } = await open(t, { at: AT_T4, keeps: true, failing: ['PATCH /api/tasks/t4'] });
    await typeAtEnd(page, ' My notes.');
    await elsewhere(page, { description: handout });
    await otherVersion(page).getByRole('button', { name: 'Keep both' }).click();
    await panelOf(page).getByText('Description not saved. Try again before leaving.').waitFor();
    const merged = '<p>Two colours, coated stock. My notes.</p>' + handout;
    assert.equal(await onServer(page), handout);
    assert.equal(await page.evaluate(() => (window as any).__deftLastPatch.description), merged);
    if (reopen) {
      await panelOf(page).getByRole('button', { name: 'Close task' }).click();
      await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
      await panelOf(page).getByText(/My notes\./).first().waitFor();
    }
    await works(page);
    const save = panelOf(page).getByRole('button', { name: 'Save description' });
    assert.equal(await save.count(), 1);
    assert.equal(await descriptionOf(page).count(), 0);
    await save.click();
    await panelOf(page).getByText('Description saved').waitFor();
    assert.equal(await onServer(page), merged);
    assert.equal(await savedView(page).locator('table td').count(), 2);
    assert.match(await savedView(page).textContent(), /My notes\./);
    assert.equal(await save.count(), 0);
    assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.includes('task-description'))), false);
    assert.deepEqual(errors, []);
  });
}

for (const [kind, html, selector] of [
  ['lazy image', '<p>Logo <img src="/brand/deft-192.png" alt="Logo" loading="lazy"></p>', 'img[alt="Logo"]'],
  ['sized image', '<p><img src="/brand/deft-192.png" style="max-width: 100%"></p>', 'img'],
  ['figure', '<figure id="logo"><img src="/brand/deft-192.png"><figcaption>Logo</figcaption></figure>', 'figure figcaption'],
  ['keyboard key', '<p>Press <kbd>Ctrl</kbd></p>', 'kbd'],
  ['block with an id', '<p id="intro">Introduction</p>', 'p'],
  ['repeated link inside code', '<p><a href="/task">Link</a></p><pre><code><a href="/task">Example</a></code></pre>', 'pre code a'],
  ['callout with sibling text', '<div data-callout data-emoji="💡"><div class="deft-callout-body"><p>Inside</p></div><p>Outside</p></div>', 'p:last-child:has-text("Outside")'],
  ['callout with different emoji', '<div data-callout data-emoji="💡"><span class="deft-callout-emoji">🔥</span><div class="deft-callout-body"><p>Note</p></div></div>', '.deft-callout-emoji:text-is("🔥")'],
  ['paragraph with a font size', '<p style="font-size: 16px">Hello</p>', 'p'],
  ['labelled link', '<p><a href="/help" aria-label="Docs">Help</a></p>', 'a'],
  ['responsive image', '<img src="/image.png" srcset="/large.png 2x" referrerpolicy="no-referrer">', 'img'],
  ['table with header scope', '<table><thead><tr><th scope="col">Name</th></tr></thead></table>', 'th'],
  ['time and small print', '<p><time datetime="10:00">ten</time> <small>local</small></p>', 'time + small'],
  ['named toggle', '<details name="faq" open><summary>More</summary><p>Note</p></details>', 'details summary'],
  ['cited quotation', '<blockquote cite="https://example.org"><p>Quote</p></blockquote>', 'blockquote p'],
] as const) {
  test(`protected description preserves an imported ${kind}`, async t => {
    const { page } = await open(t, { at: AT_T4, keeps: true, tasks: [{ ...TASKS[0], description: html }] });
    await panelOf(page).locator('[aria-label="Task description"]').waitFor();
    assert.equal(await descriptionOf(page).count(), 0, html);
    assert.equal(await savedView(page).locator(selector).count(), 1, html);
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  });
}

test('protected description from Google Docs is bold, italic, underlined or struck through only where it was there', async t => {
  const description = '<b style="font-weight:normal;" id="docs-internal-guid-1"><p dir="ltr"><span style="font-weight:400;font-style:normal;text-decoration:none;">Plain</span> '
    + '<span style="font-weight:700;">Bold</span> <span style="font-style:italic;">Italic</span> <span style="text-decoration:underline;">Underlined</span> '
    + '<span style="text-decoration:line-through;">Struck</span></p></b>' + table;
  const { page } = await open(t, { at: AT_T4, keeps: true, tasks: [{ ...TASKS[0], description }] });
  const preview = savedView(page);
  await preview.locator('table').waitFor();
  const look = (text: string) => preview.getByText(text, { exact: true }).evaluate((node: Element) => {
    const style = getComputedStyle(node);
    return [Number(style.fontWeight) >= 600, style.fontStyle === 'italic', style.textDecorationLine];
  });
  assert.deepEqual(await look('Plain'), [false, false, 'none']);
  assert.deepEqual(await look('Bold'), [true, false, 'none']);
  assert.deepEqual(await look('Italic'), [false, true, 'none']);
  assert.deepEqual(await look('Underlined'), [false, false, 'underline']);
  assert.deepEqual(await look('Struck'), [false, false, 'line-through']);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
});

test('protected description keeps callouts and toggles beside a table', async t => {
  const description = '<div data-callout data-emoji="💡"><p>Note</p></div>'
    + '<details class="deft-toggle" open=""><summary class="deft-toggle-summary">More</summary><div data-type="detailsContent"><p>Behind the toggle</p></div></details>' + table;
  const { page } = await open(t, { at: AT_T4, keeps: true, tasks: [{ ...TASKS[0], description }] });
  const preview = savedView(page);
  await preview.locator('table').waitFor();
  assert.equal(await preview.locator('div[data-callout][data-emoji="💡"]').count(), 1);
  assert.equal(await preview.locator('.deft-callout .deft-callout-emoji').textContent(), '💡');
  assert.equal(await preview.locator('details[open] summary').count(), 1);
  assert.notEqual(await preview.locator('summary').evaluate((node: Element) => getComputedStyle(node, '::before').transform), 'none');
  await preview.getByText('More', { exact: true }).click();
  assert.equal(await preview.getByText('Behind the toggle').isVisible(), false);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
});

for (const width of [1190, 390]) {
  test(`protected description keeps the handout intact at ${width}px`, async t => {
    const { page, errors } = await open(t, { width, touch: width === 390, keeps: true, tasks: [{ ...TASKS[0], description: handout }] });
    await page.route('**/brand/deft-192.png', (route: any) => route.fulfill({ path: path.join(web, 'public/brand/deft-192.png') }));
    await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
    const shown = panelOf(page).locator('[aria-label="Task description"]');
    await shown.getByText('End', { exact: true }).click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' Ready.');
    await page.waitForTimeout(1000);
    assert.equal(await onServer(page), handout);
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
    assert.equal(await descriptionOf(page).count(), 0);
    assert.equal(await savedView(page).getByAltText('Logo').getAttribute('src'), '/brand/deft-192.png');
    assert.deepEqual(await savedView(page).locator('table td').allTextContents(), ['Desk', 'Reception']);
    assert.match(await savedView(page).textContent(), /☑\s*Books packed/);
    await panelOf(page).getByText(/Copy the text or ask an agent/).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await savedView(page).scrollIntoViewIfNeeded();
    if (process.env.DEFT_TEST_SHOTS) await page.screenshot({ path: `${process.env.DEFT_TEST_SHOTS}/handout-${width}.png` });
    await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0, 'closing cannot flush a flattened copy');
    assert.deepEqual(errors, []);
  });
}

test('protected description replaces the editor on a live change and ordinary text brings it back', async t => {
  const { page, errors } = await open(t, { at: AT_T4, keeps: true });
  await descriptionOf(page).waitFor();
  for (const [html, selector] of [[picture, 'img'], [table, 'table'], [checklist, 'li'], ['<p><mark>Highlighted</mark></p>', 'mark']] as const) {
    await elsewhere(page, { description: html });
    await savedView(page).locator(selector).waitFor({ state: 'attached' });
    assert.equal(await descriptionOf(page).count(), 0);
  }
  await elsewhere(page, { description: '<p>New version</p>' });
  await descriptionOf(page).getByText('New version').waitFor();
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  assert.deepEqual(errors, []);
});

test('protected description never auto-saves a flattened draft from an older editor', async t => {
  const task = { ...TASKS[0]!, description: handout };
  const { page } = await open(t, { keeps: true, tasks: [task] });
  const key = chatDraftKey({ orgId: 'org-1', userId: 'u-priya' }, 'task-description:t4')!;
  const draft = { html: '<p>Venue handout</p><p>Desk</p><p>Reception</p><ul><li><p>Books packed</p></li></ul><p>End Ready.</p>',
    base: { description: handout, updated_at: task.updated_at } };
  await page.evaluate(({ key, draft }: any) => {
    sessionStorage.setItem(key, JSON.stringify({ v: 1, savedAt: Date.now(), doc: { type: 'doc', attrs: draft } }));
  }, { key, draft });
  await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
  await panelOf(page).getByText('End Ready.', { exact: true }).waitFor();
  await page.waitForTimeout(1000);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  assert.equal(await onServer(page), handout);
  assert.ok(await page.evaluate((key: string) => sessionStorage.getItem(key), key));
  await panelOf(page).getByAltText('Logo').waitFor({ state: 'attached' });
  assert.equal(await descriptionOf(page).count(), 0);
  assert.equal(await panelOf(page).getByRole('button', { name: 'Save description' }).count(), 0);
  await panelOf(page).getByRole('button', { name: 'Discard', exact: true }).click();
  await panelOf(page).getByText('End Ready.', { exact: true }).waitFor({ state: 'detached' });
  assert.equal(await savedView(page).locator('table td').count(), 2);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
});

// The page never shows a space at the edge of a line, and the editor drops it. That is not a loss worth locking for.
const spacedDescriptions = [
  ['space after a line', '<p>Order the paper </p><p>Ask the printer</p>'],
  ['space before a line', '<p>Order the paper</p><p> Ask the printer</p>'],
  ['space after a list item', '<ul><li><p>Order the paper </p></li><li><p>Ask the printer</p></li></ul><p></p>'],
  ['space around a line break', '<p>Order the paper <br> Ask the printer</p>'],
  ['space after a heading and a quotation', '<h2>Paper </h2><blockquote><p>Order it </p></blockquote><p>Ask the printer</p>'],
  ['space after a mention', '<p><span data-deft-ref-kind="person" data-deft-ref-id="u-priya">@Priya</span> </p><p>Ask the printer</p>'],
  ['space in a toggle and a callout', '<details open=""><summary>More </summary><div data-type="detailsContent"><p>Paper </p></div></details><div data-callout="" data-emoji="💡"><p>Note </p></div><p>Ask the printer</p>'],
  ['answer of an AI action', '<p>get paper. cheap ok.</p><p>\n\nPlease order paper at a low price.\nAsk the printer</p>'],
  ['blocks on lines of their own', '<h2>Paper</h2>\n<ul>\n  <li><p>Order it</p></li>\n</ul>\n<p>Ask the printer</p>\n'],
] as const;

test('a description with spaces at the edge of a line stays editable', async t => {
  const { page, errors } = await open(t, { at: AT_T4, keeps: true });
  await descriptionOf(page).waitFor();
  for (const [kind, html] of spacedDescriptions) {
    // Another person's change that does lock it, so that the editor has to come back each time.
    await elsewhere(page, { description: picture });
    await savedView(page).locator('img').waitFor({ state: 'attached' });
    await elsewhere(page, { description: html });
    await panelOf(page).getByText(/Ask the printer/).first().waitFor();
    assert.equal(await descriptionOf(page).count(), 1, kind);
    assert.equal(await savedView(page).count(), 0, kind);
  }
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  assert.deepEqual(errors, []);
});

test('typing goes on after a line that ends with a space was saved', async t => {
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, tasks: [{ ...TASKS[0], description: '<p>Paper</p>' }] });
  await descriptionOf(page).waitFor();
  await typeAtEnd(page, ' first ');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Then ink');
  await panelOf(page).getByText('Description saved').waitFor();
  assert.equal(await onServer(page), '<p>Paper first </p><p>Then ink</p>');
  await page.keyboard.type(' and glue');
  await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((one: any) => one.id === 't4').description.includes('and glue'));
  await panelOf(page).getByRole('button', { name: 'Close task' }).click();
  await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
  await descriptionOf(page).getByText('Then ink and glue', { exact: true }).waitFor();
  await typeAtEnd(page, ' again');
  await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((one: any) => one.id === 't4').description.includes('glue again'));
  assert.equal(await savedView(page).count(), 0);
  assert.deepEqual(errors, []);
});

test('ordinary rich description still edits and saves headings, lists, links, code, callouts, toggles and mentions', async t => {
  const description = '<h2>Plan</h2><ul><li><p>First</p></li></ul><ol start="1" type="1"><li><p>Next</p></li></ol>'
    + '<p><a href="https://example.com">Source</a> <code>example</code></p><pre><code>const n = 1;</code></pre>'
    + '<div data-callout="" data-emoji="💡"><p>Note</p></div>'
    + '<details open=""><summary>More</summary><div data-type="detailsContent"><p>Details</p></div></details>'
    + '<p><span data-deft-ref-kind="person" data-deft-ref-id="u-priya">@Priya</span></p><p>End</p>';
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, tasks: [{ ...TASKS[0], description }] });
  await panelOf(page).getByText('End', { exact: true }).waitFor();
  assert.equal(await descriptionOf(page).count(), 1);
  await typeAtEnd(page, ' Ready.');
  await panelOf(page).getByText('Description saved').waitFor();
  const saved = await onServer(page);
  for (const part of ['<h2>Plan</h2>', '<ul>', '<ol>', 'href="https://example.com"', 'example</code>', 'const n = 1;</code>',
    'data-callout=', 'Note</p>', '<details', 'More</summary>', 'Details</p>', 'data-deft-ref-kind="person"', 'data-deft-ref-id="u-priya"', 'End Ready.']) {
    assert.ok(saved.includes(part), `saved ${part} in ${saved}`);
  }
  await panelOf(page).getByRole('button', { name: 'Close task' }).click();
  await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
  await descriptionOf(page).getByText('End Ready.', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('a description saves quietly when only something else of the task changed', async (t) => {
  const { page, errors } = await open(t, { at: AT_T4, keeps: true });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await elsewhere(page, { status: 'in_review' }, '');
  await typeAtEnd(page, ' Trim to A5.');
  await panelOf(page).getByText('Description saved').waitFor();
  assert.equal(await onServer(page), '<p>Two colours, coated stock. Trim to A5.</p>');
  assert.equal(await otherVersion(page).count(), 0);
  assert.deepEqual(errors, []);
});

for (const told of [true, false]) {
  test(`two people in one description: neither text is lost, ${told ? 'told while typing' : 'found out by the save'}`, async (t) => {
    const both = '<p>Two colours, coated stock. Bring the price list.</p>';
    for (const [choice, kept] of [
      ['Keep both', `${both.replace('Bring the price list.', 'Trim to A5.')}${both}`],
      ['Use mine', '<p>Two colours, coated stock. Trim to A5.</p>'],
      ['Use the other version', both],
    ]) {
      const { page, errors } = await open(t, { at: AT_T4, keeps: true });
      await heading(page, 'Saddle stitch and trim').waitFor();
      if (!told) await elsewhere(page, { description: both }, '');
      await typeAtEnd(page, ' Trim to A5.');
      if (told) await elsewhere(page, { description: both });
      await otherVersion(page).getByText('This description changed while you were writing.').waitFor();
      await otherVersion(page).getByRole('group', { name: 'The other version' }).getByText('Bring the price list.').waitFor();
      assert.equal((await descriptionOf(page).textContent()).trim(), 'Two colours, coated stock. Trim to A5.');
      // Writing on saves nothing over the other person's words.
      await page.waitForTimeout(1000);
      assert.equal(await onServer(page), both);
      await otherVersion(page).getByRole('button', { name: choice, exact: true }).click();
      await page.waitForFunction((text: string) => (window as any).__deftTestData.tasks.find((one: any) => one.id === 't4').description === text, kept);
      await otherVersion(page).waitFor({ state: 'detached' });
      assert.equal(await descriptionOf(page).evaluate((el: Element) => el.querySelectorAll('p').length), choice === 'Keep both' ? 2 : 1);
      assert.deepEqual(errors, []);
    }
  });
}

for (const choice of ['Use mine', 'Use the other version']) {
  test(`two versions with the same content in a different order offer the two orders, not both (${choice})`, async (t) => {
    const theirs = '<p>Third</p><p>First</p><p>Second</p>';
    const { page, errors } = await open(t, { at: AT_T4, keeps: true, tasks: [{ ...TASKS[0]!, description: '<p>First</p><p>Second</p><p>Third</p>' }] });
    await heading(page, 'Saddle stitch and trim').waitFor();
    await descriptionOf(page).getByText('Third', { exact: true }).waitFor();
    await elsewhere(page, { description: theirs }, '');
    await descriptionOf(page).focus();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Backspace');
    for (const [at, line] of ['Second', 'Third', 'First'].entries()) {
      if (at) await page.keyboard.press('Enter');
      await page.keyboard.insertText(line);
    }
    await otherVersion(page).getByText('Both have the same content, in a different order. Choose the order to keep.').waitFor();
    assert.deepEqual(await otherVersion(page).getByRole('button').allTextContents(), ['Use mine', 'Use the other version']);
    // One more word, and there is something to keep of both.
    await page.keyboard.insertText(' more');
    await otherVersion(page).getByRole('button', { name: 'Keep both', exact: true }).waitFor();
    assert.equal(await otherVersion(page).getByText('in a different order').count(), 0);
    for (let k = 0; k < ' more'.length; k += 1) await page.keyboard.press('Backspace');
    await otherVersion(page).getByText('in a different order').waitFor();
    await otherVersion(page).getByRole('button', { name: choice, exact: true }).click();
    await otherVersion(page).waitFor({ state: 'detached' });
    const kept = choice === 'Use mine' ? ['Second', 'Third', 'First'] : ['Third', 'First', 'Second'];
    if (choice === 'Use mine') await panelOf(page).getByText('Description saved').waitFor();
    assert.deepEqual(await descriptionOf(page).locator('p').allTextContents(), kept);
    assert.equal(await onServer(page), kept.map((line) => `<p>${line}</p>`).join(''));
    assert.deepEqual(errors, []);
  });
}

test('a description saved as plain text reads as it was written, and stays so when somebody edits it', async (t) => {
  const { page, errors } = await open(t, { at: AT_T4, keeps: true });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await elsewhere(page, { description: 'Return Array<string>\nnever null\n\nNo <img src=x onerror="window.__ran = 1"> here' });
  await descriptionOf(page).getByText('never null').waitFor();
  const shown = await descriptionOf(page).evaluate((el: HTMLElement) => el.innerText.split('\n').map((line) => line.trim()).filter(Boolean));
  assert.deepEqual(shown, ['Return Array<string>', 'never null', 'No <img src=x onerror="window.__ran = 1"> here']);
  // Reading it saves nothing.
  await page.waitForTimeout(1000);
  assert.match(await onServer(page), /^Return Array<string>\n/);
  await typeAtEnd(page, ' or there.');
  await panelOf(page).getByText('Description saved').waitFor();
  assert.equal(await onServer(page), '<p>Return Array&lt;string&gt;<br>never null</p><p>No &lt;img src=x onerror="window.__ran = 1"&gt; here or there.</p>');
  assert.equal(await page.evaluate(() => (window as any).__ran), undefined);
  assert.deepEqual(errors, []);
});

test('closing the task on an unsaved description keeps its words, for a choice or for a server that did not answer', async (t) => {
  const other = '<p>Two colours, coated stock. Bring the price list.</p>';
  for (const why of ['a choice', 'found out after closing', 'no connection']) {
    const { page, errors } = await open(t, { at: AT_T4, keeps: true });
    await heading(page, 'Saddle stitch and trim').waitFor();
    if (why === 'no connection') await page.evaluate(() => { (window as any).__deftTestData.refused = { 'PATCH /api/tasks/t4': 'network-error' }; });
    if (why === 'found out after closing') await elsewhere(page, { description: other }, '');
    await typeAtEnd(page, ' Trim to A5.');
    if (why === 'a choice') { await elsewhere(page, { description: other }); await otherVersion(page).waitFor(); }
    await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    await page.getByText('Your description for FEST-4 is not saved yet. Open the task again to finish it.').first().waitFor();
    await works(page);
    await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Task description"]')?.textContent?.includes('Trim to A5.'));
    if (why === 'no connection') {
      await panelOf(page).getByText('Description saved').waitFor();
      assert.equal(await onServer(page), '<p>Two colours, coated stock. Trim to A5.</p>');
    } else {
      assert.equal(await onServer(page), other, why);
      await otherVersion(page).getByRole('button', { name: 'Use mine' }).click();
      await panelOf(page).getByText('Description saved').waitFor();
    }
    assert.equal(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.includes('task-description')).length), 0, 'nothing is kept once it is saved');
    assert.deepEqual(errors, []);
  }
});

test('someone who reads a description sees a newer one at once, with the cursor where it was', async (t) => {
  const { page, errors } = await open(t, { at: AT_T4, keeps: true });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await descriptionOf(page).click();
  await page.keyboard.press('Control+Home');
  for (let i = 0; i < 'Two colours'.length; i += 1) {
    await page.keyboard.press('ArrowRight');
    // The editor hears of a moved cursor a frame after the key. No person presses faster than that.
    await page.waitForTimeout(50);
  }
  await elsewhere(page, { description: '<p>Two colours, coated stock.</p><p>Bring the price list.</p>' });
  await descriptionOf(page).getByText('Bring the price list.').waitFor();
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0, 'showing it is no edit');
  await page.keyboard.type(' only');
  await panelOf(page).getByText('Description saved').waitFor();
  assert.equal(await onServer(page), '<p>Two colours only, coated stock.</p><p>Bring the price list.</p>');
  assert.equal(await otherVersion(page).count(), 0);
  assert.deepEqual(errors, []);
});

test('a read that is older than the last save is not taken for another person', async (t) => {
  const { page, errors } = await open(t, { at: AT_T4, keeps: true });
  await heading(page, 'Saddle stitch and trim').waitFor();
  const before = await page.evaluate(() => ({ ...(window as any).__deftTestData.tasks.find((one: any) => one.id === 't4') }));
  await typeAtEnd(page, ' Trim');
  await panelOf(page).getByText('Description saved').waitFor();
  await page.evaluate((old: unknown) => { (window as any).__deftTestData.answers = { 'GET /api/tasks/t4': old }; }, before);
  for (const typing of [false, true]) {
    if (typing) await page.keyboard.type(' to A5.');
    await page.evaluate(() => { (window as any).__deftDeliver('task:description_changed', { id: 't4', project_id: 'p1' }); });
    await page.waitForTimeout(200);
    assert.equal((await descriptionOf(page).textContent()).trim(), `Two colours, coated stock. Trim${typing ? ' to A5.' : ''}`);
    assert.equal(await otherVersion(page).count(), 0);
  }
  await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((one: any) => one.id === 't4').description.includes('to A5.'));
  assert.deepEqual(errors, []);
});

test('the choice between two descriptions fits a phone and both themes', async (t) => {
  for (const width of [390, 820, 1190]) {
    const { page } = await open(t, { width, at: AT_T4, keeps: true });
    await heading(page, 'Saddle stitch and trim').waitFor();
    await typeAtEnd(page, ' Trim to A5.');
    await elsewhere(page, { description: '<p>Two colours, coated stock. Bring the price list.</p>' });
    await otherVersion(page).waitFor();
    const frame = await box(otherVersion(page));
    for (const button of await otherVersion(page).getByRole('button').all()) {
      const at = await box(button);
      assert.ok(at.x >= frame.x && at.x + at.width <= frame.x + frame.width, `${width}: every button is inside`);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.DEFT_TEST_SHOTS) for (const theme of ['light', 'dark']) {
      await page.evaluate((name: string) => { document.documentElement.className = name; }, theme);
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${process.env.DEFT_TEST_SHOTS}/description-choice-${width}-${theme}.png` });
    }
  }
});

test('description access lost on save or deletion keeps a copy and stops sending', async (t) => {
  for (const why of [403, 404, 'deleted']) {
    const gone = { status: why === 'deleted' ? 404 : why, body: { error: 'Task not found' } };
    const { page, errors } = await open(t, { at: AT_T4, refused: { 'PATCH /api/tasks/t4': gone } });
    await typeAtEnd(page, ' Mine to copy.');
    if (why === 'deleted') await page.evaluate(() => (window as any).__deftDeliver('task:deleted', { id: 't4' }));
    const copy = panelOf(page).getByRole('group', { name: 'Your description, not saved' });
    await copy.waitFor({ timeout: 3500 });
    assert.match(await copy.textContent(), /Mine to copy/);
    await page.waitForTimeout(900);
    const count = why === 'deleted' ? 0 : 1;
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), count);
    if (why !== 'deleted') {
      await panelOf(page).getByRole('button', { name: 'Close task' }).click();
      await page.evaluate((answer: unknown) => { (window as any).__deftTestData.refused['GET /api/tasks/t4'] = answer; }, gone);
      await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
      await copy.waitFor();
      assert.match(await copy.textContent(), /Mine to copy/);
      assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), count);
    }
    assert.deepEqual(errors, []);
  }
});

test('description updates on a second task are independent of an outstanding save', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, width: 1440 });
  await hold(page, 'PATCH /api/tasks/t4');
  await typeAtEnd(page, ' First edit');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.description);
  await page.locator('[data-task-card="t3"]').first().click();
  await heading(page, 'Print run on Press 2').waitFor();
  await typeAtEnd(page, ' Second edit');
  await page.evaluate(() => {
    const w = window as any;
    const task = w.__deftTestData.tasks.find((row: any) => row.id === 't3');
    Object.assign(task, { description: '<p>New wording</p>', updated_at: '2026-12-01T09:01:00.000Z' });
    w.__deftDeliver('task:description_changed', { id: 't3' });
  });
  await otherVersion(page).getByText('New wording').waitFor({ timeout: 2000 });
  await letGo(page);
  assert.match(await descriptionOf(page).textContent(), /Second edit/);
});

test('description already saved by another tab needs no conflict or retry', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await typeAtEnd(page, ' Identical.');
  await elsewhere(page, { description: '<p>Two colours, coated stock. Identical.</p>' });
  await page.waitForTimeout(950);
  assert.equal(await otherVersion(page).count(), 0);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.includes('task-description'))), false);
});

test('description refused on a deleted project stays available without an automatic retry', async (t) => {
  const error = 'This project has been deleted.';
  const { page } = await open(t, { at: AT_T4, refused: { 'PATCH /api/tasks/t4': { status: 409, body: { code: 'PROJECT_DELETED', error } } } });
  await typeAtEnd(page, ' Unsent.');
  await panelOf(page).getByText(error).waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="Task description"]')?.getAttribute('aria-readonly') === 'true');
  assert.equal(await descriptionOf(page).getAttribute('contenteditable'), 'false');
  await page.evaluate(() => { (window as any).__deftTestData.tasks[0].project_deleted = true; });
  await panelOf(page).getByRole('button', { name: 'Close task' }).click();
  assert.equal(await page.getByText(/Open the task again to finish/).count(), 0);
  await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
  await descriptionOf(page).getByText('Unsent.').waitFor();
  assert.equal(await descriptionOf(page).getAttribute('contenteditable'), 'false');
  assert.equal(await descriptionOf(page).isEditable(), false);
  await page.waitForTimeout(950);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
  await works(page);
  await page.evaluate(() => { (window as any).__deftTestData.tasks[0].project_deleted = false; });
  await panelOf(page).getByRole('button', { name: 'Retry', exact: true }).click();
  await panelOf(page).getByRole('button', { name: 'Save description' }).waitFor();
  assert.equal(await descriptionOf(page).getAttribute('aria-readonly'), 'false');
  assert.equal(await descriptionOf(page).isEditable(), true);
  assert.match(await descriptionOf(page).textContent(), /Unsent/);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
});

test('description save notices belong to the task that loaded the draft and to its session', async (t) => {
  for (const signOut of [true, false]) {
    const { page } = await open(t, { at: AT_T4, refused: { 'PATCH /api/tasks/t4': 'network-error' } });
    await typeAtEnd(page, ' Draft.');
    await panelOf(page).getByText('Description not saved. Try again before leaving.').waitFor();
    await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    await page.getByText(/Open the task again to finish/).first().waitFor();
    await page.locator('[data-toast-close]').first().click();
    await hold(page, 'PATCH /api/tasks/t4');
    await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
    await page.waitForFunction(() => (window as any).__deftApiCalls.filter((c: any) => c.method === 'PATCH').length >= 2);
    await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    if (signOut) await page.evaluate(() => (window as any).__endSession());
    await letGo(page);
    await page.waitForTimeout(150);
    const notices = await page.getByText(/Open the task again to finish/).allTextContents();
    assert.deepEqual(notices, signOut ? [] : ['Your description for FEST-4 is not saved yet. Open the task again to finish it.']);
  }
});

test('description saved before a lost response is reconciled on the live read', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, url: string, full: string) => {
      const response = before(method, url, full);
      if (method === 'PATCH' && url === '/api/tasks/t4') return 'network-error';
      return response;
    };
  });
  await typeAtEnd(page, ' Delivered.');
  await panelOf(page).getByText('Description not saved. Try again before leaving.').waitFor();
  await elsewhere(page, {});
  await panelOf(page).getByText('Description saved').waitFor();
  assert.equal(await otherVersion(page).count(), 0);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
});

test('a refused reaction reports the deleted project and rolls back', async (t) => {
  const error = 'This project has been deleted.';
  const { page } = await open(t, { at: AT_T4, refused: { 'POST /api/tasks/t4/reactions': { status: 409, body: { code: 'PROJECT_DELETED', error } } } });
  const react = panelOf(page).getByTitle('React with 👍');
  await react.click();
  await page.getByRole('region', { name: 'Messages' }).getByText(error).waitFor({ timeout: 2000 });
  await react.waitFor();
  assert.equal(await page.locator('[data-toast]').count(), 1, 'one message');
});

test('a reaction on a task that was not saved goes back and says so, once', async (t) => {
  for (const answer of [{ status: 500, body: { error: 'Unavailable' } }, 'network-error']) for (const mine of [false, true]) {
    const { page, errors } = await open(t, { at: AT_T4,
      answers: { 'GET /api/tasks/t4/reactions': mine ? [{ emoji: '👍', count: 1, mine: true }] : [] },
      refused: { [mine ? `DELETE /api/tasks/t4/reactions/${encodeURIComponent('👍')}` : 'POST /api/tasks/t4/reactions']: answer } });
    const react = mine ? panelOf(page).getByRole('button', { name: '👍 1' }) : panelOf(page).getByTitle('React with 👍');
    await react.click();
    await page.getByText(mine ? "Couldn't remove your reaction. Try again." : "Couldn't add your reaction. Try again.", { exact: true }).waitFor();
    await react.waitFor();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('[data-toast]').count(), 1, 'one message');
    await works(page);
    await panelOf(page).getByTitle('React with 🎉').click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('[data-toast]').count(), 1, 'another one that is saved leaves the message');
    await react.click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator('[data-toast]').count(), 0, 'a saved one says nothing, and takes the message away');
    assert.deepEqual(errors, []);
  }
});

test('a board drop outside the board or behind an open task makes no change', async (t) => {
  for (const overPanel of [false, true]) {
    const { page } = await open(t, { width: 960, at: overPanel ? AT_T4 : undefined });
    const card = page.locator('[data-task-card="t4"]').first();
    if (overPanel) await heading(page, 'Saddle stitch and trim').waitFor();
    await card.hover();
    const grip = await box(card.getByLabel('Drag to move task'));
    await page.mouse.move(grip.x + 5, grip.y + 5);
    await page.mouse.down();
    await page.mouse.move(grip.x + 20, grip.y + 20, { steps: 3 });
    await page.mouse.move(790, overPanel ? grip.y : 12, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  }
});

test('a board drop in the left gap ignores a column scrolled completely out of view', async (t) => {
  // At this width the six minimum-width columns can scroll far enough to hide two.
  const { page } = await open(t, { width: 768, tasks: [task(4, 'Trim', 'in_progress')] });
  const target = column(page, 'in_progress');
  const x = await target.evaluate((node: HTMLElement) => {
    const board = node.parentElement!;
    const edge = board.getBoundingClientRect().left;
    const previous = board.querySelector('[data-column="todo"]')!.getBoundingClientRect();
    board.scrollLeft += Math.ceil(previous.right - edge);
    // Freeze only edge auto-scroll to keep the boundary exactly at the preceding column.
    board.scrollBy = () => {};
    return edge + 1;
  });
  const card = page.locator('[data-task-card="t4"]').first();
  await card.hover();
  const grip = await box(card.getByLabel('Drag to move task'));
  await page.mouse.move(grip.x + 5, grip.y + 5);
  await page.mouse.down();
  await page.mouse.move(grip.x + 20, grip.y + 20, { steps: 3 });
  await page.mouse.move(x, grip.y, { steps: 3 });
  const hidden = await column(page, 'todo').evaluate((el: Element) => el.getBoundingClientRect().right <= el.parentElement!.getBoundingClientRect().left);
  await page.mouse.up();
  await page.waitForTimeout(200);
  assert.equal(hidden, true);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
});

test('a refused tag change leaves the task tags alone and explains why', async (t) => {
  const error = 'This project has been deleted.';
  const gone = { status: 409, body: { error, code: 'PROJECT_DELETED' } };
  const applied = { id: 'start', name: 'starts', color: '#111111' };
  const next = { id: 'next', name: 'ends', color: '#111111' };
  const { page } = await open(t, { at: AT_T4, answers: {
    'GET /api/tags/entity/task/t4': [applied], 'GET /api/tags': [applied, next],
  }, refused: { 'POST /api/tags/next/apply': gone, 'DELETE /api/tags/start/apply': gone } });
  const panel = panelOf(page);
  const remove = panel.getByRole('button', { name: 'Remove starts' });
  await remove.click();
  const notice = page.getByRole('region', { name: 'Messages' }).getByText(error);
  await notice.first().waitFor();
  await remove.waitFor();
  await page.locator('[data-toast-close]').first().click();
  await panel.getByRole('button', { name: 'Tag', exact: true }).click();
  await page.getByRole('button', { name: '#ends' }).click();
  await notice.first().waitFor();
  assert.equal(await panel.getByRole('button', { name: 'Remove ends' }).count(), 0);
});

test('a description cannot be sent after another tab changes the signed-in person', async (t) => {
  const { page } = await open(t, { at: AT_T4 });
  await typeAtEnd(page, ' Private change.');
  const next = `${part({ alg: 'none' })}.${part({ id: 'u-mei', org_id: 'org-1', sid: 'next-session' })}.x`;
  await page.evaluate((value: string) => localStorage.setItem('deft-access-token', value), next);
  await page.waitForTimeout(1050);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
});

test('a picture alone is a description in a conflict and in the copy after access ends', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  const photo = '<p><img src="/api/files/1" alt="Proof"></p>';
  await typeAtEnd(page, ' Mine.');
  await elsewhere(page, { description: photo });
  await otherVersion(page).getByAltText('Proof').waitFor({ state: 'attached' });
  await panelOf(page).getByRole('button', { name: 'Close task' }).click();
  await page.evaluate((html: string) => {
    // A previous editor saved a picture-only draft, then access to this task ended.
    const key = Object.keys(sessionStorage).find(k => k.includes('task-description'))!;
    const stored = JSON.parse(sessionStorage.getItem(key)!);
    stored.doc.attrs.html = html;
    sessionStorage.setItem(key, JSON.stringify(stored));
    (window as any).__deftTestData.refused['GET /api/tasks/t4'] = { status: 403, body: {} };
  }, photo);
  await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
  await panelOf(page).getByRole('group', { name: 'Your description, not saved' }).getByAltText('Proof').waitFor({ state: 'attached' });
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
});

test('a refusal after closing a description gives one named notice and a way to copy it', async (t) => {
  for (const status of [403, 404, 409]) {
    const body = status === 409 ? { code: 'PROJECT_DELETED', error: 'This project has been deleted.' } : {};
    const { page } = await open(t, { at: AT_T4, refused: { 'PATCH /api/tasks/t4': { status, body } } });
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: {
        async writeText(text: string) { (window as any).__copiedText = text; },
      } });
    });
    await hold(page, 'PATCH /api/tasks/t4');
    await typeAtEnd(page, ' To copy.');
    await page.waitForFunction(() => (window as any).__deftLastPatch?.description);
    await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    await letGo(page);
    const notices = page.getByRole('region', { name: 'Messages' });
    const action = notices.getByRole('button', { name: 'Copy description' });
    await action.waitFor();
    assert.equal(await action.count(), 1);
    assert.match(await notices.innerText(), /FEST-4.*Saddle stitch and trim/);
    await action.click();
    await page.waitForFunction(() => (window as any).__copiedText?.endsWith('To copy.'));
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
  }
});

test('a late read on returning to a description cannot undo the save that just finished', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, width: 1440 });
  await hold(page, 'PATCH /api/tasks/t4');
  await typeAtEnd(page, ' First.');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.description);
  await page.locator('[data-task-card="t3"]').first().click();
  await heading(page, 'Print run on Press 2').waitFor();
  await page.evaluate(() => {
    const w = window as any;
    const before = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, path: string, full: string) => {
      const answer = before(method, path, full);
      if (method !== 'GET' || path !== '/api/tasks/t4') return answer;
      w.__deftApiOverride = before;
      const earlier = structuredClone(answer);
      return new Promise(resolve => { w.__releaseRead = () => resolve(earlier); });
    };
  });
  await page.locator('[data-task-card="t4"]').first().click();
  await page.waitForFunction(() => !!(window as any).__releaseRead);
  await letGo(page);
  await page.waitForFunction(() => (window as any).__deftTestData.tasks[0].description.includes('First.'));
  await page.evaluate(() => (window as any).__releaseRead());
  await heading(page, 'Saddle stitch and trim').waitFor();
  await descriptionOf(page).waitFor();
  assert.match(await descriptionOf(page).textContent(), /First\./);
});

test('reopening a description queues the next edit behind its original save without a stale toast', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, width: 1440 });
  await hold(page, 'PATCH /api/tasks/t4');
  await typeAtEnd(page, ' First.');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.description);
  await page.locator('[data-task-card="t3"]').first().click();
  await heading(page, 'Print run on Press 2').waitFor();
  await page.locator('[data-task-card="t4"]').first().click();
  await heading(page, 'Saddle stitch and trim').waitFor();
  const reopened = descriptionOf(page);
  await reopened.getByText('First.').waitFor();
  await reopened.focus();
  await page.keyboard.press('Control+End');
  await page.waitForFunction(() => {
    const caret = window.getSelection();
    return caret?.isCollapsed && caret.focusNode?.textContent?.endsWith('First.') && caret.focusOffset === caret.focusNode.textContent.length;
  });
  await page.keyboard.type(' Second.');
  await page.waitForTimeout(950);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
  await letGo(page);
  await panelOf(page).getByText('Description saved').waitFor();
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 2);
  assert.match(await onServer(page), /First\. Second\./);
  assert.equal(await page.getByText(/Open the task again to finish/).count(), 0);
});

test('a restored description stays unsaved until the person saves or discards the draft', async (t) => {
  for (const discard of [true, false]) {
    const error = 'This project has been deleted.';
    const { page } = await open(t, { at: AT_T4, keeps: true,
      refused: { 'PATCH /api/tasks/t4': { status: 409, body: { code: 'PROJECT_DELETED', error } } } });
    await typeAtEnd(page, ' Unsent.');
    await panelOf(page).getByText(error).waitFor();
    await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    await works(page);
    await page.getByRole('button', { name: 'Open FEST-4: Saddle stitch and trim' }).click();
    await descriptionOf(page).getByText('Unsent.').waitFor();
    assert.equal(await descriptionOf(page).isEditable(), true);
    await page.waitForTimeout(950);
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
    await panelOf(page).getByRole('button', { name: discard ? 'Discard' : 'Save description', exact: true }).click();
    if (!discard) await panelOf(page).getByText('Description saved').waitFor();
    await page.waitForFunction((keep: boolean) => document.querySelector('[aria-label="Task description"]')?.textContent?.includes('Unsent.') === keep, !discard);
    assert.equal((await onServer(page)).includes('Unsent.'), !discard);
    assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.includes('task-description'))), false);
  }
});

test('Retry after a description refusal offers a choice if someone else changed the task', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': { status: 403, body: {} } } });
  await typeAtEnd(page, ' My words.');
  await panelOf(page).getByRole('group', { name: 'Your description, not saved' }).waitFor();
  await works(page);
  await elsewhere(page, { description: '<p>Someone else wrote this.</p>' }, '');
  await panelOf(page).getByRole('button', { name: 'Retry' }).click();
  await otherVersion(page).getByText('Someone else wrote this.').waitFor();
  assert.match(await descriptionOf(page).textContent(), /My words/);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
  await otherVersion(page).getByRole('button', { name: 'Keep both' }).click();
  await panelOf(page).getByText('Description saved').waitFor();
  assert.match(await onServer(page), /My words.*Someone else/);
});

test('a slow task read cannot replace a newer description in the conflict box', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await hold(page, 'GET /api/tasks/t4');
  const reads = await sent(page, 'GET', '/api/tasks/t4');
  await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4', project_id: 'p1' }));
  await page.waitForFunction((before: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path.split('?')[0] === '/api/tasks/t4').length > before, reads);
  await typeAtEnd(page, ' Mine.');
  await elsewhere(page, { description: '<p>New version from a teammate.</p>' }, '');
  const conflict = otherVersion(page);
  await conflict.getByText('New version from a teammate.').waitFor();
  await page.evaluate(() => {
    const data = (window as any).__deftTestData;
    data.answers['GET /api/tasks/t4'] = { ...data.tasks[0], description: '<p>Old text.</p>', title: 'Delayed read arrived', updated_at: '2026-12-01T09:00:00.500Z' };
  });
  await letGo(page);
  await heading(page, 'Delayed read arrived').waitFor();
  assert.match(await conflict.innerText(), /New version from a teammate/);
  await page.evaluate(() => {
    const data = (window as any).__deftTestData;
    Object.assign(data.answers['GET /api/tasks/t4'], { title: 'Same version arrived', updated_at: data.tasks[0].updated_at });
    (window as any).__deftDeliver('task:description_changed', { id: 't4', project_id: 'p1' });
  });
  await heading(page, 'Same version arrived').waitFor();
  assert.match(await conflict.innerText(), /New version from a teammate/);
  await conflict.getByRole('button', { name: 'Keep both' }).click();
  await panelOf(page).getByText('Description saved').waitFor();
  assert.match(await onServer(page), /Mine.*New version from a teammate/);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 2);
});

test('a description refused after closing can be copied without clipboard access', async (t) => {
  const { page } = await open(t, { at: AT_T4, refused: { 'PATCH /api/tasks/t4': { status: 403, body: {} } } });
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
    Object.defineProperty(document, 'execCommand', { value(command: string) {
      const field = document.activeElement;
      if (command !== 'copy' || !(field instanceof HTMLTextAreaElement)) return false;
      (window as any).__copiedText = field.value.slice(field.selectionStart, field.selectionEnd);
      return true;
    } });
  });
  await hold(page, 'PATCH /api/tasks/t4');
  await typeAtEnd(page, ' Keep this.');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.description);
  await panelOf(page).getByRole('button', { name: 'Close task' }).click();
  await letGo(page);
  await page.getByRole('button', { name: 'Copy description' }).click();
  await page.waitForFunction(() => (window as any).__copiedText?.endsWith('Keep this.'));
  assert.equal(await page.locator('textarea').filter({ hasText: 'Keep this.' }).count(), 0);
});

test('a refused description the browser does not copy is shown to copy by hand, and its notice stays for another try', async (t) => {
  const { page } = await open(t, { at: AT_T4, refused: { 'PATCH /api/tasks/t4': { status: 403, body: {} } } });
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
    document.execCommand = () => false;
  });
  await hold(page, 'PATCH /api/tasks/t4');
  await typeAtEnd(page, ' Keep this.');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.description);
  await panelOf(page).getByRole('button', { name: 'Close task' }).click();
  await letGo(page);
  const notices = page.getByRole('region', { name: 'Messages' });
  await notices.getByRole('button', { name: 'Copy description' }).click();
  const byHand = page.getByRole('dialog', { name: 'Couldn’t copy' });
  await byHand.waitFor();
  await page.waitForTimeout(400);
  assert.match(await byHand.getByLabel('Text to copy').inputValue(), /Keep this\.$/);
  assert.doesNotMatch(await notices.innerText(), /did not work/);
  await page.keyboard.press('Escape');
  await byHand.waitFor({ state: 'detached' });
  await notices.getByRole('button', { name: 'Copy description' }).click();
  await byHand.waitFor();
});

test('a cleared description refused after closing offers no empty copy', async (t) => {
  const { page } = await open(t, { at: AT_T4, refused: { 'PATCH /api/tasks/t4': { status: 404, body: {} } } });
  await hold(page, 'PATCH /api/tasks/t4');
  await descriptionOf(page).focus();
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Backspace');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.description === '<p></p>');
  await panelOf(page).getByRole('button', { name: 'Close task' }).click();
  await letGo(page);
  const notices = page.getByRole('region', { name: 'Messages' });
  await notices.getByText(/FEST-4.*was not saved/).waitFor();
  assert.equal(await notices.getByRole('button', { name: 'Copy description' }).count(), 0);
});

test('an older read in the same millisecond cannot replace a newer description', async (t) => {
  const current = { ...TASKS[0]!, updated_at: '2026-12-01T09:00:00.123900Z' };
  const { page } = await open(t, { at: AT_T4, tasks: [current] });
  await descriptionOf(page).getByText('Two colours').waitFor();
  await page.evaluate(() => {
    const data = (window as any).__deftTestData;
    data.answers['GET /api/tasks/t4'] = {
      ...data.tasks[0], title: 'Earlier read arrived', description: '<p>Old words.</p>', updated_at: '2026-12-01T09:00:00.123100Z',
    };
    (window as any).__deftDeliver('task:description_changed', { id: 't4', project_id: 'p1' });
  });
  await heading(page, 'Earlier read arrived').waitFor();
  assert.match(await descriptionOf(page).textContent(), /Two colours/);
});

test('Discard then Retry keeps the description read-only until the deleted project returns', async (t) => {
  const error = 'This project has been deleted.';
  const { page } = await open(t, { at: AT_T4, refused: { 'PATCH /api/tasks/t4': { status: 409, body: { code: 'PROJECT_DELETED', error } } } });
  await typeAtEnd(page, ' Unsent.');
  const panel = panelOf(page);
  await panel.getByText(error).waitFor();
  await panel.getByRole('button', { name: 'Discard', exact: true }).click();
  await page.evaluate(() => Object.assign((window as any).__deftTestData.tasks[0], { project_deleted: true, title: 'Still deleted' }));
  await panel.getByRole('button', { name: 'Retry', exact: true }).click();
  await heading(page, 'Still deleted').waitFor();
  await descriptionOf(page).waitFor();
  assert.equal(await descriptionOf(page).isEditable(), false);
  assert.equal(await panel.getByText(error).count(), 1);
  assert.doesNotMatch(await descriptionOf(page).textContent(), /Unsent/);
  await page.evaluate(() => Object.assign((window as any).__deftTestData.tasks[0], { project_deleted: false, title: 'Restored' }));
  await panel.getByRole('button', { name: 'Retry', exact: true }).click();
  await heading(page, 'Restored').waitFor();
  assert.equal(await descriptionOf(page).isEditable(), true);
  assert.equal(await panel.getByText(error).count(), 0);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
});

// ── Removing a file from a task ──────────────────────────────────────────────

const FILES = 'GET /api/tasks/t4/attachments';
const REMOVE = 'DELETE /api/tasks/t4/attachments/f1';
const attached = (id: string, filename: string, can_remove: boolean) => ({ id, filename, mime_type: 'application/pdf', size_bytes: 12, storage_key: id, created_at: '2026-12-01T09:00:00.000Z', can_remove });
const MINE = attached('f1', 'proof.pdf', true);
const THEIRS = attached('f2', 'quote.pdf', false);
const openFiles = async (t: any, options: Options = {}) => {
  const opened = await open(t, { at: AT_T4, answers: { [FILES]: [MINE, THEIRS] }, ...options });
  await panelOf(opened.page).getByRole('tab', { name: /^Attachments/ }).click();
  await panelOf(opened.page).getByRole('button', { name: 'quote.pdf', exact: true }).waitFor();
  return opened;
};
const fileRow = (page: any, name: string) => panelOf(page).getByRole('listitem').filter({ hasText: name });
const askToRemove = async (page: any) => {
  await panelOf(page).getByRole('button', { name: 'Remove proof.pdf' }).click();
  const ask = page.getByRole('dialog', { name: 'Remove this file?' }).or(page.getByRole('alertdialog', { name: 'Remove this file?' }));
  await ask.getByText('"proof.pdf" will be removed from this task. This can\'t be undone.').waitFor();
  return ask;
};
const filesNow = (page: any, files: unknown[]) => page.evaluate(([key, rows]: any[]) => { (window as any).__deftTestData.answers[key] = rows; }, [FILES, files]);

test('the bin is only beside a file this person may remove, it asks first, and the file goes once the server said yes', async (t) => {
  const { page, errors } = await openFiles(t);
  assert.equal(await panelOf(page).getByRole('button', { name: /^Remove / }).count(), 1);
  await (await askToRemove(page)).getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await sent(page, 'DELETE', '/api/tasks/t4/attachments/f1'), 0);
  assert.equal(await fileRow(page, 'proof.pdf').count(), 1);

  await hold(page, REMOVE);
  await (await askToRemove(page)).getByRole('button', { name: 'Remove' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.method === 'DELETE'));
  await page.waitForTimeout(100);
  assert.equal(await fileRow(page, 'proof.pdf').count(), 1, 'it stays until the server answers');
  await filesNow(page, [THEIRS]);
  await letGo(page);
  await fileRow(page, 'proof.pdf').waitFor({ state: 'detached' });
  assert.equal(await fileRow(page, 'quote.pdf').count(), 1);
  assert.equal(await sent(page, 'DELETE', '/api/tasks/t4/attachments/f1'), 1);
  assert.deepEqual(errors, []);
});

test('a file that could not be removed stays, and a message says so', async (t) => {
  const refusals: Array<[unknown, string]> = [
    [{ status: 500, body: { error: 'Failed to remove file' } }, '"proof.pdf" could not be removed. Try again.'],
    [{ status: 404, body: { error: 'File not found', code: 'NOT_FOUND' } }, '"proof.pdf" could not be removed. It may be gone already, or you may no longer be allowed to remove it.'],
    [{ status: 409, body: { error: 'This project has been deleted.', code: 'PROJECT_DELETED' } }, 'This project has been deleted.'],
    ['network-error', '"proof.pdf" could not be removed. Check your connection and try again.'],
  ];
  for (const [answer, words] of refusals) {
    const { page, errors } = await openFiles(t, { refused: { [REMOVE]: answer } });
    await (await askToRemove(page)).getByRole('button', { name: 'Remove' }).click();
    await page.getByText(words, { exact: true }).waitFor();
    assert.equal(await fileRow(page, 'proof.pdf').count(), 1, words);
    await works(page);
    await (await askToRemove(page)).getByRole('button', { name: 'Remove' }).click();
    await fileRow(page, 'proof.pdf').waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  }
});

test('a file removed on another screen leaves this one, and an older answer does not bring it back', async (t) => {
  const { page, errors } = await openFiles(t);
  const removedElsewhere = () => page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4', project_id: 'p1', changed_fields: ['attachments'] }));
  // A read that is slow, and still holds both files.
  await page.evaluate(([key, rows]: any[]) => {
    const { __deftApiOverride: answer } = window as any;
    let first = true;
    (window as any).__deftApiOverride = (method: string, bare: string, full: string) => {
      if (`${method} ${bare}` !== key || !first) return answer(method, bare, full);
      first = false;
      return new Promise((resolve) => { (window as any).__oldAnswer = () => resolve({ body: rows }); });
    };
  }, [FILES, [MINE, THEIRS]]);
  await removedElsewhere();
  await page.waitForFunction(() => (window as any).__oldAnswer);
  await filesNow(page, [THEIRS]);
  await removedElsewhere();
  await fileRow(page, 'proof.pdf').waitFor({ state: 'detached' });
  await page.evaluate(() => (window as any).__oldAnswer());
  await page.waitForTimeout(100);
  assert.equal(await fileRow(page, 'proof.pdf').count(), 0);
  assert.equal(await fileRow(page, 'quote.pdf').count(), 1);
  // A change to something else in the task does not read the files again.
  const reads = await sent(page, 'GET', '/api/tasks/t4/attachments');
  await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4', project_id: 'p1', changed_fields: ['status'] }));
  await page.waitForTimeout(100);
  assert.equal(await sent(page, 'GET', '/api/tasks/t4/attachments'), reads);
  assert.deepEqual(errors, []);
});

test('a file just added can be removed at once, and stays while the list is read again', async (t) => {
  const { page } = await openFiles(t, { answers: { [FILES]: [THEIRS] } });
  await page.route(/\/api\/upload\?/, (route: any) => route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 'f1', name: 'proof.pdf', type: 'application/pdf', size: 12, url: 'proof' }) }));
  await hold(page, FILES);
  await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4', changed_fields: ['attachments'] }));
  await panelOf(page).locator('input[type="file"]').setInputFiles({ name: 'proof.pdf', mimeType: 'application/pdf', buffer: Buffer.from('twelve bytes') });
  await panelOf(page).getByRole('button', { name: 'Remove proof.pdf' }).waitFor();
  await letGo(page);
  await page.waitForTimeout(100);
  await (await askToRemove(page)).getByRole('button', { name: 'Remove' }).click();
  await fileRow(page, 'proof.pdf').waitFor({ state: 'detached' });
  assert.equal(await fileRow(page, 'quote.pdf').count(), 1);
});

test('a date typed into the task table is saved once, when the typing ends', async (t) => {
  const tasks = [{ ...task(4, 'Saddle stitch and trim', 'todo'), due_date: '2026-11-05T00:00:00.000Z' }, TASKS[1]];
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table', tasks, keeps: true });
  const { keyboard } = page;
  const keys = await dateKeys(page);
  const saves = () => sent(page, 'PATCH', '/api/tasks/t4');
  const last = () => page.evaluate(() => (window as any).__deftLastPatch);
  const saved = (count: number) => page.waitForFunction((n: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'PATCH').length === n, count);
  const due = page.getByLabel('Due date for Saddle stitch and trim', { exact: true });
  await due.focus();
  await keyboard.type(keys('2026-12-26'), { delay: 20 });
  assert.equal(await saves(), 0, 'nothing is saved on the way');
  await keyboard.press('Enter');
  await saved(1);
  assert.equal((await last()).due_date, '2026-12-26');
  await page.waitForFunction(() => (document.querySelector('[aria-label="Due date for Saddle stitch and trim"]') as HTMLInputElement).value === '2026-12-26');

  const start = page.getByLabel('Start date for Saddle stitch and trim', { exact: true });
  await start.focus();
  await keyboard.type(keys('26-12-01'), { delay: 20 });
  await page.getByLabel('Due date for Print run on Press 2', { exact: true }).focus();
  await saved(2);
  assert.equal((await last()).start_date, '2026-12-01');

  // Half typed, or taken back with Escape: the old date stands and nothing is sent.
  await page.waitForFunction(() => !(document.querySelector('[aria-label="Due date for Saddle stitch and trim"]') as HTMLInputElement).disabled);
  await due.focus();
  await keyboard.press('Backspace');
  await start.focus();
  assert.equal(await due.inputValue(), '2026-12-26');
  await due.focus();
  await keyboard.type(keys('2027-01-15').slice(0, 4));
  await keyboard.press('Escape');
  assert.equal(await due.inputValue(), '2026-12-26');
  await start.focus();
  assert.equal(await saves(), 2);

  // One chosen in the calendar, as the browser hands it over, is saved at once.
  await due.fill('2026-12-30');
  await saved(3);
  assert.equal((await last()).due_date, '2026-12-30');

  // Year first, as Deft writes dates: the same date whatever order the browser has; no whole date changes nothing.
  await page.waitForFunction(() => !(document.querySelector('[aria-label="Due date for Saddle stitch and trim"]') as HTMLInputElement).disabled);
  await start.focus();
  await due.focus();
  await keyboard.type('2027-02-28', { delay: 20 });
  assert.equal(await due.inputValue(), '2027-02-28');
  await keyboard.press('Enter');
  await saved(4);
  assert.equal((await last()).due_date, '2027-02-28');
  await page.waitForFunction(() => {
    const field = document.querySelector('[aria-label="Due date for Saddle stitch and trim"]') as HTMLInputElement;
    return !field.disabled && field.type === 'date' && field.value === '2027-02-28';
  });
  await start.focus();
  await due.focus();
  await keyboard.type('2027-03-', { delay: 20 });
  await start.focus();
  assert.deepEqual([await due.inputValue(), await due.getAttribute('type')], ['2027-02-28', 'date']);
  assert.equal(await saves(), 4);
  assert.deepEqual(errors, []);
});

test('a date typed into the due date filter stays as typed, and the list follows whole dates only', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table' });
  await page.getByRole('row', { name: /Saddle stitch and trim/ }).waitFor();
  const keys = await dateKeys(page);
  await page.getByRole('button', { name: /^Due/ }).first().click();
  const from = page.getByLabel('From', { exact: true });
  await from.focus();
  await page.keyboard.type(keys('2026-12-26'), { delay: 60 });
  assert.equal(await from.inputValue(), '2026-12-26');
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_from=2026-12-26')));
  const asked = await page.evaluate(() => (window as any).__deftApiCalls.map((c: any) => /date_from=([^&]*)/.exec(c.path)?.[1]).filter(Boolean));
  assert.ok(asked.every((date: string) => date.startsWith('2026')), asked.join(' '));
  const to = page.getByLabel('To', { exact: true });
  await to.focus();
  await page.keyboard.type('2027-01-15', { delay: 60 });
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_to=2027-01-15')));
  await page.keyboard.press('Tab');
  assert.deepEqual([await to.inputValue(), await to.getAttribute('type'), await from.inputValue()], ['2027-01-15', 'date', '2026-12-26']);
  const until = await page.evaluate(() => (window as any).__deftApiCalls.map((c: any) => /date_to=([^&]*)/.exec(c.path)?.[1]).filter(Boolean));
  assert.ok(until.every((date: string) => date === '2027-01-15'), until.join(' '));
  assert.deepEqual(errors, []);
});

const REQUEST = {
  id: 'r1', status: 'waiting', version: 'f1', changed: null, person: { id: 'u-priya', name: 'Priya Shah' }, asked_by: { id: 'u-leo', name: 'Leo Brandt' },
  file: { id: 'f1', name: 'poster.pdf' }, note: 'Print tonight', comment: null, asked_at: '2026-12-01T09:00:00.000Z', closed_at: null, person_unavailable: false, can_answer: true, can_take_back: false,
};
const SIGNED = { ...REQUEST, status: 'signed_off', closed_at: '2026-12-02T09:00:00.000Z', can_answer: false };
const POSTER = { id: 'f1', filename: 'poster.pdf', mime_type: 'application/pdf', size_bytes: 2048, storage_key: 'k', created_at: '2026-12-01T09:00:00.000Z', can_remove: true };
const answers = (page: any, next: Record<string, unknown>) => page.evaluate((more: any) => { Object.assign((window as any).__deftTestData.answers, more); }, next);
const cardMark = (page: any) => page.locator('[data-task-card="t4"] [data-sign-off]').first();
const OPEN_TASK = '/tasks?project=p1&view=board&task=FEST-4';

test('after a change here the open task and its card say Changed since, without the live connection', async (t) => {
  for (const change of ['title', 'file'] as const) {
    const changed = { ...SIGNED, changed: change === 'file' ? 'file_gone' : 'text', file: change === 'file' ? { id: null, name: 'poster.pdf' } : null };
    const { page, errors } = await open(t, {
      at: OPEN_TASK, tasks: [{ ...TASKS[0], sign_off: { state: 'signed_off', person_name: 'Priya Shah' } }, ...TASKS.slice(1)],
      answers: { 'GET /api/tasks/t4/sign-offs': { requests: [{ ...SIGNED, ...(change === 'title' ? { file: null } : {}) }], can_ask: true }, 'GET /api/tasks/t4/attachments': [POSTER] },
    });
    const panel = panelOf(page);
    await panel.getByText(/^Signed off by Priya Shah on Dec 2/).waitFor();
    assert.equal(await cardMark(page).getAttribute('data-sign-off'), 'signed_off');
    await answers(page, { 'GET /api/tasks/t4/sign-offs': { requests: [changed], can_ask: true } });
    if (change === 'title') {
      await panel.getByRole('tab', { name: /^Activity/ }).click();
      await panel.getByText('No activity yet').waitFor();
      await answers(page, { 'GET /api/tasks/t4/activity': [{ id: 'a1', action: 'title_changed', field: 'title', old_value: 'Saddle stitch and trim', new_value: 'Fold and trim', user_name: 'Priya Shah', user_id: 'u-priya', created_at: '2026-12-03T09:00:00.000Z' }] });
      await panel.getByRole('heading', { name: 'Saddle stitch and trim', exact: true }).click();
      await panel.getByLabel('Task title').fill('Fold and trim');
      await panel.getByText('Saddle stitch and trim').waitFor();
    } else {
      await panel.getByRole('tab', { name: /^Attachments/ }).click();
      await panel.getByRole('button', { name: 'Remove poster.pdf' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    }
    await panel.getByText(/Changed since/).waitFor();
    await panel.getByRole('button', { name: 'Ask again' }).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-task-card="t4"] [data-sign-off]')?.getAttribute('data-sign-off') === 'changed');
    assert.deepEqual(errors, []);
  }
});

// A task as a server gives it that puts the sign-offs and hours in its answer.
const HOURS = { can_log: true, my_minutes: 60, entries: [{ id: 'e1', day: '2026-12-01', minutes: 60, note: null }], older: 0 };
const TOGETHER = { ...TASKS[0], sign_off: { state: 'signed_off', person_name: 'Priya Shah' }, sign_offs: { requests: [{ ...SIGNED, file: null }], can_ask: true }, time: HOURS };
const patchTask = (page: any, change: Record<string, unknown>) => page.evaluate((fields: any) => {
  Object.assign((window as any).__deftTestData.tasks.find((row: any) => row.id === 't4'), fields);
}, change);
const panelReads = async (page: any) => [await sent(page, 'GET', '/api/tasks/t4'), await sent(page, 'GET', '/api/tasks/t4/sign-offs'), await sent(page, 'GET', '/api/time/tasks/t4')];

test('an open task is one read with its sign-offs and hours, and one more after a change made here', async (t) => {
  for (const connected of [true, false]) {
    const { page, errors } = await open(t, { at: OPEN_TASK, tasks: [TOGETHER, ...TASKS.slice(1)] });
    const panel = panelOf(page);
    await panel.getByText(/^Signed off by Priya Shah on Dec 2/).waitFor();
    await panel.getByRole('button', { name: /1h/ }).waitFor();
    await page.waitForTimeout(200);
    const [opened, ...others] = await panelReads(page);
    assert.deepEqual(others, [0, 0]);
    await page.evaluate((on: boolean) => { (window as any).__deftSocket.connected = on; }, connected);
    await hold(page, 'PATCH /api/tasks/t4');
    await panel.getByRole('heading', { name: 'Saddle stitch and trim', exact: true }).click();
    await panel.getByLabel('Task title').fill('Fold and trim');
    await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.method === 'PATCH'));
    const after = { title: 'Fold and trim', sign_off: { state: 'changed', person_name: 'Priya Shah' }, sign_offs: { requests: [{ ...SIGNED, file: null, changed: 'text' }], can_ask: true } };
    await patchTask(page, after);
    // The message goes out before the answer.
    if (connected) await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4', project_id: 'p1', changed_fields: ['title'] }));
    await letGo(page);
    await panel.getByText(/Changed since/).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-task-card="t4"] [data-sign-off]')?.getAttribute('data-sign-off') === 'changed');
    await page.waitForTimeout(1800);
    assert.deepEqual(await panelReads(page), [opened + 1, 0, 0], connected ? 'connected' : 'not connected');
    assert.deepEqual(errors, []);
  }
});

test('a change that no message tells of is read on its own, and a lost connection reads the task once', async (t) => {
  const { page } = await open(t, { at: OPEN_TASK, tasks: [TOGETHER, ...TASKS.slice(1)] });
  const panel = panelOf(page);
  await panel.getByText(/^Signed off by Priya Shah on Dec 2/).waitFor();
  await page.waitForTimeout(200);
  const [opened] = await panelReads(page);
  await hold(page, 'PATCH /api/tasks/t4');
  await panel.getByRole('heading', { name: 'Saddle stitch and trim', exact: true }).click();
  await panel.getByLabel('Task title').fill('Fold and trim');
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.method === 'PATCH'));
  await patchTask(page, { title: 'Fold and trim', sign_offs: { requests: [{ ...SIGNED, file: null, changed: 'text' }], can_ask: true } });
  await letGo(page);
  await panel.getByText(/Changed since/).waitFor();
  assert.deepEqual(await panelReads(page), [opened + 1, 0, 0]);
  await patchTask(page, { sign_offs: { requests: [SIGNED], can_ask: true } });
  await page.evaluate(() => (window as any).__deftDeliver('presence:init', []));
  await panel.getByText(/For this file/).waitFor();
  assert.deepEqual(await panelReads(page), [opened + 2, 0, 0]);
  // A read that fails says so, and can be tried again.
  await page.evaluate(() => { (window as any).__deftTestData.failing = ['GET /api/tasks/t4']; });
  await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4', project_id: 'p1' }));
  await panel.getByText('This may be out of date.').waitFor();
  await works(page);
  await panel.getByRole('button', { name: 'Try again' }).click();
  await panel.getByText('This may be out of date.').waitFor({ state: 'detached' });
});

test('an answer to a sign-off shows with one read of the task', async (t) => {
  const { page } = await open(t, { at: OPEN_TASK, tasks: [{ ...TOGETHER, sign_offs: { requests: [REQUEST], can_ask: false } }, ...TASKS.slice(1)] });
  const part = panelOf(page).getByRole('region', { name: 'Sign-off' });
  await part.getByText('Waiting for Priya Shah to sign off.').waitFor();
  await page.waitForTimeout(200);
  const [opened] = await panelReads(page);
  await hold(page, 'POST /api/tasks/t4/sign-offs/r1/answer');
  await part.getByRole('button', { name: 'Sign off', exact: true }).click();
  await patchTask(page, { sign_offs: { requests: [SIGNED], can_ask: false } });
  await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4', project_id: 'p1', changed_fields: ['sign_off'] }));
  await letGo(page);
  await part.getByText(/^Signed off by Priya Shah on Dec 2/).waitFor();
  await page.waitForTimeout(1800);
  assert.deepEqual(await panelReads(page), [opened + 1, 0, 0]);
});

test('hours logged on an open task show at once, and an older read of the task does not take them back', async (t) => {
  const { page } = await open(t, { at: OPEN_TASK, tasks: [TOGETHER, ...TASKS.slice(1)] });
  const panel = panelOf(page);
  await panel.getByRole('button', { name: /1h/ }).waitFor();
  // A read of the task begins before the hours are saved and ends after.
  await page.evaluate(() => {
    const w = window as any, before = { ...w.__deftTestData.tasks.find((row: any) => row.id === 't4') };
    w.__late = new Promise((resolve) => { w.__letLate = () => resolve({ body: before }); });
    const answer = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, bare: string, full: string) => { if (method === 'GET' && bare === '/api/tasks/t4' && !w.__held) { w.__held = true; return w.__late; } return answer(method, bare, full); };
    w.__deftDeliver('task:updated', { id: 't4', project_id: 'p1' });
  });
  await page.waitForFunction(() => (window as any).__held);
  await answers(page, { 'POST /api/time/tasks/t4': { entry: { id: 'e2', day: '2026-12-02', minutes: 30, note: null } }, 'GET /api/time/tasks/t4': { ...HOURS, my_minutes: 90, entries: [{ id: 'e2', day: '2026-12-02', minutes: 30, note: null }, ...HOURS.entries] } });
  await panel.getByRole('button', { name: 'Log time' }).click();
  await page.getByRole('dialog').getByLabel('Length').fill('30m');
  await page.getByRole('dialog').getByRole('button', { name: 'Log time' }).click();
  await panel.getByRole('button', { name: /1h 30m/ }).waitFor();
  await page.evaluate(() => (window as any).__letLate());
  await page.waitForTimeout(300);
  assert.equal(await panel.getByRole('button', { name: /1h 30m/ }).count(), 1);
  // A read that begins afterwards counts.
  await patchTask(page, { time: { ...HOURS, my_minutes: 120 } });
  await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4', project_id: 'p1' }));
  await panel.getByRole('button', { name: /2h/ }).waitFor();
});

test('hours and sign-offs that are not for this person are not drawn', async (t) => {
  const { page, errors } = await open(t, { at: OPEN_TASK, tasks: [{ ...TOGETHER, sign_off: null, sign_offs: null, time: null }, ...TASKS.slice(1)] });
  const panel = panelOf(page);
  await heading(page, 'Saddle stitch and trim').waitFor();
  await page.waitForTimeout(200);
  assert.deepEqual([await panel.getByRole('button', { name: 'Log time' }).count(), await panel.getByText('Ask for sign-off').count()], [0, 0]);
  assert.deepEqual((await panelReads(page)).slice(1), [0, 0]);
  assert.deepEqual(errors, []);
});

test('a guest who is asked finds the file and the two buttons on the task, and signs off', async (t) => {
  for (const width of [1190, 390]) {
    const { page, errors } = await open(t, {
      at: OPEN_TASK, width, user: { role: 'guest' }, projects: [{ ...PROJECT, can_add_tasks: false }],
      answers: { 'GET /api/tasks/t4/sign-offs': { requests: [REQUEST], can_ask: false }, 'GET /api/tasks/t4/attachments': [{ ...POSTER, can_remove: false }] },
    });
    const part = panelOf(page).getByRole('region', { name: 'Sign-off' });
    await part.getByText('Waiting for Priya Shah to sign off.').waitFor();
    await part.getByRole('button', { name: 'poster.pdf' }).waitFor();
    await part.getByText('Print tonight').waitFor();
    assert.deepEqual(await part.getByRole('button').allTextContents(), ['poster.pdf', 'Sign off', 'Ask for changes', 'Show history']);
    await answers(page, { 'GET /api/tasks/t4/sign-offs': { requests: [SIGNED], can_ask: false } });
    await part.getByRole('button', { name: 'Sign off', exact: true }).press('Enter');
    await part.getByText(/^Signed off by Priya Shah on Dec 2/).waitFor();
    assert.equal(await sent(page, 'POST', '/api/tasks/t4/sign-offs/r1/answer'), 1);
    assert.deepEqual(await part.getByRole('button').allTextContents(), ['poster.pdf', 'Show history']);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
  }
});

test('a person\'s list is named after them, asks for their tasks and holds what the number counted', async (t) => {
  const { page, errors } = await open(t, {
    at: '/tasks?view=my&person=u-mei&status=backlog,todo,in_progress,in_review&dateTo=2026-12-13',
    answers: { 'GET /api/members': [{ id: 'u-mei', name: 'Mei Tan', avatar_url: null, kind: 'human' }] },
    tasks: [
      { ...task(4, 'Saddle stitch and trim', 'todo'), due_date: '2026-12-13T00:00:00.000Z' }, { ...task(3, 'Print run on Press 2', 'backlog'), due_date: '2026-12-01T00:00:00.000Z' },
      { ...task(5, 'Later', 'todo'), due_date: '2026-12-14T00:00:00.000Z' }, { ...task(6, 'Finished', 'done'), due_date: '2026-12-01T00:00:00.000Z' }, task(7, 'No date', 'todo'),
    ],
  });
  await page.getByRole('heading', { level: 1, name: 'Mei Tan’s tasks' }).waitFor();
  await page.getByText(/^2 tasks.*, filtered$/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Import CSV' }).count(), 0, 'an import is not into a person');
  const asked = await page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.path.startsWith('/api/tasks/my')).map((call: any) => new URLSearchParams(call.path.split('?')[1]).get('person')));
  assert.ok(asked.length > 0 && asked.every((person: string) => person === 'u-mei'), String(asked));
  assert.deepEqual(errors, []);
});

test('the numbers of the Team card open exactly the tasks they count, and the line above speaks of no other day', async (t) => {
  // The workspace is a day ahead of this reader: what its card calls overdue is due today here.
  const day = (offset: number) => new Date(Date.now() + (offset + 1) * 86_400_000).toISOString().slice(0, 10);
  const days = { today: day(0), yesterday: day(-1), week_end: day(7) };
  const due = (id: number, status: string, offset: number | null) => ({ ...task(id, `Task ${id}`, status), due_date: offset === null ? null : `${day(offset)}T00:00:00.000Z` });
  const tasks = [
    due(1, 'todo', -1), due(2, 'backlog', -5), due(3, 'in_progress', 0), due(4, 'backlog', 7), due(5, 'in_review', 8), due(6, 'todo', null), due(7, 'done', 0), due(8, 'cancelled', -1),
  ];
  const opens = { overdue: ['Task 1', 'Task 2'], due_this_week: ['Task 3', 'Task 4'], active: ['Task 1', 'Task 3', 'Task 5', 'Task 6'] } as const;
  for (const [count, titles] of Object.entries(opens)) {
    const { page, errors } = await open(t, {
      at: personTasksHref('u-mei', count as keyof typeof opens, days), tasks,
      answers: { 'GET /api/members': [{ id: 'u-mei', name: 'Mei Tan', avatar_url: null, kind: 'human' }] },
    });
    const line = await page.getByText(new RegExp(`^${titles.length} tasks.*, filtered$`)).innerText();
    if (count !== 'active') assert.equal(line, `${titles.length} tasks, filtered`, count);
    for (const { title } of tasks) assert.equal(await page.getByText(title, { exact: true }).count() > 0, (titles as readonly string[]).includes(title), `${count}: ${title}`);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test('a person\'s list that is not this reader\'s to open says so, and leads to their own', async (t) => {
  const { page } = await open(t, { at: '/tasks?view=my&person=u-mei', refused: { 'GET /api/tasks/my': { status: 403, body: { error: 'No', code: 'FORBIDDEN' } } } });
  await page.getByText('These tasks are not available to you').waitFor();
  await page.evaluate(() => { (window as any).__deftTestData.refused = {}; });
  await page.getByRole('button', { name: 'Open My Tasks' }).click();
  await page.getByRole('heading', { level: 1, name: 'My Tasks' }).waitFor();
  await page.getByText('Saddle stitch and trim').first().waitFor();
});

const messages = (page: any) => page.getByRole('region', { name: 'Messages' });
const refuse = (page: any, refused: Record<string, unknown>) => page.evaluate((r: unknown) => { (window as any).__deftTestData.refused = r; }, refused);
const kept = (page: any, id = 't4') => page.evaluate((one: string) => (window as any).__deftTestData.tasks.find((row: any) => row.id === one), id);
const pick = async (page: any, field: string, value: string) => {
  await panelOf(page).getByRole('group', { name: field, exact: true }).getByRole('button').click();
  await page.getByRole('dialog', { name: field }).getByRole('button', { name: value, exact: true }).click();
};
const fieldOf = (page: any, field: string) => panelOf(page).getByRole('group', { name: field, exact: true });
const titleBox = (page: any) => panelOf(page).getByRole('textbox', { name: 'Task title' });
/** Opens the title for writing, with other words in it. */
const retitle = async (page: any, words: string) => {
  await heading(page, 'Saddle stitch and trim').click();
  await titleBox(page).fill(words);
};
const TITLE_NOT_SAVED = /This title is not saved\./;

test('a comment sent again after a lost answer carries the key of the first, and other words carry their own', async (t) => {
  const { page } = await open(t, { at: AT_T4 });
  // This server keeps every comment by its key, and the first answer to each never arrives.
  await page.evaluate(() => {
    const before = (window as any).__deftApiOverride;
    (window as any).__comments = [];
    (window as any).__deftApiOverride = (method: string, bare: string, full: string) => {
      const all = (window as any).__comments;
      if (method !== 'POST' || bare !== '/api/tasks/t4/comments') return bare === '/api/tasks/t4/comments' ? { body: all.map(({ key, ...row }: any) => row) } : before(method, bare, full);
      const key = (window as any).__deftLastPostKey;
      const known = all.find((row: any) => key && row.key === key);
      if (known) return { status: 201, body: known };
      all.push({ key, id: `c${all.length}`, content: (window as any).__deftLastPost.content, user_id: 'u-priya', user_name: 'Priya Shah', user_avatar: null, created_at: '2026-12-01T09:00:00.000Z' });
      return 'network-error';
    };
  });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  for (let round = 1; round <= 5; round += 1) {
    await panel.getByRole('textbox', { name: 'Add a comment' }).click();
    await page.keyboard.type(round === 5 ? 'Round 4' : `Round ${round}`); // the last two are the same words, written twice
    await panel.getByRole('button', { name: 'Comment', exact: true }).click();
    await panel.getByText(NOT_SAVED).waitFor();
    await panel.getByRole('button', { name: 'Retry' }).click();
    await panel.getByText(NOT_SAVED).waitFor({ state: 'detached' });
    await page.waitForFunction((count: number) => document.querySelectorAll('[id^="task-comment-"]').length === count, round);
  }
  const keys: string[] = await page.evaluate(() => (window as any).__comments.map((row: any) => row.key));
  assert.equal(keys.length, 5, 'one comment for each one written');
  assert.equal(new Set(keys).size, 5);
});

test('a choice that is refused or lost is named with its reason, the field shows what is saved, and Try again saves it', async (t) => {
  const invalid = { status: 400, body: { error: 'Invalid status transition', code: 'INVALID_TRANSITION', current_status: 'backlog', requested_status: 'done', allowed_next_statuses: ['todo'] } };
  for (const [refused, reason] of [
    ['network-error', 'Check your connection and try again.'],
    [{ status: 500, body: { error: 'Failed to update task', code: 'INTERNAL_ERROR' } }, 'The server could not do it. Try again.'],
    [invalid, "A task in Backlog can't go straight to Done. It can go to To Do."],
  ] as const) {
    const { page, errors } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': refused } });
    await heading(page, 'Saddle stitch and trim').waitFor();
    await pick(page, 'Status', 'Done');
    await messages(page).getByText(`Status “Done” was not saved. ${reason}`).waitFor();
    await fieldOf(page, 'Status').getByText('To Do').waitFor();
    await messages(page).getByRole('button', { name: 'Try again' }).click();
    await messages(page).getByText(`“Try again” did not work. ${reason}`).waitFor();
    await works(page);
    await messages(page).getByRole('button', { name: 'Try again' }).click();
    await fieldOf(page, 'Status').getByText('Done').waitFor();
    assert.equal((await kept(page)).status, 'done');
    assert.equal(await messages(page).getByText('was not saved').count(), 0);
    assert.deepEqual(errors, []);
  }
});

test('a later choice of the same field takes the place of the one that was not saved', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error' } });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await pick(page, 'Repeats', 'Weekly');
  await messages(page).getByText('Repeats “Weekly” was not saved.').waitFor();
  await panelOf(page).getByRole('group', { name: 'Size', exact: true }).getByRole('button', { name: 'XL', exact: true }).click();
  await messages(page).getByText('Size “XL” was not saved.').waitFor();
  await works(page);
  await panelOf(page).getByRole('group', { name: 'Size', exact: true }).getByRole('button', { name: 'S', exact: true }).click();
  await messages(page).getByText('Size saved.').waitFor();
  assert.equal(await messages(page).getByText('Size “XL”').count(), 0, 'nothing offers the older choice any more');
  assert.equal(await messages(page).getByText('Repeats “Weekly” was not saved.').count(), 1);
});

test('a change the server holds already, because only its answer was lost, is no refusal', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error' } });
  await retitle(page, 'Saddle stitch by Friday');
  await titleBox(page).press('Enter');
  await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
  await page.evaluate(() => { (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').title = 'Saddle stitch by Friday'; });
  await refuse(page, { 'PATCH /api/tasks/t4': { status: 400, body: { error: 'No fields to update', code: 'NO_CHANGE' } } });
  await panelOf(page).getByRole('button', { name: 'Try again' }).click();
  await heading(page, 'Saddle stitch by Friday').waitFor();
  assert.equal(await panelOf(page).getByText(TITLE_NOT_SAVED).count(), 0);
});

test('a title that is refused or lost stays in the box with its reason, and Try again saves it', async (t) => {
  const sentence = 'Only Mara can rename this task';
  for (const [refused, reason] of [['network-error', 'Check your connection and try again.'], [{ status: 403, body: { error: sentence, code: 'FORBIDDEN' } }, `${sentence}.`]] as const) {
    const { page, errors } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': refused } });
    await retitle(page, 'Saddle stitch by Friday');
    await titleBox(page).press('Enter');
    await panelOf(page).getByRole('alert').getByText(`This title is not saved. ${reason}`).waitFor();
    assert.equal(await titleBox(page).inputValue(), 'Saddle stitch by Friday');
    // A read in the background leaves it alone.
    await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4' }));
    await page.waitForTimeout(100);
    assert.equal(await titleBox(page).inputValue(), 'Saddle stitch by Friday');
    await works(page);
    await panelOf(page).getByRole('button', { name: 'Try again' }).click();
    await heading(page, 'Saddle stitch by Friday').waitFor();
    assert.equal((await kept(page)).title, 'Saddle stitch by Friday');
    assert.deepEqual(errors, []);
  }
});

test('a title that is not saved when the task is closed or another one opened is kept in a message', async (t) => {
  for (const leave of ['close', 'another']) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error' } });
    await retitle(page, 'Saddle stitch by Friday');
    if (leave === 'close') await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    else await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
    await messages(page).getByText('The title “Saddle stitch by Friday” was not saved. Check your connection and try again.').waitFor();
    await works(page);
    await messages(page).getByRole('button', { name: 'Try again' }).click();
    await messages(page).getByText('was not saved').waitFor({ state: 'detached' });
    assert.equal((await kept(page)).title, 'Saddle stitch by Friday');
    if (leave === 'close') assert.equal(await panelOf(page).count(), 0, 'the closed task stays closed');
    else assert.equal(await heading(page, 'Print run on Press 2').count(), 1, 'the other task stays open');
  }
});

test('Escape in the title saves nothing, and takes back what was saved while it was typed', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await retitle(page, 'Something else');
  await titleBox(page).press('Escape');
  await heading(page, 'Saddle stitch and trim').waitFor();
  await page.waitForTimeout(700);
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  assert.equal(await panelOf(page).count(), 1, 'the task stays open');

  await retitle(page, 'Half a new');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.title === 'Half a new');
  await titleBox(page).press('Escape');
  await heading(page, 'Saddle stitch and trim').waitFor();
  assert.equal((await kept(page)).title, 'Saddle stitch and trim');

  // Also while that save is still on its way.
  await hold(page, 'PATCH /api/tasks/t4');
  await retitle(page, 'Half another');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.title === 'Half another');
  await titleBox(page).press('Escape');
  await letGo(page);
  await heading(page, 'Saddle stitch and trim').waitFor();
  assert.equal((await kept(page)).title, 'Saddle stitch and trim');
});

test('Enter saves the title at once, and leaving the page sends what still waits', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await retitle(page, 'Saddle stitch by Friday');
  const waited = Date.now();
  await titleBox(page).press('Enter');
  await heading(page, 'Saddle stitch by Friday').waitFor();
  assert.ok(Date.now() - waited < 450, 'it does not wait for the pause in typing');
  await heading(page, 'Saddle stitch by Friday').click();
  await titleBox(page).fill('Saddle stitch by Monday');
  const title = await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); return (window as any).__deftLastPatch.title; });
  assert.equal(title, 'Saddle stitch by Monday');
});

test('Enter that takes over a word from an input method does not close the title', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await retitle(page, 'Saddle にほん');
  for (const how of [{ isComposing: true }, { keyCode: 229 }]) {
    await titleBox(page).evaluate((box: Element, init: object) => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })), how);
    assert.equal(await titleBox(page).count(), 1);
    assert.equal(await titleBox(page).evaluate((box: Element) => box === document.activeElement), true);
  }
  await titleBox(page).press('Enter');
  await heading(page, 'Saddle にほん').waitFor();
});

test('an open task that is part of a change of many shows the change', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true });
  await fieldOf(page, 'Status').getByText('To Do').waitFor();
  await page.evaluate(() => {
    (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').status = 'in_progress';
    (window as any).__deftDeliver('task:bulk_updated', { task_ids: ['t3', 't4'], project_id: 'p1', changed_fields: ['status'] });
  });
  await fieldOf(page, 'Status').getByText('In Progress').waitFor();
});

const dialogOf = (page: any, name: string) => page.getByRole('dialog', { name });

test('the question before deleting a task names its subtasks and says that they stay', async (t) => {
  const parent = { ...TASKS[0]!, subtask_count: 2, subtasks: [task(9, 'Fold the cover', 'todo'), task(10, 'Order staples', 'done')] };
  const { page } = await open(t, { at: AT_T4, tasks: [parent, ...TASKS.slice(1)] });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await panelOf(page).getByRole('button', { name: 'Task options' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await dialogOf(page, 'Delete this task?').getByText('"Saddle stitch and trim" will be deleted for everyone. Its 2 subtasks stay and become tasks of their own: "Fold the cover", "Order staples". This cannot be undone.').waitFor();
  await dialogOf(page, 'Delete this task?').getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await sent(page, 'DELETE', '/api/tasks/t4'), 0);

  // A task without any says nothing of them; a refusal says why.
  await refuse(page, { 'DELETE /api/tasks/t3': { status: 403, body: { error: 'Only the person who made this task, its assignee, or an owner or admin can delete it', code: 'FORBIDDEN' } } });
  await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
  await heading(page, 'Print run on Press 2').waitFor();
  await panelOf(page).getByRole('button', { name: 'Task options' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await dialogOf(page, 'Delete this task?').getByText('"Print run on Press 2" will be deleted for everyone. This cannot be undone.').waitFor();
  await dialogOf(page, 'Delete this task?').getByRole('button', { name: 'Delete task' }).click();
  await messages(page).getByText('The task was not deleted. Only the person who made this task, its assignee, or an owner or admin can delete it.').waitFor();
});

test('the question before deleting several tasks is in plain words, and a refused change of many says why', async (t) => {
  const tasks = [{ ...TASKS[0]!, subtask_count: 2 }, { ...TASKS[1]!, subtask_count: 1 }, TASKS[2]!];
  const { page } = await open(t, { at: '/tasks?project=p1&view=table', tasks, refused: {
    'PATCH /api/tasks/bulk': { status: 400, body: { error: 'Cannot move every selected task to in_review', code: 'INVALID_STATUS_TRANSITION' } },
  } });
  const select = async () => {
    for (const name of ['Saddle stitch and trim', 'Print run on Press 2']) await page.getByRole('checkbox', { name: `Select ${name}` }).locator('xpath=..').click();
  };
  await page.getByRole('row', { name: /Saddle stitch and trim/ }).waitFor();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await select();
  const bar = page.getByRole('region', { name: 'Selected tasks' });
  await bar.getByRole('button', { name: 'More' }).click();
  await page.getByRole('button', { name: 'Delete selected tasks' }).click();
  const question = dialogOf(page, 'Delete 2 tasks?');
  await question.getByText('They will be deleted for everyone. Their 3 subtasks stay and become tasks of their own. This cannot be undone.').waitFor();
  await question.getByRole('button', { name: 'Cancel' }).click();
  await bar.getByRole('button', { name: 'Status' }).click();
  await page.getByRole('menuitem', { name: 'In Review' }).click();
  await dialogOf(page, 'Change task status').getByRole('button', { name: 'Apply change' }).click();
  await messages(page).getByText("The change was not saved. At least one of these tasks can't go there from its status now. Nothing was changed.").waitFor();
});

test('the message about a refused change of several tasks goes with the same change saved, not with another one', async (t) => {
  const { page } = await open(t, { at: '/tasks?project=p1&view=table', refused: { 'PATCH /api/tasks/bulk': { status: 500, body: { error: 'Unavailable' } } } });
  await page.getByRole('row', { name: /Saddle stitch and trim/ }).waitFor();
  const bar = page.getByRole('region', { name: 'Selected tasks' });
  const change = async (field: string, value: string, names = ['Saddle stitch and trim', 'Print run on Press 2']) => {
    if (await bar.count() === 0) {
      await page.getByRole('button', { name: 'Select', exact: true }).click();
      for (const name of names) await page.getByRole('checkbox', { name: `Select ${name}` }).locator('xpath=..').click();
    }
    await bar.getByRole('button', { name: field }).click();
    await page.getByRole('menuitem', { name: value }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Apply change' }).click();
    await page.getByRole('dialog').waitFor({ state: 'detached' });
  };
  const refusal = messages(page).getByText('The change was not saved.');
  await change('Status', 'In Review');
  await refusal.waitFor();
  await works(page);
  await change('Priority', 'High');
  await bar.waitFor({ state: 'detached' });
  assert.equal(await refusal.count(), 1);
  await change('Status', 'In Review', ['Print run on Press 2', 'Saddle stitch and trim']);
  await refusal.waitFor({ state: 'detached', timeout: 3_000 });
});

test('a start date is cleared with a button beside it, like the due date', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, tasks: [{ ...TASKS[0]!, start_date: '2026-12-10T00:00:00.000Z' }, ...TASKS.slice(1)] });
  await panelOf(page).getByRole('button', { name: 'Clear start date' }).click();
  await panelOf(page).getByRole('button', { name: 'Set start date' }).waitFor();
  assert.equal((await kept(page)).start_date, null);
  assert.equal(await panelOf(page).getByRole('button', { name: 'Clear start date' }).count(), 0);
});

test('the history writes dates and names as people read them, and never an id', async (t) => {
  const line = (id: string, action: string, field: string | null, old_value: string | null, new_value: string | null) =>
    ({ id, action, field, old_value, new_value, user_name: 'Priya Shah', user_kind: 'human', created_at: '2026-12-01T09:00:00.000Z' });
  const { page } = await open(t, { at: AT_T4, answers: {
    'GET /api/tasks/labels': [{ id: 'l1', name: 'Urgent', color: '#c00' }, { id: 'l2', name: 'Print', color: '#00c' }],
    'GET /api/tasks/t4/activity': [
      line('a1', 'due_date_changed', 'due_date', null, '2026-12-31T00:00:00.000Z'),
      line('a2', 'start_date_changed', 'start_date', '2026-12-10T00:00:00.000Z', null),
      line('a3', 'labels_changed', 'labels', 'l1', 'l1,l2'),
      line('a4', 'labels_changed', 'labels', '', '6b1f0c1e-gone'),
      line('a5', 'label_added', 'labels', null, 'l2'),
      line('a6', 'assigned', 'assignee_id', null, '9d3c-gone'),
      line('a7', 'estimation_changed', 'estimation', 's', 'xl'),
      line('a8', 'parent_deleted', null, null, null),
      line('a9', 'added_an_assignee', null, null, 'u-ben'),
      line('a10', 'removed_an_assignee', null, 'u-ben', null),
      line('a11', 'removed_an_assignee', null, '9d3c-gone', null),
    ],
    'GET /api/members': [{ id: 'u-priya', name: 'Priya Shah', avatar_url: null, kind: 'human' }, { id: 'u-ben', name: 'Ben Okafor', avatar_url: null, kind: 'human' }],
  } });
  await panelOf(page).getByRole('tab', { name: 'Activity' }).click();
  await panelOf(page).getByText('added the label Print').waitFor();
  const words = (await panelOf(page).getByRole('tabpanel').innerText()).replace(/\s+/g, ' ');
  for (const said of [
    'changed Due date: none → Dec 31, 2026', 'changed Start date: Dec 10, 2026 → none', 'changed Labels: Urgent → Urgent, Print', 'changed Labels: none → another label',
    'changed Assignee: none → someone else', 'changed Size: S → XL', 'deleted the task this was a subtask of',
    'added Ben Okafor as an additional assignee', 'removed Ben Okafor as an additional assignee', 'removed someone else as an additional assignee',
  ]) assert.ok(words.includes(said), `${said} in ${words}`);
  assert.doesNotMatch(words, /T00:00|gone|l1|l2|u-ben/);
});

test('a saved view is deleted only after the question', async (t) => {
  const { page } = await open(t, { answers: { 'GET /api/tasks/saved-views': [{ id: 'v1', name: 'Press week', user_id: 'u-priya', is_shared: true, config: {} }] } });
  const press = async () => {
    await page.getByRole('button', { name: /^Views/ }).click();
    await page.getByRole('button', { name: 'Delete Press week' }).click();
  };
  await press();
  await dialogOf(page, 'Delete this view?').getByText('"Press week" will be deleted for everyone. The tasks in it stay. This cannot be undone.').waitFor();
  await dialogOf(page, 'Delete this view?').getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await sent(page, 'DELETE', '/api/tasks/saved-views/v1'), 0);
  await press();
  await dialogOf(page, 'Delete this view?').getByRole('button', { name: 'Delete view' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((call: any) => call.method === 'DELETE' && call.path === '/api/tasks/saved-views/v1'));
});

test('the title of a new subtask keeps every letter typed without a pause', async (t) => {
  const { page, errors } = await open(t, { at: AT_T4 });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Subtasks/ }).click();
  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  const title = panel.getByRole('textbox', { name: 'Subtask title' });
  await title.click();
  const text = 'abcdefghij'.repeat(15);
  // Between the letters React draws the last one, and nothing it left for later gets its turn.
  await page.evaluate(async (letters: string) => {
    for (const letter of letters) {
      document.execCommand('insertText', false, letter);
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    }
  }, text);
  assert.equal(await title.inputValue(), text);
  assert.deepEqual(errors, []);
});

test('a refused subtask status, dependency or label says why', async (t) => {
  const CYCLE = { status: 400, body: { error: 'Would create a circular dependency', code: 'DEPENDENCY_CYCLE' } };
  const child = { ...task(9, 'Fold the cover', 'todo'), parent_task_id: 't4' };
  const { page } = await open(t, { at: AT_T4, tasks: [{ ...TASKS[0]!, subtasks: [child] }, ...TASKS.slice(1)], refused: {
    'PATCH /api/tasks/t9': { status: 400, body: { error: 'Invalid status transition', code: 'INVALID_TRANSITION', current_status: 'cancelled', requested_status: 'done', allowed_next_statuses: ['backlog', 'todo', 'in_progress'] } },
    'POST /api/tasks/t4/dependencies': CYCLE,
    'POST /api/projects/p1/tasks': 'network-error',
  }, unlisted: [child], answers: { 'GET /api/tasks/labels': [{ id: 'l1', name: 'Urgent', color: '#c00' }] } });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Subtasks/ }).click();
  await panel.getByRole('button', { name: 'Complete Fold the cover' }).click();
  await panel.getByText("Subtask status was not saved. A task in Cancelled can't go straight to Done. It can go to Backlog, To Do or In Progress.").waitFor();
  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  await panel.getByRole('textbox', { name: 'Subtask title' }).fill('Trim it');
  await page.keyboard.press('Enter');
  await messages(page).getByText('The subtask was not added. Check your connection and try again.').waitFor();
  assert.equal(await panel.getByRole('textbox', { name: 'Subtask title' }).inputValue(), 'Trim it');
  // Once it is added, nothing says any longer that it was not.
  await refuse(page, { 'POST /api/tasks/t4/dependencies': CYCLE });
  await panel.getByRole('textbox', { name: 'Subtask title' }).press('Enter');
  await messages(page).getByText('The subtask was not added.').waitFor({ state: 'detached' });

  await panel.getByRole('tab', { name: /^Dependencies/ }).click();
  await panel.getByRole('button', { name: 'Add', exact: true }).click();
  await panel.getByRole('textbox', { name: 'Search tasks by title or ID' }).fill('FEST-3');
  await panel.getByRole('button', { name: /Print run on Press 2/ }).click();
  await messages(page).getByText('The dependency was not added. These tasks would then wait for each other.').waitFor();
  await works(page);
  await panel.getByRole('button', { name: /Print run on Press 2/ }).click();
  await messages(page).getByText('The dependency was not added.').waitFor({ state: 'detached' });

  await refuse(page, { 'POST /api/tasks/t4/labels': 'network-error' });
  await panel.getByRole('button', { name: 'Label', exact: true }).click();
  await page.getByRole('dialog', { name: 'Labels' }).getByRole('button', { name: 'Urgent' }).click();
  await messages(page).getByText('The label “Urgent” was not added. Check your connection and try again.').waitFor();
  assert.equal(await panel.getByRole('button', { name: 'Remove Urgent' }).count(), 0);
  await works(page);
  await messages(page).getByRole('button', { name: 'Try again' }).click();
  await panel.getByRole('button', { name: 'Remove Urgent' }).waitFor();
});

test('on a phone the status box of a subtask holds every status whole', async (t) => {
  const child = { ...task(9, 'Fold the cover', 'cancelled'), parent_task_id: 't4' };
  const { page } = await open(t, { at: AT_T4, width: 390, touch: true, tasks: [{ ...TASKS[0]!, subtasks: [child] }, ...TASKS.slice(1)] });
  await panelOf(page).getByRole('tab', { name: /^Subtasks/ }).click();
  const [needs, has] = await panelOf(page).getByLabel('Status of Fold the cover').evaluate((select: HTMLSelectElement) => {
    const style = getComputedStyle(select);
    const pen = document.createElement('canvas').getContext('2d')!;
    pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    // The arrow of the select takes about 20 px.
    return [Math.max(...['Backlog', 'In Progress', 'In Review', 'Cancelled'].map((word) => pen.measureText(word).width)) + 20, select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)];
  });
  assert.ok(needs <= has, `${needs} px of words in ${has}`);
});

const again = (page: any) => messages(page).getByRole('button', { name: 'Try again' }).click();
/** To another task and back to the first, each on the screen. */
const thereAndBack = async (page: any) => {
  await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
  await heading(page, 'Print run on Press 2').waitFor();
  await goTo(page, AT_T4);
  await heading(page, 'Saddle stitch and trim').waitFor();
};

test('Try again after another task was opened and this one again shows what it saved, in the task and in its card', async (t) => {
  const label = { id: 'l1', name: 'Urgent', color: '#c00' };
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error', 'POST /api/tasks/t4/labels': 'network-error' }, answers: { 'GET /api/tasks/labels': [label] } });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved.').waitFor();
  await thereAndBack(page);
  await works(page);
  await again(page);
  await fieldOf(page, 'Status').getByText('Done').waitFor();
  await column(page, 'done').locator('[data-task-card="t4"]').waitFor();

  await refuse(page, { 'PATCH /api/tasks/t4': 'network-error' });
  await retitle(page, 'Saddle stitch by Friday');
  await titleBox(page).press('Enter');
  await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
  await thereAndBack(page);
  await works(page);
  await again(page);
  await heading(page, 'Saddle stitch by Friday').waitFor();
  await page.locator('[data-task-card="t4"]').getByText('Saddle stitch by Friday').first().waitFor();
  assert.deepEqual(errors, []);
});

test('Try again on a label after another task was opened and this one again shows the label', async (t) => {
  const { page } = await open(t, { at: AT_T4, refused: { 'POST /api/tasks/t4/labels': 'network-error' }, answers: { 'GET /api/tasks/labels': [{ id: 'l1', name: 'Urgent', color: '#c00' }] } });
  await panelOf(page).getByRole('button', { name: 'Label', exact: true }).click();
  await page.getByRole('dialog', { name: 'Labels' }).getByRole('button', { name: 'Urgent' }).click();
  await messages(page).getByText('The label “Urgent” was not added.').waitFor();
  await page.keyboard.press('Escape');
  await thereAndBack(page);
  await works(page);
  await again(page);
  await panelOf(page).getByRole('button', { name: 'Remove Urgent' }).waitFor();
});

test('Try again after the task was closed tells the list and reads nothing', async (t) => {
  for (const offline of [false, true]) {
    const { page } = await open(t, { at: AT_T4, keeps: true, offline, tasks: [TOGETHER, ...TASKS.slice(1)], refused: { 'PATCH /api/tasks/t4': 'network-error' } });
    await heading(page, 'Saddle stitch and trim').waitFor();
    await pick(page, 'Status', 'Done');
    await messages(page).getByText('Status “Done” was not saved.').waitFor();
    await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    await panelOf(page).waitFor({ state: 'detached' });
    await works(page);
    const before = await panelReads(page);
    await again(page);
    await column(page, 'done').locator('[data-task-card="t4"]').waitFor();
    // Longer than the panel waits for the server to tell of its own change.
    await page.waitForTimeout(1700);
    assert.deepEqual(await panelReads(page), before);
    assert.equal(await panelOf(page).count(), 0);
  }
});

test('Try again while another task is open tells the list, and leaves the open one alone', async (t) => {
  const { page } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error' } });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved.').waitFor();
  await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
  await heading(page, 'Print run on Press 2').waitFor();
  await works(page);
  await again(page);
  await column(page, 'done').locator('[data-task-card="t4"]').waitFor();
  assert.equal(await heading(page, 'Print run on Press 2').count(), 1);
  await fieldOf(page, 'Status').getByText('In Progress').waitFor();
});

test('a field of the project that is not saved shows the saved value again, and Try again saves it', async (t) => {
  const customFields = [{ id: 'paper', label: 'Paper', type: 'text' }, { id: 'copies', label: 'Copies', type: 'number' }, { id: 'proof', label: 'Proof by', type: 'date' }, { id: 'press', label: 'Press contact', type: 'user' }];
  const metadata = { paper: 'Coated', copies: 200, proof: null, press: null };
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, customFields, tasks: [{ ...TASKS[0]!, metadata }, ...TASKS.slice(1)], refused: { 'PATCH /api/tasks/t4': 'network-error' },
    answers: { 'GET /api/members': [{ id: 'u-mara', name: 'Mara Lind', avatar_url: null, kind: 'human' }] } });
  const field = (name: string) => panelOf(page).getByLabel(name, { exact: true });
  for (const [name, typed, saved] of [['Paper', 'Uncoated', 'Coated'], ['Copies', '350', '200']] as const) {
    await field(name).fill(typed);
    await field(name).blur();
    await messages(page).getByText(`${name} “${typed}” was not saved.`).waitFor();
    assert.equal(await field(name).inputValue(), saved);
  }
  // Leaving a field as it is sends nothing, so the message keeps its offer.
  const sentSoFar = await sent(page, 'PATCH', '/api/tasks/t4');
  await field('Paper').focus();
  await field('Paper').blur();
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), sentSoFar);

  await field('Proof by').fill('2026-12-31');
  await messages(page).getByText('Proof by “Dec 31, 2026” was not saved.').waitFor();
  assert.equal(await field('Proof by').inputValue(), '');
  await field('Press contact').selectOption('u-mara');
  await messages(page).getByText('Press contact “Mara Lind” was not saved.').waitFor();
  assert.equal(await field('Press contact').inputValue(), '');
  assert.doesNotMatch(await messages(page).innerText(), /u-mara|2026-12-31/);

  await works(page);
  await messages(page).locator('[data-toast]').filter({ hasText: 'Paper' }).getByRole('button', { name: 'Try again' }).click();
  await page.waitForFunction(() => (document.querySelector('[aria-label="Paper"]') as HTMLInputElement).value === 'Uncoated');
  assert.deepEqual(errors, []);
});

test('a title that was not saved is given up when the box is emptied', async (t) => {
  for (const [when, leave] of [['after', 'close'], ['after', 'another'], ['during', 'close']] as const) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: { 'PATCH /api/tasks/t4': 'network-error' } });
    await heading(page, 'Saddle stitch and trim').waitFor();
    // Emptied once the save has failed, or while it is on its way.
    if (when === 'during') await hold(page, 'PATCH /api/tasks/t4');
    await retitle(page, 'Saddle stitch by Friday');
    if (when === 'during') await page.waitForFunction(() => (window as any).__deftLastPatch?.title);
    else await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
    await titleBox(page).fill('');
    if (when === 'during') { await letGo(page); await page.waitForTimeout(100); }
    assert.equal(await panelOf(page).getByText(TITLE_NOT_SAVED).count(), 0);
    assert.equal(await panelOf(page).getByRole('button', { name: 'Try again' }).count(), 0);
    if (leave === 'close') await panelOf(page).getByRole('button', { name: 'Close task' }).click();
    else await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
    await page.waitForTimeout(200);
    assert.equal(await messages(page).getByText('was not saved').count(), 0);
    await goTo(page, AT_T4);
    await heading(page, 'Saddle stitch and trim').waitFor();
  }
});

test('the question before deleting several tasks does not count a subtask that is selected itself', async (t) => {
  const child = { ...task(9, 'Fold the cover', 'todo'), parent_task_id: 't4' };
  const { page } = await open(t, { at: '/tasks?project=p1&view=table', tasks: [{ ...TASKS[0]!, subtask_count: 2 }, child, TASKS[1]!] });
  await page.getByRole('row', { name: /Saddle stitch and trim/ }).waitFor();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  const select = (name: string) => page.getByRole('checkbox', { name: `Select ${name}` }).locator('xpath=..').click();
  const ask = async () => {
    await page.getByRole('region', { name: 'Selected tasks' }).getByRole('button', { name: 'More' }).click();
    await page.getByRole('button', { name: 'Delete selected tasks' }).click();
    return dialogOf(page, 'Delete 2 tasks?');
  };
  await select('Saddle stitch and trim');
  await select('Fold the cover');
  const question = await ask();
  await question.getByText('They will be deleted for everyone. Their subtask stays and becomes a task of its own. This cannot be undone.').waitFor();
  await question.getByRole('button', { name: 'Cancel' }).click();
  // Without its parent it is a task like another.
  await select('Saddle stitch and trim');
  await select('Print run on Press 2');
  await (await ask()).getByText('They will be deleted for everyone. This cannot be undone.').waitFor();
});

test('while a task or a view is being deleted, deleting it again does nothing', async (t) => {
  const { page } = await open(t, { at: AT_T4, answers: { 'GET /api/tasks/saved-views': [{ id: 'v1', name: 'Press week', user_id: 'u-priya', is_shared: true, config: {} }] } });
  await heading(page, 'Saddle stitch and trim').waitFor();
  const twice = async (path: string, title: string, confirm: string, press: () => Promise<void>) => {
    await hold(page, `DELETE ${path}`);
    await press();
    await dialogOf(page, title).getByRole('button', { name: confirm }).click();
    await dialogOf(page, title).waitFor({ state: 'detached' });
    await press();
    await page.waitForTimeout(200);
    assert.equal(await dialogOf(page, title).count(), 0);
    await letGo(page);
    await page.waitForTimeout(200);
    assert.equal(await sent(page, 'DELETE', path), 1);
    assert.equal(await messages(page).getByText('was not deleted').count(), 0);
  };
  await twice('/api/tasks/saved-views/v1', 'Delete this view?', 'Delete view', async () => {
    await page.getByRole('button', { name: /^Views/ }).click();
    await page.getByRole('button', { name: 'Delete Press week' }).click();
  });
  await twice('/api/tasks/t4', 'Delete this task?', 'Delete task', async () => {
    await panelOf(page).getByRole('button', { name: 'Task options' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
  });
  await panelOf(page).waitFor({ state: 'detached' });
});

test('who deletes the open task is told that it was deleted, whether the live word or the answer comes first', async (t) => {
  for (const wordFirst of [true, false]) {
    const { page, errors } = await open(t, { at: AT_T4 });
    await heading(page, 'Saddle stitch and trim').waitFor();
    if (wordFirst) await hold(page, 'DELETE /api/tasks/t4');
    await panelOf(page).getByRole('button', { name: 'Task options' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await dialogOf(page, 'Delete this task?').getByRole('button', { name: 'Delete task' }).click();
    if (wordFirst) {
      await dialogOf(page, 'Delete this task?').waitFor({ state: 'detached' });
      await page.evaluate(() => (window as any).__deftDeliver('task:deleted', { id: 't4' }));
      await panelOf(page).waitFor({ state: 'detached' });
      await letGo(page);
    }
    await messages(page).getByText('FEST-4 was deleted.').waitFor();
    await panelOf(page).waitFor({ state: 'detached' });
    assert.equal(await messages(page).getByText('is no longer available').count(), 0, String(wordFirst));
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get('task')), null);
    assert.deepEqual(errors, []);
  }
});

test('a task that was not deleted can be deleted again', async (t) => {
  const { page } = await open(t, { at: AT_T4, refused: { 'DELETE /api/tasks/t4': 'network-error' } });
  await heading(page, 'Saddle stitch and trim').waitFor();
  const remove = async () => {
    await panelOf(page).getByRole('button', { name: 'Task options' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await dialogOf(page, 'Delete this task?').getByRole('button', { name: 'Delete task' }).click();
  };
  await remove();
  await messages(page).getByText('The task was not deleted. Check your connection and try again.').waitFor();
  await works(page);
  await remove();
  await panelOf(page).waitFor({ state: 'detached' });
});

test('the history says that an agent commented, and has a plain line for a field it does not know', async (t) => {
  const line = (id: string, action: string, field: string | null, old_value: string | null, new_value: string | null) =>
    ({ id, action, field, old_value, new_value, user_name: 'Claude', user_kind: 'agent', created_at: '2026-12-01T09:00:00.000Z' });
  const { page } = await open(t, { at: AT_T4, answers: { 'GET /api/tasks/t4/activity': [
    line('a1', 'commented', 'comment', null, '7f0c-comment'),
    line('a2', 'field_changed', 'press_slot', 'slot-1', 'slot-2'),
    line('a3', 'created', 'template', null, '7f0c-template'),
    line('a4', 'field_changed', 'assignee', null, 'Mara Lind'),
    line('a5', 'field_changed', 'assignee', '7f0c-person', null),
    line('a6', 'field_changed', 'label', null, 'Urgent'),
  ], 'GET /api/members': [{ id: 'u-mara', name: 'Mara Lind', avatar_url: null, kind: 'human' }] } });
  await panelOf(page).getByRole('tab', { name: 'Activity' }).click();
  await panelOf(page).getByText('changed Labels').waitFor();
  const words = (await panelOf(page).getByRole('tabpanel').innerText()).replace(/\s+/g, ' ');
  for (const said of ['commented', 'updated this task', 'created this task', 'changed Assignee: none → Mara Lind', 'changed Assignee: someone else → none', 'changed Labels: none → Urgent']) assert.ok(words.includes(said), `${said} in ${words}`);
  assert.doesNotMatch(words, /7f0c|slot|comment:|template/);
});

test('the start date is its own calendar day west of UTC, as shown and as edited', async (t) => {
  for (const zone of ['America/Los_Angeles', 'Asia/Kolkata']) {
    const { page } = await open(t, { at: AT_T4, keeps: true, zone, tasks: [{ ...TASKS[0]!, start_date: '2026-12-10T00:00:00.000Z' }, ...TASKS.slice(1)] });
    const button = panelOf(page).getByRole('button', { name: 'Start date, Dec 10, 2026' });
    await button.getByText('Dec 10, 2026').waitFor();
    const input = button.locator('xpath=following-sibling::input');
    assert.equal(await input.inputValue(), '2026-12-10');
    await input.fill('2026-12-14', { force: true });
    await panelOf(page).getByRole('button', { name: 'Start date, Dec 14, 2026' }).waitFor();
    assert.equal((await kept(page)).start_date, '2026-12-14');
  }
});

test('the names of labels are read once for a history, and again for a label it did not name before', async (t) => {
  const line = (id: string, field: string, new_value: string) =>
    ({ id, action: `${field}_changed`, field, old_value: null, new_value, user_name: 'Priya Shah', user_kind: 'human', created_at: '2026-12-01T09:00:00.000Z' });
  const lines = [line('a1', 'labels', 'l1'), line('a2', 'labels', 'gone')];
  const { page } = await open(t, { at: AT_T4, keeps: true, tasks: [TOGETHER, ...TASKS.slice(1)], answers: {
    'GET /api/tasks/labels': [{ id: 'l1', name: 'Urgent', color: '#c00' }, { id: 'l2', name: 'Print', color: '#00c' }], 'GET /api/tasks/t4/activity': lines,
  } });
  await panelOf(page).getByRole('tab', { name: 'Activity' }).click();
  await panelOf(page).getByText('Urgent').waitFor();
  await panelOf(page).getByText('another label').waitFor();
  const reads = await sent(page, 'GET', '/api/tasks/labels');
  const grow = (all: unknown[]) => page.evaluate((rows: unknown) => { (window as any).__deftTestData.answers['GET /api/tasks/t4/activity'] = rows; }, all);
  await grow([line('a3', 'priority', 'p0'), ...lines]);
  await pick(page, 'Priority', 'P0 — Urgent');
  await panelOf(page).getByText('P0 (Critical)').waitFor();
  await page.waitForTimeout(200);
  assert.equal(await sent(page, 'GET', '/api/tasks/labels'), reads);
  await grow([line('a4', 'labels', 'l2'), line('a3', 'priority', 'p0'), ...lines]);
  await pick(page, 'Priority', 'P3 — Low');
  await panelOf(page).getByText('Print', { exact: true }).waitFor();
  assert.equal(await sent(page, 'GET', '/api/tasks/labels'), reads + 1);
});

const URGENT = { id: 'l1', name: 'Urgent', color: '#c00' };
const PAPER = [{ id: 'paper', label: 'Paper', type: 'text' }];
const T4_LOST = { 'PATCH /api/tasks/t4': 'network-error', 'POST /api/tasks/t4/labels': 'network-error' };
/** One change of each kind: how it is made on t4, the message when it is not saved, and how the open task shows it. */
const CHANGES: Record<string, { make: (page: any) => Promise<void>; said: string; shown: (page: any) => Promise<unknown> }> = {
  title: {
    make: async (page) => { await retitle(page, 'Saddle stitch by Friday'); await titleBox(page).press('Enter'); await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor(); },
    said: 'The title “Saddle stitch by Friday” was not saved.',
    shown: (page) => heading(page, 'Saddle stitch by Friday').waitFor(),
  },
  status: {
    make: (page) => pick(page, 'Status', 'Done'),
    said: 'Status “Done” was not saved.',
    shown: (page) => fieldOf(page, 'Status').getByText('Done').waitFor(),
  },
  'custom field': {
    make: async (page) => { await panelOf(page).getByLabel('Paper', { exact: true }).fill('Uncoated'); await panelOf(page).getByLabel('Paper', { exact: true }).blur(); },
    said: 'Paper “Uncoated” was not saved.',
    shown: (page) => page.waitForFunction(() => (document.querySelector('[aria-label="Paper"]') as HTMLInputElement | null)?.value === 'Uncoated'),
  },
  label: {
    make: async (page) => {
      await panelOf(page).getByRole('button', { name: 'Label', exact: true }).click();
      await page.getByRole('dialog', { name: 'Labels' }).getByRole('button', { name: 'Urgent' }).click();
      await messages(page).getByText('was not added').waitFor();
      await page.keyboard.press('Escape');
    },
    said: 'The label “Urgent” was not added.',
    shown: (page) => panelOf(page).getByRole('button', { name: 'Remove Urgent' }).waitFor(),
  },
};
const openLost = async (t: any, extra: Options = {}) => {
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, customFields: PAPER, refused: T4_LOST, answers: { 'GET /api/tasks/labels': [URGENT] }, ...extra });
  await heading(page, 'Saddle stitch and trim').waitFor();
  return { page, errors };
};
const closeTask = async (page: any) => {
  await panelOf(page).getByRole('button', { name: 'Close task' }).click();
  await panelOf(page).waitFor({ state: 'detached' });
};
test('a change that failed is not asked about any more once its project is deleted, and is not offered again', async (t) => {
  const sentence = "This project has been deleted. Its tasks can't be changed, and no new ones can be added.";
  const gone = { status: 409, body: { error: sentence, code: 'PROJECT_DELETED' } };
  const deleted = { 'PATCH /api/tasks/t4': gone, 'POST /api/tasks/t4/labels': gone };
  const refusedForGood = async (page: any) => {
    await messages(page).getByText(sentence).waitFor();
    assert.equal(await messages(page).locator('[data-toast]').count(), 1);
    assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 0);
    await untilUnsaved(page, []);
  };
  for (const { make, said } of Object.values(CHANGES)) {
    const { page, errors } = await openLost(t);
    await make(page);
    if (said.startsWith('The title')) await closeTask(page);
    await messages(page).getByText(said).waitFor();
    await untilUnsaved(page, ['task t4']);
    await refuse(page, deleted);
    await messages(page).getByRole('button', { name: 'Try again' }).click();
    await refusedForGood(page);
    assert.deepEqual(errors, []);
  }
  const { page } = await openLost(t, { refused: deleted });
  await CHANGES.label!.make(page);
  await refusedForGood(page);

  // The table, whose box keeps the words.
  const table = await retitleInTable(t, { refused: { 'PATCH /api/tasks/t4': 'network-error' } });
  await messages(table.page).getByText('was not saved').waitFor();
  await refuse(table.page, deleted);
  await table.field.fill('Trim on Friday');
  await table.field.press('Enter');
  await refusedForGood(table.page);
});

const openT3 = async (page: any) => {
  await goTo(page, '/tasks?project=p1&view=board&task=FEST-3');
  await heading(page, 'Print run on Press 2').waitFor();
};
const cardOfT4 = (page: any) => page.locator('[data-task-card="t4"]');

for (const [kind, change] of Object.entries(CHANGES)) {
  test(`Try again on a ${kind} shows in the task that was closed and opened again`, async (t) => {
    for (const offline of [false, true]) {
      const { page, errors } = await openLost(t, { offline });
      await change.make(page);
      await closeTask(page);
      await messages(page).getByText(change.said).waitFor();
      await goTo(page, AT_T4);
      await heading(page, 'Saddle stitch and trim').waitFor();
      await works(page);
      await again(page);
      await change.shown(page);
      assert.deepEqual(errors, []);
    }
  });

  test(`Try again on a ${kind} shows in a task that opens before the answer`, async (t) => {
    const { page, errors } = await openLost(t);
    await change.make(page);
    await openT3(page);
    await messages(page).getByText(change.said).waitFor();
    await works(page);
    await hold(page, kind === 'label' ? 'POST /api/tasks/t4/labels' : 'PATCH /api/tasks/t4');
    await again(page);
    await goTo(page, AT_T4);
    await heading(page, 'Saddle stitch and trim').waitFor();
    if (kind === 'label') await page.evaluate((label: unknown) => { (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').labels = [label]; }, URGENT);
    await letGo(page);
    await change.shown(page);
    assert.deepEqual(errors, []);
  });
}

test('Try again on a label while another task is open, or none, marks the card', async (t) => {
  for (const leave of [openT3, closeTask]) {
    const { page } = await openLost(t);
    await CHANGES.label!.make(page);
    await leave(page);
    await works(page);
    await again(page);
    await cardOfT4(page).getByText('Urgent').first().waitFor();
    assert.equal(await panelOf(page).getByRole('button', { name: 'Remove Urgent' }).count(), 0);
  }
});

test('Try again on a label marks the card also after Tasks was left and opened again', async (t) => {
  const { page } = await openLost(t);
  await CHANGES.label!.make(page);
  await closeTask(page);
  await page.evaluate(() => (window as any).__deftTasks(false));
  await cardOfT4(page).waitFor({ state: 'detached' });
  await page.evaluate(() => (window as any).__deftTasks(true));
  await cardOfT4(page).waitFor();
  await works(page);
  await again(page);
  await cardOfT4(page).getByText('Urgent').first().waitFor();
});

test('a task that is read twice while it opens shows the read that began last', async (t) => {
  const { page } = await openLost(t);
  await CHANGES.status!.make(page);
  await openT3(page);
  await works(page);
  // The read of the task that opens is answered last, with what the server held when it began.
  await page.evaluate(() => {
    const before = (window as any).__deftApiOverride;
    let reads = 0;
    (window as any).__deftApiOverride = (method: string, bare: string, full: string) => {
      if (method !== 'GET' || !full.startsWith('/api/tasks/t4?include') || ++reads > 1) return before(method, bare, full);
      const old = structuredClone(before(method, bare, full));
      return new Promise((resolve) => { (window as any).__firstRead = () => resolve(old); });
    };
  });
  await goTo(page, AT_T4);
  await page.waitForFunction(() => (window as any).__firstRead);
  await again(page);
  await fieldOf(page, 'Status').getByText('Done').waitFor();
  await page.evaluate(() => (window as any).__firstRead());
  await page.waitForTimeout(200);
  await fieldOf(page, 'Status').getByText('Done').waitFor();
});

test('a title saved later takes away the message of the one that was not saved', async (t) => {
  for (const answered of ['before', 'after'] as const) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: T4_LOST, clock: true });
    await heading(page, 'Saddle stitch and trim').waitFor();
    if (answered === 'after') await hold(page, 'PATCH /api/tasks/t4');
    await retitle(page, 'First');
    await titleBox(page).press('Enter');
    if (answered === 'before') await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
    await closeTask(page);
    if (answered === 'before') {
      await messages(page).getByText('The title “First” was not saved.').waitFor();
      await works(page);
    } else {
      // The first one stays on its way; what is sent from here on is answered at once.
      await page.evaluate(() => { (window as any).__deftHold = undefined; });
      await works(page);
    }
    await goTo(page, AT_T4);
    await heading(page, 'Saddle stitch and trim').waitFor();
    await retitle(page, 'Second');
    await titleBox(page).press('Enter');
    if (answered === 'after') await pastTheWait(page);
    await heading(page, 'Second').waitFor();
    if (answered === 'after') {
      await refuse(page, T4_LOST);
      await letGo(page);
      await page.waitForTimeout(200);
    }
    assert.equal(await messages(page).getByText('was not saved').count(), 0, answered);
    assert.equal((await kept(page)).title, 'Second');
  }
});

/** What the question before logging out counts now, each once. */
const unsaved = (page: any): Promise<string[]> => page.evaluate(() => [...new Set((window as any).__unsaved().map((one: any) => [one.kind, one.id].filter(Boolean).join(' ')))]);
const untilUnsaved = async (page: any, wanted: string[]) => {
  for (let i = 0; i < 80; i += 1) { if (JSON.stringify(await unsaved(page)) === JSON.stringify(wanted)) return; await page.waitForTimeout(50); }
  assert.deepEqual(await unsaved(page), wanted);
};

test('a comment counts as not sent while it is on its way, and after it failed as long as it is in its box', async (t) => {
  const { page } = await open(t, { at: AT_T4 });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  const words = panel.getByRole('textbox', { name: 'Add a comment' });
  const write = async () => { await words.click(); await page.keyboard.type('Use the coated stock'); };
  const press = () => panel.getByRole('button', { name: 'Comment', exact: true }).click();
  await write();
  assert.deepEqual(await unsaved(page), [], 'half a comment is not on its way');
  await hold(page, 'POST /api/tasks/t4/comments');
  await press();
  await untilUnsaved(page, ['comment']);
  await letGo(page);
  await untilUnsaved(page, []);
  // Failed: until it is sent, or taken out of the box.
  await refuse(page, { 'POST /api/tasks/t4/comments': 'network-error' });
  await write();
  await press();
  await panel.getByText(NOT_SAVED).waitFor();
  await untilUnsaved(page, ['comment']);
  await works(page);
  await panel.getByRole('button', { name: 'Retry' }).click();
  await untilUnsaved(page, []);
  await refuse(page, { 'POST /api/tasks/t4/comments': 'network-error' });
  await write();
  await press();
  await untilUnsaved(page, ['comment']);
  // With the keys: fill('') selects and deletes in two steps, and a slow machine loses the selection between them.
  await words.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Delete');
  await untilUnsaved(page, []);
  // On its way when the task closes, and then lost with the box.
  await write();
  await hold(page, 'POST /api/tasks/t4/comments');
  await press();
  await closeTask(page);
  assert.deepEqual(await unsaved(page), ['comment']);
  await letGo(page);
  await messages(page).getByText('Your comment on FEST-4 was not saved.').waitFor();
  await untilUnsaved(page, []);
});

test('a comment on its way shows the box busy after switching tasks and clears it through a reload once answered', async (t) => {
  const { page, errors } = await open(t, { at: AT_T4 });
  const panel = panelOf(page);
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  const words = panel.getByRole('textbox', { name: 'Add a comment' });
  await words.click();
  await page.keyboard.type('Check the fold on sheet 4');
  await hold(page, 'POST /api/tasks/t4/comments');
  await panel.getByRole('button', { name: 'Comment', exact: true }).click();
  await panel.getByRole('button', { name: 'Sending...' }).waitFor();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.method === 'POST' && c.path === '/api/tasks/t4/comments'));

  // Switch to another task and come back before the server answers.
  await openT3(page);
  await words.waitFor();
  assert.equal((await words.textContent())!.trim(), '');
  await goTo(page, AT_T4);
  await heading(page, 'Saddle stitch and trim').waitFor();
  await words.waitFor();
  assert.equal((await words.textContent())!.trim(), 'Check the fold on sheet 4');
  assert.equal(await words.getAttribute('contenteditable'), 'false');
  const busy = panel.getByRole('button', { name: 'Sending...' });
  await busy.waitFor();
  assert.equal(await busy.isDisabled(), true);
  assert.equal(await busy.getAttribute('aria-busy'), 'true');

  // Once the answer arrives, the box empties, unlocks, and comments are read again.
  const readsBefore = await sent(page, 'GET', '/api/tasks/t4/comments');
  await letGo(page);
  await panel.getByRole('button', { name: 'Comment', exact: true }).waitFor();
  await page.waitForFunction((n: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path.split('?')[0] === '/api/tasks/t4/comments').length > n, readsBefore);
  assert.equal((await words.textContent())!.trim(), '');
  assert.equal(await words.getAttribute('contenteditable'), 'true');

  // Reload the page in the same tab so sessionStorage stays: the box stays empty.
  const data = await page.evaluate(() => (window as any).__deftTestData);
  await page.goto(`${ORIGIN}${AT_T4}`);
  await page.evaluate((saved: any) => {
    (window as any).__deftTestData = saved;
    (window as any).__deftOffline = saved.offline;
    (window as any).__deftTestUser = saved.user;
  }, data);
  await page.evaluate(`window.__deftApiOverride = ${SERVER}`);
  await page.addScriptTag({ content: js });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await panel.getByRole('tab', { name: /^Comments/ }).click();
  await words.waitFor();
  assert.equal((await words.textContent())!.trim(), '');
  assert.deepEqual(errors, []);
});

test('a choice that was not saved counts as long as its message is there', async (t) => {
  for (const how of ['Try again', 'Dismiss message']) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: T4_LOST });
    await heading(page, 'Saddle stitch and trim').waitFor();
    await pick(page, 'Status', 'Done');
    await messages(page).getByText('Status “Done” was not saved.').waitFor();
    await untilUnsaved(page, ['task t4']);
    await works(page);
    await messages(page).getByRole('button', { name: how }).click();
    await untilUnsaved(page, []);
  }
});

test('a title that failed after its task closed counts as long as its message is there', async (t) => {
  for (const how of ['Try again', 'Dismiss message', 'a newer title']) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: T4_LOST });
    await writeTitle('Fold')(page);
    await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
    await closeTask(page);
    await messages(page).getByText('The title “Fold” was not saved.').waitFor();
    await untilUnsaved(page, ['task t4']);
    await works(page);
    if (how === 'a newer title') {
      await goTo(page, AT_T4);
      await writeTitle('Bind')(page);
    } else await messages(page).getByRole('button', { name: how }).click();
    await untilUnsaved(page, []);
    assert.equal((await kept(page)).title, { 'Try again': 'Fold', 'a newer title': 'Bind' }[how] ?? 'Saddle stitch and trim');
  }
});

test('a description that failed after its task closed counts as long as its words are kept', async (t) => {
  for (const how of ['saved', 'replaced', 'signed out']) {
    const { page } = await open(t, { at: AT_T4, keeps: true, refused: T4_LOST });
    await heading(page, 'Saddle stitch and trim').waitFor();
    await typeAtEnd(page, ' Trim to A5.');
    await closeTask(page);
    await messages(page).getByText('Your description for FEST-4 is not saved yet.').first().waitFor();
    await untilUnsaved(page, ['task t4']);
    // The message about it is not what keeps it.
    for (const close of await messages(page).getByRole('button', { name: 'Dismiss message' }).all()) await close.click();
    await openT3(page);
    assert.deepEqual(await unsaved(page), ['task t4']);
    if (how === 'signed out') {
      await page.evaluate(() => (window as any).__deftSessionEnds());
    } else {
      await works(page);
      if (how === 'replaced') await elsewhere(page, { description: '<p>Two colours, uncoated.</p>' });
      await goTo(page, AT_T4);
      if (how === 'replaced') await otherVersion(page).getByRole('button', { name: 'Use the other version' }).click();
      else await panelOf(page).getByText('Description saved').waitFor();
    }
    await untilUnsaved(page, []);
  }
});

test('text of a project field that is typed when another task opens, or the task closes, is saved on its own task', async (t) => {
  for (const leave of [openT3, closeTask, async (page: any) => goTo(page, '/tasks?project=p1&view=board')]) {
    const { page } = await open(t, { at: AT_T4, keeps: true, customFields: PAPER, tasks: [{ ...TASKS[0]!, metadata: { paper: 'Coated' } }, ...TASKS.slice(1)] });
    const paper = panelOf(page).getByLabel('Paper', { exact: true });
    await paper.fill('Uncoated');
    await leave(page);
    await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').metadata.paper === 'Uncoated');
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t3'), 0);
    if (leave === openT3) assert.equal(await paper.inputValue(), '');
  }
});

test('a number field with something else in it sends nothing and shows the saved number again', async (t) => {
  for (const [copies, saved] of [[200, '200'], [null, '']] as const) {
    const { page } = await open(t, { at: AT_T4, keeps: true, customFields: [{ id: 'copies', label: 'Copies', type: 'number' }], tasks: [{ ...TASKS[0]!, metadata: { copies } }, ...TASKS.slice(1)] });
    const field = panelOf(page).getByLabel('Copies', { exact: true });
    for (const typed of ['-', '35e', '1e999']) {
      await field.click();
      await page.keyboard.press('Control+A');
      await page.keyboard.type(typed);
      await field.blur();
      await page.waitForTimeout(50);
      assert.equal(await field.inputValue(), saved, typed);
      assert.equal(await field.evaluate((input: HTMLInputElement) => input.validity.badInput), false, `${typed} is gone`);
    }
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
    // Also when the task closes on it.
    await field.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('35e');
    await goTo(page, '/tasks?project=p1&view=board');
    await panelOf(page).waitFor({ state: 'detached' });
    assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 0);
  }
});

test('Delete pressed again while the task is being deleted asks the server nothing', async (t) => {
  const { page } = await open(t, { at: AT_T4 });
  await heading(page, 'Saddle stitch and trim').waitFor();
  const press = async () => {
    await panelOf(page).getByRole('button', { name: 'Task options' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
  };
  const calls = () => page.evaluate(() => (window as any).__deftApiCalls.length);
  // While the question is being prepared.
  await hold(page, 'GET /api/tasks/t4');
  await press();
  const asked = await calls();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.waitForTimeout(100);
  assert.equal(await calls(), asked);
  await letGo(page);
  // While the delete is on its way.
  await hold(page, 'DELETE /api/tasks/t4');
  await dialogOf(page, 'Delete this task?').getByRole('button', { name: 'Delete task' }).click();
  await dialogOf(page, 'Delete this task?').waitFor({ state: 'detached' });
  const running = await calls();
  await press();
  await page.waitForTimeout(100);
  assert.equal(await calls(), running);
  await letGo(page);
  await panelOf(page).waitFor({ state: 'detached' });
});

// Answers that come in another order than the changes were made in. The server here keeps what is sent; `catchNext`
// stops the next request of a kind until `release`, answered with what the server held when it was asked ('asked') or
// holds when it is let go ('released').
const ORDERED_SERVER = `(() => {
  ${EXPECTS}
  const data = window.__deftTestData, plain = window.__deftApiOverride, gates = [];
  const row = (id) => data.tasks.find((one) => one.id === id);
  // With __order it answers a value it has already as the real one does, and knows the order of the changes: 'kept', or 'lost' in a restart.
  const newest = {};
  const outdated = (id, { expected_updated_at, sort_order, after_task_id, metadata, ...fields }, order) => {
    if (!window.__order) return null;
    if (!order) return { note() {} };
    const things = [...Object.keys(fields), ...Object.keys(metadata ?? {}).map((field) => 'metadata.' + field)].map((thing) => order.browser + id + thing);
    if (window.__order === 'kept' && things.length && things.every((thing) => newest[thing] > order.at)) return { status: 409, body: { error: 'You changed this again later', code: 'CHANGED_LATER' } };
    return { note: () => { for (const thing of things) newest[thing] = Math.max(newest[thing] ?? 0, order.at); } };
  };
  const serve = (method, bare, full, change, expected, order) => {
    const [, id, labels, label] = /^\\/api\\/tasks\\/(t\\d+)(\\/labels)?(?:\\/(.+))?$/.exec(bare) ?? [];
    if (!id || method === 'GET' || method + ' ' + bare in data.refused) return structuredClone(plain(method, bare, full));
    const one = row(id);
    if (labels) {
      const its = label ?? change.label_id, on = one.labels.some((l) => l.id === its);
      if (method === 'POST' && on) return { status: 409, body: { error: 'Label already attached', code: 'CONFLICT' } };
      if (method === 'DELETE' && !on) return { status: 404, body: { error: 'Label not attached to task', code: 'NOT_FOUND' } };
      one.labels = method === 'POST' ? [...one.labels, data.answers['GET /api/tasks/labels'].find((l) => l.id === its)] : one.labels.filter((l) => l.id !== its);
      return { body: { success: true } };
    }
    const { expected_updated_at: version, after_task_id: _after, metadata, ...fields } = change;
    const place = outdated(id, change, order);
    if (place?.status) return place;
    if (version && version !== one.updated_at) return { status: 409, body: { error: 'Task changed after it was loaded', code: 'TASK_STALE', current_task: structuredClone(one) } };
    const other = unexpected(one, change, expected);
    if (other) return other;
    place?.note();
    const same = (field, a, b) => (field.endsWith('_date') && a && b ? Date.parse(a) === Date.parse(b) : (a ?? null) === (b ?? null));
    const held = Object.keys(fields).filter((field) => same(field, one[field], fields[field]));
    const unchanged = !place ? [] : [...held.filter((field) => field !== 'sort_order'), ...Object.keys(metadata ?? {}).filter((id) => same('metadata', one.metadata?.[id], metadata[id])).map((id) => 'metadata.' + id)];
    const nothing = place && !metadata && held.length === Object.keys(fields).length;
    // The assignee it has already is answered with the task.
    if (nothing && !held.includes('assignee_id')) return { status: 400, body: { error: 'No fields to update', code: 'NO_CHANGE' } };
    if (!nothing) Object.assign(one, fields, metadata && { metadata: { ...one.metadata, ...metadata } }, { updated_at: new Date(Date.parse(one.updated_at) + 1000).toISOString() });
    const { labels: _labels, project_prefix: _prefix, ...changed } = structuredClone(one);
    return { body: { ...changed, ...(unchanged.length && { unchanged_fields: unchanged }) } };
  };
  window.__deftApiOverride = (method, bare, full) => {
    const change = method === 'PATCH' ? window.__deftLastPatch : window.__deftLastPost;
    const expected = method === 'PATCH' ? window.__deftLastExpected : undefined;
    const order = method === 'PATCH' ? window.__deftLastOrder : undefined;
    if (method === 'PATCH') (window.__patches ??= []).push({ change, expected, order });
    const gate = gates.find((one) => one.request === method + ' ' + bare && !one.answer);
    if (!gate) return serve(method, bare, full, change, expected, order);
    const asked = gate.when === 'asked' && serve(method, bare, full, change, expected, order);
    return new Promise((resolve) => { gate.answer = () => resolve(asked || serve(method, bare, full, change, expected, order)); });
  };
  window.__catch = (request, when) => { gates.push({ request, when }); return gates.length - 1; };
  window.__caught = (gate) => Boolean(gates[gate].answer);
  window.__release = (gate) => gates[gate].answer();
})()`;
const orderedServer = async (t: any, extra: Options = {}, opensTask = true) => {
  const metadata = { paper: 'Coated', copies: '200' };
  const { page, errors } = await open(t, {
    at: AT_T4, keeps: true, customFields: [...PAPER, { id: 'copies', label: 'Copies', type: 'text' }], answers: { 'GET /api/tasks/labels': [URGENT] },
    tasks: [{ ...TASKS[0]!, metadata }, ...TASKS.slice(1)], ...extra,
  });
  await page.evaluate(ORDERED_SERVER);
  await (opensTask ? heading(page, 'Saddle stitch and trim') : page.getByText('Saddle stitch and trim').first()).waitFor();
  return { page, errors };
};
/** The writes of t4 that were sent, in order. */
const writesOfT4 = (page: any): Promise<string[]> => page.evaluate(() => (window as any).__deftApiCalls
  .filter((c: any) => c.method !== 'GET' && /^\/api\/tasks\/t4(\/labels.*)?$/.test(c.path)).map((c: any) => `${c.method} ${c.path}`));
/** The page's clock goes past the time that a write without an answer holds the next one. */
const pastTheWait = (page: any) => page.clock.fastForward(20_000);
const catchNext = async (page: any, request: string, when: 'asked' | 'released' = 'asked') => {
  const gate: number = await page.evaluate(([r, w]: string[]) => (window as any).__catch(r, w), [request, when]);
  return {
    caught: () => page.waitForFunction((one: number) => (window as any).__caught(one), gate),
    release: async () => { await page.evaluate((one: number) => (window as any).__release(one), gate); await drawn(page); },
  };
};
/** What has arrived is on the screen. */
const drawn = (page: any) => page.evaluate(async () => { for (let i = 0; i < 4; i += 1) await new Promise((done) => requestAnimationFrame(done)); });
const backToT4 = async (page: any) => {
  await closeTask(page);
  await goTo(page, AT_T4);
  await panelOf(page).getByRole('tab', { name: /^Comments/ }).waitFor();
};
const writeTitle = (words: string) => async (page: any) => {
  await panelOf(page).getByRole('heading').first().click();
  await titleBox(page).fill(words);
  await titleBox(page).press('Enter');
};
const writeField = (name: string, words: string) => async (page: any) => {
  await panelOf(page).getByLabel(name, { exact: true }).fill(words);
  await panelOf(page).getByLabel(name, { exact: true }).blur();
};
const addUrgent = async (page: any) => {
  await panelOf(page).getByRole('button', { name: 'Label', exact: true }).click();
  await page.getByRole('dialog', { name: 'Labels' }).getByRole('button', { name: 'Urgent' }).click();
  await page.keyboard.press('Escape');
};
const removeUrgent = (page: any) => panelOf(page).getByRole('button', { name: 'Remove Urgent' }).click();
/** The open task and its card, as they are drawn. */
const shownOfT4 = (page: any) => page.evaluate(() => {
  const panel = document.querySelector('section[aria-label="Task"]')!, card = document.querySelector('[data-task-card="t4"]')!;
  return {
    title: panel.querySelector('h1,h2,h3')?.textContent, status: panel.querySelector('[role="group"][aria-label="Status"]')?.textContent ?? '', priority: panel.querySelector('[role="group"][aria-label="Priority"]')?.textContent ?? '',
    paper: (panel.querySelector('[aria-label="Paper"]') as HTMLInputElement | null)?.value, copies: (panel.querySelector('[aria-label="Copies"]') as HTMLInputElement | null)?.value,
    label: Boolean(panel.querySelector('[aria-label="Remove Urgent"]')),
    column: card.closest('[data-column]')?.getAttribute('data-column'), card: card.textContent,
  };
});
type Shown = Awaited<ReturnType<typeof shownOfT4>>;
const until = async (page: any, says: (shown: Shown) => boolean) => {
  for (let i = 0; i < 400; i += 1) { if (says(await shownOfT4(page))) return; await drawn(page); }
  assert.fail(JSON.stringify(await shownOfT4(page)));
};
/** Two changes of the same thing: how each is made, and how the open task and the board show the second. */
type Turn = { first: (page: any) => Promise<void>; second: (page: any) => Promise<void>; firstRequest: string; secondRequest?: string; firstShown: (shown: Shown) => boolean; secondShown: (shown: Shown) => boolean };
const PATCH_T4 = 'PATCH /api/tasks/t4';
const TURNS: Record<string, Turn> = {
  title: { first: writeTitle('First'), second: writeTitle('Second'), firstRequest: PATCH_T4,
    firstShown: (s) => s.title === 'First' && s.card.includes('First'), secondShown: (s) => s.title === 'Second' && s.card.includes('Second') },
  status: { first: (page) => pick(page, 'Status', 'Done'), second: (page) => pick(page, 'Status', 'In Progress'), firstRequest: PATCH_T4,
    firstShown: (s) => s.status.includes('Done') && s.column === 'done', secondShown: (s) => s.status.includes('In Progress') && s.column === 'in_progress' },
  'custom field': { first: writeField('Paper', 'First'), second: writeField('Paper', 'Second'), firstRequest: PATCH_T4,
    firstShown: (s) => s.paper === 'First', secondShown: (s) => s.paper === 'Second' },
  label: { first: addUrgent, second: async (page) => { await addUrgent(page); await panelOf(page).getByRole('button', { name: 'Remove Urgent' }).waitFor(); await removeUrgent(page); },
    firstRequest: 'POST /api/tasks/t4/labels', secondRequest: 'DELETE /api/tasks/t4/labels/l1',
    firstShown: (s) => s.label && s.card.includes('Urgent'), secondShown: (s) => !s.label && !s.card.includes('Urgent') },
};
const NOT_SAVED_YET = /was not (saved|added|removed)/;

for (const [kind, turn] of Object.entries(TURNS)) {
  test(`a ${kind} that is saved later takes away the message of the one that was not saved`, async (t) => {
    const { page, errors } = await orderedServer(t, { refused: T4_LOST });
    await turn.first(page);
    if (kind === 'title') await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
    else await messages(page).getByText(NOT_SAVED_YET).waitFor();
    await works(page);
    await closeTask(page);
    await messages(page).getByText(NOT_SAVED_YET).waitFor();
    await goTo(page, AT_T4);
    await heading(page, 'Saddle stitch and trim').waitFor();
    await turn.second(page);
    await until(page, turn.secondShown);
    await messages(page).getByText(NOT_SAVED_YET).waitFor({ state: 'detached' });
    assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 0);
    assert.deepEqual(errors, []);
  });

  test(`a ${kind} that fails after a later one was made says nothing`, async (t) => {
    const { page } = await orderedServer(t, { refused: T4_LOST });
    const first = await catchNext(page, turn.firstRequest);
    await turn.first(page);
    await first.caught();
    await works(page);
    await backToT4(page);
    // The later one has been made, and is sent once the first is answered.
    const second = await catchNext(page, kind === 'label' ? turn.firstRequest : PATCH_T4);
    await (kind === 'label' ? addUrgent : turn.second)(page);
    await drawn(page);
    assert.deepEqual(await writesOfT4(page), [turn.firstRequest]);
    await first.release();
    await second.caught();
    assert.equal(await messages(page).getByText(NOT_SAVED_YET).count(), 0);
    await second.release();
    await until(page, kind === 'label' ? turn.firstShown : turn.secondShown);
    assert.equal(await messages(page).getByText(NOT_SAVED_YET).count(), 0);
  });

  test(`Try again on a ${kind} that is still under way does not win over a later one`, async (t) => {
    for (const refused of [false, true]) {
      const { page, errors } = await orderedServer(t, { refused: T4_LOST });
      await turn.first(page);
      if (kind === 'title') await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
      else await messages(page).getByText(NOT_SAVED_YET).waitFor();
      await closeTask(page);
      if (!refused) await works(page);
      const retry = await catchNext(page, turn.firstRequest);
      await again(page);
      await retry.caught();
      await works(page);
      await goTo(page, AT_T4);
      await panelOf(page).getByRole('tab', { name: /^Comments/ }).waitFor();
      // The label of the Try again is there already, for the server.
      if (kind === 'label' && refused) {
        // Added by hand while the Try again fails, and then taken off.
        await addUrgent(page);
        await retry.release();
        await until(page, turn.firstShown);
        await removeUrgent(page);
      } else {
        await (kind === 'label' ? removeUrgent : turn.second)(page);
        await retry.release();
      }
      await until(page, turn.secondShown);
      await messages(page).getByText(NOT_SAVED_YET).waitFor({ state: 'detached' });
      assert.ok(turn.secondShown(await shownOfT4(page)));
      assert.deepEqual(errors, []);
    }
  });

  test(`of two changes of a ${kind} made at once the later one counts, on the screen and on the server`, async (t) => {
    for (const when of ['asked', 'released'] as const) {
      const { page, errors } = await orderedServer(t, { offline: true });
      const first = await catchNext(page, turn.firstRequest, when);
      await turn.first(page);
      await first.caught();
      if (kind === 'label') {
        // It is on the task already when the first request arrives: the server kept it, or somebody else added it.
        if (when === 'released') await page.evaluate((label: unknown) => { (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').labels = [label]; }, URGENT);
        await backToT4(page);
        await removeUrgent(page);
      } else {
        await backToT4(page);
        await turn.second(page);
      }
      await drawn(page);
      assert.deepEqual(await writesOfT4(page), [turn.firstRequest], 'the second waits for the first');
      await first.release();
      await until(page, turn.secondShown);
      assert.deepEqual(await writesOfT4(page), [turn.firstRequest, turn.secondRequest ?? PATCH_T4]);
      const held = await kept(page);
      assert.equal({ title: held.title, status: held.status, 'custom field': held.metadata.paper, label: held.labels.length }[kind], { title: 'Second', status: 'in_progress', 'custom field': 'Second', label: 0 }[kind]);
      assert.equal(await messages(page).getByText(NOT_SAVED_YET).count(), 0);
      assert.deepEqual(errors, []);
    }
  });

  test(`a read that began before a ${kind} was saved does not take it back`, async (t) => {
    for (const how of ['a change', 'Try again'] as const) {
      const { page } = await orderedServer(t, how === 'a change' ? {} : { refused: T4_LOST });
      if (how === 'Try again') {
        await turn.first(page);
        if (kind === 'title') await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
        else await messages(page).getByText(NOT_SAVED_YET).waitFor();
        await works(page);
      }
      const read = await catchNext(page, 'GET /api/tasks/t4');
      const list = await catchNext(page, 'GET /api/projects/p1/tasks');
      await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4' }));
      await read.caught();
      await list.caught();
      const reads = await sent(page, 'GET', '/api/tasks/t4');
      if (how === 'a change') await turn.first(page);
      else if (kind === 'title') await panelOf(page).getByRole('button', { name: 'Try again' }).click();
      else await again(page);
      await until(page, turn.firstShown);
      await read.release();
      await list.release();
      assert.ok(turn.firstShown(await shownOfT4(page)), JSON.stringify(await shownOfT4(page)));
      await page.waitForFunction((before: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path.split('?')[0] === '/api/tasks/t4').length > before, reads);
      await until(page, turn.firstShown);
      assert.equal(await sent(page, 'GET', '/api/tasks/t4'), reads + 1, 'read once more');
    }
  });
}

test('the answer to a slow change puts back nothing else that was saved since', async (t) => {
  for (const [slow, slowShown, later, laterShown] of [
    [(page: any) => pick(page, 'Status', 'Done'), (s: Shown) => s.status.includes('Done') && s.column === 'done', (page: any) => pick(page, 'Priority', 'P0 — Urgent'), (s: Shown) => s.priority.includes('P0')],
    [writeField('Paper', 'Glossy'), (s: Shown) => s.paper === 'Glossy', writeField('Copies', '350'), (s: Shown) => s.copies === '350'],
    [writeTitle('First'), (s: Shown) => s.title === 'First' && s.card.includes('First'), (page: any) => pick(page, 'Status', 'In Progress'), (s: Shown) => s.column === 'in_progress' && s.status.includes('In Progress')],
  ] as const) {
    // Whichever of the two answers comes last.
    for (const last of ['slow', 'later']) {
      const { page, errors } = await orderedServer(t, { offline: true, clock: true });
      const first = await catchNext(page, PATCH_T4);
      await slow(page);
      await first.caught();
      await backToT4(page);
      if (last === 'slow') {
        await later(page);
        // The first is not answered for so long that the next one goes.
        await pastTheWait(page);
        await until(page, laterShown);
        await first.release();
      } else {
        const second = await catchNext(page, PATCH_T4);
        await later(page);
        await pastTheWait(page);
        await second.caught();
        await first.release();
        await second.release();
      }
      assert.ok(laterShown(await shownOfT4(page)), JSON.stringify(await shownOfT4(page)));
      await until(page, (shown) => slowShown(shown) && laterShown(shown));
      assert.deepEqual(errors, []);
    }
  }
});

test('the answer to a slow change puts back nothing that a newer read brought', async (t) => {
  const { page } = await orderedServer(t);
  const slow = await catchNext(page, PATCH_T4);
  await pick(page, 'Status', 'Done');
  await slow.caught();
  await page.evaluate(() => {
    (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').title = 'Renamed by Mara';
    (window as any).__deftDeliver('task:updated', { id: 't4' });
  });
  const renamed = (shown: Shown) => shown.title === 'Renamed by Mara' && shown.card.includes('Renamed by Mara');
  await until(page, renamed);
  await slow.release();
  assert.ok(renamed(await shownOfT4(page)), JSON.stringify(await shownOfT4(page)));
  await until(page, (shown) => renamed(shown) && shown.status.includes('Done') && shown.column === 'done');
});

test('a card that is moved later takes away the message of the status that was not saved', async (t) => {
  const { page } = await orderedServer(t, { refused: T4_LOST });
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved.').waitFor();
  await closeTask(page);
  await works(page);
  await dragFirstCard(page);
  const to = await box(column(page, 'in_progress'));
  await page.mouse.move(to.x + to.width / 2, to.y + 200, { steps: 12 });
  await page.mouse.up();
  await column(page, 'in_progress').locator('[data-task-card="t4"]').waitFor();
  await messages(page).getByText(NOT_SAVED_YET).waitFor({ state: 'detached' });
  assert.equal((await kept(page)).status, 'in_progress');
});

for (const [kind, request, make, shown] of [
  ['title', 'PATCH /api/tasks/t3', writeTitle('Second'), (page: any) => heading(page, 'Second').waitFor()],
  ['status', 'PATCH /api/tasks/t3', (page: any) => pick(page, 'Status', 'Done'), (page: any) => fieldOf(page, 'Status').getByText('Done').waitFor()],
  ['custom field', 'PATCH /api/tasks/t3', writeField('Paper', 'Glossy'), (page: any) => page.waitForFunction(() => (document.querySelector('[aria-label="Paper"]') as HTMLInputElement | null)?.value === 'Glossy')],
  ['label', 'POST /api/tasks/t3/labels', addUrgent, (page: any) => panelOf(page).getByRole('button', { name: 'Remove Urgent' }).waitFor()],
] as const) {
  test(`a ${kind} saved while another task was refused shows in its own task`, async (t) => {
    const { page, errors } = await orderedServer(t, { at: AT_T4, offline: true });
    await openT3(page);
    const slow = await catchNext(page, request, 'released');
    await make(page);
    await slow.caught();
    await goTo(page, AT_T4);
    await heading(page, 'Saddle stitch and trim').waitFor();
    // With half a comment the panel stays, and so does what it knows.
    await panelOf(page).getByRole('tab', { name: /^Comments/ }).click();
    await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).click();
    await page.keyboard.type('Half a thought');
    await refuseTask(page);
    await panelOf(page).getByText('This task is no longer available').waitFor();
    await openT3(page);
    await slow.release();
    await shown(page);
    assert.deepEqual(errors, []);
  });
}

test('of three changes of a field made at once the first and the last are sent', async (t) => {
  const { page } = await orderedServer(t);
  const first = await catchNext(page, PATCH_T4, 'released');
  await writeField('Paper', 'First')(page);
  await first.caught();
  await writeField('Paper', 'Between')(page);
  await writeField('Paper', 'Second')(page);
  await first.release();
  await until(page, TURNS['custom field']!.secondShown);
  assert.equal((await kept(page)).metadata.paper, 'Second');
  assert.equal((await writesOfT4(page)).length, 2);
});

test('a status picked right after Try again for another one is the one that counts', async (t) => {
  const { page } = await orderedServer(t, { refused: T4_LOST });
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved.').waitFor();
  await works(page);
  const retry = await catchNext(page, PATCH_T4, 'released');
  await again(page);
  await retry.caught();
  await pick(page, 'Status', 'In Progress');
  await drawn(page);
  assert.equal((await writesOfT4(page)).length, 2, 'the pick waits for the Try again');
  await retry.release();
  await until(page, TURNS.status!.secondShown);
  assert.equal((await kept(page)).status, 'in_progress');
  await messages(page).getByText(NOT_SAVED_YET).waitFor({ state: 'detached' });
});

for (const [what, edit, holds] of [
  ['a field was edited', (page: any) => pick(page, 'Priority', 'P0 — Urgent'), (row: any) => row.priority === 'p0'],
  ['the panel closed on a title', async (page: any) => { await panelOf(page).getByRole('heading').first().click(); await titleBox(page).fill('Trim first'); }, (row: any) => row.title === 'Trim first'],
  ['the panel closed on a description', (page: any) => typeAtEnd(page, ' Trim first.'), (row: any) => row.description.includes('Trim first.')],
] as const) {
  test(`a card is moved at once after ${what}, and both are saved`, async (t) => {
    const { page, errors } = await orderedServer(t, { offline: true });
    if (what.includes('description')) await descriptionOf(page).waitFor();
    const save = await catchNext(page, PATCH_T4, 'released');
    await edit(page);
    await closeTask(page);
    await save.caught();
    await dropOn(page, 't4', 't3');
    await column(page, 'in_progress').locator('[data-task-card="t4"]').waitFor();
    assert.equal((await writesOfT4(page)).length, 1, 'the move waits for the save');
    await watchColumn(page, 't4', 'todo');
    await save.release();
    await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').status === 'in_progress');
    await drawn(page);
    const held = await kept(page);
    assert.ok(holds(held), JSON.stringify(held));
    assert.equal((await writesOfT4(page)).length, 2);
    assert.equal(await column(page, 'in_progress').locator('[data-task-card="t4"]').count(), 1);
    assert.equal(await page.evaluate(() => (window as any).__seenThere), 0, 'the card stays where it was put');
    assert.equal(await page.getByText('This task changed elsewhere').count(), 0);
    assert.deepEqual(errors, []);
  });
}

test('changes of two tasks do not wait for each other', async (t) => {
  const { page } = await orderedServer(t);
  const slow = await catchNext(page, PATCH_T4);
  await pick(page, 'Status', 'Done');
  await slow.caught();
  await openT3(page);
  await pick(page, 'Status', 'Done');
  await fieldOf(page, 'Status').getByText('Done').waitFor();
  assert.equal((await kept(page, 't3')).status, 'done');
  await slow.release();
});

test('what waits when the page goes away is sent then', async (t) => {
  const { page } = await orderedServer(t);
  await catchNext(page, PATCH_T4, 'released').then(async (slow) => { await pick(page, 'Status', 'Done'); await slow.caught(); });
  await pick(page, 'Priority', 'P0 — Urgent');
  await addUrgent(page);
  await panelOf(page).getByRole('heading').first().click();
  await titleBox(page).fill('Trim first');
  await drawn(page);
  assert.deepEqual(await writesOfT4(page), [PATCH_T4]);
  await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
  assert.deepEqual((await writesOfT4(page)).sort(), [PATCH_T4, PATCH_T4, PATCH_T4, 'POST /api/tasks/t4/labels']);
  const held = await kept(page);
  assert.deepEqual([held.title, held.priority, held.labels.length], ['Trim first', 'p0', 1]);
});

test('a save that comes while the body of a read is on its way is not taken back by it', async (t) => {
  const { page } = await orderedServer(t);
  await page.evaluate(() => {
    const before = (window as any).__deftApiOverride;
    let reads = 0;
    (window as any).__deftApiOverride = (method: string, bare: string, full: string) => {
      if (method !== 'GET' || !full.startsWith('/api/tasks/t4?include') || ++reads > 1) return before(method, bare, full);
      const old = JSON.stringify(before(method, bare, full).body);
      return new Response(new ReadableStream({ start(stream) { (window as any).__endBody = () => { stream.enqueue(new TextEncoder().encode(old)); stream.close(); }; } }));
    };
    (window as any).__deftDeliver('task:updated', { id: 't4' });
  });
  await page.waitForFunction(() => (window as any).__endBody);
  await drawn(page);
  await pick(page, 'Status', 'Done');
  await until(page, TURNS.status!.firstShown);
  await page.evaluate(() => {
    (window as any).__statuses = [];
    new MutationObserver(() => (window as any).__statuses.push(document.querySelector('section[aria-label="Task"] [role="group"][aria-label="Status"]')!.textContent)).observe(document.getElementById('root')!, { subtree: true, childList: true, characterData: true });
    (window as any).__endBody();
  });
  await drawn(page);
  const statuses: string[] = await page.evaluate(() => (window as any).__statuses);
  assert.ok(statuses.every((one) => one.includes('Done')), statuses.join());
});

test('a newer title takes away the message of the older one as soon as it is sent, also when it fails', async (t) => {
  const { page } = await orderedServer(t, { refused: T4_LOST });
  await writeTitle('First')(page);
  await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
  await closeTask(page);
  await messages(page).getByText('The title “First” was not saved.').waitFor();
  await goTo(page, AT_T4);
  await heading(page, 'Saddle stitch and trim').waitFor();
  await writeTitle('Second')(page);
  await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
  assert.equal(await titleBox(page).inputValue(), 'Second');
  assert.equal(await messages(page).getByText('First').count(), 0);
  assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 0);
  // Closed again: the message is about the second one.
  await closeTask(page);
  await messages(page).getByText('The title “Second” was not saved.').waitFor();
  await works(page);
  await again(page);
  await messages(page).getByText('was not saved').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'Second');
});

test('"Status saved." is said once, for the change that was not saved before', async (t) => {
  const { page } = await orderedServer(t, { refused: T4_LOST });
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('was not saved').waitFor();
  await works(page);
  await pick(page, 'Status', 'In Progress');
  await messages(page).getByText('Status saved.').waitFor();
  // The pointer on it keeps it there.
  await messages(page).getByText('Status saved.').hover();
  await page.evaluate(() => { (document.querySelector('[data-toast]') as HTMLElement).dataset.first = 'yes'; });
  await panelOf(page).getByRole('group', { name: 'Status', exact: true }).getByRole('button').focus();
  await page.keyboard.press('Enter');
  // The choices take the focus a moment after they open.
  await page.waitForFunction(() => document.activeElement?.closest('[role="dialog"]'));
  await page.getByRole('dialog', { name: 'Status' }).getByRole('button', { name: 'In Review', exact: true }).press('Enter');
  await until(page, (s) => s.column === 'in_review');
  assert.equal(await page.locator('[data-toast][data-first]').count(), 1, 'the message is the one from before');
  assert.equal(await messages(page).getByText('Status saved.').count(), 1);
  // One that is not saved takes its place.
  await refuse(page, T4_LOST);
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved.').waitFor();
  assert.equal(await messages(page).getByText('Status saved.').count(), 0);
});

test('the version that was chosen stays when the task is closed and opened while another change is on its way', async (t) => {
  const { page, errors } = await orderedServer(t);
  await elsewhere(page, { description: '<p>Theirs.</p>' }, '');
  const first = await catchNext(page, PATCH_T4);
  await typeAtEnd(page, ' First.');
  await first.caught();
  const priority = await catchNext(page, PATCH_T4);
  await pick(page, 'Priority', 'P3 — Low');
  await typeAtEnd(page, ' Later.');
  await page.waitForTimeout(950);
  await first.release();
  await priority.caught();
  await otherVersion(page).getByRole('button', { name: 'Use the other version', exact: true }).click();
  await backToT4(page);
  assert.equal(await descriptionOf(page).textContent(), 'Theirs.');
  assert.equal(await panelOf(page).getByText('Saving description…').count(), 0);
  await typeAtEnd(page, ' And more.');
  await page.waitForTimeout(950);
  await priority.release();
  await panelOf(page).getByText('Description saved').waitFor();
  assert.equal(await onServer(page), '<p>Theirs. And more.</p>');
  const texts: string[] = await page.evaluate(() => (window as any).__patches.map((one: any) => one.change.description).filter(Boolean));
  assert.deepEqual([...new Set(texts.slice(1))], ['<p>Theirs. And more.</p>'], 'the words that were not chosen are not sent');
  assert.deepEqual(errors, []);
});

test('a 502 HTML answer from a proxy on a task panel save tells the person and offers Try again', async (t) => {
  const { page, errors } = await orderedServer(t);
  const proxy502 = (on: boolean) => page.evaluate((down: boolean) => {
    const w = window as any;
    w.__proxy502 = down;
    if (w.__proxyWrapped) return;
    w.__proxyWrapped = true;
    const before = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, bare: string, full: string) => (
      w.__proxy502 && method === 'PATCH' && bare === '/api/tasks/t4'
        ? new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } })
        : before(method, bare, full)
    );
  }, on);

  await proxy502(true);
  await pick(page, 'Status', 'Done');
  await messages(page).getByText('Status “Done” was not saved. Check your connection and try again.').waitFor();
  assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 1);
  await proxy502(false);
  await again(page);
  await messages(page).getByText('was not saved').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).status, 'done');

  await proxy502(true);
  await writeTitle('Trim on press 3')(page);
  await panelOf(page).getByText('This title is not saved. Check your connection and try again.').waitFor();
  assert.equal(await panelOf(page).getByRole('button', { name: 'Try again' }).count(), 1);
  await closeTask(page);
  await messages(page).getByText('The title “Trim on press 3” was not saved. Check your connection and try again.').waitFor();
  assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 1);
  await proxy502(false);
  await again(page);
  await messages(page).getByText('was not saved').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'Trim on press 3');
  assert.deepEqual(errors, []);
});

test('a column offers a new task only where one can start', async (t) => {
  const { page } = await open(t);
  await column(page, 'todo').getByRole('button', { name: 'Add task to To Do' }).waitFor();
  for (const id of STATUSES) assert.equal(await column(page, id).getByRole('button', { name: /^Add task to/ }).count(), ['done', 'cancelled'].includes(id) ? 0 : 1, id);
  await column(page, 'in_review').getByRole('button', { name: /^Add task to/ }).click();
  await page.getByRole('dialog', { name: 'New task' }).getByRole('button', { name: /In Review/ }).waitFor();
});

const titlesIn = (page: any, id: string): Promise<string[]> => column(page, id).locator('[data-task-card]').evaluateAll((cards: Element[]) => cards.map((el) => el.getAttribute('data-task-card')!));

test('a card dropped between two tasks that share a place stays there, and a drop that fails puts all back', async (t) => {
  const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: 0 }));
  const { page, errors } = await open(t, { keeps: true, tasks });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't2', 't3', 't4']);
  await page.evaluate(() => { (window as any).__deftTestData.refused = { 'PATCH /api/tasks/t4': { status: 500, body: { error: 'Unavailable' } } }; });
  await dropOn(page, 't4', 't2');
  await page.getByText('Update failed. Your previous value was restored.').waitFor();
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't2', 't3', 't4']);
  await works(page);
  await page.waitForTimeout(150);
  await hold(page, 'PATCH /api/tasks/t4');
  await dropOn(page, 't4', 't2');
  await page.waitForTimeout(400);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't4', 't2', 't3'], 'at once, before the answer');
  await letGo(page);
  await page.waitForTimeout(400);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't4', 't2', 't3']);
  const { after_task_id: afterId, sort_order: place } = await page.evaluate(() => (window as any).__deftLastPatch);
  assert.deepEqual([afterId, place], ['t1', undefined]);
  // The next drop has places to go between.
  await dropOn(page, 't3', 't4');
  await page.waitForTimeout(400);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't3', 't4', 't2']);
  assert.deepEqual(errors, []);
});

test('a card says what its task waits for and that it repeats, and follows the task it waits for', async (t) => {
  const waits = (open: boolean) => [{ id: 'away', key: 'BCN-2', open }];
  const mine = { assignee_id: 'u-priya', assignee_name: 'Priya Shah' };
  for (const at of ['/tasks?project=p1&view=board', '/tasks?view=my']) {
    const { page, errors } = await open(t, { at, tasks: [
      { ...task(4, 'Saddle stitch and trim', 'todo'), ...mine, blockers: waits(true), recurrence: 'weekly' },
      { ...task(3, 'Print run on Press 2', 'in_progress'), ...mine, blockers: [...waits(true), { id: 'x', key: 'BCN-9', open: true }] },
      { ...task(7, 'Spot-check colour', 'done'), ...mine, blockers: waits(true) },
    ] });
    await card(page, 't4').getByText('Blocked by BCN-2', { exact: true }).waitFor();
    await card(page, 't4').getByText('Recurring', { exact: true }).waitFor();
    await card(page, 't3').getByText('Blocked by 2 tasks', { exact: true }).waitFor();
    assert.equal(await card(page, 't7').getByText(/^Blocked/).count(), 0, 'finished work waits for nothing');
    await page.waitForTimeout(300);
    // The other task, of a project that is not open here, was finished.
    await page.evaluate((blockers: unknown) => {
      (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').blockers = blockers;
      (window as any).__deftDeliver('task:updated', { id: 'away', project_id: 'p2', changed_fields: ['status'] });
    }, waits(false));
    await card(page, 't4').getByText(/^Blocked/).waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  }
});

test('in the table a double click on a title opens the task, and one click, Enter or Space edits the title', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table', keeps: true });
  const title = page.getByRole('button', { name: 'Saddle stitch and trim', exact: true });
  const field = page.getByLabel('Title for FEST-4');
  await title.dblclick({ delay: 40 });
  await heading(page, 'Saddle stitch and trim').waitFor();
  await page.waitForTimeout(500);
  assert.equal(await field.count(), 0, 'the first of two clicks does not edit');
  await panelOf(page).getByRole('button', { name: /^Close/ }).first().click();
  await title.click();
  await field.fill('Stitch and trim');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Stitch and trim', exact: true }).waitFor();
  assert.equal(await sent(page, 'PATCH', '/api/tasks/t4'), 1);
  for (const key of ['Enter', 'Space']) {
    await page.getByRole('button', { name: 'Print run on Press 2', exact: true }).focus();
    await page.keyboard.press(key);
    assert.equal(await page.getByLabel('Title for FEST-3').count(), 1, `${key} edits at once`);
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(errors, []);
});

test('the width of a column is used when its number is finished, in the table and by the keyboard', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table' });
  const wide = async (name: string) => (await box(page.getByRole('columnheader', { name }))).width;
  await page.getByRole('columnheader', { name: 'Assignee' }).waitFor();
  const before = await wide('Assignee');
  await page.getByRole('button', { name: /^Views/ }).click();
  const field = (name: string) => page.getByLabel(`${name} width`, { exact: true });
  await field('Assignee').focus();
  await field('Assignee').selectText();
  await page.keyboard.type('300', { delay: 30 });
  assert.equal(await field('Assignee').inputValue(), '300', 'it stays as typed');
  assert.equal(await wide('Assignee'), before);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  assert.equal(await wide('Assignee'), 300);
  for (const [name, typed, used] of [['Status', '64', 64], ['Labels', '5', 64], ['Title', '9000', 800], ['ID', '150', 150], ['Due', '', 110]] as const) {
    await field(name).fill(typed);
    await field('Assignee').focus();
    await page.waitForTimeout(50);
    assert.equal(await field(name).inputValue(), String(used), name);
    if (name !== 'Due') assert.equal(await wide(name), used, name);
  }
  assert.equal(await wide('Assignee'), 300, 'the others leave it as it is');
  const [key, title] = [await box(page.getByRole('columnheader', { name: 'ID' })), await box(page.getByRole('columnheader', { name: 'Title' }))];
  assert.equal(title.x, key.x + key.width);
  for (const [typed, leave, used] of [['200', () => page.mouse.click(5, 5), 200], ['250', () => page.keyboard.press('Escape'), 200]] as const) {
    await field('Assignee').fill(typed);
    await leave();
    await field('Assignee').waitFor({ state: 'detached' });
    // The menu is gone a moment before the width is used.
    for (let i = 0; i < 40 && await wide('Assignee') !== used; i += 1) await page.waitForTimeout(50);
    await page.waitForTimeout(100);
    assert.equal(await wide('Assignee'), used, 'a click outside uses it, Escape does not');
    await page.getByRole('button', { name: /^Views/ }).click();
  }
  assert.deepEqual(errors, []);
});

test('the filter Project is there in My Tasks, and neither offered nor used inside a project', async (t) => {
  const beacon = { ...PROJECT, id: 'p2', name: 'Beacon', prefix: 'BCN' };
  for (const [at, offered] of [['view=board&project=p1', 0], ['view=table&project=p1', 0], ['view=board&project=p1&filterProject=p2', 0], ['view=my', 1]] as const) {
    const { page } = await open(t, { at: `/tasks?${at}`, projects: [PROJECT, beacon], tasks: TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' })) });
    await page.getByText('Saddle stitch and trim').first().waitFor();
    assert.equal(await page.getByRole('button', { name: 'Project', exact: true }).count(), offered, at);
    assert.equal(await page.getByText('Clear all').count(), 0, at);
  }
});

test('My Tasks stays My Tasks in every view, on a screen and on a phone', async (t) => {
  const mine = { assignee_id: 'u-priya', due_date: `${new Date().toISOString().slice(0, 7)}-15T00:00:00.000Z` };
  const beacon = { ...PROJECT, id: 'p2', name: 'Beacon', prefix: 'BCN' };
  const tasks = [{ ...task(4, 'Saddle stitch and trim', 'todo'), ...mine }, { ...task(1, 'Book the hall', 'todo'), ...mine, id: 'b1', project_id: 'p2', project_prefix: 'BCN', project_name: 'Beacon' }];
  for (const width of [1190, 390]) {
    const { page, errors } = await open(t, { at: '/tasks?view=my&priority=p1', width, projects: [PROJECT, beacon], tasks, keeps: true, answers: { 'GET /api/members': [{ id: 'u-priya', name: 'Priya Shah', avatar_url: null, kind: 'human' }] } });
    const choose = async (name: string) => {
      if (width > 390) return page.getByRole('tab', { name, exact: true }).click();
      await page.getByRole('button', { name: /^Task view/ }).click();
      await page.getByRole('menuitem', { name, exact: true }).click();
    };
    await page.getByRole('region', { name: 'Beacon' }).waitFor();
    for (const name of ['Table', 'Timeline', 'Calendar', 'Board']) {
      await choose(name);
      await page.waitForFunction((layout: string | null) => new URLSearchParams(location.search).get('layout') === layout, name === 'Board' ? null : name.toLowerCase());
      for (const title of ['Saddle stitch and trim', 'Book the hall']) await page.getByText(title).first().waitFor();
      if (name !== 'Board') for (const key of ['FEST-4', 'BCN-1']) await page.getByText(key, { exact: true }).first().waitFor({ state: 'attached' });
      await page.getByRole('heading', { level: 1, name: 'My Tasks' }).waitFor();
      const search = new URLSearchParams(await page.evaluate(() => location.search));
      assert.deepEqual([search.get('view'), search.get('priority'), search.get('project')], ['my', 'p1', null], `${name} at ${width}`);
      assert.equal(await page.getByRole('button', { name: /^Add task on/ }).count(), 0, 'no project is open to add to');
      if (name === 'Calendar') assert.equal(await page.getByText('Unassigned').count(), 0, 'the list names the person by id alone');
    }
    assert.equal(await sent(page, 'GET', '/api/tasks/table'), 0, 'it is read whole in each');
    assert.deepEqual(errors, []);
  }
});

test('the table of My Tasks sorts, changes a task and takes its density without leaving', async (t) => {
  const tasks = TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' }));
  const answers = { 'GET /api/members': [{ id: 'u-priya', name: 'Priya Shah', avatar_url: null, kind: 'human' }] };
  const { page, errors } = await open(t, { at: '/tasks?view=my&layout=table', tasks, answers, keeps: true });
  // The list names the person by id alone.
  await page.locator('.task-table-row').first().getByText('P', { exact: true }).waitFor();
  await page.getByRole('columnheader').getByRole('button', { name: 'Title' }).click();
  const titles = () => page.locator('.task-table-row').evaluateAll((rows: Element[]) => rows.map((row) => /Print|Saddle|Spot/.exec(row.textContent!)![0]));
  assert.deepEqual(await titles(), ['Print', 'Saddle', 'Spot']);
  await page.getByLabel('Priority for Print run on Press 2').selectOption('p0');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.priority === 'p0');
  await page.getByRole('button', { name: /^Views/ }).click();
  await page.getByRole('button', { name: 'compact' }).click();
  await page.waitForTimeout(100);
  const search = new URLSearchParams(await page.evaluate(() => location.search));
  assert.deepEqual([search.get('view'), search.get('layout')], ['my', 'table']);
  await changed(page, 't4', null);
  await page.waitForFunction(() => document.querySelectorAll('.task-table-row').length === 2);
  assert.deepEqual(errors, []);
});

test('typing over a date of the filter uses no date on the way, and a menu that closes keeps the finished one', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table&dateFrom=2026-12-26' });
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_from=2026-12-26')));
  const keys = await dateKeys(page);
  const asked = () => page.evaluate(() => [...new Set((window as any).__deftApiCalls.map((c: any) => /date_from=([^&]*)/.exec(c.path)?.[1]).filter(Boolean))]);
  await page.getByRole('button', { name: /^Due/ }).first().click();
  const from = page.getByLabel('From', { exact: true });
  await from.focus();
  // With its first number typed, a day or a month is already a whole date.
  await page.keyboard.type(keys('2027-11-15'), { delay: 120 });
  assert.equal(await from.inputValue(), '2027-11-15');
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_from=2027-11-15')));
  assert.deepEqual(await asked(), ['2026-12-26', '2027-11-15']);
  await page.getByLabel('To', { exact: true }).focus();
  await from.focus();
  await page.keyboard.type(keys('2028-10-12'), { delay: 20 });
  await page.mouse.click(5, 5);
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_from=2028-10-12')));
  assert.deepEqual(await asked(), ['2026-12-26', '2027-11-15', '2028-10-12']);
  await page.getByRole('button', { name: /^Due/ }).first().click();
  await from.focus();
  await page.keyboard.type('2029-7-1', { delay: 20 });
  await page.mouse.click(5, 5);
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_from=2029-07-01')));
  assert.deepEqual(await asked(), ['2026-12-26', '2027-11-15', '2028-10-12', '2029-07-01']);
  assert.deepEqual(errors, []);
});

test('a project archived while another page was open is not shown when Tasks opens again', async (t) => {
  const { page, errors } = await open(t, { projects: [PROJECT, BEACON], tasks: [...TASKS, HALL] });
  await card(page, 't4').waitFor();
  await comeBack(page, () => page.evaluate((left: unknown) => {
    (window as any).__deftTestData.projects = [left];
    (window as any).__deftProjectChange({ id: 'p1', action: 'archived' });
    window.history.replaceState(null, '', '/tasks');
  }, BEACON));
  // The server has not answered yet.
  assert.equal(await page.getByText(PROJECT.name).count(), 0);
  assert.equal(await card(page, 't4').count(), 0);
  await h1(page, 'Beacon').waitFor();
  await answer(page);
  await card(page, 'b1').waitFor();
  assert.deepEqual(errors, []);
});

const askedFrom = (page: any): Promise<string[]> => page.evaluate(() => [...new Set((window as any).__deftApiCalls.filter((c: any) => c.path.startsWith('/api/tasks/table')).map((c: any) => new URLSearchParams(c.path.split('?')[1]).get('date_from')))] as string[]);

test('Escape in a date of the filter closes the menu and uses nothing of what was typed', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table&dateFrom=2026-12-26' });
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path.includes('date_from=2026-12-26')));
  const keys = await dateKeys(page);
  const from = page.getByLabel('From', { exact: true });
  for (const typed of [keys('2027-11-15'), '2027-11-15']) {
    await page.getByRole('button', { name: /^Due/ }).first().click();
    await from.focus();
    await page.keyboard.type(typed);
    await page.keyboard.press('Escape');
    await from.waitFor({ state: 'detached' });
    await page.waitForTimeout(900);
    assert.deepEqual(await askedFrom(page), ['2026-12-26'], typed);
  }
  assert.equal(new URLSearchParams(await page.evaluate(() => location.search)).get('dateFrom'), '2026-12-26');
  assert.deepEqual(errors, []);
});

test('a date of the filter that is emptied with the keyboard is taken away, and half of one changes nothing', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table&dateFrom=2026-12-26' });
  const from = page.getByLabel('From', { exact: true });
  const inAddress = () => page.evaluate(() => new URLSearchParams(location.search).get('dateFrom'));
  const empty = async (parts: number) => {
    await page.getByRole('button', { name: /^Due/ }).first().click();
    await from.focus();
    for (let part = 0; part < parts; part += 1) { await page.keyboard.press('Backspace'); await page.keyboard.press('ArrowRight'); }
  };
  await page.getByRole('button', { name: 'Export CSV' }).waitFor();
  await empty(1);
  await page.waitForTimeout(900);
  assert.equal(await inAddress(), '2026-12-26', 'half of a date');
  await page.mouse.click(5, 5);
  await from.waitFor({ state: 'detached' });
  assert.equal(await inAddress(), '2026-12-26');
  await empty(3);
  assert.equal(await inAddress(), '2026-12-26', 'not before the pause');
  await page.waitForFunction(() => !location.search.includes('dateFrom'));
  assert.equal(await from.count(), 1, 'the menu stays open');
  await goTo(page, '/tasks?project=p1&view=table&dateFrom=2026-12-27');
  await page.keyboard.press('Escape');
  await from.waitFor({ state: 'detached' });
  await empty(3);
  await page.mouse.click(5, 5);
  await page.waitForFunction(() => !location.search.includes('dateFrom'));
  assert.deepEqual(errors, []);
});

test('a date of the filter that is emptied and typed anew at once keeps the old one until the new one is whole', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table&dateFrom=2026-12-26' });
  const from = page.getByLabel('From', { exact: true });
  const inAddress = () => page.evaluate(() => new URLSearchParams(location.search).get('dateFrom'));
  await page.getByRole('button', { name: 'Export CSV' }).waitFor();
  const keys = (await dateKeys(page))('2027-11-15');
  const emptyAndBegin = async () => {
    await page.getByRole('button', { name: /^Due/ }).first().click();
    await from.focus();
    for (let part = 0; part < 3; part += 1) { await page.keyboard.press('Backspace'); await page.keyboard.press('ArrowRight'); }
    for (let part = 0; part < 3; part += 1) await page.keyboard.press('ArrowLeft');
    await page.keyboard.type(keys.slice(0, 2));
    assert.equal(await from.evaluate((field: HTMLInputElement) => field.validity.badInput), true, 'half typed');
  };
  await emptyAndBegin();
  await page.waitForTimeout(900);
  assert.equal(await inAddress(), '2026-12-26', 'longer than the pause');
  await page.keyboard.type(keys.slice(2));
  await page.waitForFunction(() => location.search.includes('dateFrom=2027-11-15'));
  assert.deepEqual(await askedFrom(page), ['2026-12-26', '2027-11-15']);
  await page.keyboard.press('Escape');
  await from.waitFor({ state: 'detached' });
  await emptyAndBegin();
  await page.mouse.click(5, 5);
  await from.waitFor({ state: 'detached' });
  await page.waitForTimeout(900);
  assert.equal(await inAddress(), '2027-11-15', 'left while half typed');
  assert.deepEqual(errors, []);
});

test('fast typing in the search of a filter keeps every letter', async (t) => {
  const members = ['Priya Shah', 'Rahul Mehta', 'Rahel Stern'].map((name, at) => ({ id: `u${at}`, name, email: null, avatar_url: null, kind: 'human' }));
  const { page, errors } = await open(t, { answers: { 'GET /api/members': members, 'GET /api/tasks/labels': [{ id: 'l1', name: 'Print', color: '#336699' }, { id: 'l2', name: 'Paper', color: '#993366' }] } });
  for (const [menu, label, typed, left] of [['Assignee', 'Search members...', 'rahul mehta', 'Rahul Mehta'], ['Labels', 'Search labels...', 'paper', 'Paper']] as const) {
    await page.getByRole('button', { name: menu, exact: true }).click();
    const search = page.getByLabel(label);
    await search.click();
    await page.keyboard.type(typed);
    assert.equal(await search.inputValue(), typed);
    assert.ok(await search.evaluate((el: Element) => el === document.activeElement));
    const choices = await page.getByRole('dialog', { name: menu }).getByRole('checkbox').allTextContents();
    assert.deepEqual(choices.filter((name: string) => name !== 'My tasks').map((name: string) => name.endsWith(left)), [true]);
    await page.keyboard.press('Escape');
  }
  assert.deepEqual(errors, []);
});

test('the first click on a title does not edit it once the person went on to something else', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table' });
  const title = page.getByRole('button', { name: 'Saddle stitch and trim', exact: true });
  const field = page.getByLabel('Title for FEST-4');
  for (const goOn of [
    () => page.getByRole('button', { name: /^Priority/ }).first().click(),
    () => page.getByLabel('Priority for Print run on Press 2').focus(),
    () => page.keyboard.press('c'),
  ]) {
    await title.click();
    await goOn();
    await page.waitForTimeout(450);
    assert.equal(await field.count(), 0);
    await page.keyboard.press('Escape');
  }
  await title.click();
  await field.waitFor();
  assert.deepEqual(errors, []);
});

test('a saved view that hides the number or the title shows the table with both', async (t) => {
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table', answers: { 'GET /api/tasks/saved-views': [{ id: 'v1', name: 'Lean', user_id: 'u-priya', is_shared: false,
    config: { version: 1, view: 'table', filters: {}, projectId: 'p1', columns: ['number', 'title', 'labels'].map((id, position) => ({ id, visible: false, position })) } }] } });
  await page.getByRole('columnheader', { name: 'Labels' }).waitFor();
  await page.getByRole('button', { name: /^Views/ }).click();
  await page.getByRole('button', { name: 'Lean', exact: true }).click();
  await page.getByRole('columnheader', { name: 'Labels' }).waitFor({ state: 'detached' });
  for (const name of ['ID', 'Title']) assert.equal(await page.getByRole('columnheader', { name, exact: true }).count(), 1, name);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('a project archived in one tab leaves the other tab too, and archiving the last one leaves an empty page', async (t) => {
  const { page, errors } = await open(t, { projects: [PROJECT, BEACON], tasks: [...TASKS, HALL] });
  const { page: other, errors: otherErrors } = await open(t, { projects: [PROJECT, BEACON], tasks: [...TASKS, HALL], beside: page });
  await card(page, 't4').waitFor();
  await card(other, 't4').waitFor();
  for (const tab of [page, other]) await tab.evaluate((left: unknown) => { (window as any).__deftTestData.projects = [left]; }, BEACON);
  await page.evaluate(() => (window as any).__deftProjectChange({ id: 'p1', action: 'archived' }));
  for (const tab of [page, other]) {
    await card(tab, 'b1').waitFor();
    assert.equal(await tab.getByText(PROJECT.name).count(), 0);
  }
  for (const tab of [page, other]) await tab.evaluate(() => { (window as any).__deftTestData.projects = []; });
  await other.evaluate(() => (window as any).__deftProjectChange({ id: 'p2', action: 'archived' }));
  for (const tab of [page, other]) {
    await tab.getByRole('button', { name: 'Import tasks from CSV' }).waitFor();
    assert.equal(await tab.locator('[data-task-card]').count(), 0);
    assert.equal(await tab.getByText(NOT_HERE).count(), 0);
  }
  assert.deepEqual([errors, otherErrors], [[], []]);
});

test('the places that come with one move leave a card alone that is moved at the same time', async (t) => {
  const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: 0 }));
  const { page, errors } = await open(t, { keeps: true, tasks });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const w = window as any;
    w.__go = {};
    w.__deftHold = Object.fromEntries(['t3', 't4'].map((id) => [`PATCH /api/tasks/${id}`, new Promise((resolve) => { w.__go[id] = resolve; })]));
    // Each answer is made from what its own request sent.
    const server = w.__deftApiOverride;
    w.__deftApiOverride = async (method: string, bare: string, full: string) => {
      const patch = w.__deftLastPatch;
      const held = method === 'PATCH' ? w.__deftHold?.[`${method} ${bare}`] : undefined;
      if (!held) return server(method, bare, full);
      await held;
      delete w.__deftHold[`${method} ${bare}`];
      w.__deftLastPatch = patch;
      return server(method, bare, full);
    };
  });
  await dropOn(page, 't4', 't2');
  await page.waitForTimeout(200);
  await dropOn(page, 't3', 't4');
  await page.waitForTimeout(200);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't3', 't4', 't2']);
  await page.evaluate(() => (window as any).__go.t4());
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't3', 't4', 't2'], 'its own answer is still on its way');
  await page.evaluate(() => (window as any).__go.t3());
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't3', 't4', 't2']);
  assert.deepEqual(errors, []);
});

test('two cards moved at the same time stay where they were dropped when the second answer comes first', async (t) => {
  const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: 0 }));
  const { page, errors } = await open(t, { keeps: true, tasks });
  await card(page, 't4').waitFor();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const w = window as any;
    w.__go = {};
    const server = w.__deftApiOverride;
    // The server does each change as it arrives; only its answers are late.
    w.__deftApiOverride = (method: string, bare: string, full: string) => {
      const said = structuredClone(server(method, bare, full));
      return method === 'PATCH' ? new Promise((resolve) => { w.__go[bare.split('/').pop()!] = () => resolve(said); }) : said;
    };
  });
  await dropOn(page, 't4', 't2');
  await page.waitForFunction(() => (window as any).__go.t4);
  await dropOn(page, 't3', 't4');
  await page.waitForFunction(() => (window as any).__go.t3);
  const dropped = ['t1', 't3', 't4', 't2'];
  assert.deepEqual(await titlesIn(page, 'todo'), dropped);
  for (const id of ['t3', 't4']) {
    await page.evaluate((one: string) => (window as any).__go[one](), id);
    await page.waitForTimeout(300);
    assert.deepEqual(await titlesIn(page, 'todo'), dropped, `the answer for ${id}`);
  }
  const reads = (await boardReads(page)).length;
  await page.evaluate(() => { const say = (window as any).__deftDeliver; say('disconnect'); say('connect'); say('presence:init', []); });
  await page.waitForFunction((n: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path.startsWith('/api/projects/p1/tasks?')).length > n, reads);
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), dropped, 'read again');
  assert.deepEqual(errors, []);
});

test('after moves that overlapped the board shows the order of the server, read once, and one move alone reads nothing', async (t) => {
  const drags = {
    'of cards with places of their own': { own: true, first: ['t4', 't2'], second: ['t3', 't4'] },
    'the second making room among cards without': { own: false, first: ['t4', 't3'], second: ['t3', 't2'] },
    'the first further down, the second making room for it': { own: false, first: ['t2', 't3'], second: ['t4', 't3'] },
  };
  type Case = { refused: number[]; answers: number[]; unread?: boolean };
  const cases: Case[] = [[], [1], [2], [1, 2]].flatMap((refused) => [[1, 2], [2, 1]].map((answers) => ({ refused, answers })));
  cases.push({ refused: [1], answers: [1, 2], unread: true }, { refused: [2], answers: [2, 1], unread: true }, { refused: [], answers: [1] }, { refused: [1], answers: [1] });
  for (const [name, { own, first, second }] of Object.entries(drags)) for (const { refused, answers, unread } of cases) {
    await t.test(`${name}, refused: ${refused.join(' and ') || 'none'}, answered: ${answers.join(' then ')}${unread ? ', list not read' : ''}`, async (at) => {
      const id = (drag: number) => (drag === 1 ? first : second)[0]!;
      const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: own ? number * 16 : 0 }));
      const { page, errors } = await open(at, { keeps: true, tasks });
      await card(page, 't4').waitFor();
      await page.waitForTimeout(300);
      await page.evaluate(([no, lost]: any[]) => {
        const w = window as any;
        w.__go = {};
        const server = w.__deftApiOverride;
        // The server does each change as it arrives; only its answers are late.
        w.__deftApiOverride = (method: string, bare: string, full: string) => {
          if (method !== 'PATCH') return lost && full.startsWith('/api/projects/p1/tasks?') ? { status: 500, body: {} } : server(method, bare, full);
          const one = bare.split('/').pop()!;
          const said = no.includes(one) ? { status: 500, body: { error: 'Unavailable' } } : structuredClone(server(method, bare, full));
          return new Promise((resolve) => { w.__go[one] = () => resolve(said); });
        };
      }, [refused.map(id), unread]);
      const before = (await boardReads(page)).length;
      for (const [one, onto] of [first, second].slice(0, answers.length)) {
        await dropOn(page, one!, onto!);
        await page.waitForFunction((card: string) => (window as any).__go[card], one);
      }
      const dropped = await titlesIn(page, 'todo');
      for (const drag of answers) {
        await page.evaluate((one: string) => (window as any).__go[one](), id(drag));
        await page.waitForTimeout(200);
        if (refused.length === 0) assert.deepEqual(await titlesIn(page, 'todo'), dropped, `answer ${drag}`);
      }
      await page.waitForTimeout(500);
      const onTheServer = await page.evaluate(() => (window as any).__deftTestData.tasks.toSorted((a: any, b: any) => a.sort_order - b.sort_order || a.number - b.number).map((row: any) => row.id));
      assert.deepEqual(await titlesIn(page, 'todo'), onTheServer);
      assert.deepEqual(await boardReads(page, before), answers.length > 1 ? ['all'] : []);
      assert.deepEqual(errors, []);
    });
  }
});

test('a change saved in the open task during a move leaves its card where the move put it', async (t) => {
  const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: 0 }));
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, tasks });
  await panelOf(page).getByRole('group', { name: 'Priority', exact: true }).waitFor();
  await hold(page, 'PATCH /api/tasks/t3');
  await dropOn(page, 't3', 't2');
  const dropped = ['t1', 't3', 't2', 't4'];
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), dropped);
  const move = await page.evaluate(() => (window as any).__deftLastPatch);
  await pick(page, 'Priority', 'P0 — Urgent');
  await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').priority === 'p0');
  await page.waitForTimeout(300);
  assert.deepEqual(await titlesIn(page, 'todo'), dropped, 'saved during the move');
  // The server does the move only now.
  await page.evaluate((patch: unknown) => { (window as any).__deftLastPatch = patch; }, move);
  await letGo(page);
  await page.waitForTimeout(400);
  assert.deepEqual(await titlesIn(page, 'todo'), dropped, 'the move is answered');
  assert.deepEqual(errors, []);
});

test('a read that began before a move and answers during it moves no card, and the order of the server follows', async (t) => {
  for (const whole of [false, true]) for (const during of [1, 2]) await t.test(`${whole ? 'the whole list' : 'some tasks'}, answered during move ${during}`, async (at) => {
    const tasks = [1, 2, 3, 4].map((number) => ({ ...task(number, `Step ${number}`, 'todo'), sort_order: 0 }));
    const { page, errors } = await open(at, { keeps: true, tasks });
    await card(page, 't4').waitFor();
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const w = window as any;
      w.__go = {};
      const server = w.__deftApiOverride;
      // The server answers as things are when it is asked; the answers are late, and no list is read after the first.
      w.__deftApiOverride = (method: string, bare: string, full: string) => {
        const list = method === 'GET' && bare === '/api/projects/p1/tasks';
        if (list && w.__go.list) return { status: 500, body: {} };
        const said = structuredClone(server(method, bare, full));
        return list || method === 'PATCH' ? new Promise((resolve) => { w.__go[list ? 'list' : bare.split('/').pop()!] = () => resolve(said); }) : said;
      };
    });
    const go = async (one: string) => { await page.evaluate((key: string) => (window as any).__go[key](), one); await page.waitForTimeout(250); };
    const asked = (one: string) => page.waitForFunction((key: string) => (window as any).__go[key], one);
    await page.evaluate((all: boolean) => {
      const say = (window as any).__deftDeliver;
      if (all) { say('disconnect'); say('connect'); say('presence:init', []); }
      else for (const id of ['t1', 't2', 't3']) say('task:updated', { id, project_id: 'p1' });
    }, whole);
    await asked('list');
    await dropOn(page, 't4', 't2');
    await asked('t4');
    if (during === 1) await go('list');
    assert.deepEqual(await titlesIn(page, 'todo'), ['t1', 't4', 't2', 't3']);
    await dropOn(page, 't3', 't4');
    await asked('t3');
    if (during === 2) await go('list');
    const dropped = ['t1', 't3', 't4', 't2'];
    assert.deepEqual(await titlesIn(page, 'todo'), dropped);
    await go('t4');
    assert.deepEqual(await titlesIn(page, 'todo'), dropped, 'the first is answered');
    await go('t3');
    await page.waitForTimeout(500);
    const onTheServer = await page.evaluate(() => (window as any).__deftTestData.tasks.toSorted((a: any, b: any) => a.sort_order - b.sort_order || a.number - b.number).map((row: any) => row.id));
    assert.deepEqual(await titlesIn(page, 'todo'), onTheServer);
    assert.deepEqual(errors, []);
  });
});

test('the board of My Tasks shows the main person of a task, and a subtask moves to another column without a place', async (t) => {
  const mine = { assignee_id: 'u-priya', sort_order: 0 };
  const tasks = [{ ...task(4, 'Saddle stitch and trim', 'todo'), ...mine, parent_task_id: 't9' }, { ...task(3, 'Print run on Press 2', 'in_progress'), ...mine }, { ...task(7, 'Spot-check colour', 'in_progress'), ...mine }];
  const { page, errors } = await open(t, { at: '/tasks?view=my', tasks, keeps: true, answers: { 'GET /api/members': [{ id: 'u-priya', name: 'Priya Shah', avatar_url: null, kind: 'human' }] } });
  await card(page, 't3').getByTitle('Priya Shah').first().waitFor();
  await dropOn(page, 't4', 't7');
  await page.waitForFunction(() => (window as any).__deftLastPatch);
  const { expected_updated_at: _version, ...change } = await page.evaluate(() => (window as any).__deftLastPatch);
  assert.deepEqual(change, { status: 'in_progress' });
  assert.deepEqual(errors, []);
});

test('the export of the table of My Tasks has the order on the screen', async (t) => {
  const { page } = await open(t, { at: '/tasks?view=my&layout=table', tasks: TASKS.map((row) => ({ ...row, assignee_id: 'u-priya' })) });
  await page.getByRole('columnheader').getByRole('button', { name: 'Title' }).click();
  await page.getByRole('button', { name: /^Views/ }).click();
  await page.getByRole('button', { name: 'Group rows' }).click();
  await page.getByRole('menuitemradio', { name: 'Status', exact: true }).click();
  await page.keyboard.press('Escape');
  await answerExport(page);
  await page.getByRole('button', { name: 'Export CSV' }).click();
  await page.getByRole('button', { name: 'Exporting...' }).waitFor();
  const { tz: _tz, ...asked } = await exportQuery(page);
  assert.deepEqual(asked, { mine: 'true', group: 'project:asc', sort: 'status:asc:last,title:asc:last' });
});

// A change of a field is saved in place of what the page knows, and of nothing else.
/** Somebody else changes the open task. Told to the page or not. */
const colleague = (page: any, change: object, tell = false) => page.evaluate(([fields, told]: [any, boolean]) => {
  const one = (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4');
  Object.assign(one, fields, fields.metadata && { metadata: { ...one.metadata, ...fields.metadata } }, { updated_at: new Date(Date.parse(one.updated_at) + 1000).toISOString() });
  if (told) (window as any).__deftDeliver('task:updated', { id: 't4', changed_fields: Object.keys(fields) });
}, [change, tell]);
const patches = (page: any): Promise<Array<{ change: any; expected: any; order?: { browser: string; at: number } }>> => page.evaluate(() => (window as any).__patches ?? []);
const pressUseMine = (page: any) => messages(page).getByRole('button', { name: 'Use mine' });

test('a change that arrives after a newer one of the same field changes nothing and says nothing', async (t) => {
  for (const [kind, turn] of Object.entries(TURNS)) {
    if (kind === 'label') continue;
    const { page, errors } = await orderedServer(t, { offline: true });
    const slow = await catchNext(page, PATCH_T4, 'released');
    await turn.first(page);
    await slow.caught();
    await backToT4(page);
    await turn.second(page);
    // The page goes away: the second goes out beside the first, and arrives before it.
    await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
    await until(page, turn.secondShown);
    await slow.release();
    await until(page, turn.secondShown);
    const held = await kept(page);
    assert.equal({ title: held.title, status: held.status, 'custom field': held.metadata.paper }[kind], { title: 'Second', status: 'in_progress', 'custom field': 'Second' }[kind]);
    assert.equal(await page.locator('[data-toast]').count(), 0, kind);
    const [first, second] = (await patches(page)).map(({ expected }) => Object.values(expected.metadata ?? expected)[0]);
    assert.deepEqual([first, second], { title: [['Saddle stitch and trim'], ['Saddle stitch and trim', 'First']], status: [['todo'], ['todo', 'done']], 'custom field': [['Coated'], ['Coated', 'First']] }[kind]);
    assert.deepEqual(errors, []);
  }
});

test('a colleague who changed another field does not stand in the way', async (t) => {
  const { page } = await orderedServer(t);
  await colleague(page, { priority: 'p3', title: 'Trim first', metadata: { copies: '900' } });
  await pick(page, 'Status', 'Done');
  await until(page, TURNS.status!.firstShown);
  await writeField('Paper', 'First')(page);
  await until(page, TURNS['custom field']!.firstShown);
  const held = await kept(page);
  assert.deepEqual([held.status, held.priority, held.title, held.metadata], ['done', 'p3', 'Trim first', { paper: 'First', copies: '900' }]);
  assert.equal(await page.locator('[data-toast]').count(), 0);
});

test('a field that a colleague changed keeps their value, the message names it, and Use mine puts the own one in its place', async (t) => {
  for (const { theirs, make, message, then, asks, mine } of [
    { theirs: { status: 'in_review' }, make: (page: any) => pick(page, 'Status', 'Done'), message: 'Status was changed to “In Review” meanwhile, so “Done” was not saved.',
      then: { status: 'cancelled' }, asks: 'Status was changed to “Cancelled” meanwhile, so “Done” was not saved.', mine: { status: 'done' } },
    { theirs: { metadata: { paper: null } }, make: writeField('Paper', 'First'), message: 'Paper was cleared meanwhile, so “First” was not saved.',
      then: { metadata: { paper: 'Matt' } }, asks: 'Paper was changed to “Matt” meanwhile, so “First” was not saved.', mine: { metadata: { paper: 'First', copies: '200' } } },
    { theirs: { recurrence: 'daily' }, make: (page: any) => pick(page, 'Repeats', 'None'), message: 'Repeats was changed to “Daily” meanwhile, so it was not cleared.',
      then: { recurrence: 'monthly' }, asks: 'Repeats was changed to “Monthly” meanwhile, so it was not cleared.', mine: { recurrence: null } },
  ]) {
    const { page, errors } = await orderedServer(t, { tasks: [{ ...TASKS[0]!, recurrence: 'weekly', metadata: { paper: 'Coated', copies: '200' } }, ...TASKS.slice(1)] });
    await colleague(page, theirs);
    await make(page);
    const said = messages(page).locator('[data-toast]');
    await said.getByText(message).waitFor();
    assert.equal(await said.getByRole('button').count(), 2, 'one button beside Dismiss');
    // Changed once more: only the value that was named is replaced, so it is asked again.
    await colleague(page, then);
    await pressUseMine(page).click();
    await said.getByText(asks).waitFor();
    assert.equal(await said.count(), 1);
    await pressUseMine(page).click();
    await said.waitFor({ state: 'detached' });
    const held = await kept(page);
    for (const [field, value] of Object.entries(mine)) assert.deepEqual(held[field], value);
    assert.deepEqual(errors, []);
  }
});

test('Try again over a title that somebody changed meanwhile asks first', async (t) => {
  const { page, errors } = await orderedServer(t, { refused: T4_LOST });
  await writeTitle('First')(page);
  await panelOf(page).getByText(TITLE_NOT_SAVED).waitFor();
  await closeTask(page);
  await messages(page).getByText('The title “First” was not saved.').waitFor();
  await works(page);
  await colleague(page, { title: 'Trim on Friday' }, true);
  await again(page);
  await messages(page).getByText('The title was changed to “Trim on Friday” meanwhile, so “First” was not saved.').waitFor();
  assert.equal((await kept(page)).title, 'Trim on Friday');
  assert.equal(await messages(page).getByRole('button', { name: 'Try again' }).count(), 0);
  await pressUseMine(page).click();
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'First');
  assert.deepEqual(errors, []);
});

test('a title that a colleague changed while it is being written is not replaced, also when the writing goes on', async (t) => {
  const { page, errors } = await orderedServer(t);
  await panelOf(page).getByRole('heading').first().click();
  await colleague(page, { title: 'Trim on Friday' }, true);
  await until(page, (shown) => shown.card.includes('Trim on Friday'));
  const said = 'The title was changed to “Trim on Friday” meanwhile, so yours is not saved.';
  await titleBox(page).fill('Trim by');
  await panelOf(page).getByRole('alert').getByText(said).waitFor();
  await titleBox(page).fill('Trim by noon');
  await page.waitForFunction(() => (window as any).__patches.length === 2);
  await panelOf(page).getByRole('alert').getByText(said).waitFor();
  assert.equal((await kept(page)).title, 'Trim on Friday');
  await panelOf(page).getByRole('button', { name: 'Use mine' }).click();
  await heading(page, 'Trim by noon').waitFor();
  assert.equal((await kept(page)).title, 'Trim by noon');
  // Escape leaves theirs.
  await panelOf(page).getByRole('heading').first().click();
  await colleague(page, { title: 'Trim on Monday' });
  await titleBox(page).fill('Trim later');
  await panelOf(page).getByRole('button', { name: 'Use mine' }).waitFor();
  await titleBox(page).press('Escape');
  await heading(page, 'Trim on Monday').waitFor();
  assert.equal((await kept(page)).title, 'Trim on Monday');
  assert.deepEqual(errors, []);
});

test('changes made one after the other, or after an answer that was lost, are no surprise to each other', async (t) => {
  const { page, errors } = await orderedServer(t);
  for (const status of ['In Progress', 'In Review', 'Done']) { await pick(page, 'Status', status); await until(page, (s) => s.status.includes(status)); }
  for (const words of ['One', 'Two']) { await writeTitle(words)(page); await heading(page, words).waitFor(); }
  // Saved, but the answer is lost.
  await refuse(page, T4_LOST);
  await pick(page, 'Priority', 'P0 — Urgent');
  await messages(page).getByText('was not saved').waitFor();
  await colleague(page, { priority: 'p0' });
  await works(page);
  await pick(page, 'Priority', 'P3 — Low');
  await until(page, (s) => s.priority.includes('P3'));
  assert.deepEqual((await patches(page)).at(-1)!.expected, { priority: ['p1', 'p0'] });
  assert.deepEqual([(await kept(page)).status, (await kept(page)).title, (await kept(page)).priority], ['done', 'Two', 'p3']);
  assert.equal(await page.getByText('meanwhile').count(), 0);
  assert.deepEqual(errors, []);
});

test('the message about a changed title fits a phone', async (t) => {
  const { page } = await orderedServer(t, { width: 390 });
  await colleague(page, { title: 'A title that somebody else made rather long, to see how it stands beside the button' });
  await writeTitle('Mine')(page);
  await panelOf(page).getByRole('button', { name: 'Use mine' }).waitFor();
  if (process.env.DEFT_TEST_SHOTS) await page.screenshot({ path: path.join(process.env.DEFT_TEST_SHOTS, 'task-changed.png') });
  const [alert, button] = [await box(panelOf(page).getByRole('alert')), await box(panelOf(page).getByRole('button', { name: 'Use mine' }))];
  assert.ok(alert.x >= 0 && alert.x + alert.width <= 390 && button.x + button.width <= alert.x + alert.width);
});

/** The table with one title written over. */
const retitleInTable = async (t: any, extra: Options, words = 'Trim by noon') => {
  const { page, errors } = await orderedServer(t, { at: '/tasks?project=p1&view=table', ...extra }, false);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
  await page.keyboard.press('Enter');
  const field = page.getByLabel('Title for FEST-4');
  await field.fill(words);
  await field.press('Enter');
  return { page, errors, field };
};

test('a title of the table that is not saved is named with its reason, the box keeps the words, and Try again saves it', async (t) => {
  for (const [refused, reason] of [['network-error', 'Check your connection and try again.'], [{ status: 500, body: { error: 'Failed to update task' } }, 'The server could not do it. Try again.']] as const) {
    const { page, errors, field } = await retitleInTable(t, { refused: { 'PATCH /api/tasks/t4': refused } });
    const said = messages(page).locator('[data-toast]');
    await said.getByText(`The title “Trim by noon” was not saved. ${reason}`).waitFor();
    assert.equal(await page.getByText('restored').count(), 0);
    assert.equal(await field.inputValue(), 'Trim by noon');
    await again(page);
    await page.waitForFunction(() => document.querySelectorAll('[data-toast]').length === 1);
    await said.getByText('was not saved').waitFor();
    await works(page);
    await again(page);
    await said.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Trim by noon', exact: true }).waitFor();
    assert.equal(await field.count(), 0, 'the box closes with it');
    assert.equal((await kept(page)).title, 'Trim by noon');
    assert.deepEqual(errors, []);
  }
});

test('the message about a title of the table goes when a later title was saved', async (t) => {
  const { page, field } = await retitleInTable(t, { refused: T4_LOST });
  await messages(page).getByText('was not saved').waitFor();
  await works(page);
  await field.fill('Trim on Friday');
  await field.press('Enter');
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'Trim on Friday');
});

test('a title of the table that somebody else changed asks before it takes its place', async (t) => {
  const { page } = await orderedServer(t, { at: '/tasks?project=p1&view=table' }, false);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
  await page.keyboard.press('Enter');
  await colleague(page, { title: 'Theirs' });
  await page.getByLabel('Title for FEST-4').fill('Mine');
  await page.getByLabel('Title for FEST-4').press('Enter');
  await messages(page).getByText('The title was changed to “Theirs” meanwhile, so “Mine” was not saved.').waitFor();
  assert.equal((await kept(page)).title, 'Theirs');
  await page.waitForFunction(() => (window as any).__deftApiCalls.at(-1).method === 'GET');
  await drawn(page);
  await pressUseMine(page).click();
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'Mine');
});

test('a change in the table goes by its own field: what somebody else changed beside it is no reason to refuse it', async (t) => {
  const { page, errors } = await orderedServer(t, { at: '/tasks?project=p1&view=table' }, false);
  const priority = page.getByLabel('Priority for Saddle stitch and trim');
  const was = (await kept(page)).priority;
  await colleague(page, { title: 'Theirs' });
  await priority.selectOption('p0');
  await page.getByRole('button', { name: 'Theirs', exact: true }).waitFor();
  const now = await kept(page);
  assert.deepEqual([now.priority, now.title], ['p0', 'Theirs']);
  assert.deepEqual((await patches(page)).at(-1)!.expected, { priority: [was] });
  assert.equal(await messages(page).locator('[data-toast]').count(), 0);

  // The same field: theirs stays, and is shown.
  await colleague(page, { priority: 'p2' });
  await page.getByLabel('Priority for Theirs').selectOption('p3');
  await messages(page).getByText('Not saved. Someone else changed it meanwhile.').waitFor();
  await page.waitForFunction(() => (document.querySelector('[aria-label="Priority for Theirs"]') as HTMLSelectElement).value === 'p2');
  assert.equal((await kept(page)).priority, 'p2');
  // Made again on what is there now, it is saved, and the message about it goes.
  await page.getByLabel('Priority for Theirs').selectOption('p3');
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached', timeout: 3_000 });
  assert.equal((await kept(page)).priority, 'p3');
  assert.deepEqual(errors, []);
});

test('a status chosen in the open task can be taken back in the table while it is on its way', async (t) => {
  const { page } = await orderedServer(t, { at: '/tasks?project=p1&view=table&task=FEST-4', width: 1440 });
  const slow = await catchNext(page, PATCH_T4);
  await pick(page, 'Status', 'Done');
  await slow.caught();
  const cell = page.locator('tr', { hasText: 'Saddle stitch and trim' }).locator('[data-column-id="status"] button');
  await cell.click();
  const menu = page.getByRole('menu', { name: 'Status' });
  assert.equal(await menu.getByRole('menuitem', { name: 'Done', exact: true }).isDisabled(), true);
  await menu.getByRole('menuitem', { name: 'To Do', exact: true }).click();
  await slow.release();
  await page.waitForFunction(() => (window as any).__patches.length === 2);
  await drawn(page);
  assert.equal((await kept(page)).status, 'todo');
});

test('a change of several tasks that is not sent after all does not hold the next one of them', async (t) => {
  const { page } = await orderedServer(t, { at: '/tasks?project=p1&view=table&task=FEST-4' });
  const slow = await catchNext(page, PATCH_T4);
  await pick(page, 'Status', 'Done');
  await slow.caught();
  await closeTask(page);
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Select Saddle stitch and trim' }).locator('xpath=..').click();
  await page.getByRole('region', { name: 'Selected tasks' }).getByRole('button', { name: 'Priority' }).click();
  await page.getByRole('menuitem').first().click();
  await page.getByRole('button', { name: 'Apply change' }).click();
  await drawn(page);
  // The sign-in ends while it waits for the change before it.
  await page.evaluate(() => (window as any).__endSession());
  await slow.release();
  await page.getByRole('button', { name: 'Apply change' }).waitFor({ state: 'detached' });
  assert.equal(await sent(page, 'PATCH', '/api/tasks/bulk'), 0);
  await page.evaluate(() => (window as any).__sessionBack());
  await goTo(page, '/tasks?project=p1&view=table&task=FEST-4');
  await heading(page, 'Saddle stitch and trim').waitFor();
  await pick(page, 'Priority', 'P3 — Low');
  await page.waitForFunction(() => (window as any).__patches.length === 2);
  assert.equal((await kept(page)).priority, 'p3');
});

test('three quick steps of a status are all taken, also when the last is not allowed from the first', async (t) => {
  const { page, errors } = await orderedServer(t);
  // As the server has it: from Cancelled a task can go to Backlog, To Do or In Progress, never straight to Done.
  await page.evaluate(() => {
    const plain = (window as any).__deftApiOverride, next: Record<string, string[]> = { todo: ['in_progress', 'done', 'backlog', 'cancelled'], cancelled: ['backlog', 'todo', 'in_progress'], backlog: ['todo', 'in_progress', 'done', 'cancelled'] };
    (window as any).__deftApiOverride = (method: string, bare: string, full: string) => {
      const change = (window as any).__deftLastPatch, expected = (window as any).__deftLastExpected;
      if (method !== 'PATCH' || !change.status) return plain(method, bare, full);
      return new Promise<void>((resolve) => { ((window as any).__steps ??= []).push(resolve); }).then(() => {
        const from = (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4').status;
        if (!next[from]?.includes(change.status)) return { status: 400, body: { error: 'Invalid status transition', code: 'INVALID_TRANSITION', current_status: from, requested_status: change.status, allowed_next_statuses: next[from] } };
        Object.assign(window, { __deftLastPatch: change, __deftLastExpected: expected });
        return plain(method, bare, full);
      });
    };
  });
  for (const status of ['Cancelled', 'Backlog', 'Done']) await pick(page, 'Status', status);
  for (let step = 1; step <= 3; step += 1) {
    await page.waitForFunction((count: number) => (window as any).__steps?.length === count, step);
    await page.evaluate(() => (window as any).__steps.at(-1)());
  }
  await until(page, (shown) => shown.status.includes('Done') && shown.column === 'done');
  assert.equal((await kept(page)).status, 'done');
  assert.equal(await page.locator('[data-toast]').count(), 0);
  assert.deepEqual(errors, []);
});

/** Another tab of this browser renews the token of the person here, or signs somebody else in. */
const storeToken = (page: any, person: string) => page.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); },
  `${part({ alg: 'none' })}.${part({ id: person, org_id: 'org-1', sid: person === 'u-priya' ? 'mounted-session' : 'another-session', iat: 2 })}.y`);
/** Longer than a title waits before it is saved. */
const pastTheTyping = (page: any) => page.waitForTimeout(900);
const LEAVINGS: Record<string, (page: any) => Promise<void>> = {
  'after half a second': pastTheTyping,
  'on closing the task': closeTask,
  'on leaving the page': (page) => page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); }),
};

for (const [what, act] of Object.entries<(page: any) => Promise<number>>({
  'a title': async (page) => {
    await page.getByLabel('Title for FEST-4').fill('Mine');
    await storeToken(page, 'u-jonas');
    await page.getByLabel('Title for FEST-4').press('Enter');
    await messages(page).getByText('“Mine” was not saved').waitFor();
    return 0;
  },
  'Use mine': async (page) => {
    await colleague(page, { title: 'Theirs' });
    await page.getByLabel('Title for FEST-4').fill('Mine');
    await page.getByLabel('Title for FEST-4').press('Enter');
    await pressUseMine(page).waitFor();
    await storeToken(page, 'u-jonas');
    await pressUseMine(page).click();
    await messages(page).getByText('“Mine” was not saved. Check your connection').waitFor();
    return 1;
  },
  'a change of several tasks': async (page) => {
    await page.getByLabel('Title for FEST-4').press('Escape');
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select Saddle stitch and trim' }).locator('xpath=..').click();
    await page.getByRole('region', { name: 'Selected tasks' }).getByRole('button', { name: 'Priority' }).click();
    await page.getByRole('menuitem').first().click();
    await storeToken(page, 'u-jonas');
    await page.getByRole('button', { name: 'Apply change' }).click();
    await page.getByRole('button', { name: 'Apply change' }).waitFor({ state: 'detached' });
    return 0;
  },
})) test(`${what} in the table is not sent for somebody who signed in in another tab meanwhile`, async (t) => {
  const { page } = await orderedServer(t, { at: '/tasks?project=p1&view=table' }, false);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
  await page.keyboard.press('Enter');
  const before = await act(page);
  await drawn(page);
  assert.equal((await patches(page) ?? []).length + await sent(page, 'PATCH', '/api/tasks/bulk'), before);
  assert.notEqual((await kept(page)).title, 'Mine');
});

test('a title that waits is sent only for the person who typed it', async (t) => {
  for (const [when, leave] of Object.entries(LEAVINGS)) for (const [person, count] of [['u-mira', 0], ['u-priya', 1]] as const) {
    const { page, errors } = await orderedServer(t);
    await panelOf(page).getByRole('heading').first().click();
    await titleBox(page).fill('Trim by noon');
    await storeToken(page, person);
    await leave(page);
    await pastTheTyping(page);
    assert.equal((await patches(page)).length, count, `${when}, ${person}`);
    assert.equal((await kept(page)).title, count ? 'Trim by noon' : 'Saddle stitch and trim');
    assert.equal(await page.locator('[data-toast]').count(), 0, when);
    assert.deepEqual(errors, []);
  }
});

test("a field of the project that waits when the task closes is sent only for the person who typed it", async (t) => {
  for (const [person, count] of [['u-mira', 0], ['u-priya', 1]] as const) {
    const { page, errors } = await orderedServer(t);
    await panelOf(page).getByLabel('Paper', { exact: true }).fill('Matt');
    await storeToken(page, person);
    await closeTask(page);
    await drawn(page);
    assert.equal((await patches(page)).length, count, person);
    assert.equal((await kept(page)).metadata.paper, count ? 'Matt' : 'Coated');
    assert.equal(await page.locator('[data-toast]').count(), 0);
    assert.deepEqual(errors, []);
  }
});

test('words typed during a save that has no answer yet, and its refusal, stay with the person who typed them', async (t) => {
  for (const [person, count] of [['u-mira', 1], ['u-priya', 2]] as const) for (const closes of [false, true]) {
    const { page, errors } = await orderedServer(t);
    await panelOf(page).getByRole('heading').first().click();
    const slow = await catchNext(page, PATCH_T4, 'released');
    await titleBox(page).fill('Trim');
    await slow.caught();
    await titleBox(page).fill('Trim by noon');
    // In the way of the first one, so it is refused.
    if (person === 'u-mira') await colleague(page, { title: 'Theirs' });
    await storeToken(page, person);
    if (closes) await closeTask(page);
    await pastTheTyping(page);
    await slow.release();
    await pastTheTyping(page);
    assert.equal((await patches(page)).length, count, person);
    assert.equal((await kept(page)).title, count === 2 ? 'Trim by noon' : 'Theirs');
    assert.equal(await page.locator('[data-toast]').count(), 0);
    assert.equal(await page.getByText('is not saved').count(), 0);
    assert.deepEqual(errors, []);
  }
});

test('a field that waits behind another change of the task is not sent once somebody else has signed in', async (t) => {
  const { page } = await orderedServer(t);
  const slow = await catchNext(page, PATCH_T4);
  await pick(page, 'Status', 'Done');
  await slow.caught();
  await writeField('Paper', 'Matt')(page);
  await storeToken(page, 'u-mira');
  await slow.release();
  await drawn(page);
  assert.equal((await patches(page)).length, 1);
  assert.equal((await kept(page)).metadata.paper, 'Coated');
  assert.equal(await page.locator('[data-toast]').count(), 0);
});

test('a link shown to copy by hand goes when the task is not there any more, also when the panel stays for a half-written comment', async (t) => {
  const { page } = await open(t, { at: AT_T4 });
  await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined }); document.execCommand = () => false; });
  await panelOf(page).getByRole('tab', { name: /^Comments/ }).click();
  await panelOf(page).getByRole('textbox', { name: 'Add a comment' }).click();
  await page.keyboard.type('Half a thought');
  await panelOf(page).getByRole('button', { name: 'Task options' }).click();
  await page.getByRole('menuitem', { name: 'Copy link' }).click();
  const byHand = page.getByRole('dialog', { name: 'Couldn’t copy' });
  await byHand.waitFor();
  await refuseTask(page);
  await panelOf(page).getByText('This task is no longer available').waitFor();
  await byHand.waitFor({ state: 'detached' });
});

test('a subtask that a colleague set back after it was done here can be set done again', async (t) => {
  const child = { ...task(9, 'Fold the cover', 'todo'), parent_task_id: 't4' };
  const { page, errors } = await open(t, { at: AT_T4, keeps: true, tasks: [{ ...TASKS[0]!, subtasks: [child] }, ...TASKS.slice(1)], unlisted: [child] });
  const server = (status?: string) => page.evaluate((next: string | undefined) => {
    const { tasks, unlisted } = (window as any).__deftTestData;
    if (next) unlisted[0].status = next;
    tasks[0].subtasks = [{ ...unlisted[0] }];
    return unlisted[0].status;
  }, status);
  await panelOf(page).getByRole('tab', { name: /^Subtasks/ }).click();
  const mark = (name: string) => panelOf(page).getByRole('button', { name: `${name} Fold the cover`, exact: true });
  await mark('Complete').click();
  await mark('Reopen').waitFor();
  assert.equal(await server(), 'done');
  await server('in_progress');
  await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't4' }));
  await mark('Complete').click();
  await mark('Reopen').waitFor();
  assert.equal(await server(), 'done');
  assert.equal(await page.getByText('was not saved').count(), 0);
  assert.deepEqual(errors, []);
});

test('Use mine of a title replaces just the one that the message named, also when it is pressed before the task is read again', async (t) => {
  for (const third of [null, 'Trim on Monday']) {
    const { page, errors } = await orderedServer(t);
    await writeTitle('First')(page);
    await heading(page, 'First').waitFor();
    await colleague(page, { title: 'Trim on Friday' });
    const read = await catchNext(page, 'GET /api/tasks/t4', 'released');
    await writeTitle('Mine')(page);
    await panelOf(page).getByRole('alert').getByText('The title was changed to “Trim on Friday” meanwhile').waitFor();
    await read.caught();
    if (third) await colleague(page, { title: third });
    await panelOf(page).getByRole('button', { name: 'Use mine' }).click();
    await page.waitForFunction(() => (window as any).__patches.length === 3);
    assert.deepEqual((await patches(page)).at(-1)!.expected, { title: ['Trim on Friday'] });
    if (third) {
      await panelOf(page).getByRole('alert').getByText(`The title was changed to “${third}” meanwhile`).waitFor();
      assert.equal((await kept(page)).title, third);
      await panelOf(page).getByRole('button', { name: 'Use mine' }).click();
      await page.waitForFunction(() => (window as any).__patches.length === 4);
      assert.deepEqual((await patches(page)).at(-1)!.expected, { title: [third] });
    }
    await heading(page, 'Mine').waitFor();
    assert.equal((await kept(page)).title, 'Mine');
    await read.release();
    await heading(page, 'Mine').waitFor();
    assert.deepEqual(errors, []);
  }
});

test('Use mine of a title in the table works at once, before the table is read again, and replaces just the title that was named', async (t) => {
  for (const third of [null, 'Trim on Monday']) {
    const { page, errors } = await orderedServer(t, { at: '/tasks?project=p1&view=table' }, false);
    await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
    await page.keyboard.press('Enter');
    await colleague(page, { title: 'Theirs' });
    const read = await catchNext(page, 'GET /api/tasks/table', 'released');
    await page.getByLabel('Title for FEST-4').fill('Mine');
    await page.getByLabel('Title for FEST-4').press('Enter');
    await messages(page).getByText('The title was changed to “Theirs” meanwhile, so “Mine” was not saved.').waitFor();
    await read.caught();
    // Another field in between does not matter; another title does.
    await colleague(page, { priority: 'p3', ...(third && { title: third }) });
    await pressUseMine(page).click();
    await page.waitForFunction(() => (window as any).__patches.length === 2);
    const { order: _order, ...asked } = (await patches(page)).at(-1)!;
    assert.deepEqual(asked, { change: { title: 'Mine' }, expected: { title: ['Theirs'] } });
    if (third) {
      await messages(page).getByText(`The title was changed to “${third}” meanwhile, so “Mine” was not saved.`).waitFor();
      assert.equal((await kept(page)).title, third);
      await pressUseMine(page).click();
    }
    await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
    assert.deepEqual([(await kept(page)).title, (await kept(page)).priority], ['Mine', 'p3']);
    await read.release();
    await page.getByRole('button', { name: 'Mine', exact: true }).waitFor();
    assert.equal(await page.getByLabel('Title for FEST-4').count(), 0, 'the box closes with it');
    assert.deepEqual(errors, []);
  }
});

test('Try again of a title in the table asks first when somebody else gave the task another one meanwhile', async (t) => {
  const { page, errors } = await orderedServer(t, { at: '/tasks?project=p1&view=table', refused: T4_LOST }, false);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByLabel('Title for FEST-4').fill('Mine');
  await page.getByLabel('Title for FEST-4').press('Enter');
  await messages(page).getByText('The title “Mine” was not saved.').waitFor();
  await page.getByLabel('Title for FEST-4').press('Escape');
  await works(page);
  await colleague(page, { title: 'Theirs' }, true);
  await page.locator('tr', { hasText: 'FEST-4' }).getByText('Theirs', { exact: true }).waitFor();
  await again(page);
  await messages(page).getByText('The title was changed to “Theirs” meanwhile, so “Mine” was not saved.').waitFor();
  assert.equal((await kept(page)).title, 'Theirs');
  await pressUseMine(page).click();
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
  assert.equal((await kept(page)).title, 'Mine');
  assert.deepEqual(errors, []);
});

test('a title of the table that is the new one by then counts as saved', async (t) => {
  const { page } = await orderedServer(t, { at: '/tasks?project=p1&view=table' }, false);
  await page.getByRole('button', { name: 'Saddle stitch and trim', exact: true }).focus();
  await page.keyboard.press('Enter');
  await colleague(page, { title: 'Theirs' });
  await page.getByLabel('Title for FEST-4').fill('Mine');
  await page.getByLabel('Title for FEST-4').press('Enter');
  await pressUseMine(page).waitFor();
  await colleague(page, { title: 'Mine' });
  await refuse(page, { 'PATCH /api/tasks/t4': { status: 400, body: { error: 'No fields to update', code: 'NO_CHANGE' } } });
  await pressUseMine(page).click();
  await messages(page).locator('[data-toast]').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Mine', exact: true }).waitFor();
});

// A change, and the value before it chosen again while the first is still on its way, which then arrives last.
/** A day picked in the calendar of a date. As in the browser, the day that the field stands on already is no choice. */
const pickDay = (page: any, name: string, day: string) => panelOf(page).getByRole('button', { name }).locator('xpath=following-sibling::input').evaluate((field: HTMLInputElement, value: string) => {
  if (field.value === value) return;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
}, day);
const typeTitle = (words: string) => async (page: any) => {
  await panelOf(page).getByRole('heading').first().click();
  // Letter by letter it is another title in between.
  await titleBox(page).fill(`${words}.`);
  await titleBox(page).fill(words);
  await titleBox(page).press('Enter');
};
type Back = { there: (page: any) => Promise<void>; back: (page: any) => Promise<void>; holds: (row: any) => unknown; was: unknown; shown: (page: any) => Promise<unknown>; says: unknown };
const BACKS: Record<string, Back> = {
  status: { there: (page) => pick(page, 'Status', 'Backlog'), back: (page) => pick(page, 'Status', 'To Do'), holds: (row) => row.status, was: 'todo',
    shown: async (page) => (await shownOfT4(page)).column, says: 'todo' },
  assignee: { there: (page) => pick(page, 'Assignee', 'Jonas Weber'), back: (page) => pick(page, 'Assignee', 'Mei Tan'), holds: (row) => row.assignee_id, was: 'u-mei',
    shown: async (page) => (await fieldOf(page, 'Assignee').textContent()).includes('Mei Tan'), says: true },
  'due date': { there: (page) => pickDay(page, 'Due date', '2027-01-02'), back: (page) => pickDay(page, 'Due date', '2026-12-28'), holds: (row) => row.due_date.slice(0, 10), was: '2026-12-28',
    shown: async (page) => (await panelOf(page).getByRole('button', { name: /^Due date/ }).getAttribute('aria-label')).includes('Dec 28'), says: true },
  'start date': { there: (page) => pickDay(page, 'Start date', '2027-01-02'), back: (page) => pickDay(page, 'Start date', '2026-12-20'), holds: (row) => row.start_date.slice(0, 10), was: '2026-12-20',
    shown: async (page) => (await panelOf(page).getByRole('button', { name: /^Start date/ }).getAttribute('aria-label')).includes('Dec 20'), says: true },
  // One title waits for the other in the same box, so the task is opened again in between.
  title: { there: writeTitle('Fold'), back: async (page) => { await backToT4(page); await typeTitle('Saddle stitch and trim')(page); }, holds: (row) => row.title, was: 'Saddle stitch and trim',
    shown: async (page) => (await shownOfT4(page)).title, says: 'Saddle stitch and trim' },
  'field of the project': { there: writeField('Paper', 'Matt'), back: writeField('Paper', 'Coated'), holds: (row) => row.metadata.paper, was: 'Coated', shown: async (page) => (await shownOfT4(page)).paper, says: 'Coated' },
  'choice of the project': { there: async (page) => { await panelOf(page).getByLabel('Finish', { exact: true }).selectOption('Gloss'); }, back: async (page) => { await panelOf(page).getByLabel('Finish', { exact: true }).selectOption('Raw'); },
    holds: (row) => row.metadata.finish, was: 'Raw', shown: (page) => panelOf(page).getByLabel('Finish', { exact: true }).inputValue(), says: 'Raw' },
};
const people = ['Mei Tan', 'Jonas Weber'].map((name) => ({ id: `u-${name.split(' ')[0]!.toLowerCase()}`, name, avatar_url: null, kind: 'human' }));
const backServer = async (t: any, order: 'kept' | 'lost', extra: Options = {}, opensTask = !extra.at) => {
  const first = { ...TASKS[0]!, metadata: { paper: 'Coated', copies: '200', finish: 'Raw' }, assignee_id: 'u-mei', assignee_name: 'Mei Tan', due_date: '2026-12-28T00:00:00.000Z', start_date: '2026-12-20T00:00:00.000Z' };
  const opened = await orderedServer(t, { clock: true, tasks: [first, ...TASKS.slice(1)], answers: { 'GET /api/tasks/labels': [URGENT], 'GET /api/members': people },
    customFields: [...PAPER, { id: 'copies', label: 'Copies', type: 'text' }, { id: 'finish', label: 'Finish', type: 'select', options: ['Raw', 'Gloss'] }], ...extra }, opensTask);
  await opened.page.evaluate((how: string) => { (window as any).__order = how; }, order);
  return opened;
};
const answeredAll = (page: any, count: number) => page.waitForFunction((n: number) => (window as any).__patches.length === n, count).then(() => drawn(page));

for (const [kind, { there, back, holds, was, shown, says }] of Object.entries(BACKS)) {
  for (const [how, order, leave] of [['', 'kept', false], [', when the page goes away', 'kept', true], [', and the server was started again', 'lost', false]] as const) {
    test(`${kind}: a value that is changed back while the change is on its way stays as chosen last${how}`, async (t) => {
      const { page, errors } = await backServer(t, order);
      const slow = await catchNext(page, PATCH_T4, 'released');
      await there(page);
      await slow.caught();
      await back(page);
      await drawn(page);
      if (leave) await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
      else await pastTheWait(page);
      await answeredAll(page, 2);
      assert.deepEqual([holds(await kept(page)), await shown(page)], [was, says]);
      await slow.release();
      if (order === 'lost') await answeredAll(page, 3);
      await drawn(page);
      assert.deepEqual([holds(await kept(page)), await shown(page)], [was, says]);
      assert.equal(await page.locator('[data-toast]').count(), 0);
      const places = (await patches(page)).map((one) => one.order!);
      assert.ok(places.every((one, i) => one.browser === places[0]!.browser && (i === 0 || one.at > places[i - 1]!.at)), JSON.stringify(places));
      assert.deepEqual(errors, []);
    });
  }
}

test('a change back of which the first arrives late takes no value of a colleague away', async (t) => {
  for (const order of ['kept', 'lost'] as const) {
    const { page } = await backServer(t, order);
    const slow = await catchNext(page, PATCH_T4, 'released');
    await BACKS.status!.there(page);
    await slow.caught();
    await BACKS.status!.back(page);
    await pastTheWait(page);
    await answeredAll(page, 2);
    await colleague(page, { status: 'cancelled' }, true);
    await slow.release();
    await until(page, ({ column }) => column === 'cancelled');
    assert.equal((await kept(page)).status, 'cancelled');
    assert.equal(await page.locator('[data-toast]').count(), 0);
  }
});

for (const [kind, theirs] of Object.entries({ status: { status: 'backlog' }, assignee: { assignee_id: 'u-jonas', assignee_name: 'Jonas Weber' }, 'field of the project': { metadata: { paper: 'Matt' } } })) {
  test(`${kind}: a colleague's choice stays, also when it is the same as the one that arrives late`, async (t) => {
    const { there, back, holds, was } = BACKS[kind]!;
    for (const told of [true, false]) {
      const { page, errors } = await backServer(t, 'lost');
      const slow = await catchNext(page, PATCH_T4, 'released');
      await there(page);
      await slow.caught();
      await back(page);
      await pastTheWait(page);
      await answeredAll(page, 2);
      assert.equal(holds(await kept(page)), was);
      await colleague(page, theirs, told);
      const chosen = holds(await kept(page));
      assert.notEqual(chosen, was);
      await slow.release();
      await drawn(page);
      await drawn(page);
      assert.deepEqual([holds(await kept(page)), (await patches(page)).length], [chosen, 2]);
      // The page shows it too.
      if (kind === 'status') await until(page, ({ column }) => column === 'backlog');
      else if (kind === 'assignee') await fieldOf(page, 'Assignee').getByText('Jonas Weber').waitFor();
      else await until(page, ({ paper }) => paper === 'Matt');
      assert.equal(await page.locator('[data-toast]').count(), 0);
      assert.deepEqual(errors, []);
    }
  });
}

test('a card that is moved and moved back at once stays where it was put last', async (t) => {
  for (const order of ['kept', 'lost'] as const) {
    const { page, errors } = await backServer(t, order, { at: '/tasks?project=p1&view=board', tasks: [...TASKS, task(9, 'Pack the boxes', 'todo')] });
    const slow = await catchNext(page, PATCH_T4, 'released');
    await dropOn(page, 't4', 't3');
    await slow.caught();
    await dropOn(page, 't4', 't9');
    await pastTheWait(page);
    await answeredAll(page, 2);
    const inTodo = () => page.waitForFunction(() => document.querySelector('[data-column="todo"] [data-task-card="t4"]'));
    await inTodo();
    await slow.release();
    await inTodo();
    assert.equal((await kept(page)).status, 'todo');
    if (order === 'kept') assert.equal(await page.locator('[data-toast]').count(), 0);
    assert.deepEqual(errors, []);
  }
});

test('a table cell that is given the value it has already says nothing of a failure', async (t) => {
  const { page } = await backServer(t, 'kept', { at: '/tasks?project=p1&view=table' });
  // It was changed to this elsewhere, and the page has not heard of it.
  await page.evaluate(() => { (window as any).__deftTestData.tasks[0].priority = 'p0'; });
  await page.getByLabel('Priority for Saddle stitch and trim').first().selectOption('p0');
  await answeredAll(page, 1);
  await page.waitForFunction(() => !(document.querySelector('[aria-label="Priority for Saddle stitch and trim"]') as HTMLSelectElement).disabled);
  assert.equal(await page.getByLabel('Priority for Saddle stitch and trim').first().inputValue(), 'p0');
  assert.equal(await page.locator('[data-toast]').count(), 0);
});

/** Opens the search for a dependency on the first task; every search waits until `answer` lets it go, by its words. */
async function depSearch(t: any) {
  const { page, errors } = await open(t, { at: `${AT_T4}#dependencies`, answers: {
    'GET /api/tasks/t4/dependencies': { blocks: [], relates_to: [], blocked_by: [{ relationship_id: 'd1', task_id: 't3', number: 3, title: 'Print run on Press 2', status: 'todo', priority: 'p1', assignee_name: null, project_prefix: 'FEST' }] },
  } });
  await panelOf(page).getByRole('button', { name: 'Remove FEST-3' }).waitFor({ state: 'attached' });
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    w.__searches = {};
    w.__deftApiOverride = (method: string, bare: string, full: string) => {
      const words = new URL(full, 'http://x').searchParams.get('q');
      if (bare !== '/api/tasks/search' || !words || words.startsWith('FEST-')) return before(method, bare, full);
      return new Promise((resolve) => {
        w.__searches[words] = (fails: boolean) => resolve(fails ? { status: 500, body: {} } : { body: [{ id: `found-${words}`, number: 90, title: `Found by ${words}`, status: 'todo', priority: 'p2', project_prefix: 'FEST' }] });
      });
    };
  });
  await panelOf(page).getByRole('button', { name: 'Add', exact: true }).click();
  const field = panelOf(page).getByRole('textbox', { name: 'Search tasks by title or ID' });
  return {
    page, errors, field,
    type: async (words: string) => { await field.fill(words); await page.waitForFunction((one: string) => (window as any).__searches[one], words); },
    answer: async (words: string, fails = false) => { await page.evaluate(([one, bad]: [string, boolean]) => (window as any).__searches[one](bad), [words, fails]); await drawn(page); },
    found: (words: string) => panelOf(page).getByRole('button', { name: new RegExp(`Found by ${words}`) }),
    searching: panelOf(page).getByRole('status', { name: 'Searching' }),
  };
}

test('the search for a dependency shows what the newest words found, and searches until then', async (t) => {
  const { page, errors, type, answer, found, searching } = await depSearch(t);
  await type('press');
  await type('paper');
  await answer('press');
  assert.deepEqual([await found('press').count(), await searching.count()], [0, 1]);
  await answer('paper');
  await found('paper').waitFor();
  await searching.waitFor({ state: 'detached' });
  // The other way round: the newest is there first.
  await type('proof');
  await type('stock');
  await answer('stock');
  await found('stock').waitFor();
  await answer('proof');
  assert.deepEqual([await found('stock').count(), await found('proof').count(), await searching.count()], [1, 0, 0]);
  // An older one that fails does not end the newest either.
  await type('ink');
  await type('glue');
  await searching.waitFor();
  await answer('ink', true);
  assert.equal(await searching.count(), 1);
  await answer('glue');
  await found('glue').waitFor();
  assert.deepEqual(errors, []);
});

test('a dependency that was added leaves alone a search begun since, and another task opened since', async (t) => {
  const { page, errors, field, type, answer, found } = await depSearch(t);
  const panel = panelOf(page);
  const reads = () => sent(page, 'GET', '/api/tasks/t4/dependencies');
  await type('press');
  await answer('press');
  await hold(page, 'POST /api/tasks/t4/dependencies');
  await found('press').click();
  await type('paper');
  const before = await reads();
  await letGo(page);
  await page.waitForFunction((n: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path === '/api/tasks/t4/dependencies').length > n, before);
  await drawn(page);
  assert.equal(await field.inputValue(), 'paper');
  await answer('paper');
  await found('paper').waitFor();

  await hold(page, 'POST /api/tasks/t4/dependencies');
  await found('paper').click();
  await panel.getByRole('button', { name: 'Print run on Press 2', exact: true }).click();
  await heading(page, 'Print run on Press 2').waitFor();
  await type('stock');
  await answer('stock');
  await found('stock').waitFor();
  await letGo(page);
  await drawn(page);
  assert.deepEqual([await field.inputValue(), await found('stock').count()], ['stock', 1]);
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await panel.getByText('No dependencies', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('a dependency removed in the task before does not set the open one to loading', async (t) => {
  const { page, errors } = await depSearch(t);
  const panel = panelOf(page);
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await hold(page, 'DELETE /api/tasks/t4/dependencies/d1');
  await panel.getByRole('button', { name: 'Remove FEST-3' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.method === 'DELETE'));
  await panel.getByRole('button', { name: 'Print run on Press 2', exact: true }).click();
  await heading(page, 'Print run on Press 2').waitFor();
  await panel.getByText('No dependencies', { exact: true }).waitFor();
  await letGo(page);
  await drawn(page);
  assert.equal(await panel.getByText('No dependencies', { exact: true }).count(), 1);
  assert.deepEqual(errors, []);
});

test('of two reads of the dependencies of a task the older one, late, changes nothing', async (t) => {
  const row = (number: number) => ({ relationship_id: `d${number}`, task_id: `t${number}`, number, title: `Task ${number}`, status: 'todo', priority: 'p1', assignee_name: null, project_prefix: 'FEST' });
  const DEPENDENCIES = 'GET /api/tasks/t4/dependencies';
  const blockedBy = (...numbers: number[]) => ({ [DEPENDENCIES]: { blocks: [], relates_to: [], blocked_by: numbers.map(row) } });
  for (const fails of [false, true]) {
    const { page, errors } = await open(t, { at: `${AT_T4}#dependencies`, answers: blockedBy(3, 7) });
    const panel = panelOf(page);
    const removed = async (key: string, reads: number) => {
      await hold(page, DEPENDENCIES);
      await panel.getByRole('button', { name: `Remove ${key}` }).click();
      await page.waitForFunction((n: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path === '/api/tasks/t4/dependencies').length === n, reads);
    };
    await panel.getByRole('button', { name: 'Remove FEST-7' }).waitFor({ state: 'attached' });
    const before = await sent(page, 'GET', '/api/tasks/t4/dependencies');
    await removed('FEST-3', before + 1);
    const letOlderGo = await page.evaluateHandle(() => (window as any).__deftLetGo);
    await removed('FEST-7', before + 2);
    await answers(page, blockedBy());
    await letGo(page);
    await panel.getByText('No dependencies', { exact: true }).waitFor();
    if (fails) await refuse(page, { [DEPENDENCIES]: { status: 500, body: { error: 'Unavailable' } } });
    else await answers(page, blockedBy(7));
    await letOlderGo.evaluate((go: () => void) => go());
    await drawn(page);
    assert.deepEqual([await panel.getByText('No dependencies', { exact: true }).count(), await panel.getByText('Dependencies could not load.').count()], [1, 0]);
    assert.deepEqual(errors, []);
  }
});

test('a sign-off answered after another task was opened leaves the activity of that task as it is', async (t) => {
  const { page, errors } = await open(t, { at: `${AT_T4}#activity`, answers: { 'GET /api/tasks/t4/sign-offs': { requests: [REQUEST], can_ask: false } } });
  const panel = panelOf(page);
  await panel.getByText('No activity yet').waitFor();
  await hold(page, 'POST /api/tasks/t4/sign-offs/r1/answer');
  await panel.getByRole('button', { name: 'Sign off', exact: true }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path === '/api/tasks/t4/sign-offs/r1/answer'));
  await card(page, 't3').click();
  await heading(page, 'Print run on Press 2').waitFor();
  // Only a list without lines says that it loads.
  await panel.getByText('No activity yet').waitFor();
  await letGo(page);
  await drawn(page);
  assert.deepEqual([await panel.getByText('No activity yet').count(), await panel.getByText('Loading activity...').count()], [1, 0]);
  assert.deepEqual(errors, []);
});

test('a sign-off refused for its file after another task was opened leaves the attachments of that task on their way', async (t) => {
  const ASK = 'POST /api/tasks/t4/sign-offs';
  const { page, errors } = await open(t, { at: `${AT_T4}#attachments`, refused: { [ASK]: { status: 409, body: { error: 'This file is gone', code: 'FILE_UNAVAILABLE' } } },
    answers: { 'GET /api/tasks/t4/sign-offs/people': { people: [{ id: 'u-mei', name: 'Mei Tan' }] }, 'GET /api/tasks/t3/attachments': [POSTER] } });
  await panelOf(page).getByRole('button', { name: 'Ask for sign-off' }).click();
  const form = page.getByRole('dialog', { name: 'Ask for sign-off' });
  await form.getByLabel('Who signs off').selectOption('u-mei');
  await hold(page, ASK);
  await form.getByRole('button', { name: 'Ask', exact: true }).click();
  await form.getByRole('button', { name: 'Asking…' }).waitFor();
  const refuseNow = await page.evaluateHandle(() => (window as any).__deftLetGo);
  await hold(page, 'GET /api/tasks/t3/attachments');
  await openT3(page);
  await panelOf(page).getByText('Loading attachments...').waitFor();
  await refuseNow.evaluate((go: () => void) => go());
  await drawn(page);
  await letGo(page);
  await fileRow(page, 'poster.pdf').waitFor();
  assert.deepEqual(errors, []);
});

for (const [change, request, says] of [
  ['added', 'POST /api/tasks/t4/dependencies', 'The dependency was not added.'],
  ['removed', 'DELETE /api/tasks/t4/dependencies/d1', 'The dependency was not removed.'],
] as const) {
  test(`a dependency that could not be ${change} is told also after its task was left, and the open task stays as it is`, async (t) => {
    const { page, errors, field, type, answer, found } = await depSearch(t);
    const panel = panelOf(page);
    const reads = async () => [await sent(page, 'GET', '/api/tasks/t4/dependencies'), await sent(page, 'GET', '/api/tasks/t3/dependencies')];
    await page.evaluate((key: string) => { (window as any).__deftTestData.refused = { [key]: { status: 500, body: { error: 'Unavailable' } } }; }, request);
    await hold(page, request);
    if (change === 'added') {
      await type('press');
      await answer('press');
      await found('press').click();
    } else {
      await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
      await panel.getByRole('button', { name: 'Remove FEST-3' }).click();
    }
    const [method, path] = request.split(' ');
    await page.waitForFunction(([m, p]: string[]) => (window as any).__deftApiCalls.some((c: any) => c.method === m && c.path === p), [method, path]);
    await panel.getByRole('button', { name: 'Print run on Press 2', exact: true }).click();
    await heading(page, 'Print run on Press 2').waitFor();
    if (change === 'removed') await panel.getByRole('button', { name: 'Add', exact: true }).click();
    await type('stock');
    await answer('stock');
    await found('stock').waitFor();
    const before = await reads();
    await letGo(page);
    await page.locator('[data-toast]').getByText(says).waitFor();
    await drawn(page);
    assert.deepEqual([await field.inputValue(), await found('stock').count()], ['stock', 1]);
    // The list says 'No dependencies' or 'Loading dependencies...' only without a search.
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await panel.getByText('No dependencies', { exact: true }).count(), 1);
    assert.deepEqual(await reads(), before, 'no dependencies are read again');
    assert.deepEqual(errors, []);
  });
}

test('a search for a dependency that still waits is not sent once the task is closed', async (t) => {
  const { page, field } = await depSearch(t);
  // In one step: a slow machine must not let the 300 ms pass between the typing and the closing.
  await field.evaluate((box: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, 'press');
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLElement>('[aria-label="Close task"]')!.click();
  });
  await panelOf(page).waitFor({ state: 'detached' });
  // Longer than the 300 ms a search waits for more letters.
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => (window as any).__deftApiCalls.filter((c: any) => c.path === '/api/tasks/search?q=press').length), 0);
});

for (const end of ['cleared', 'closed', 'left for another task'] as const) {
  test(`a search for a dependency that was ${end} finds nothing any more`, async (t) => {
    const { page, errors, field, type, answer, found, searching } = await depSearch(t);
    const panel = panelOf(page);
    await type('press');
    await searching.waitFor();
    if (end === 'cleared') await field.fill('');
    else if (end === 'closed') {
      await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
      await panel.getByRole('button', { name: 'Add', exact: true }).click();
    } else {
      await panel.getByRole('button', { name: 'Print run on Press 2', exact: true }).click();
      await heading(page, 'Print run on Press 2').waitFor();
      await field.waitFor();
    }
    await searching.waitFor({ state: 'detached' });
    await answer('press');
    assert.equal(await found('press').count(), 0);
    assert.equal(await field.inputValue(), '');
    assert.equal(await panel.getByText('No matching tasks found').count(), 0);
    assert.deepEqual(errors, []);
  });
}

test('the tags of a task are never those of the task before', async (t) => {
  const tag = (name: string) => [{ id: name, name, color: '#111111' }];
  const { page, errors } = await open(t, { at: AT_T4, answers: { 'GET /api/tags/entity/task/t4': tag('stitched'), 'GET /api/tags/entity/task/t3': tag('printed') } });
  const panel = panelOf(page);
  const has = (name: string) => panel.getByRole('button', { name: `Remove ${name}` });
  await has('stitched').waitFor();
  // Those of the next task are on their way: the ones before are gone.
  await hold(page, 'GET /api/tags/entity/task/t3');
  await card(page, 't3').click();
  await heading(page, 'Print run on Press 2').waitFor();
  await panel.getByRole('button', { name: 'Tag', exact: true }).waitFor();
  assert.equal(await has('stitched').count(), 0);
  await letGo(page);
  await has('printed').waitFor();
  // Those of the first task, read again, arrive after the second is open again.
  await hold(page, 'GET /api/tags/entity/task/t4');
  await card(page, 't4').click();
  await heading(page, 'Saddle stitch and trim').waitFor();
  await card(page, 't3').click();
  await heading(page, 'Print run on Press 2').waitFor();
  await has('printed').waitFor();
  await letGo(page);
  await drawn(page);
  assert.deepEqual([await has('printed').count(), await has('stitched').count()], [1, 0]);
  assert.deepEqual(errors, []);
});

test('a tag added to a task is not put on the one opened before its answer', async (t) => {
  const { page, errors } = await open(t, { at: AT_T4, answers: { 'GET /api/tags': [{ id: 'bound', name: 'bound', color: '#111111' }], 'GET /api/tags/entity/task/t3': [{ id: 'printed', name: 'printed', color: '#111111' }] } });
  const panel = panelOf(page);
  const has = (name: string) => panel.getByRole('button', { name: `Remove ${name}` });
  await hold(page, 'POST /api/tags/bound/apply');
  await panel.getByRole('button', { name: 'Tag', exact: true }).click();
  await page.getByRole('button', { name: '#bound' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path === '/api/tags/bound/apply'));
  await page.keyboard.press('Escape');
  await card(page, 't3').click();
  await heading(page, 'Print run on Press 2').waitFor();
  await has('printed').waitFor();
  await letGo(page);
  await drawn(page);
  assert.deepEqual([await has('bound').count(), await has('printed').count()], [0, 1]);
  assert.deepEqual(errors, []);
});

test('a tag added before the tags of the task have arrived stays, together with those', async (t) => {
  const tag = (name: string) => ({ id: name, name, color: '#111111' });
  const TAGS = 'GET /api/tags/entity/task/t4';
  const { page, errors } = await open(t, { at: AT_T4, held: TAGS, answers: { 'GET /api/tags': [tag('bound')], [TAGS]: [tag('stitched'), tag('bound')] } });
  const has = (name: string) => panelOf(page).getByRole('button', { name: `Remove ${name}` });
  await panelOf(page).getByRole('button', { name: 'Tag', exact: true }).click();
  await page.getByRole('button', { name: '#bound' }).waitFor();
  // Only the first read waits.
  await page.evaluate(() => { (window as any).__deftHold = undefined; });
  await page.getByRole('button', { name: '#bound' }).click();
  await has('bound').waitFor();
  await has('stitched').waitFor();
  await answers(page, { [TAGS]: [tag('stitched')] });
  await letGo(page);
  await drawn(page);
  assert.deepEqual([await has('bound').count(), await has('stitched').count()], [1, 1]);
  assert.deepEqual(errors, []);
});

/** Lets go what is held; the read of the tags that follows is held instead, and is on its way when this returns. */
async function letGoAndHoldRead(page: any, read: string) {
  const path = read.replace('GET ', '');
  const before = await sent(page, 'GET', path);
  await page.evaluate(() => { (window as any).__letFirstGo = (window as any).__deftLetGo; });
  await hold(page, read);
  await page.evaluate(() => (window as any).__letFirstGo());
  await page.waitForFunction(([p, n]: any[]) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path === p).length > n, [path, before]);
}

test('two tags added quickly are both there', async (t) => {
  const tag = (name: string) => ({ id: name, name, color: '#111111' });
  const TAGS = 'GET /api/tags/entity/task/t4';
  const { page, errors } = await open(t, { at: AT_T4, answers: { 'GET /api/tags': [tag('bound'), tag('stitched')] } });
  const has = (name: string) => panelOf(page).getByRole('button', { name: `Remove ${name}` });
  await panelOf(page).getByRole('button', { name: 'Tag', exact: true }).click();
  await hold(page, 'POST /api/tags/bound/apply');
  await page.getByRole('button', { name: '#bound' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path === '/api/tags/bound/apply'));
  await answers(page, { [TAGS]: [tag('stitched')] });
  await page.getByRole('button', { name: '#stitched' }).click();
  await has('stitched').waitFor();
  // 'printed' came from someone else: it shows that the read has arrived.
  await answers(page, { [TAGS]: [tag('bound'), tag('stitched'), tag('printed')] });
  await letGoAndHoldRead(page, TAGS);
  await has('bound').waitFor();
  assert.deepEqual([await has('bound').count(), await has('stitched').count(), await has('printed').count()], [1, 1, 0], 'while the tags are read again');
  await letGo(page);
  await has('printed').waitFor();
  assert.deepEqual([await has('bound').count(), await has('stitched').count()], [1, 1], 'once they are read');
  assert.deepEqual(errors, []);
});

test('a tag taken off while another was being added stays off', async (t) => {
  const tag = (name: string) => ({ id: name, name, color: '#111111' });
  const TAGS = 'GET /api/tags/entity/task/t4';
  const { page, errors } = await open(t, { at: AT_T4, answers: { 'GET /api/tags': [tag('bound'), tag('stitched')], [TAGS]: [tag('stitched')] } });
  const has = (name: string) => panelOf(page).getByRole('button', { name: `Remove ${name}` });
  await has('stitched').waitFor();
  await panelOf(page).getByRole('button', { name: 'Tag', exact: true }).click();
  await hold(page, 'POST /api/tags/bound/apply');
  await page.getByRole('button', { name: '#bound' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((c: any) => c.path === '/api/tags/bound/apply'));
  await page.keyboard.press('Escape');
  await answers(page, { [TAGS]: [] });
  await has('stitched').click();
  await has('stitched').waitFor({ state: 'detached' });
  await answers(page, { [TAGS]: [tag('bound')] });
  await letGoAndHoldRead(page, TAGS);
  await has('bound').waitFor();
  assert.equal(await has('stitched').count(), 0);
  await letGo(page);
  assert.deepEqual(errors, []);
});

test('the weekly figure beside a project is never that of the project before', async (t) => {
  const beacon = { ...PROJECT, id: 'p2', name: 'Beacon', prefix: 'BCN' };
  const { page, errors } = await open(t, { projects: [PROJECT, beacon], held: 'GET /api/projects/p1/velocity', answers: { 'GET /api/projects/p1/velocity': { average: 4 }, 'GET /api/projects/p2/velocity': { average: 9 } } });
  const weekly = page.getByTitle('Finished in a usual week');
  const project = (name: string) => page.getByRole('heading', { level: 1 }).getByText(name).waitFor();
  await project(PROJECT.name);
  await goTo(page, '/tasks?project=p2&view=board');
  await project('Beacon');
  await weekly.getByText('~9 tasks/week').waitFor();
  await letGo(page);
  await drawn(page);
  assert.equal(await weekly.innerText(), ', ~9 tasks/week');
  // While the figure of the next project is on its way there is none.
  await hold(page, 'GET /api/projects/p1/velocity');
  await goTo(page, '/tasks?project=p1&view=board');
  await project(PROJECT.name);
  await weekly.waitFor({ state: 'detached' });
  await letGo(page);
  await weekly.getByText('~4 tasks/week').waitFor();
  // A project that is not there has none.
  await goTo(page, '/tasks?project=gone&view=board');
  await project('Select project');
  await weekly.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

test('table status menus and mobile select offer To Do and resume choices in board order', { timeout: 30_000 }, async (t) => {
  const rows = [
    task(4, 'Saddle stitch and trim', 'cancelled'),
    task(3, 'Print run on Press 2', 'done'),
    task(7, 'Spot-check colour against the proof', 'in_review'),
    task(8, 'Trim the bleed', 'in_progress'),
  ];
  const { page, errors } = await open(t, { at: '/tasks?project=p1&view=table', width: 1190, keeps: true, tasks: rows });
  for (const [id, title, current, choices, target, wanted] of [
    ['t4', 'Saddle stitch and trim', 'Cancelled', ['Backlog', 'To Do', 'In Progress', 'Cancelled'], 'In Progress', 'in_progress'],
    ['t3', 'Print run on Press 2', 'Done', ['Backlog', 'To Do', 'In Progress', 'Done'], 'To Do', 'todo'],
    ['t7', 'Spot-check colour against the proof', 'In Review', ['To Do', 'In Progress', 'In Review', 'Done', 'Cancelled'], 'To Do', 'todo'],
    ['t8', 'Trim the bleed', 'In Progress', ['Backlog', 'To Do', 'In Progress', 'In Review', 'Done', 'Cancelled'], 'To Do', 'todo'],
  ] as const) {
    const cell = page.locator('tr', { hasText: title }).locator('[data-column-id="status"] button');
    await cell.click();
    const menu = page.getByRole('menu', { name: 'Status' });
    await menu.getByRole('menuitem', { name: current, exact: true }).waitFor();
    assert.deepEqual(
      await menu.getByRole('menuitem').allInnerTexts().then((names: string[]) => names.map((name: string) => name.trim())),
      choices,
      title,
    );
    assert.equal(await menu.getByRole('menuitem', { name: current, exact: true }).isDisabled(), true, title);
    await menu.getByRole('menuitem', { name: target, exact: true }).click();
    await menu.waitFor({ state: 'detached' });
    await page.waitForFunction(
      ([rowId, status]: [string, string]) => (window as any).__deftTestData.tasks.find((row: any) => row.id === rowId)?.status === status,
      [id, wanted] as [string, string],
    );
  }
  assert.deepEqual(errors, []);

  const mobile = await open(t, {
    at: '/tasks?project=p1&view=table',
    width: 390,
    height: 844,
    touch: true,
    keeps: true,
    tasks: [task(4, 'Saddle stitch and trim', 'cancelled')],
  });
  const select = mobile.page.getByLabel('Status for Saddle stitch and trim');
  await select.waitFor();
  assert.equal(await select.inputValue(), 'cancelled');
  assert.deepEqual(await select.locator('option').allInnerTexts(), ['Backlog', 'To Do', 'In Progress', 'Cancelled']);
  await select.selectOption('todo');
  await mobile.page.waitForFunction(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4')?.status === 'todo');
  assert.equal(await select.inputValue(), 'todo');
  assert.deepEqual(mobile.errors, []);
});

test('a cancelled task resumes with keyboard on desktop and touch sheet on phone, and rolls back when restart is refused', { timeout: 30_000 }, async (t) => {
  const desktop = await open(t, {
    at: AT_T4,
    width: 1190,
    keeps: true,
    tasks: [task(4, 'Saddle stitch and trim', 'cancelled')],
  });
  await heading(desktop.page, 'Saddle stitch and trim').waitFor();
  const statusButton = fieldOf(desktop.page, 'Status').getByRole('button');
  await statusButton.focus();
  await statusButton.press('Enter');
  const menu = desktop.page.getByRole('dialog', { name: 'Status' });
  await menu.getByRole('button', { name: 'Cancelled', pressed: true }).waitFor();
  await desktop.page.waitForFunction(() => document.activeElement?.getAttribute('aria-pressed') === 'true');
  await desktop.page.keyboard.press('ArrowUp');
  await desktop.page.keyboard.press('ArrowUp');
  await desktop.page.keyboard.press('Enter');
  await menu.waitFor({ state: 'detached' });
  await fieldOf(desktop.page, 'Status').getByText('To Do').waitFor();
  await column(desktop.page, 'todo').locator('[data-task-card="t4"]').waitFor();
  assert.equal((await kept(desktop.page)).status, 'todo');
  assert.deepEqual(desktop.errors, []);

  const phone = await open(t, {
    at: AT_T4,
    width: 390,
    height: 844,
    touch: true,
    keeps: true,
    tasks: [task(4, 'Saddle stitch and trim', 'cancelled')],
    refused: { 'PATCH /api/tasks/t4': { status: 500, body: { error: 'Failed to update task', code: 'INTERNAL_ERROR' } } },
  });
  await heading(phone.page, 'Saddle stitch and trim').waitFor();
  await fieldOf(phone.page, 'Status').getByRole('button').tap();
  const sheet = phone.page.getByRole('dialog', { name: 'Status' });
  await sheet.getByRole('button', { name: 'Cancelled', pressed: true }).waitFor();
  assert.deepEqual(
    await sheet.getByRole('button').allInnerTexts().then((names: string[]) => names.map((name: string) => name.trim())),
    ['Backlog', 'To Do', 'In Progress', 'Cancelled'],
  );
  await sheet.getByRole('button', { name: 'To Do', exact: true }).tap();
  await sheet.waitFor({ state: 'detached' });
  await messages(phone.page).getByText('Status “To Do” was not saved. The server could not do it. Try again.').waitFor();
  await fieldOf(phone.page, 'Status').getByText('Cancelled').waitFor();
  assert.equal((await kept(phone.page)).status, 'cancelled');
  await column(phone.page, 'cancelled').locator('[data-task-card="t4"]').waitFor({ state: 'attached', timeout: 5_000 });
  await column(phone.page, 'todo').locator('[data-task-card="t4"]').waitFor({ state: 'detached', timeout: 5_000 });

  await works(phone.page);
  await fieldOf(phone.page, 'Status').getByRole('button').tap();
  await sheet.getByRole('button', { name: 'To Do', exact: true }).tap();
  await sheet.waitFor({ state: 'detached' });
  await fieldOf(phone.page, 'Status').getByText('To Do').waitFor();
  await messages(phone.page).getByText('was not saved').waitFor({ state: 'detached' });
  assert.equal((await kept(phone.page)).status, 'todo');
  await column(phone.page, 'todo').locator('[data-task-card="t4"]').waitFor({ state: 'attached', timeout: 5_000 });
  await column(phone.page, 'cancelled').locator('[data-task-card="t4"]').waitFor({ state: 'detached', timeout: 5_000 });
  assert.deepEqual(phone.errors, []);
});

test('a board drop rolls back a refused cancelled-to-done move and saves a cancelled-to-todo resume', { timeout: 30_000 }, async (t) => {
  const { page, errors } = await open(t, {
    width: 1190,
    keeps: true,
    tasks: [
      task(4, 'Saddle stitch and trim', 'cancelled'),
      task(3, 'Print run on Press 2', 'todo'),
      task(7, 'Spot-check colour against the proof', 'done'),
    ],
    refused: {
      'PATCH /api/tasks/t4': {
        status: 400,
        body: {
          error: 'Invalid status transition',
          code: 'INVALID_TRANSITION',
          current_status: 'cancelled',
          requested_status: 'done',
          allowed_next_statuses: ['backlog', 'todo', 'in_progress'],
        },
      },
    },
  });
  await card(page, 't4').waitFor();
  await card(page, 't3').waitFor();
  await card(page, 't7').waitFor();
  await dropOn(page, 't4', 't7');
  await page.waitForFunction(() => (window as any).__deftLastPatch?.status === 'done');
  assert.equal(await page.evaluate(() => (window as any).__deftLastPatch?.status), 'done');
  await messages(page).getByText("Not saved. A task in Cancelled can't go straight to Done. It can go to Backlog, To Do or In Progress.").waitFor();
  await column(page, 'cancelled').locator('[data-task-card="t4"]').waitFor({ state: 'visible', timeout: 5_000 });
  await column(page, 'done').locator('[data-task-card="t4"]').waitFor({ state: 'detached', timeout: 5_000 });
  assert.equal((await kept(page, 't4')).status, 'cancelled');

  await works(page);
  await dropOn(page, 't4', 't3');
  await column(page, 'todo').locator('[data-task-card="t4"]').waitFor({ state: 'visible', timeout: 5_000 });
  await column(page, 'cancelled').locator('[data-task-card="t4"]').waitFor({ state: 'detached', timeout: 5_000 });
  await page.waitForFunction(() => (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4')?.status === 'todo');
  assert.deepEqual(errors, []);
});
