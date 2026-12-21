import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { HIGHLIGHTS, type Highlight } from '@deft/shared';
import { Search } from 'lucide-react';
import { SegmentedTabs } from '@/components/segmented-tabs';
import { RecordKey, RecordPath } from '@/components/record-key';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { Checkbox } from '@/components/controls/checkbox';
import { MenuSelect } from '@/components/controls/menu-select';
import { css, EVERY_COLOUR, over, ratio, resolve, SURFACES, tokensFor, type Rgba, type Theme, type Tokens } from './theme-tokens';

// One set of controls (170). The classes are in globals.css; here: every class has every state, the chosen one never
// relies on its fill alone, and each pair of colours reads in all six highlights. controls-mounted.test.ts measures them
// in a browser.
const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
const RULES = [...plain.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map((m) => ({ selectors: splitSelectors(m[1]!), body: m[2]!.trim(), at: m.index }));

/** Split on the commas between selectors, not those inside :is() or :not(). */
function splitSelectors(text: string): string[] {
  const out = [''];
  let depth = 0;
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) out.push('');
    else out[out.length - 1] += ch;
  }
  return out.map((s) => s.trim());
}
/** The declarations of every rule with a selector that starts with the class and holds `state`. */
const bodies = (name: string, state: RegExp, modifiers = '') => RULES.filter((r) => r.selectors.some((s) => new RegExp(`^(?:\\.light )?(?:button|a)?\\.${name}${modifiers}(?![\\w-])`).test(s) && state.test(s.replace(/:not\([^)]*\)/g, '')))).map((r) => r.body).join(';');

// The ring every button, link and field gets on keyboard focus; a class may move it inside its edge, never remove it.
const RING = /:where\(button, a, input, textarea, select, \[role="button"\], \[role="tab"\], \[tabindex\]\):focus-visible \{\s*outline: 2px solid var\(--primary-container\);\s*outline-offset: 2px;/;
const CONTROLS = ['deft-btn', 'deft-icon-button', 'deft-pill', 'deft-chip', 'deft-tab', 'deft-menu-item', 'deft-list-row', 'deft-nav-row', 'deft-input'];

for (const name of CONTROLS) test(`.${name} has hover, focus, pressed and disabled; off and pressed never by fading`, () => {
  for (const [state, pattern] of Object.entries({ hover: /:hover/, pressed: /:active/, disabled: /:disabled|aria-disabled/ })) {
    assert.ok(bodies(name, pattern, '(?:-primary|-secondary|-ghost|-danger)?'), `.${name} ${state}`);
  }
  assert.match(plain, RING);
  const all = bodies(name, /./, '(?:-primary|-secondary|-ghost|-danger)?');
  assert.doesNotMatch(all, /outline: (?:none|0)/, `.${name} keeps the ring`);
  assert.doesNotMatch(all, /filter:|opacity: ?\.|opacity: 0\./, `.${name} fades nothing`);
  // What is off answers to neither: every hover and press rule leaves it out.
  for (const s of RULES.flatMap((r) => r.selectors).filter((x) => x.includes(`.${name}`) && /:hover|:active/.test(x))) assert.match(s, /:not\((?::where\()?:disabled, \[aria-disabled="true"\]\)/, s);
});

test('waiting: the same ring on everything that can wait, and no claim on what cannot', () => {
  const sign = RULES.filter((r) => /content: ""/.test(r.body) && /animation: deft-busy/.test(r.body) && /border: 2px solid currentColor/.test(r.body) && /width: 12px/.test(r.body)).flatMap((r) => r.selectors);
  for (const name of ['deft-btn', 'deft-icon-button', 'deft-pill', 'deft-tab', 'deft-chip', 'deft-menu-item']) assert.ok(sign.some((s) => s.startsWith(`.${name}[aria-busy="true"]`) && s.endsWith('::before')), name);
  for (const name of ['deft-input', 'deft-list-row', 'deft-nav-row', 'deft-soft-card']) assert.ok(!RULES.some((r) => r.selectors.some((s) => s.includes(`.${name}`) && s.replace(/:not\([^)]*\)/g, '').includes('aria-busy'))), name);
});

test('what is chosen still answers to the pointer and to a press', () => {
  const body = (start: string, state: string) => RULES.find((r) => r.selectors.some((s) => s.startsWith(start) && /data-active|data-selected|aria-selected|aria-current|aria-pressed/.test(s) && s.includes(state)))?.body ?? '';
  for (const start of ['.deft-pill[', ':is(button, a).deft-chip', '.deft-tab:is', '.deft-list-row:is', '.deft-nav-row[']) {
    const [hover, pressed] = [body(start, ':hover'), body(start, ':active')].map((b) => /background: ([^;!]+)/.exec(b)?.[1]);
    assert.ok(hover && pressed && hover !== pressed, `${start} ${hover} ${pressed}`);
  }
  // The old main button, pressed from the keyboard: no hover helps it there.
  assert.match(RULES.filter((r) => r.selectors.some((s) => s.startsWith('.deft-pill-active:active'))).map((r) => r.body).join(), /background: color-mix\(in srgb, var\(--accent-hover\)/);
});

test('a toggled icon has no disc of its own; an open one keeps it; high contrast puts a line under both', () => {
  const rest = RULES.filter((r) => r.selectors.some((s) => /^\.deft-icon-button/.test(s) && /aria-pressed="true"/.test(s) && !/:hover|:active/.test(s)));
  assert.ok(rest.length > 0);
  for (const { body } of rest) assert.doesNotMatch(body, /background/);
  assert.match(bodies('deft-icon-button', /aria-expanded/), /background: var\(--surface-container-high\)/);
  const forced = plain.slice(plain.indexOf('@media (forced-colors: active)'));
  assert.match(forced, /\.deft-icon-button:is\(\[aria-pressed="true"\], \[aria-expanded="true"\]\) > svg \{ border-block-end: 2px solid Highlight; \}/);
});

test('long labels wrap inside their box', () => {
  for (const name of ['deft-btn', 'deft-pill', 'deft-chip']) {
    const body = RULES.filter((r) => r.selectors.includes(`.${name}`)).map((r) => r.body).join(';');
    assert.match(body, /max-width: 100%/, name);
    assert.match(body, /overflow-wrap: anywhere/, name);
    assert.doesNotMatch(body, /nowrap/, name);
  }
  assert.match(RULES.filter((r) => r.selectors.includes('.deft-menu-item')).map((r) => r.body).join(';'), /overflow-wrap: anywhere/);
});

test('an outlined button, a filter and a chip have an edge on every surface', () => {
  for (const name of ['deft-btn-secondary', 'deft-pill', 'deft-chip']) {
    const edge = RULES.filter((r) => r.selectors.includes(`.${name}`)).map((r) => /border(?:-color)?: (?:1px solid )?var\((--[\w-]+)\)/.exec(r.body)?.[1]).filter(Boolean).at(-1)!;
    for (const theme of ['light', 'dark'] as const) for (const ground of SURFACES) {
      const tokens = tokensFor(theme);
      const value = ratio(resolve(tokens, edge), resolve(tokens, ground));
      assert.ok(value >= 1.2, `${name} ${edge} ${theme} on ${ground}: ${value.toFixed(2)}`);
    }
  }
});

test('a field tells the browser which mode it is in, so the calendar and the clock of a date or time field show', () => {
  const scheme = (selector: string) => RULES.filter((r) => r.selectors.includes(selector)).map((r) => /color-scheme: (\w+)/.exec(r.body)?.[1]).filter(Boolean).at(-1);
  assert.equal(scheme('.deft-input'), 'dark');
  assert.equal(scheme('.light .deft-input'), 'light');
});

test('the ring keeps 2 px of air: outside a field, inside a row and a menu item', () => {
  const offset = (name: string) => RULES.filter((r) => r.selectors.includes(`.${name}:focus-visible`)).map((r) => /outline-offset: (-?\d+)px/.exec(r.body)?.[1]).filter(Boolean);
  assert.deepEqual(['deft-input', 'deft-list-row', 'deft-nav-row', 'deft-menu-item'].map(offset), [['2'], ['-4'], ['-4'], ['-4']]);
});

// The colour a rule gives in a look: var(), and color-mix of two of them.
function paint(tokens: Tokens, value: string): Rgba {
  const v = value.trim();
  const mix = /^color-mix\(in srgb, var\((--[\w-]+)\) (\d+)%, (?:var\((--[\w-]+)\)|transparent)\)$/.exec(v);
  // A token that is itself a mix (--deft-press-*, and since 170 --bg-chosen) is painted through.
  const name = /^var\((--[\w-]+)\)$/.exec(v)?.[1];
  if (!mix) return name && (name.startsWith('--deft-') || tokens[name]?.startsWith('color-mix(')) ? paint(tokens, tokens[name]!) : resolve(tokens, v);
  const [, top, share, ground] = mix;
  const ink = resolve(tokens, top!);
  if (!ground) return [ink[0], ink[1], ink[2], Number(share) / 100];
  return over(ink, paint(tokens, `var(${ground})`), Number(share) / 100);
}
/** The last value a property gets from the rules with exactly this class and state. */
const given = (start: string, state: RegExp, property: string) => RULES.filter((r) => r.selectors.some((s) => s.startsWith(start) && state.test(s))).map((r) => new RegExp(`(?:^|[;\\s])${property}: ([^;!]+)`).exec(r.body)?.[1]).filter(Boolean).at(-1)!;

/** Runs a check on every named highlight, and on every colour a person can make. */
function inEveryLook(what: string, check: (highlight: Highlight, theme: Theme) => void) {
  for (const highlight of HIGHLIGHTS) for (const theme of ['light', 'dark'] as const) test(`${highlight} ${theme}: ${what}`, () => check(highlight, theme));
  test(`a colour of one's own: ${what}`, () => {
    for (const colour of EVERY_COLOUR) for (const theme of ['light', 'dark'] as const) {
      try {
        check(colour, theme);
      } catch (error) {
        assert.fail(`${colour} ${theme}: ${(error as Error).message}`);
      }
    }
  });
}

inEveryLook('pressed, chosen and off all read, and a pressed button keeps its edge', (highlight, theme) => {
  const local = RULES.find((r) => r.selectors.some((s) => (theme === 'light' ? /^\.light :is\(\.deft-btn-primary/ : /^\.deft-btn-primary$/).test(s)) && r.body.includes('--deft-press-ink'))!.body;
  const tokens = { ...tokensFor(theme, highlight), ...Object.fromEntries([...local.matchAll(/(--[\w-]+): ([^;]+);/g)].map((m) => [m[1]!, m[2]!])) };
  const color = (v: string) => paint(tokens, v.startsWith('--') ? `var(${v})` : v);
  const white = color('--on-primary-container');
  for (const kind of ['primary', 'danger']) for (const state of [/^\.deft-btn-\w+:hover/, /^\.deft-btn-\w+:active/]) {
    const fill = color(given(`.deft-btn-${kind}:`, state, 'background'));
    assert.ok(ratio(white, fill) >= 4.5, `${kind} ${state} label`);
    const line = color(/1px (var\([^)]+\))/.exec(given(`.deft-btn-${kind}`, /:active/.test(state.source) ? /:active/ : /^\.deft-btn-\w+$/, 'box-shadow'))![1]!);
    for (const ground of [...SURFACES, '--raised-bg', '--bg-active']) {
      const edge = ratio(over(line, fill), color(ground));
      assert.ok(edge >= 3, `${kind} ${state} edge on ${ground}: ${edge.toFixed(2)}`);
    }
  }
  for (const [what, ink, ground] of [
    ['chosen filter, hover', '--primary', given('.deft-pill[data-active', /:hover/, 'background')], ['chosen filter, pressed', '--primary', given('.deft-pill[data-active', /:active/, 'background')],
    ['chosen row, pressed', '--on-surface', given('.deft-list-row:is', /:active/, 'background')], ['chosen tab, pressed', '--primary', given('.deft-tab:is', /:active/, 'background')], ['chosen place, pressed', '--primary', given('.deft-nav-row[', /:active/, 'background')],
    ['button off', given('.deft-btn:is(', /aria-busy/, 'color'), given('.deft-btn:is(', /aria-busy/, 'background')], ['filter off', '--outline', '--surface-container-low'], ['chosen filter off', '--outline', '--bg-active'],
    ['tab off', '--outline', '--surface-container-high'], ['menu item off', '--outline', '--surface-container'], ['field off', '--outline', '--surface-container-low'], ['row off', '--outline', '--surface-container'], ['place off', '--outline', '--surface-lowest'],
  ] as const) assert.ok(ratio(color(ink), color(ground)) >= 4.5, `${what}: ${ratio(color(ink), color(ground)).toFixed(2)}`);
  assert.ok(ratio(color('--status-done-fg'), color('--input-bg')) >= 3, 'the edge of a matched word');
});

test('a selected control is marked by weight and by text or icon colour, never by its fill alone', () => {
  const chosen = /data-active|data-selected|aria-selected|aria-current|aria-pressed/;
  for (const name of ['deft-pill', 'deft-chip', 'deft-tab', 'deft-list-row', 'deft-nav-row']) {
    const body = bodies(name, chosen);
    assert.match(body, /font-weight: 600/, `${name} weight`);
    assert.match(body, /color: var\(--(?:primary|on-surface)\)/, `${name} colour`);
  }
  // A view or a place in the side menu is raised, with its icon in the highlight; a filter or a row on white is soft.
  for (const name of ['deft-tab', 'deft-nav-row']) {
    assert.match(bodies(name, chosen), /background: var\(--raised-bg\)/, name);
    assert.match(bodies(name, /svg/), /color: var\(--primary\)/, `${name} icon`);
    assert.doesNotMatch(bodies(name, chosen), /--bg-active|--accent-fill/, name);
  }
  assert.match(bodies('deft-pill', chosen), /background: var\(--bg-active\)/, 'deft-pill');
  // 170: a chosen row is the stronger chosen fill and heavier text, with no bar on its leading edge; an outline when
  // colours are forced.
  assert.match(bodies('deft-list-row', chosen), /background: var\(--bg-chosen\)/, 'deft-list-row');
  assert.equal(bodies('deft-list-row', /::before/), '', 'no bar on the leading edge');
  assert.match(bodies('deft-list-row', chosen), /outline: 2px solid Highlight/, 'the forced-colours outline');
});

test('each kind of button answers to the pointer', () => {
  for (const kind of ['primary', 'secondary', 'ghost', 'danger']) for (const state of [/:hover/, /:active/]) assert.ok(bodies(`deft-btn-${kind}`, state), `${kind} ${state}`);
});

test('the main button, the destructive one and nothing else are filled', () => {
  const filled = RULES.filter((r) => /background: var\(--(?:accent-fill|danger-fill)\)/.test(r.body)).flatMap((r) => r.selectors).filter((s) => /^\.deft-(?!sg-)/.test(s)).map((s) => s.replace(/:.*/, ''));
  // .deft-pill-active is the older name of the main button, on two screens.
  assert.deepEqual([...new Set(filled)].sort(), ['.deft-btn-danger', '.deft-btn-primary', '.deft-pill-active']);
});

test('no control class holds a colour of its own', () => {
  for (const { selectors, body } of RULES) {
    if (!selectors.some((s) => /\.deft-(?:btn|pill|chip|tab|count|icon-button|menu-|soft-card|list-row|nav-row|input|scrim)/.test(s))) continue;
    assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b|rgba?\(|\b(?:white|black)\b(?!-)/i, selectors.join(', '));
  }
});

test('touch: every control takes the 44 px floor', () => {
  const floor = /@media \(pointer: coarse\), \(max-width: 720px\) \{\s*([^{}]*)\{\s*min-height: 44px !important;\s*min-width: 44px !important;\s*\}/.exec(plain);
  assert.ok(floor);
  const held = floor[1]!.split(',').map((s) => s.trim());
  for (const name of ['deft-control', 'deft-icon-button', 'deft-menu-item', 'deft-list-row', 'deft-nav-row', 'deft-input']) assert.ok(held.includes(`.${name}`), name);
  // What has round ends (170) is not in that box floor: it shows 32 px and its ::after takes the tap over 44. A button
  // keeps its 44 px width, and one with no side padding, a circle round an icon, keeps its height too.
  assert.ok(!held.includes('.deft-btn'), 'a button is slim');
  assert.match(plain, /\.deft-btn \{ min-width: 44px !important; \}/);
  assert.match(plain, /\.deft-btn:where\(\.p-0, \.px-0, \.\\!p-0, \.\\!px-0\) \{ min-height: 44px !important; \}/);
  const slim = /\s(\.deft-pill, [^{}]*)\{\s*position: relative;\s*min-height: 32px !important;\s*\}/.exec(plain);
  assert.ok(slim, 'the slim rule');
  assert.equal(slim[1]!.trim(), '.deft-pill, .deft-tab, button.deft-chip, a.deft-chip, .deft-slim, .deft-btn:not(.p-0, .px-0, .\\!p-0, .\\!px-0)', 'a chip only when it can be pressed');
  assert.ok(plain.includes(`:is(${slim[1]!.trim()})::after`) && /::after \{\s*content: '';\s*position: absolute;\s*inset: min\(0px, calc\(50% - 22px\)\);/.test(plain), 'the 44 px tap area');
});

test('forced colours draw an outline for what is selected, and the busy ring stands still with reduced motion', () => {
  const forced = plain.slice(plain.indexOf('@media (forced-colors: active)'));
  assert.ok(plain.includes('@media (forced-colors: active)'));
  for (const name of ['deft-tab', 'deft-nav-row', 'deft-list-row', 'deft-pill']) assert.match(forced.slice(0, forced.indexOf('outline:')), new RegExp(`\\.${name}\\b`), name);
  assert.match(forced, /outline: 2px solid Highlight/);
  assert.match(plain, /@media \(prefers-reduced-motion: reduce\) \{[^@]*aria-busy="true"[^@]*animation: none/);
});

inEveryLook('text in every control reads, at rest, on hover and when chosen', (highlight, theme) => {
  const tokens = tokensFor(theme, highlight);
  const on = (ink: string, ground: string) => ratio(resolve(tokens, ink), resolve(tokens, ground));
  for (const [where, ink, ground] of [
    ['secondary button', '--on-surface', '--surface-container'], ['secondary button, hover', '--on-surface', '--surface-container-low'],
    ['ghost button, hover', '--on-surface', '--surface-container-high'], ['tab', '--on-surface-variant', '--surface-container-high'],
    ['tab, hover', '--on-surface', '--surface-container-highest'], ['chosen tab and place', '--on-surface', '--raised-bg'], ['its icon', '--primary', '--raised-bg'],
    ['filter', '--on-surface-variant', '--surface-container'], ['chosen filter', '--primary', '--bg-active'], ['chosen row', '--on-surface', '--bg-active'],
    ['place in the side menu', '--on-surface-variant', '--surface-lowest'], ['input', '--on-surface', '--input-bg'], ['record key', '--on-surface-variant', '--surface-container-high'],
    ['main button', '--on-primary-container', '--accent-fill'], ['main button, hover', '--on-primary-container', '--accent-hover'], ['destructive button', '--on-primary-container', '--danger-fill'],
  ] as const) assert.ok(on(ink, ground) >= 4.5, `${where}: ${on(ink, ground).toFixed(2)}`);
  for (const ground of [...SURFACES, '--raised-bg', '--bg-active']) {
    assert.ok(on('--primary-container', ground) >= 3, `ring and chosen edge on ${ground}`);
    // The line inside a filled button, over the fill: what a person sees as its edge.
    for (const fill of ['--accent-fill', '--accent-hover', '--danger-fill']) {
      const edge = ratio(over(resolve(tokens, '--accent-fill-line'), resolve(tokens, fill)), resolve(tokens, ground));
      assert.ok(edge >= 3, `${fill} on ${ground}: ${edge.toFixed(2)}`);
    }
  }
  for (const ground of SURFACES) assert.ok(on('--input-border', ground) >= 3, `input edge on ${ground}`);
});

// ── Components ──────────────────────────────────────────────────────────────────────────────────────────────────────

const VIEWS = [{ id: 'chat', label: 'Chat', icon: <Search size={14} /> }, { id: 'docs', label: 'Docs', count: 3 }, { id: 'old', label: 'Archive', count: 0 }];

test('SegmentedTabs: a named tab list with one tab in the tab order', () => {
  const html = render(<SegmentedTabs label="Chat and documents" items={VIEWS} value="docs" onChange={() => {}} />);
  assert.match(html, /role="tablist"[^>]*aria-label="Chat and documents"/);
  const tabs = [...html.matchAll(/<button[^>]*role="tab"[^>]*>/g)].map((m) => m[0]);
  assert.equal(tabs.length, 3);
  assert.deepEqual(tabs.map((t) => /aria-selected="(\w+)"/.exec(t)![1]), ['false', 'true', 'false']);
  assert.deepEqual(tabs.map((t) => /tabindex="(-?\d)"/i.exec(t)![1]), ['-1', '0', '-1']);
  for (const tab of tabs) assert.match(tab, /type="button"/);
  // A count of nothing is not shown, as today.
  assert.match(html, />3<\/span>/);
  assert.doesNotMatch(html, />0<\/span>/);
  assert.doesNotMatch(html, /aria-controls/, 'no pointer to a panel nobody named');
  // Where an empty list is worth saying: "Marketplace 0".
  const zero = render(<SegmentedTabs label="Sources" items={VIEWS} value="docs" onChange={() => {}} showZero />);
  assert.deepEqual([...zero.matchAll(/class="deft-count">([^<]+)</g)].map((m) => m[1]), ['3', '0'], 'a count nobody passed is still not shown');
});

test('SegmentedTabs: with no chosen view the first tab can still be reached, and a named panel is linked both ways', () => {
  const none = render(<SegmentedTabs label="Views" items={VIEWS} value={'gone' as string} onChange={() => {}} />);
  assert.equal((none.match(/tabindex="0"/gi) ?? []).length, 1);
  const linked = render(<SegmentedTabs label="Views" items={VIEWS} value="chat" onChange={() => {}} panelId="view" />);
  assert.match(linked, /id="view-tab-chat"[^>]*aria-controls="view"|aria-controls="view"[^>]*id="view-tab-chat"/);
  assert.equal((linked.match(/aria-controls/g) ?? []).length, 1, 'only the open view has a panel on the page');
});

test('RecordKey and RecordPath: one small tag, and a path read as a list with the slash left silent', () => {
  const key = render(<RecordKey value="BCN-17" />);
  assert.match(key, /^<span class="deft-key [^"]*">BCN-17<\/span>$/);
  assert.match(key, /font-mono/);
  const html = render(<RecordPath parts={['Beacon', { key: 'BCN-17' }]} />);
  assert.match(html, /^<ol role="list"/);
  assert.equal((html.match(/<li/g) ?? []).length, 2);
  assert.equal((html.match(/<svg/g) ?? []).length, 1, 'a slash between, none before or after');
  assert.match(html, /<svg[^>]*aria-hidden="true"/);
  assert.ok(html.includes(key));
  assert.deepEqual([...html.matchAll(/>([^<]+)</g)].map((m) => m[1]), ['Beacon', 'BCN-17']);
});

test('PageHeader: title, one quiet line, actions, tabs; the older names still work', () => {
  const now = render(<PageHeader title="Drives" note="Every drive you can open." actions={<button>New</button>} tabs={<i>tabs</i>} />);
  const before = render(<PageHeader title="Drives" description="Every drive you can open." primary={<button>New</button>} secondary={<i>tabs</i>} />);
  assert.equal(now, before);
  assert.match(now, /<h1 class="deft-page-title[^"]*"[^>]*>Drives<\/h1>/);
  const at = ['Drives</h1>', 'Every drive', 'New</button>', '<i>tabs'].map((text) => now.indexOf(text));
  assert.ok(at.every((n) => n > 0) && at.join() === [...at].sort((a, b) => a - b).join(), at.join());
  // A long name wraps. It is never cut.
  assert.doesNotMatch(now, /truncate/);
  // On a phone a compact header drops the title and the note, whose place is the bar above. Never the actions.
  const compact = render(<PageHeader title="Skills" note="x" actions={<button>Add</button>} compact />);
  const holding = (text: string) => [...compact.slice(0, compact.indexOf(text)).matchAll(/<(\/?)(div|h1|p|button)\b([^>]*)>/g)]
    .reduce<string[]>((open, [, close, , attrs]) => (close ? open.slice(0, -1) : [...open, attrs!]), []).join(' ');
  assert.match(holding('Skills'), /\bhidden\b/);
  assert.match(holding('x</p>'), /\bhidden\b/);
  assert.doesNotMatch(holding('Add</button>'), /\bhidden\b/);
});

test('MenuSelect as a filter: the pill of a filter row with its arrow, soft when it narrows the list', () => {
  const options = [{ value: 'any', label: 'Anyone' }, { value: 'me', label: 'Me' }];
  const filter = (active?: boolean) => render(<MenuSelect variant="filter" active={active} ariaLabel="Owner" value="me" options={options} onChange={() => {}} />);
  assert.match(filter(true), /<button[^>]*class="deft-pill[^"]*"[^>]*data-active="true"|<button[^>]*data-active="true"[^>]*class="deft-pill/);
  assert.doesNotMatch(filter(), /data-active|style=/);
  assert.match(filter(), /aria-label="Owner: Me"/);
  assert.match(filter(), /<svg[^>]*width="12"/);
  assert.doesNotMatch(filter(), /border-\[|bg-\[/, 'its look is the class alone');
});

test('a toggle that is busy keeps its icon: only other icon buttons swap it for the ring', () => {
  const swaps = RULES.filter((r) => /display: none/.test(r.body)).flatMap((r) => r.selectors).filter((s) => s.startsWith('.deft-icon-button'));
  assert.ok(swaps.length > 0);
  for (const s of swaps) assert.match(s, /:not\(\[aria-pressed\]\)/, s);
  for (const s of RULES.flatMap((r) => r.selectors).filter((x) => /^\.deft-icon-button.*::before/.test(x))) assert.match(s, /:not\(\[aria-pressed\]\)/, s);
});

test('Checkbox: its hidden input stays with its label, so a tick in a scrolling list does not move the page', () => {
  assert.match(render(<Checkbox checked={false} onChange={() => {}} ariaLabel="Done" />), /^<label class="relative /);
});

test('EmptyState: its one next step is the main button', () => {
  const button = render(<EmptyState icon={null} title="No drives" description="Make one." action={{ label: 'New drive', onClick() {} }} />);
  assert.match(button, /<button type="button" class="deft-btn deft-btn-primary">New drive<\/button>/);
  assert.match(render(<EmptyState icon={null} title="a" description="b" action={{ label: 'Open', href: '/x' }} />), /<a href="\/x" class="deft-btn deft-btn-primary">Open<\/a>/);
});
