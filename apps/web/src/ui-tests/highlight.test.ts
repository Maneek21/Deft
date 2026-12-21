import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { HIGHLIGHT_COLOURS, HIGHLIGHTS, type Highlight } from '@deft/shared';
import { customTones, fromHsv, KEPT_CUSTOM, keptForm, toHsv, typedColour } from '@/lib/custom-highlight';
import { below, block, chain, cross, css, EVERY_COLOUR, HARD_COLOURS, over, ratio, resolve, SURFACES, tokensFor, type Theme } from './theme-tokens';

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

/** Every named colour, and the hardest of the ones people can make themselves. */
const LOOKS = [...HIGHLIGHTS, ...HARD_COLOURS];

function readableEverywhere(highlight: Highlight, theme: Theme) {
  const tokens = tokensFor(theme, highlight);
  assert.deepEqual(below(tokens, 4.5, [['#fff', '--hl-fill'], ['#fff', '--hl-fill-hover']]), []);
  assert.deepEqual(below(tokens, 4.5, cross(['--hl-text'], [...SURFACES, '--raised-bg', '--hl-soft'])), []);
  assert.deepEqual(below(tokens, 4.5, cross(TEXT, ['--hl-soft', '--raised-bg'])), []);
  assert.deepEqual(below(tokens, 3, cross(['--hl-ring'], [...SURFACES, '--raised-bg', '--hl-soft'])), []);
  // The edge of a field or an unticked box, also in a chosen row; in the dark also under the pointer.
  const grounds = [...SURFACES, '--raised-bg', '--hl-soft'];
  assert.deepEqual(below(tokens, 3, cross(['--input-border'], grounds)), []);
  if (theme === 'dark') for (const ground of grounds) {
    const value = ratio(resolve(tokens, '--input-border'), over(resolve(tokens, '--bg-hover'), resolve(tokens, ground)));
    assert.ok(value >= 3, `the edge of a field on ${ground} under the pointer: ${value.toFixed(2)}`);
  }
  // A filled button's edge: the fill itself in light; in dark the line inside it, at rest and on hover.
  const line = resolve(tokens, '--accent-fill-line');
  for (const fill of ['--hl-fill', '--hl-fill-hover']) for (const surface of SURFACES) {
    const value = ratio(over(line, resolve(tokens, fill)), resolve(tokens, surface));
    assert.ok(value >= 3, `the edge of ${fill} on ${surface}: ${value.toFixed(2)}`);
  }
}

for (const highlight of LOOKS) for (const theme of ['light', 'dark'] as const) {
  test(`${highlight} ${theme}: white on the fill, the text, the soft fill and the ring are readable everywhere`, () => readableEverywhere(highlight, theme));

  test(`${highlight} ${theme}: each role takes its own highlight value`, () => {
    const tokens = tokensFor(theme, highlight);
    for (const [value, names] of Object.entries(ROLES)) for (const name of names) assert.ok(chain(tokens, name).includes(value), `${name} follows ${value}`);
  });
}

test('every highlight sets all five values in both modes, and its light block comes after its dark one', () => {
  const FIVE = Object.keys(ROLES).sort();
  // A colour of one's own takes the values the page worked out for it, and none of its own.
  for (const [selector, theme] of [[':root[data-accent^="#"]', 'dark'], ['.light[data-accent^="#"]', 'light']] as const) {
    assert.deepEqual(block(selector), Object.fromEntries(Object.keys(ROLES).map((name) => [name, `var(${name.replace('--hl-', `--own-${theme}-`)})`])), selector);
  }
  assert.ok(css.indexOf('\n.light[data-accent^="#"] {') > css.indexOf('\n:root[data-accent^="#"] {'));
  // The not-found page and paper keep the standard colour over it: a stronger rule, and a later one as strong.
  assert.ok(css.indexOf('\n@media print {') > css.indexOf('\n.light[data-accent^="#"] {'));
  for (const highlight of HIGHLIGHTS.filter((name) => name !== 'violet')) {
    for (const selector of [`:root[data-accent="${highlight}"]`, `.light[data-accent="${highlight}"]`]) assert.deepEqual(Object.keys(block(selector)).sort(), FIVE, selector);
    assert.ok(css.indexOf(`\n.light[data-accent="${highlight}"] {`) > css.indexOf(`\n:root[data-accent="${highlight}"] {`), highlight);
  }
  for (const selector of [':root', '.light']) for (const name of FIVE) assert.match(block(selector)[name] ?? '', /^#[0-9A-F]{6}$/, `violet ${name} in ${selector}`);
  // Nor does `.light` repeat a line of the dark block: a value that is an alias is written once.
  assert.deepEqual(Object.entries(block('.light')).filter(([name, value]) => value.startsWith('var(') && block(':root')[name] === value), []);
  // No mode block sets a role by itself: it would win over the colour a person picked.
  for (const name of Object.values(ROLES).flat()) assert.equal(block('.light')[name], undefined, `${name} in .light`);
});

test('the six colours of 170 keep their exact values, and the five of 171 are worked out from their HEX', () => {
  assert.deepEqual(Object.keys(HIGHLIGHT_COLOURS), [...HIGHLIGHTS]);
  // The six of 170, to the digit: nobody's saved colour changes.
  assert.deepEqual(['violet', 'moss', 'blue', 'plum', 'teal', 'graphite'].map((name) => Object.keys(ROLES).map((role) =>
    `${tokensFor('light', name as 'moss')[role]} ${tokensFor('dark', name as 'moss')[role]}`).join(', ')), [
    '#5F4FD1 #6F60DC, #5647BC #6456C6, #4A3BB0 #C3BBFA, #E8E5F8 #1F1B36, #5F4FD1 #C3BBFA',
    '#3D6B52 #45785B, #37604A #3E6C52, #2E5840 #A3CCB2, #E2ECE4 #17231C, #3D6B52 #A3CCB2',
    '#2F63B0 #3F72BE, #2A599E #3967AB, #244E8C #A9C5F0, #E1E9F5 #141E2F, #2F63B0 #A9C5F0',
    '#8A3F6B #A0527F, #7C3960 #904A72, #70305A #E9B3D0, #F4E3EC #2A1923, #8A3F6B #E9B3D0',
    '#1C6A73 #2C7883, #195F68 #286C76, #14525A #93D0D8, #DAEBED #0E2124, #1C6A73 #93D0D8',
    '#45413B #756F65, #3E3A35 #69645B, #2F2C28 #DAD4C9, #E6E0D6 #2F2C27, #45413B #DAD4C9',
  ]);
  for (const name of HIGHLIGHTS) {
    const colour = HIGHLIGHT_COLOURS[name];
    if (!['rose', 'orange', 'gold', 'jade', 'sky'].includes(name)) {
      assert.equal(colour, tokensFor('light', name)['--hl-fill'], name);
      continue;
    }
    const tones = customTones(colour);
    for (const theme of ['light', 'dark'] as const) for (const role of Object.keys(ROLES)) {
      assert.equal(tokensFor(theme, name)[role], tones[role.replace('--hl-', `--own-${theme}-`) as keyof typeof tones], `${name} ${theme} ${role}`);
    }
  }
});

test('no colour a person can pick is unreadable anywhere, and each can be seen and kept', () => {
  const apart = (a: readonly number[], b: readonly number[]) => Math.max(...[0, 1, 2].map((i) => Math.abs(a[i]! - b[i]!)));
  for (const colour of EVERY_COLOUR) {
    for (const theme of ['light', 'dark'] as const) {
      try {
        readableEverywhere(colour, theme);
        chosenRowsRead(colour, theme);
      } catch (error) {
        assert.fail(`${colour} ${theme}: ${(error as Error).message}`);
      }
      // The pointer changes a button, and a soft fill stands off the page, a well and a card.
      const tokens = tokensFor(theme, colour);
      const color = (name: string) => resolve(tokens, name);
      assert.ok(apart(color('--hl-fill'), color('--hl-fill-hover')) >= 5, `${colour} ${theme}: hover`);
      for (const ground of ['--surface', '--surface-container-low', '--surface-container']) {
        assert.ok(apart(color('--hl-soft'), color(ground)) >= 6, `${colour} ${theme}: the soft fill on ${ground}`);
      }
    }
    // The picker's handles lead back to the same HEX, and what is kept is of the form the first paint reads.
    assert.equal(fromHsv(toHsv(colour)), colour);
    assert.match(keptForm(colour), KEPT_CUSTOM);
  }
});

test('a colour of one\'s own that reads as it is stays as it is on the button; another moves only as far as it must', () => {
  assert.equal(customTones('#C73661')['--own-light-fill'], '#C73661');
  assert.equal(customTones('#C73661')['--own-dark-fill'], '#C73661');
  assert.equal(customTones('#DC4D21')['--own-light-fill'], '#CF481F');
  // Too dark for the dark page: lighter there, and as chosen in light.
  assert.equal(customTones('#1C2B4A')['--own-light-fill'], '#1C2B4A');
  assert.notEqual(customTones('#1C2B4A')['--own-dark-fill'], '#1C2B4A');
});

test('a typed colour: six digits, with or without the #, in any case; anything else is refused', () => {
  for (const text of ['#dc4d21', 'DC4D21', ' #DC4D21 ', '#Dc4d21']) assert.equal(typedColour(text), '#DC4D21', text);
  for (const text of ['', '#', '#FFF', 'FFF', '#GGGGGG', '#DC4D2', '#DC4D211', '#DC4D21FF', '##DC4D21', 'red', 'rgb(1,2,3)', '#DC 4D21']) assert.equal(typedColour(text), null, text);
});

test('a grey keeps the hue it came from, and black its saturation too, so the picker does not jump', () => {
  const before = { h: 210, s: 0.5, v: 0.8 };
  assert.deepEqual(toHsv('#808080', before), { h: 210, s: 0, v: 128 / 255 });
  assert.deepEqual(toHsv('#000000', before), { h: 210, s: 0.5, v: 0 });
});

test('a light value that was forgotten fails: every colour and shadow in :root has its own value in .light', () => {
  const dark = block(':root');
  const light = block('.light');
  const own = Object.keys(dark).filter((name) => !dark[name]!.startsWith('var(') && /#[0-9a-f]{3,8}\b|\brgba?\(/i.test(dark[name]!));
  assert.ok(own.length >= 55, `${own.length} colours and shadows`);
  // White on a fill is white in both modes.
  assert.deepEqual(own.filter((name) => light[name] === undefined), ['--on-primary-container']);
  // The raised selected row of the side menu and of tabs: never the highlight.
  assert.deepEqual([light['--raised-bg'], dark['--raised-bg']], ['#FFFFFF', '#2A2723']);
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
  // What paper shows: every colour comes out the same from either mode and any highlight, and it is the light violet one.
  const ofPage = (theme: 'light' | 'dark', highlight: Highlight) => ({ ...tokensFor(theme, highlight), ...printed });
  const light = tokensFor('light');
  const onPaper = ofPage('light', 'violet');
  const isColour = (name: string) => { try { resolve(onPaper, name); return true; } catch { return false; } };
  const colours = Object.keys(light).filter(isColour);
  assert.ok(colours.length >= 120, `${colours.length} colours`);
  for (const highlight of [...HIGHLIGHTS, '#FFFF00'] as const) for (const theme of ['light', 'dark'] as const) for (const name of colours) {
    assert.deepEqual(resolve(ofPage(theme, highlight), name), resolve(onPaper, name), `${name} printed from ${highlight} ${theme}`);
  }
  for (const name of [...Object.values(ROLES).flat(), '--on-primary-container', '--accent-fill-line', '--ghost-border', '--border-default', '--raised-bg', '--surface-dim', '--input-border']) {
    assert.deepEqual(resolve(onPaper, name), resolve(light, name), `${name} on paper`);
  }
  for (const name of ['--shadow-card', '--shadow-pop', '--shadow-dialog']) assert.equal(printed[name], light[name], name);
});

test('a chosen row of a floating list is told by a stronger fill, heavier text and, in forced colours, an outline; never a bar on its edge', () => {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selector: string, from = plain) => from.split(`\n${selector} {`)[1]?.split('}')[0] ?? '';
  const row = rule('.deft-option-chosen');
  assert.match(row, /font-weight: 600;/);
  assert.match(row, /background: var\(--bg-chosen\);/);
  // 170: no bar on the leading edge.
  assert.doesNotMatch(plain, /\.deft-option-chosen::before/);
  assert.match(rule(':root'), /--bg-chosen: color-mix\(in srgb, var\(--primary-container\) 12%, var\(--bg-active\)\);/);
  const forced = plain.split('@media (forced-colors: active) {').slice(1).find((part) => part.trimStart().startsWith('.deft-option-chosen'));
  assert.match(forced?.split('}')[0] ?? '', /outline: 2px solid Highlight;/);

  // The two lists that float over the text stand on the shared menu surface, with no ground or shadow of their own.
  const menu = rule('.deft-menu-surface');
  assert.match(menu, /background: var\(--surface-container\);/);
  assert.match(menu, /box-shadow: var\(--shadow-pop\);/);
  for (const [file, ground, rows] of [
    ['editor/slash-menu-popup.tsx', /className="(deft-menu-surface) [^"]*max-h-\[320px\]"\s*>/, 1],
    ['editor/wiki-link-popup.tsx', /role="listbox"\s*aria-label="[^"]*"\s*className="(deft-menu-surface) [^"]*"\s*>/, 2],
    ['documents/principal-picker.tsx', /role="listbox"[\s\S]*?background: '([^']+)'/, 1],
  ] as const) {
    const text = files.find((entry) => entry.file === `components/${file}`)!.text.replace(/\r\n/g, '\n');
    assert.match(ground.exec(text)?.[1] ?? '', /^(?:deft-menu-surface|var\(--surface-container\))$/, `${file} is a card`);
    if (file.startsWith('editor/')) assert.doesNotMatch(text, /\bshadow-|background: 'var\(--surface-container\)'/, `${file}: no surface of its own`);
    const chosen = [...text.matchAll(/className=\{`([^`]*)\$\{(?:isSelected|index === current) \? 'deft-option-chosen' : ''\}`\}/g)];
    assert.equal(chosen.length, rows, `${file}: every kind of row`);
    // A label with a weight of its own would not get heavier with its row.
    assert.doesNotMatch(text, /<(?:div|span) [^>]*className="[^"]*\bfont-medium\b/, `${file}: the label takes the row's weight`);
  }
  for (const highlight of LOOKS) for (const theme of ['light', 'dark'] as const) chosenRowsRead(highlight, theme);
});

/** The chosen fill (12% of the ring over the soft fill) stands further from the card than the soft fill did, and the
    row's text reads on it. */
function chosenRowsRead(highlight: Highlight, theme: Theme) {
  const tokens = tokensFor(theme, highlight);
  const card = resolve(tokens, '--surface-container');
  const chosenFill = over(resolve(tokens, '--primary-container'), resolve(tokens, '--bg-active'), 0.12);
  assert.ok(ratio(chosenFill, card) > ratio(resolve(tokens, '--bg-active'), card), `stronger on a card, ${highlight} ${theme}`);
  for (const ink of ['--on-surface', '--primary']) assert.ok(ratio(resolve(tokens, ink), chosenFill) >= 4.5, `${ink} on the chosen fill, ${highlight} ${theme}`);
}

test('small secondary text on a chosen row keeps 4.5:1 at rest, hovered, focused and pressed', () => {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  // Inside a chosen list row, chosen option or chosen task row, the quiet inks (--outline, --text-tertiary, --muted)
  // sit halfway between the secondary ink and the main one: the mention and slash descriptions, the Share type and the
  // task table's Updated date use them.
  const scoped = /:is\(\.deft-list-row:is\(\[data-selected\]:not\(\[data-selected="false"\]\), \[aria-selected="true"\]\), \.deft-option-chosen, \.task-table-row\[data-selected="true"\]\):not\(:where\(:disabled, \[aria-disabled="true"\]\)\) \{([^}]*)\}/.exec(plain);
  assert.ok(scoped, 'the chosen rows re-point the quiet ink');
  // The chosen quiet ink is made on :root, from the page's own inks, so re-pointing the secondary ink to it is no cycle.
  const root = plain.split('\n:root {')[1]!.split('\n}')[0]!;
  assert.match(root, /--quiet-on-chosen: color-mix\(in srgb, var\(--on-surface\) 50%, var\(--on-surface-variant\)\);/);
  assert.doesNotMatch(scoped[1]!, /--quiet-on-chosen:/, 'not made again inside the row, where --on-surface-variant is re-pointed');
  // Every small secondary ink a chosen row writes with: the quiet ones and the secondary one with its aliases.
  for (const name of ['--on-surface-variant', '--text-secondary', '--foreground-secondary', '--outline', '--text-tertiary', '--muted']) {
    assert.match(scoped[1]!, new RegExp(`${name}: var\\(--quiet-on-chosen\\);`), name);
  }
  for (const [file, quiet] of [
    ['components/editor/native-mention-popup.tsx', /text-\[var\(--outline\)\]">\{item\.description\}/],
    ['components/editor/slash-menu-popup.tsx', /style=\{\{ color: 'var\(--outline\)' \}\}>\s*\{cmd\.description\}/],
    ['components/documents/principal-picker.tsx', /style=\{\{ color: 'var\(--outline\)' \}\}>\{candidate\.type === 'space'/],
    ['components/task-table.tsx', /data-column-id="updated_at"[\s\S]{0,160}text-\[var\(--outline\)\]/],
  ] as const) assert.match(files.find((entry) => entry.file === file)!.text.replace(/\r\n/g, '\n'), quiet, `${file} writes its secondary text in the quiet ink`);

  // The hover, focus and press fills of a chosen row or option, read from the stylesheet: --on-surface mixed into the chosen fill.
  const share = (selector: RegExp) => {
    const found = selector.exec(plain);
    assert.ok(found, String(selector));
    return Number(found[1]) / 100;
  };
  const states = {
    rest: 0,
    'row hover': share(/\[aria-selected="true"\]\):hover:not\(:where\(:disabled, \[aria-disabled="true"\]\)\) \{ background: color-mix\(in srgb, var\(--on-surface\) (\d+)%, var\(--bg-chosen\)\); \}/),
    'row press': share(/\[aria-selected="true"\]\):active:not\(:where\(:disabled, \[aria-disabled="true"\]\)\) \{ background: color-mix\(in srgb, var\(--on-surface\) (\d+)%, var\(--bg-chosen\)\); \}/),
    'option hover and focus': share(/\.deft-option-chosen:is\(:hover, :focus-visible\):not\(:where\(:disabled, \[aria-disabled="true"\]\)\) \{\s*background: color-mix\(in srgb, var\(--on-surface\) (\d+)%, var\(--bg-chosen\)\);/),
    'option press': share(/\.deft-option-chosen:active:not\(:where\(:disabled, \[aria-disabled="true"\]\)\) \{\s*background: color-mix\(in srgb, var\(--on-surface\) (\d+)%, var\(--bg-chosen\)\);/),
  };
  assert.ok(states['row hover'] > 0 && states['row press'] > states['row hover'], 'a chosen row still answers to hover and press');
  assert.ok(states['option hover and focus'] > 0 && states['option press'] > states['option hover and focus'], 'and so does a chosen option');
  for (const highlight of [...HIGHLIGHTS, ...EVERY_COLOUR]) for (const theme of ['light', 'dark'] as const) {
    const tokens = tokensFor(theme, highlight);
    const main = resolve(tokens, '--on-surface');
    const quiet = over(main, resolve(tokens, '--on-surface-variant'), 0.5);
    for (const ground of ['--surface', '--surface-container']) {
      const chosen = over(resolve(tokens, '--primary-container'), over(resolve(tokens, '--bg-active'), resolve(tokens, ground)), 0.12);
      for (const [state, mix] of Object.entries(states)) {
        const contrast = ratio(quiet, over(main, chosen, mix));
        assert.ok(contrast >= 4.5, `secondary text on a chosen row, ${state}, over ${ground}, ${highlight} ${theme}: ${contrast.toFixed(2)}:1`);
      }
    }
  }
});

test('a place in the side menu is raised from the window ground, not tinted', () => {
  const menu = files.find((entry) => entry.file === 'components/sidebar.tsx')!.text;
  assert.match(menu, /className="deft-nav-row"/);
  assert.match(css, /\.deft-nav-row\[aria-current\]:not\(\[aria-current="false"\]\) \{\s*background: var\(--raised-bg\);/);
  for (const highlight of HIGHLIGHTS) for (const theme of ['light', 'dark'] as const) {
    const tokens = tokensFor(theme, highlight);
    const [a, b] = [resolve(tokens, 'var(--sidebar-bg)'), resolve(tokens, 'var(--raised-bg)')];
    assert.ok(Math.max(...[0, 1, 2].map((i) => Math.abs(a[i]! - b[i]!))) >= 8, `side menu, ${highlight} ${theme}`);
  }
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
/** The App renderer's fill, hover and white text, used together when a page has no tokens. Measured in its own test. */
const RENDERER = { file: 'lib/app-experience-renderer.ts', values: ['5F4FD1', '5647BC'] };

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;

test('interface code names no violet, and no highlight value, of its own', () => {
  const allowed = new Set(['app/globals.css', ...USER_COLOURS, ...CATEGORY_COLOURS]);
  const found = files.filter(({ file }) => !allowed.has(file)).flatMap(({ file, text }) => [...text.matchAll(anyForm([...OLD_VIOLETS, ...HIGHLIGHT_VALUES]))]
    .filter((match) => !(file === RENDERER.file && RENDERER.values.includes(match[0].slice(1).toUpperCase())))
    .map((match) => `${file}:${lineOf(text, match.index)} ${match[0]}`));
  assert.deepEqual(found, []);
  const all = new Set(files.map(({ file }) => file));
  for (const file of allowed) assert.ok(all.has(file), `${file} is still there`);
});

/** Elements filled with a text colour that hold white text, a white icon or a white knob. */
function whiteOnText(file: string, text: string, names: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const fill = new RegExp(String.raw`background(?:Color)?['"]?\s*:[^,}]*var\(--(?:${names})(?:\s*,[^)]*)?\)|\bbg-\[var\(--(?:${names})\)\]`);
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
  assert.deepEqual(files.filter(({ file }) => file.endsWith('.tsx')).flatMap(({ file, text }) => whiteOnText(file, text, 'primary|accent')), []);
  const probe = [
    "const a = <b style={{ background: on ? 'var(--primary)' : 'none', color: 'white' }} />;",
    "const b = <b style={{ background: 'var(--accent)' }}><Check style={{ color: 'white' }} /></b>;",
    "const c = <b className=\"bg-[var(--accent)]\"><svg><path stroke=\"white\" /></svg></b>;",
    "const d = <b style={{ background: 'var(--accent-fill)', color: 'white' }} />;",
    "const e = <b style={{ background: 'var(--accent-muted)' }}><i style={{ color: 'white' }} /></b>;",
    "const f = <b style={{ background: 'var(--accent)', width }} />;",
  ].join('\n');
  assert.deepEqual(whiteOnText('probe.tsx', probe, 'primary|accent'), ['probe.tsx:1', 'probe.tsx:2', 'probe.tsx:3']);
});

test('nothing puts white on a status colour: they are text colours, pale in dark', () => {
  const names = 'status-(?:green|amber|blue)|success|warning|error';
  assert.deepEqual(files.filter(({ file }) => file.endsWith('.tsx')).flatMap(({ file, text }) => whiteOnText(file, text, names)), []);
  const probe = [
    "const a = <b className=\"text-white\" style={{ background: 'var(--status-green)' }} />;",
    "const b = <b style={{ background: done ? 'var(--success)' : 'transparent' }}><Check style={{ color: 'white' }} /></b>;",
    "const c = <b style={{ background: 'var(--warning, #f59e0b)', color: '#fff' }} />;",
    "const d = <b style={{ background: 'var(--error-container)' }}><i style={{ color: 'white' }} /></b>;",
    "const e = <b className=\"text-white\" style={{ background: 'var(--danger-fill)' }} />;",
  ].join('\n');
  assert.deepEqual(whiteOnText('probe.tsx', probe, names), ['probe.tsx:1', 'probe.tsx:2', 'probe.tsx:3']);
});

test('error text sits on --danger-subtle, never on a dark red of its own', () => {
  const red = /rgba?\(\s*147\s*,\s*0\s*,\s*10\b|#93000a/gi;
  assert.deepEqual(files.flatMap(({ file, text }) => [...text.matchAll(red)].map((match) => `${file}:${lineOf(text, match.index)}`)), []);
});

test('a name in a chat message is the highlight on its soft fill, written by a person or for everyone', () => {
  const text = files.find(({ file }) => file === 'lib/chat-links.ts')!.text;
  assert.doesNotMatch(text, /\brgba?\(|#[0-9a-f]{6}\b/i);
  assert.equal([...text.matchAll(/background:var\(--accent-subtle\);color:var\(--accent\)/g)].length, 4, 'a person twice, a task and @here');
});

test('in Settings a main button darkens on hover as everywhere; the hover tint is for the others', () => {
  for (const [file, action] of [['app/(app)/settings/settings.module.css', '--settings-action'], ['app/(app)/settings/mcp-access/page.module.css', '--connection-action']] as const) {
    const text = files.find((entry) => entry.file === file)!.text.replace(/\r\n/g, '\n');
    const tint = /button:not\(([^{]*)\):hover \{\s*box-shadow: inset 0 0 0 100px/.exec(text);
    assert.ok(tint, `${file}: the tint rule`);
    for (const name of [`[style*='${action}']`, "[style*='--accent-fill']", "[class*='--accent-fill']", "[class*='deft-btn-primary']"]) assert.ok(tint[1]!.includes(name), `${file}: the tint skips ${name}`);
    const main = new RegExp(String.raw`button:is\([^{]*\):not\(:disabled\):hover \{\s*--accent-fill: var\(--accent-hover\);\s*${action}: var\(--accent-hover\);\s*\}`);
    assert.match(text, main, `${file}: main buttons take the hover fill`);
  }
});
