import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { HIGHLIGHTS } from '@deft/shared';
import { customTones, keptForm } from './custom-highlight';
import {
  applyThemeClass, currentMode, currentTheme, DEFAULT_MODE, HIGHLIGHT_STORAGE_KEY, isPublicPath, PUBLIC_PATHS,
  resolveTheme, storedHighlight, storedMode, THEME_FIRST_PAINT_SCRIPT, THEME_FIRST_PAINT_SCRIPT_CSP_SOURCE,
  THEME_FIRST_PAINT_SCRIPT_SHA256, THEME_STORAGE_KEY,
} from './theme-first-paint';

const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

/** The classes and attributes on a stand-in <html>, with the calls the script and the provider make. */
function root(classes: string[] = []) {
  const set = new Set(classes);
  const attributes = new Map<string, string>();
  const variables = new Map<string, string>();
  return {
    variables: () => Object.fromEntries(variables),
    style: { setProperty: (name: string, value: string) => { variables.set(name, String(value)); } },
    classes: () => [...set].sort(),
    attributes: () => Object.fromEntries(attributes),
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => { attributes.set(name, String(value)); },
    removeAttribute: (name: string) => { attributes.delete(name); },
    classList: {
      contains: (name: string) => set.has(name),
      add: (...names: string[]) => { for (const name of names) set.add(name); },
      remove: (...names: string[]) => { for (const name of names) set.delete(name); },
      toggle: (name: string, force?: boolean) => {
        const on = force ?? !set.has(name);
        if (on) set.add(name); else set.delete(name);
        return on;
      },
    },
  };
}

const storageWith = (entries: Record<string, string>) => ({ getItem: (key: string) => (Object.hasOwn(entries, key) ? entries[key]! : null) });
const storageThatThrows = { getItem: () => { throw new DOMException('The operation is insecure.', 'SecurityError'); } };
const device = (dark: boolean) => (query: string) => ({ matches: query === '(prefers-color-scheme: dark)' ? dark : !dark });

type Case = { mode?: string; accent?: string; signedIn?: boolean; path?: string; dark?: boolean };

/** Runs the script the way a browser does while parsing <head>: with these globals and nothing else. */
function runScript(globals: Record<string, unknown>, classes: string[] = []) {
  const html = root(classes);
  // Property descriptors, not a spread: a spread would read a getter once here and drop one that is not enumerable.
  const sandbox = Object.defineProperties({ document: { documentElement: html } }, Object.getOwnPropertyDescriptors(globals));
  vm.runInNewContext(THEME_FIRST_PAINT_SCRIPT, sandbox);
  const variables = html.variables();
  return { classes: html.classes(), attributes: html.attributes(), ...(Object.keys(variables).length > 0 && { variables }) };
}

function paint({ mode, accent, signedIn = false, path = '/chat', dark = false }: Case) {
  const entries: Record<string, string> = {};
  if (mode !== undefined) entries[THEME_STORAGE_KEY] = mode;
  if (accent !== undefined) entries[HIGHLIGHT_STORAGE_KEY] = accent;
  if (signedIn) entries['deft-refresh-token'] = 'a-token';
  return runScript({ localStorage: storageWith(entries), matchMedia: device(dark), location: { pathname: path } });
}

test('the default mode follows the device', () => {
  assert.equal(DEFAULT_MODE, 'system');
});

test('an explicit mode wins over the device, and a signed-in person gets their highlight', () => {
  assert.deepEqual(paint({ mode: 'light', dark: true, accent: 'moss', signedIn: true }),
    { classes: ['light'], attributes: { 'data-mode': 'light', 'data-accent': 'moss' } });
  assert.deepEqual(paint({ mode: 'dark', dark: false, accent: 'blue', signedIn: true }),
    { classes: ['dark'], attributes: { 'data-mode': 'dark', 'data-accent': 'blue' } });
});

test('every highlight a person can pick is painted for a signed-in person', () => {
  for (const accent of HIGHLIGHTS) {
    assert.equal(paint({ mode: 'light', accent, signedIn: true }).attributes['data-accent'], accent, accent);
  }
});

test('a colour of one\'s own is painted with all its values, in light, dark and match system', () => {
  const variables = customTones('#DC4D21');
  for (const [mode, dark, theme] of [['light', true, 'light'], ['dark', false, 'dark'], ['system', true, 'dark'], ['system', false, 'light']] as const) {
    assert.deepEqual(paint({ mode, dark, accent: keptForm('#DC4D21'), signedIn: true }),
      { classes: [theme], attributes: { 'data-mode': mode, 'data-accent': '#DC4D21' }, variables }, `${mode} ${dark}`);
  }
});

test('public pages and signed-out browsers are always violet', () => {
  for (const path of PUBLIC_PATHS) {
    assert.deepEqual(paint({ mode: 'light', accent: 'moss', signedIn: true, path }),
      { classes: ['light'], attributes: { 'data-mode': 'light' } }, path);
  }
  assert.deepEqual(paint({ mode: 'light', accent: 'moss', signedIn: true, path: '/invite/abc123' }).attributes, { 'data-mode': 'light' });
  assert.deepEqual(paint({ mode: 'light', accent: 'moss', signedIn: false }),
    { classes: ['light'], attributes: { 'data-mode': 'light' } });
  for (const own of [{ signedIn: true, path: '/login' }, { signedIn: true, path: '/invite/abc123' }, { signedIn: false }]) {
    assert.deepEqual(paint({ mode: 'light', accent: keptForm('#DC4D21'), ...own }), { classes: ['light'], attributes: { 'data-mode': 'light' } });
  }
});

test('a public page is matched on the whole first part of the address', () => {
  for (const path of ['/setup-guide', '/logins', '/licenses', '/welcome-back', '/', '/chat/login', '/settings/setup']) {
    assert.equal(isPublicPath(path), false, path);
    assert.equal(paint({ mode: 'light', accent: 'moss', signedIn: true, path }).attributes['data-accent'], 'moss', path);
  }
  for (const path of ['/login', '/login/', '/oauth/authorize', '/reset-password']) assert.equal(isPublicPath(path), true, path);
  assert.deepEqual([...PUBLIC_PATHS], ['/login', '/signup', '/invite', '/forgot-password', '/reset-password', '/confirm-email', '/stop-emails', '/setup',
    '/setup-ai', '/two-step-setup', '/welcome', '/license', '/oauth']);
});

test('the AI set-up step is painted violet, also for a signed-in person with another highlight', () => {
  assert.deepEqual(paint({ mode: 'light', accent: 'teal', signedIn: true, path: '/setup-ai' }),
    { classes: ['light'], attributes: { 'data-mode': 'light' } });
});

test('match system resolves to what the device prefers', () => {
  assert.deepEqual(paint({ mode: 'system', dark: true, signedIn: true }), { classes: ['dark'], attributes: { 'data-mode': 'system' } });
  assert.deepEqual(paint({ mode: 'system', dark: false, signedIn: true }), { classes: ['light'], attributes: { 'data-mode': 'system' } });
});

test('with nothing stored, the default mode is resolved', () => {
  for (const signedIn of [true, false]) {
    for (const dark of [true, false]) {
      assert.deepEqual(paint({ signedIn, dark }),
        { classes: [resolveTheme(DEFAULT_MODE, dark)], attributes: { 'data-mode': DEFAULT_MODE } }, `${signedIn} ${dark}`);
    }
  }
});

test('when the device cannot be asked, match system is dark', () => {
  const localStorage = storageWith({ [THEME_STORAGE_KEY]: 'system' });
  const location = { pathname: '/chat' };
  assert.deepEqual(runScript({ localStorage, location }).classes, ['dark'], 'no matchMedia');
  assert.deepEqual(runScript({ localStorage, location, matchMedia: () => { throw new Error('nope'); } }).classes, ['dark'], 'matchMedia throws');
});

test('storage that cannot be read gives the default mode and no highlight', () => {
  for (const dark of [true, false]) {
    const expected = { classes: [resolveTheme(DEFAULT_MODE, dark)], attributes: { 'data-mode': DEFAULT_MODE } };
    const globals = { matchMedia: device(dark), location: { pathname: '/chat' } };
    assert.deepEqual(runScript({ ...globals, localStorage: storageThatThrows }), expected, 'getItem throws');
    // Storage blocked for the site: reading the global itself throws.
    let reads = 0;
    const blocked = Object.defineProperties({ ...globals }, {
      localStorage: { get() { reads += 1; throw new DOMException('denied', 'SecurityError'); } },
    });
    assert.deepEqual(runScript(blocked), expected, 'reading localStorage throws');
    assert.equal(reads, 1, 'the script did read the global that throws');
    assert.deepEqual(runScript(globals), expected, 'no localStorage at all');
  }
});

test('a value that is not a highlight or a mode never reaches <html>', () => {
  const kept = keptForm('#DC4D21');
  for (const accent of ['clay', '"><script>', '__proto__', '', 'Moss', 'moss blue', 'constructor', 'moss\n',
    // A colour of one's own only in the exact form it is kept in: the HEX and its ten values.
    '#DC4D21', '#dc4d21', '#FFF', '#GGGGGG', 'red', kept.toLowerCase(), ` ${kept}`, `${kept} `, `${kept}\n`, `${kept} #000000`, `${kept};`,
    kept.slice(0, -8), kept.replaceAll(' ', '  '), kept.replaceAll(' ', '\n'), `moss ${kept}`, kept.replace(/#\w+$/, 'url(//x.y/z)'),
    kept.replace(/#\w+$/, 'var(--a)'), kept.replace(/ #\w+/, ' #000000;background:url(//x.y/z)'), kept.replace(/^#\w+/, 'expression(1)'),
    `${kept}"><img src=x onerror=alert(1)>`, kept.repeat(500)]) {
    assert.deepEqual(paint({ mode: 'light', accent, signedIn: true }),
      { classes: ['light'], attributes: { 'data-mode': 'light' } }, JSON.stringify(accent));
  }
  for (const mode of ['', 'Light', 'light dark', '__proto__', '"><script>']) {
    assert.deepEqual(paint({ mode, dark: true }).attributes, { 'data-mode': DEFAULT_MODE }, JSON.stringify(mode));
  }
});

test('the script leaves exactly one of the two classes, and no other class is touched', () => {
  const globals = (mode: string) => ({ localStorage: storageWith({ [THEME_STORAGE_KEY]: mode }), matchMedia: device(true) });
  assert.deepEqual(runScript(globals('light'), ['dark', 'other']).classes, ['light', 'other']);
  assert.deepEqual(runScript(globals('dark'), ['light', 'dark']).classes, ['dark']);
});

test('the script is a constant with a pinned hash: dropping \'unsafe-inline\' later is one source added to script-src', () => {
  const hash = createHash('sha256').update(THEME_FIRST_PAINT_SCRIPT, 'utf8').digest('base64');
  assert.equal(THEME_FIRST_PAINT_SCRIPT_SHA256, hash,
    `the script changed: set THEME_FIRST_PAINT_SCRIPT_SHA256 to ${hash}, and the same value wherever the page policy lists it`);
  assert.equal(THEME_FIRST_PAINT_SCRIPT_CSP_SOURCE, `'sha256-${hash}'`);
  // What is hashed is what is served: the layout hands the constant over as it is, once, in <head>.
  const layout = source('../app/layout.tsx');
  assert.equal(layout.split('dangerouslySetInnerHTML={{ __html: THEME_FIRST_PAINT_SCRIPT }}').length - 1, 1, 'the layout serves the constant, once');
  assert.ok(layout.indexOf('__html: THEME_FIRST_PAINT_SCRIPT') < layout.indexOf('</head>'), 'inside <head>');
  assert.ok(layout.indexOf('<head>') < layout.indexOf('__html: THEME_FIRST_PAINT_SCRIPT'), 'inside <head>');
  // No character that HTML would end the script on or that would need escaping inside a <script>.
  for (const char of [60, 62, 38, 10, 13, 0x2028, 0x2029]) assert.ok(!THEME_FIRST_PAINT_SCRIPT.includes(String.fromCharCode(char)), `character ${char}`);
  // Today the page policy allows inline scripts, and the hash is not in it: a hash in script-src makes a browser
  // ignore 'unsafe-inline', which would block Next's own inline scripts. If this fails, the policy changed: list
  // THEME_FIRST_PAINT_SCRIPT_CSP_SOURCE in script-src and update this test.
  const scriptSrc = source('../../next.config.ts').split('\n').find((line) => line.includes('"script-src \'self\' \'unsafe-inline\''));
  assert.ok(scriptSrc, 'the page policy still allows inline scripts');
  assert.ok(!source('../../next.config.ts').includes(hash), 'and does not list the hash yet');
});

test('the provider starts from what the script set; with nothing set, from the stored choice, then the default', () => {
  assert.equal(currentTheme(root(['light']), storageWith({ [THEME_STORAGE_KEY]: 'dark' }), true), 'light', 'the class wins: it is what is on screen');
  assert.equal(currentTheme(root(['dark']), storageWith({ [THEME_STORAGE_KEY]: 'light' }), false), 'dark');
  assert.equal(currentTheme(root(), storageWith({ [THEME_STORAGE_KEY]: 'light' }), true), 'light', 'no class: the stored choice');
  assert.equal(currentTheme(root(['other']), storageWith({}), false), 'light', 'nothing stored: the device');
  assert.equal(currentTheme(root(), storageThatThrows, true), 'dark');

  const painted = root();
  painted.setAttribute('data-mode', 'system');
  assert.equal(currentMode(painted, storageWith({ [THEME_STORAGE_KEY]: 'light' })), 'system', 'the attribute wins');
  assert.equal(currentMode(root(), storageWith({ [THEME_STORAGE_KEY]: 'light' })), 'light');
  assert.equal(currentMode(root(), storageWith({})), DEFAULT_MODE);
});

test('stored choices are read only when they are known, and never throw', () => {
  for (const mode of ['light', 'dark', 'system']) assert.equal(storedMode(storageWith({ [THEME_STORAGE_KEY]: mode })), mode);
  for (const value of ['', 'auto', 'LIGHT']) assert.equal(storedMode(storageWith({ [THEME_STORAGE_KEY]: value })), null);
  for (const accent of HIGHLIGHTS) assert.equal(storedHighlight(storageWith({ [HIGHLIGHT_STORAGE_KEY]: accent })), accent);
  assert.equal(storedHighlight(storageWith({ [HIGHLIGHT_STORAGE_KEY]: keptForm('#DC4D21') })), '#DC4D21');
  for (const value of ['', 'clay', 'toString', '#DC4D21', `${keptForm('#DC4D21')} `, keptForm('#DC4D21').toLowerCase()]) assert.equal(storedHighlight(storageWith({ [HIGHLIGHT_STORAGE_KEY]: value })), null);
  for (const read of [storedMode, storedHighlight]) {
    assert.equal(read(storageWith({})), null);
    assert.equal(read(storageThatThrows), null);
    assert.equal(read(undefined), null, 'no storage here (the server, a test)');
  }
});

test('match system is the only mode the device decides', () => {
  for (const prefersDark of [true, false]) {
    assert.equal(resolveTheme('light', prefersDark), 'light');
    assert.equal(resolveTheme('dark', prefersDark), 'dark');
  }
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('system', false), 'light');
});

test('applying a theme leaves exactly that class of the two', () => {
  const html = root(['dark', 'other']);
  applyThemeClass(html, 'light');
  assert.deepEqual(html.classes(), ['light', 'other']);
  applyThemeClass(html, 'dark');
  assert.deepEqual(html.classes(), ['dark', 'other']);
  applyThemeClass(html, 'dark');
  assert.deepEqual(html.classes(), ['dark', 'other']);
});

test('the script and the provider agree on the keys, the names and what counts as a mode', () => {
  for (const key of [THEME_STORAGE_KEY, HIGHLIGHT_STORAGE_KEY]) {
    assert.ok(THEME_FIRST_PAINT_SCRIPT.includes(`localStorage.getItem('${key}')`), key);
  }
  for (const stored of ['light', 'dark', 'system', 'auto', undefined]) {
    for (const dark of [true, false]) {
      const byScript = paint({ mode: stored, dark });
      const entries = storageWith(stored === undefined ? {} : { [THEME_STORAGE_KEY]: stored });
      assert.deepEqual(byScript.classes, [currentTheme(root(), entries, dark)], `${stored} ${dark}`);
      assert.equal(byScript.attributes['data-mode'], currentMode(root(), entries), `${stored}`);
    }
  }
});

test('the check of the production build looks at every highlight, and at one colour of a person\'s own as it is kept', () => {
  const check = source('../../../../scripts/theme-first-paint-check.mjs');
  assert.ok(check.includes(`const HIGHLIGHTS = [${HIGHLIGHTS.map((name) => `'${name}'`).join(', ')}];`));
  assert.ok(check.includes(`const OWN = '${keptForm('#DC4D21')}';`));
});
