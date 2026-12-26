import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Events that repeat, on the real Calendar page in a browser with the API replaced: making one, what an entry says,
// deleting one date or all, and that an edit is of the first date and says so.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');
const ORIGIN = 'http://127.0.0.1';

const ENTRY = `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { setActiveSessionCacheScope } from '@/lib/session-cache';
import { setUserTimezone } from '@/lib/time';
import { AuthContext } from '@/lib/auth-context';
import CalendarPage from ${JSON.stringify(path.join(web, 'src/app/(app)/calendar/page.tsx'))};
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
setUserTimezone(window.__zone);
createRoot(document.getElementById('root')).render(createElement(AuthContext.Provider, { value: { sessionCacheScope: 'mounted-session' } }, createElement(CalendarPage)));`;

const repeat = { frequency: 'weekly', timezone: 'UTC', until: '2026-06-01', count: null, skipped: [] };
const date = (day: string, owner = true) => ({
  id: 'sync', title: 'Team sync', body: null, event_type: 'calendar_event', url: null, source: 'native', viewer_is_owner: owner, documents: [],
  timestamp: `${day}T09:00:00.000Z`, event_date: day, series: { start: '2026-03-02T09:00:00.000Z', end: '2026-03-02T10:00:00.000Z' },
  metadata: { start: `${day}T09:00:00.000Z`, end: `${day}T10:00:00.000Z`, attendees: [], status: 'confirmed', repeat },
});

let browser: any, js = '', css = '';
before(async () => {
  css = await appStyles(['src/components/calendar', 'src/components/controls', 'src/components/overlay-primitives.tsx', 'src/components/confirm-dialog.tsx', 'src/components/page-header.tsx', 'src/components/segmented-tabs.tsx']);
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

type Screen = { theme?: 'light' | 'dark'; phone?: boolean; zone?: string };
async function calendar(events: unknown[], { theme = 'light', phone = false, zone = 'UTC' }: Screen = {}) {
  const page = await browser.newPage(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } });
  await page.addInitScript((name: string) => { (window as any).__zone = name; }, zone);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => (route.request().url().startsWith(`${ORIGIN}/`) ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme, css }) }) : route.abort()));
  await page.goto(`${ORIGIN}/calendar?view=month&date=2026-03-01`);
  await page.evaluate((rows: unknown[]) => {
    (window as any).__reminder = () => ({ body: { minutes_before: null, next_at: null } });
    (window as any).__deftApiOverride = (method: string, bare: string) => {
      if (bare === '/api/calendar') return { body: { tasks: [], events: rows, notes: [], reminders: [], documents: [] } };
      if (bare === '/api/calendar/briefs') return { body: { briefs: [{ id: 'b', event_id: 'sync', event_date: '2026-03-16', brief_text: 'Agenda', created_at: '2026-03-16T08:40:00Z' }] } };
      if (bare === '/api/events/sync/reminder') return (window as any).__reminder(method);
      if (bare === '/api/drives') return { body: { drives: [] } };
      if (method !== 'get' && method !== 'GET') return { body: { id: 'sync' }, status: 200 };
      return { body: [] };
    };
  }, events);
  await page.addScriptTag({ content: js });
  page.setDefaultTimeout(8_000);
  /** What was sent, once `count` writes were, with the dialogs closed behind it. */
  const writes = async (count: number) => {
    await page.waitForFunction((wanted: number) => (window as any).__deftApiCalls.filter((call: any) => call.method !== 'GET').length === wanted
      && !document.querySelector('[role="dialog"]'), count);
    return page.evaluate(() => ({
      calls: (window as any).__deftApiCalls.filter((call: any) => call.method !== 'GET').map((call: any) => [call.method, call.path]),
      post: (window as any).__deftLastPost, patch: (window as any).__deftLastPatch,
    }));
  };
  return { page, errors, writes };
}

test('each date is an entry; one date or all are deleted after asking', async () => {
  const { page, errors, writes } = await calendar(['2026-03-02', '2026-03-09', '2026-03-16'].map((day) => date(day)));
  const entries = page.getByRole('button', { name: /Team sync/ });
  await entries.first().waitFor();
  assert.equal(await entries.count(), 3);
  assert.equal(await page.getByRole('img', { name: 'Has meeting prep' }).count(), 1, 'the brief is on its own date');
  await entries.nth(1).click();
  const detail = page.getByRole('dialog', { name: 'Team sync' });
  await detail.getByText('Every week until Jun 1, 2026').waitFor();
  await detail.getByText('Monday, March 9, 2026').waitFor();
  await detail.getByRole('button', { name: 'Delete' }).click();
  const ask = page.getByRole('dialog', { name: 'Delete this repeating event?' });
  assert.ok(await ask.getByRole('radio', { name: /Only this date/ }).isChecked());
  await ask.getByRole('button', { name: 'Delete' }).click();
  await writes(1);
  await entries.nth(1).click();
  await detail.getByRole('button', { name: 'Delete' }).click();
  await ask.getByRole('radio', { name: /Only this date/ }).focus();
  await page.keyboard.press('ArrowDown');
  assert.ok(await ask.getByRole('radio', { name: /All dates/ }).isChecked(), 'the choice answers the keyboard');
  await ask.getByRole('button', { name: 'Delete' }).click();
  assert.deepEqual((await writes(2)).calls, [['DELETE', '/api/events/sync?date=2026-03-09'], ['DELETE', '/api/events/sync?all_dates=true']]);
  assert.deepEqual(errors, []);
  await page.close();
});

test('an edit starts from the first date, says that all dates change, and sends the repeat only when it changed', async () => {
  const { page, errors, writes } = await calendar([date('2026-03-09')]);
  await page.getByRole('button', { name: /Team sync/ }).first().click();
  await page.getByRole('dialog', { name: 'Team sync' }).getByRole('button', { name: 'Edit' }).click();
  const form = page.getByRole('dialog', { name: 'Edit event' });
  await form.getByText('This event repeats. What you change here changes on all its dates.').waitFor();
  assert.equal(await form.getByLabel('First date').inputValue(), '2026-03-02');
  assert.equal(await form.getByLabel('Last date').inputValue(), '2026-06-01');
  await form.getByLabel('Title').fill('Weekly sync');
  await form.getByRole('button', { name: 'Save changes' }).click();
  const { calls, patch } = await writes(1);
  assert.deepEqual([calls, patch.title, patch.start, patch.repeat, patch.all_dates], [[['PATCH', '/api/events/sync']], 'Weekly sync', '2026-03-02T09:00:00.000Z', undefined, true]);
  assert.deepEqual(errors, []);
  await page.close();
});

test('anyone who sees the event sets a reminder of their own; a refusal and a failed read are said', async () => {
  const { page, errors } = await calendar([date('2026-03-09', false)]);
  const open = async () => {
    await page.getByRole('button', { name: /Team sync/ }).first().click();
    return page.getByRole('dialog', { name: 'Team sync' });
  };
  let detail = await open();
  await detail.getByText('Before every date. Only you see this.').waitFor();
  await page.evaluate(() => { (window as any).__reminder = (method: string) => (method === 'PUT' ? { body: { minutes_before: 10, next_at: '2026-03-09T08:50:00.000Z' } } : { status: 500, body: {} }); });
  const choose = async (from: string, to: string) => {
    await detail.getByRole('button', { name: `Remind me: ${from}` }).click();
    await page.getByRole('menuitemradio', { name: to, exact: true }).click();
  };
  await choose('No reminder', '10 minutes before');
  await detail.getByText('Next: Mar 9, 8:50 AM. Only you see this.').waitFor();
  await page.evaluate(() => { (window as any).__reminder = () => ({ status: 409, body: { error: 'This workspace already has 2 reminders waiting, its limit.' } }); });
  await choose('10 minutes before', '1 day before');
  await detail.getByRole('alert').getByText('its limit').waitFor();
  assert.equal(await detail.getByRole('button', { name: 'Remind me: 10 minutes before' }).count(), 1, 'what is saved is shown again');
  assert.deepEqual(errors, []);
  await page.close();
});

test('a new event can repeat, with an end that is checked; someone invited reads it only', async () => {
  const { page, errors, writes } = await calendar([date('2026-03-09', false)]);
  await page.getByRole('button', { name: /Team sync/ }).first().click();
  const detail = page.getByRole('dialog', { name: 'Team sync' });
  await detail.getByText('Every week until Jun 1, 2026').waitFor();
  assert.equal(await detail.getByRole('button', { name: /^(Edit|Delete)$/ }).count(), 0);
  await detail.getByRole('button', { name: 'Close' }).click();

  await page.getByRole('button', { name: /New event/ }).click();
  const form = page.getByRole('dialog', { name: 'New event' });
  await form.getByLabel('Title').fill('Month end');
  await form.getByLabel('Date', { exact: true }).fill('2026-03-31');
  await form.getByRole('button', { name: 'Repeats: Does not repeat' }).click();
  await page.getByRole('menuitemradio', { name: 'Every month' }).click();
  await form.getByText('In a shorter month it is on the last day.').waitFor();
  await form.getByRole('button', { name: 'Ends: Never' }).click();
  await page.getByRole('menuitemradio', { name: 'After a number of times' }).click();
  await form.getByLabel('Number of times', { exact: true }).fill('12');
  await form.getByRole('button', { name: 'Create event' }).click();
  const { calls, post } = await writes(1);
  assert.deepEqual([calls, post.start, post.repeat], [[['POST', '/api/events']], '2026-03-31T09:00:00.000Z', { frequency: 'monthly', until: null, count: 12, timezone: 'UTC' }]);
  assert.deepEqual(errors, []);
  await page.close();
});

test('when the event has another time zone than the person, the form names it and checks the last date in it', async () => {
  // 23:00 on Mondays in New York is Tuesday in Berlin.
  const late = { ...date('2026-03-10'), timestamp: '2026-03-10T03:00:00.000Z', event_date: '2026-03-09', series: { start: '2026-03-03T04:00:00.000Z', end: '2026-03-03T05:00:00.000Z' },
    metadata: { start: '2026-03-10T03:00:00.000Z', end: '2026-03-10T04:00:00.000Z', attendees: [], status: 'confirmed', repeat: { ...repeat, timezone: 'America/New_York' } } };
  const { page, errors, writes } = await calendar([late], { zone: 'Europe/Berlin' });
  await page.getByRole('button', { name: /Team sync/ }).first().click();
  await page.getByRole('dialog', { name: 'Team sync' }).getByRole('button', { name: 'Edit' }).click();
  const form = page.getByRole('dialog', { name: 'Edit event' });
  await form.getByText('Times in Europe/Berlin').waitFor();
  await form.getByText('The dates it repeats on are in America/New_York time.').waitFor();
  assert.equal(await form.getByLabel('First date').inputValue(), '2026-03-03');
  await form.getByLabel('Last date').fill('2026-03-01');
  assert.equal(await form.getByLabel('Last date').evaluate((field: HTMLInputElement) => field.validity.rangeUnderflow), true);
  // The first date is 2 March there, so an event with that as its last date is held once.
  await form.getByLabel('Last date').fill('2026-03-02');
  await form.getByRole('button', { name: 'Save changes' }).click();
  const { patch } = await writes(1);
  assert.deepEqual([patch.start, patch.repeat, patch.all_dates], ['2026-03-03T04:00:00.000Z', { frequency: 'weekly', until: '2026-03-02', count: null, timezone: 'America/New_York' }, true]);
  // A date or time that is still being typed does not break the form.
  await page.getByRole('button', { name: /Team sync/ }).first().click();
  await page.getByRole('dialog', { name: 'Team sync' }).getByRole('button', { name: 'Edit' }).click();
  await form.getByLabel('First date').fill('');
  await form.getByLabel('First date').fill('2026-03-29');
  await form.getByLabel('Start', { exact: true }).fill('02:30');
  assert.ok(await form.getByRole('button', { name: 'Save changes' }).isVisible());
  assert.deepEqual(errors, []);
  await page.close();
});

test('the person\'s own time zone is named once', async () => {
  const { page } = await calendar([date('2026-03-09')]);
  await page.getByRole('button', { name: /Team sync/ }).first().click();
  await page.getByRole('dialog', { name: 'Team sync' }).getByRole('button', { name: 'Edit' }).click();
  await page.getByRole('dialog', { name: 'Edit event' }).getByText('Times in UTC').waitFor();
  assert.equal(await page.getByText('The dates it repeats on').count(), 0);
  await page.close();
});

test('two names of one time zone are no other time zone', async () => {
  for (const [event, person] of [['Asia/Calcutta', 'Asia/Kolkata'], ['Europe/Kyiv', 'Europe/Kiev']] as const) {
    const one = date('2026-03-09');
    const { page } = await calendar([{ ...one, metadata: { ...one.metadata, repeat: { ...repeat, timezone: event } } }], { zone: person });
    await page.getByRole('button', { name: /Team sync/ }).first().click();
    await page.getByRole('dialog', { name: 'Team sync' }).getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('dialog', { name: 'Edit event' }).getByText(`Times in ${person}`).waitFor();
    assert.equal(await page.getByText('The dates it repeats on').count(), 0, event);
    await page.close();
  }
});

/** The contrast of an element's text with what is behind it. */
const contrast = (target: any): Promise<number> => target.evaluate((element: Element) => {
  (window as any).__name ??= (value: unknown) => value;
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  const over = (colours: string[]) => {
    canvas.clearRect(0, 0, 1, 1);
    for (const colour of colours) { canvas.fillStyle = colour; canvas.fillRect(0, 0, 1, 1); }
    return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
  };
  const light = (rgb: number[]): number => rgb.map((value) => value / 255).map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index]!, 0);
  const behind: string[] = [];
  for (let node: Element | null = element; node; node = node.parentElement) behind.unshift(getComputedStyle(node).backgroundColor);
  const [back, text] = [light(over(['#fff', ...behind])), light(over(['#fff', ...behind, getComputedStyle(element).color]))];
  return (Math.max(back, text) + 0.05) / (Math.min(back, text) + 0.05);
});

for (const screen of [{ theme: 'light', phone: true }, { theme: 'dark', phone: true }, { theme: 'dark' }] as Screen[]) {
  test(`the calendar, an event and the form fit and are readable: ${screen.theme}, ${screen.phone ? '390 px' : '1440 px'} wide`, async () => {
    const { page, errors, writes } = await calendar(['2026-03-02', '2026-03-09', '2026-03-16'].map((day) => date(day)), screen);
    const width = screen.phone ? 390 : 1440;
    const fits = async (what: string) => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= width, `${what}: nothing is wider than the screen`);
      for (const box of await page.locator('[role="dialog"] :is(button, input, textarea, p, label)').evaluateAll((all: Element[]) => all.filter((one) => one.checkVisibility()).map((one) => one.getBoundingClientRect().toJSON()))) {
        assert.ok(box.left >= -1 && box.right <= width + 1, `${what}: ${JSON.stringify(box)}`);
      }
    };
    const entries = page.getByRole('button', { name: /Team sync/ });
    if (screen.phone) {
      // On a phone a day of the month has a dot, and its events open under it.
      const dots = page.getByRole('img', { name: '1 event' });
      await dots.first().waitFor();
      assert.equal(await dots.count(), 3);
      await fits('the month');
      await dots.nth(1).click();
    }
    await entries.first().waitFor();
    await fits('the days');
    if (process.env.DEFT_SHOTS) await page.screenshot({ path: `${process.env.DEFT_SHOTS}/${screen.theme}-${width}-days.png` });
    await entries.first().click();
    const detail = page.getByRole('dialog', { name: 'Team sync' });
    for (const text of ['Every week until Jun 1, 2026', 'Before every date. Only you see this.']) {
      await detail.getByText(text).waitFor();
      assert.ok(await contrast(detail.getByText(text)) >= 4.5, text);
    }
    await fits('the event');
    await detail.getByRole('button', { name: 'Delete' }).click();
    const ask = page.getByRole('dialog', { name: 'Delete this repeating event?' });
    await ask.getByText('All dates', { exact: true }).click();
    assert.ok(await ask.getByRole('radio', { name: /All dates/ }).isChecked());
    await fits('the question');
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await detail.getByRole('button', { name: 'Edit' }).click();
    const form = page.getByRole('dialog', { name: 'Edit event' });
    const says = form.getByText('This event repeats. What you change here changes on all its dates.');
    await says.waitFor();
    assert.ok(await contrast(says) >= 4.5);
    await fits('the form');
    await form.getByRole('button', { name: 'Ends: On a date' }).click();
    const choice = page.getByRole('menuitemradio', { name: 'After a number of times' });
    await choice.waitFor();
    const box = (await choice.boundingBox())!;
    assert.ok(box.x >= 0 && box.x + box.width <= width);
    assert.ok(await contrast(choice) >= 4.5);
    await choice.click();
    await form.getByLabel('Number of times', { exact: true }).fill('4');
    await fits('the form with a number of times');
    if (process.env.DEFT_SHOTS) await page.screenshot({ path: `${process.env.DEFT_SHOTS}/${screen.theme}-${width}-form.png` });
    await form.getByRole('button', { name: 'Save changes' }).click();
    assert.deepEqual((await writes(1)).patch.repeat, { frequency: 'weekly', until: null, count: 4, timezone: 'UTC' });
    assert.deepEqual(errors, []);
    await page.close();
  });
}
