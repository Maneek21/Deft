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

/** Until the page has drawn what it was given. */
const drawn = (page: any) => page.evaluate(async () => { for (let i = 0; i < 2; i += 1) await new Promise((done) => requestAnimationFrame(done)); });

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
    answer: async (read: number, events: unknown[] | 'failure') => {
      await page.evaluate(([at, given]: [number, unknown[] | 'failure']) => {
        (window as any).__reads[at - 1].resolve(given === 'failure' ? { status: 500, body: {} }
          : { body: { tasks: [], events: given, notes: [], reminders: [], documents: [] } });
      }, [read, events]);
      await drawn(page);
    },
  };
}
const APRIL = event('april', 'April fair', '2026-04-15T09:00:00.000Z', '2026-04-15T10:00:00.000Z');
const MAY = event('may', 'May market', '2026-05-15T09:00:00.000Z', '2026-05-15T10:00:00.000Z');
const next = (page: any) => page.getByRole('button', { name: 'Next calendar period' }).click();
const shows = (page: any, name: string) => page.getByRole('button', { name: new RegExp(name) }).count();
const appears = (page: any, name: string) => page.getByRole('button', { name: new RegExp(name) }).waitFor();
/** Reads the calendar again, as the page does when it is looked at again. */
const lookAgain = (page: any) => page.evaluate(() => window.dispatchEvent(new Event('focus')));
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
  await appears(page, 'May market');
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
  await appears(page, 'May market');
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
  await page.getByText(/Couldn't load the calendar/).waitFor();
  assert.equal(await loadingShown(page), 0);
  // "Try again" reads once more, and a read in the background that begins meanwhile ends the loading in its place.
  await page.getByRole('button', { name: 'Try again' }).click();
  await reads.begun(3);
  await page.getByRole('status', { name: 'Loading calendar' }).waitFor();
  await lookAgain(page);
  await reads.begun(4);
  await reads.answer(4, [MAY]);
  await appears(page, 'May market');
  assert.deepEqual([await loadingShown(page), await errorShown(page)], [0, 0]);
  await reads.answer(3, []);
  assert.equal(await shows(page, 'May market'), 1);
  await done();
});

test('of two reads of one month the later one counts', async () => {
  const { page, done } = await calendar('view=month&date=2026-04-01', { events: [APRIL] });
  const reads = await holdReads(page);
  for (const read of [1, 2]) {
    await lookAgain(page);
    await reads.begun(read);
  }
  await reads.answer(2, [{ ...APRIL, title: 'Spring fair' }]);
  await appears(page, 'Spring fair');
  await reads.answer(1, [APRIL]);
  assert.equal(await shows(page, 'Spring fair'), 1);
  await done();
});

test('of two reads of one month the older one shows until the newer one is there', async () => {
  const { page, done } = await calendar('view=month&date=2026-03-01');
  const reads = await holdReads(page);
  await next(page);
  await reads.begun(1);
  await lookAgain(page);
  await reads.begun(2);
  await reads.answer(1, [APRIL]);
  await appears(page, 'April fair');
  assert.equal(await loadingShown(page), 0);
  await reads.answer(2, [{ ...APRIL, title: 'Spring fair' }]);
  await appears(page, 'Spring fair');
  assert.equal(await shows(page, 'April fair'), 0);
  await done();
});

test('the newest read failed: the one before it, answered later, shows its events and takes the error away', async () => {
  const { page, done } = await calendar('view=month&date=2026-03-01');
  const reads = await holdReads(page);
  await next(page);
  await reads.begun(1);
  await lookAgain(page);
  await reads.begun(2);
  await reads.answer(2, 'failure');
  await page.getByText(/Couldn't load the calendar/).waitFor();
  assert.equal(await loadingShown(page), 0);
  await reads.answer(1, [APRIL]);
  await appears(page, 'April fair');
  assert.deepEqual([await loadingShown(page), await errorShown(page)], [0, 0]);
  await done();
});

/** From now on a change of this kind waits until it is given its answer. */
async function holdChange(page: any, method: string) {
  await page.evaluate((held: string) => {
    const w = window as any, before = w.__deftApiOverride;
    w.__deftApiOverride = (asked: string, bare: string, full: string) => (asked === held
      ? new Promise((resolve) => { w.__change = resolve; }) : before(asked, bare, full));
  }, method);
  return {
    sent: () => page.waitForFunction(() => Boolean((window as any).__change)),
    answer: (given: unknown) => page.evaluate((answer: unknown) => (window as any).__change(answer), given),
  };
}

const told = (words: string) => ({ ...APRIL, title: `April fair, ${words}`, body: `Told: ${words}` });
/** April with the window of its event, which was changed and left while that was being saved. `older` begins a read before it is saved. */
async function changedAndLeft(older = false) {
  const { page, done } = await calendar('view=month&date=2026-04-01', { events: [APRIL] });
  const reads = await holdReads(page);
  const change = await holdChange(page, 'PATCH');
  await page.getByRole('button', { name: /April fair/ }).click();
  await page.getByRole('dialog', { name: 'April fair' }).getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit event' });
  await edit.getByLabel('Description').fill('Bring the figures');
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await change.sent();
  await edit.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('dialog', { name: 'Leave without saving?' }).getByRole('button', { name: 'Leave' }).click();
  await page.getByRole('dialog', { name: 'April fair' }).waitFor();
  if (older) { await lookAgain(page); await reads.begun(1); }
  await change.answer({ status: 200, body: {} });
  await reads.begun(older ? 2 : 1);
  return { page, done, reads,
    window: (words: string) => page.getByRole('dialog', { name: `April fair, ${words}` }).getByText(`Told: ${words}`),
    // The window hides what is behind it from the names of buttons.
    grid: (words: string) => page.locator('#calendar-view').getByText(`April fair, ${words}`) };
}

test('an event changed and left while it was saved: its window shows what was saved', async () => {
  const { page, done, reads, window, grid } = await changedAndLeft();
  await reads.answer(1, [told('saved')]);
  await window('saved').waitFor();
  assert.equal(await grid('saved').count(), 1);
  // Once: what is read after that fills the calendar alone.
  await lookAgain(page);
  await reads.begun(2);
  await reads.answer(2, [told('later')]);
  await grid('later').waitFor();
  assert.equal(await window('saved').count(), 1);
  await done();
});

test('the window of an event changed and left takes what the calendar takes, never an older answer', async () => {
  const newer = await changedAndLeft();
  await lookAgain(newer.page);
  await newer.reads.begun(2);
  await newer.reads.answer(2, [told('newer')]);
  await newer.window('newer').waitFor();
  await newer.reads.answer(1, [told('saved')]);
  assert.deepEqual([await newer.window('newer').count(), await newer.grid('newer').count()], [1, 1]);
  await newer.done();

  // A read from before the change was saved fills the calendar and not the window.
  const older = await changedAndLeft(true);
  await older.reads.answer(1, [told('before')]);
  await older.grid('before').waitFor();
  assert.equal(await older.window('before').count(), 0);
  await older.reads.answer(2, [told('saved')]);
  await older.window('saved').waitFor();
  await older.done();
});

test('a task moved by hand and refused after the next month was opened: that month is read again', async () => {
  // A change of a task is sent for the session it was made in, so the token has to name one.
  const session = `x.${Buffer.from(JSON.stringify({ id: 'u-priya', org_id: 'org-1', sid: 's' })).toString('base64url')}.x`;
  const { page, done } = await calendar('view=month&date=2026-03-01', { tasks: [{ ...DAY_ITEMS.tasks[0], due_date: '2026-03-10T00:00:00.000Z' }] });
  const reads = await holdReads(page);
  const change = await holdChange(page, 'PATCH');
  await page.evaluate((token: string) => { localStorage.setItem('deft-access-token', token); (window as any).__deftAccessToken = token; }, session);
  const from = await page.locator('#calendar-view').getByText('Send the menu').boundingBox();
  const to = await cell(page, 12).boundingBox();
  await page.mouse.move(from.x + 10, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 30, from.y + from.height / 2, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
  await change.sent();
  // The drag library lets no click through for 50 ms after a drop. A timer of the page that starts later ends later.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 60)));
  await next(page);
  await reads.begun(1);
  await change.answer({ status: 409, body: { error: 'This was changed by someone else meanwhile', code: 'FIELD_CHANGED', current: { due_date: '2026-03-17T00:00:00.000Z' } } });
  await reads.begun(2);
  assert.equal(await reads.from(2), await reads.from(1));
  await reads.answer(2, [APRIL]);
  await appears(page, 'April fair');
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
  await appears(page, 'May market');
  await reads.answer(1, []);
  assert.equal(await shows(page, 'May market'), 1);
  await done();
});

test('an event deleted closes its own window, and not the one opened before the answer', async () => {
  const { page, done } = await calendar('view=month&date=2026-04-01', { events: [APRIL, event('choir', 'Choir night', '2026-04-16T09:00:00.000Z', '2026-04-16T10:00:00.000Z')] });
  const change = await holdChange(page, 'DELETE');
  const windowOf = (name: string) => page.getByRole('dialog', { name });
  const remove = async (name: string) => {
    await windowOf(name).getByRole('button', { name: 'Delete' }).click();
    const sure = windowOf('Delete this event?');
    await sure.getByRole('button', { name: 'Delete' }).click();
    await change.sent();
    await sure.waitFor({ state: 'detached' });
  };
  await page.getByRole('button', { name: /April fair/ }).click();
  await remove('April fair');
  await windowOf('April fair').getByRole('button', { name: 'Close' }).click();
  await windowOf('April fair').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: /Choir night/ }).click();
  await windowOf('Choir night').waitFor();
  const reads = await holdReads(page);
  await change.answer({ body: {} });
  await reads.begun(1);
  await drawn(page);
  assert.equal(await windowOf('Choir night').count(), 1);
  // One whose window is still open closes it.
  await page.evaluate(() => { (window as any).__change = undefined; });
  await remove('Choir night');
  await change.answer({ body: {} });
  await windowOf('Choir night').waitFor({ state: 'detached' });
  await done();
});

/** April, where each read of the briefs waits until it is let go, by the ids it asks for. */
async function holdBriefs() {
  const { page, done } = await calendar('view=month&date=2026-04-01', { events: [APRIL] });
  const reads = await holdReads(page);
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    w.__briefs = {};
    w.__deftApiOverride = (method: string, bare: string, full: string) => (bare === '/api/calendar/briefs'
      ? new Promise((resolve) => {
        const id = new URL(full, 'http://x').searchParams.get('event_ids')!;
        (w.__briefs[id] ??= []).push((words: string | null) => resolve(words === null ? { status: 500, body: {} } : { body: { briefs: [{ id, event_id: id, brief_text: words, created_at: '2026-03-20T12:00:00Z' }] } }));
      }) : before(method, bare, full));
  });
  return { page, done, reads,
    asked: (id: string, times = 1) => page.waitForFunction(([one, count]: [string, number]) => (window as any).__briefs[one]?.length === count, [id, times]),
    /** Lets one read of these go (the first is 1), with these words or, with null, as a failure. */
    answer: async (id: string, read = 1, words: string | null = `Read for ${id}`) => {
      await page.evaluate(([one, at, says]: [string, number, string | null]) => (window as any).__briefs[one][at - 1](says), [id, read, words]);
      await drawn(page);
    } };
}

test('a brief shows also when the calendar was read again before it was there', async () => {
  const { page, done, reads, asked, answer } = await holdBriefs();
  for (const read of [1, 2]) {
    await lookAgain(page);
    await reads.begun(read);
    await reads.answer(read, [APRIL]);
    await asked('april', read);
  }
  await answer('april');
  await page.getByRole('button', { name: /April fair/ }).click();
  await page.getByRole('dialog', { name: 'April fair' }).getByText('Read for april').waitFor();
  await done();
});

test('of two reads of the briefs of the same events the older one, late, does not take the place of the newer', async () => {
  const { page, done, reads, asked, answer } = await holdBriefs();
  for (const read of [1, 2]) {
    await lookAgain(page);
    await reads.begun(read);
    await reads.answer(read, [APRIL]);
    await asked('april', read);
  }
  await answer('april', 2, 'The newer brief');
  await page.getByRole('button', { name: /April fair/ }).click();
  const dialog = page.getByRole('dialog', { name: 'April fair' });
  await dialog.getByText('The newer brief').waitFor();
  await answer('april', 1, 'The older brief');
  assert.deepEqual([await dialog.getByText('The newer brief').count(), await dialog.getByText('The older brief').count()], [1, 0]);
  await done();
});

test('the newest read of the briefs failed: the one before it, answered later, is shown', async () => {
  const { page, done, reads, asked, answer } = await holdBriefs();
  for (const read of [1, 2]) {
    await lookAgain(page);
    await reads.begun(read);
    await reads.answer(read, [APRIL]);
    await asked('april', read);
  }
  await answer('april', 2, null);
  await answer('april', 1);
  await page.getByRole('button', { name: /April fair/ }).click();
  await page.getByRole('dialog', { name: 'April fair' }).getByText('Read for april').waitFor();
  await done();
});

test('the briefs of the month before, late, do not take the place of those shown', async () => {
  const { page, done, reads, asked, answer } = await holdBriefs();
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
  assert.equal(await dialog.getByText('Read for may').count(), 1);
  // One that arrives live takes its place at once, as before.
  await page.evaluate(() => (window as any).__deftDeliver('meeting-brief:new', { event_id: 'may', brief_text: 'Told live' }));
  await dialog.getByText('Told live').waitFor();
  await done();
});

test('the window of an event asks before it drops what was typed, and never without a reason', async () => {
  const own = { ...event('talk', 'Budget talk', '2026-03-24T10:00:00.000Z', '2026-03-24T11:00:00.000Z'), viewer_is_owner: true };
  const { page, done } = await calendar('view=month&date=2026-03-01', { events: [own] });
  const form = page.getByRole('dialog', { name: 'New event' });
  const question = page.getByRole('dialog', { name: 'Leave without saving?' });
  const cancel = () => form.getByRole('button', { name: 'Cancel' }).click();
  const openForm = () => page.getByRole('button', { name: 'New event' }).click();
  /** Whether the browser asks before the tab is closed or loaded again. */
  const tabAsks = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));

  await openForm();
  await form.waitFor();
  await cancel();
  await form.waitFor({ state: 'detached' });
  assert.equal(await question.count(), 0, 'nothing was typed');

  // What a choice taken back leaves behind out of sight is no change.
  await openForm();
  assert.equal(await tabAsks(), false);
  for (const [menu, choice] of [[/^Repeats:/, 'Every week'], [/^Ends:/, 'After a number of times'], [/^Repeats:/, 'Does not repeat']] as const) {
    await form.getByRole('button', { name: menu }).click();
    await page.getByRole('menuitemradio', { name: choice }).click();
  }
  await cancel();
  await form.waitFor({ state: 'detached' });

  await openForm();
  await form.getByLabel('Title').fill('Hall visit');
  assert.equal(await tabAsks(), true);
  for (const close of [cancel, () => page.keyboard.press('Escape'), () => form.getByRole('button', { name: 'Close' }).click()]) {
    await close();
    await question.getByText('What you filled in for this event will be lost.').waitFor();
    await question.getByRole('button', { name: 'Keep editing' }).click();
    await question.waitFor({ state: 'detached' });
    assert.equal(await form.getByLabel('Title').inputValue(), 'Hall visit');
  }
  // Escape in the question goes back to the form, not out of both.
  await cancel();
  await question.waitFor();
  await page.keyboard.press('Escape');
  await question.waitFor({ state: 'detached' });
  assert.equal(await form.count(), 1);
  await form.getByLabel('Title').fill('');
  await cancel();
  await form.waitFor({ state: 'detached' });

  await openForm();
  await form.getByLabel('Location').fill('Hall 2');
  await cancel();
  await question.getByRole('button', { name: 'Leave' }).click();
  await form.waitFor({ state: 'detached' });
  assert.equal(await tabAsks(), false);
  assert.equal(await page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.method !== 'GET').length), 0);

  // While it is being saved leaving asks too, and a refusal leaves the words in the window.
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    let asked = 0;
    w.__deftApiOverride = async (method: string, bare: string, ...rest: unknown[]) => {
      if (method !== 'POST' || bare !== '/api/events') return before(method, bare, ...rest);
      asked += 1;
      if (asked < 3) await new Promise((done) => { w.__answerNow = () => { w.__answerNow = null; done(null); }; });
      return asked === 1 ? { status: 503, body: { error: 'Try again in a moment', code: 'UNAVAILABLE' } } : before(method, bare, ...rest);
    };
  });
  await openForm();
  await form.getByLabel('Title').fill('Hall visit');
  await form.getByRole('button', { name: 'Create event' }).click();
  await form.getByRole('button', { name: 'Creating...' }).waitFor();
  await page.waitForFunction(() => (window as any).__answerNow);
  await page.keyboard.press('Escape');
  await question.getByText('This event is still being saved. If that fails after you leave, what you filled in is lost.').waitFor();
  assert.equal(await tabAsks(), true);
  await question.getByRole('button', { name: 'Keep editing' }).click();
  await page.evaluate(() => (window as any).__answerNow());
  await form.getByRole('alert').getByText('Try again in a moment').waitFor();
  assert.equal(await form.getByLabel('Title').inputValue(), 'Hall visit');

  // The person may leave an event that is being saved. Its answer does not close the window they opened since.
  await form.getByRole('button', { name: 'Create event' }).click();
  await page.waitForFunction(() => (window as any).__answerNow);
  await cancel();
  await question.getByRole('button', { name: 'Leave' }).click();
  await form.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Next calendar period' }).click();
  await openForm();
  await form.getByLabel('Title').fill('Second visit');
  const reads = (): Promise<string[]> => page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.method === 'GET' && call.path.startsWith('/api/calendar?')).map((call: any) => call.path));
  const readBefore = await reads();
  await page.evaluate(() => (window as any).__answerNow());
  // The answer has arrived when the calendar reads again: the days that are on the screen by now.
  await page.waitForFunction((n: number) => (window as any).__deftApiCalls.filter((call: any) => call.method === 'GET' && call.path.startsWith('/api/calendar?')).length > n, readBefore.length);
  assert.match(readBefore.at(-1)!, /from=2026-0[34]-\d\d.*to=2026-0[45]/);
  assert.equal((await reads()).at(-1), readBefore.at(-1));
  assert.equal(await form.getByLabel('Title').inputValue(), 'Second visit');

  // Saved, it closes without a question.
  await form.getByRole('button', { name: 'Create event' }).click();
  await form.waitFor({ state: 'detached' });
  assert.equal(await question.count(), 0);

  await page.getByRole('button', { name: 'Previous calendar period' }).click();
  await page.getByRole('button', { name: /Budget talk/ }).click();
  await page.getByRole('dialog', { name: 'Budget talk' }).getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit event' });
  await edit.getByLabel('Description').fill('Bring the figures');
  await edit.getByRole('button', { name: 'Cancel' }).click();
  await question.getByText('Your changes to this event will be lost.').waitFor();
  await question.getByRole('button', { name: 'Keep editing' }).click();

  // Left while it is being saved: the details, open again, show what was saved once it is.
  await page.evaluate(() => {
    const w = window as any, before = w.__deftApiOverride;
    let saved: any = null;
    w.__deftApiOverride = async (method: string, bare: string, ...rest: any[]) => {
      if (method === 'PATCH' && bare.startsWith('/api/events/')) {
        await new Promise((done) => { w.__answerNow = () => { w.__answerNow = null; done(null); }; });
        saved = { body: 'Bring the figures' };
        return { status: 200, body: {} };
      }
      const answer = await before(method, bare, ...rest);
      if (!saved || method !== 'GET' || bare !== '/api/calendar') return answer;
      return { ...answer, body: { ...answer.body, events: answer.body.events.map((one: any) => (one.title === 'Budget talk' ? { ...one, ...saved } : one)) } };
    };
  });
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await page.waitForFunction(() => (window as any).__answerNow);
  await edit.getByRole('button', { name: 'Cancel' }).click();
  await question.getByRole('button', { name: 'Leave' }).click();
  const details = page.getByRole('dialog', { name: 'Budget talk' });
  await details.waitFor();
  assert.equal(await details.getByText('Bring the figures').count(), 0);
  await page.evaluate(() => (window as any).__answerNow());
  await details.getByText('Bring the figures').waitFor();
  await done();
});
