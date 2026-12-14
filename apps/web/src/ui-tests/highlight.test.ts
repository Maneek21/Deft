import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { HIGHLIGHTS } from '@deft/shared';
import { below, block, chain, cross, css, over, ratio, resolve, SURFACES, tokensFor } from './theme-tokens';

// The highlight is the one colour a person can change: five values, `--hl-*`, per colour and mode. Everything that
// follows it goes through them, and nothing else does.
const TEXT = ['--on-surface', '--on-surface-variant', '--outline'] as const;
const ROLES = {
  '--hl-fill': ['--accent-fill'],
  '--hl-fill-hover': ['--accent-hover'],
  '--hl-text': ['--primary', '--accent'],
  '--hl-soft': ['--bg-active', '--accent-subtle', '--accent-muted'],
  '--hl-ring': ['--primary-container', '--input-focus'],
} as const;

for (const highlight of HIGHLIGHTS) for (const theme of ['light', 'dark'] as const) {
  test(`${highlight} ${theme}: white on the fill, the text, the soft fill and the ring are readable everywhere`, () => {
    const tokens = tokensFor(theme, highlight);
    assert.deepEqual(below(tokens, 4.5, [['#fff', '--hl-fill'], ['#fff', '--hl-fill-hover']]), []);
    assert.deepEqual(below(tokens, 4.5, cross(['--hl-text'], [...SURFACES, '--raised-bg', '--hl-soft'])), []);
    assert.deepEqual(below(tokens, 4.5, cross(TEXT, ['--hl-soft', '--raised-bg'])), []);
    assert.deepEqual(below(tokens, 3, cross(['--hl-ring'], [...SURFACES, '--raised-bg', '--hl-soft'])), []);
    // A filled button's edge: the fill itself in light; in dark the line inside it, at rest and on hover.
    const line = resolve(tokens, '--accent-fill-line');
    for (const fill of ['--hl-fill', '--hl-fill-hover']) for (const surface of SURFACES) {
      const value = ratio(over(line, resolve(tokens, fill)), resolve(tokens, surface));
      assert.ok(value >= 3, `the edge of ${fill} on ${surface}: ${value.toFixed(2)}`);
    }
  });

  test(`${highlight} ${theme}: each role takes its own highlight value`, () => {
    const tokens = tokensFor(theme, highlight);
    for (const [value, names] of Object.entries(ROLES)) for (const name of names) assert.ok(chain(tokens, name).includes(value), `${name} follows ${value}`);
  });
}

test('every highlight sets all five values in both modes, and its light block comes after its dark one', () => {
  const FIVE = Object.keys(ROLES).sort();
  for (const highlight of HIGHLIGHTS.filter((name) => name !== 'violet')) {
    for (const selector of [`:root[data-accent="${highlight}"]`, `.light[data-accent="${highlight}"]`]) assert.deepEqual(Object.keys(block(selector)).sort(), FIVE, selector);
    assert.ok(css.indexOf(`\n.light[data-accent="${highlight}"] {`) > css.indexOf(`\n:root[data-accent="${highlight}"] {`), highlight);
  }
  for (const selector of [':root', '.light']) for (const name of FIVE) assert.match(block(selector)[name] ?? '', /^#[0-9A-F]{6}$/, `violet ${name} in ${selector}`);
  // No mode block sets a role by itself: it would win over the colour a person picked.
  for (const name of Object.values(ROLES).flat()) assert.equal(block('.light')[name], undefined, `${name} in .light`);
});

test('a light value that was forgotten fails: every colour and shadow in :root has its own value in .light', () => {
  const dark = block(':root');
  const light = block('.light');
  const own = Object.keys(dark).filter((name) => !dark[name]!.startsWith('var(') && /#[0-9a-f]{3,8}\b|\brgba?\(/i.test(dark[name]!));
  assert.ok(own.length >= 55, `${own.length} colours and shadows`);
  // White on a fill is white in both modes.
  assert.deepEqual(own.filter((name) => light[name] === undefined), ['--on-primary-container']);
  // The raised selected row of the side menu and of tabs: never the highlight.
  assert.deepEqual([light['--raised-bg'], dark['--raised-bg']], ['#FFFFFF', '#34312C']);
});

test('status, edit, agent, avatar and destructive colours do not follow the highlight', () => {
  for (const theme of ['light', 'dark'] as const) {
    const violet = tokensFor(theme);
    const fixed = Object.keys(violet).filter((name) => /^--(?:status|diff|conflict|agent|defty|person-tint|danger|warning|success|error|tertiary|secondary)\b/.test(name));
    assert.ok(fixed.length >= 45, `${fixed.length} fixed names`);
    for (const name of fixed) assert.deepEqual(chain(violet, name).filter((step) => /^--(?:hl-|accent|primary|bg-active|input-focus)/.test(step)), [], name);
  }
  // The logo is a picture with its own colours.
  const logo = readFileSync(fileURLToPath(new URL('../components/brand/logo.tsx', import.meta.url)), 'utf8');
  assert.doesNotMatch(logo, /--(?:hl-|accent|primary)/);
});

test('print uses the light violet set, whatever is on screen', () => {
  const print = css.slice(css.indexOf('@media print'));
  // A picked colour is set by a stronger selector than `:root`, so print names that one too.
  assert.match(print, /^@media print \{\s*:root,\s*:root\[data-accent\],\s*\.light,\s*\.dark \{/);
  const printed = Object.fromEntries([...print.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
  for (const name of Object.keys(ROLES)) assert.equal(printed[name], block('.light')[name], name);
});

// ── The source: no violet of its own, and no white on a text colour ─────────────────────────────────────────────────

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const files = (function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(?:tsx?|css|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : [];
  });
})(ROOT).map((full) => ({ file: path.relative(ROOT, full).replaceAll('\\', '/'), text: readFileSync(full, 'utf8') }));

const OLD_VIOLETS = ['6A59E0', '6756E0', '7C6BF0', '9080FA', 'C8BFFF', '5F4EDB', '5B49D6', '5B4ACF', '9A8CFB', 'A99EFC', '9D8FF7', '6F5EEA', '7056DC', '6366F1', '8B5CF6'];
const HIGHLIGHT_VALUES = [...new Set(HIGHLIGHTS.flatMap((h) => (['light', 'dark'] as const).flatMap((t) => Object.keys(ROLES).map((name) => tokensFor(t, h)[name]!.slice(1)))))];
const anyForm = (hexes: string[]) => new RegExp(hexes.map((hex) => {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `#${hex}\\b|rgba?\\(\\s*${r}\\s*,\\s*${g}\\s*,\\s*${b}\\b`;
}).join('|'), 'gi');

/** Palettes people choose from: the colour is their data. */
const USER_COLOURS = ['components/label-picker.tsx', 'app/(app)/settings/tags/page.tsx', 'components/create-project-modal.tsx', 'components/project-settings-modal.tsx', 'app/(app)/settings/agent-employees/create/page.tsx'];
/** A set of colours that tells kinds of things apart (knowledge types, record groups, calendar sources). */
const CATEGORY_COLOURS = ['app/(app)/knowledge/graph.tsx', 'app/(app)/knowledge/page.tsx', 'components/modules/module-record-explorer.tsx', 'lib/calendar.ts'];
/** Allowed for now; emptied when the status map and the people and agents change are both in. */
const HELD_STATUS = ['app/(app)/tasks/timeline.tsx', 'components/board-column.tsx', 'components/task-board.tsx', 'components/task-calendar-view.tsx', 'components/task-card-unified.tsx', 'components/task-detail.tsx', 'components/task-table.tsx', 'components/task-filters.tsx', 'components/calendar/day-detail-panel.tsx', 'components/calendar/day-view.tsx', 'hooks/use-project-resolved-config.ts'];
const HELD_CHAT = ['components/space-chat.tsx', 'components/thread-panel.tsx', 'components/rich-composer.tsx', 'components/person-avatar.tsx'];
/** The App renderer's fill, hover and white text, used together when a page has no tokens. Measured in its own test. */
const RENDERER = { file: 'lib/app-experience-renderer.ts', values: ['5F4FD1', '5647BC'] };

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;

test('interface code names no violet, and no highlight value, of its own', () => {
  const allowed = new Set(['app/globals.css', ...USER_COLOURS, ...CATEGORY_COLOURS, ...HELD_STATUS, ...HELD_CHAT]);
  const found = files.filter(({ file }) => !allowed.has(file)).flatMap(({ file, text }) => [...text.matchAll(anyForm([...OLD_VIOLETS, ...HIGHLIGHT_VALUES]))]
    .filter((match) => !(file === RENDERER.file && RENDERER.values.includes(match[0].slice(1).toUpperCase())))
    .map((match) => `${file}:${lineOf(text, match.index)} ${match[0]}`));
  assert.deepEqual(found, []);
  const all = new Set(files.map(({ file }) => file));
  for (const file of allowed) assert.ok(all.has(file), `${file} is still there`);
});

/** Elements filled with --primary or --accent (both are text colours) that hold white text, a white icon or a white knob. */
function whiteOnText(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const fill = /background(?:Color)?['"]?\s*:[^,}]*var\(--(?:primary|accent)\b(?:\s*,[^)]*)?\)|\bbg-\[var\(--(?:primary|accent)\)\]/;
  const white = /\btext-white\b|\bbg-white\b|['"]white['"]|['"]#fff(?:fff)?['"]|var\(--(?:on-primary-container|text-inverse)\b/i;
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    const opening = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : undefined;
    if (opening && fill.test(opening.attributes.getText(sf)) && white.test(node.getText(sf))) found.push(`${file}:${lineOf(text, opening.getStart(sf))}`);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

test('nothing puts white on --primary or --accent: both are text colours, pale in dark', () => {
  const held = new Set([...HELD_STATUS, ...HELD_CHAT]);
  assert.deepEqual(files.filter(({ file }) => file.endsWith('.tsx') && !held.has(file)).flatMap(({ file, text }) => whiteOnText(file, text)), []);
  const probe = [
    "const a = <b style={{ background: on ? 'var(--primary)' : 'none', color: 'white' }} />;",
    "const b = <b style={{ background: 'var(--accent)' }}><Check style={{ color: 'white' }} /></b>;",
    "const c = <b className=\"bg-[var(--accent)]\"><svg><path stroke=\"white\" /></svg></b>;",
    "const d = <b style={{ background: 'var(--accent-fill)', color: 'white' }} />;",
    "const e = <b style={{ background: 'var(--accent-muted)' }}><i style={{ color: 'white' }} /></b>;",
    "const f = <b style={{ background: 'var(--accent)', width }} />;",
  ].join('\n');
  assert.deepEqual(whiteOnText('probe.tsx', probe), ['probe.tsx:1', 'probe.tsx:2', 'probe.tsx:3']);
});
