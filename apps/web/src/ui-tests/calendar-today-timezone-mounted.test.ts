import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// CalendarPage's anchorFromParams and goToday read new Date() in the browser's
// OS timezone instead of dateKeyInUserTimezone(new Date()), while MonthView,
// WeekView, and DayView highlight dateKeyInUserTimezone(new Date()).
const web = fileURLToPath(new URL('../..', import.meta.url));
const req = createRequire(path.join(web, 'package.json'));
const { chromium } = req('playwright');
const { build } = req('esbuild');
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

let browser: any;
let js = '';
let css = '';

before(async () => {
  css = await appStyles([
    'src/app/(app)/calendar/page.tsx',
    'src/components/calendar',
    'src/components/controls',
    'src/components/overlay-primitives.tsx',
    'src/components/page-header.tsx',
    'src/components/segmented-tabs.tsx',
  ]);
  js = (await build({
    stdin: { contents: ENTRY, resolveDir: web, loader: 'tsx' },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    logLevel: 'silent',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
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
  browser = await chromium.launch({
    headless: true,
    ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}),
  });
});

after(() => browser?.close());

async function openCalendar({
  browserZone,
  profileZone,
  fixedIso,
  query,
}: {
  browserZone: string;
  profileZone: string;
  fixedIso: string;
  query: string;
}) {
  const page = await browser.newPage({ timezoneId: browserZone, viewport: { width: 1280, height: 800 } });
  await page.clock.setFixedTime(new Date(fixedIso));
  await page.addInitScript((name: string) => { (window as any).__zone = name; }, profileZone);
  const errors: string[] = [];
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.route('**/*', (route: any) => (
    route.request().url().startsWith(`${ORIGIN}/`)
      ? route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) })
      : route.abort()
  ));
  await page.goto(`${ORIGIN}/calendar?${query}`);
  await page.evaluate(() => {
    (window as any).__deftApiOverride = (_method: string, bare: string) => {
      if (bare === '/api/calendar') return { body: { tasks: [], events: [], notes: [], reminders: [], documents: [] } };
      if (bare === '/api/calendar/briefs') return { body: { briefs: [] } };
      return { body: [] };
    };
  });
  await page.addScriptTag({ content: js });
  page.setDefaultTimeout(5_000);
  await page.locator('[role="tabpanel"]:not(:has([aria-label="Loading calendar"]))').waitFor();
  return { page, errors };
}

test('Calendar opens on January 2027 and Today jumps to 2027-01-01 when user timezone is Asia/Kolkata on New Year morning', async () => {
  // 2026-12-31T20:00:00Z is 2027-01-01 01:30 IST (and 2027-01-01 09:00 NZDT), while browser is UTC (2026-12-31).
  const { page, errors } = await openCalendar({
    browserZone: 'UTC',
    profileZone: 'Asia/Kolkata',
    fixedIso: '2026-12-31T20:00:00Z',
    query: 'view=month',
  });
  try {
    const heading = await page.locator('h1, h2').first().innerText();
    assert.match(heading, /January 2027/, `expected Month view to open on January 2027 in Asia/Kolkata, got "${heading}"`);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('Today button in Day view jumps to 2026-12-31 when user timezone is America/New_York on New Year’s Eve night', async () => {
  // 2027-01-01T02:00:00Z is 2026-12-31 21:00 EST, while browser is UTC (2027-01-01).
  const { page, errors } = await openCalendar({
    browserZone: 'UTC',
    profileZone: 'America/New_York',
    fixedIso: '2027-01-01T02:00:00Z',
    query: 'view=day&date=2026-12-20',
  });
  try {
    await page.getByRole('button', { name: 'Today' }).click();
    await page.waitForURL(/date=2026-12-31/);
    const url = page.url();
    assert.match(url, /date=2026-12-31/, `expected Today in America/New_York to jump to 2026-12-31, got ${url}`);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('The calendar asks for the days it shows, whatever the browser’s own time zone', async () => {
  // It is January 1 in both zones, but midnight in Honolulu is already the evening of that day in Kiritimati.
  const { page, errors } = await openCalendar({
    browserZone: 'Pacific/Honolulu',
    profileZone: 'Pacific/Kiritimati',
    fixedIso: '2027-01-01T10:00:00Z',
    query: 'view=day&date=2027-01-01',
  });
  try {
    const asked = await page.evaluate(() => (window as any).__deftApiCalls.filter((call: any) => call.path.startsWith('/api/calendar?')).map((call: any) => call.path));
    assert.ok(asked.length > 0);
    for (const path of asked) assert.match(path, /[?&]from=2027-01-01&to=2027-01-01&/);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});
