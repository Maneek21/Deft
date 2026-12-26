import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MonthView } from '@/components/calendar/month-view';
import { WeekView } from '@/components/calendar/week-view';
import { DayView } from '@/components/calendar/day-view';
import { DayDetailPanel } from '@/components/calendar/day-detail-panel';
import { CalendarHeader, getTitle } from '@/components/calendar/calendar-header';
import { ITEM_COLORS, ITEM_TINTS, daySummary, getEventTint, toDateKey, type DayBucket } from '@/lib/calendar';
import { setUserTimezone } from '@/lib/time';
import { below, tokensFor } from './theme-tokens';

// Release 170, calendar: fixed source colours that never follow the highlight, events show their times, today is marked
// by more than colour, and nothing is smaller than 11px or drawn in a colour of its own.

setUserTimezone('UTC');

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const folder = fileURLToPath(new URL('../components/calendar', import.meta.url));
const SOURCES: Array<[string, string]> = [
  ...readdirSync(folder).filter((name) => name.endsWith('.tsx')).map((name): [string, string] => [name, read(`../components/calendar/${name}`)]),
  ['page.tsx', read('../app/(app)/calendar/page.tsx')],
  ['lib/calendar.ts', read('../lib/calendar.ts')],
];

/** A day in the month being shown, at noon UTC so that it is the same day in the view's zone. */
const now = new Date();
const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
const todayKey = toDateKey(today);
const at = (time: string) => `${todayKey}T${time}:00.000Z`;

const event = (id: string, title: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
  id, title, body: null, event_type: 'calendar_event', url: null, timestamp: start, source: 'native', viewer_is_owner: true,
  metadata: { start, end, attendees: [], status: 'confirmed' }, ...extra,
});

const BUCKET: DayBucket = {
  events: [event('e1', 'Press check', at('11:00'), at('11:30'))],
  tasks: [{ id: 't1', number: 3, title: 'Print run', status: 'done', priority: 'p0', due_date: todayKey, project_prefix: 'FEST', project_color: null }],
  notes: [{ id: 'n1', title: 'Run sheet', icon: null, created_at: at('09:00') }],
  reminders: [{ id: 'r1', message: 'Call the hotel', remind_at: at('15:30'), is_sent: false }],
};
const BUCKETS = new Map([[todayKey, BUCKET]]);

const month = () => renderToStaticMarkup(createElement(MonthView, {
  anchor: new Date(today.getFullYear(), today.getMonth(), 1), buckets: BUCKETS, selectedDay: null,
  onSelectDay() {}, onDrillDown() {},
}));
const week = () => renderToStaticMarkup(createElement(WeekView, { anchor: today, buckets: BUCKETS, selectedDay: null, onSelectDay() {} }));

test('calendar files hold no colour of their own, no size under 11px, no uppercase, no blur and no browser confirm', () => {
  for (const [name, source] of SOURCES) {
    assert.deepEqual(source.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g) ?? [], [], `${name}: a raw colour`);
    assert.deepEqual([...source.matchAll(/text-\[([\d.]+)px\]|fontSize\s*[:=]\s*['"{]?\s*([\d.]+)/g)]
      .map((m) => Number(m[1] ?? m[2])).filter((size) => size < 11), [], `${name}: a size under 11px`);
    assert.doesNotMatch(source, /\buppercase\b|toUpperCase\(\)/, `${name}: uppercase`);
    assert.doesNotMatch(source, /backdrop-blur|shadow-\[(?!var\(--shadow-)/, `${name}: a shadow or blur of its own`);
    assert.doesNotMatch(source, /(?<![\w.])confirm\(|window\.confirm/, `${name}: a browser confirm`);
  }
});

test('every calendar source takes one of the six fixed tint pairs, readable in both modes and never the highlight', () => {
  const tint = /^var\(--person-tint-([1-6])-(fg|bg)\)$/;
  for (const [kind, pair] of Object.entries(ITEM_TINTS)) {
    const fg = tint.exec(pair.fg), bg = tint.exec(pair.bg);
    assert.ok(fg && bg, `${kind}: ${pair.fg} on ${pair.bg}`);
    assert.deepEqual([fg![1], fg![2], bg![2]], [bg![1], 'fg', 'bg'], `${kind}: one pair`);
    for (const theme of ['light', 'dark'] as const) {
      const tokens = tokensFor(theme);
      assert.deepEqual(below(tokens, 4.5, [[pair.fg, pair.bg], ['--on-surface', pair.bg], ['--on-surface-variant', pair.bg]]), [], `${kind} in ${theme}`);
      // The dot against the card it sits on.
      assert.deepEqual(below(tokens, 3, [[pair.fg, '--surface-container']]), [], `${kind} mark in ${theme}`);
    }
  }
  assert.deepEqual(getEventTint('native'), ITEM_TINTS.eventNative);
  assert.deepEqual(getEventTint('ics'), ITEM_TINTS.eventIcs);
  assert.deepEqual(getEventTint('google_calendar'), ITEM_TINTS.eventGoogle);
  assert.deepEqual(getEventTint('something_else'), ITEM_TINTS.event);
  // The sources a person can have side by side stay apart.
  const apart = [ITEM_TINTS.eventNative, ITEM_TINTS.eventIcs, ITEM_TINTS.eventGoogle, ITEM_TINTS.task, ITEM_TINTS.note, ITEM_TINTS.reminder];
  assert.equal(new Set(apart.map((pair) => pair.fg)).size, apart.length);
});

test('month: today is marked by more than colour, and only today', () => {
  const html = month();
  assert.equal((html.match(/aria-current="date"/g) ?? []).length, 1);
  const cell = html.slice(html.indexOf('aria-current="date"'));
  const number = /<span[^>]*data-today="true"[^>]*>(\d+)<\/span>/.exec(cell);
  assert.ok(number, 'the date number of today');
  assert.equal(Number(number![1]), today.getDate());
  assert.match(number![0], /font-bold/, 'heavier');
  assert.match(number![0], /rounded-full/, 'a disc');
  assert.match(number![0], /forced-colors:outline/, 'still marked when colours are forced');
  assert.match(cell, /<span class="sr-only">Today<\/span>/);
});

test('month: a day outside the month is quiet, not faded; events keep their times', () => {
  const html = month();
  assert.doesNotMatch(html, /opacity:\s*0\.3/);
  assert.match(html, /data-outside="true"/);
  assert.match(html, /Press check[\s\S]*?11:00 AM/);
});

test('month on a phone: the dots are named', () => {
  assert.match(month(), /role="img" aria-label="1 event, 1 task, 1 document, 1 reminder"/);
});

test('week: a timed event shows its time, today is named, and the all-day row is in sentence case', () => {
  const html = week();
  assert.match(html, /Press check[\s\S]*?11:00 AM – 11:30 AM/);
  assert.equal((html.match(/aria-current="date"/g) ?? []).length, 1);
  assert.match(html, />All day</);
  assert.doesNotMatch(html, />all-day</);
});

test('day list: section labels are sentence case, a done task is struck but not faded, and priority is written', () => {
  const html = renderToStaticMarkup(createElement(DayDetailPanel, { dateKey: todayKey, bucket: BUCKET, onClose() {} }));
  for (const label of ['Events', 'Tasks', 'Documents', 'Reminders']) assert.match(html, new RegExp(`class="deft-label"[^>]*>${label}<`));
  assert.match(html, /class="[^"]*\bline-through\b[^"]*"[^>]*>Print run</);
  assert.doesNotMatch(html, /opacity:\s*0\.5/);
  assert.match(html, />P0</);
  assert.match(html, /aria-label="Close day details"/);
  assert.match(html, /aria-label="Close"/);
});

test('day view: an event is filled with its source pair over the card, so the hour lines never show through', () => {
  const html = renderToStaticMarkup(createElement(DayView, { anchor: today, bucket: BUCKET }));
  const box = /<button[^>]*data-testid="day-event"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(box, /--cal-bg:var\(--person-tint-[1-6]-bg\)/);
  // 170: a 1px line of the source's colour all round (.deft-cal-item), never a bar on one edge.
  assert.match(box, /class="deft-cal-item /);
  assert.match(box, /--cal-fg:var\(--person-tint-[1-6]-fg\)/);
  assert.doesNotMatch(box, /border-left/);
  assert.match(html, /11:00 AM – 11:30 AM/);
});

test('header: the period is the page title and New event is its one filled button', () => {
  const html = renderToStaticMarkup(createElement(CalendarHeader, {
    view: 'month', anchor: new Date(2026, 11, 1),
    onPrev() {}, onNext() {}, onToday() {}, onViewChange() {}, onNewEvent() {},
  }));
  assert.match(html, /<h1 class="deft-page-title[^"]*"[^>]*>December 2026<\/h1>/);
  const filled = [...html.matchAll(/<(?:button|a)\b[^>]*class="[^"]*\bdeft-btn-primary\b[^"]*"[^>]*>[\s\S]*?<\/(?:button|a)>/g)];
  assert.equal(filled.length, 1);
  assert.match(filled[0]![0], /New event/);
  assert.match(html, /href="\/settings\/calendar"/);
});

test('the event and new-event boxes are the shared dialog; deleting asks in the shared confirm box', () => {
  const detail = read('../components/calendar/event-detail-modal.tsx');
  const create = read('../components/calendar/create-event-modal.tsx');
  for (const source of [detail, create]) assert.match(source, /<AppDialog\b/);
  assert.match(detail, /<ConfirmDialog\b[\s\S]*?title="Delete this event\?"[\s\S]*?danger/);
  assert.match(create, /initialFocusRef=\{inputRef\}/, 'the title still takes the focus on opening');
});

test('people are circles and agents squares in both boxes: the kind, Defty by id, and the word Agent', () => {
  for (const file of ['event-detail-modal.tsx', 'create-event-modal.tsx']) {
    const source = read(`../components/calendar/${file}`);
    assert.match(source, /<PersonAvatar\b[^>]*kind=\{[^}]*kind\}[^>]*isDefty=\{/, `${file}: kind and isDefty`);
    assert.match(source, /useDeftyUserId\(\)/, `${file}: Defty by id`);
    assert.match(source, /<AIBadge\b/, `${file}: the word Agent`);
  }
});

test('the views sit on one floating card, a failed load says so, and the passing note is in the shared notice column', () => {
  const page = read('../app/(app)/calendar/page.tsx');
  assert.match(page, /data-testid="calendar-card"\s+className="deft-soft-card /);
  assert.match(page, /<Callout tone="error"/);
  assert.match(page, /Couldn't load the calendar\. What you see may be out of date\./);
  assert.match(page, /<BottomNotice>/);
});

// Fix round 1.

const bucketOf = (events: DayBucket['events']): DayBucket => ({ events, tasks: [], notes: [], reminders: [] });
const panel = (props: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(DayDetailPanel, { dateKey: todayKey, bucket: BUCKET, onClose() {}, ...props }));

test('week: two events at one time sit side by side, and each is a button of its own', () => {
  const pair = bucketOf([event('a', 'Vendor call', at('15:00'), at('16:00')), event('b', 'Sound check', at('15:00'), at('16:00'))]);
  const html = renderToStaticMarkup(createElement(WeekView, { anchor: today, buckets: new Map([[todayKey, pair]]), selectedDay: null, onSelectDay() {} }));
  const boxes = [...html.matchAll(/<button[^>]*data-testid="week-event"[^>]*>/g)].map((m) => m[0]);
  assert.equal(boxes.length, 2);
  assert.match(boxes.join(''), /left:calc\(0% \+ 4px\)[\s\S]*left:calc\(50% \+ 4px\)/);
  for (const title of ['Vendor call', 'Sound check']) assert.match(html, new RegExp(`>${title}<`));
});

test('events in week, day and the day list are real buttons', () => {
  assert.match(week(), /<button[^>]*data-testid="week-event"/);
  assert.match(renderToStaticMarkup(createElement(DayView, { anchor: today, bucket: BUCKET })), /<button[^>]*data-testid="day-event"/);
  const allDay = bucketOf([event('h', 'Holiday', at('00:00'), at('23:00'), { metadata: { allDay: true, start: at('00:00'), attendees: [] } })]);
  assert.match(renderToStaticMarkup(createElement(DayView, { anchor: today, bucket: allDay })), /<button[^>]*>(?:(?!<\/button>)[\s\S])*Holiday/);
  assert.match(panel({}), /<button[^>]*>Press check<\/button>/);
});

test('week opens with the first hour label whole', () => {
  assert.match(read('../components/calendar/week-view.tsx'), /scrollTop = 8 \* ROW_HEIGHT - HOUR_LABEL_ROOM/);
});

test('day: a long title is held to the lines that leave room for the time', () => {
  const title = 'A very long planning meeting about the autumn programme and everything around it';
  const clamp = (end: string) => /--title-lines:(\d+)/.exec(
    renderToStaticMarkup(createElement(DayView, { anchor: today, bucket: bucketOf([event('l', title, at('10:00'), at(end))]) })),
  )?.[1];
  assert.equal(clamp('11:00'), '2');
  assert.equal(clamp('11:30'), '3');
});

test('header: a short day title on a phone, each year once across two years, and tabs that fit beside Today', () => {
  const day = new Date(2026, 11, 18);
  assert.equal(getTitle('day', day, true), 'Fri, Dec 18, 2026');
  assert.equal(getTitle('day', day, false), 'Friday, December 18, 2026');
  assert.equal(getTitle('week', new Date(2026, 11, 30), false), 'Dec 27, 2026 – Jan 2, 2027');
  assert.equal(getTitle('week', day, false), 'Dec 13 – Dec 19, 2026');
  const header = read('../components/calendar/calendar-header.tsx');
  assert.match(header, /max-\[420px\]:\[&_\.deft-tab\]:px-2/);
  assert.doesNotMatch(header, /basis-60/);
});

test('one colour per kind: Deft events are the green pair and the mark of events, imported calendars the olive one', () => {
  assert.equal(getEventTint('native').fg, 'var(--person-tint-2-fg)');
  assert.equal(getEventTint('google_calendar').fg, 'var(--person-tint-6-fg)');
  assert.equal(ITEM_COLORS.event, ITEM_COLORS.eventNative);
});

test('the event box deletes quietly; the question has the solid red button', () => {
  const detail = read('../components/calendar/event-detail-modal.tsx');
  const trigger = /onClick=\{\(\) => setConfirmingDelete\(true\)\}[\s\S]*?<\/button>/.exec(detail)?.[0] ?? '';
  assert.match(trigger, /deft-btn-ghost[^"]*text-\[var\(--danger\)\]/);
  assert.doesNotMatch(trigger, /deft-btn-danger/);
});

test('a reschedule that cannot reach the server says so too', () => {
  const page = read('../app/(app)/calendar/page.tsx');
  const handler = page.slice(page.indexOf('const handleTaskReschedule'), page.indexOf('const handleEventClick'));
  // No answer comes back as a refusal (ui-tests/task-changes-elsewhere-mounted.test.ts drops the connection).
  assert.match(handler, /changeShownTask\([\s\S]*if \(refusal\) setToast\('Couldn\\'t reschedule the task'\)/);
  assert.match(read('../lib/change-task.ts'), /sendTaskChange\(\(\) => api\.patch/);
});

test('day list: the count leaves zeros out, says "1 event" and documents, and counts reminders', () => {
  assert.equal(daySummary(BUCKET), '1 event, 1 task, 1 document, 1 reminder');
  assert.equal(daySummary(bucketOf([event('a', 'A', at('09:00'), at('10:00')), event('b', 'B', at('11:00'), at('12:00'))])), '2 events');
  assert.equal(daySummary(bucketOf([])), null);
  assert.match(panel({}), />1 event, 1 task, 1 document, 1 reminder</);
  assert.doesNotMatch(panel({ bucket: null }), /\b0 (?:events|tasks|notes|documents)/);
});

test('day list: a failed load never reads as an empty day', () => {
  const html = panel({ bucket: null, failed: true, onRetry() {} });
  assert.doesNotMatch(html, /Nothing on this day/);
  assert.match(html, /Couldn&#x27;t load this day\./);
  assert.match(html, />Try again</);
  assert.match(panel({ bucket: null }), /Nothing on this day/);
  assert.match(read('../app/(app)/calendar/page.tsx'), /<DayDetailPanel[\s\S]*?failed=\{loadFailed\}/);
});

test('day list: a reminder shows its time in the account\'s zone', () => {
  setUserTimezone('Pacific/Auckland');
  try {
    assert.match(panel({}), />4:30 AM</);
  } finally {
    setUserTimezone('UTC');
  }
});

test('new event: a chosen agent keeps its tag, long addresses wrap, and remove is big enough to press', () => {
  const source = read('../components/calendar/create-event-modal.tsx');
  const chips = source.slice(source.indexOf('attendees.map((a) => {'), source.indexOf('<div className="relative">'));
  assert.match(chips, /<AIBadge\b/);
  assert.match(chips, /h-6 w-6/);
  assert.match(source, /break-all/);
  assert.doesNotMatch(source, /useContext/);
});

test('month: the task chip has no text under 11px, and tasks keep the blue of Week', () => {
  assert.doesNotMatch(month(), /text-\[9px\]|text-\[10px\]/);
  // 170: the chip wears the task pair all over (.deft-cal-task), with no bar on its edge.
  assert.match(month(), /class="deft-cal-task [^"]*"[^>]*--cal-fg:var\(--person-tint-5-fg\);--cal-bg:var\(--person-tint-5-bg\)[^>]*>(?:(?!<\/button>)[\s\S])*Print run/);
  assert.doesNotMatch(month(), /border-left/);
});

// Second look.

test('week: an all-day event, the count of more and the date heading are buttons', () => {
  const holiday = (id: string, title: string) => event(id, title, at('00:00'), at('23:00'), { metadata: { allDay: true, start: at('00:00'), attendees: [] } });
  const crowd = bucketOf([holiday('a', 'Holiday'), holiday('b', 'Offsite'), holiday('c', 'Fair'), holiday('d', 'Audit')]);
  const html = renderToStaticMarkup(createElement(WeekView, { anchor: today, buckets: new Map([[todayKey, crowd]]), selectedDay: null, onSelectDay() {} }));
  // 170: the source's dot leads the title (hidden in a narrow day).
  assert.match(html, /<button[^>]*data-testid="week-all-day-event"[^>]*><span aria-hidden="true" data-cal-dot=""[^>]*><\/span>Holiday<\/button>/);
  assert.match(html, /<button[^>]*data-testid="week-all-day-more"[^>]*aria-label="1 more all-day item"/);
  assert.match(html, /<button type="button" aria-current="date" aria-pressed="false"/);
});

test('a narrow box shows the title and a short start; its name keeps the whole story', () => {
  const meeting = event('m', 'Review', at('10:00'), at('11:00'), { metadata: { start: at('10:00'), end: at('11:00'), location: 'Room 2', attendees: [{ email: 'a@x.test' }, { email: 'b@x.test' }] } });
  const standup = event('s', 'Standup', at('10:00'), at('10:15'));
  for (const view of [
    createElement(WeekView, { anchor: today, buckets: new Map([[todayKey, bucketOf([meeting, standup])]]), selectedDay: null, onSelectDay() {} }),
    createElement(DayView, { anchor: today, bucket: bucketOf([meeting, standup]) }),
  ]) {
    const html = renderToStaticMarkup(view);
    assert.match(html, /aria-label="Review, 10:00 AM – 11:00 AM, Room 2, 2 attendees"/);
    assert.match(html, /aria-label="Standup, 10:00 AM – 10:15 AM"/);
    // One short start, the meeting's: a short event in a narrow box is its title alone.
    assert.deepEqual([...html.matchAll(/data-event-start=""[^>]*>([^<]*)</g)].map((m) => m[1]), ['10:00']);
  }
});

// Last look before the owner.

test('the event form saves from the dialog footer, tied to the form by its id', () => {
  const source = read('../components/calendar/create-event-modal.tsx');
  const footer = source.slice(source.indexOf('footer={'), source.indexOf('<form id='));
  assert.match(footer, /type="submit" form=\{`\$\{fieldId\}-form`\}/);
  assert.match(footer, /Cancel[\s\S]*Save changes/);
  assert.match(source, /<form id=\{`\$\{fieldId\}-form`\}/);
});
