import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PriorityTag } from '@/app/(app)/dashboard/lib/shared';
import { StatusMark } from '@/components/status-mark';
import { PRIORITY_VISUALS, TASK_STATUS_VISUALS, priorityVisual, statusVisual } from '@/lib/task-visuals';
import { STATUS_LABELS, type TaskStatus } from '@/lib/task-status-labels';

const STATUSES = Object.keys(STATUS_LABELS) as TaskStatus[];

test('each of the six statuses has its own shape, today\'s word and a status pair', () => {
  assert.deepEqual(Object.keys(TASK_STATUS_VISUALS).sort(), [...STATUSES].sort());
  assert.equal(new Set(STATUSES.map((s) => TASK_STATUS_VISUALS[s].icon)).size, 6, 'six different icons');
  // Six different drawings, not six names for one drawing.
  const drawings = STATUSES.map((s) => renderToStaticMarkup(createElement(TASK_STATUS_VISUALS[s].icon))
    .replace(/ class="[^"]*"/g, ''));
  assert.equal(new Set(drawings).size, 6, 'six different drawings');
  for (const status of STATUSES) assert.equal(TASK_STATUS_VISUALS[status].label, STATUS_LABELS[status]);
});

test('the fixed pairs are the ones the spec names', () => {
  const pair = (s: TaskStatus) => [TASK_STATUS_VISUALS[s].fg, TASK_STATUS_VISUALS[s].bg];
  const named = (name: string) => [`var(--status-${name}-fg)`, `var(--status-${name}-bg)`];
  assert.deepEqual(pair('backlog'), named('neutral'));
  assert.deepEqual(pair('todo'), named('neutral'));
  assert.deepEqual(pair('in_progress'), named('progress'));
  assert.deepEqual(pair('in_review'), named('review'));
  assert.deepEqual(pair('done'), named('done'));
  // Cancelled is the quiet text on the neutral fill.
  assert.deepEqual(pair('cancelled'), ['var(--outline)', 'var(--status-neutral-bg)']);
});

test('priority: P0 takes the blocked pair, P1 the review pair, P2 and P3 are neutral, and the label stays', () => {
  const of = (p: keyof typeof PRIORITY_VISUALS) => PRIORITY_VISUALS[p];
  assert.deepEqual(of('p0'), { label: 'P0', fg: 'var(--status-blocked-fg)', bg: 'var(--status-blocked-bg)' });
  assert.deepEqual(of('p1'), { label: 'P1', fg: 'var(--status-review-fg)', bg: 'var(--status-review-bg)' });
  assert.deepEqual(of('p2'), { label: 'P2', fg: 'var(--status-neutral-fg)', bg: 'var(--status-neutral-bg)' });
  assert.deepEqual(of('p3'), { label: 'P3', fg: 'var(--status-neutral-fg)', bg: 'var(--status-neutral-bg)' });
});

test('no status or priority value follows the highlight colour', () => {
  const values = [...Object.values(TASK_STATUS_VISUALS), ...Object.values(PRIORITY_VISUALS)].flatMap((v) => [v.fg, v.bg]);
  for (const value of values) assert.doesNotMatch(value, /--accent|--primary|--hl-/);
});

test('a mark without a visible word is named for a screen reader', () => {
  for (const status of STATUSES) {
    const html = renderToStaticMarkup(createElement(StatusMark, { status }));
    assert.match(html, new RegExp(`role="img"[^>]*aria-label="${STATUS_LABELS[status]}"`), status);
    assert.match(html, new RegExp(`title="${STATUS_LABELS[status]}"`), `${status} shows its word on hover`);
    assert.ok(html.includes(`color:${TASK_STATUS_VISUALS[status].fg}`), `${status} takes its own colour`);
    assert.equal(html.match(/<svg/g)?.length, 1);
    assert.match(html, /<svg[^>]*aria-hidden="true"/);
  }
});

test('a mark with its word shows it once, and a mark beside a written word is silent', () => {
  const worded = renderToStaticMarkup(createElement(StatusMark, { status: 'in_review', label: true }));
  assert.equal(worded.match(/In Review/g)?.length, 1);
  assert.doesNotMatch(worded, /role="img"|aria-label/);
  const silent = renderToStaticMarkup(createElement(StatusMark, { status: 'done', decorative: true }));
  assert.doesNotMatch(silent, /Done|role="img"/);
  assert.match(silent, /aria-hidden="true"/);
});

test('a status the app does not know keeps its own name and the neutral colour', () => {
  assert.equal(statusVisual('won').label, 'won');
  assert.equal(statusVisual('won').fg, 'var(--status-neutral-fg)');
  assert.equal(statusVisual('toString').label, 'toString');
  assert.match(renderToStaticMarkup(createElement(StatusMark, { status: 'won' })), /aria-label="won"/);
});

test('the half and three-quarter fills nearly reach the ring, so they read at 11px', () => {
  // The ring has radius 10 and a 2 unit stroke, so its inner edge is at 9. A fill of radius 8 leaves 1 unit.
  const fill = (status: TaskStatus) => /<path d="([^"]*)"/.exec(renderToStaticMarkup(createElement(TASK_STATUS_VISUALS[status].icon)))?.[1];
  assert.equal(fill('in_progress'), 'M12 4a8 8 0 0 1 0 16z', 'the right half');
  assert.equal(fill('in_review'), 'M12 12V4a8 8 0 1 1-8 8z', 'all but the upper left quarter');
});

test('a missing or unknown status or priority does not break a row', () => {
  for (const missing of [null, undefined, '']) {
    assert.equal(priorityVisual(missing).label, '');
    assert.equal(priorityVisual(missing).fg, 'var(--status-neutral-fg)');
    assert.equal(statusVisual(missing).label, '');
    assert.equal(statusVisual(missing).fg, 'var(--status-neutral-fg)');
    // Nothing to name: the shape is decoration, not an image with an empty name.
    const html = renderToStaticMarkup(createElement(StatusMark, { status: missing as unknown as string }));
    assert.match(html, /<span[^>]*aria-hidden="true"/);
    assert.doesNotMatch(html, /role="img"|aria-label|title=/);
    assert.equal(renderToStaticMarkup(createElement(PriorityTag, { priority: missing as unknown as string })), '');
  }
  assert.equal(priorityVisual('urgent').label, 'URGENT');
  assert.equal(priorityVisual('toString').label, 'TOSTRING');
});

/** A status or a priority, as written in code. */
const KEY = String.raw`(?:backlog|todo|in_progress|in_review|done|cancelled|p[0-3])`;
/** A colour value, or the name of a tone that stands for one. */
const COLOUR = String.raw`['"\x60](?:#[0-9a-fA-F]{3,8}\b|var\(--|rgba?\(|(?:warning|danger|success|info)['"\x60])`;
/** The names a colour is given under. */
const SLOT = String.raw`\b(?:color|colour|bg|fg|background|accent|tone)`;
const QUOTED = String.raw`['"]${KEY}['"]`;

/** The shapes a local map takes. Each reads across line breaks. */
const LOCAL_MAPS = [
  // in_progress: '#…'   or   p0: {\n bg: 'rgba(…)' }
  String.raw`(?<![.\w])['"]?\b${KEY}\b['"]?\s*:\s*(?:\{[^{}]*?${SLOT}\s*:\s*)?${COLOUR}`,
  // { value: 'in_progress', …\n color: '#…' }
  String.raw`\b(?:id|value|key|status|priority)\s*:\s*${QUOTED}[^{}]*?${SLOT}\s*:\s*${COLOUR}`,
  // status === 'in_progress'\n ? 'var(--…)'      priority === 'p0' || priority === 'p1' ? 'warning'
  String.raw`[!=]==\s*${QUOTED}(?:\s*\|\|\s*[\w.?]+\s*===\s*${QUOTED})*\s*\?\s*${COLOUR}`,
  // case 'done': return '#…'      if (status === 'done') return { color: '#…' }
  String.raw`(?:case\s+${QUOTED}\s*:|===\s*${QUOTED}\s*\))\s*\{?\s*return\s+(?:\{[^{}]*?${SLOT}\s*:\s*)?${COLOUR}`,
  // a link to one status's tasks with a colour of its own
  String.raw`status=${KEY}\b[^{}]*?${SLOT}\s*:\s*${COLOUR}`,
];

/** Where each local map starts in a source, as line numbers. */
function localMaps(source: string): number[] {
  const found = LOCAL_MAPS.flatMap((map) => [...source.matchAll(new RegExp(map, 'g'))]
    .map((match) => source.slice(0, match.index).split('\n').length));
  return [...new Set(found)].sort((a, b) => a - b);
}

/** Maps another lane still holds: how many, and whose they are. An entry goes with its map. */
const HELD: Record<string, [count: number, owner: string]> = {
  'app/(app)/settings/teams/page.tsx': [1, 'Settings: P0 and P1 both take the warning tone'],
  'app/(app)/dashboard/lib/dashboard-helpers.ts': [1, 'Home: the in-review nudge takes the highlight'],
  'components/task-detail.tsx': [2, 'Tasks: the finished-subtask tick and title'],
};

test('the scan reads a local map across line breaks, for every status and priority', () => {
  for (const key of [...STATUSES, 'p0', 'p1', 'p2', 'p3']) {
    for (const probe of [
      `const a = {\n  ${key}:\n    '#3B82F6',\n};`,
      `const b = {\n  ${key}: {\n    label: 'x',\n    color: 'var(--accent)',\n  },\n};`,
      `const c = [\n  { value: '${key}',\n    color: 'rgba(0, 0, 0, 0.1)' },\n];`,
      `const d = x === '${key}'\n  ? 'var(--primary)'\n  : 'none';`,
      `switch (x) {\n  case '${key}':\n    return '#000000';\n}`,
      `const n = {\n  href: '/tasks?status=${key}',\n  accent: 'var(--accent)',\n};`,
      `const t = <Pill tone={x === '${key}' || x === 'p1' ? 'warning' : 'neutral'} />;`,
    ]) assert.equal(localMaps(probe).length, 1, probe);
  }
  assert.deepEqual(localMaps("const e = { done: count, total: 'var(--x)' };\nconst f = ok ? task.done : 'var(--x)';"), []);
});

test('no other file in src maps a status or a priority to a colour', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const offenders: string[] = [];
  const held: Record<string, number> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.tsx?$/.test(entry.name) && !entry.name.includes('.test.')) {
        const relative = path.relative(root, file).split(path.sep).join('/');
        if (relative === 'lib/task-visuals.ts') continue;
        const lines = localMaps(readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));
        if (lines.length === HELD[relative]?.[0]) held[relative] = lines.length;
        else offenders.push(...lines.map((line) => `${relative}:${line}`));
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders.sort(), []);
  assert.deepEqual(Object.keys(held).sort(), Object.keys(HELD).sort(), 'a held map that is gone leaves the list');
});
