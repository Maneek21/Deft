import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Hours on a task and the Hours page in a browser, with the server's answers replaced (test/mounted).
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';
const ENTRY = `import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { TaskTime } from '@/components/task-time';
import { HoursPage } from '@/components/hours-page';
import { HoursLink } from '@/components/hours-link';
createRoot(document.getElementById('root')).render(window.__page === 'hours' ? h(HoursPage)
  : h('div', null, h(HoursLink), h(TaskTime, { taskId: 't1', taskName: 'WEB-1 Plan', label: h('span', null, 'Time') })));`;

const ENTRY_ROW = { id: 'e1', day: '2026-12-01', minutes: 90, note: '<b>draft</b>' };
const MINE = { can_log: true, my_minutes: 90, entries: [ENTRY_ROW], older: 0 };
const SEES_ALL = { ...MINE, people: [{ id: 'u-priya', name: 'Priya Shah', minutes: 90 }, { id: 'u2', name: 'Mo', minutes: 30 }], total_minutes: 120 };
const totals = (rows: unknown[], rest: unknown = null) => ({ rows, rest });
const row = (over: object) => ({ ...ENTRY_ROW, id: 'e2', note: null, mine: false, person: { id: 'u2', name: 'Mo' }, project: { id: 'p1', name: 'Website' }, task: { state: 'open', key: 'WEB-1', title: 'Plan' }, ...over });
const REPORT = {
  total_minutes: 600, total_entries: 60, page_size: 50, by_project: totals([{ id: 'p1', name: 'Website', minutes: 600 }]), by_person: totals([{ id: 'u2', name: 'Mo', minutes: 600 }]),
  by_task: totals([...Array.from({ length: 8 }, (_, n) => ({ state: 'open', key: `WEB-${n}`, title: `Task ${n}`, minutes: 50 }))], { count: 3, minutes: 200 }),
  entries: [row({ mine: true, id: 'e1', note: 'my note' }), row({ id: 'e2', task: { state: 'hidden', key: null, title: null } }), row({ id: 'e3', task: { state: 'deleted', key: null, title: null } })],
};
const FILTERS = { see_everyone: true, my_projects: [{ id: 'p1', name: 'Website' }], projects: [{ id: 'p1', name: 'Website' }], people: [{ id: 'u2', name: 'Mo' }] };

let css = '', js = '', browser: any;
before(async () => {
  css = await appStyles(['src/components']);
  const result = await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' }, bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' }, define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    alias: {
      'next/navigation': path.join(web, 'test/mounted/next-navigation.tsx'), '@/lib/api': path.join(web, 'test/mounted/deft-api.ts'),
      '@/lib/auth-context': path.join(web, 'test/mounted/deft-auth.tsx'), '@': path.join(web, 'src'),
    },
    plugins: [{ name: 'next-link', setup(b: any) {
      b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'link' }));
      b.onLoad({ filter: /.*/, namespace: 'link' }, () => ({ contents: `import { createElement } from 'react'; export default (props) => createElement('a', props);`, loader: 'js', resolveDir: web }));
    } }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

async function open(t: any, answers: Record<string, unknown>, { on = 'task', at = '/tasks/hours', role = 'member', width = 1190 } = {}) {
  const session = await browser.newContext({ viewport: { width, height: 844 } });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`) ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate((data: any) => { Object.assign(window as any, data); }, { __page: on, __deftTestUser: { role }, __answers: answers });
  await page.evaluate(`window.__deftApiOverride = async (method, bare) => { if (method === 'POST') await new Promise((done) => setTimeout(done, 150)); return window.__answers[method + ' ' + bare] ?? { body: {} }; }`);
  await page.addScriptTag({ content: js });
  return page;
}
const calls = (page: any): Promise<Array<{ method: string; path: string }>> => page.evaluate(() => (window as any).__deftApiCalls);
const TASK = 'GET /api/time/tasks/t1', LIST = 'GET /api/time', CHOICES = 'GET /api/time/filters';

test('a person logs time once however often they press, with the day and minutes they typed', async (t) => {
  const page = await open(t, { [TASK]: { body: { ...MINE, my_minutes: 0, entries: [] } }, 'POST /api/time/tasks/t1': { status: 201, body: { entry: ENTRY_ROW } } });
  await page.getByRole('button', { name: 'Log time' }).click();
  const dialog = page.getByRole('dialog', { name: 'Log time' });
  await dialog.getByLabel('Length').fill('soon');
  await dialog.getByRole('button', { name: 'Log time' }).click();
  await dialog.getByRole('alert').filter({ hasText: 'This is not a length' }).waitFor();
  assert.equal(await dialog.getByLabel('Length').getAttribute('aria-invalid'), 'true');
  await dialog.getByLabel('Length').fill('1h 30m');
  await dialog.getByRole('button', { name: 'Log time' }).dblclick();
  await dialog.waitFor({ state: 'detached' });
  assert.equal((await calls(page)).filter((call) => call.method === 'POST').length, 1);
  const sent = await page.evaluate(() => [(window as any).__deftLastPost, (window as any).__deftLastPostKey]);
  assert.deepEqual([sent[0].minutes, sent[0].note, /^\d{4}-\d\d-\d\d$/.test(sent[0].day), typeof sent[1]], [90, null, true, 'string']);
});

test('a refusal stays in the dialog with what was typed, and a day that has not come is not sent', async (t) => {
  const page = await open(t, { [TASK]: { body: MINE }, 'POST /api/time/tasks/t1': { status: 409, body: { error: 'A day has 24 hours, and this one is full.', code: 'DAY_FULL' } } });
  await page.getByRole('button', { name: 'Log time' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Length').fill('2');
  await dialog.getByLabel('Day').fill('2999-01-01');
  await dialog.getByRole('button', { name: 'Log time' }).click();
  await dialog.getByText('The day can’t be in the future.').waitFor();
  assert.equal((await calls(page)).filter((call) => call.method === 'POST').length, 0);
  await dialog.getByLabel('Day').fill('2026-12-01');
  await dialog.getByRole('button', { name: 'Log time' }).click();
  await dialog.getByText('this one is full').waitFor();
  assert.equal(await dialog.getByLabel('Length').inputValue(), '2');
});

test('own entries are edited and deleted; the time of others shows only when the server sends it', async (t) => {
  const page = await open(t, { [TASK]: { body: MINE }, 'PATCH /api/time/entries/e1': { body: { entry: ENTRY_ROW } } });
  await page.getByRole('button', { name: /1h 30m/ }).click();
  assert.equal(await page.getByText('Everyone').count(), 0);
  await page.getByText('<b>draft</b>').waitFor();
  await page.getByRole('button', { name: 'Edit 1h 30m on Dec 1, 2026' }).click();
  await page.getByLabel('Length').fill('45m');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => (window as any).__deftLastPatch), { day: '2026-12-01', minutes: 45, note: '<b>draft</b>' });
  await page.getByRole('button', { name: 'Delete 1h 30m on Dec 1, 2026' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((call: any) => call.method === 'DELETE' && call.path === '/api/time/entries/e1'));

  const lead = await open(t, { [TASK]: { body: SEES_ALL } });
  await lead.getByRole('button', { name: /2h in all, 1h 30m yours/ }).click();
  await lead.getByText('Priya Shah (you)').waitFor();
});

test('a guest gets no link, no line and no page, and nothing is asked', async (t) => {
  const task = await open(t, { [TASK]: { body: SEES_ALL } }, { role: 'guest' });
  await task.waitForTimeout(200);
  assert.equal(await task.locator('#root').innerText(), '');
  const hours = await open(t, { [LIST]: { body: REPORT }, [CHOICES]: { body: FILTERS } }, { role: 'guest', on: 'hours' });
  await hours.getByText('There is nothing here').waitFor();
  assert.deepEqual([await calls(task), await calls(hours)], [[], []]);
});

test('the page shows what the person may choose, totals that add up, and why a task has no name', async (t) => {
  const page = await open(t, { [LIST]: { body: REPORT }, [CHOICES]: { body: FILTERS } }, { on: 'hours', at: '/tasks/hours?show=everyone&period=dates&from=2026-12-01&to=2026-12-31' });
  await page.getByRole('heading', { name: 'Entries' }).waitFor();
  assert.equal(await page.getByRole('tab').count(), 3);
  for (const text of ["A task you can't open", 'Deleted task', 'my note', 'Page 1 of 2']) assert.equal(await page.getByText(text).count(), 1, text);
  assert.equal(await page.getByRole('button', { name: /^Edit/ }).count(), 1, 'only one of these is their own');
  await page.getByRole('button', { name: 'Show all 11' }).click();
  await page.getByText('3 more').waitFor();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('Page 2 of 2').waitFor();
  assert.ok((await calls(page)).some(({ path: asked }) => asked === '/api/time?scope=everyone&from=2026-12-01&to=2026-12-31&page=2'));
  await page.getByRole('button', { name: 'Download CSV' }).click();
  await page.waitForFunction(() => (window as any).__deftApiCalls.some((call: any) => call.path === '/api/time/export?scope=everyone&from=2026-12-01&to=2026-12-31' && call.once));
});

test('without the right to see others there are no tabs, whatever the address asks for', async (t) => {
  const page = await open(t, { [LIST]: { body: REPORT }, [CHOICES]: { body: { see_everyone: false, my_projects: [], projects: [], people: [] } } }, { on: 'hours', at: '/tasks/hours?show=everyone' });
  await page.getByRole('heading', { name: 'Entries' }).waitFor();
  assert.equal(await page.getByRole('tab').count(), 0);
  assert.ok((await calls(page)).filter((call) => call.path.startsWith('/api/time?')).every((call) => call.path.includes('scope=mine')));
});

test('a failed read says so, and nothing is wider than a phone', async (t) => {
  const failed = await open(t, { [LIST]: { status: 500, body: { error: 'x' } }, [CHOICES]: { body: FILTERS } }, { on: 'hours' });
  await failed.getByText('Could not load the hours.').waitFor();
  const phone = await open(t, { [LIST]: { body: REPORT }, [CHOICES]: { body: FILTERS } }, { on: 'hours', width: 390 });
  await phone.getByRole('heading', { name: 'Entries' }).waitFor();
  assert.equal(await phone.getByRole('table').count(), 0);
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});
