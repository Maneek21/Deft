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
import { AuthContext } from '@/lib/auth-context';
import CalendarPage from ${JSON.stringify(path.join(web, 'src/app/(app)/calendar/page.tsx'))};
setActiveSessionCacheScope('mounted-session');
localStorage.setItem('deft-access-token', 'mounted-test-token');
setUserTimezone(window.__zone);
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
  await page.locator('[role="tabpanel"] button, [role="tabpanel"] [data-outside]').first().waitFor();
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
  // The first and last day by their hours, the day between as a whole.
  assert.deepEqual(await week.page.getByTestId('week-event').evaluateAll((all: HTMLElement[]) =>
    all.map((box) => [box.closest('[data-day-column]')!.getAttribute('data-day-column'), box.offsetTop, box.offsetHeight])), [['2026-03-10', 540, 900], ['2026-03-12', 0, 960]]);
  assert.equal(await week.page.locator('[data-all-day="2026-03-11"]').getByRole('button', { name: 'Trip to Porto' }).count(), 1);
  await week.done();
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
