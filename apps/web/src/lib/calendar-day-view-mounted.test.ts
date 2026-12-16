import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';
import { takes44 } from '../../test/mounted/tap-area';

// The Day view's event boxes, mounted in Chromium (U15 fix rounds 1 and 2, O1).
// Component harness: the real DayView (with the real DayDetailPanel that
// "+N more" opens, as the calendar page does), on U1's appHtml page with the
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

/** Seven events at the same time (fix round 2): more than fit side by side at 390 px. */
const SEVEN = {
  tasks: [], notes: [], reminders: [],
  events: Array.from({ length: 7 }, (_, i) => event(`crowd-${i + 1}`, `Crowd ${i + 1}`, '2026-11-30T10:00:00.000Z', '2026-11-30T10:30:00.000Z')),
};

let bundled: string | null = null;
/** The harness: the real DayView, and the real DayDetailPanel (the day's list) when "+N more" asks for it, as the calendar page does. The bucket is window.__bucket. */
async function bundle(): Promise<string> {
  if (bundled) return bundled;
  const dayView = path.join(web, 'src/components/calendar/day-view.tsx');
  const panel = path.join(web, 'src/components/calendar/day-detail-panel.tsx');
  const time = path.join(web, 'src/lib/time.ts');
  const result = await build({
    stdin: {
      contents: `import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DayView } from ${JSON.stringify(dayView)};
import { DayDetailPanel } from ${JSON.stringify(panel)};
import { setUserTimezone } from ${JSON.stringify(time)};
setUserTimezone('UTC');
function Harness() {
  const [day, setDay] = useState(null);
  const bucket = window.__bucket;
  const onEventClick = (e) => { window.__clicked = e.id; };
  return createElement('div', { style: { height: '800px', width: window.__width, display: 'flex', flexDirection: 'column' } },
    createElement(DayView, { anchor: new Date('2026-11-30T12:00:00.000Z'), bucket, onEventClick, onShowDayList(key) { window.__listed = key; setDay(key); } }),
    day ? createElement(DayDetailPanel, { dateKey: day, bucket, onClose() { setDay(null); }, onEventClick }) : null);
}
createRoot(document.getElementById('root')).render(createElement(Harness));`,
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
  bundled = result.outputFiles[0].text as string;
  return bundled;
}

let styles: string | null = null;
const css = async () => (styles ??= await appStyles(['src/components/calendar']));

/** A page with the harness mounted on `bucket`. */
async function mount(browser: any, bucket: unknown, touch: boolean, width?: string) {
  const context = await browser.newContext({
    viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    timezoneId: 'UTC',
    ...(touch ? { hasTouch: true, isMobile: true } : {}),
  });
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  await tab.setContent(appHtml({ theme: 'dark', css: await css() }));
  await tab.evaluate(({ value, size }: { value: unknown; size: string | null }) => {
    (window as any).__bucket = value;
    (window as any).__width = size ?? undefined;
  }, { value: bucket, size: width ?? null });
  await tab.addScriptTag({ content: await bundle() });
  await tab.getByTestId('day-event').first().waitFor();
  return { context, tab, errors };
}

const launch = () => chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });

test('U15 fix round 1: at 390 px with touch a 30-minute event\'s clickable box is 44 px tall, and back-to-back events stay reachable side by side', async () => {
  const browser = await launch();
  try {
    for (const touch of [true, false]) {
      const { context, tab, errors } = await mount(browser, BUCKET, touch);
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

test('U15 fix round 2: seven simultaneous events at 390 px with touch: every visible box is 44×44 and opens its event; "+N more" opens the day\'s list', async () => {
  const browser = await launch();
  try {
    const { context, tab, errors } = await mount(browser, SEVEN, true);
    const more = tab.getByTestId('day-event-more');
    await more.waitFor();
    await more.scrollIntoViewIfNeeded();
    await tab.waitForFunction(() => [...document.querySelectorAll('[data-testid="day-event"], [data-testid="day-event-more"]')]
      .every((el) => el.getBoundingClientRect().height >= 44));

    const boxes = tab.getByTestId('day-event');
    const visible = await boxes.count();
    const label = (await more.getAttribute('aria-label'))!;
    const folded = Number(/^(\d+) more events at 10:00( AM)?$/.exec(label)?.[1]);
    assert.ok(folded >= 1, `"+N more" is named for assistive technology (${label})`);
    assert.equal(visible + folded, 7, `every event is either a box or counted in "+${folded} more"`);
    assert.ok(visible >= 1, 'at least one event shows as its own box');
    assert.equal((await more.innerText()).replace(/\s+/g, ' ').trim(), `+${folded} more`);

    const rects: Array<{ x: number; y: number; width: number; height: number }> = [];
    for (let i = 0; i < visible; i += 1) {
      const rect = (await boxes.nth(i).boundingBox())!;
      assert.ok(rect.width >= 44 && rect.height >= 44, `box ${i} is at least 44×44 (${JSON.stringify(rect)})`);
      rects.push(rect);
    }
    const moreRect = (await more.boundingBox())!;
    assert.ok(moreRect.width >= 44 && moreRect.height >= 44, `"+N more" is at least 44×44 (${JSON.stringify(moreRect)})`);
    // No two targets overlap, so each takes its own tap.
    const all = [...rects, moreRect];
    for (let i = 0; i < all.length; i += 1) for (let j = i + 1; j < all.length; j += 1) {
      const [a, b] = [all[i]!, all[j]!];
      const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      assert.ok(overlapX <= 0, `targets ${i} and ${j} sit side by side (${JSON.stringify([a, b])})`);
    }
    // Each visible box opens its own event: as many different events as boxes.
    const opened = new Set<string>();
    for (let i = 0; i < visible; i += 1) {
      await tab.evaluate(() => { (window as any).__clicked = null; });
      await boxes.nth(i).tap();
      const id = await tab.evaluate(() => (window as any).__clicked);
      assert.match(String(id), /^crowd-[1-7]$/, `box ${i} opens an event`);
      opened.add(id);
    }
    assert.equal(opened.size, visible, 'each box opens a different event');
    const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `nothing past the viewport (overflow ${overflow}px)`);

    // "+N more" opens the day's event list, with every event in it, the folded ones included.
    await more.tap();
    assert.equal(await tab.evaluate(() => (window as any).__listed), '2026-11-30');
    const list = tab.locator('aside');
    await list.waitFor();
    for (let i = 1; i <= 7; i += 1) assert.equal(await list.getByText(`Crowd ${i}`, { exact: true }).count(), 1, `Crowd ${i} is in the list`);
    // A folded event opens from the list.
    await list.getByText('Crowd 7', { exact: true }).click();
    assert.equal(await tab.evaluate(() => (window as any).__clicked), 'crowd-7');
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('U15 fix round 3: at the border threshold (a 312 px column with its 1 px border, 311 px inside) no box comes out under 44 px wide', async () => {
  const browser = await launch();
  try {
    // 64 px time gutter + a 312 px column: six columns fit 312 px but not the 311 px the percentages resolve against.
    const { context, tab, errors } = await mount(browser, SEVEN, true, '376px');
    const more = tab.getByTestId('day-event-more');
    await more.waitFor();
    const column = await tab.getByTestId('day-event').first().evaluate((el: HTMLElement) => {
      const parent = el.parentElement!;
      return { outer: parent.getBoundingClientRect().width, inner: parent.clientWidth };
    });
    assert.deepEqual(column, { outer: 312, inner: 311 }, 'the harness sits on the boundary');
    const targets = [...await tab.getByTestId('day-event').all(), more];
    for (const target of targets) {
      const rect = (await target.boundingBox())!;
      assert.ok(rect.width >= 44, `every target is at least 44 px wide (${JSON.stringify(rect)})`);
    }
    // Five columns (311 / 5 − 8 ≈ 54 px): four boxes and "+3 more".
    assert.equal(targets.length, 5);
    assert.equal(await more.getAttribute('aria-label'), '3 more events at 10:00 AM');
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('U15 fix round 4: padding stays in the width basis; a padded, fractional column re-measures across the threshold', async () => {
  const browser = await launch();
  try {
    const { context, tab, errors } = await mount(browser, SEVEN, true, '376px');
    await tab.getByTestId('day-event-more').waitFor();
    // Give the events column 8 px padding each side and a fractional width. The boxes' percentage widths resolve
    // against the padding box (border-box minus the 1 px border), padding included.
    const setWidth = (width: string) => tab.getByTestId('day-event').first().evaluate((el: HTMLElement, w: string) => {
      const column = el.parentElement!;
      column.style.paddingLeft = '8px';
      column.style.paddingRight = '8px';
      column.style.boxSizing = 'border-box';
      column.style.flex = 'none';
      column.style.width = w;
    }, width);
    const settle = async (expected: number) => {
      for (let i = 0; i < 100; i += 1) {
        const count = await tab.locator('[data-testid="day-event"], [data-testid="day-event-more"]').count();
        if (count === expected) return;
        await tab.waitForTimeout(20);
      }
    };
    const measureTargets = async () => {
      const targets = [...await tab.getByTestId('day-event').all(), ...await tab.getByTestId('day-event-more').all()];
      const rects = [];
      for (const target of targets) rects.push((await target.boundingBox())!);
      return rects;
    };

    // 313.5 px border box: padding box 312.5 px fits six columns (312.5 / 6 − 8 ≈ 44.08 px): five boxes and "+2 more".
    await setWidth('313.5px');
    await settle(6);
    let rects = await measureTargets();
    assert.equal(rects.length, 6, 'six columns fit a 312.5 px padding box; padding is not subtracted');
    for (const rect of rects) assert.ok(rect.width >= 44, `every target is at least 44 px wide (${JSON.stringify(rect)})`);
    assert.equal(await tab.getByTestId('day-event-more').getAttribute('aria-label'), '2 more events at 10:00 AM');

    // Shrink across the threshold: a 312.5 px border box (311.5 px padding box) fits only five (≈ 54.3 px each).
    await setWidth('312.5px');
    await settle(5);
    rects = await measureTargets();
    assert.equal(rects.length, 5, 'the column re-measures on resize and drops to five columns');
    for (const rect of rects) assert.ok(rect.width >= 44, `every target is at least 44 px wide (${JSON.stringify(rect)})`);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

/** Twenty all-day documents and one timed event (DOCS-UI verify V19): the documents must not crowd out the time grid. */
const CROWDED_ALL_DAY = {
  tasks: [], reminders: [],
  notes: Array.from({ length: 20 }, (_, i) => ({ id: `doc-${i + 1}`, title: `All-day doc ${i + 1}`, icon: null, legacy: false })),
  events: [event('timed', 'Timed review', '2026-11-30T15:00:00.000Z', '2026-11-30T16:00:00.000Z')],
};

test('DOCS-UI verify V19: twenty all-day documents at 390 px with touch leave the timed event reachable; "+N more" lists every one', async () => {
  const browser = await launch();
  try {
    const { context, tab, errors } = await mount(browser, CROWDED_ALL_DAY, true, '100%');
    // The documents section (polish3 D8: documents have their own section, not "All day") is capped: three rows, then "+17 more".
    const section = tab.getByTestId('day-documents');
    const allDayMore = tab.getByTestId('day-documents-more');
    await allDayMore.waitFor();
    // Every document row is 44 px tall on touch (the floor follows the media query after mount); "+N more" is a pill (170).
    await tab.waitForFunction(() => [...document.querySelectorAll('[data-testid="day-documents"] a')]
      .every((el) => el.getBoundingClientRect().height >= 44));
    const sectionRect = (await section.boundingBox())!;
    assert.ok(sectionRect.height <= 260, `the documents section is capped (${JSON.stringify(sectionRect)})`);
    assert.equal(await section.getByRole('link').count(), 3, 'three documents show');
    assert.equal((await allDayMore.innerText()).replace(/\s+/g, ' ').trim(), '+17 more');
    assert.equal(await allDayMore.getAttribute('aria-label'), '17 more documents');
    const moreRect = (await allDayMore.boundingBox())!;
    assert.ok(Math.round(moreRect.height) === 32 && await takes44(allDayMore), `"+N more" is a 32 px pill that takes 44×44 (${JSON.stringify(moreRect)})`);

    // The time grid keeps most of the height, and the timed event scrolls into view and takes a tap.
    const grid = tab.getByTestId('day-time-grid');
    const gridRect = (await grid.boundingBox())!;
    assert.ok(gridRect.height >= 400, `the time grid stays visible (${JSON.stringify(gridRect)})`);
    const timed = tab.getByTestId('day-event').filter({ hasText: 'Timed review' });
    await timed.scrollIntoViewIfNeeded();
    const timedRect = (await timed.boundingBox())!;
    assert.ok(timedRect.y >= gridRect.y && timedRect.y + timedRect.height <= gridRect.y + gridRect.height + 1,
      `the timed event is inside the visible grid (${JSON.stringify({ timedRect, gridRect })})`);
    await timed.tap();
    assert.equal(await tab.evaluate(() => (window as any).__clicked), 'timed', 'the timed event opens its detail');

    // "+N more" opens the day's list, with every all-day document in it.
    await allDayMore.tap();
    assert.equal(await tab.evaluate(() => (window as any).__listed), '2026-11-30');
    const list = tab.locator('aside');
    await list.waitFor();
    for (let i = 1; i <= 20; i += 1) {
      assert.equal(await list.getByText(`All-day doc ${i}`, { exact: true }).count(), 1, `All-day doc ${i} is in the list`);
    }
    const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `nothing past the viewport (overflow ${overflow}px)`);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish2 P9 (visual review, ui-V19-recheck-1280-light.png): the day opens scrolled to 8 AM, and the 8 AM label
// (drawn 6 px above its hour line) was cut off under the all-day section. It shows whole, at 390 and at 1280.
test('polish2 P9: the day view opens with the "8 AM" label whole under the all-day section', async () => {
  const browser = await launch();
  try {
    for (const touch of [false, true]) {
      const { context, tab, errors } = await mount(browser, CROWDED_ALL_DAY, touch, '100%');
      const grid = tab.getByTestId('day-time-grid');
      const label = grid.getByText('8 AM', { exact: true });
      await label.waitFor();
      await tab.waitForFunction(() => (document.querySelector('[data-testid="day-time-grid"]') as HTMLElement).scrollTop > 0);
      const [gridRect, labelRect] = [(await grid.boundingBox())!, (await label.boundingBox())!];
      assert.ok(labelRect.y >= gridRect.y - 0.5 && labelRect.y + labelRect.height <= gridRect.y + gridRect.height,
        `${touch ? 'touch' : 'desktop'}: "8 AM" is whole in the grid (${JSON.stringify({ gridRect, labelRect })})`);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});

test('DOCS-UI verify V19: on a desktop pointer three or fewer all-day items all show, with no "+N more"', async () => {
  const browser = await launch();
  try {
    const few = { ...CROWDED_ALL_DAY, notes: CROWDED_ALL_DAY.notes.slice(0, 3) };
    const { context, tab, errors } = await mount(browser, few, false);
    assert.equal(await tab.getByTestId('day-documents').getByRole('link').count(), 3);
    assert.equal(await tab.getByTestId('day-documents-more').count(), 0);
    // Polish3 D8: with no all-day events or tasks there is no "All day" section.
    assert.equal(await tab.getByTestId('day-all-day').count(), 0);
    await tab.getByTestId('day-event').filter({ hasText: 'Timed review' }).click();
    assert.equal(await tab.evaluate(() => (window as any).__clicked), 'timed');
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

// DOCS-UI polish3 D8 (visual review 2, ui-P-calendar-day-1280-light.png, ui-V21-recheck2-1280-dark-calendar.png):
// (a) documents have their own "Documents" section with their count and "+N more", apart from "All day", which holds
// only all-day events (and tasks); each section shows only when it has items. (b) A 30-minute event too short for two
// lines reads on one (title · time), with nothing clipped. (c) Events sit on an opaque fill above the hour lines.
const MIXED = {
  tasks: [], reminders: [],
  notes: Array.from({ length: 5 }, (_, i) => ({ id: `mdoc-${i + 1}`, title: `Meeting doc ${i + 1}`, icon: null, legacy: false })),
  events: [
    { ...event('offsite', 'Company offsite', '2026-11-30T00:00:00.000Z', '2026-12-01T00:00:00.000Z'),
      metadata: { start: '2026-11-30T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z', allDay: true, attendees: [], status: 'confirmed' } },
    event('sync', 'Weekly sync', '2026-11-30T12:30:00.000Z', '2026-11-30T13:30:00.000Z'),
    event('review', 'Design review', '2026-11-30T14:30:00.000Z', '2026-11-30T15:00:00.000Z'),
  ],
};

type Rect = { x: number; y: number; width: number; height: number };
type EventLayout = { box: Rect; title: Rect; time: Rect; scroll: number; client: number; background: string };

test('polish3 D8: documents get their own section; a 30-minute event reads on one line; events sit on an opaque fill above the hour lines', async () => {
  const browser = await launch();
  try {
    for (const touch of [false, true]) {
      const where = touch ? '390 touch' : '1280';
      const { context, tab, errors } = await mount(browser, MIXED, touch, '100%');
      if (touch) await tab.waitForFunction(() => [...document.querySelectorAll('[data-testid="day-event"]')].every((el) => el.getBoundingClientRect().height >= 44));
      // (a) Two sections: "All day" with the all-day event only, "Documents" with the count, three rows and "+2 more".
      const allDay = tab.getByTestId('day-all-day');
      const docs = tab.getByTestId('day-documents');
      await docs.waitFor();
      assert.match(await allDay.innerText(), /All day/i, `${where}: the all-day section keeps its heading`);
      assert.match(await allDay.innerText(), /Company offsite/);
      assert.doesNotMatch(await allDay.innerText(), /Meeting doc/, `${where}: no document under "All day"`);
      const docsText = await docs.innerText();
      assert.match(docsText, /Documents/i, `${where}: the documents section has its own heading`);
      // Fix round 1 (review M1): the exact heading, with its middle dot drawn, not an escape sequence.
      const heading: string = (await docs.locator('span').first().textContent()) ?? '';
      assert.equal(heading.replace(/\s+/g, ' ').trim(), 'Documents · 5', `${where}: the heading reads "Documents · 5" with the count`);
      assert.equal(await docs.getByRole('link').count(), 3, `${where}: three documents`);
      const more = tab.getByTestId('day-documents-more');
      assert.equal((await more.innerText()).replace(/\s+/g, ' ').trim(), '+2 more');
      assert.equal(await more.getAttribute('aria-label'), '2 more documents');
      const moreRect = (await more.boundingBox())!;
      if (touch) assert.ok(Math.round(moreRect.height) === 32 && await takes44(more), `${where}: "+N more" is a 32 px pill that takes 44×44 (${JSON.stringify(moreRect)})`);

      const layoutOf = async (title: string): Promise<EventLayout> => {
        const box = tab.getByTestId('day-event').filter({ hasText: title });
        await box.scrollIntoViewIfNeeded();
        return box.evaluate((el: HTMLElement): EventLayout => {
          // No named inner function: the bundler's name helper isn't defined in the page.
          const [box, title, time] = [el, el.querySelector('[data-event-title]')!, el.querySelector('[data-event-time]')!]
            .map((node): Rect => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
          return {
            box: box!,
            title: title!,
            time: time!,
            scroll: el.scrollHeight,
            client: el.clientHeight,
            background: window.getComputedStyle(el).backgroundColor,
          };
        });
      };
      // (b) The 30-minute event: title and time on one line, both inside the box.
      const short = await layoutOf('Design review');
      assert.ok(Math.abs((short.title.y + short.title.height / 2) - (short.time.y + short.time.height / 2)) <= 3,
        `${where}: a 30-minute event reads on one line (${JSON.stringify(short)})`);
      assert.ok(short.time.x >= short.title.x + short.title.width - 0.5, `${where}: the time follows the title`);
      for (const part of [short.title, short.time]) {
        assert.ok(part.y >= short.box.y - 0.5 && part.y + part.height <= short.box.y + short.box.height + 0.5,
          `${where}: nothing clipped in the 30-minute box (${JSON.stringify(short)})`);
      }
      assert.ok(short.time.width > 0 && short.time.x + short.time.width <= short.box.x + short.box.width + 0.5, `${where}: the time shows`);
      // A one-hour event keeps two lines: the time under the title.
      const long = await layoutOf('Weekly sync');
      if (!touch) assert.ok(long.time.y >= long.title.y + long.title.height - 1, `${where}: a one-hour event keeps the time under the title (${JSON.stringify(long)})`);
      // (c) An opaque fill: the hour line under the box doesn't show through its text.
      for (const layout of [short, long]) {
        const alpha = /rgba\([^)]*,\s*([\d.]+)\)/.exec(layout.background)?.[1];
        assert.ok(alpha === undefined && /^rgb\(/.test(layout.background), `${where}: the event's fill is opaque (${layout.background})`);
      }
      // The 1 PM line runs under the one-hour box: a point on it, inside the box, is the box.
      const onLine: string = await tab.getByTestId('day-event').filter({ hasText: 'Weekly sync' }).evaluate((el: HTMLElement): string => {
        const r = el.getBoundingClientRect();
        const lines = [...el.parentElement!.children].filter((c) => c !== el && (c as HTMLElement).style.borderTop);
        const line = lines.map((c) => c.getBoundingClientRect().y).find((y) => y > r.y + 2 && y < r.y + r.height - 2);
        if (line === undefined) return 'no line under the box';
        const hit = document.elementFromPoint(r.x + r.width / 2, line);
        return hit && el.contains(hit) ? 'box' : `other: ${hit?.tagName}`;
      });
      assert.equal(onLine, 'box', `${where}: the event sits above the hour line`);
      // "+N more" opens the day's list.
      await (touch ? more.tap() : more.click());
      assert.equal(await tab.evaluate(() => (window as any).__listed), '2026-11-30');
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});
