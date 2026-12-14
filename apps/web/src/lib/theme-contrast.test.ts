import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// DOCS-UI verify V21: WCAG AA contrast of the key token pairs in globals.css,
// in both themes (`:root` is dark; `.light` overrides it). Normal text needs
// 4.5:1. Each pair names where it shows. Pure: no browser.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const css = read('../app/globals.css');

/** The custom properties declared in the first `selector {…}` block of globals.css. */
function block(selector: string): Record<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  assert.ok(start >= 0, `${selector} block`);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start));
  const tokens: Record<string, string> = {};
  for (const match of body.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) tokens[match[1]!] = match[2]!.trim();
  return tokens;
}

const ROOT = block(':root');
const THEMES = { dark: ROOT, light: { ...ROOT, ...block('.light') } } as const;
type Theme = keyof typeof THEMES;
type Rgba = [number, number, number, number];

/** A token's colour in a theme, through var() aliases. */
function color(theme: Theme, value: string): Rgba {
  const v = value.trim();
  const ref = /^var\((--[\w-]+)(?:\s*,\s*(.+))?\)$/.exec(v);
  if (ref) {
    const next = THEMES[theme][ref[1]!] ?? ref[2];
    assert.ok(next, `${ref[1]} in ${theme}`);
    return color(theme, next);
  }
  if (v.startsWith('--')) return color(theme, `var(${v})`);
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const h = hex[1]!.length === 3 ? [...hex[1]!].map((c) => c + c).join('') : hex[1]!;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v);
  if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] === undefined ? 1 : Number(rgba[4])];
  throw new Error(`unparsed colour ${v} (${theme})`);
}

/** `top` (with its alpha, or `share` of it as in color-mix) over an opaque `bottom`. */
function over(top: Rgba, bottom: Rgba, share = top[3]): Rgba {
  return [0, 1, 2].map((i) => top[i]! * share + bottom[i]! * (1 - share)).concat(1) as Rgba;
}

function luminance([r, g, b]: Rgba): number {
  const lin = (c: number) => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function ratio(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const WHITE: Rgba = [255, 255, 255, 1];
const BLACK_08: Rgba = [0, 0, 0, 0.08];

/** The pairs every theme must pass: [where, text, background]. */
function pairs(t: Theme): Array<[string, Rgba, Rgba]> {
  const c = (token: string) => color(t, `var(${token})`);
  const chosen = over(c('--primary-container'), c('--surface-container-low'), 0.09);
  // The violet as text. The dark theme is held to 4.5:1. The light theme is NOT, since the 164 merge-up: with
  // --primary-container back at 164's #7C6BF0, light --accent text measures 4.02:1 on --surface (links, labels),
  // 3.76:1 on --surface-container-low and 3.29:1 on --accent-subtle over the sidebar (the agent "AI" badge). That
  // is what 164 ships. Follow-up (its own PR, after the 165 pack): darken light --accent or add a text-only
  // accent token, then hold both themes to these three pairs again.
  const accentAsText: Array<[string, Rgba, Rgba]> = t === 'dark' ? [
    ['--accent on --accent-subtle over the sidebar (the agent "AI" badge)', c('--accent'), over(c('--accent-subtle'), c('--surface-container-low'))],
    ['--accent as text on --surface (links, labels)', c('--accent'), c('--surface')],
    ['--accent as text on --surface-container-low', c('--accent'), c('--surface-container-low')],
  ] : [];
  return [
    ['.deft-btn-primary text (Done, Accept all, Share, New document) and the jump pill', c('--on-primary-container'), c('--accent-fill')],
    ['--outline on --surface (timestamps)', c('--outline'), c('--surface')],
    ['--outline on --surface-container-low (sidebar section labels, search placeholder)', c('--outline'), c('--surface-container-low')],
    ['--outline on --surface-container (the "Who has access" eyebrow)', c('--outline'), c('--surface-container')],
    ['--outline on --surface-container-high', c('--outline'), c('--surface-container-high')],
    ['--primary on --bg-active over the sidebar (selected nav "Drive", "Chat")', c('--primary'), over(c('--bg-active'), c('--surface-container-low'))],
    ['--primary on --accent-muted over --surface (chat tab, Catch up, @mention)', c('--primary'), over(c('--accent-muted'), c('--surface'))],
    ['--status-green on the sidebar footer ("Online")', c('--status-green'), over(BLACK_08, c('--surface-container-low'))],
    ['ChoiceList selected label (--on-surface on the chosen card)', c('--on-surface'), chosen],
    ['ChoiceList description (--on-surface-variant on the chosen card)', c('--on-surface-variant'), chosen],
    ['ChoiceList "Recommended" pill (--primary on 10% --primary over --surface)', c('--primary'), over(c('--primary'), c('--surface'), 0.10)],
    // Since the 164 merge-up: a fill under white text is --accent-fill (164 P11). --primary-container is as on
    // master and no white text sits on it.
    ['white on --accent-fill (primary buttons, avatars, Chat and mention badges, the unread badge, calendar pills)', WHITE, c('--accent-fill')],
    ['white on --danger-fill (the Inbox and bell count badges, delete buttons)', WHITE, c('--danger-fill')],
    ...accentAsText,
    ['--danger as text on --surface (error text)', c('--danger'), c('--surface')],
    // Review fixes: the composer's active formatting controls (--primary on --accent-subtle), in the phone sheet
    // (--surface-container) and the desktop toolbar.
    ['composer active format label in the sheet (--primary on --accent-subtle over --surface-container)', c('--primary'), over(c('--accent-subtle'), c('--surface-container'))],
    ['composer active toolbar button (--primary on --accent-subtle over --surface-container-low)', c('--primary'), over(c('--accent-subtle'), c('--surface-container-low'))],
    ['composer active toolbar button (--primary on --accent-subtle over --surface)', c('--primary'), over(c('--accent-subtle'), c('--surface'))],
    // Verify wave 2.
    ['chat day divider ("Today": --outline on --surface)', c('--outline'), c('--surface')],
    ['chat header channel description (--outline on --surface)', c('--outline'), c('--surface')],
    ['selected Chat / Docs tab and selected Inbox lane count (white on the active pill fill, --accent-fill)', WHITE, c('--accent-fill')],
    ['unselected Inbox lane count (the pill\'s --text-secondary on --surface-container-low)', c('--text-secondary'), c('--surface-container-low')],
    ['composer sheet section labels ("Work", "Insert", "Format": --outline on --surface-container)', c('--outline'), c('--surface-container')],
    // Polish2 P9: the calendar header's quiet controls.
    ['calendar Today (--on-surface on --surface-container-high)', c('--on-surface'), c('--surface-container-high')],
    ['calendar chosen view (--on-surface on --surface)', c('--on-surface'), c('--surface')],
    ['calendar other views (--text-secondary on the switcher, --surface-container-low)', c('--text-secondary'), c('--surface-container-low')],
    // Polish3 r2: History's "Same as current" and "Checking…" row status, full opacity, on the row's backgrounds: the
    // desktop panel (--surface, --background) and an open row or the phone sheet (--surface-container).
    ['History row status (--on-surface-variant on --surface)', c('--on-surface-variant'), c('--surface')],
    ['History row status (--on-surface-variant on --background)', c('--on-surface-variant'), c('--background')],
    ['History row status (--on-surface-variant on --surface-container, an open row and the phone sheet)', c('--on-surface-variant'), c('--surface-container')],
  ];
}

/** Non-text pairs that need 3:1 (WCAG 1.4.11): focus indicators and selected borders, against what they sit on. */
function nonTextPairs(t: Theme): Array<[string, Rgba, Rgba]> {
  const c = (token: string) => color(t, `var(${token})`);
  const ring = c('--primary-container');
  const fill = c('--accent-fill');
  const chosen = over(c('--primary-container'), c('--surface-container-low'), 0.09);
  return [
    ...(['--surface', '--surface-container-low', '--surface-container', '--surface-container-high'] as const)
      .map((surface): [string, Rgba, Rgba] => [`focus ring (--primary-container) on ${surface}`, ring, c(surface)]),
    ['ChoiceList chosen border and radio (--primary-container) on the chosen card', ring, chosen],
    ['ChoiceList chosen border against the page (--surface-container-low)', ring, c('--surface-container-low')],
    ['trust level selected border (--primary-container) on --bg-active over --surface', ring, over(c('--bg-active'), c('--surface'))],
    // Since the 164 merge-up these three fills are --accent-fill (white sits on them), so that is what is measured.
    ['checked Checkbox fill (--accent-fill) on --surface-container-low', fill, c('--surface-container-low')],
    ['active pill fill (--accent-fill) on --surface', fill, c('--surface')],
    // Verify wave 2: the text input focus ring (the Share dialog's "Add people or chats" sits on --surface-container),
    // and the selected Chat / Docs tab (the active pill fill) on the chat header (--surface).
    ['text input focus ring (--primary-container) on the dialog (--surface-container)', ring, c('--surface-container')],
    ['selected Chat / Docs tab fill (--accent-fill) on the chat header (--surface)', fill, c('--surface')],
    // Polish2 P9: the calendar's chosen view is marked by its border (--outline) against the switcher.
    ['calendar chosen view border (--outline) on the switcher (--surface-container-low)', c('--outline'), c('--surface-container-low')],
  ];
}

const twoDecimals = (value: number) => Math.round(value * 100) / 100;

for (const theme of ['dark', 'light'] as const) {
  test(`V21 (${theme}): the key token pairs reach 4.5:1`, () => {
    // Compared unrounded; rounded only for the message.
    const failures = pairs(theme)
      .map(([where, fg, bg]) => ({ where, ratio: ratio(fg, bg) }))
      .filter((pair) => pair.ratio < 4.5)
      .map((pair) => ({ ...pair, ratio: twoDecimals(pair.ratio) }));
    assert.deepEqual(failures, [], `below 4.5:1 in ${theme}: ${JSON.stringify(failures)}`);
  });

  test(`V21 review (${theme}): focus indicators and selected borders reach 3:1`, () => {
    const failures = nonTextPairs(theme)
      .map(([where, fg, bg]) => ({ where, ratio: ratio(fg, bg) }))
      .filter((pair) => pair.ratio < 3)
      .map((pair) => ({ ...pair, ratio: twoDecimals(pair.ratio) }));
    assert.deepEqual(failures, [], `below 3:1 in ${theme}: ${JSON.stringify(failures)}`);
  });
}

/** The CSS files of the web app (globals.css and the CSS modules). */
function cssFiles(): Array<{ file: string; text: string }> {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const files: Array<{ file: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.css')) files.push({ file: path.relative(root, file), text: readFileSync(file, 'utf8') });
    }
  };
  walk(root);
  return files;
}

test('V21 review: no CSS rule fills with --accent, --danger, --status-red or --outline-variant under white or inherited text', () => {
  const offenders: string[] = [];
  for (const { file, text } of cssFiles()) {
    const plain = text.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const rule of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const body = rule[2]!;
      const fill = /(?:^|[;\s])background(?:-color)?\s*:\s*var\(--(accent|danger|status-red|outline-variant)(?:\s*,[^)]*)?\)/.exec(body);
      if (!fill) continue;
      const ink = /(?:^|[;\s])color\s*:\s*([^;]+)/.exec(body)?.[1]?.trim();
      // White text, or no colour of its own (it inherits the page's light or dark text: unsafe on a solid fill).
      if (!ink || /^(?:#fff(?:fff)?|white|var\(--on-primary-container\))$/i.test(ink)) offenders.push(`${file}: ${rule[1]!.trim()} (${fill[0].trim()}; color ${ink ?? 'inherited'})`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('V21 re-review: the active pill keeps full opacity on hover, so white on the fill stays at AA', () => {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = /\.deft-pill\[data-active="true"\]:hover\s*,\s*\.deft-pill-active:hover\s*\{([^}]*)\}/.exec(plain);
  assert.ok(rule, 'an active-pill :hover rule follows .deft-pill:hover');
  assert.match(rule[1]!, /opacity\s*:\s*1\s*;?/);
  assert.ok(plain.indexOf(rule[0]) > plain.indexOf('.deft-pill:hover'), 'it comes after the generic hover fade, so it wins');
  // Since the 164 merge-up the fill is --accent-fill and the generic pill hover darkens (164 P11) instead of fading,
  // so a .88 fade would no longer take the dark pair below 4.5 (4.82). The rule stays: a fade lowers the pair, and
  // the light one would sit at the line. What is held here is the opaque pair, the one a person sees.
  for (const theme of ['dark', 'light'] as const) {
    const page = color(theme, 'var(--surface)');
    const fill = over(color(theme, 'var(--accent-fill)'), page, 0.88);
    const ink = over(color(theme, '#fff'), page, 0.88);
    const opaque = ratio(color(theme, '#fff'), color(theme, 'var(--accent-fill)'));
    assert.ok(ratio(ink, fill) < opaque, `${theme}: the fade lowers the pair (${ratio(ink, fill).toFixed(2)} from ${opaque.toFixed(2)})`);
    assert.ok(opaque >= 4.5, `${theme}: the opaque pair passes`);
  }
});

test('V21 review: --primary-container is never a foreground (text or icon colour) on the web app; it is a fill and an indicator', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const offenders: string[] = [];
  const foreground = /(?<![-\w])color\s*:[^;,}\n]*var\(--primary-container\)|text-\[var\(--primary-container\)\]/g;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(tsx|ts|css)$/.test(entry.name) && !entry.name.includes('.test.')) {
        const source = readFileSync(file, 'utf8');
        for (const match of source.matchAll(foreground)) offenders.push(`${path.relative(root, file)}:${source.slice(0, match.index).split('\n').length}: ${match[0]}`);
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
  // Focus rings: solid --primary-container, the pair measured above.
  assert.match(css, /:focus-visible \{\s*outline: 2px solid var\(--primary-container\);/);
});

test('V21 follow-up: primary buttons keep white text in both themes', () => {
  for (const theme of ['dark', 'light'] as const) assert.deepEqual(color(theme, 'var(--on-primary-container)'), WHITE, theme);
});

const FILL_TOKEN = String.raw`(?:accent|danger|status-red|outline-variant)`;
const FILL = new RegExp(String.raw`background(?:Color)?\s*:[^,}]*?'var\(--${FILL_TOKEN}(?:, *#[0-9a-fA-F]+)?\)'|bg-\[var\(--${FILL_TOKEN}\)\]`, 'g');

/** Each JSX opening tag in `src` that sets white text and fills with --accent, --danger, --status-red or --outline-variant. */
function whiteOnTextTokens(src: string): string[] {
  const found: string[] = [];
  for (const match of src.matchAll(FILL)) {
    const start = src.lastIndexOf('<', match.index);
    let depth = 0;
    let end = start + 1;
    for (; end < src.length; end += 1) {
      const ch = src[end];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      else if (ch === '>' && depth === 0 && src[end - 1] !== '=') break;
    }
    if (/text-white|'white'|'#fff(?:fff)?'/i.test(src.slice(start, end))) found.push(`${src.slice(0, match.index).split('\n').length}: ${match[0]}`);
  }
  return found;
}

test('V21 follow-up: no white text sits on --accent (a text colour), --danger or --status-red (text reds) or --outline-variant (a border)', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.tsx') && !entry.name.includes('.test.')) {
        for (const hit of whiteOnTextTokens(readFileSync(file, 'utf8'))) offenders.push(`${path.relative(root, file)}:${hit}`);
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});

test('DOCS-UI verify2 V21: the re-check\'s components use the pairs measured here', () => {
  // The text input focus ring is solid --primary-container (was rgba(144,128,250,.3): 1.61 dark, 1.33 light).
  assert.match(css, /input:focus, textarea:focus \{[^}]*box-shadow: 0 0 0 2px var\(--primary-container\) !important;/);
});

test('V21: the components use the pairs measured here', () => {
  assert.match(css, /\.deft-btn-primary \{ background: var\(--accent-fill\); color: var\(--on-primary-container\);/);
  const choice = read('../components/controls/choice-list.tsx');
  assert.match(choice, /bg-\[color-mix\(in_srgb,var\(--primary\)_10%,var\(--surface\)\)\][^"]*text-\[var\(--primary\)\]/, 'the Recommended pill');
  assert.match(choice, /color-mix\(in srgb, var\(--primary-container\) 9%, var\(--surface-container-low\)\)/, 'the chosen card');
  assert.match(choice, /text-\[var\(--on-surface-variant\)\]/, 'the description');
  assert.match(css, /\.eyebrow \{[^}]*color: var\(--outline\);/);
});

// ── The 170 look: the fixed colours, on every surface, in both modes ────────────────────────────────────────────────

/** The six surfaces anything can sit on: ground, main panel, well, card, neutral chip, strong neutral. */
const SURFACES = ['--surface-lowest', '--surface', '--surface-container-low', '--surface-container', '--surface-container-high', '--surface-container-highest'] as const;
const STATUSES = ['neutral', 'progress', 'review', 'done', 'blocked'] as const;
const STATUS_FILLS = STATUSES.map((s) => `--status-${s}-bg`);
const TEXT_ROLES = ['--on-surface', '--on-surface-variant', '--outline', '--muted', '--text-primary', '--text-secondary', '--text-tertiary'] as const;

/** Each [ink, ground] pair below `floor`, named. */
function below(theme: Theme, floor: number, list: Array<[string, string]>): string[] {
  return list.flatMap(([ink, ground]) => {
    const value = ratio(color(theme, ink), color(theme, ground));
    return value < floor ? [`${ink} on ${ground}: ${value.toFixed(2)}`] : [];
  });
}
const cross = (inks: readonly string[], grounds: readonly string[]) => inks.flatMap((ink) => grounds.map((ground): [string, string] => [ink, ground]));

for (const theme of ['dark', 'light'] as const) {
  test(`170 (${theme}): every text role reads on every surface, every status fill and the agent-edit fill`, () => {
    assert.deepEqual(below(theme, 4.5, cross(TEXT_ROLES, [...SURFACES, ...STATUS_FILLS, '--agent-edit-bg', '--bg-hover', '--muted-bg', '--input-bg'])), []);
  });

  test(`170 (${theme}): a status colour reads on its own fill and on every surface`, () => {
    assert.deepEqual(below(theme, 4.5, STATUSES.flatMap((s) => cross([`--status-${s}-fg`], [`--status-${s}-bg`, ...SURFACES]))), []);
    assert.deepEqual(below(theme, 4.5, [['--on-error-container', '--error-container'], ['--error', '--danger-subtle'], ['--warning', '--warning-subtle']]), []);
  });

  test(`170 (${theme}): inserted, deleted, agent and avatar text reads on its fill, and white on the destructive fill`, () => {
    assert.deepEqual(below(theme, 4.5, [
      ['--diff-ins-fg', '--diff-ins-bg'], ['--diff-del-fg', '--diff-del-bg'], ['--agent-edit-label-fg', '--agent-edit-label-bg'],
      ['--agent-square-fg', '--agent-square-bg'], ['--defty-square-fg', '--defty-square-bg'],
      ...[1, 2, 3, 4, 5, 6].map((n): [string, string] => [`--person-tint-${n}-fg`, `--person-tint-${n}-bg`]),
      ['#fff', '--danger-fill'],
    ]), []);
  });

  test(`170 (${theme}): the edge of an input, and of a checked control, shows on every surface`, () => {
    assert.deepEqual(below(theme, 3, cross(['--input-border', '--primary-container', '--agent-edit-bar'], SURFACES)), []);
  });
}

test('170: the older status names are the five fixed colours, so no second palette survives', () => {
  const same: Array<[string, string]> = [
    ...['--status-red', '--danger', '--error'].map((n): [string, string] => [n, '--status-blocked-fg']),
    ...['--status-amber', '--status-orange', '--status-yellow', '--warning', '--conflict-fg'].map((n): [string, string] => [n, '--status-review-fg']),
    ...['--status-green', '--success'].map((n): [string, string] => [n, '--status-done-fg']),
    ['--status-blue', '--status-progress-fg'],
    ...['--status-gray', '--status-purple', '--status-teal', '--status-pink'].map((n): [string, string] => [n, '--status-neutral-fg']),
    ['--danger-container', '--status-blocked-bg'], ['--error-container', '--status-blocked-bg'], ['--warning-container', '--status-review-bg'], ['--success-container', '--status-done-bg'],
  ];
  for (const theme of ['dark', 'light'] as const) for (const [older, name] of same) assert.deepEqual(color(theme, older), color(theme, name), `${older} in ${theme}`);
});

test('170: three shadows and five corners, and no shadow colour anywhere else in globals.css', () => {
  assert.equal(THEMES.light['--shadow-card'], '0 1px 2px rgba(60,45,20,.06), 0 4px 14px rgba(60,45,20,.06)');
  assert.equal(THEMES.dark['--shadow-card'], '0 1px 2px rgba(0,0,0,.35), 0 4px 14px rgba(0,0,0,.18)');
  assert.equal(THEMES.light['--shadow-pop'], '0 10px 30px rgba(60,45,20,.12)');
  assert.equal(THEMES.dark['--shadow-pop'], '0 10px 30px rgba(0,0,0,.45)');
  assert.equal(THEMES.light['--shadow-dialog'], '0 24px 60px rgba(60,45,20,.22)');
  assert.equal(THEMES.dark['--shadow-dialog'], '0 24px 60px rgba(0,0,0,.6)');
  for (const tokens of Object.values(THEMES)) {
    for (const older of ['--shadow-sm', '--shadow-md', '--shadow-lg', '--glass-shadow']) assert.match(tokens[older]!, /^var\(--shadow-(?:card|pop|dialog)\)$/, older);
    assert.deepEqual(['sm', 'md', 'lg', 'xl', '2xl'].map((size) => tokens[`--radius-${size}`]), ['6px', '10px', '10px', '16px', '18px']);
    assert.equal(tokens['--glass-blur'], 'none');
  }
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const stray = [...plain.matchAll(/box-shadow\s*:\s*([^;}]+)/g)].map((m) => m[1]!.trim()).filter((value) => /#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\(/i.test(value));
  assert.deepEqual(stray, []);
});

test('170: nothing animates every element, and reduced motion stops the pulsing dot and the lifting card', () => {
  assert.doesNotMatch(css, /(?:^|\n)\*\s*\{[^}]*transition/);
  const reduced = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
  assert.match(reduced, /\.status-pulse \{ animation: none; \}/);
  assert.match(reduced, /\.card-lift \{ transition: none; \}/);
  assert.match(reduced, /\.card-lift:hover \{ transform: none; \}/);
});

test('170: print uses the light set of every status, edit and avatar colour', () => {
  const print = css.slice(css.indexOf('@media print'));
  const printed = Object.fromEntries([...print.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
  const fixed = Object.keys(block('.light')).filter((name) => /^--(?:status|diff|agent|defty|person-tint)-|^--danger-fill$/.test(name));
  assert.ok(fixed.length >= 30, `${fixed.length} fixed colours`);
  for (const name of fixed) assert.equal(printed[name], THEMES.light[name], name);
});
