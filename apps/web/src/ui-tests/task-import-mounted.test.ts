import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import type { ImportCheck } from '../lib/task-import';

// Importing tasks from a CSV in a browser: the real dialog, with the server's answers replaced (test/mounted).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';
const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { TaskImportDialog } from '@/components/task-import-dialog';
window.__said = [];
createRoot(document.getElementById('root')).render(createElement(TaskImportDialog, { projects: window.__projects, projectId: window.__projects[0]?.id ?? null, canCreateProject: window.__canCreate,
  onClose: () => window.__said.push('close'), onChanged: () => (window.__said.push('changed')), onShow: (id) => window.__said.push('show ' + id) }));`;

const PROJECT = { id: 'p1', name: 'Harbor Lit Fest', prefix: 'FEST' };
const CHECK: ImportCheck = {
  own_export: false,
  columns: [{ name: 'Summary', field: 'title', example: 'A' }, { name: 'State', field: 'status', example: 'Stuck' }, { name: 'When', field: 'due_date', example: '03/04/2026' }, { name: 'Colour', field: null, example: 'red' }],
  statuses: [{ value: 'Stuck', count: 2, to: null }, { value: 'Done', count: 1, to: 'done' }], priorities: [], people: [{ value: 'Ana', count: 1, to: null }], members: [{ id: 'u1', name: 'Ana Ruiz' }],
  dates: { order: null, ask: '03/04/2026' }, missing: ['statuses', 'dates'],
  counts: { rows: 4, tasks: 2, subtasks: 1, assigned: 0, existing: 1, left_out: 1, new_labels: 0 },
  preview: [{ line: 2, title: '<b>Bold</b>', has_description: false, status: 'done', priority: 'p2', assignee: null, other_assignees: [], start_date: null, due_date: '2026-04-03', estimate: null, labels: [], parent: null }],
  existing: [{ line: 3, title: 'Old one' }], problems: [{ line: 5, title: '', messages: ['No title. This row is left out.'], left_out: true }], digest: 'd'.repeat(64),
};
/** The answer once the status and the date order were chosen. */
const CHECKED: ImportCheck = { ...CHECK, missing: [], statuses: [{ value: 'Stuck', count: 2, to: 'todo' }, { value: 'Done', count: 1, to: 'done' }], dates: { order: 'dmy', ask: '03/04/2026' } };
const MADE = { id: 'i1', project: PROJECT, file_name: 'tasks.csv', task_count: 2, imported_at: '2026-12-23T10:00:00.000Z', undo_until: '2026-12-24T10:00:00.000Z', undone: null };

let css = '', js = '', browser: any;
before(async () => {
  css = await appStyles(['src/components/task-import-dialog.tsx', 'src/components']);
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' }, define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: { '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'), '@': path.join(web, 'src') },
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

type Answer = { status?: number; body: unknown } | 'network-error';
async function open(t: any, answers: Record<string, Answer[]> = {}, { projects = [PROJECT] as unknown[], canCreate = true, width = 1190 } = {}) {
  const session = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: width < 500 });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`) ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}/tasks`);
  await page.evaluate((data: any) => { Object.assign(window as any, data); }, {
    __projects: projects, __canCreate: canCreate,
    __answers: { 'POST /api/task-imports/check': [{ body: CHECK }, { body: CHECKED }], 'POST /api/task-imports': [{ status: 201, body: { import: MADE } }], ...answers },
  });
  // Each answer of a list is given once, the last one from then on.
  await page.evaluate(`window.__deftApiOverride = (method, bare) => { const list = window.__answers[method + ' ' + bare]; return list ? (list.length > 1 ? list.shift() : list[0]) : { body: {} }; }`);
  await page.addScriptTag({ content: js });
  await page.getByRole('dialog').waitFor();
  return page;
}
const choose = (page: any) => page.locator('input[type=file]').setInputFiles({ name: 'tasks.csv', mimeType: 'text/csv', buffer: Buffer.from('Summary\nA') });
const press = (page: any, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' }).click();
const uploads = (page: any): Promise<any[]> => page.evaluate(() => (window as any).__deftUploads ?? []);
const said = (page: any) => page.evaluate(() => (window as any).__said);
async function toCheck(page: any) {
  await choose(page);
  await press(page, 'Continue');
  await page.getByLabel(/^Stuck/).selectOption('todo');
  await page.getByLabel(/day first/).check();
  await press(page, 'Check');
  await page.getByText('Step 3 of 3').waitFor();
}

test('match, check and import: an unknown status and an unclear date have to be answered first', async (t) => {
  const page = await open(t);
  assert.ok(await page.getByRole('button', { name: 'Continue' }).isDisabled());
  await choose(page);
  await press(page, 'Continue');
  const next = page.getByRole('button', { name: 'Check', exact: true });
  assert.ok(await next.isDisabled());
  await page.getByText('Ignored: Colour').waitFor();
  // The hint leads to what is open, with the keyboard.
  await page.getByRole('button', { name: 'Choose a status for 1 value.' }).press('Enter');
  assert.match(await page.evaluate(() => document.activeElement!.id), /-status-0$/);
  await page.getByLabel(/^Stuck/).selectOption('todo');
  assert.ok(await next.isDisabled());
  await page.getByLabel('3 April 2026 (day first)').check();
  await page.getByLabel(/^Ana/).selectOption('u1');
  await press(page, 'Check');
  await page.getByText('2 tasks will be added to Harbor Lit Fest').waitFor();
  for (const text of ['Line 3', 'Old one', 'Line 5', 'No title. This row is left out.', '<b>Bold</b>', 'Ignored columns: Colour.']) assert.ok(await page.getByText(text).count(), text);
  assert.equal(await page.locator('[role=dialog] td b').count(), 0);
  await press(page, 'Import 2 tasks');
  await page.getByText('2 tasks added to Harbor Lit Fest').waitFor();
  const sent = await uploads(page);
  assert.deepEqual(JSON.parse(sent.at(-1).fields.options), { project_id: 'p1', statuses: [{ value: 'Stuck', to: 'todo' }], priorities: [], people: [{ value: 'Ana', to: 'u1' }], date_order: 'dmy', skip_existing: true });
  assert.equal(sent.at(-1).fields.digest, CHECK.digest);
  await press(page, 'Show tasks');
  assert.deepEqual(await said(page), ['changed', 'show p1']);
});

test('Check stays on the matching step while the answer still names something to match', async (t) => {
  const page = await open(t, { 'POST /api/task-imports/check': [{ body: CHECK }, { body: { ...CHECKED, missing: ['statuses'], statuses: [...CHECKED.statuses, { value: 'Blocked', count: 1, to: null }] } }, { body: CHECKED }] });
  await choose(page);
  await press(page, 'Continue');
  await page.getByLabel(/^Stuck/).selectOption('todo');
  await page.getByLabel(/day first/).check();
  await press(page, 'Check');
  await page.getByRole('button', { name: 'Choose a status for 1 value.' }).waitFor();
  assert.equal(await page.getByText('Step 2 of 3').count(), 1);
  await page.getByLabel(/^Blocked/).selectOption('done');
  await press(page, 'Check');
  await page.getByText('Step 3 of 3').waitFor();
});

test('a name without a match says so, and Nobody is an answer of its own', async (t) => {
  const page = await open(t);
  await choose(page);
  await press(page, 'Continue');
  const ana = page.getByLabel(/^Ana/);
  assert.equal(await ana.locator('option:checked').textContent(), 'No match');
  await ana.selectOption({ label: 'Nobody' });
  await page.getByLabel(/^Stuck/).selectOption('todo');
  await page.getByLabel(/day first/).check();
  await press(page, 'Check');
  await page.getByText('Step 3 of 3').waitFor();
  assert.deepEqual(JSON.parse((await uploads(page)).at(-1).fields.options).people, [{ value: 'Ana', to: null }]);
});

test('columns changed one after the other are read once, and too many files in a minute is said in words', async (t) => {
  const page = await open(t, { 'POST /api/task-imports/check': [{ body: CHECK }, { status: 429, body: { error: 'Upload rate limit hit.', code: 'UPLOAD_RATE_LIMITED' } }] });
  await choose(page);
  await press(page, 'Continue');
  await page.getByText('Ignored: Colour').click();
  for (const field of ['description', 'estimate', 'labels']) await page.getByLabel(/^Colour/).selectOption(field);
  await page.getByRole('alert').getByText('That was a lot of files in one minute. Wait a moment and try again.').waitFor();
  const sent = await uploads(page);
  assert.equal(sent.length, 2);
  assert.deepEqual(JSON.parse(sent[1].fields.options).columns, ['title', 'status', 'due_date', 'labels']);
});

test('a lost answer: pressing Import again sends the same key', async (t) => {
  const page = await open(t, { 'POST /api/task-imports': ['network-error', { status: 200, body: { import: MADE } }] });
  await toCheck(page);
  await press(page, 'Import 2 tasks');
  await page.getByRole('alert').getByText('nothing is imported twice').waitFor();
  await press(page, 'Import 2 tasks');
  await page.getByText('2 tasks added').waitFor();
  const keys = (await uploads(page)).filter((one) => one.path === '/api/task-imports').map((one) => one.headers['Idempotency-Key']);
  assert.equal(keys.length, 2);
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
});

test('when something changed since the check, the file is checked again before anything is imported', async (t) => {
  const page = await open(t, {
    'POST /api/task-imports/check': [{ body: CHECK }, { body: CHECKED }, { body: { ...CHECKED, counts: { ...CHECK.counts, tasks: 1 }, digest: 'e'.repeat(64) } }],
    'POST /api/task-imports': [{ status: 409, body: { error: 'Something changed since you checked this file.', code: 'IMPORT_CHANGED' } }],
  });
  await toCheck(page);
  await press(page, 'Import 2 tasks');
  await page.getByRole('button', { name: 'Import 1 task' }).waitFor();
  await page.getByRole('alert').getByText('Something changed').waitFor();
  assert.deepEqual(await said(page), []);
});

test('undo asks first, and says what was kept; recent imports can be undone too', async (t) => {
  const page = await open(t, {
    'GET /api/task-imports': [{ body: { imports: [{ ...MADE, importer: 'Mo Reyes' }] } }],
    'POST /api/task-imports/i1/undo': [{ body: { import: { ...MADE, undone: { removed: 1, kept: 1 } } } }],
  });
  await page.getByText('by Mo Reyes').waitFor();
  await press(page, 'Undo import of 2 tasks in Harbor Lit Fest');
  await page.getByText('Undo this import?').waitFor();
  await press(page, 'Undo import');
  await page.getByText('Import undone. 1 task deleted. 1 task changed since and was kept.').waitFor();
  assert.deepEqual(await said(page), ['changed']);
});

test('undo lists the keys and titles of kept tasks and shows how many more were kept', async (t) => {
  const page = await open(t, {
    'GET /api/task-imports': [{ body: { imports: [MADE] } }],
    'POST /api/task-imports/i1/undo': [{
      body: {
        import: {
          ...MADE,
          undone: {
            removed: 1,
            kept: 52,
            kept_tasks: [
              { key: 'FEST-1', title: '<b>Keep me</b>' },
              { key: 'FEST-2', title: 'Second kept' },
            ],
          },
        },
      },
    }],
  });
  await press(page, 'Undo import of 2 tasks in Harbor Lit Fest');
  await press(page, 'Undo import');
  await page.getByText('Import undone. 1 task deleted. 52 tasks changed since and were kept.').waitFor();
  const list = page.getByRole('list', { name: 'Tasks that were kept' });
  await list.getByText('FEST-1').waitFor();
  await list.getByText('<b>Keep me</b>').waitFor();
  assert.equal(await list.locator('b').count(), 0);
  await list.getByText('FEST-2').waitFor();
  await list.getByText('Second kept').waitFor();
  await list.getByText('and 50 more').waitFor();
});

test('a refusal is shown where it happened, and a guest is offered no new project', async (t) => {
  const page = await open(t, { 'POST /api/task-imports/check': [{ status: 400, body: { error: 'This file is empty.', code: 'FILE_EMPTY' } }] }, { canCreate: false });
  assert.deepEqual(await page.locator('select option').allTextContents(), ['Harbor Lit Fest']);
  await choose(page);
  await press(page, 'Continue');
  await page.getByRole('alert').getByText('This file is empty.').waitFor();
  await page.keyboard.press('Escape');
  assert.deepEqual(await said(page), ['close']);
});

test('on a phone nothing is wider than the screen, and a new project needs its name and prefix', async (t) => {
  const page = await open(t, {}, { width: 390, projects: [] });
  await choose(page);
  assert.ok(await page.getByRole('button', { name: 'Continue' }).isDisabled());
  await page.getByLabel('Project name').fill('Van trips');
  assert.equal(await page.getByLabel('Project name').getAttribute('maxlength'), '120');
  await page.getByLabel('Prefix').fill('v-a n!');
  assert.equal(await page.getByLabel('Prefix').inputValue(), 'VAN');
  await press(page, 'Continue');
  await page.getByText('Step 2 of 3').waitFor();
  const [back, next] = await Promise.all(['Back', 'Check'].map((name) => page.getByRole('button', { name, exact: true }).boundingBox()));
  assert.equal(back.y, next.y, 'the buttons stay side by side');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(JSON.parse((await uploads(page))[0].fields.options).new_project, { name: 'Van trips', prefix: 'VAN' });
});
