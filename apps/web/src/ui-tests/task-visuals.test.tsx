import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StatusMark } from '@/components/status-mark';
import { PRIORITY_VISUALS, TASK_STATUS_VISUALS, statusVisual } from '@/lib/task-visuals';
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

test('no other file in src maps a status or a priority to a colour', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const colour = String.raw`['"\x60](?:#[0-9a-fA-F]{3,8}|var\(--|rgba?\()`;
  const maps = [
    // in_progress: '#…'   or   p0: { bg: 'rgba(…)' }
    new RegExp(String.raw`\b(?:in_progress|p0)['"]?\s*:\s*(?:\{[^}\n]*?(?:bg|fg|color|background)\s*:\s*)?${colour}`, 'g'),
    // { value: 'in_progress', …, color: '#…' }
    new RegExp(String.raw`\b(?:id|value)\s*:\s*['"](?:in_progress|p0)['"][^}\n]*\b(?:color|bg)\s*:\s*${colour}`, 'g'),
    // status === 'in_progress' ? 'var(--…)'
    new RegExp(String.raw`===\s*['"](?:in_progress|p0)['"]\s*\?\s*${colour}`, 'g'),
  ];
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.tsx?$/.test(entry.name) && !entry.name.includes('.test.')) {
        const relative = path.relative(root, file).split(path.sep).join('/');
        if (relative === 'lib/task-visuals.ts') continue;
        const source = readFileSync(file, 'utf8');
        for (const map of maps) {
          for (const match of source.matchAll(map)) offenders.push(`${relative}:${source.slice(0, match.index).split('\n').length}`);
        }
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders.sort(), []);
});
