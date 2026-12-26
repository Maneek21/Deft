import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appHtml, appStyles } from '../../test/mounted/app-styles';

// Release 170, calendar in a browser: the real Week, Day and header on the app's styles. What only a laid-out page can
// show: that two events at one time can both be pressed, that all-day events answer the keyboard, that a narrow box
// never cuts a time off, and that the phone header is two rows.
const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const { chromium } = require('playwright');
const { build } = require('esbuild');

const NEXT_LINK = "import { createElement } from 'react'; export default function Link({ href, children, prefetch, ...rest }) { return createElement('a', { href, ...rest }, children); }";

const event = (id: string, title: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
  id, title, body: null, event_type: 'calendar_event', url: null, timestamp: start, source: 'native', viewer_is_owner: true, documents: [],
  metadata: { start, end, attendees: [], status: 'confirmed', ...extra },
});
const at = (time: string) => `2026-12-16T${time}:00.000Z`;
const allDay = (id: string, title: string) => event(id, title, at('00:00'), at('23:00'), { allDay: true });
const bucket = (events: unknown[]) => ({ events, tasks: [], notes: [], reminders: [] });

const ALL_DAY = bucket([allDay('holiday', 'Holiday'), allDay('offsite', 'Offsite'), allDay('fair', 'Fair'), allDay('audit', 'Audit')]);
const PAIR = bucket([event('vendor', 'Vendor call', at('09:00'), at('10:00')), event('sound', 'Sound check', at('09:00'), at('10:00'))]);
// Long titles: a narrow box has to wrap them, and keep the start time whole under them.
const REVIEW = 'Design review of the public status page with engineering';
const STANDUP = 'Standup with the whole support team';
const MONTH = {
  events: [event('call', 'Call with Larkspur Health', at('10:00'), at('11:00'))],
  tasks: [{ id: 't1', number: 4, title: 'Press embargo list', status: 'todo', priority: 'p2', project_prefix: 'BEA', due_date: at('00:00') }],
  notes: [], reminders: [],
};
const PEOPLE = [
  { id: 'u1', name: 'Nadia Okafor', email: 'nadia@x.test', kind: 'human' },
  { id: 'u2', name: 'Build helper', email: 'build@x.test', kind: 'agent' },
  { id: 'u3', name: 'Priya Ramanathan', email: 'priya@x.test', kind: 'human' },
];
const EDITED = event('edited', 'Planning', at('10:00'), at('11:00'), { attendees: PEOPLE.map((p) => ({ name: p.name, email: p.email })) });
// Two one-hour events: a title that needs two lines, and one that does not.
const LONG = 'Security review of the public status page with the whole engineering team and everyone on call in the launch week';
const HOURS = bucket([
  event('long', LONG, at('10:00'), at('11:00'), { attendees: [{ email: 'a@x.test' }, { email: 'b@x.test' }] }),
  event('lunch', 'Lunch', at('12:00'), at('13:00'), { attendees: [{ email: 'a@x.test' }, { email: 'b@x.test' }] }),
]);
const CROWD = bucket([
  event('review', REVIEW, at('10:00'), at('11:00'), { attendees: [{ email: 'a@x.test' }, { email: 'b@x.test' }] }),
  event('standup', STANDUP, at('10:00'), at('10:15')),
  event('planning', 'Planning', at('10:30'), at('11:30'), { location: 'Room 2' }),
]);

// Four at one time: a phone's Day splits them into boxes too narrow for a time range.
const BUSY = bucket([
  event('review', REVIEW, at('10:00'), at('11:00'), { attendees: [{ email: 'a@x.test' }, { email: 'b@x.test' }] }),
  event('standup', STANDUP, at('10:00'), at('10:15')),
  event('planning', 'Planning', at('10:00'), at('11:00'), { location: 'Room 2' }),
  event('retro', 'Retro', at('10:00'), at('11:00')),
]);

// The page needs an address of its own: the app's API client reads localStorage as the bundle loads.
const ORIGIN = 'http://calendar.test';

let css = '';
let js = '';
let browser: any;
before(async () => {
  css = await appStyles(['src/components/calendar', 'src/components/page-header.tsx', 'src/components/segmented-tabs.tsx', 'src/components/record-key.tsx', 'src/components/task-card-unified.tsx', 'src/components/status-mark.tsx', 'src/components/ai-badge.tsx', 'src/components/person-avatar.tsx']);
  const source = (file: string) => JSON.stringify(path.join(web, 'src', file));
  const result = await build({
    stdin: {
      contents: `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { WeekView } from ${source('components/calendar/week-view.tsx')};
import { DayView } from ${source('components/calendar/day-view.tsx')};
import { CalendarHeader } from ${source('components/calendar/calendar-header.tsx')};
import { MonthView } from ${source('components/calendar/month-view.tsx')};
import { CreateEventModal } from ${source('components/calendar/create-event-modal.tsx')};
import { setUserTimezone } from ${source('lib/time.ts')};
setUserTimezone('UTC');
const anchor = new Date(2026, 11, 16, 12);
const note = (key, value) => { window.__seen = [...(window.__seen ?? []), key + ':' + value]; };
const { view, bucket, width } = window.__mount;
const views = {
  edit: () => createElement(CreateEventModal, { editEvent: bucket, onClose() {} }),
  month: () => createElement(MonthView, { anchor, buckets: new Map([['2026-12-16', bucket]]), selectedDay: null, onSelectDay: (key) => note('day', key), onDrillDown: (key) => note('open', key) }),
  week: () => createElement(WeekView, { anchor, buckets: new Map([['2026-12-16', bucket]]), selectedDay: null,
    onSelectDay: (key) => note('day', key), onShowDayList: (key) => note('list', key), onEventClick: (e) => note('event', e.id) }),
  day: () => createElement(DayView, { anchor, bucket, onEventClick: (e) => note('event', e.id), onShowDayList: (key) => note('list', key) }),
  header: () => createElement(CalendarHeader, { view: bucket, anchor: new Date(2026, 11, 18), onPrev() {}, onNext() {}, onToday() {}, onViewChange() {}, onNewEvent() {} }),
};
createRoot(document.getElementById('root')).render(createElement('div', { style: { height: '700px', width, display: 'flex', flexDirection: 'column' } }, views[view]()));`,
      resolveDir: web,
      loader: 'tsx',
    },
    bundle: true, write: false, platform: 'browser', format: 'iife', logLevel: 'silent', jsx: 'automatic', loader: { '.css': 'empty' },
    banner: { js: 'var process = { env: {} };' },
    alias: { '@': path.join(web, 'src') },
    define: { 'process.env.NODE_ENV': '"test"', 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify(ORIGIN) },
    plugins: [{ name: 'next-stubs', setup(b: any) {
      b.onResolve({ filter: /^next\/link$/ }, (args: any) => ({ path: args.path, namespace: 'next-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({ contents: NEXT_LINK, loader: 'js', resolveDir: web }));
    } }],
  });
  js = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.DEFT_TEST_BROWSER_EXECUTABLE ? { executablePath: process.env.DEFT_TEST_BROWSER_EXECUTABLE } : {}) });
});
after(async () => { await browser?.close(); });

/** A page with one view mounted: at `screen` px wide, on a phone when narrower than 700. */
async function mount(view: 'week' | 'day' | 'month' | 'header' | 'edit', value: unknown, screen: number, width = '100%') {
  const phone = screen < 700;
  const context = await browser.newContext({ viewport: { width: screen, height: 800 }, timezoneId: 'UTC', ...(phone ? { hasTouch: true, isMobile: true } : {}) });
  const tab = await context.newPage();
  tab.setDefaultTimeout(6000);
  const errors: string[] = [];
  tab.on('pageerror', (error: Error) => errors.push(error.message));
  await tab.route('**/*', (route: any) => {
    const url: string = route.request().url();
    if (!url.startsWith(`${ORIGIN}/`)) return route.abort();
    if (url.startsWith(`${ORIGIN}/api/`)) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(url.endsWith('/api/members') ? PEOPLE : {}) });
    return route.fulfill({ contentType: 'text/html', body: appHtml({ theme: 'light', css }) });
  });
  await tab.goto(`${ORIGIN}/calendar`);
  await tab.evaluate((given: unknown) => { (window as any).__mount = given; }, { view, bucket: value, width });
  await tab.addScriptTag({ content: js });
  // A page that does not render says why.
  await tab.locator('button').first().waitFor().catch((error: Error) => { throw new Error(`${error.message}\n${errors.join('\n')}`); });
  return { context, tab, errors };
}
const seen = (tab: any): Promise<string[]> => tab.evaluate(() => (window as any).__seen ?? []);

test('week: an all-day event, "+1" and the date heading answer the keyboard', async () => {
  const { context, tab, errors } = await mount('week', ALL_DAY, 1280);
  for (const target of [
    tab.getByRole('button', { name: 'Holiday', exact: true }),
    tab.getByRole('button', { name: '1 more all-day item' }),
    tab.locator('button[aria-pressed]').nth(3),
  ]) {
    await target.focus();
    await tab.keyboard.press('Enter');
  }
  assert.deepEqual(await seen(tab), ['event:holiday', 'list:2026-12-16', 'day:2026-12-16']);
  assert.deepEqual(errors, []);
  await context.close();
});

test('week: two events at one time are both there after layout, side by side, and each opens its own', async () => {
  const { context, tab, errors } = await mount('week', PAIR, 1280);
  const boxes = tab.getByTestId('week-event');
  await tab.waitForFunction(() => document.querySelectorAll('[data-testid="week-event"]').length === 2);
  const [a, b] = [(await boxes.nth(0).boundingBox())!, (await boxes.nth(1).boundingBox())!];
  assert.ok(Math.min(a.x + a.width, b.x + b.width) <= Math.max(a.x, b.x), `they do not cover each other (${JSON.stringify([a, b])})`);
  await boxes.nth(0).click();
  await boxes.nth(1).click();
  assert.deepEqual((await seen(tab)).sort(), ['event:sound', 'event:vendor']);
  assert.deepEqual(errors, []);
  await context.close();
});

test('narrow boxes, Week and phone Day: the title on the lines that fit, a whole short time or none', async () => {
  for (const [view, screen, value, wideFrom] of [['week', 1280, CROWD, 124], ['day', 390, BUSY, 136]] as const) {
    const { context, tab, errors } = await mount(view, value, screen);
    const boxes = tab.getByTestId(`${view}-event`);
    await boxes.first().waitFor();
    const shown: Array<{ name: string; width: number; text: string; cut: boolean; lines: number; spills: boolean }> = await boxes.evaluateAll((list: HTMLElement[]) => list.map((box) => ({
      name: box.getAttribute('aria-label')!.replace(/\s+/g, ' '),
      width: box.getBoundingClientRect().width,
      text: box.innerText.replace(/\s+/g, ' ').trim(),
      cut: [...box.querySelectorAll<HTMLElement>('[data-event-start], [data-event-time]')]
        .some((time) => time.getClientRects().length > 0 && time.scrollWidth > time.clientWidth + 1),
      lines: Math.round(box.querySelector<HTMLElement>('[data-event-title]')!.clientHeight / 14),
      spills: [...box.querySelectorAll<HTMLElement>('[data-event-title], [data-event-start]')]
        .some((part) => part.getClientRects().length > 0 && part.getBoundingClientRect().bottom > box.getBoundingClientRect().bottom + 1),
    })));
    assert.ok(shown.length > 0, view);
    for (const box of shown) {
      assert.ok(box.width < wideFrom, `${view}: this is a narrow box (${JSON.stringify(box)})`);
      assert.equal(box.cut, false, `${view}: no cut-off time (${JSON.stringify(box)})`);
      assert.equal(box.spills, false, `${view}: the title and the time end inside the box (${JSON.stringify(box)})`);
      assert.doesNotMatch(box.text, /AM|PM|–|·|attendee|Room/, `${view}: only the title and a short start (${JSON.stringify(box)})`);
      assert.doesNotMatch(box.text, /(^| )\d+$/, `${view}: no number on its own (${JSON.stringify(box)})`);
      if (box.name.startsWith(STANDUP)) assert.doesNotMatch(box.text, /\d/, `${view}: a short event is its title alone (${JSON.stringify(box)})`);
    }
    const review = shown.find((box) => box.name.startsWith(REVIEW))!;
    assert.equal(review.name, `${REVIEW}, 10:00 AM – 11:00 AM, 2 attendees`);
    assert.match(review.text, /10:00$/, `${view}: the short start shows under the title`);
    assert.ok(review.lines >= 3, `${view}: an hour's box gives its long title three lines (${JSON.stringify(review)})`);
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test('month: a narrow day gives its titles the width; a wide one keeps the time beside them', async () => {
  for (const [width, narrow] of [['760px', true], ['1240px', false]] as const) {
    const { context, tab, errors } = await mount('month', MONTH, 1280, width);
    const chip = tab.getByRole('button', { name: /Call with Larkspur Health/ });
    await chip.waitFor();
    // The card's own button: the drag wrapper round it is a button too.
    const task = tab.locator('button[title="BEA-4 Press embargo list"]');
    const widths = {
      time: (await chip.locator('[data-item-time]').boundingBox())!.width,
      // The key's wrapper is what steps aside (read, not seen); the tag inside it keeps its own size.
      key: (await task.getByText('BEA-4').locator('..').boundingBox())!.width,
      title: (await chip.locator('[data-item-title]').boundingBox())!.width,
      chip: (await chip.boundingBox())!.width,
      taskTitle: (await task.getByText('Press embargo list', { exact: true }).boundingBox())!.width,
      task: (await task.boundingBox())!.width,
    };
    if (narrow) {
      assert.ok(widths.time <= 1 && widths.key <= 1, `the time and the key step aside (${JSON.stringify(widths)})`);
      assert.ok(widths.title >= widths.chip - 16, `the event's title has the chip's width (${JSON.stringify(widths)})`);
      // The shared task card keeps only its status mark beside the title.
      assert.ok(widths.taskTitle >= widths.task - 32, `the task's title has the card's width (${JSON.stringify(widths)})`);
    } else {
      assert.ok(widths.time > 30, `the time shows (${JSON.stringify(widths)})`);
    }
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test('month: a double press opens its day once, and the next press counts for itself', async () => {
  const { context, tab, errors } = await mount('month', MONTH, 1280);
  const press = async (target: any) => {
    const box = await target.boundingBox();
    await tab.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (const clickCount of [1, 2]) { await tab.mouse.down({ clickCount }); await tab.mouse.up({ clickCount }); }
  };
  const cell = (day: number) => tab.locator('.cursor-pointer:not([data-outside])').filter({ hasText: new RegExp(`^${day}(?!\\d)`) });
  await press(cell(22));
  assert.deepEqual(await seen(tab), ['day:2026-12-22', 'open:2026-12-22']);
  // A third press right after goes to what is there by then.
  await tab.mouse.down({ clickCount: 3 });
  await tab.mouse.up({ clickCount: 3 });
  assert.deepEqual(await seen(tab), ['day:2026-12-22', 'open:2026-12-22', 'day:2026-12-22']);
  await press(cell(23));
  assert.deepEqual((await seen(tab)).slice(3), ['day:2026-12-23', 'open:2026-12-23']);
  assert.deepEqual(errors, []);
  await context.close();
});

test('a wide box keeps the whole time range', async () => {
  const { context, tab, errors } = await mount('day', CROWD, 1280);
  const time = tab.getByTestId('day-event').first().locator('[data-event-time]');
  await time.waitFor();
  assert.match(await time.innerText(), /AM\s+–\s+/);
  assert.equal(await time.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1), true);
  assert.deepEqual(errors, []);
  await context.close();
});

test('header on a phone, 360 and 390 px: the title beside New, the views beside Previous, Today and Next', async () => {
  for (const screen of [360, 390]) {
    for (const view of ['day', 'month']) {
      const { context, tab, errors } = await mount('header', view, screen);
      await tab.waitForFunction((day: boolean) => !day || /^Fri,/.test(document.querySelector('h1')?.textContent ?? ''), view === 'day');
      const middle = async (locator: any) => { const box = (await locator.boundingBox())!; return { y: box.y + box.height / 2, box }; };
      const title = await middle(tab.locator('h1'));
      const make = await middle(tab.getByRole('button', { name: /New/ }));
      const tabs = await middle(tab.getByRole('tablist'));
      const today = await middle(tab.getByRole('button', { name: 'Today' }));
      const where = `${screen} ${view}`;
      assert.ok(title.box.height <= 34, `${where}: the title is one line (${JSON.stringify(title.box)})`);
      assert.ok(make.box.y < title.box.y + title.box.height && make.box.y + make.box.height > title.box.y, `${where}: New is beside the title`);
      assert.ok(Math.abs(tabs.y - today.y) <= 8, `${where}: Today is beside the views (${tabs.y} and ${today.y})`);
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${where}: nothing past the screen`);
      assert.deepEqual(errors, []);
      await context.close();
    }
  }
});

test('event dialog on a phone, 360 and 390 px: Save changes is whole and stays; Enter saves; the chips are quiet', async () => {
  for (const screen of [360, 390]) {
    const { context, tab, errors } = await mount('edit', EDITED, screen);
    await tab.setViewportSize({ width: screen, height: 620 });
    const save = tab.getByRole('button', { name: 'Save changes' });
    // The form is taller than the dialog; the button is whole and on top before and after it scrolls.
    const whole = () => save.evaluate((button: HTMLElement) => {
      const r = button.getBoundingClientRect();
      return r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight
        && [r.top + 2, r.bottom - 2].every((y) => button.contains(document.elementFromPoint(r.x + r.width / 2, y)));
    });
    await save.waitFor();
    assert.equal(await whole(), true, `${screen}: whole on opening`);
    await tab.getByLabel('Description').scrollIntoViewIfNeeded();
    assert.equal(await whole(), true, `${screen}: still whole after scrolling`);
    assert.deepEqual((await tab.getByRole('dialog').locator('button').allInnerTexts()).slice(-2), ['Cancel', 'Save changes']);

    const chips = tab.getByTestId('attendee-chip');
    await tab.waitForFunction(() => document.querySelectorAll('[data-testid="attendee-chip"]').length === 3);
    const centres: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < 3; i += 1) {
      const chip = (await chips.nth(i).boundingBox())!;
      assert.ok(chip.height <= 34 && chip.height >= 30, `${screen}: a quiet chip (${JSON.stringify(chip)})`);
      const remove = chips.nth(i).getByRole('button');
      const reach: boolean = await remove.evaluate((button: HTMLElement) => {
        button.scrollIntoView({ block: 'center' });
        const r = button.getBoundingClientRect();
        const x = r.x + r.width / 2;
        const y = r.y + r.height / 2;
        return [[0, -21], [0, 21], [-21, 0], [21, 0]].every(([dx, dy]) => button.contains(document.elementFromPoint(x + dx!, y + dy!)));
      });
      assert.equal(reach, true, `${screen}: chip ${i}'s remove button reaches 44 px`);
    }
    for (let i = 0; i < 3; i += 1) {
      const r = (await chips.nth(i).getByRole('button').boundingBox())!;
      centres.push({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
    }
    for (const [a, b] of [[0, 1], [0, 2], [1, 2]] as const) {
      const [one, two] = [centres[a]!, centres[b]!];
      assert.ok(Math.abs(one.x - two.x) >= 44 || Math.abs(one.y - two.y) >= 43.5, `${screen}: reaches ${a} and ${b} stay apart (${JSON.stringify(centres)})`);
    }

    const saved = tab.waitForRequest((request: any) => request.method() === 'PATCH');
    await tab.getByLabel('Title').press('Enter');
    assert.match((await saved).url(), /\/api\/events\/edited$/);
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test('an event that is moved while the server cannot be reached says so in plain words, and is saved on the next try', async () => {
  const { context, tab } = await mount('edit', EDITED, 1440);
  let down = true;
  await tab.route('**/api/events/**', (route: any) => (down ? route.abort('connectionrefused') : route.fulfill({ contentType: 'application/json', body: '{}' })));
  const save = tab.getByRole('button', { name: 'Save changes' });
  await save.click();
  await tab.getByText('The event was not saved. Check your connection and try again.').waitFor();
  assert.equal(await tab.getByText(/failed to fetch/i).count(), 0);
  down = false;
  await save.click();
  await tab.getByText('The event was not saved.').waitFor({ state: 'detached' });
  await context.close();
});

test('day on a laptop: a long one-hour title takes two lines and the count gives way; a short one keeps it', async () => {
  const { context, tab, errors } = await mount('day', HOURS, 1280, '600px');
  for (const [title, lines, counted] of [[LONG, 2, false], ['Lunch', 1, true]] as const) {
    const box = tab.getByTestId('day-event').filter({ hasText: title });
    await box.waitFor();
    const shown = await box.evaluate((el: HTMLElement) => {
      const b = el.getBoundingClientRect();
      const count = el.querySelector('[data-event-count]')!.getBoundingClientRect();
      const time = el.querySelector('[data-event-time]')!.getBoundingClientRect();
      return {
        lines: Math.round(el.querySelector('[data-event-title]')!.clientHeight / 18),
        time: time.bottom <= b.bottom + 0.5,
        count: count.left < b.right && count.bottom <= b.bottom + 0.5,
        // Cut in half: inside the box from the side, but past its end.
        cut: count.left < b.right && count.bottom > b.bottom + 0.5,
      };
    });
    assert.deepEqual(shown, { lines, time: true, count: counted, cut: false }, title);
  }
  assert.deepEqual(errors, []);
  await context.close();
});
