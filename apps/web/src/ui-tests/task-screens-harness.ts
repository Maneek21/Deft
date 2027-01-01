import assert from 'node:assert/strict';
import { after, before } from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Each task test file runs in its own process with one browser and bundle.
// Mount the real page with the network, socket and sign-in replaced.
export const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

export const ORIGIN = 'http://127.0.0.1';
const STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
  'next/image': "import { createElement } from 'react'; export default function Image({ src, alt, priority, fill, ...rest }) { return createElement('img', { src: typeof src === 'string' ? src : '', alt, ...rest }); }",
  'next/dynamic': 'export default function dynamic() { return () => null; }',
};
export const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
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

export const PROJECT = { id: 'p1', name: 'Harbor Lit Fest', prefix: 'FEST', color: '#336699', task_counter: 3, total_tasks: 3, done_tasks: 0 };
export const task = (number: number, title: string, status: string) => ({
  id: `t${number}`, number, title, status, description: '<p>Two colours, coated stock.</p>', priority: 'p1', assignee_id: null, assignee_name: null, assignee_avatar: null,
  created_by: 'u-priya', creator_name: 'Priya Shah', due_date: null, start_date: null, estimation: null, sort_order: number, source_message_id: null, is_deleted: false,
  project_id: 'p1', project_prefix: 'FEST', project_name: PROJECT.name, project_color: PROJECT.color, labels: [], parent_task_id: null, subtask_count: 0, subtask_done_count: 0,
  recurrence: null, metadata: null, subtasks: [], created_at: '2026-12-01T09:00:00.000Z', updated_at: '2026-12-01T09:00:00.000Z',
});
export const TASKS = [task(4, 'Saddle stitch and trim', 'todo'), task(3, 'Print run on Press 2', 'in_progress'), task(7, 'Spot-check colour against the proof', 'in_review')];

// What the server answers. `failing` holds the paths that answer 500 until the test clears them, `refused` another refusal
// or 'network-error', `answers` what a test sets itself.
// The table sends one page at a time when the test gives `pages`, by the cursor that asks for each; `records` does that
// for app records, by their offset. `unlisted` are tasks no list holds (subtasks): a read and a search find them.
// `projectsLater` is what the projects are from the second read on, or null when that read fails. An answer named in
// __deftHold waits for its promise. With `keeps` the server keeps what a change sends, and refuses one that names an older
// version of the task, as the real one does.
// Like the real one it also refuses a change of a field that holds neither a value the change names nor the new one.
export const EXPECTS = `const unexpected = (one, change, expected = {}) => {
  const same = (field, a, b) => field.endsWith('_date') ? (a && Date.parse(a)) == (b && Date.parse(b)) : JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const differ = (held, next, lists) => Object.fromEntries(Object.entries(lists ?? {}).filter(([field, values]) => ![...values, next[field]].some((value) => same(field, held?.[field], value))).map(([field]) => [field, held?.[field] ?? null]));
  const { metadata, ...lists } = expected;
  const current = differ(one, change, lists), own = differ(one.metadata, change.metadata ?? {}, metadata);
  if (Object.keys(own).length) current.metadata = own;
  return Object.keys(current).length ? { status: 409, body: { error: 'This was changed by someone else meanwhile', code: 'FIELD_CHANGED', current } } : null;
};`;
export const SERVER = `(() => { ${EXPECTS} const data = window.__deftTestData; const all = [...data.tasks, ...data.unlisted]; let projectReads = 0;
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
export let js = '';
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
export type Options = { touch?: boolean; height?: number; at?: string; width?: number; folded?: string[]; projects?: unknown[]; failing?: string[]; tasks?: unknown[]; refused?: Record<string, unknown>; answers?: Record<string, unknown>; pages?: Record<string, unknown>; records?: Record<string, unknown>; unlisted?: unknown[]; projectsLater?: unknown[] | null; keeps?: boolean; offline?: boolean; user?: { role?: string }; held?: string; sharesReads?: boolean; customFields?: unknown[]; zone?: string; /** The test can move the page's clock on. */ clock?: boolean; beside?: any };
export async function open(t: any, { at = '/tasks?project=p1&view=board', width = 1190, height = 800, folded = [], projects = [PROJECT], failing = [], tasks = TASKS, refused = {}, answers = {}, unlisted = [], pages, records, projectsLater, touch = false, keeps = false, offline = false, user = {}, held, sharesReads = false, customFields = [], zone, clock = false, beside }: Options = {}) {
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
export const works = (page: any) => page.evaluate(() => { Object.assign((window as any).__deftTestData, { failing: [], refused: {} }); });
/** Keeps one answer back until `letGo`. */
export const hold = (page: any, request: string) => page.evaluate((key: string) => { (window as any).__deftHold = { [key]: new Promise((resolve) => { (window as any).__deftLetGo = resolve; }) }; }, request);
export const letGo = (page: any) => page.evaluate(() => { (window as any).__deftHold = undefined; (window as any).__deftLetGo(); });
export const sent = (page: any, method: string, path: string): Promise<number> => page.evaluate(([m, p]: string[]) => (window as any).__deftApiCalls.filter((c: any) => c.method === m && c.path.split('?')[0] === p).length, [method, path]);
export const NOT_HERE = 'This project or task is not here';
export const column = (page: any, id: string) => page.locator(`[data-column="${id}"]`);
export const box = async (locator: any) => { const b = await locator.boundingBox(); assert.ok(b, 'it is on screen'); return b as { x: number; y: number; width: number; height: number }; };
export const STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'];

export const panelOf = (page: any) => page.getByRole('region', { name: 'Task', exact: true });
export const goTo = (page: any, address: string) => page.evaluate((url: string) => { (window as any).__deftRouter.push(url); }, address);
export const heading = (page: any, name: string) => panelOf(page).getByRole('heading', { name, exact: true });
export const dragFirstCard = async (page: any) => {
  const card = page.locator('[data-task-card="t4"]').first();
  await card.hover();
  const from = await box(card.getByLabel('Drag to move task'));
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 40, from.y + 30, { steps: 4 });
};

export const EXPORT = '/api/tasks/table/export';
/** Answers the export with a file, or with `refusal`; keeps it back until `letGo`. */
export const answerExport = (page: any, refusal?: { status: number; body: unknown }) => page.evaluate(([path, no]: any[]) => {
  const w = window as any;
  const rest = w.__deftApiOverride;
  const held = new Promise((resolve) => { w.__deftLetGo = resolve; });
  w.__deftApiOverride = (method: string, bare: string, full: string) => bare !== path ? rest(method, bare, full) : held.then(() => no
    ?? new Response('\uFEFFKey,Title\r\nFEST-4,Saddle stitch and trim\r\n', { headers: { 'Content-Disposition': `attachment; filename="harbor-tasks-2026-12-23.csv"; filename*=UTF-8''harbor-lit-tasks-2026-12-23.csv` } }));
}, [EXPORT, refusal ?? null]);
export const exportQuery = (page: any) => page.evaluate((path: string) => Object.fromEntries(new URLSearchParams((window as any).__deftApiCalls.find((c: any) => c.path.startsWith(path)).path.split('?')[1])), EXPORT);
export const NOT_SAVED = 'Your comment was not saved. What you wrote is still here.';

/** Every read of the board since `from`: 'all', or the tasks it asked for. */
export const boardReads = (page: any, from = 0): Promise<string[]> => page.evaluate((start: number) => (window as any).__deftApiCalls
  .filter((c: any) => c.method === 'GET' && /^\/api\/(projects\/p1\/tasks|tasks\/my)\?/.test(c.path)).slice(start)
  .map((c: any) => new URLSearchParams(c.path.split('?')[1]).get('ids') ?? 'all'), from);
/** Changes what the server has, then says so as it does: the change and the event in one step. */
export const changed = (page: any, id: string, change: Record<string, unknown> | null, event = 'task:updated', more: Record<string, unknown> = {}) => page.evaluate(([taskId, fields, name, extra]: any[]) => {
  const data = (window as any).__deftTestData;
  if (!fields) data.tasks = data.tasks.filter((row: any) => row.id !== taskId);
  else if (data.tasks.some((row: any) => row.id === taskId)) data.tasks = data.tasks.map((row: any) => (row.id === taskId ? { ...row, ...fields, updated_at: new Date(Date.parse(row.updated_at) + 1000).toISOString() } : row));
  else data.tasks = [...data.tasks, { ...data.tasks[0], id: taskId, ...fields }];
  (window as any).__deftDeliver(name, { id: taskId, project_id: 'p1', ...extra });
}, [id, change, event, more]);

/** Leaves Tasks for another page and comes back while every read waits: what is drawn then was remembered. */
export const comeBack = async (page: any, between?: () => Promise<unknown>) => {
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
export const answer = (page: any) => page.evaluate(() => (window as any).__answer());
export const card = (page: any, id: string) => page.locator(`[data-task-card="${id}"]`).first();

export const BEACON = { ...PROJECT, id: 'p2', name: 'Beacon', prefix: 'BCN' };
export const HALL = { ...task(1, 'Book the hall', 'todo'), id: 'b1', project_id: 'p2', project_prefix: 'BCN', project_name: 'Beacon' };
export const h1 = (page: any, name: string) => page.getByRole('heading', { level: 1 }).getByText(name);

/** Drags one card onto another. */
export const dropOn = async (page: any, id: string, onto: string) => {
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
export const watchColumn = (page: any, id: string, name: string) => page.evaluate(([task, col]: string[]) => {
  const w = window as any;
  w.__seenThere = 0;
  new MutationObserver(() => { if (document.querySelector(`[data-column="${col}"] [data-task-card="${task}"]`)) w.__seenThere += 1; }).observe(document.getElementById('root')!, { subtree: true, childList: true });
}, [id, name]);

export const refuseTask = (page: any) => page.evaluate(() => {
  const gone = { status: 404, body: { error: 'Task not found' } };
  (window as any).__deftTestData.refused = { 'GET /api/tasks/t4': gone, 'PATCH /api/tasks/t4': gone };
  (window as any).__deftDeliver('task:updated', { id: 't4' });
});

// ── Two people in one description ────────────────────────────────────────────

export const AT_T4 = '/tasks?project=p1&view=board&task=FEST-4';
export const descriptionOf = (page: any) => panelOf(page).getByRole('textbox', { name: 'Task description' });
export const onServer = (page: any) => page.evaluate(() => (window as any).__deftTestData.tasks.find((one: any) => one.id === 't4').description);
/** Someone else changes the task. `told`: this screen hears of it, as it does over the socket. */
export const elsewhere = (page: any, change: Record<string, unknown>, told = 'task:description_changed') => page.evaluate(([fields, event]: any[]) => {
  const one = (window as any).__deftTestData.tasks.find((row: any) => row.id === 't4');
  Object.assign(one, fields, { updated_at: new Date(Date.parse(one.updated_at) + 1000).toISOString() });
  if (event) (window as any).__deftDeliver(event, { id: 't4', project_id: 'p1' });
}, [change, told]);
export const typeAtEnd = async (page: any, words: string) => {
  await descriptionOf(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(words);
};
export const otherVersion = (page: any) => panelOf(page).getByRole('region', { name: 'Another version of this description' });
export const fileRow = (page: any, name: string) => panelOf(page).getByRole('listitem').filter({ hasText: name });

export const REQUEST = {
  id: 'r1', status: 'waiting', version: 'f1', changed: null, person: { id: 'u-priya', name: 'Priya Shah' }, asked_by: { id: 'u-leo', name: 'Leo Brandt' },
  file: { id: 'f1', name: 'poster.pdf' }, note: 'Print tonight', comment: null, asked_at: '2026-12-01T09:00:00.000Z', closed_at: null, person_unavailable: false, can_answer: true, can_take_back: false,
};
export const SIGNED = { ...REQUEST, status: 'signed_off', closed_at: '2026-12-02T09:00:00.000Z', can_answer: false };
export const POSTER = { id: 'f1', filename: 'poster.pdf', mime_type: 'application/pdf', size_bytes: 2048, storage_key: 'k', created_at: '2026-12-01T09:00:00.000Z', can_remove: true };
export const answers = (page: any, next: Record<string, unknown>) => page.evaluate((more: any) => { Object.assign((window as any).__deftTestData.answers, more); }, next);

// A task as a server gives it that puts the sign-offs and hours in its answer.
export const HOURS = { can_log: true, my_minutes: 60, entries: [{ id: 'e1', day: '2026-12-01', minutes: 60, note: null }], older: 0 };
export const TOGETHER = { ...TASKS[0], sign_off: { state: 'signed_off', person_name: 'Priya Shah' }, sign_offs: { requests: [{ ...SIGNED, file: null }], can_ask: true }, time: HOURS };
export const panelReads = async (page: any) => [await sent(page, 'GET', '/api/tasks/t4'), await sent(page, 'GET', '/api/tasks/t4/sign-offs'), await sent(page, 'GET', '/api/time/tasks/t4')];

export const messages = (page: any) => page.getByRole('region', { name: 'Messages' });

/** What the question before logging out counts now, each once. */
export const unsaved = (page: any): Promise<string[]> => page.evaluate(() => [...new Set((window as any).__unsaved().map((one: any) => [one.kind, one.id].filter(Boolean).join(' ')))]);
export const untilUnsaved = async (page: any, wanted: string[]) => {
  for (let i = 0; i < 80; i += 1) { if (JSON.stringify(await unsaved(page)) === JSON.stringify(wanted)) return; await page.waitForTimeout(50); }
  assert.deepEqual(await unsaved(page), wanted);
};

export const storeToken = (page: any, person: string) => page.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); },
  `${part({ alg: 'none' })}.${part({ id: person, org_id: 'org-1', sid: person === 'u-priya' ? 'mounted-session' : 'another-session', iat: 2 })}.y`);
