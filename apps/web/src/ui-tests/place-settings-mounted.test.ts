import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { frameScript, ORIGIN, PEOPLE, SERVER, SPACES } from '../../test/mounted/frame-harness';

// The settings of a project and of a drive, and pasting tasks, in a browser: the real app layout with the real page in it,
// the network, socket and sign-in replaced (test/mounted). The server below keeps what is sent to it.
const web = fileURLToPath(new URL('../..', import.meta.url));
const { chromium } = createRequire(path.join(web, 'package.json'))('playwright');

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const TOKEN = `${part({ alg: 'none' })}.${part({ id: 'u-priya', org_id: 'org-1', sid: 'mounted-session' })}.x`;
const project = (id: string, name: string, more = {}) => ({
  id, name, prefix: name.slice(0, 3).toUpperCase(), description: null, icon: null, color: null, lead_id: 'u-lead', can_add_tasks: true, task_counter: 0, total_tasks: 0, done_tasks: 0,
  is_archived: false, is_deleted: false, created_at: '2026-12-01T09:00:00.000Z', ...more,
});
const PROJECTS = [project('p1', 'Harbor Fest'), project('p2', 'Print shop'), project('p3', 'Old site', { is_archived: true })];
const drive = (id: string, name: string, more = {}) => ({
  id, name, icon: null, kind: 'private', system_key: null, role: 'full', default_role: null, frozen: false, pinned: false, admin_listed: false, is_member: true, is_mine: false, owner_name: null, ...more,
});
const DRIVES = [
  drive('d-mine', 'My drive', { kind: 'personal', is_mine: true, owner_name: 'Priya Shah' }), drive('d1', 'Plans'),
  drive('d-org', 'Company', { kind: 'open', system_key: 'workspace', default_role: 'edit' }), drive('d-read', 'Read only', { role: 'edit' }),
];
const TEMPLATES = [
  {
    id: 'tpl-org', name: 'Onboarding', source: 'org', org_id: 'org-1', description: 'First week checklist',
    tasks: [
      { title: 'Laptop', due_offset_days: 0, labels: ['IT'], subtasks: [{ title: 'Order it', due_offset_days: 0 }] },
      { title: 'Meet the team', due_offset_days: 0 },
    ],
  },
  {
    id: 'tpl-built', name: 'Campaign', source: 'bundled', org_id: null, description: null,
    tasks: [{ title: 'Launch post', due_offset_days: 0 }],
  },
];
const boardTask = (id: string, number: number, title: string, more = {}) => ({
  id, number, title, status: 'todo', priority: 'p2', assignee_id: null, assignee_name: null, assignee_avatar: null,
  created_by: 'u-priya', creator_name: 'Priya Shah', due_date: '2027-01-30T00:00:00.000Z', start_date: null,
  estimation: null, sort_order: number, source_message_id: null, is_deleted: false,
  project_id: 'p1', project_prefix: 'HAR', project_name: 'Harbor Fest', project_color: null, labels: [],
  parent_task_id: null, subtask_count: 0, subtask_done_count: 0, recurrence: null,
  created_at: '2026-12-01T09:00:00.000Z', updated_at: '2026-12-01T09:00:00.000Z', ...more,
});

const PLACES = `(() => { const frame = ${SERVER}; const answer = (method, bare, full) => {
  const data = window.__deftTestData; const log = window.__deftWrites = window.__deftWrites || [];
  const body = method === 'POST' ? window.__deftLastPost : method === 'PATCH' ? window.__deftLastPatch : undefined;
  if (method !== 'GET') log.push({ method, bare, body, key: method === 'POST' ? window.__deftLastPostKey : undefined });
  const refused = data.refused && data.refused[method + ' ' + bare];
  if (refused) return refused;
  if (bare === '/api/projects') {
    const reply = () => data.failProjects
      ? { status: 500, body: { error: 'Projects unavailable', code: 'INTERNAL_ERROR' } }
      : { body: data.projects.filter((p) => !p.is_deleted && (!p.is_archived || full.includes('include_archived=true'))) };
    if (data.holdProjects) {
      return new Promise((resolve) => {
        window.__deftHeldProjects = window.__deftHeldProjects || [];
        window.__deftHeldProjects.push(() => resolve(reply()));
        window.__deftReleaseProjects = () => {
          data.holdProjects = false;
          const pending = (window.__deftHeldProjects || []).splice(0);
          pending.forEach((fn) => fn());
        };
      });
    }
    return reply();
  }
  if (bare === '/api/projects/recently-deleted') return { body: data.projects.filter((p) => p.is_deleted) };
  if (/^\\/api\\/task-templates\\/projects\\/[^/]+\\/tasks$/.test(bare) && method === 'GET') return { body: { tasks: [] } };
  if (bare === '/api/task-templates' && method === 'GET') {
    const list = data.templates || [];
    return { body: { templates: data.role === 'guest' ? list.filter((t) => t.source === 'bundled' || t.source === 'marketplace') : list } };
  }
  if (bare === '/api/tasks/labels' && method === 'GET') return { body: data.labels || [] };
  const applyTpl = /^\\/api\\/projects\\/([^/]+)\\/apply-template$/.exec(bare);
  if (applyTpl && method === 'POST') {
    const given = data.applyAnswers && data.applyAnswers.length ? data.applyAnswers.shift() : null;
    const reply = () => {
      if (given) return given;
      const tpl = (data.templates || []).find((t) => t.id === body?.template_id);
      const created = data.applyTasks || [];
      if (created.length) {
        data.projectTasks = data.projectTasks || {};
        data.projectTasks[applyTpl[1]] = [...(data.projectTasks[applyTpl[1]] || []), ...created];
      }
      if (data.applyLabels && data.applyLabels.length) data.labels = [...(data.labels || []), ...data.applyLabels];
      const count = tpl ? tpl.tasks.reduce((sum, item) => sum + 1 + (item.subtasks ? item.subtasks.length : 0), 0) : (created.length || 1);
      return { status: 201, body: { count, labels_not_added: data.labelsNotAdded || [] } };
    };
    if (data.holdApply) return new Promise((resolve) => { window.__deftReleaseApply = () => { window.__deftReleaseApply = null; resolve(reply()); }; });
    const out = reply();
    return data.slow ? new Promise((resolve) => setTimeout(() => resolve(out), data.slow)) : out;
  }
  const task = /^\\/api\\/projects\\/([^/]+)\\/tasks$/.exec(bare);
  if (task && method === 'GET' && data.projectTasks) return { body: data.projectTasks[task[1]] || [] };
  if (task && method === 'POST') {
    // One answer for each time the line is asked for, before the usual ones.
    const given = data.answers && data.answers[body.title] && data.answers[body.title].shift();
    if (given) return given;
    const answer = data.failTitles && data.failTitles.includes(body.title) ? { status: 500, body: { error: 'Failed to create task', code: 'INTERNAL_ERROR' } } : { status: 201, body: { id: 't' + log.length } };
    return data.slow ? new Promise((resolve) => setTimeout(() => resolve(answer), data.slow)) : answer;
  }
  const one = /^\\/api\\/projects\\/([^/]+?)(\\/restore)?$/.exec(bare);
  const row = one && data.projects.find((p) => p.id === one[1]);
  if (row && method === 'PATCH') { Object.assign(row, body); return { body: { ...row } }; }
  if (row && method === 'DELETE') { Object.assign(row, { is_deleted: true, deleted_at: new Date().toISOString() }); return { status: 204, body: null }; }
  if (row && one[2]) { row.is_deleted = false; return { body: { ...row } }; }
  if (bare === '/api/drives') return data.neverLists ? new Promise(() => {}) : { body: { drives: data.drives, notes_move_pending: false } };
  if (bare === '/api/drive-files/capabilities') return { body: { files_enabled: Boolean(data.home), max_file_bytes: 1 } };
  const home = data.home && /^\\/api\\/(documents|drive-files)\\/(favorites|recent)$/.exec(bare);
  // Once something is deleted these are never answered again: what goes, goes without them.
  if (home) return log.length ? new Promise(() => {}) : { body: { [home[1] === 'documents' ? 'documents' : 'files']: data.home[home[1]] } };
  const place = /^\\/api\\/drives\\/([^/]+)(\\/[a-z]+)?$/.exec(bare);
  if (place) {
    const it = data.drives.find((d) => d.id === place[1]);
    if (!it) return { status: 404, body: { error: 'Drive not found', code: 'NOT_FOUND' } };
    if (method === 'PATCH') { Object.assign(it, body); return { body: { drive: it } }; }
    if (method === 'DELETE') { data.drives = data.drives.filter((d) => d !== it); return { body: { success: true } }; }
    if (place[2] === '/tree') return { body: { folders: [], documents: [] } };
    if (place[2] === '/trash') return { body: { items: [] } };
    return { body: { drive: it } };
  }
  return frame(method, bare, full); };
  // An answer is a copy: what the server changes later does not change what the page holds.
  return async (method, bare, full) => { const found = await answer(method, bare, full); return found && typeof found === 'object' ? structuredClone(found) : found; }; })()`;

let css = '';
const scripts: Record<string, string> = {};
let browser: any;
before(async () => {
  css = await appStyles(['src/app/(app)/layout.tsx', 'src/app/(app)/tasks', 'src/app/(app)/drive', 'src/app/(app)/settings/projects', 'src/components']);
  [scripts.tasks, scripts.drive, scripts.recovery, scripts.home, scripts.favorites] = await Promise.all(
    ['../../test/mounted/tasks-and-elsewhere.tsx', '(app)/drive/[driveId]/page.tsx', '(app)/settings/projects/page.tsx', '(app)/drive/page.tsx', '(app)/drive/favorites/page.tsx'].map((page) => frameScript(page)));
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Options = { role?: string; phone?: boolean; dark?: boolean; data?: Record<string, unknown> };
async function open(t: any, screen: 'tasks' | 'drive' | 'recovery' | 'home' | 'favorites', at: string, { role = 'admin', phone = false, dark = false, data = {} }: Options = {}) {
  const session = await browser.newContext({ reducedMotion: 'reduce', viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: phone, isMobile: phone });
  t.after(() => session.close());
  await session.addInitScript('globalThis.__name = (value) => value;');
  const page = await session.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`)
    ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: dark ? 'dark' : 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate((given: any) => {
    const w = window as any;
    w.__deftTestData = given;
    w.__deftAccessToken = given.token;
    w.__deftTestUser = { role: given.role };
    w.__deftTestParams = { driveId: location.pathname.split('/')[2] };
  }, { spaces: SPACES, people: [...PEOPLE, { id: 'u-lead', name: 'Lea Lead', kind: 'human', avatar_url: null }], projects: PROJECTS, drives: DRIVES, role, token: TOKEN, ...data });
  await page.evaluate(`window.__deftApiOverride = ${PLACES}`);
  await page.addScriptTag({ content: scripts[screen] });
  await page.evaluate((token: string) => localStorage.setItem('deft-access-token', token), TOKEN);
  return { page, errors };
}
const writes = (page: any): Promise<any[]> => page.evaluate(() => ((window as any).__deftWrites ?? []).filter((w: any) => /^\/api\/(projects|drives)/.test(w.bare)));
const apiGets = (page: any, path: string): Promise<number> =>
  page.evaluate((p: string) => ((window as any).__deftApiCalls ?? []).filter((c: any) => c.method === 'GET' && c.path.split('?')[0] === p).length, path);
const dialog = (page: any, name: string | RegExp) => page.getByRole('dialog', { name });
const gone = (locator: any) => locator.waitFor({ state: 'detached' });
/** A window takes the focus a moment after it is drawn. What is filled in before that goes to its first field. */
const opened = (settings: any) => settings.getByLabel('Name').and(settings.page().locator(':focus')).waitFor();
const side = (page: any) => page.getByRole('button', { name: 'More for Harbor Fest' });
const lines = (count: number) => Array.from({ length: count }, (_, i) => `Line ${i + 1}`);

// ── Pasting tasks ───────────────────────────────────────────────
async function paste(page: any, text: string) {
  await page.getByRole('button', { name: 'Paste tasks' }).click();
  await page.getByLabel('Task titles, one on each line').fill(text);
}
test('sixty pasted lines are sixty tasks in the order of the list, and the window says so first', async (t) => {
  const { page, errors } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { slow: 5 } });
  await paste(page, lines(60).join('\n'));
  await dialog(page, 'Paste task titles').getByText('60 tasks', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Create 60' }).click();
  await page.getByRole('progressbar', { name: 'Creating tasks' }).waitFor();
  await page.getByText('60 tasks created').waitFor();
  assert.deepEqual((await writes(page)).map((w) => w.body.title), lines(60));
  await gone(dialog(page, 'Paste task titles'));
  assert.deepEqual(errors, []);
});
test('more than 200 lines: the window says how many are too many and creates nothing until they fit', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board');
  await paste(page, lines(212).join('\n'));
  await page.getByText('12 lines over the limit of 200 tasks.').waitFor();
  await page.getByLabel('Task titles, one on each line').fill(lines(201).join('\n'));
  await page.getByText('1 line over the limit of 200 tasks.').waitFor();
  const create = dialog(page, 'Paste task titles').getByRole('button', { name: /^Create/ });
  assert.equal(await create.isDisabled(), true);
  await page.getByLabel('Task titles, one on each line').fill(lines(200).join('\n'));
  assert.equal(await create.isDisabled(), false);
  assert.equal(await create.innerText(), 'Create 200');
  assert.deepEqual(await writes(page), []);
});
test('lines that fail stay in the box, and a second press makes only those', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { failTitles: ['Line 2', 'Line 4'] } });
  await paste(page, lines(5).join('\n'));
  await page.getByRole('button', { name: 'Create 5' }).click();
  await page.getByText('3 of 5 tasks created. Failed to create task. The remaining lines were not created. Press Create to try again.').waitFor();
  const text = page.getByLabel('Task titles, one on each line');
  assert.equal(await text.inputValue(), 'Line 2\nLine 4');
  await page.evaluate(() => { (window as any).__deftTestData.failTitles = []; });
  await page.getByRole('button', { name: 'Create 2' }).click();
  await gone(dialog(page, 'Paste task titles'));
  const sent = await writes(page);
  assert.deepEqual(sent.map((w) => w.body.title), [...lines(5), 'Line 2', 'Line 4']);
  assert.deepEqual([sent[5].key, sent[6].key], [sent[1].key, sent[3].key]);
});

const box = (page: any) => page.getByLabel('Task titles, one on each line');
const create = (page: any) => dialog(page, 'Paste task titles').getByRole('button', { name: /^Create/ });
const titlesSent = async (page: any) => (await writes(page)).map((w) => w.body.title);
const go = (page: any, to: string) => page.evaluate((at: string) => (window as any).__deftRouter.push(at), to);
const refusal = (status: number, error: string, headers = {}) => ({ status, body: { error, code: 'NO' }, headers });
const sentSoFar = (page: any, count: number) => page.waitForFunction((n: number) => ((window as any).__deftWrites ?? []).length >= n, count);

test('one pasted line is one task', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board');
  await paste(page, '  Call the printer \n\n');
  await dialog(page, 'Paste task titles').getByText('1 task', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Create 1', exact: true }).click();
  await page.getByText('1 task created', { exact: true }).waitFor();
  assert.deepEqual(await titlesSent(page), ['Call the printer']);
});
test('a short limit is waited out and the rest goes on by itself; a long one stops and says when', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { answers: { 'Line 2': [refusal(429, 'Too many requests.', { 'Retry-After': '2' })] } } });
  await paste(page, lines(3).join('\n'));
  await create(page).click();
  await dialog(page, 'Paste task titles').getByText(/^Too many requests\. Goes on in [12] s\.$/).waitFor();
  await page.getByText('3 tasks created').waitFor();
  const sent = await writes(page);
  assert.deepEqual(sent.map((w) => w.body.title), ['Line 1', 'Line 2', 'Line 2', 'Line 3']);
  assert.equal(sent[1].key, sent[2].key);
  await page.evaluate((answer: any) => { (window as any).__deftTestData.answers = { 'Line 2': [answer] }; }, refusal(429, 'Too many requests.', { 'Retry-After': '290' }));
  await paste(page, lines(3).join('\n'));
  await create(page).click();
  const said = dialog(page, 'Paste task titles').getByRole('alert');
  await said.waitFor();
  assert.equal(await said.innerText(), '1 of 3 tasks created. Too many requests. The remaining lines were not created. Try again in about 5 minutes.');
  assert.equal(await box(page).inputValue(), 'Line 2\nLine 3');
});
test('a refusal is said in the server’s words, and the lines after it are not sent', async (t) => {
  for (const answer of [refusal(403, 'Guests cannot add tasks to this project'), refusal(404, 'Project not found')]) {
    const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { answers: { 'Line 2': [answer] }, refused: answer.status === 404 ? { 'GET /api/projects/p1': answer } : {} } });
    await paste(page, lines(4).join('\n'));
    await create(page).click();
    const said = dialog(page, 'Paste task titles').getByRole('alert');
    await said.waitFor();
    assert.equal(await said.innerText(), `1 of 4 tasks created. ${answer.body.error}. The remaining lines were not created.`);
    assert.deepEqual(await titlesSent(page), ['Line 1', 'Line 2']);
    assert.equal(await box(page).inputValue(), 'Line 2\nLine 3\nLine 4');
  }
});
test('a line whose task was deleted since does not stop the lines after it', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { answers: {
    'Line 1': [refusal(500, 'Failed to create task'), refusal(404, 'The previously created resource is no longer available')], 'Line 2': [refusal(500, 'Failed to create task')],
  } } });
  await paste(page, lines(2).join('\n'));
  await create(page).click();
  await page.getByText('0 of 2 tasks created.', { exact: false }).waitFor();
  await create(page).click();
  await page.getByText('1 of 2 tasks created. The previously created resource is no longer available. The remaining line was not created. Press Create to try again.').waitFor();
  assert.equal(await box(page).inputValue(), 'Line 1');
  await create(page).click();
  await gone(dialog(page, 'Paste task titles'));
  const sent = await writes(page);
  assert.deepEqual(sent.map((w) => w.body.title), ['Line 1', 'Line 2', 'Line 1', 'Line 2', 'Line 1']);
  assert.equal(sent[0].key, sent[2].key);
  assert.notEqual(sent[2].key, sent[4].key);
});
test('leaving the page: the rest is still made, and a notice says how many were made and how many were not', async (t) => {
  const { page, errors } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { slow: 40, failTitles: ['Line 9'] } });
  await paste(page, lines(12).join('\n'));
  await create(page).click();
  await sentSoFar(page, 2);
  await go(page, '/drive');
  await page.getByRole('heading', { name: 'Another page' }).waitFor();
  await page.getByText('11 of 12 tasks created in Harbor Fest, 1 was not. Failed to create task. The remaining line is kept in the project’s Paste tasks window.').waitFor();
  assert.deepEqual(await titlesSent(page), lines(12));
  await go(page, '/tasks?project=p1&view=board');
  await page.getByRole('button', { name: 'Paste tasks' }).click();
  assert.equal(await box(page).inputValue(), 'Line 9');
  await page.evaluate(() => { Object.assign((window as any).__deftTestData, { failTitles: [], slow: 500 }); });
  await create(page).click();
  await sentSoFar(page, 13);
  await go(page, '/drive');
  await page.getByText('1 task created in Harbor Fest').waitFor();
  const sent = await writes(page);
  assert.equal(sent[12].key, sent[8].key);
  assert.deepEqual(errors, []);
});
test('another project’s window has its own lines, also while the first one’s are being made', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { slow: 60, failTitles: ['Line 1'] } });
  await paste(page, lines(8).join('\n'));
  await create(page).click();
  await sentSoFar(page, 2);
  await go(page, '/tasks?project=p2&view=board');
  await page.locator('h1').getByRole('button', { name: 'Print shop' }).waitFor();
  await gone(dialog(page, 'Paste task titles'));
  await page.getByRole('button', { name: 'Paste tasks' }).click();
  assert.equal(await box(page).inputValue(), '');
  await page.getByText('7 of 8 tasks created in Harbor Fest, 1 was not.', { exact: false }).waitFor();
  assert.equal(await box(page).inputValue(), '');
  assert.deepEqual([...new Set((await writes(page)).map((w) => w.bare))], ['/api/projects/p1/tasks']);
  await dialog(page, 'Paste task titles').getByRole('button', { name: 'Cancel' }).click();
  await go(page, '/tasks?project=p1&view=board');
  await page.locator('h1').getByRole('button', { name: 'Harbor Fest' }).waitFor();
  await page.getByRole('button', { name: 'Paste tasks' }).click();
  assert.equal(await box(page).inputValue(), 'Line 1');
});
test('after a sign-out or a change of account nothing more is sent, shown or loaded', async (t) => {
  for (const next of [null, `${part({ alg: 'none' })}.${part({ id: 'u-other', org_id: 'org-1', sid: 'other-session' })}.x`]) {
    const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { slow: 60 } });
    await paste(page, lines(10).join('\n'));
    await create(page).click();
    await sentSoFar(page, 2);
    const asked = await page.evaluate((token: string | null) => {
      const w = window as any;
      if (token) localStorage.setItem('deft-access-token', token); else { localStorage.removeItem('deft-access-token'); w.__deftSignOut(); }
      return { sent: w.__deftWrites.length, calls: w.__deftApiCalls.length };
    }, next);
    await page.waitForTimeout(500);
    assert.deepEqual(await page.evaluate(() => ({ sent: (window as any).__deftWrites.length, calls: (window as any).__deftApiCalls.length })), asked);
    assert.equal(await page.getByText(/tasks? created/).count(), 0);
  }
});
test('the key of a line goes when the line is taken out, edited, or the window is cancelled', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { failTitles: lines(4) } });
  await paste(page, lines(4).join('\n'));
  await create(page).click();
  const failed = () => dialog(page, 'Paste task titles').getByRole('alert').waitFor();
  await failed();
  await box(page).fill('Line 1\nLine 2 again\n\nLine 4');
  await box(page).fill('Line 1\nLine 2 again\nLine 3\nLine 4');
  await create(page).click();
  await failed();
  await page.waitForFunction(() => (window as any).__deftWrites.length === 8);
  const sent = await writes(page);
  assert.deepEqual([0, 1, 2, 3].map((i) => sent[i].key === sent[i + 4].key), [true, false, false, true]);
  // Escape only closes the window; Cancel also empties the box.
  await failed();
  await page.keyboard.press('Escape');
  await gone(dialog(page, 'Paste task titles'));
  await page.getByRole('button', { name: 'Paste tasks' }).click();
  assert.equal(await box(page).inputValue(), 'Line 1\nLine 3\nLine 4');
  await dialog(page, 'Paste task titles').getByRole('button', { name: 'Cancel' }).click();
  await paste(page, 'Line 1');
  await create(page).click();
  await sentSoFar(page, 9);
  assert.notEqual((await writes(page))[8].key, sent[0].key);
});

const coded = (status: number, code: string, error: string) => ({ status, body: { error, code } });
const failedWith = async (page: any) => { const said = dialog(page, 'Paste task titles').getByRole('alert'); await said.waitFor(); return said.innerText(); };
/** Whether the browser would ask before the tab is closed or loaded again. */
const asksBeforeLeaving = (page: any): Promise<boolean> => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
const ended = (page: any, name: string) => page.locator('h1').getByRole('button', { name }).waitFor();

test('a line whose key was used for something else gets a new one and the lines after it go on; a deleted project ends it', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { answers: { 'Line 2': [coded(409, 'IDEMPOTENCY_CONFLICT', 'This create request was already used with different input')] } } });
  await paste(page, lines(4).join('\n'));
  await create(page).click();
  assert.equal(await failedWith(page), '3 of 4 tasks created. This create request was already used with different input. The remaining line was not created. Press Create to try again.');
  assert.equal(await box(page).inputValue(), 'Line 2');
  await create(page).click();
  await gone(dialog(page, 'Paste task titles'));
  const sent = await writes(page);
  assert.deepEqual(sent.map((w) => w.body.title), [...lines(4), 'Line 2']);
  assert.notEqual(sent[1].key, sent[4].key);
  const deleted = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { answers: { 'Line 2': [coded(409, 'PROJECT_DELETED', 'This project has been deleted')] } } });
  await paste(deleted.page, lines(4).join('\n'));
  await create(deleted.page).click();
  assert.equal(await failedWith(deleted.page), '1 of 4 tasks created. This project has been deleted. The remaining lines were not created.');
  assert.deepEqual(await titlesSent(deleted.page), ['Line 1', 'Line 2']);
});
test('a paused workspace stops at the first line and says so', async (t) => {
  const paused = 'Nothing was changed: this workspace is paused. See the notice at the top of the page.';
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { answers: { 'Line 1': [coded(503, 'PAUSED', paused)] } } });
  await paste(page, lines(3).join('\n'));
  await create(page).click();
  assert.equal(await failedWith(page), `0 of 3 tasks created. ${paused} The remaining lines were not created.`);
  assert.deepEqual(await titlesSent(page), ['Line 1']);
  assert.equal(await box(page).inputValue(), lines(3).join('\n'));
});
test('a project that can no longer be opened ends it, without an offer to try again', async (t) => {
  for (const status of [401, 403]) {
    const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { answers: { 'Line 1': [refusal(404, 'Project not found')] }, refused: { 'GET /api/projects/p1': refusal(status, 'No') } } });
    await paste(page, lines(3).join('\n'));
    await create(page).click();
    assert.equal(await failedWith(page), '0 of 3 tasks created. Project not found. The remaining lines were not created.', String(status));
    assert.deepEqual(await titlesSent(page), ['Line 1']);
  }
});
test('the window of a project does not open again by itself when the person comes back', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { slow: 60, failTitles: ['Line 3'] } });
  await paste(page, lines(6).join('\n'));
  await create(page).click();
  await sentSoFar(page, 2);
  await go(page, '/tasks?project=p2&view=board');
  await ended(page, 'Print shop');
  await page.getByText('5 of 6 tasks created in Harbor Fest, 1 was not.', { exact: false }).waitFor();
  await go(page, '/tasks?project=p1&view=board');
  await ended(page, 'Harbor Fest');
  await page.waitForTimeout(200);
  assert.equal(await dialog(page, 'Paste task titles').count(), 0);
  await page.getByRole('button', { name: 'Paste tasks' }).click();
  assert.equal(await box(page).inputValue(), 'Line 3');
  // The same with nothing running: the window was open when the person left.
  await go(page, '/tasks?project=p2&view=board');
  await ended(page, 'Print shop');
  await go(page, '/tasks?project=p1&view=board');
  await ended(page, 'Harbor Fest');
  await page.waitForTimeout(200);
  assert.equal(await dialog(page, 'Paste task titles').count(), 0);
  await page.getByRole('button', { name: 'Paste tasks' }).click();
  assert.equal(await box(page).inputValue(), 'Line 3');
});
test('Save as template belongs to the project it was opened for: another project does not take it over', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board');
  await page.getByRole('button', { name: 'Project actions' }).click();
  await page.getByRole('menuitem', { name: 'Save as template' }).click();
  await dialog(page, /template/i).waitFor();
  await go(page, '/tasks?project=p2&view=board');
  await ended(page, 'Print shop');
  await gone(dialog(page, /template/i));
});
test('Templates opens on demand for members and admins, previews without writing, applies once on double press, refreshes tasks and labels and keeps filters', async (t) => {
  for (const role of ['member', 'admin']) {
    const label = { id: 'l-it', name: 'IT', color: '#94a3b8' };
    const created = [boardTask('t-onb', 1, 'Laptop', { priority: 'p1', labels: [label] })];
    const { page, errors } = await open(t, 'tasks', '/tasks?project=p1&view=board&priority=p1', {
      role,
      data: { templates: TEMPLATES, projectTasks: { p1: [] }, applyTasks: created, applyLabels: [label], holdApply: true },
    });
    const trigger = page.getByRole('button', { name: 'Templates', exact: true });
    await trigger.waitFor();
    assert.equal(await apiGets(page, '/api/task-templates'), 0, `${role}: no eager GET`);
    // Keyboard open, preview, and Escape without writes; focus returns to Templates.
    await trigger.focus();
    await page.keyboard.press('Enter');
    const modal = dialog(page, 'Apply a template');
    await modal.getByRole('button', { name: /^Onboarding/ }).click();
    await modal.getByLabel('Start date').fill('2027-01-30');
    await modal.getByText('3 tasks, due Jan 30, 2027').waitFor();
    await page.keyboard.press('Escape');
    await gone(modal);
    assert.equal(await trigger.evaluate((el: Element) => el === document.activeElement), true, `${role}: focus returns`);
    // Cancel after preview writes nothing either.
    await trigger.click();
    await modal.getByRole('button', { name: /^Onboarding/ }).click();
    await modal.getByRole('button', { name: 'Cancel' }).click();
    await gone(modal);
    assert.deepEqual(await writes(page), [], `${role}: preview and cancel do not write`);
    // Double press sends one keyed POST, closes, toasts once, refreshes tasks + labels and keeps filters.
    await trigger.click();
    await modal.getByRole('button', { name: /^Onboarding/ }).click();
    await modal.getByLabel('Start date').fill('2027-01-30');
    const tasksBefore = await apiGets(page, '/api/projects/p1/tasks');
    const labelsBefore = await apiGets(page, '/api/tasks/labels');
    await modal.getByRole('button', { name: 'Apply template' }).dblclick();
    await modal.getByRole('button', { name: 'Applying…' }).waitFor();
    await page.waitForFunction(() => typeof (window as any).__deftReleaseApply === 'function');
    await page.evaluate(() => (window as any).__deftReleaseApply());
    await gone(modal);
    await page.getByText('3 tasks created from “Onboarding”.').waitFor();
    assert.equal(await page.getByText(/created from “Onboarding”/).count(), 1, `${role}: toasts once`);
    await page.locator('[data-task-card="t-onb"]').first().waitFor();
    assert.ok(await apiGets(page, '/api/projects/p1/tasks') > tasksBefore, `${role}: refreshes tasks`);
    assert.ok(await apiGets(page, '/api/tasks/labels') > labelsBefore, `${role}: refreshes labels`);
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get('priority')), 'p1', `${role}: keeps filters`);
    const sent = await writes(page);
    assert.equal(sent.length, 1, `${role}: one POST on double press`);
    assert.equal(sent[0].bare, '/api/projects/p1/apply-template');
    assert.deepEqual(sent[0].body, { template_id: 'tpl-org', start_date: '2027-01-30' });
    assert.ok(sent[0].key, `${role}: keyed POST`);
    assert.deepEqual(errors, [], role);
  }
});
test('Templates honors guest permissions, compact phone touch menu, missing projects and My Tasks views', async (t) => {
  // Eligible guest (can_add_tasks: true) on desktop sees Templates (built-ins only) and no Project actions menu.
  const desktopGuest = await open(t, 'tasks', '/tasks?project=p1&view=board', { role: 'guest', data: { templates: TEMPLATES } });
  await desktopGuest.page.getByRole('button', { name: 'Templates', exact: true }).click();
  const desktopModal = dialog(desktopGuest.page, 'Apply a template');
  await desktopModal.getByRole('button', { name: /^Campaign/ }).waitFor();
  assert.equal(await desktopModal.getByRole('button', { name: /^Onboarding/ }).count(), 0);
  await desktopModal.getByRole('button', { name: 'Cancel' }).click();
  await gone(desktopModal);
  assert.equal(await desktopGuest.page.getByRole('button', { name: 'Project actions' }).count(), 0);

  // Eligible guest on phone uses compact Project actions (Import CSV + Apply a template, no Save), dialog fits 390px.
  const phoneGuest = await open(t, 'tasks', '/tasks?project=p1&view=board', { role: 'guest', phone: true, data: { templates: TEMPLATES } });
  await phoneGuest.page.getByRole('button', { name: 'Project actions' }).waitFor();
  assert.equal(await phoneGuest.page.getByRole('button', { name: 'Import CSV' }).count(), 0);
  assert.equal(await phoneGuest.page.getByRole('button', { name: 'Templates', exact: true }).filter({ visible: true }).count(), 0);
  await phoneGuest.page.getByRole('button', { name: 'Project actions' }).tap();
  const guestMenu = phoneGuest.page.getByRole('menu', { name: 'Project actions' });
  await guestMenu.waitFor();
  assert.deepEqual(await guestMenu.getByRole('menuitem').allTextContents(), ['Import CSV', 'Apply a template']);
  await guestMenu.getByRole('menuitem', { name: 'Apply a template' }).tap();
  await gone(dialog(phoneGuest.page, 'Project actions'));
  const phoneModal = dialog(phoneGuest.page, 'Apply a template');
  await phoneModal.getByRole('button', { name: /^Campaign/ }).waitFor();
  const at = await phoneModal.boundingBox();
  assert.ok(at.x >= 0 && at.x + at.width <= 390 && at.y >= 0 && at.y + at.height <= 844, JSON.stringify(at));
  assert.ok(await phoneGuest.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await phoneModal.getByRole('button', { name: /^Campaign/ }).tap();
  await phoneModal.getByRole('button', { name: 'Apply template' }).tap();
  await gone(phoneModal);
  await phoneGuest.page.getByText('1 task created from “Campaign”.').waitFor();
  assert.deepEqual(phoneGuest.errors, []);

  // Member on phone sees Import CSV, Apply a template, Save as template in order.
  const phoneMember = await open(t, 'tasks', '/tasks?project=p1&view=board', { role: 'member', phone: true, data: { templates: TEMPLATES } });
  await phoneMember.page.getByRole('button', { name: 'Project actions' }).tap();
  const memberMenu = phoneMember.page.getByRole('menu', { name: 'Project actions' });
  await memberMenu.waitFor();
  assert.deepEqual(await memberMenu.getByRole('menuitem').allTextContents(), ['Import CSV', 'Apply a template', 'Save as template']);

  // Ineligible guest (can_add_tasks: false or omitted) has no Templates or Project actions on desktop or phone.
  for (const [label, canAdd, phone] of [['false desktop', false, false], ['omitted desktop', undefined, false], ['false phone', false, true]] as const) {
    const noAdd = await open(t, 'tasks', '/tasks?project=p1&view=board', {
      role: 'guest', phone, data: { templates: TEMPLATES, projects: [project('p1', 'Harbor Fest', { can_add_tasks: canAdd })] },
    });
    await ended(noAdd.page, 'Harbor Fest');
    assert.equal(await noAdd.page.getByRole('button', { name: 'Templates', exact: true }).filter({ visible: true }).count(), 0, label);
    assert.equal(await noAdd.page.getByRole('button', { name: 'Project actions' }).count(), 0, label);
  }

  // Missing project, My Tasks and person views never offer Templates or eagerly fetch them.
  for (const atUrl of ['/tasks?project=gone', '/tasks?view=my', '/tasks?view=my&person=u-lead']) {
    const other = await open(t, 'tasks', atUrl, { role: 'admin', data: { templates: TEMPLATES } });
    if (atUrl.includes('gone')) await other.page.getByText('This project or task is not here').waitFor();
    else await other.page.getByRole('heading', { level: 1, name: atUrl.includes('person=') ? /tasks$/i : 'My Tasks' }).waitFor();
    assert.equal(await other.page.getByRole('button', { name: 'Templates', exact: true }).count(), 0, atUrl);
    assert.equal(await other.page.getByRole('button', { name: 'Project actions' }).count(), 0, atUrl);
    assert.equal(await apiGets(other.page, '/api/task-templates'), 0, atUrl);
  }
});
test('Apply a template resets on project switch or permission loss and suppresses delayed completion after unmount', async (t) => {
  // Project switch closes picker and does not reopen when returning.
  const { page, errors } = await open(t, 'tasks', '/tasks?project=p1&view=board', {
    role: 'member', data: { templates: TEMPLATES },
  });
  await page.getByRole('button', { name: 'Templates', exact: true }).click();
  await dialog(page, 'Apply a template').waitFor();
  await go(page, '/tasks?project=p2&view=board');
  await ended(page, 'Print shop');
  await gone(dialog(page, 'Apply a template'));
  await go(page, '/tasks?project=p1&view=board');
  await ended(page, 'Harbor Fest');
  await page.waitForTimeout(150);
  assert.equal(await dialog(page, 'Apply a template').count(), 0);

  // Demotion from explicit can_add_tasks: true to false with a delayed project reload closes Apply immediately
  // and blocks reopening while stale, then stays blocked once false arrives.
  await page.getByRole('button', { name: 'Templates', exact: true }).click();
  await dialog(page, 'Apply a template').waitFor();
  await page.evaluate(() => {
    const w = window as any;
    w.__deftTestData.holdProjects = true;
    w.__deftTestData.projects = w.__deftTestData.projects.map((p: any) => (p.id === 'p1' ? { ...p, can_add_tasks: false } : p));
    w.__deftChangeUser({ role: 'guest' });
  });
  await gone(dialog(page, 'Apply a template'));
  await page.waitForFunction(() => ((window as any).__deftHeldProjects?.length ?? 0) > 0);
  assert.equal(await page.getByRole('button', { name: 'Templates', exact: true }).count(), 0, 'cannot reopen Apply while stale');
  assert.equal(await page.getByRole('button', { name: 'Project actions' }).count(), 0);
  await page.evaluate(() => (window as any).__deftReleaseProjects());
  await page.waitForTimeout(150);
  assert.equal(await page.getByRole('button', { name: 'Templates', exact: true }).count(), 0);
  assert.equal(await dialog(page, 'Apply a template').count(), 0);

  // Re-promoted member: Apply stays closed; an already-open Save as template dialog closes immediately on demotion,
  // and a failed project reload after demotion never leaves stale member can_add_tasks: true usable.
  await page.evaluate(() => {
    const w = window as any;
    w.__deftTestData.projects = w.__deftTestData.projects.map((p: any) => (p.id === 'p1' ? { ...p, can_add_tasks: true } : p));
    w.__deftChangeUser({ role: 'member' });
  });
  await page.getByRole('button', { name: 'Templates', exact: true }).waitFor();
  assert.equal(await dialog(page, 'Apply a template').count(), 0);
  await page.getByRole('button', { name: 'Project actions' }).click();
  await page.getByRole('menuitem', { name: 'Save as template' }).click();
  await dialog(page, 'Save as template').waitFor();
  await page.evaluate(() => {
    const w = window as any;
    w.__deftTestData.failProjects = true;
    w.__deftChangeUser({ role: 'guest' });
  });
  await gone(dialog(page, 'Save as template'));
  await page.waitForTimeout(150);
  assert.equal(await page.getByRole('button', { name: 'Templates', exact: true }).count(), 0, 'failed reload stays blocked');
  assert.equal(await page.getByRole('button', { name: 'Project actions' }).count(), 0);
  await page.evaluate(() => {
    const w = window as any;
    w.__deftTestData.failProjects = false;
    w.__deftChangeUser({ role: 'member' });
  });
  await page.getByRole('button', { name: 'Templates', exact: true }).waitFor();
  assert.equal(await dialog(page, 'Save as template').count(), 0);

  // Delayed response resolving after navigation away suppresses toast and post-apply refresh.
  const nav = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { templates: TEMPLATES, holdApply: true } });
  await nav.page.getByRole('button', { name: 'Templates', exact: true }).click();
  const modal = dialog(nav.page, 'Apply a template');
  await modal.getByRole('button', { name: /^Onboarding/ }).click();
  await modal.getByLabel('Start date').fill('2027-01-30');
  await modal.getByRole('button', { name: 'Apply template' }).click();
  await nav.page.waitForFunction(() => typeof (window as any).__deftReleaseApply === 'function');
  await go(nav.page, '/drive');
  await nav.page.getByRole('heading', { name: 'Another page' }).waitFor();
  const tasksBefore = await apiGets(nav.page, '/api/projects/p1/tasks');
  const labelsBefore = await apiGets(nav.page, '/api/tasks/labels');
  await nav.page.evaluate(() => (window as any).__deftReleaseApply());
  await nav.page.waitForTimeout(200);
  assert.equal(await nav.page.getByText(/created from/).count(), 0);
  assert.equal(await apiGets(nav.page, '/api/projects/p1/tasks'), tasksBefore);
  assert.equal(await apiGets(nav.page, '/api/tasks/labels'), labelsBefore);
  assert.deepEqual(errors, []);
  assert.deepEqual(nav.errors, []);
});
test('guest Quick Create and Import CSV drafts stay open during a permission refresh while Apply waits for fresh permissions', async (t) => {
  const { page, errors } = await open(t, 'tasks', '/tasks?project=p1&view=board', {
    role: 'guest', data: { templates: TEMPLATES },
  });
  const templatesBtn = page.getByRole('button', { name: 'Templates', exact: true });
  await templatesBtn.waitFor();

  // Quick Create draft stays mounted and intact while forgetBoards() reloads projects.
  await page.getByRole('button', { name: 'New task' }).click();
  const quickCreate = dialog(page, 'New task');
  await quickCreate.getByLabel('Task title').fill('Order stage banners');
  assert.equal(await templatesBtn.count(), 1);
  await page.evaluate(() => {
    const w = window as any;
    w.__deftTestData.holdProjects = true;
    w.__deftBoards.forgetBoards();
  });
  await page.waitForFunction(() => ((window as any).__deftHeldProjects?.length ?? 0) > 0);
  assert.equal(await templatesBtn.count(), 0, 'Apply blocked while permissions refresh');
  assert.equal(await quickCreate.count(), 1, 'Quick Create stays mounted');
  assert.equal(await quickCreate.getByLabel('Task title').inputValue(), 'Order stage banners');
  await page.evaluate(() => (window as any).__deftReleaseProjects());
  await templatesBtn.waitFor();
  assert.equal(await quickCreate.getByLabel('Task title').inputValue(), 'Order stage banners');
  await quickCreate.getByRole('button', { name: 'Cancel' }).click();
  await gone(quickCreate);

  // Import CSV dialog keeps its chosen project and file draft intact while forgetBoards() reloads projects.
  await page.getByRole('button', { name: 'Import CSV' }).click();
  const importModal = dialog(page, 'Import tasks from CSV');
  await importModal.getByLabel('Add the tasks to').selectOption('p2');
  await importModal.locator('input[type="file"]').setInputFiles({
    name: 'harbor.csv', mimeType: 'text/csv', buffer: Buffer.from('Title\nCheck permits\n'),
  });
  await importModal.getByText('harbor.csv').waitFor();
  assert.equal(await templatesBtn.count(), 1);
  await page.evaluate(() => {
    const w = window as any;
    w.__deftTestData.holdProjects = true;
    w.__deftBoards.forgetBoards();
  });
  await page.waitForFunction(() => ((window as any).__deftHeldProjects?.length ?? 0) > 0);
  assert.equal(await templatesBtn.count(), 0, 'Apply blocked while permissions refresh');
  assert.equal(await importModal.count(), 1, 'Import CSV stays mounted');
  assert.equal(await importModal.getByLabel('Add the tasks to').inputValue(), 'p2');
  assert.equal(await importModal.getByText('harbor.csv').count(), 1);
  assert.equal(await importModal.getByRole('button', { name: 'Continue' }).isEnabled(), true);
  await page.evaluate(() => (window as any).__deftReleaseProjects());
  await templatesBtn.waitFor();
  assert.equal(await importModal.getByLabel('Add the tasks to').inputValue(), 'p2');
  assert.equal(await importModal.getByText('harbor.csv').count(), 1);
  assert.deepEqual(errors, []);
});
test('a paused workspace permits browsing templates, keeps selection and date on 503 PAUSED and retries manually with the same key', async (t) => {
  const paused = 'Nothing was changed: this workspace is paused. See the notice at the top of the page.';
  const { page, errors } = await open(t, 'tasks', '/tasks?project=p1&view=board', {
    data: { templates: TEMPLATES, applyAnswers: [coded(503, 'PAUSED', paused)] },
  });
  await page.getByRole('button', { name: 'Templates', exact: true }).click();
  const modal = dialog(page, 'Apply a template');
  const onboarding = modal.getByRole('button', { name: /^Onboarding/ });
  await onboarding.click();
  await modal.getByLabel('Start date').fill('2027-01-30');
  await modal.getByText('3 tasks, due Jan 30, 2027').waitFor();
  await modal.getByRole('button', { name: 'Apply template' }).click();
  await modal.getByRole('alert').getByText(paused).waitFor();
  assert.equal(await onboarding.getAttribute('aria-pressed'), 'true');
  assert.equal(await modal.getByLabel('Start date').inputValue(), '2027-01-30');
  await page.waitForTimeout(250);
  assert.equal((await writes(page)).length, 1, 'waits for manual retry');
  await modal.getByRole('button', { name: 'Apply template' }).click();
  await gone(modal);
  await page.getByText('3 tasks created from “Onboarding”.').waitFor();
  const sent = await writes(page);
  assert.equal(sent.length, 2);
  assert.ok(sent[0].key);
  assert.equal(sent[1].key, sent[0].key);
  assert.deepEqual(sent[1].body, { template_id: 'tpl-org', start_date: '2027-01-30' });
  assert.deepEqual(errors, []);
});
test('while lines are being made the window closes and opens again, and the work goes on', async (t) => {
  const { page, errors } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { slow: 150, failTitles: ['Line 20'] } });
  const pasting = dialog(page, 'Paste task titles');
  await paste(page, lines(20).join('\n'));
  await pasting.getByRole('button', { name: 'Cancel' }).waitFor();
  await create(page).click();
  for (const close of [
    () => page.keyboard.press('Escape'),
    () => page.mouse.click(5, 5),
    () => pasting.getByRole('button', { name: 'Close' }).click(),
  ]) {
    await pasting.getByRole('progressbar', { name: 'Creating tasks' }).waitFor();
    assert.equal(await pasting.getByRole('button', { name: 'Cancel' }).count(), 0);
    await close();
    await gone(pasting);
    await page.getByRole('button', { name: 'Paste tasks' }).click();
  }
  await pasting.getByRole('progressbar', { name: 'Creating tasks' }).waitFor();
  assert.equal(await box(page).inputValue(), lines(20).join('\n'));
  await page.keyboard.press('Escape');
  await page.getByText('19 of 20 tasks created in Harbor Fest, 1 was not. Failed to create task. The remaining line is kept in the project’s Paste tasks window.').waitFor();
  assert.equal(await pasting.count(), 0);
  assert.deepEqual(await titlesSent(page), lines(20));
  await page.getByRole('button', { name: 'Paste tasks' }).click();
  assert.equal(await box(page).inputValue(), 'Line 20');
  await pasting.getByRole('button', { name: 'Cancel' }).waitFor();
  assert.deepEqual(errors, []);
});
test('closing or loading the tab again asks first while lines are being made, and only then', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { slow: 80 } });
  await paste(page, lines(6).join('\n'));
  assert.equal(await asksBeforeLeaving(page), false, 'before');
  await create(page).click();
  await sentSoFar(page, 2);
  assert.equal(await asksBeforeLeaving(page), true, 'while they are made');
  await go(page, '/drive');
  await page.getByRole('heading', { name: 'Another page' }).waitFor();
  assert.equal(await asksBeforeLeaving(page), true, 'on another page too');
  await page.getByText('6 tasks created in Harbor Fest').waitFor();
  assert.equal(await asksBeforeLeaving(page), false, 'after');
  await go(page, '/tasks?project=p1&view=board');
  await page.evaluate(() => { (window as any).__deftTestData.failTitles = ['Line 2']; });
  await paste(page, lines(2).join('\n'));
  await create(page).click();
  await failedWith(page);
  assert.equal(await asksBeforeLeaving(page), false, 'after one that failed');
  await page.evaluate(() => { (window as any).__deftTestData.slow = 400; });
  await create(page).click();
  await sentSoFar(page, 9);
  assert.equal(await asksBeforeLeaving(page), true);
  await page.evaluate(() => { localStorage.removeItem('deft-access-token'); (window as any).__deftSignOut(); });
  assert.equal(await asksBeforeLeaving(page), false, 'after a sign-out');
});
test('a session that is renewed while lines are being made goes on to the end', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { slow: 60 } });
  await paste(page, lines(8).join('\n'));
  await create(page).click();
  await sentSoFar(page, 2);
  await page.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); (window as any).__deftAccessToken = token; },
    `${part({ alg: 'none' })}.${part({ id: 'u-priya', org_id: 'org-1', sid: 'mounted-session', iat: 2 })}.y`);
  await page.getByText('8 tasks created', { exact: true }).waitFor();
  await gone(dialog(page, 'Paste task titles'));
  assert.deepEqual(await titlesSent(page), lines(8));
});

// ── A project ───────────────────────────────────────────────────
test('a project is renamed from the menu at its name; the page and the side menu follow', async (t) => {
  const { page, errors } = await open(t, 'tasks', '/tasks?project=p1&view=board');
  await page.locator('h1').getByRole('button', { name: 'Harbor Fest' }).click();
  await page.getByRole('button', { name: 'Project settings' }).click();
  const settings = dialog(page, 'Project settings');
  await settings.getByLabel('Name').fill('Harbor Festival');
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await gone(settings);
  await page.locator('h1').getByRole('button', { name: 'Harbor Festival' }).waitFor();
  await page.getByRole('button', { name: 'More for Harbor Festival' }).waitFor();
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.bare, w.body]), [['PATCH', '/api/projects/p1', { name: 'Harbor Festival' }]], 'only what was changed is sent');
  assert.deepEqual(await page.evaluate(() => (window as any).__deftLastExpected), { name: 'Harbor Fest' }, 'with what stood there');
  assert.deepEqual(errors, []);
});
test('the side menu opens the settings; archiving asks first, says what happens, and the open project leaves', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board');
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  await dialog(page, 'Project settings').getByRole('button', { name: /^Archive project/ }).click();
  const question = dialog(page, 'Archive “Harbor Fest”?');
  assert.match(await question.innerText(), /tasks are kept.*any time/s);
  assert.deepEqual(await writes(page), []);
  await question.getByRole('button', { name: 'Archive project' }).click();
  await page.locator('h1').getByRole('button', { name: 'Print shop' }).waitFor();
  assert.equal(await side(page).count(), 0);
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.body]), [['PATCH', { is_archived: true }]]);
});
test('with the only project archived, the empty page still leads to it', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { projects: [PROJECTS[0]] } });
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  await dialog(page, 'Project settings').getByRole('button', { name: /^Archive project/ }).click();
  await dialog(page, 'Archive “Harbor Fest”?').getByRole('button', { name: 'Archive project' }).click();
  await page.getByText('Create a project to start tracking work').waitFor();
  await page.getByRole('button', { name: 'Archived and deleted projects' }).click();
  await page.waitForURL((url: URL) => url.pathname === '/settings/projects');
});
test('deleting a project says that its tasks go with it and for how long it can be restored', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p2&view=board');
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  await dialog(page, 'Project settings').getByRole('button', { name: /^Delete project/ }).click();
  const question = dialog(page, 'Delete “Harbor Fest”?');
  assert.match(await question.innerText(), /tasks.*7 days/s);
  await question.getByRole('button', { name: 'Delete project' }).dblclick();
  await gone(side(page));
  await page.locator('h1').getByRole('button', { name: 'Print shop' }).waitFor();
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.bare]), [['DELETE', '/api/projects/p1']], 'once');
});
test('a member who does not lead it changes the details only; a guest has no settings', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { role: 'member' });
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  const settings = dialog(page, 'Project settings');
  await settings.getByText('Lea Lead').waitFor();
  assert.equal(await settings.getByRole('combobox').count(), 0, 'the lead is shown, not offered');
  assert.equal(await settings.getByRole('button', { name: /^(Archive|Delete) project/ }).count(), 0);
  const guest = await open(t, 'tasks', '/tasks?project=p1&view=board', { role: 'guest' });
  await guest.page.locator('h1').getByRole('button', { name: 'Harbor Fest' }).click();
  await guest.page.getByRole('dialog', { name: 'Choose a project' }).waitFor();
  assert.equal(await guest.page.getByRole('button', { name: 'Project settings' }).count(), 0);
  assert.equal(await side(guest.page).count(), 0);
});
test('a refusal is shown in the window and nothing is lost', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { refused: { 'PATCH /api/projects/p1': { status: 409, body: { error: 'The project lead changed meanwhile; reload and try again', code: 'CONFLICT' } } } } });
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  const settings = dialog(page, 'Project settings');
  await settings.getByRole('combobox').selectOption({ label: 'Priya Shah' });
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await settings.getByRole('alert').getByText('The project lead changed meanwhile').waitFor();
});
test('a description somebody else changed meanwhile is shown, and written over only by a second save', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data: { refused: { 'PATCH /api/projects/p1': { status: 409,
    body: { error: 'This was changed by someone else meanwhile', code: 'FIELD_CHANGED', current: { description: 'Stalls open at nine.' } } } } } });
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  const settings = dialog(page, 'Project settings');
  await opened(settings);
  await settings.getByLabel(/^Description/).fill('Stalls open at ten.');
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await settings.getByRole('alert').getByText('The description is now: Stalls open at nine.').waitFor();
  assert.equal(await settings.getByLabel(/^Description/).inputValue(), 'Stalls open at ten.', 'what was typed stays');
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await page.waitForFunction(() => (window as any).__deftWrites.filter((w: any) => w.bare === '/api/projects/p1').length === 2);
  assert.deepEqual((await writes(page)).map((w) => w.body), [{ description: 'Stalls open at ten.' }, { description: 'Stalls open at ten.' }]);
  assert.deepEqual(await page.evaluate(() => (window as any).__deftLastExpected), { description: 'Stalls open at nine.' }, 'the second save has seen it');
});
test('archived and deleted projects are found and restored in one place', async (t) => {
  const deleted = project('p4', 'Shop front', { is_deleted: true, deleted_at: new Date(Date.now() - 2 * 86_400_000).toISOString() });
  const { page } = await open(t, 'recovery', '/settings/projects', { data: { projects: [...PROJECTS, deleted] } });
  await page.getByRole('button', { name: 'Restore Old site' }).click();
  await gone(page.getByRole('button', { name: 'Restore Old site' }));
  await page.getByText(/5 days left/).waitFor();
  await page.getByRole('button', { name: 'Restore Shop front' }).click();
  await gone(page.getByRole('button', { name: 'Restore Shop front' }));
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.bare, w.body]), [['PATCH', '/api/projects/p3', { is_archived: false }], ['POST', '/api/projects/p4/restore', {}]]);
  const member = await open(t, 'recovery', '/settings/projects', { role: 'member', data: { projects: [...PROJECTS, deleted] } });
  await member.page.getByText('Shop front').waitFor();
  assert.equal(await member.page.getByRole('button', { name: /^Restore/ }).count(), 0, 'only who may restore is offered it');
  const guest = await open(t, 'recovery', '/settings/projects', { role: 'guest', data: { projects: [...PROJECTS, deleted] } });
  await guest.page.getByText('Guests can’t restore projects').waitFor();
  assert.equal(await guest.page.getByText('Shop front').count(), 0);
});
test('a member who leads a project chooses its lead, archives it, and finds the way to restore it', async (t) => {
  const led = PROJECTS.map((row) => ({ ...row, lead_id: 'u-priya' }));
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { role: 'member', data: { projects: led } });
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  const settings = dialog(page, 'Project settings');
  await settings.getByText('unless they are a guest').waitFor();
  await settings.getByRole('combobox').locator('option', { hasText: 'Lea Lead' }).waitFor({ state: 'attached' });
  assert.equal(await settings.getByRole('combobox').inputValue(), 'u-priya');
  await settings.getByRole('button', { name: /^Archive project/ }).click();
  await dialog(page, 'Archive “Harbor Fest”?').getByRole('button', { name: 'Archive project' }).click();
  await gone(side(page));
  const recovery = await open(t, 'recovery', '/settings/projects', { role: 'member', data: { projects: led } });
  await recovery.page.getByRole('link', { name: 'Project recovery' }).waitFor();
  await recovery.page.getByRole('button', { name: 'Restore Old site' }).click();
  await gone(recovery.page.getByRole('button', { name: 'Restore Old site' }));
  const guest = await open(t, 'recovery', '/settings/projects', { role: 'guest' });
  await guest.page.getByText('Guests can’t restore projects').waitFor();
  assert.equal(await guest.page.getByRole('link', { name: 'Project recovery' }).count(), 0);
});
test('a lead who left the workspace stays the lead until someone chooses another', async (t) => {
  const data = { projects: [project('p1', 'Harbor Fest', { lead_id: 'u-left' })] };
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { data });
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  const settings = dialog(page, 'Project settings');
  await settings.getByRole('combobox').locator('option', { hasText: 'Lea Lead' }).waitFor({ state: 'attached' });
  assert.equal(await settings.getByRole('combobox').locator('option:checked').innerText(), 'Current lead');
  await settings.getByLabel('Name').fill('Harbor Festival');
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await gone(settings);
  assert.deepEqual((await writes(page)).map((w) => w.body), [{ name: 'Harbor Festival' }]);
  const member = await open(t, 'tasks', '/tasks?project=p1&view=board', { role: 'member', data });
  await side(member.page).click();
  await member.page.getByRole('menuitem', { name: 'Project settings' }).click();
  await dialog(member.page, 'Project settings').getByText('Someone not in this list').waitFor();
});
test('when the people cannot be loaded the window says so, tries again, and the rest of it works', async (t) => {
  for (const role of ['admin', 'member']) {
    const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { role, data: { fail: { '/api/members': 500 } } });
    await side(page).click();
    await page.getByRole('menuitem', { name: 'Project settings' }).click();
    const settings = dialog(page, 'Project settings');
    await settings.getByText('Could not load the list of people.').waitFor();
    assert.equal(await settings.getByText('Loading...').count(), 0);
    await settings.getByLabel('Name').fill('Harbor Festival');
    assert.equal(await settings.getByRole('button', { name: 'Save changes' }).isEnabled(), true);
    await page.evaluate(() => { (window as any).__deftTestData.fail = {}; });
    await settings.getByRole('button', { name: 'Try again' }).click();
    await gone(settings.getByText('Could not load the list of people.'));
    if (role === 'admin') assert.equal(await settings.getByRole('combobox').isEnabled(), true);
    else await settings.getByText('Lea Lead').waitFor();
  }
});
test('spaces added at the ends of a name or a description are not a change', async (t) => {
  const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board');
  await side(page).click();
  await page.getByRole('menuitem', { name: 'Project settings' }).click();
  const settings = dialog(page, 'Project settings');
  await settings.getByLabel('Name').fill('Harbor Fest  ');
  await settings.getByLabel(/^Description/).fill('  \n');
  assert.equal(await settings.getByRole('button', { name: 'Save changes' }).isDisabled(), true);
  await settings.getByLabel(/^Description/).fill('On the pier');
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await gone(settings);
  assert.deepEqual((await writes(page)).map((w) => w.body), [{ description: 'On the pier' }]);
  const place = await open(t, 'drive', '/drive/d1');
  await place.page.getByRole('button', { name: 'Drive settings' }).click();
  await dialog(place.page, 'Drive settings').getByLabel('Name').fill(' Plans ');
  assert.equal(await dialog(place.page, 'Drive settings').getByRole('button', { name: 'Save changes' }).isDisabled(), true);
});

// ── A drive ─────────────────────────────────────────────────────
test('a drive is renamed from its page; the page and the side menu follow', async (t) => {
  const { page, errors } = await open(t, 'drive', '/drive/d1');
  await page.getByRole('button', { name: 'Drive settings' }).click();
  const settings = dialog(page, 'Drive settings');
  await settings.getByLabel('Name').fill('Festival plans');
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await gone(settings);
  await page.locator('h1', { hasText: 'Festival plans' }).waitFor();
  await page.getByRole('button', { name: 'More for Festival plans' }).waitFor();
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.bare, w.body]), [['PATCH', '/api/drives/d1', { name: 'Festival plans' }]]);
  assert.deepEqual(errors, []);
});
test('deleting a drive from the side menu says it cannot be taken back, asks once, and leaves its page', async (t) => {
  const { page } = await open(t, 'drive', '/drive/d1');
  await page.getByRole('button', { name: 'More for Plans' }).click();
  await page.getByRole('menuitem', { name: 'Drive settings' }).click();
  await dialog(page, 'Drive settings').getByRole('button', { name: /^Delete drive/ }).click();
  const question = dialog(page, 'Delete “Plans”?');
  assert.match(await question.innerText(), /everything in it.*cannot be taken back/s);
  assert.deepEqual(await writes(page), []);
  await question.getByRole('button', { name: 'Delete drive' }).dblclick();
  await page.waitForURL((url: URL) => url.pathname === '/drive');
  await gone(page.getByRole('button', { name: 'More for Plans' }));
  assert.deepEqual((await writes(page)).map((w) => [w.method, w.bare]), [['DELETE', '/api/drives/d1']]);
});
test('My drive and the company drive say what they do not allow; who does not manage a drive has no settings', async (t) => {
  const { page } = await open(t, 'drive', '/drive/d-org');
  await page.getByRole('button', { name: 'More for My drive' }).click();
  await page.getByRole('menuitem', { name: 'Drive settings' }).click();
  await dialog(page, 'Drive settings').getByText('My drive holds your own documents. It keeps its name and can’t be deleted.').waitFor();
  assert.equal(await dialog(page, 'Drive settings').getByRole('textbox').count(), 0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Drive settings' }).click();
  await dialog(page, 'Drive settings').getByText('This drive belongs to the whole workspace, so it can’t be deleted.').waitFor();
  assert.equal(await dialog(page, 'Drive settings').getByLabel('Name').inputValue(), 'Company');
  assert.equal(await dialog(page, 'Drive settings').getByRole('button', { name: /^Delete drive/ }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'More for Read only' }).count(), 0);
  const reader = await open(t, 'drive', '/drive/d-read');
  await reader.page.locator('h1', { hasText: 'Read only' }).waitFor();
  assert.equal(await reader.page.getByRole('button', { name: 'Drive settings' }).count(), 0);
});
test('on a phone the windows fit, in light and dark, and the keyboard goes back where it was', async (t) => {
  for (const dark of [false, true]) {
    const { page } = await open(t, 'drive', '/drive/d1', { phone: true, dark });
    const opener = page.getByRole('button', { name: 'Drive settings' });
    const at = await opener.boundingBox();
    assert.ok(at.width >= 44 && at.height >= 44, `${at.width} by ${at.height}`);
    await opener.click();
    const box = await dialog(page, 'Drive settings').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y + box.height <= 844);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.keyboard.press('Escape');
    await gone(dialog(page, 'Drive settings'));
    assert.equal(await opener.evaluate((el: Element) => el === document.activeElement), true);
  }
});
test('a refusal stays readable in the drive’s window until it is closed; then the lists are read again', async (t) => {
  const full = 'Only people with full access can rename or delete this drive.';
  const left = 'This drive is no longer there, or you can no longer open it.';
  for (const [from, what, status, text] of [['page', 'save', 404, left], ['page', 'delete', 403, full], ['menu', 'save', 403, full], ['menu', 'delete', 404, left]] as const) {
    const name = `${from} ${what} ${status}`;
    const { page, errors } = await open(t, 'drive', '/drive/d1');
    if (from === 'page') await page.getByRole('button', { name: 'Drive settings' }).click();
    else {
      await page.getByRole('button', { name: 'More for Plans' }).click();
      await page.getByRole('menuitem', { name: 'Drive settings' }).click();
    }
    const settings = dialog(page, 'Drive settings');
    await settings.getByLabel('Name').fill('Festival plans');
    // Someone else took the access away, or deleted the drive, since the page was read.
    await page.evaluate(({ status, method }: any) => {
      const data = (window as any).__deftTestData;
      const no = { status, body: { error: 'No', code: 'NO' } };
      data.refused = { [`${method} /api/drives/d1`]: no };
      if (status === 404) { data.refused['GET /api/drives/d1'] = no; data.drives = data.drives.filter((d: any) => d.id !== 'd1'); }
      else data.drives.find((d: any) => d.id === 'd1').role = 'edit';
    }, { status, method: what === 'save' ? 'PATCH' : 'DELETE' });
    const reads = () => page.evaluate(() => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path === '/api/drives').length);
    const before = await reads();
    if (what === 'save') await settings.getByRole('button', { name: 'Save changes' }).click();
    else {
      await settings.getByRole('button', { name: /^Delete drive/ }).click();
      await dialog(page, 'Delete “Plans”?').getByRole('button', { name: 'Delete drive' }).click();
    }
    await settings.getByRole('alert').getByText(text).waitFor();
    await page.waitForTimeout(150);
    assert.equal(await reads(), before, `${name}: nothing is read under the open window`);
    // The lists can be read again for another reason: the connection came back.
    await page.evaluate(() => { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')); });
    await gone(page.getByRole('button', { name: 'More for Plans' }));
    assert.equal(await settings.getByRole('alert').innerText(), text, name);
    assert.equal(await settings.getByLabel('Name').inputValue(), 'Festival plans', name);
    const soFar = await reads();
    await settings.getByRole('button', { name: 'Close' }).click();
    await gone(settings);
    await page.waitForFunction((n: number) => (window as any).__deftApiCalls.filter((c: any) => c.method === 'GET' && c.path === '/api/drives').length > n, soFar);
    if (status === 404) await page.getByText("You don't have access to this drive").waitFor();
    else await gone(page.getByRole('button', { name: 'Drive settings' }));
    assert.deepEqual(errors, [], name);
  }
});
test('My drive says what it is before the list of drives is there', async (t) => {
  const { page } = await open(t, 'drive', '/drive/d-mine', { data: { neverLists: true } });
  await page.getByRole('button', { name: 'Drive settings' }).click();
  await dialog(page, 'Drive settings').getByText('My drive holds your own documents.').waitFor();
});
test('what was in a deleted drive leaves Drive home and Favourites at once', async (t) => {
  const documentIn = (id: string, title: string, drive_id: string) => ({ id, title, icon: null, drive_id, folder_id: null, parent_document_id: null, last_edited_at: null, updated_at: '2026-12-20T09:00:00.000Z', favorited_at: '2026-12-20T09:00:00.000Z' });
  const fileIn = (id: string, name: string, drive_id: string) => ({ id, drive_id, folder_id: null, name, mime_type: 'application/pdf', size_bytes: 10, created_at: '2026-12-20T09:00:00.000Z', updated_at: '2026-12-20T09:00:00.000Z', favorited_at: '2026-12-20T09:00:00.000Z' });
  const home = { documents: [documentIn('a', 'Stage plan', 'd1'), documentIn('b', 'Rota', 'd-org')], 'drive-files': [fileIn('c', 'permit.pdf', 'd1'), fileIn('d', 'map.pdf', 'd-org')] };
  for (const [screen, at] of [['home', '/drive'], ['favorites', '/drive/favorites']] as const) {
    const { page } = await open(t, screen, at, { data: { home } });
    const main = page.locator('main');
    for (const name of ['Stage plan', 'permit.pdf', 'Rota', 'map.pdf']) await main.getByText(name).first().waitFor();
    await page.getByRole('button', { name: 'More for Plans' }).click();
    await page.getByRole('menuitem', { name: 'Drive settings' }).click();
    await dialog(page, 'Drive settings').getByRole('button', { name: /^Delete drive/ }).click();
    await dialog(page, 'Delete “Plans”?').getByRole('button', { name: 'Delete drive' }).click();
    await page.getByText('“Plans” is deleted').waitFor();
    await page.waitForFunction(() => !document.querySelector('main')!.textContent!.includes('Stage plan'));
    assert.equal(await main.getByText('permit.pdf').count(), 0);
    for (const name of ['Rota', 'map.pdf']) assert.ok(await main.getByText(name).count() > 0, name);
  }
});

// ── A phone ─────────────────────────────────────────────────────
test('on a phone the side menu closes after a project or a drive is removed from it', async (t) => {
  for (const [screen, at, more, item, press, sure] of [
    ['tasks', '/tasks?project=p2&view=board', 'More for Harbor Fest', 'Project settings', /^Archive project/, 'Archive project'],
    ['tasks', '/tasks?project=p2&view=board', 'More for Harbor Fest', 'Project settings', /^Delete project/, 'Delete project'],
    ['drive', '/drive/d-org', 'More for Plans', 'Drive settings', /^Delete drive/, 'Delete drive'],
  ] as const) {
    const { page } = await open(t, screen, at, { phone: true });
    await page.getByRole('button', { name: 'Open navigation' }).click();
    await dialog(page, 'Navigation').getByRole('button', { name: more }).click();
    await page.getByRole('menuitem', { name: item }).click();
    await dialog(page, item).getByRole('button', { name: press }).click();
    await dialog(page, /^(Archive|Delete) “/).getByRole('button', { name: sure }).click();
    await page.waitForFunction(() => (window as any).__deftWrites?.length === 1);
    await gone(dialog(page, 'Navigation'));
  }
});
test('at 390 px, light and dark, Paste, Project settings and Project recovery fit', async (t) => {
  for (const dark of [false, true]) {
    const fits = async (page: any, name?: string) => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (!name) return;
      const at = await dialog(page, name).boundingBox();
      assert.ok(at.x >= 0 && at.x + at.width <= 390 && at.y >= 0 && at.y + at.height <= 844, JSON.stringify(at));
      assert.ok(await dialog(page, name).evaluate((el: Element) => el.scrollWidth <= el.clientWidth + 1), name);
    };
    // The button is on wider screens; a window opened there stays when the screen turns.
    const { page } = await open(t, 'tasks', '/tasks?project=p1&view=board', { dark, data: { answers: { 'Line 2': [refusal(429, 'Too many requests.', { 'Retry-After': '40' })] } } });
    await paste(page, lines(60).join('\n'));
    await page.setViewportSize({ width: 390, height: 844 });
    await fits(page, 'Paste task titles');
    await create(page).click();
    await page.getByText(/^Too many requests\. Goes on in/).waitFor();
    await fits(page, 'Paste task titles');
    const phone = await open(t, 'tasks', '/tasks?project=p1&view=board', { phone: true, dark, data: { fail: { '/api/members': 500 } } });
    await phone.page.locator('h1').getByRole('button', { name: 'Harbor Fest' }).click();
    await phone.page.getByRole('button', { name: 'Project settings' }).click();
    await phone.page.getByText('Could not load the list of people.').waitFor();
    await fits(phone.page, 'Project settings');
    const recovery = await open(t, 'recovery', '/settings/projects', { phone: true, dark });
    const restore = await recovery.page.getByRole('button', { name: 'Restore Old site' }).boundingBox();
    assert.ok(restore.x >= 0 && restore.x + restore.width <= 390, JSON.stringify(restore));
    await fits(recovery.page);
  }
});
