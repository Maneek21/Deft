import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The real Calendar page in a browser with the API replaced: what each view shows of a day, and what a press does.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';

const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { setUserTimezone } from '@/lib/time';
import { deliver } from '@/lib/socket';
import { AuthContext } from '@/lib/auth-context';
import CalendarPage from ${JSON.stringify(path.join(web, 'src/app/(app)/calendar/page.tsx'))};
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
setUserTimezone(window.__zone);
window.__deftDeliver = deliver;
createRoot(document.getElementById('root')).render(createElement('div', { style: { height: '100vh', display: 'flex' } },
  createElement(AuthContext.Provider, { value: { sessionCacheScope: 'mounted-session' } }, createElement(CalendarPage))));`;

const event = (id: string, title: string, start: string, end: string, more: Record<string, unknown> = {}) => ({
  id, title, body: null, event_type: 'calendar_event', url: null, source: 'native', viewer_is_owner: true, documents: [], timestamp: start,
  metadata: { start, end, attendees: [], status: 'confirmed', ...more },
});

let browser: any, js = '', css = '';
before(async () => {
  css = await appStyles(['src/app/(app)/calendar/page.tsx', 'src/components/calendar', 'src/components/controls', 'src/components/overlay-primitives.tsx', 'src/components/page-header.tsx', 'src/components/segmented-tabs.tsx', 'src/components/task-card-unified.tsx']);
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

/** The page at `address`, on 20 March 2026 at noon UTC, with what the API gives. */
async function calendar(address: string, data: Record<string, unknown[]> = {}, { zone = 'UTC', phone = false } = {}) {
  const page = await browser.newPage({ timezoneId: zone, ...(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } }) });
  await page.clock.setFixedTime(new Date('2026-03-20T12:00:00Z'));
  await page.addInitScript((name: string) => { (window as any).__zone = name; }, zone);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => (route.request().url().startsWith(`${ORIGIN}/`) ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort()));
  await page.goto(`${ORIGIN}/calendar?${address}`);
  await page.evaluate((given: Record<string, unknown[]>) => {
    (window as any).__deftApiOverride = (method: string, bare: string) => {
      if (bare === '/api/calendar') return { body: { tasks: [], events: [], notes: [], reminders: [], documents: [], ...given } };
      if (bare === '/api/calendar/briefs') return { body: { briefs: [] } };
      if (bare.endsWith('/reminder')) return { body: { minutes_before: null, next_at: null } };
      if (bare === '/api/drives') return { body: { drives: [] } };
      if (method.toUpperCase() !== 'GET') return { body: { id: 'made' }, status: 200 };
      return { body: [] };
    };
  }, data);
  await page.addScriptTag({ content: js });
  page.setDefaultTimeout(6_000);
  await page.locator('[role="tabpanel"]:not(:has([aria-label="Loading calendar"]))').waitFor();
  return { page, errors, done: async () => { assert.deepEqual(errors, []); await page.close(); } };
}

test('a trip of three days is on each of them in Month and Week, and its window names the last', async () => {
  const trip = event('trip', 'Trip to Porto', '2026-03-10T09:00:00.000Z', '2026-03-12T16:00:00.000Z');
  const { page, done } = await calendar('view=month&date=2026-03-01', { events: [trip] });
  const chips = page.getByRole('button', { name: /Trip to Porto/ });
  assert.equal(await chips.count(), 3);
  assert.match(await chips.first().innerText(), /9:00 AM/);
  assert.doesNotMatch(await chips.nth(1).innerText(), /9:00/, 'a later day does not repeat the start');
  await chips.nth(2).click();
  const dialog = page.getByRole('dialog', { name: 'Trip to Porto' });
  await dialog.getByText('Tuesday, March 10, 2026 – Thursday, March 12, 2026').waitFor();
  await dialog.getByText('Mar 10, 9:00 AM – Mar 12, 4:00 PM').waitFor();
  await done();

  const week = await calendar('view=week&date=2026-03-11', { events: [trip] });
  // Longer than a day, it is above the hours on each day, with its start and its end: a box from midnight would hide its title.
  assert.equal(await week.page.getByTestId('week-event').count(), 0);
  assert.deepEqual(await week.page.getByTestId('week-all-day-event').evaluateAll((all: HTMLElement[]) => all.map((one) => [one.parentElement!.getAttribute('data-all-day'), one.innerText])),
    [['2026-03-10', '9:00 AM Trip to Porto'], ['2026-03-11', 'Trip to Porto'], ['2026-03-12', 'Until 4:00 PM Trip to Porto']]);
  await week.done();

  const day = await calendar('view=day&date=2026-03-12', { events: [trip, event('night', 'Night train', '2026-03-11T22:00:00.000Z', '2026-03-12T07:00:00.000Z')] });
  assert.match(await day.page.getByTestId('day-all-day').innerText(), /Trip to Porto\s+Until 4:00 PM/);
  // Shorter than a day, it is in the hours of both days.
  assert.deepEqual(await day.page.getByTestId('day-event').evaluateAll((all: HTMLElement[]) => all.map((box) => [box.getAttribute('aria-label'), box.offsetTop, box.offsetHeight])),
    [['Night train, Mar 11, 10:00 PM – Mar 12, 7:00 AM', 0, 420]]);
  await day.done();
});

test('"+N more" says the time its first event has on that day, in Week and Day', async () => {
  // Enough night trains to fold in Week and on a phone, and as many meetings that begin on the day itself.
  const events = Array.from({ length: 9 }, (_, i) => [
    event(`night-${i}`, `Night train ${i}`, '2026-03-11T22:00:00.000Z', '2026-03-12T07:00:00.000Z'),
    event(`talk-${i}`, `Talk ${i}`, '2026-03-12T10:00:00.000Z', '2026-03-12T11:00:00.000Z'),
  ]).flat();
  const names = (page: any, id: string) => page.getByTestId(id).evaluateAll((all: HTMLElement[]) => all.map((one) => [one.getAttribute('aria-label')!.replace(/^\d+/, 'N'), one.title === one.getAttribute('aria-label')]));
  const week = await calendar('view=week&date=2026-03-12', { events });
  await week.page.getByTestId('week-event-more').nth(2).waitFor();
  assert.deepEqual(await names(week.page, 'week-event-more'), [['N more events at 10:00 PM', true], ['N more events at 12:00 AM', true], ['N more events at 10:00 AM', true]]);
  await week.done();
  const day = await calendar('view=day&date=2026-03-12', { events }, { phone: true });
  await day.page.getByTestId('day-event-more').nth(1).waitFor();
  assert.deepEqual(await names(day.page, 'day-event-more'), [['N more events at 12:00 AM', true], ['N more events at 10:00 AM', true]]);
  await day.done();
});

const address = (page: any) => page.evaluate(() => window.location.search);
const openView = async (page: any, name: string, search: string) => {
  await page.getByRole('tab', { name, exact: true }).click();
  await page.waitForFunction((wanted: string) => window.location.search === wanted, search).catch(async () => assert.equal(await address(page), search));
};

test('Week and Day open on the day that was looked at', async () => {
  const february = await calendar('view=month&date=2026-02-01');
  await openView(february.page, 'Week', '?view=week&date=2026-02-01');
  await openView(february.page, 'Month', '?view=month&date=2026-02-01');
  // The chosen day, from Month and from Week.
  await february.page.locator('[role="tabpanel"] .cursor-pointer').filter({ hasText: /^17$/ }).click();
  await openView(february.page, 'Week', '?view=week&date=2026-02-17');
  await openView(february.page, 'Day', '?view=day&date=2026-02-17');
  // Back through Month, the same day; Week and Day keep the day between them.
  await openView(february.page, 'Month', '?view=month&date=2026-02-01');
  await openView(february.page, 'Day', '?view=day&date=2026-02-17');
  await february.page.getByRole('button', { name: 'Next calendar period' }).click();
  await openView(february.page, 'Week', '?view=week&date=2026-02-18');
  await february.page.getByRole('button', { name: 'Wed 18' }).click();
  await openView(february.page, 'Day', '?view=day&date=2026-02-18');
  await february.done();

  const march = await calendar('view=month&date=2026-03-01');
  await openView(march.page, 'Day', '?view=day&date=2026-03-20');
  await openView(march.page, 'Month', '?view=month&date=2026-03-01');
  // A day of the next month at the end of the grid.
  await march.page.locator('[data-outside]').filter({ hasText: /^2$/ }).click();
  await openView(march.page, 'Day', '?view=day&date=2026-04-02');
  await march.done();
});

/** The cell of a day of the month shown. */
const cell = (page: any, day: number) => page.locator('[role="tabpanel"] .cursor-pointer:not([data-outside])').filter({ hasText: new RegExp(`^${day}(?!\\d)`) });

test('a press on an event opens only the event; a double press on a day opens that day', async () => {
  const { page, done } = await calendar('view=month&date=2026-03-01', { events: [event('talk', 'Budget talk', '2026-03-24T10:00:00.000Z', '2026-03-24T11:00:00.000Z')],
    reminders: [{ id: 'r', message: 'Call the hotel', remind_at: '2026-03-25T09:00:00.000Z', is_sent: false }] });
  const panel = page.locator('aside');
  await page.getByRole('button', { name: /Budget talk/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Budget talk' });
  await dialog.waitFor();
  assert.equal(await panel.count(), 0, 'the list of the day stays closed');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await dialog.waitFor({ state: 'detached' });

  // The list of the day slides in after the first press, so another day is under the pointer at the second one.
  for (const [day, name] of [[27, 'Friday, March 27, 2026'], [28, 'Saturday, March 28, 2026']] as const) {
    const box = await cell(page, day).boundingBox();
    const [x, y] = [box.x + 20, box.y + box.height - 10];
    await page.mouse.move(x, y);
    await page.mouse.down({ clickCount: 1 });
    await page.mouse.up({ clickCount: 1 });
    await panel.getByText(name).waitFor();
    // Another day, or for the last column the list itself.
    assert.notEqual(await page.evaluate(([left, top]: number[]) => document.elementFromPoint(left!, top!)?.closest('.cursor-pointer')?.textContent, [x, y]), String(day));
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await page.waitForFunction(() => window.location.search.startsWith('?view=day'));
    assert.equal(await address(page), `?view=day&date=2026-03-${day}`);
    await openView(page, 'Month', '?view=month&date=2026-03-01');
  }
  await done();
});

test('one press shows the list of a day, the next one another day or closes it', async () => {
  const { page, done } = await calendar('view=month&date=2026-03-01', { reminders: [{ id: 'r', message: 'Call the hotel', remind_at: '2026-03-25T09:00:00.000Z', is_sent: false }] });
  const panel = page.locator('aside');
  await cell(page, 24).click();
  await panel.getByText('Tuesday, March 24, 2026').waitFor();
  // A press on what cannot be opened is one on its day.
  await page.getByRole('button', { name: /Call the hotel/ }).click();
  await panel.getByText('Wednesday, March 25, 2026').waitFor();
  await cell(page, 25).click({ position: { x: 5, y: 90 } });
  await panel.waitFor({ state: 'detached' });
  await done();
});

const DAY_ITEMS = {
  tasks: [{ id: 't', number: 12, title: 'Send the menu', status: 'todo', priority: 'p2', project_prefix: 'FEST', project_color: null, due_date: '2026-03-25T00:00:00.000Z' }],
  documents: [{ id: 'doc', title: 'Run sheet', icon: null, created_at: '2026-03-25T08:00:00.000Z' }],
  // 20:30 in New York on the 25th.
  reminders: [{ id: 'r', message: 'Call the hotel', remind_at: '2026-03-26T00:30:00.000Z', is_sent: false }],
};

test('Week and Day show the reminders of a day, with their time', async () => {
  const week = await calendar('view=week&date=2026-03-25', DAY_ITEMS, { zone: 'America/New_York' });
  const reminder = week.page.locator('[data-all-day="2026-03-25"]').getByRole('button', { name: 'Reminder, 8:30 PM, Call the hotel' });
  await reminder.focus();
  await week.page.keyboard.press('Enter');
  await week.page.locator('aside').getByText('Call the hotel').waitFor();
  await week.done();

  for (const phone of [false, true]) {
    const day = await calendar('view=day&date=2026-03-25', DAY_ITEMS, { zone: 'America/New_York', phone });
    assert.match(await day.page.getByTestId('day-reminders').innerText(), /Reminders · 1\s+8:30 PM\s+Call the hotel/);
    assert.equal(await day.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await day.done();
  }
});

test('Week: a task and a document in the all-day row are links', async () => {
  const { page, done } = await calendar('view=week&date=2026-03-25', DAY_ITEMS);
  const row = page.locator('[data-all-day="2026-03-25"]');
  assert.equal(await row.getByRole('link', { name: 'Send the menu' }).getAttribute('href'), '/tasks?task=FEST-12');
  assert.equal(await row.getByRole('link', { name: 'Run sheet' }).getAttribute('href'), '/d/doc');
  await done();
});

test('an hour before midnight is proposed until midnight of the next day', async () => {
  // The clocks change in New York on 8 March 2026.
  const { page, done } = await calendar('view=day&date=2026-03-08', {}, { zone: 'America/New_York' });
  const slot = page.getByTestId('day-time-grid').locator('.cursor-pointer');
  await slot.nth(23).click();
  const form = page.getByRole('dialog', { name: 'New event' });
  const fields = async () => Promise.all(['Date', 'Start', 'End date', 'End'].map((label) => form.getByLabel(label, { exact: true }).inputValue()));
  assert.deepEqual(await fields(), ['2026-03-08', '23:00', '2026-03-09', '00:00']);
  // The end stays with its day when that changes.
  await form.getByLabel('Date', { exact: true }).fill('2026-12-31');
  assert.deepEqual(await fields(), ['2026-12-31', '23:00', '2027-01-01', '00:00']);
  await form.getByLabel('Date', { exact: true }).fill('2026-03-08');
  await form.getByLabel('Title').fill('Late call');
  await form.getByRole('button', { name: 'Create event' }).click();
  await form.waitFor({ state: 'detached' });
  const sent = await page.evaluate(() => (window as any).__deftLastPost);
  assert.deepEqual([sent.start, sent.end], ['2026-03-09T03:00:00.000Z', '2026-03-09T04:00:00.000Z']);

  await slot.nth(22).click();
  assert.deepEqual(await fields(), ['2026-03-08', '22:00', '2026-03-08', '23:00']);
  await done();
});

test('an event moved on another device shows when the page is looked at again, and when the connection is back', async () => {
  const { page, done } = await calendar('view=month&date=2026-03-01', { events: [event('call', 'Print call', '2026-03-10T09:00:00.000Z', '2026-03-10T10:00:00.000Z')] });
  const renamed = (title: string) => page.evaluate((name: string) => {
    const w = window as any, before = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, bare: string) => {
      const answer = before(method, bare);
      return bare === '/api/calendar' ? { body: { ...answer.body, events: answer.body.events.map((one: object) => ({ ...one, title: name })) } } : answer;
    };
  }, title);
  await page.getByRole('button', { name: /Print call/ }).waitFor();
  await renamed('Paper call');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('button', { name: /Paper call/ }).waitFor({ timeout: 3_000 });
  await renamed('Ink call');
  await page.evaluate(() => { const w = window as any; w.__deftDeliver('disconnect', 'transport close'); w.__deftDeliver('presence:init', []); });
  // Each window waits up to three seconds of its own first (lib/connection-return.ts).
  await page.getByRole('button', { name: /Ink call/ }).waitFor({ timeout: 8_000 });
  await done();
});

/** From now on each read of the calendar waits until `answer` lets it go, by its number (the first is 1). */
async function holdReads(page: any) {
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    w.__reads = [];
    w.__deftApiOverride = (method: string, bare: string, full: string) => (bare === '/api/calendar'
      ? new Promise((resolve) => { w.__reads.push({ full, resolve }); }) : before(method, bare, full));
  });
  return {
    begun: (count: number) => page.waitForFunction((wanted: number) => (window as any).__reads.length === wanted, count),
    from: (read: number) => page.evaluate((at: number) => new URL((window as any).__reads[at - 1].full, 'http://x').searchParams.get('from'), read),
    /** Lets one read go, with these events or as a failure, and waits until the page has taken it. */
    answer: (read: number, events: unknown[] | 'failure') => page.evaluate(async ([at, given]: [number, unknown[] | 'failure']) => {
      (window as any).__reads[at - 1].resolve(given === 'failure' ? { status: 500, body: {} }
        : { body: { tasks: [], events: given, notes: [], reminders: [], documents: [] } });
      await new Promise((done) => setTimeout(done, 150));
    }, [read, events]),
  };
}
const APRIL = event('april', 'April fair', '2026-04-15T09:00:00.000Z', '2026-04-15T10:00:00.000Z');
const MAY = event('may', 'May market', '2026-05-15T09:00:00.000Z', '2026-05-15T10:00:00.000Z');
const next = (page: any) => page.getByRole('button', { name: 'Next calendar period' }).click();
const shows = (page: any, name: string) => page.getByRole('button', { name: new RegExp(name) }).count();
const loadingShown = (page: any) => page.getByRole('status', { name: 'Loading calendar' }).count();
const errorShown = (page: any) => page.getByText(/Couldn't load the calendar/).count();

test('two months on quickly: the answer for the month passed by, late, does not take the place of the one shown', async () => {
  const { page, done } = await calendar('view=month&date=2026-03-01');
  const reads = await holdReads(page);
  await next(page);
  await reads.begun(1);
  await next(page);
  await reads.begun(2);
  await reads.answer(2, [MAY]);
  assert.equal(await shows(page, 'May market'), 1);
  await reads.answer(1, [APRIL]);
  assert.equal(await shows(page, 'May market'), 1);
  await done();
});

test('a read that was overtaken and fails late shows no error', async () => {
  const { page, done } = await calendar('view=month&date=2026-03-01');
  const reads = await holdReads(page);
  await next(page);
  await reads.begun(1);
  await next(page);
  await reads.begun(2);
  await reads.answer(2, [MAY]);
  await reads.answer(1, 'failure');
  assert.equal(await errorShown(page), 0);
  assert.equal(await shows(page, 'May market'), 1);
  await done();
});

test('the calendar loads until the newest read has ended, not the one before it', async () => {
  const { page, done } = await calendar('view=month&date=2026-03-01');
  const reads = await holdReads(page);
  await next(page);
  await reads.begun(1);
  await next(page);
  await reads.begun(2);
  await reads.answer(1, [APRIL]);
  assert.equal(await loadingShown(page), 1);
  await reads.answer(2, 'failure');
  assert.equal(await loadingShown(page), 0);
  assert.equal(await errorShown(page), 1);
  // "Try again" reads once more, and a read in the background that begins meanwhile ends the loading in its place.
  await page.getByRole('button', { name: 'Try again' }).click();
  await reads.begun(3);
  assert.equal(await loadingShown(page), 1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await reads.begun(4);
  await reads.answer(4, [MAY]);
  assert.deepEqual([await loadingShown(page), await errorShown(page), await shows(page, 'May market')], [0, 0, 1]);
  await reads.answer(3, []);
  assert.equal(await shows(page, 'May market'), 1);
  await done();
});

test('of two reads of one month the later one counts', async () => {
  const { page, done } = await calendar('view=month&date=2026-04-01', { events: [APRIL] });
  const reads = await holdReads(page);
  for (const read of [1, 2]) {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await reads.begun(read);
  }
  await reads.answer(2, [{ ...APRIL, title: 'Spring fair' }]);
  await reads.answer(1, [APRIL]);
  assert.equal(await shows(page, 'Spring fair'), 1);
  await done();
});

test('an event deleted in the month before: what is read after it is the month that is shown', async () => {
  const { page, done } = await calendar('view=month&date=2026-04-01', { events: [APRIL] });
  const reads = await holdReads(page);
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    w.__deftApiOverride = (method: string, bare: string, full: string) => (method === 'DELETE'
      ? new Promise((resolve) => { w.__deleted = () => resolve({ body: {} }); }) : before(method, bare, full));
  });
  await page.getByRole('button', { name: /April fair/ }).click();
  const dialog = page.getByRole('dialog', { name: 'April fair' });
  await dialog.getByRole('button', { name: 'Delete' }).click();
  const sure = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: 'Delete this event?' }));
  await sure.getByRole('button', { name: 'Delete' }).click();
  await page.waitForFunction(() => Boolean((window as any).__deleted));
  await sure.waitFor({ state: 'detached' });
  await dialog.getByRole('button', { name: 'Close' }).click();
  await dialog.waitFor({ state: 'detached' });
  await next(page);
  await reads.begun(1);
  await page.evaluate(() => (window as any).__deleted());
  await reads.begun(2);
  assert.equal(await reads.from(2), await reads.from(1));
  await reads.answer(2, [MAY]);
  await reads.answer(1, [MAY]);
  assert.equal(await shows(page, 'May market'), 1);
  await done();
});

test('the briefs of the month before, late, do not take the place of those shown', async () => {
  const { page, done } = await calendar('view=month&date=2026-04-01', { events: [APRIL] });
  const reads = await holdReads(page);
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    w.__briefs = {};
    w.__deftApiOverride = (method: string, bare: string, full: string) => (bare === '/api/calendar/briefs'
      ? new Promise((resolve) => {
        const id = new URL(full, 'http://x').searchParams.get('event_ids')!;
        w.__briefs[id] = () => resolve({ body: { briefs: [{ id, event_id: id, brief_text: `Read for ${id}`, created_at: '2026-03-20T12:00:00Z' }] } });
      }) : before(method, bare, full));
  });
  const asked = (id: string) => page.waitForFunction((one: string) => (window as any).__briefs[one], id);
  const answer = (id: string) => page.evaluate((one: string) => (window as any).__briefs[one](), id);
  // The month is read again, and its briefs with it; those are still on their way when the next month opens.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await reads.begun(1);
  await reads.answer(1, [APRIL]);
  await asked('april');
  await next(page);
  await reads.begun(2);
  await reads.answer(2, [MAY]);
  await asked('may');
  await answer('may');
  await page.getByRole('button', { name: /May market/ }).click();
  const dialog = page.getByRole('dialog', { name: 'May market' });
  await dialog.getByText('Read for may').waitFor();
  await answer('april');
  await page.waitForTimeout(200);
  assert.equal(await dialog.getByText('Read for may').count(), 1);
  // One that arrives live takes its place at once, as before.
  await page.evaluate(() => (window as any).__deftDeliver('meeting-brief:new', { event_id: 'may', brief_text: 'Told live' }));
  await dialog.getByText('Told live').waitFor();
  await done();
});
