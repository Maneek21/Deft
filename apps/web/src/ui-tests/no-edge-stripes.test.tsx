import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HIGHLIGHTS } from '@deft/shared';
import { MonthView } from '@/components/calendar/month-view';
import { WeekView } from '@/components/calendar/week-view';
import { DayView } from '@/components/calendar/day-view';
import { SuggestionBanner } from '@/components/documents/suggestion-banner';
import { RecoveredDraftNotice } from '@/components/apps/recovered-draft-notice';
import { serializeQuotedMessage } from '@/lib/message-presentation';
import { DOCUMENT_BODY_CLASS } from '@/lib/editor/document-body-class';
import { toDateKey, type DayBucket } from '@/lib/calendar';
import { dateKeyInUserTimezone, setUserTimezone } from '@/lib/time';
import { css, EVERY_COLOUR, over, ratio, resolve, tokensFor } from './theme-tokens';

// Release 170, piece 24: no coloured stripe on one edge of a box, anywhere. Colour goes on the whole surface (a soft
// fill), a small dot or icon, or the text. Each group of places (A to H) is checked here for the old bar gone and the new
// treatment there; the last test re-reads the whole web app for a bar that came back.

setUserTimezone('UTC');
const src = fileURLToPath(new URL('..', import.meta.url));
const read = (relative: string) => readFileSync(path.join(src, relative), 'utf8').replace(/\r\n/g, '\n');
const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
/** The body of the first rule whose selector list is exactly `selector`. */
const rule = (selector: string) => plain.split(`\n${selector} {`)[1]?.split('}')[0] ?? '';
const forced = (selector: string) => plain.split('@media (forced-colors: active) {').slice(1).map((part) => part.split('\n}')[0]!).find((part) => part.includes(selector)) ?? '';
/**
 * A one-edge bar the way it is written in a stylesheet, an inline style or a class name. 1px lines are dividers and
 * gridlines, so a bar is 2px or more:
 * - a border on one side, in CSS (`border-left: 3px`), camelCase (`borderInlineStart: '3px …'`) or a logical name;
 * - Tailwind's one-side border widths (`border-l-2`, `border-b-4`, `border-s-[3px]`);
 * - a hard shadow (no blur) offset on one axis, inset or not, then a colour (`var`, `#`, `rgb`, `color-mix` …), with
 *   spaces or Tailwind's underscores: `inset 3px 0 var(--x)`, `inset 0 2px …`, `inset -3px 0 0 …`, `-3px 0 0 #hex`.
 */
const EDGE_BAR = new RegExp([
  String.raw`border-?(?:left|right|top|bottom|inline-?start|inline-?end|block-?start|block-?end)(?:-?width)?\s*:\s*['"\x60]?\s*[2-9]\d*(?:\.\d+)?px`,
  String.raw`\bborder-[lrtbse]-(?:[2-9]\b|\[[2-9]\d*(?:\.\d+)?px\])`,
  String.raw`shadow[^;{}]*?[:,'"\x60\[][\s_]*(?:inset[\s_]+)?(?:-?[2-9]\d*(?:\.\d+)?px[\s_]+0(?:px)?|0(?:px)?[\s_]+-?[2-9]\d*(?:\.\d+)?px)(?:[\s_]+0(?:px)?){0,2}[\s_]+(?:var\(|#|rgba?\(|hsla?\(|color-mix\(|color\(|currentcolor)`,
].join('|'), 'i');
/** A thin absolutely placed span (or Tailwind ::before/::after) pinned to one edge with a fill. */
function pinnedSpan(line: string): boolean {
  const flat = line.replace(/\b(?:before|after):/g, '');
  return /\babsolute\b/.test(flat) && /\b(?:inset-[xy]-0|left-0|right-0|top-0|bottom-0|start-0|end-0)\b/.test(flat)
    && /(?:^|[\s"'`])[wh]-(?:0\.5|1|\[[2-4]px\])(?=[\s"'`]|$)/.test(flat) && /\bbg-|background/.test(flat);
}
/** Is this line a one-edge bar? */
const edgeBar = (line: string) => EDGE_BAR.test(line) || pinnedSpan(line);
/** Every ::before or ::after in a stylesheet that is pinned to one edge, 1–4px thin, and filled: a bar drawn by a pseudo-element. */
function pseudoBars(sheet: string): string[] {
  const bars: string[] = [];
  for (const [, selector, body] of sheet.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/::?(?:before|after)\b/.test(selector!)) continue;
    const pinned = /(?:^|[;{\s])(?:left|right|top|bottom|inset-inline-start|inset-inline-end|inset-block-start|inset-block-end)\s*:\s*0(?:px)?\s*(?:;|$)/m.test(body!);
    const thin = /(?:^|[;{\s])(?:width|height|inline-size|block-size)\s*:\s*[1-4](?:\.\d+)?px/m.test(body!);
    const filled = /(?:^|[;{\s])background(?:-color)?\s*:\s*(?!none|transparent)/m.test(body!);
    if (pinned && thin && filled) bars.push(selector!.trim().split('\n').pop()!.trim());
  }
  return bars;
}

// One clock and one zone: today is the calendar's own today (the user's zone, UTC here), as a local date for the grids.
const todayKey = dateKeyInUserTimezone(new Date());
const today = (([y, m, d]) => new Date(y!, m! - 1, d!))(todayKey.split('-').map(Number));
const at = (time: string) => `${todayKey}T${time}:00.000Z`;
const event = (id: string, title: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
  id, title, body: null, event_type: 'calendar_event', url: null, timestamp: start, source: 'native', viewer_is_owner: true,
  metadata: { start, end, attendees: [], status: 'confirmed', ...extra },
});
// The owner's case: a kickoff, a 15-minute event and two that overlap, beside an all-day event and a task.
const BUCKET: DayBucket = {
  events: [
    event('k', 'Kickoff', at('09:00'), at('10:00')),
    event('s', 'Quick sync', at('10:30'), at('10:45')),
    event('a', 'Design review', at('13:00'), at('14:00')),
    event('b', 'Vendor call', at('13:30'), at('14:30')),
    event('h', 'Offsite', at('00:00'), at('23:00'), { allDay: true }),
  ],
  tasks: [{ id: 't1', number: 3, title: 'Print run', status: 'todo', priority: 'p1', due_date: todayKey, project_prefix: 'FEST', project_color: null }],
  notes: [], reminders: [],
};
const BUCKETS = new Map([[todayKey, BUCKET]]);
const week = (selectedDay: string | null = null) => renderToStaticMarkup(createElement(WeekView, { anchor: today, buckets: BUCKETS, selectedDay, onSelectDay() {} }));
const month = (selectedDay: string | null = null) => renderToStaticMarkup(createElement(MonthView, {
  anchor: new Date(today.getFullYear(), today.getMonth(), 1), buckets: BUCKETS, selectedDay, onSelectDay() {}, onDrillDown() {},
}));
const tags = (html: string, testId: string) => [...html.matchAll(new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>[\\s\\S]*?</button>`, 'g'))].map((m) => m[0]);

// ── A. Calendar events ───────────────────────────────────────────────────────────────────────────────────────────────

test('A: a calendar item is its source\'s tint with a 1px line of its colour all round, the same corner everywhere, and never a bar', () => {
  const item = rule('.deft-cal-item');
  assert.match(item, /background: var\(--cal-bg\);/);
  assert.match(item, /box-shadow: inset 0 0 0 1px color-mix\(in srgb, var\(--cal-fg\) 30%, transparent\);/);
  assert.doesNotMatch(item, /border-left|inset [2-9]px/);
  // Forced colours drop shadows: an outline keeps touching items apart.
  assert.match(forced('.deft-cal-item'), /outline: 1px solid CanvasText;/);
  // The line reads against its own tint in both modes, for every source.
  for (const theme of ['light', 'dark'] as const) {
    const tokens = tokensFor(theme);
    for (const n of [1, 2, 3, 4, 5, 6]) {
      const bg = resolve(tokens, `--person-tint-${n}-bg`);
      const line = over(resolve(tokens, `--person-tint-${n}-fg`), bg, 0.3);
      assert.ok(ratio(line, bg) >= 1.3, `tint ${n} line on its fill in ${theme}: ${ratio(line, bg).toFixed(2)}`);
    }
  }
});

test('A: week events (an hour, 15 minutes, two that overlap) have no edge bar, the tint and line, and a dot when wide enough', () => {
  const boxes = tags(week(), 'week-event');
  assert.equal(boxes.length, 4);
  for (const box of boxes) {
    const open = /^<button[^>]*>/.exec(box)![0];
    assert.doesNotMatch(open, EDGE_BAR, open);
    assert.doesNotMatch(open, /border-left/);
    assert.match(open, /class="deft-cal-item [^"]*rounded-\[var\(--radius-sm\)\]/);
    assert.match(open, /--cal-fg:var\(--person-tint-2-fg\);--cal-bg:var\(--person-tint-2-bg\)/);
    // The 3px the bar took stays as padding, so the text starts where it did.
    assert.match(open, /\bpl-\[3px\]/);
    // A 6px dot in the source colour before the title, hidden under a 112px box.
    assert.match(box, /<span data-event-title=""[^>]*><span aria-hidden="true" data-cal-dot="" class="[^"]*\bh-1\.5 w-1\.5 rounded-full\b[^"]*@max-\[112px\]:hidden"[^>]*style="background:var\(--person-tint-2-fg\)"><\/span>/);
  }
  for (const title of ['Kickoff', 'Quick sync', 'Design review', 'Vendor call']) assert.match(week(), new RegExp(`</span>${title}</span>`));
});

test('A: the all-day row, the day view and the month task chip have no edge bar either', () => {
  for (const box of tags(week(), 'week-all-day-event')) {
    assert.doesNotMatch(box, /border-left/);
    assert.match(box, /class="[^"]*\bdeft-cal-item\b[^"]*\bpl-1\.5\b/);
    assert.match(box, /data-cal-dot=""/);
  }
  const day = renderToStaticMarkup(createElement(DayView, { anchor: today, bucket: BUCKET }));
  const dayBoxes = tags(day, 'day-event');
  assert.equal(dayBoxes.length, 4);
  for (const box of dayBoxes) {
    const open = /^<button[^>]*>/.exec(box)![0];
    assert.doesNotMatch(open, /border-left/);
    assert.match(open, /class="deft-cal-item /);
    assert.match(open, /padding-left:4px/, 'the 4px the bar took stays as padding');
    assert.match(box, /data-cal-dot=""/);
  }
  // Month shows three items a day: the task alone, so its chip is drawn.
  const tasksOnly = renderToStaticMarkup(createElement(MonthView, {
    anchor: new Date(today.getFullYear(), today.getMonth(), 1), buckets: new Map([[todayKey, { ...BUCKET, events: [] }]]), selectedDay: null, onSelectDay() {}, onDrillDown() {},
  }));
  const chip = /<div[^>]*class="deft-cal-task [^"]*"[^>]*>/.exec(tasksOnly)?.[0] ?? '';
  assert.match(chip, /--cal-fg:var\(--person-tint-5-fg\);--cal-bg:var\(--person-tint-5-bg\)/);
  assert.doesNotMatch(tasksOnly, /border-left/);
  assert.match(rule('.deft-cal-task > div > button'), /background: var\(--cal-bg\);\s*border-color: color-mix\(in srgb, var\(--cal-fg\) 30%, transparent\);/);
});

// ── B. Selected day ──────────────────────────────────────────────────────────────────────────────────────────────────

test('B: a selected day is a soft wash of the highlight in month and week, with no bar, and today keeps its own disc', () => {
  // Another day of this week, beside today (the month grid shows it too, in or just outside the month).
  const other = new Date(today.getFullYear(), today.getMonth(), today.getDate() + (today.getDay() === 6 ? -1 : 1));
  const otherKey = toDateKey(other);
  for (const html of [month(otherKey), week(otherKey), month(todayKey), week(todayKey)]) {
    assert.doesNotMatch(html, /inset-y-0 left-0 w-0\.5/, 'no bar on the selected day');
    assert.match(html, /background:var\(--day-chosen-bg\)/);
    assert.match(html, /data-today="true"[^>]*style="[^"]*background:var\(--accent-fill\)/, 'today is still the filled disc');
  }
  assert.match(plain, /\n:root \{[^}]*--day-chosen-bg: color-mix\(in srgb, var\(--primary-container\) 12%, var\(--surface\)\);/);
  assert.match(plain, /\n\.light \{[^}]*--day-chosen-bg: color-mix\(in srgb, var\(--primary-container\) 9%, var\(--surface\)\);/);
  // The wash stands off the page, and today's disc stands off the wash, in every highlight and mode.
  for (const highlight of [...HIGHLIGHTS, ...EVERY_COLOUR]) for (const theme of ['light', 'dark'] as const) {
    const tokens = tokensFor(theme, highlight);
    const surface = resolve(tokens, '--surface');
    const wash = over(resolve(tokens, '--primary-container'), surface, theme === 'light' ? 0.09 : 0.12);
    assert.ok(ratio(wash, surface) >= 1.05, `${highlight} ${theme}: the wash on the page ${ratio(wash, surface).toFixed(2)}`);
    assert.ok(ratio(resolve(tokens, '--accent-fill'), wash) >= 2, `${highlight} ${theme}: today on the wash`);
    assert.ok(ratio(resolve(tokens, '--on-surface'), wash) >= 4.5, `${highlight} ${theme}: the date on the wash`);
  }
});

test('B: the chosen day is more than a colour: a heavier date, the whole week column washed, a dashed outline in forced colours', () => {
  const other = new Date(today.getFullYear(), today.getMonth(), today.getDate() + (today.getDay() === 6 ? -1 : 1));
  const otherKey = toDateKey(other);
  for (const chosen of [otherKey, todayKey]) {
    const html = week(chosen);
    const header = [...html.matchAll(/<button[^>]*aria-pressed="true"[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    assert.equal(header.length, 1, `${chosen}: one chosen header`);
    assert.match(header[0]!, /data-day-chosen="true"/);
    if (chosen === otherKey) assert.match(header[0]!, /class="deft-num [^"]*font-semibold/, 'the chosen date is heavier');
    else assert.match(header[0]!, /data-today="true"[^>]*class="[^"]*font-bold/, 'today keeps its bold disc');
    for (const [, cls] of html.matchAll(/<button[^>]*aria-pressed="false"[^>]*>[\s\S]*?<span[^>]*class="(deft-num [^"]*)"/g)) {
      if (!/font-bold/.test(cls!)) assert.match(cls!, /font-medium/, 'the other dates are lighter');
    }
    assert.match(html, new RegExp(`data-day-column="${chosen}"[^>]*style="[^"]*background:var\\(--day-chosen-bg\\)`), `${chosen}: the whole column is washed`);
    assert.equal([...html.matchAll(/data-day-column="[^"]*"[^>]*style="[^"]*background:var\(--day-chosen-bg\)/g)].length, 1, 'only that column');
    assert.match(html, new RegExp(`data-all-day="${chosen}"[^>]*style="[^"]*background:var\\(--day-chosen-bg\\)`), `${chosen}: the all-day band is washed too`);
    assert.equal([...html.matchAll(/data-all-day="[^"]*"[^>]*style="[^"]*background:var\(--day-chosen-bg\)/g)].length, 1, 'only that band');
    assert.match(month(chosen), /data-day-chosen="true"/);
  }
  const block = plain.split('@media (forced-colors: active) {').slice(1).map((part) => part.split('\n}')[0]!).find((part) => part.includes('[data-day-chosen]')) ?? '';
  assert.match(block, /\[data-day-chosen\]:not\(:focus-visible\) \{ outline: 2px dashed Highlight; outline-offset: -3px; \}/);
});

test('B: choosing today adds a ring all round its disc, in week and month; today not chosen has none', () => {
  const other = new Date(today.getFullYear(), today.getMonth(), today.getDate() + (today.getDay() === 6 ? -1 : 1));
  const disc = (html: string) => /<span[^>]*data-today="true"[^>]*>/.exec(html)![0];
  for (const [name, view] of [['week', week], ['month', month]] as const) {
    assert.match(disc(view(todayKey)), /data-today-chosen="true"/, `${name}: today chosen has the ring`);
    assert.doesNotMatch(disc(view(toDateKey(other))), /data-today-chosen|style="[^"]*outline/, `${name}: today not chosen has no ring`);
    assert.match(disc(view(toDateKey(other))), /background:var\(--accent-fill\)/, `${name}: and keeps its disc`);
  }
  // The ring: all round the disc, clear of it, in the main ink; in forced colours the disc's solid ring turns double,
  // which still shows while the header has keyboard focus (the dashed chosen outline gives way to focus there).
  assert.match(plain, /\n\[data-today-chosen\] \{ outline: 2px solid var\(--on-surface\); outline-offset: 1px; \}/);
  assert.match(forced('[data-today-chosen]'), /\[data-today-chosen\] \{ outline: 4px double CanvasText; outline-offset: 0; \}/);
  // In the month, today's cell keeps room under its disc for the ring, so it clears the first item.
  assert.match(month(todayKey), /<div class="flex items-center justify-between mb-1\.5"><span[^>]*data-today="true"/);
  assert.match(month(toDateKey(other)), /<div class="flex items-center justify-between mb-0\.5"><span(?![^>]*data-today)/);
});

// ── C. Selected list row and chosen option ────────────────────────────────────────────────────────────────────────────

test('C: a chosen list row and a chosen option have no ::before bar; the fill, the weight and the forced-colours outline tell them', () => {
  assert.doesNotMatch(plain, /\.deft-list-row[^{]*::before/);
  assert.doesNotMatch(plain, /\.deft-option-chosen::before/);
  assert.match(plain, /\.deft-list-row:is\(\[data-selected\]:not\(\[data-selected="false"\]\), \[aria-selected="true"\]\) \{ background: var\(--bg-chosen\); font-weight: 600; \}/);
  assert.match(rule('.deft-option-chosen'), /background: var\(--bg-chosen\);\s*font-weight: 600;/);
  assert.match(forced('.deft-list-row:where([data-selected]'), /outline: 2px solid Highlight;/);
  assert.match(forced('.deft-option-chosen'), /outline: 2px solid Highlight;/);
});

// ── D. Task table ────────────────────────────────────────────────────────────────────────────────────────────────────

test('D: the selected task row takes the chosen fill on the whole row (opaque under the pinned title), with no inset bar', () => {
  assert.doesNotMatch(plain, /task-table-row\[data-selected="true"\][^{]*\{[^}]*inset [0-9]+px 0 0/);
  assert.match(rule('.task-table-row[data-selected="true"]'), /--task-row-bg: var\(--bg-chosen\);/);
  assert.match(rule('.task-table-row > td'), /background: var\(--task-row-bg\);/, 'every cell, the pinned title too, paints the row fill');
  // An inline --task-row-bg on the row would beat the stylesheet's chosen fill.
  const table = read('components/task-table.tsx');
  assert.match(table, /data-selected=\{isSelected \|\| isChecked \? 'true' : 'false'\}/);
  assert.doesNotMatch(table, /'--task-row-bg':/, 'the row leaves its fill to the stylesheet');
  for (const highlight of HIGHLIGHTS) for (const theme of ['light', 'dark'] as const) {
    const tokens = tokensFor(theme, highlight);
    assert.equal(resolve(tokens, '--bg-active')[3], 1, `${highlight} ${theme}: the chosen fill is opaque`);
  }
});

// ── E. AI suggestion banner and card ─────────────────────────────────────────────────────────────────────────────────

test('E: the suggestion banner and card are the agent tint with a 1px line all round, one corner, and the agent\'s mark', () => {
  assert.match(rule('.deft-agent-note'), /background: var\(--agent-edit-bg\);\s*border: 1px solid var\(--agent-edit-line\);/);
  assert.match(plain, /--agent-edit-line: color-mix\(in srgb, var\(--agent-edit-bar\) 35%, transparent\);/);
  assert.ok(plain.indexOf('\n.deft-agent-note {') > plain.indexOf('\n.deft-soft-card {'), 'declared after the soft card, so the card takes it');
  const banner = renderToStaticMarkup(createElement(SuggestionBanner, {
    suggestions: { mine: [{ id: 's1', status: 'pending', summary: null, created_at: '2026-12-01T10:00:00.000Z', expires_at: '2026-12-31T10:00:00.000Z', block_count: 2, agent_user_id: 'u-scribe' }], others: [] } as never,
    names: new Map([['u-scribe', 'Scribe']]), onReview() {},
  }));
  assert.match(banner, /<div role="status" class="deft-agent-note [^"]*\brounded-xl\b/);
  assert.doesNotMatch(banner, /border-l-|rounded-[lr]-/);
  // The 3px bar's room is padding, so the text keeps its place.
  assert.match(banner, /\bpy-\[11px\] pl-4 pr-\[13px\]/);
  assert.match(banner, /data-avatar="agent"/, 'the agent\'s square leads it');
  const card = read('components/documents/document-suggestion-card.tsx');
  assert.match(card, /className="outline-none deft-soft-card deft-agent-note /);
  assert.doesNotMatch(card, /inset 3px|agent-edit-bar/);
  assert.match(card, /<PersonAvatar name=\{agent\} kind="agent"[\s\S]*?<FilePen /, 'the agent\'s square, or the pen');
});

// ── F. Document callout ──────────────────────────────────────────────────────────────────────────────────────────────

test('F: a callout is the tinted box with a 1px line all round; its padding takes back the bar, so the text stays put', () => {
  const callout = rule('.deft-callout');
  assert.doesNotMatch(callout, /border-left/);
  assert.match(callout, /background: var\(--accent-muted\);/);
  assert.match(callout, /border: 1px solid color-mix\(in srgb, var\(--accent\) 30%, transparent\);/);
  assert.match(callout, /padding: 11px 13px 11px 16px;/);
  assert.match(callout, /border-radius: 8px;/);
});

// ── G. Recovered-draft notice ────────────────────────────────────────────────────────────────────────────────────────

test('G: the recovered-draft notice is the shared warning notice with its alert icon, not a red stripe', () => {
  const html = renderToStaticMarkup(createElement(RecoveredDraftNotice, null, createElement('p', null, 'kept edits')));
  assert.match(html, /^<div data-recovered-draft="" class="mb-4 space-y-3 text-sm"><div role="status" class="flex items-start gap-2 rounded-\[var\(--radius-md\)\] border /);
  assert.match(html, /background:color-mix\(in srgb, var\(--callout-warn\) 10%, transparent\)/);
  assert.match(html, /<svg[^>]*lucide-triangle-alert/);
  assert.match(html, /This draft changed in another tab\. Your edits are kept below\./);
  assert.match(html, /kept edits/);
  assert.doesNotMatch(html, /border-l-|--error/);
  const composer = read('components/apps/experience-action-composer.tsx');
  assert.match(composer, /\{recovered && <RecoveredDraftNotice>/);
  assert.doesNotMatch(composer, /border-l-2/);
});

// ── H. Quotes ────────────────────────────────────────────────────────────────────────────────────────────────────────

test('H: a quote in chat is one rule, a soft rounded panel with no bar, even on a quote sent before 170', () => {
  assert.equal(plain.split('\n.message-content blockquote {').length, 2, 'one .message-content blockquote rule');
  const quote = rule('.message-content blockquote');
  assert.match(quote, /background: var\(--quote-bg\);/);
  assert.match(quote, /border: none !important;/, 'an old quote\'s inline border-left is overruled');
  assert.match(quote, /border-radius: var\(--radius-md\);/);
  assert.match(quote, /padding: 8px 12px;/);
  assert.match(quote, /color: var\(--on-surface-variant\);/);
  assert.match(plain, /--quote-bg: var\(--surface-container-low\);/);
  const sent = serializeQuotedMessage({ userName: 'Ana', content: 'Ship it' } as never);
  assert.match(sent, /^<blockquote class="deft-quote" style="margin:0 0 8px 0">/);
  assert.doesNotMatch(sent, /border/);
  for (const file of ['components/space-chat.tsx', 'components/thread-panel.tsx', 'app/(app)/dashboard/lib/standup-html.ts']) {
    const source = read(file);
    assert.doesNotMatch(source, /<blockquote style=/, `${file}: no inline quote style`);
    assert.match(source, /<blockquote class="deft-quote">/, `${file}: the shared panel`);
  }
  assert.doesNotMatch(read('components/space-chat.tsx'), /borderLeft: '3px/);
});

test('H: a quote in a document (editor and reader), in Knowledge and in a comment is a soft panel with no bar', () => {
  const editor = plain.split('\n.deft-editor blockquote,\n.deft-quote {')[1]?.split('}')[0] ?? '';
  assert.match(editor, /background: var\(--quote-bg\);\s*border-radius: var\(--radius-md\);\s*padding: 8px 12px;/);
  assert.doesNotMatch(editor, /border-left/);
  assert.doesNotMatch(DOCUMENT_BODY_CLASS, /blockquote\]:(?:pl-|border)/, 'the document keeps the panel\'s padding');
  const knowledge = read('app/(app)/knowledge/page.tsx');
  assert.doesNotMatch(knowledge, /\[&_blockquote\]:border-l/);
  assert.match(knowledge, /\[&_blockquote\]:rounded-\[var\(--radius-md\)\] \[&_blockquote\]:bg-\[var\(--quote-bg\)\] \[&_blockquote\]:px-3 \[&_blockquote\]:py-2/);
  for (const file of ['components/documents/comments-panel.tsx', 'components/documents/pending-comment-preview.tsx']) {
    const source = read(file);
    assert.doesNotMatch(source, /border-l-2/, file);
    // The comment highlight's own tint, so the quote matches the highlighted text.
    assert.match(source, /rounded-\[var\(--radius-md\)\] px-3 py-2[^"]*"[\s\S]{0,40}style=\{\{ background: 'var\(--warning-subtle\)'/, file);
  }
  assert.match(read('lib/editor/comment-highlights.ts'), /background-color: var\(--warning-subtle\)/, 'the tint of a comment\'s highlight');
});

// ── Found by the re-grep: marks in a document ────────────────────────────────────────────────────────────────────────

test('an agent\'s edit and a suggestion shown in place have no edge bar; a conflict is a 1px line all round', () => {
  for (const selector of ['.deft-agent-edit', '.deft-sg-new']) assert.doesNotMatch(rule(selector), /box-shadow/, selector);
  assert.doesNotMatch(plain.split('\n.deft-sg-old,\n.deft-sg-removed {')[1]?.split('}')[0] ?? 'missing', /box-shadow/);
  assert.match(rule('.deft-sg-conflict'), /box-shadow: inset 0 0 0 1px var\(--conflict-fg\);/);
  assert.match(rule('.deft-sg-new::before'), /content: "\+";/, 'a proposed block keeps its + mark');
});

// ── Round 2 ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test('forced colours: a focused calendar item has a thicker ring than its neighbours\' resting line', () => {
  const block = plain.split('@media (forced-colors: active) {').slice(1).map((part) => part.split('\n}')[0]!).find((part) => part.includes('.deft-cal-item')) ?? '';
  assert.match(block, /\.deft-cal-item:not\(:focus-visible\) \{ outline: 1px solid CanvasText; outline-offset: -1px; \}/);
  assert.match(block, /\.deft-cal-item:focus-visible \{ outline: 3px solid CanvasText; outline-offset: -3px; \}/);
});

test('an agent\'s edit and a suggestion keep their mark on a quote and a code block; a suggestion draws over an edit; print clears both', () => {
  const edit = plain.indexOf('\n.deft-editor :is(blockquote, .deft-code-block).deft-agent-edit {');
  const removal = plain.indexOf('\n.deft-editor :is(blockquote, .deft-code-block):is(.deft-sg-old, .deft-sg-removed) {');
  assert.ok(edit > plain.indexOf('\n.deft-editor blockquote,') && edit > plain.indexOf('\n.deft-editor .deft-code-block {'), 'after the panels');
  assert.ok(removal > edit, 'a suggestion after a direct edit');
  assert.match(plain.slice(edit, edit + 140), /background-color: var\(--agent-edit-bg\);/);
  assert.match(plain.slice(removal, removal + 160), /color: var\(--diff-del-fg\); background: var\(--diff-del-bg\);/);
  assert.match(plain, /\.deft-agent-edit,\s*\.deft-comment-highlight,\s*\.deft-sg-old,\s*\.deft-sg-removed \{\s*background: transparent !important;/, 'the print reset');
  // In a run, a quote's own 8px padding stays inside the gap, so its text sits where it does outside a run.
  assert.ok(DOCUMENT_BODY_CLASS.includes('not-print:[&>:is(p,ul,ol,blockquote,pre,table)+blockquote:is([data-agent-run=middle],[data-agent-run=end])]:pt-[22px]!'));
  assert.ok(DOCUMENT_BODY_CLASS.includes('not-print:[&>:is(p,ul,ol,blockquote,pre,table)+:is(p,ul,ol):is([data-agent-run=middle],[data-agent-run=end])]:pt-3.5!'));
});

test('hovering or focusing the chosen option mixes into its fill instead of replacing it', () => {
  assert.match(plain, /:is\(\.deft-menu-item, \.deft-control, \.deft-option-chosen\)\.deft-option-chosen:is\(:hover, :focus-visible\):not\(:where\(:disabled, \[aria-disabled="true"\]\)\) \{\s*background: color-mix\(in srgb, var\(--on-surface\) 6%, var\(--bg-chosen\)\);/);
  assert.ok(plain.indexOf('.deft-option-chosen).deft-option-chosen:is(:hover') > plain.indexOf('\n.deft-menu-item:hover'), 'after the menu row\'s hover');
});

test('People: the chosen member is said on the button and shown beyond the fill, by a heavier name and a check', () => {
  const page = read('app/(app)/settings/members/page.tsx');
  assert.match(page, /data-selected=\{selected\}\s*aria-current=\{selected \? 'true' : undefined\}/);
  assert.match(page, /className=\{`truncate text-\[14px\] \$\{selected \? 'font-bold' : 'font-medium'\}`\}/);
  assert.match(page, /\{selected\s*\? <Check size=\{14\} aria-hidden="true" data-member-chosen=""[^>]*\/>\s*: <ChevronDown size=\{14\} aria-hidden="true" className="-rotate-90 opacity-40" \/>\}/);
});

test('Knowledge: a quote\'s first and last paragraphs have no outer margin, so the panel\'s padding is even', () => {
  const page = read('app/(app)/knowledge/page.tsx');
  assert.match(page, /\[&_blockquote_p:last-child\]:mb-0 \[&_blockquote_p:first-child\]:mt-0/);
});

// ── Found by the wider re-grep (round 2): installed Apps ─────────────────────────────────────────────────────────────

test('an installed App\'s chosen list item and current account have no edge bar: a fill, a heavier label and a forced-colours outline', async () => {
  const { EXPERIENCE_RENDERER_CSS } = await import('@/lib/app-experience-renderer');
  const chosen = EXPERIENCE_RENDERER_CSS.split('\n').filter((line: string) => line.includes('.ex-button-list[aria-pressed=true]'));
  assert.ok(chosen.length >= 3, 'the chosen rule in every layout');
  for (const line of chosen) assert.doesNotMatch(line, /box-shadow/, line);
  assert.ok(chosen.some((line: string) => /\.ex-button-list\[aria-pressed=true\] \.ex-button-label \{ font-weight:600 \}/.test(line)), 'the chosen label is heavier');
  assert.ok(chosen.some((line: string) => /@media \(forced-colors: active\) \{[^}]*\[aria-pressed=true\]:not\(:focus-visible\) \{ outline:2px solid Highlight; outline-offset:-2px \}/.test(line)), 'an outline in forced colours');
  assert.ok(chosen.some((line: string) => /\[aria-pressed=true\]:focus-visible \{ outline:3px solid CanvasText; outline-offset:-3px \}/.test(line)), 'and a thicker ring for keyboard focus');
  const settings = read('components/apps/experience-settings.tsx');
  assert.doesNotMatch(settings, /boxShadow: selected/);
  assert.match(settings, /<Check size=\{14\} aria-hidden="true" \/> Current account/, 'the check and the words stay');
});

// ── The re-grep ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Not highlights (the spec's LEAVE ALONE list, and resize grips): each by file and the line that draws it. */
const LEFT_ALONE: Array<[string, string, string]> = [
  ['lib/editor/document-extensions.ts', 'border-left:2px solid ${color}', "a collaborator's text caret"],
  ['app/(app)/dashboard/page.tsx', 'border-right: 2px solid var(--text-tertiary);', 'the corner grip that resizes a widget in edit mode'],
  ['app/(app)/dashboard/page.tsx', 'border-bottom: 2px solid var(--text-tertiary);', 'the same corner grip, its lower stroke'],
  ['app/globals.css', 'border-block-end: 2px solid Highlight;', 'in forced colours, the underline under a pressed icon: a mark under a glyph, not a box edge'],
  ['lib/editor/comment-highlights.ts', 'border-bottom: 2px solid var(--warning);', 'the underline under commented text: a text mark, not a box edge'],
];

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) yield* files(full);
    else if (/\.(?:tsx?|css)$/.test(name) && !/\.test\.|ui-tests[\\/]|test[\\/]/.test(full)) yield full;
  }
}

test('the re-grep: no file in the web app draws a coloured bar on one edge, apart from the few that are not highlights', () => {
  const hits: string[] = [];
  for (const file of files(src)) {
    const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const relative = path.relative(src, file).replace(/\\/g, '/');
    if (relative === 'lib/sanitize.ts') continue; // Pasted content may keep a border of its own.
    text.split('\n').forEach((line, index) => {
      if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
      if (!edgeBar(line)) return;
      const allowed = LEFT_ALONE.some(([where, drawn]) => where === relative && line.includes(drawn));
      if (!allowed) hits.push(`${relative}:${index + 1}: ${line.trim().slice(0, 140)}`);
    });
  }
  assert.deepEqual(hits, []);
  assert.deepEqual(pseudoBars(css), [], 'no ::before or ::after in globals.css draws a bar on one edge');
  for (const [where, drawn, why] of LEFT_ALONE) assert.ok(read(where).includes(drawn), `${where}: ${why}`);
});

test('the re-grep catches every way a bar has been written, and leaves lines all round, dividers and gridlines alone', () => {
  const bars = [
    // The four left in installed Apps and their settings until round 2.
    '.deft-experience .ex-button-list[aria-pressed=true] { background:var(--accent-subtle); box-shadow:inset 3px 0 var(--primary) }',
    '.deft-experience .ex-button-list[aria-pressed=true] { background:var(--accent-subtle); box-shadow:inset 2px 0 var(--primary) }',
    '.deft-experience .ex-button-list[aria-pressed=true] { background:color-mix(in srgb,var(--primary-container) 8%,var(--surface)); box-shadow:inset 2px 0 var(--primary) }',
    "style={{ background: 'var(--surface)', boxShadow: selected ? 'inset 2px 0 var(--accent)' : undefined }}",
    // Other forms: a top stripe, both axes, other colours and quotes, logical names, Tailwind.
    'border-top: 3px solid var(--primary);',
    'box-shadow: inset 0 2px var(--primary);',
    'box-shadow: inset -3px 0 0 color-mix(in srgb, var(--accent) 60%, transparent);',
    'box-shadow: -3px 0 0 #7c3aed;',
    'boxShadow: "inset 3px 0 0 rgb(124, 58, 237)",',
    'style={{ borderInlineStart: `3px solid ${color}` }}',
    "style={{ borderLeft: '4px solid var(--accent)' }}",
    'BORDER-INLINE-END: 2px solid red;',
    '<div className="border-l-[3px] border-l-[var(--primary)]">',
    '<div className="border-s-2 border-[var(--accent)]">',
    '<div className="border-b-[3px] border-b-[var(--primary)]">',
    '<div className="border-b-4 border-primary">',
    '<div className="shadow-[inset_3px_0_var(--primary)]">',
    '<span className="absolute inset-y-0 left-0 w-0.5" style={{ background: "var(--primary-container)" }} />',
    '<span className="before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-[var(--primary)]">',
  ];
  for (const line of bars) assert.ok(edgeBar(line), `a bar: ${line}`);
  assert.deepEqual(pseudoBars(`.chosen::before {
  content: "";
  position: absolute;
  inset-block: 4px;
  inset-inline-start: 0;
  width: 2px;
  background: var(--primary-container);
}
.tab::after { content: ""; position: absolute; left: 0; right: 0; top: 0; height: 3px; background-color: var(--primary); }`), ['.chosen::before', '.tab::after']);

  const notBars = [
    'box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cal-fg) 30%, transparent);',
    "style={{ background: 'var(--surface)', borderLeft: isMobile ? 'none' : '1px solid var(--ghost-border)' }}",
    "style={{ top: h * ROW_HEIGHT, height: ROW_HEIGHT, borderTop: '1px solid var(--ghost-border)' }}",
    "borderRight: lastColumn ? undefined : '1px solid var(--ghost-border)',",
    '--shadow-pop: 0 4px 12px rgba(0, 0, 0, 0.18);',
    'box-shadow: 0 1px 0 var(--ghost-border);',
    '<div className="w-4 h-4 rounded-full border-2 border-t-transparent animate-spin" />',
    '<div className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-[var(--primary-container)]" />',
    '<span className="absolute inset-y-0 left-0 w-px" style={{ background: "var(--ghost-border)" }} />',
  ];
  for (const line of notBars) assert.ok(!edgeBar(line), `not a bar: ${line}`);
  assert.deepEqual(pseudoBars(`.skeleton::after { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, transparent, var(--x), transparent); }
.deft-tab-label::after { content: attr(data-label); height: 0; overflow: hidden; visibility: hidden; }
.ring::before { content: ""; position: absolute; left: 0; top: 0; width: 16px; height: 16px; border: 1px solid; background: none; }`), []);
});
