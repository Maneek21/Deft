import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// The Day view's event boxes, mounted in Chromium (U15 fix round 1, O1).
// Component harness: the real DayView alone, on U1's appHtml page with the
// app styles of the calendar components. The click handler is on each event's
// box, so the box is the tap target: at 390 px with touch it is at least 44 px
// tall even for a 30-minute event, and back-to-back short events sit side by
// side, each reachable on its own. On a desktop pointer the boxes keep their
// duration and full width.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_STUBS: Record<string, string> = {
  'next/link': "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }",
};

const event = (id: string, title: string, start: string, end: string) => ({
  id, title, body: null, event_type: 'calendar_event', url: null, timestamp: start, source: 'native', viewer_is_owner: true, documents: [],
  metadata: { start, end, attendees: [], status: 'confirmed' },
});
const BUCKET = {
  tasks: [], notes: [], reminders: [],
  events: [
    event('lone', 'Lone check-in', '2026-11-30T09:00:00.000Z', '2026-11-30T09:30:00.000Z'),
    event('first', 'First standup', '2026-11-30T14:00:00.000Z', '2026-11-30T14:30:00.000Z'),
    event('second', 'Second standup', '2026-11-30T14:30:00.000Z', '2026-11-30T15:00:00.000Z'),
  ],
};

async function bundle(): Promise<string> {
  const dayView = path.join(web, 'src/components/calendar/day-view.tsx');
  const time = path.join(web, 'src/lib/time.ts');
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { DayView } from ${JSON.stringify(dayView)};
import { setUserTimezone } from ${JSON.stringify(time)};
setUserTimezone('UTC');
createRoot(document.getElementById('root')).render(createElement('div', { style: { height: '800px', display: 'flex', flexDirection: 'column' } },
  createElement(DayView, { anchor: new Date('2026-11-30T12:00:00.000Z'), bucket: ${JSON.stringify(BUCKET)}, onEventClick(e) { window.__clicked = e.id; } })));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    banner: { js: 'var process = { env: {} };' },
    jsx: 'automatic',
    alias: { '@': path.join(web, 'src') },
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': '"http://127.0.0.1"' },
    plugins: [{
      name: 'next-stubs',
      setup(b: any) {
        b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'next-stub' }, (args: any) => ({ contents: NEXT_STUBS[args.path], loader: 'js', resolveDir: web }));
      },
    }],
  });
  return result.outputFiles[0].text as string;
}

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

test('U15 fix round 1: at 390 px with touch a 30-minute event\'s clickable box is 44 px tall, and back-to-back events stay reachable side by side', async () => {
  const [js, css] = await Promise.all([bundle(), appStyles(['src/components/calendar'])]);
  const browser = await launch();
  try {
    for (const touch of [true, false]) {
      const context = await browser.newContext({
        viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 800 },
        timezoneId: 'UTC',
        ...(touch ? { hasTouch: true, isMobile: true } : {}),
      });
      const tab = await context.newPage();
      tab.setDefaultTimeout(6000);
      const errors: string[] = [];
      tab.on('pageerror', (error: Error) => errors.push(error.message));
      await tab.setContent(appHtml({ theme: 'dark', css }));
      await tab.addScriptTag({ content: js });
      await tab.getByTestId('day-event').first().waitFor();
      // The floor follows the media query after mount: wait for the layout it gives.
      if (touch) await tab.waitForFunction(() => [...document.querySelectorAll('[data-testid="day-event"]')].every((el) => el.getBoundingClientRect().height >= 44));
      const boxOf = async (title: string) => {
        const box = tab.getByTestId('day-event').filter({ hasText: title });
        await box.waitFor();
        await box.scrollIntoViewIfNeeded();
        return { locator: box, rect: (await box.boundingBox())! };
      };
      const lone = await boxOf('Lone check-in');
      const first = await boxOf('First standup');
      const second = await boxOf('Second standup');
      if (touch) {
        assert.ok(lone.rect.height >= 44, `a 30-minute event's box is at least 44 px tall (${JSON.stringify(lone.rect)})`);
        assert.ok(first.rect.height >= 44 && second.rect.height >= 44, 'back-to-back boxes are 44 px tall too');
        const overlapX = Math.min(first.rect.x + first.rect.width, second.rect.x + second.rect.width) - Math.max(first.rect.x, second.rect.x);
        assert.ok(overlapX <= 0, `back-to-back boxes sit side by side, not on top of each other (${JSON.stringify([first.rect, second.rect])})`);
        assert.ok(lone.rect.width > first.rect.width, 'a lone event keeps the full width');
        // Each box takes a tap at its centre and opens its own event.
        await first.locator.tap();
        assert.equal(await tab.evaluate(() => (window as any).__clicked), 'first');
        await second.locator.tap();
        assert.equal(await tab.evaluate(() => (window as any).__clicked), 'second');
        const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(overflow <= 0, `nothing past the viewport (overflow ${overflow}px)`);
      } else {
        assert.equal(Math.round(lone.rect.height), 30, 'on a desktop pointer a 30-minute event keeps its duration');
        assert.equal(Math.round(first.rect.width), Math.round(lone.rect.width), 'and back-to-back events keep the full width');
        assert.ok(Math.round(second.rect.y) >= Math.round(first.rect.y + first.rect.height), 'one under the other');
        await second.locator.click();
        assert.equal(await tab.evaluate(() => (window as any).__clicked), 'second');
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});
