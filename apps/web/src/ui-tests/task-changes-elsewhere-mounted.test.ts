import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// A task that is changed outside the Tasks page: moved to another day in the calendar, or changed in the view of tasks in
// a document. The real screens in a browser; the server here keeps what is sent and knows the order of the changes.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';

const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { EditorContent, useEditor } from '@tiptap/react';
import { Document } from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Text } from '@tiptap/extension-text';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { setUserTimezone } from '@/lib/time';
import { BottomNotices } from '@/components/bottom-notices';
import { unsavedNow } from '@/lib/unsaved-changes';
import { TaskViewWithView } from '@/components/documents/task-view-node';
import CalendarPage from ${JSON.stringify(path.join(web, 'src/app/(app)/calendar/page.tsx'))};
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', window.__deftAccessToken);
setUserTimezone('UTC');
window.__unsaved = unsavedNow;
const columns = ['status', 'assignee'];
function InDocument() {
  const editor = useEditor({ immediatelyRender: false, extensions: [Document, Paragraph, Text, TaskViewWithView], content: { type: 'doc', content: [
    { type: 'taskView', attrs: { config: { v: 1, project_id: null, filters: {}, sort: { by: 'priority', dir: 'asc' }, columns, limit: 20 } } }, { type: 'paragraph' }] } });
  return createElement(EditorContent, { editor });
}
createRoot(document.getElementById('root')).render(createElement('div', { style: { height: '100vh', display: 'flex' } }, createElement(location.pathname === '/calendar' ? CalendarPage : InDocument), createElement(BottomNotices)));`;

const TOKEN = `header.${Buffer.from(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 's1' })).toString('base64url')}.signature`;
/** `__catch(when)` stops the next change until it is let go: answered with what the server did when it was 'asked', or does when it is 'released'. */
const SERVER = `(() => {
  window.__deftAccessToken = ${JSON.stringify(TOKEN)};
  const people = { 'u-mei': 'Mei Tan', 'u-jonas': 'Jonas Weber' };
  const one = window.__task = { id: 't1', number: 1, title: 'Trim the covers', status: 'todo', priority: 'p2', assignee_id: 'u-mei', due_date: '2026-03-10T00:00:00.000Z', project_prefix: 'FEST', project_color: null, updated_at: '2026-03-01T00:00:00.000Z' };
  const newest = {}, gates = [];
  window.__patches = [];
  const same = (field, a, b) => (field.endsWith('_date') && a && b ? Date.parse(a) === Date.parse(b) : (a ?? null) === (b ?? null));
  const write = ({ change, expected, order }) => {
    if (window.__refuses) return window.__refuses;
    const fields = Object.keys(change), late = (field) => newest[field] > order.at;
    if (window.__order !== 'lost' && order && fields.every(late)) return { status: 409, body: { error: 'You changed this again later', code: 'CHANGED_LATER' } };
    const other = Object.keys(expected ?? {}).filter((field) => ![...expected[field], change[field]].some((value) => same(field, one[field], value)));
    if (other.length) return { status: 409, body: { error: 'This was changed by someone else meanwhile', code: 'FIELD_CHANGED', current: Object.fromEntries(other.map((field) => [field, one[field]])) } };
    if (order) for (const field of fields) newest[field] = Math.max(newest[field] ?? 0, order.at);
    const held = fields.filter((field) => same(field, one[field], change[field]));
    if (held.length === fields.length) return fields.includes('assignee_id') ? { body: { ...one, unchanged_fields: held } } : { status: 400, body: { error: 'No fields to update', code: 'NO_CHANGE' } };
    window.__set(change);
    return { body: { ...one, ...(window.__notice && { agent_dispatch_notice: { message: window.__notice } }) } };
  };
  window.__set = (values) => Object.assign(one, values, values.due_date && { due_date: new Date(values.due_date).toISOString() }, { updated_at: new Date(Date.parse(one.updated_at) + 1000).toISOString() });
  window.__catch = (when) => gates.push({ when }) - 1;
  window.__release = (gate) => gates[gate].answer();
  window.__caught = (gate) => Boolean(gates[gate].answer);
  window.__deftApiOverride = (method, bare) => {
    if (bare === '/api/calendar') return { body: { tasks: one.due_date ? [{ ...one }] : [], events: [], notes: [], reminders: [], documents: [] } };
    if (bare === '/api/members') return { body: Object.entries(people).map(([id, name]) => ({ id, name, kind: 'human' })) };
    if (bare === '/api/task-views/rows') return { body: { rows: [{ id: 't1', key: 'FEST-1', title: one.title, status: one.status, priority: one.priority, due_date: one.due_date,
      assignee: people[one.assignee_id] ? { id: one.assignee_id, name: people[one.assignee_id] } : null, assignee_hidden: Boolean(one.assignee_id) && !people[one.assignee_id],
      project: { id: 'p1', name: 'Fest' }, allowed_next_statuses: ['backlog', 'todo', 'in_progress', 'done'].filter((status) => status !== one.status) }] } };
    if (method !== 'PATCH') return { body: [] };
    const sent = { change: window.__deftLastPatch, expected: window.__deftLastExpected, order: window.__deftLastOrder };
    window.__patches.push(sent);
    const gate = gates.find((other) => !other.answer);
    if (!gate) return write(sent);
    const asked = gate.when === 'asked' && write(sent);
    return new Promise((resolve) => { gate.answer = () => resolve(asked || write(sent)); });
  };
})()`;

let browser: any, js = '', css = '';
before(async () => {
  css = await appStyles(['src/app/(app)/calendar/page.tsx', 'src/components/calendar', 'src/components/controls', 'src/components/overlay-primitives.tsx', 'src/components/documents/task-view-node.tsx', 'src/components/task-card-unified.tsx']);
  js = (await build({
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
  })).outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(() => browser?.close());

async function open(t: any, at: string) {
  const page = await browser.newPage({ timezoneId: 'UTC', viewport: { width: 1440, height: 900 } });
  t.after(() => page.close());
  await page.clock.install({ time: new Date('2026-03-20T12:00:00Z') });
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => (route.request().url().startsWith(`${ORIGIN}/`) ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort()));
  await page.goto(`${ORIGIN}${at}`);
  await page.evaluate(SERVER);
  await page.addScriptTag({ content: js });
  page.setDefaultTimeout(6_000);
  return { page, errors };
}
type Page = any;
const held = (page: Page, field: string): Promise<string | null> => page.evaluate((name: string) => (window as any).__task[name], field);
const patches = (page: Page): Promise<Array<{ change: any; expected: any; order: any }>> => page.evaluate(() => (window as any).__patches);
const sentAll = (page: Page, count: number) => page.waitForFunction((n: number) => (window as any).__patches.length === n, count);
const unsaved = (page: Page): Promise<unknown[]> => page.evaluate(() => (window as any).__unsaved());
/** What somebody else saves; the page is told of nothing. */
const theirs = (page: Page, values: object) => page.evaluate((given: object) => (window as any).__set(given), values);
const catchNext = async (page: Page, when: 'asked' | 'released' = 'released') => {
  const gate: number = await page.evaluate((how: string) => (window as any).__catch(how), when);
  return {
    caught: () => page.waitForFunction((one: number) => (window as any).__caught(one), gate),
    release: () => page.evaluate((one: number) => (window as any).__release(one), gate),
  };
};
/** What has arrived is on the screen. */
const drawn = (page: Page) => page.evaluate(async () => { for (let i = 0; i < 6; i += 1) await new Promise((done) => requestAnimationFrame(done)); });
/** A change without an answer holds the next one of its task for a while. */
const pastTheWait = (page: Page) => page.clock.fastForward(16_000);

type Place = {
  at: string; ready: (page: Page) => Promise<unknown>; field: string;
  /** Three values: the one it has, and two others. */
  was: string; there: string; third: string;
  choose: (page: Page, value: string) => Promise<void>; shows: (page: Page, value: string) => Promise<unknown>;
  /** What the screen says: nothing, that somebody else chose `now` in place of `wanted`, and any other refusal. */
  said: (page: Page) => Promise<string>; quiet: string; changed: (now: string, wanted: string) => string; refused: string; lost: string;
};
const day = (page: Page, date: string) => page.locator('.cursor-pointer:not([data-outside])').filter({ has: page.locator('.deft-num', { hasText: new RegExp(`^${Number(date.slice(8, 10))}$`) }) });
const inDocument = (field: 'status' | 'assignee_id', name: string, words: Record<string, string>, values: [string, string, string], refused: string): Place => ({
  at: '/d/doc1', ready: (page) => page.getByRole('link', { name: 'Trim the covers' }).waitFor(), field, was: values[0], there: values[1], third: values[2],
  choose: async (page, value) => {
    await page.getByRole('button', { name: new RegExp(`^${name} of FEST-1`) }).click();
    await page.getByRole('menuitemradio', { name: words[value], exact: true }).click();
  },
  shows: (page, value) => page.getByRole('button', { name: `${name} of FEST-1: ${words[value]}`, exact: true }).waitFor(),
  said: (page) => page.locator('[data-task-view]').evaluate((view: HTMLElement) => view.textContent!.split('Trim the covers')[0]!.replace(/^Tasks|Edit view|FEST-1/g, '')),
  quiet: '', changed: (now, wanted) => `${name} was changed to “${words[now]}” meanwhile, so “${words[wanted]}” was not saved.`, refused, lost: 'Could not reach the server. Check your connection and try again.',
});
const PLACES: Record<string, Place> = {
  'the day in the calendar': {
    at: '/calendar?view=month&date=2026-03-01', ready: (page) => page.getByText('Trim the covers').waitFor(), field: 'due_date', was: '2026-03-10', there: '2026-03-12', third: '2026-03-18',
    choose: async (page, value) => {
      // After a drop the dragged copy glides back over the task, and would take the next press for itself.
      await page.waitForFunction(() => [...document.querySelectorAll('[style*="position: fixed"]')].every((copy) => !copy.textContent!.includes('Trim the covers')));
      const from = await page.locator('.deft-cal-task').boundingBox(), to = await day(page, value).boundingBox();
      await page.mouse.move(from.x + 20, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(from.x + 40, from.y + from.height / 2 + 4, { steps: 3 });
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
      await page.mouse.up();
      await drawn(page);
    },
    shows: (page, value) => day(page, value).getByText('Trim the covers').waitFor(),
    said: (page) => page.locator('[role="status"]:not([id^="DndLiveRegion"])').allTextContents().then((all: string[]) => all.join('')),
    quiet: '', changed: (now, wanted) => `Due date was changed to “Mar ${Number(now.slice(8))}, 2026” meanwhile, so “Mar ${Number(wanted.slice(8))}, 2026” was not saved.`, refused: "Couldn't reschedule the task", lost: "Couldn't reschedule the task",
  },
  'the status in a document': inDocument('status', 'Status', { todo: 'To Do', done: 'Done', backlog: 'Backlog' }, ['todo', 'done', 'backlog'], 'The project is locked'),
  'the assignee in a document': inDocument('assignee_id', 'Assignee', { 'u-mei': 'Mei Tan', 'u-jonas': 'Jonas Weber', '': 'Unassigned' }, ['u-mei', 'u-jonas', ''], 'The project is locked'),
};
const holds = async (page: Page, { field }: Place) => { const now = await held(page, field) ?? ''; return field === 'due_date' ? now.slice(0, 10) : now; };
const saying = async (page: Page, place: Place, words: string) => {
  for (let i = 0; i < 40; i += 1) { if ((await place.said(page)).includes(words)) return; await drawn(page); }
  assert.fail(`${words} / ${await place.said(page)}`);
};

for (const [name, place] of Object.entries(PLACES)) {
  const { was, there, third } = place;
  const start = async (t: any, order = 'kept') => {
    const opened = await open(t, place.at);
    await place.ready(opened.page);
    await opened.page.evaluate((how: string) => { (window as any).__order = how; }, order);
    return opened;
  };

  test(`${name}: a change says when it was made and what it replaces, and is asked about until it is saved`, async (t) => {
    const { page, errors } = await start(t);
    const slow = await catchNext(page);
    await place.choose(page, there);
    await slow.caught();
    assert.deepEqual(await unsaved(page), [{ kind: 'task', id: 't1' }]);
    const [{ change, expected, order }] = await patches(page) as [any];
    assert.equal(change[place.field], there);
    assert.equal(String(expected[place.field][0]).slice(0, 10), was);
    assert.equal(typeof order.at, 'number');
    await slow.release();
    await place.shows(page, there);
    assert.equal(await holds(page, place), there);
    assert.deepEqual(await unsaved(page), []);
    assert.deepEqual(errors, []);
  });

  for (const order of ['kept', 'lost']) {
    test(`${name}: changed back while the change is on its way, it stays as chosen last${order === 'lost' ? ', also when the server was started again' : ''}`, async (t) => {
      const { page, errors } = await start(t, order);
      const slow = await catchNext(page);
      await place.choose(page, there);
      await slow.caught();
      await place.choose(page, was);
      await pastTheWait(page);
      await sentAll(page, 2);
      await slow.release();
      if (order === 'lost') await sentAll(page, 3);
      await drawn(page);
      await place.shows(page, was);
      assert.equal(await holds(page, place), was);
      assert.ok(!(await place.said(page)).includes('not saved') && !(await place.said(page)).includes('Couldn'), await place.said(page));
      assert.deepEqual(await unsaved(page), []);
      assert.deepEqual(errors, []);
    });
  }

  test(`${name}: of two changes at once the later one counts, and goes second`, async (t) => {
    const { page, errors } = await start(t);
    const slow = await catchNext(page, 'asked');
    await place.choose(page, there);
    await slow.caught();
    await place.choose(page, third);
    await drawn(page);
    assert.equal((await patches(page)).length, 1, 'the second waits for the first');
    await slow.release();
    await sentAll(page, 2);
    await place.shows(page, third);
    assert.equal(await holds(page, place), third);
    assert.deepEqual(errors, []);
  });

  test(`${name}: the value it holds already is no failure and says nothing`, async (t) => {
    const { page } = await start(t);
    await theirs(page, { [place.field]: there });
    await place.choose(page, there);
    await sentAll(page, 1);
    await place.shows(page, there);
    await drawn(page);
    assert.equal(await place.said(page), place.quiet);
  });

  test(`${name}: what somebody else chose meanwhile stays, and the screen says so and shows it`, async (t) => {
    const { page } = await start(t);
    await theirs(page, { [place.field]: third || null });
    await place.choose(page, there);
    if (third) await saying(page, place, place.changed(third, there));
    else await saying(page, place, 'Assignee was cleared meanwhile, so “Jonas Weber” was not saved.');
    await place.shows(page, third);
    assert.equal(await holds(page, place), third);
    // The next choice stands on what it shows now.
    await place.choose(page, there);
    await place.shows(page, there);
    assert.equal(await holds(page, place), there);
  });

  test(`${name}: any other refusal is said as ever, and not when something later was chosen`, async (t) => {
    const { page } = await start(t);
    const refuse = (answer: unknown) => page.evaluate((given: unknown) => { (window as any).__refuses = given; }, answer);
    await refuse({ status: 400, body: { error: 'The project is locked', code: 'LOCKED' } });
    await place.choose(page, there);
    await saying(page, place, place.refused);
    await place.shows(page, was);
    await page.clock.fastForward(4_000);
    await refuse('network-error');
    await place.choose(page, there);
    await saying(page, place, place.lost);
    await place.shows(page, was);
    await page.clock.fastForward(4_000);
    await refuse({ status: 400, body: { error: 'The project is locked', code: 'LOCKED' } });
    const slow = await catchNext(page, 'asked');
    await place.choose(page, there);
    await slow.caught();
    await place.choose(page, third);
    await refuse(null);
    await slow.release();
    await place.shows(page, third);
    assert.ok(!(await place.said(page)).includes(place.refused));
    assert.equal(await holds(page, place), third);
  });
}

test('the next change in a document stands on the rows as they were read last', async (t) => {
  const { page } = await open(t, PLACES['the status in a document']!.at);
  const place = PLACES['the status in a document']!;
  await place.ready(page);
  const { choose, shows } = place;
  await choose(page, 'done');
  await shows(page, 'done');
  // Somebody else takes it back, and the rows are read again before the next choice.
  await theirs(page, { status: 'todo' });
  await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't1', changed_fields: ['status'] }));
  await page.clock.fastForward(2_000);
  await shows(page, 'todo');
  await choose(page, 'backlog');
  await shows(page, 'backlog');
  assert.deepEqual((await patches(page)).at(-1)!.expected, { status: ['todo'] });
  assert.equal(await place.said(page), '');
});

test('a task whose assignee may not be named is given to somebody without a word about who had it', async (t) => {
  const { page } = await open(t, '/d/doc1');
  await page.evaluate(() => (window as any).__set({ assignee_id: 'u-hidden' }));
  await page.evaluate(() => (window as any).__deftDeliver('task:updated', { id: 't1' }));
  await page.clock.fastForward(2_000);
  await page.getByRole('button', { name: 'Assignee of FEST-1: Assigned', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Jonas Weber' }).click();
  await page.getByRole('button', { name: 'Assignee of FEST-1: Jonas Weber' }).waitFor();
  assert.deepEqual([(await patches(page))[0]!.expected, await held(page, 'assignee_id')], [undefined, 'u-jonas']);
});
