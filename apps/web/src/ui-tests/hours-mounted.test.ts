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

async function open(t: any, answers: Record<string, unknown>, { on = 'task', at = '/tasks/hours', role = 'member', width = 1190, before = undefined as undefined | ((page: any) => Promise<void>) } = {}) {
  const session = await browser.newContext({ viewport: { width, height: 844 } });
  t.after(() => session.close());
  const page = await session.newPage();
  page.setDefaultTimeout(8000);
  await page.route('**/*', (route: any) => route.request().url().startsWith(`${ORIGIN}/`) ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort());
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate((data: any) => { Object.assign(window as any, data); }, { __page: on, __deftTestUser: { role }, __answers: answers });
  await page.evaluate(`window.__deftApiOverride = async (method, bare) => { if (method === 'POST') await new Promise((done) => setTimeout(done, 150)); return window.__answers[method + ' ' + bare] ?? { body: {} }; }`);
  await before?.(page);
  await page.addScriptTag({ content: js });
  return page;
}
/** The dialog gives its first field the focus a frame after it is drawn; keys typed before that would go astray. */
const lengthFocused = (page: any) => page.getByLabel('Length').and(page.locator(':focus')).waitFor();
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
  assert.equal(await page.locator('#hours-list p[aria-live]').textContent(), '10h in 60 entries');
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

test('a day that is typed and sent with Enter is the day that is saved, for a new entry and for an old one', async (t) => {
  const page = await open(t, { [TASK]: { body: MINE }, 'POST /api/time/tasks/t1': { status: 201, body: { entry: ENTRY_ROW } }, 'PATCH /api/time/entries/e1': { body: { entry: ENTRY_ROW } } });
  // Month first, as this browser writes a date, and year first, as Deft does.
  for (const [typed, saved] of [['11052025', '2025-11-05'], ['2025-11-06', '2025-11-06']] as const) {
    await page.getByRole('button', { name: 'Log time' }).click();
    await lengthFocused(page);
    await page.getByLabel('Length').fill('2h');
    await page.keyboard.press('Tab');
    await page.keyboard.type(typed);
    await page.keyboard.press('Enter');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => (window as any).__deftLastPost.day), saved);
  }
  await page.getByRole('button', { name: /1h 30m/ }).click();
  await page.getByRole('button', { name: 'Edit 1h 30m on Dec 1, 2026' }).click();
  await lengthFocused(page);
  await page.keyboard.press('Tab');
  await page.keyboard.type('11072025');
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => (window as any).__deftLastPatch.day), '2025-11-07');
});

test('the form sent in the very moment the day is typed, and a day left half typed or that does not exist', async (t) => {
  const page = await open(t, { [TASK]: { body: MINE }, 'POST /api/time/tasks/t1': { status: 201, body: { entry: ENTRY_ROW } } });
  await page.getByRole('button', { name: 'Log time' }).click();
  await lengthFocused(page);
  await page.getByLabel('Length').fill('2h');
  for (const typed of ['1105202', '02302025', '2025-02-30']) {
    await page.getByLabel('Length').focus();
    await page.keyboard.press('Tab');
    await page.keyboard.type(typed);
    await page.keyboard.press('Enter');
    await page.getByRole('alert').filter({ hasText: 'Choose a day.' }).waitFor();
  }
  assert.equal(await page.getByLabel('Day').inputValue(), '');
  assert.equal((await calls(page)).filter((call) => call.method === 'POST').length, 0);
  await page.getByLabel('Length').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.type('11052025');
  await page.evaluate(() => {
    const field = document.activeElement as HTMLInputElement;
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    field.form!.requestSubmit();
  });
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => (window as any).__deftLastPost.day), '2025-11-05');
});

test('a day in the future or before 2000 that is typed and sent with Enter says so and is not sent', async (t) => {
  const page = await open(t, { [TASK]: { body: MINE } });
  await page.getByRole('button', { name: 'Log time' }).click();
  await lengthFocused(page);
  const dialog = page.getByRole('dialog');
  for (const [typed, said] of [['01012999', 'The day can’t be in the future.'], ['12311999', 'The day can’t be before Jan 1, 2000.']] as const) {
    await dialog.getByLabel('Length').fill('2h');
    await page.keyboard.press('Tab');
    await page.keyboard.type(typed);
    await page.keyboard.press('Enter');
    await dialog.getByRole('alert').filter({ hasText: said }).waitFor();
    assert.equal(await dialog.getByLabel('Day').getAttribute('aria-invalid'), 'true');
  }
  assert.equal((await calls(page)).filter((call) => call.method === 'POST').length, 0);
});

test('an entry with a day ahead of today keeps it when something else is changed', async (t) => {
  const ahead = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  const page = await open(t, { [TASK]: { body: { ...MINE, entries: [{ ...ENTRY_ROW, day: ahead }] } }, 'PATCH /api/time/entries/e1': { body: { entry: ENTRY_ROW } } });
  await page.getByRole('button', { name: /1h 30m/ }).click();
  await page.getByRole('button', { name: /^Edit 1h 30m/ }).click();
  await page.getByLabel('Length').fill('45m');
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => (window as any).__deftLastPatch), { day: ahead, minutes: 45, note: '<b>draft</b>' });
});

/** The answer for the choices is held until the test lets it go. */
const holdChoices = (page: any) => page.evaluate(() => {
  const answer = (window as any).__deftApiOverride;
  const gate = new Promise((done) => { (window as any).__letGo = done; });
  (window as any).__deftApiOverride = async (method: string, bare: string, full: string) => { if (bare === '/api/time/filters') await gate; return answer(method, bare, full); };
});

test('the hours are asked for at once, and wait for the choices only when the address names one or may not be theirs', async (t) => {
  for (const [at, role, waits] of [
    ['/tasks/hours', 'member', false], ['/tasks/hours?show=everyone', 'owner', false], ['/tasks/hours?show=everyone', 'member', true],
    ['/tasks/hours?show=project', 'member', true], ['/tasks/hours?project=p1', 'member', true], ['/tasks/hours?show=everyone&person=u2', 'admin', true],
  ] as const) {
    const page = await open(t, { [LIST]: { body: REPORT }, [CHOICES]: { body: FILTERS } }, { on: 'hours', at, role, before: holdChoices });
    if (waits) {
      await page.waitForTimeout(250);
      assert.equal((await calls(page)).filter((call) => call.path.startsWith('/api/time?')).length, 0, at);
      assert.equal(await page.getByRole('button', { name: /^(Project|Person)$/ }).count(), 0, 'no empty button while it waits');
    } else await page.getByRole('heading', { name: 'Entries' }).waitFor();
    await page.evaluate(() => (window as any).__letGo());
    await page.getByRole('heading', { name: 'Entries' }).waitFor();
    assert.equal((await calls(page)).filter((call) => call.path.startsWith('/api/time?')).length, 1, `${at} is asked once`);
  }
});

test('the hours of others leave the screen the moment the server refuses them, and the choices are read again', async (t) => {
  for (const status of [403, 404]) {
    const page = await open(t, { [LIST]: { body: REPORT }, [CHOICES]: { body: FILTERS } }, { on: 'hours', at: '/tasks/hours?show=project&project=p1' });
    await page.getByRole('heading', { name: 'Entries' }).waitFor();
    await page.evaluate(([list, choices, code]: any) => {
      const own = { total_minutes: 5, total_entries: 0, page_size: 50, entries: [], by_project: { rows: [], rest: null }, by_person: { rows: [], rest: null }, by_task: { rows: [], rest: null } };
      const gate = new Promise((done) => { (window as any).__letGo = done; });
      (window as any).__deftApiOverride = async (_method: string, bare: string, full: string) => {
        if (bare === choices) { await gate; return { body: { see_everyone: false, my_projects: [], projects: [], people: [] } }; }
        return bare === list && full.includes('scope=project') ? { status: code, body: { error: 'x', code: 'x' } } : { body: own };
      };
    }, ['/api/time', '/api/time/filters', status]);
    const before = (await calls(page)).filter((call) => call.path === '/api/time/filters').length;
    // As a window does that comes to the front again.
    await page.waitForTimeout(5100);
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
    await page.getByRole('heading', { name: 'Entries' }).waitFor({ state: 'detached' });
    assert.equal(await page.getByText('10h').count(), 0, 'no number is left');
    assert.ok((await calls(page)).filter((call) => call.path === '/api/time/filters').length > before);
    await page.evaluate(() => (window as any).__letGo());
    await page.getByText('No hours in this period').waitFor();
    assert.equal(await page.getByRole('tab').count(), 0);
  }
});

test('a project or person of the address that is not in the list has a name and a way out', async (t) => {
  const page = await open(t, { [LIST]: { body: REPORT }, [CHOICES]: { body: FILTERS } }, { on: 'hours', at: '/tasks/hours?show=everyone&project=gone&person=nobody' });
  await page.getByRole('button', { name: 'Project: Unknown project' }).waitFor();
  await page.getByRole('button', { name: 'Person: Unknown person' }).waitFor();
  await page.getByRole('button', { name: 'Clear' }).click();
  await page.getByRole('button', { name: 'Project: All projects' }).waitFor();
  await page.getByRole('button', { name: 'Person: All people' }).waitFor();

  const led = await open(t, { [LIST]: { body: REPORT }, [CHOICES]: { body: FILTERS } }, { on: 'hours', at: '/tasks/hours?show=project&project=gone' });
  await led.getByRole('button', { name: 'Project: Unknown project' }).waitFor();
  assert.equal((await calls(led)).filter((call) => call.path.startsWith('/api/time?')).length, 0, 'nothing to ask about it');
  await led.getByRole('button', { name: 'Clear' }).click();
  await led.getByRole('button', { name: 'Project: Website' }).waitFor();
  await led.getByRole('heading', { name: 'Entries' }).waitFor();
});

test('a page beyond the last one opens the last one', async (t) => {
  const page = await open(t, { [LIST]: { body: REPORT }, [CHOICES]: { body: FILTERS } }, { on: 'hours', at: '/tasks/hours?page=9999999' });
  await page.getByText('Page 2 of 2').waitFor();
  await page.getByRole('heading', { name: 'Entries' }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('page'), '2');
});

test('one of the two dates before 2000 says so and changes nothing', async (t) => {
  const page = await open(t, { [LIST]: { body: REPORT }, [CHOICES]: { body: FILTERS } }, { on: 'hours', at: '/tasks/hours?period=dates&from=2026-12-01&to=2026-12-31' });
  await page.getByRole('heading', { name: 'Entries' }).waitFor();
  for (const label of ['From', 'To']) {
    await page.getByLabel(label, { exact: true }).focus();
    await page.keyboard.type('12311999');
    await page.keyboard.press('Enter');
    await page.getByRole('alert').filter({ hasText: 'The day can’t be before Jan 1, 2000.' }).waitFor();
    assert.equal(new URL(page.url()).search, '?period=dates&from=2026-12-01&to=2026-12-31');
    assert.equal(await page.getByLabel(label, { exact: true }).inputValue(), label === 'From' ? '2026-12-01' : '2026-12-31');
    await page.getByLabel(label, { exact: true }).blur();
  }
  await page.getByLabel('From', { exact: true }).focus();
  await page.keyboard.type('12152026');
  await page.keyboard.press('Enter');
  await page.getByRole('alert').waitFor({ state: 'detached' });
  await page.waitForFunction(() => location.search === '?period=dates&from=2026-12-15&to=2026-12-31');
});
