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
setUserTimezone('UTC');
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

async function calendar(events: unknown[]) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => (route.request().url().startsWith(`${ORIGIN}/`) ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) }) : route.abort()));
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
  assert.deepEqual((await writes(2)).calls, [['DELETE', '/api/events/sync?date=2026-03-09'], ['DELETE', '/api/events/sync']]);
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
  assert.deepEqual([calls, patch.title, patch.start, patch.repeat], [[['PATCH', '/api/events/sync']], 'Weekly sync', '2026-03-02T09:00:00.000Z', undefined]);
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
  await page.getByRole('menuitemradio', { name: 'After X times' }).click();
  await form.getByLabel('Number of times').fill('12');
  await form.getByRole('button', { name: 'Create event' }).click();
  const { calls, post } = await writes(1);
  assert.deepEqual([calls, post.start, post.repeat], [[['POST', '/api/events']], '2026-03-31T09:00:00.000Z', { frequency: 'monthly', until: null, count: 12, timezone: 'UTC' }]);
  assert.deepEqual(errors, []);
  await page.close();
});
