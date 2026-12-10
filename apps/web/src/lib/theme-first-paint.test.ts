import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  applyThemeClass, currentTheme, DEFAULT_THEME, storedTheme, THEME_FIRST_PAINT_SCRIPT, THEME_FIRST_PAINT_SCRIPT_CSP_SOURCE,
  THEME_FIRST_PAINT_SCRIPT_SHA256, THEME_STORAGE_KEY,
} from './theme-first-paint';

const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

/** The classes on a stand-in <html>, with the two calls the script and the provider make. */
function root(classes: string[] = []) {
  const set = new Set(classes);
  return {
    classes: () => [...set].sort(),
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

const storageHolding = (value: string | null) => ({ getItem: (key: string) => (key === THEME_STORAGE_KEY ? value : null) });
const storageThatThrows = { getItem: () => { throw new DOMException('The operation is insecure.', 'SecurityError'); } };

/** Runs the script the way a browser does while parsing <head>: with these globals and nothing else. */
function runScript(globals: Record<string, unknown>, classes: string[] = []) {
  const html = root(classes);
  // Property descriptors, not a spread: a spread would read a getter once here and drop one that is not enumerable.
  const sandbox = Object.defineProperties({ document: { documentElement: html } }, Object.getOwnPropertyDescriptors(globals));
  vm.runInNewContext(THEME_FIRST_PAINT_SCRIPT, sandbox);
  return html.classes();
}

test('the script puts the stored theme on <html>: light when light is stored, dark when dark is', () => {
  assert.deepEqual(runScript({ localStorage: storageHolding('light') }), ['light']);
  assert.deepEqual(runScript({ localStorage: storageHolding('dark') }), ['dark']);
});

test('with nothing stored, a value that is not a theme, or storage that throws, the script sets dark', () => {
  assert.deepEqual(runScript({ localStorage: storageHolding(null) }), ['dark'], 'nothing stored');
  for (const value of ['', 'Light', 'system', 'light dark', '__proto__', '"><script>']) {
    assert.deepEqual(runScript({ localStorage: storageHolding(value) }), ['dark'], `stored ${JSON.stringify(value)}`);
  }
  assert.deepEqual(runScript({ localStorage: storageThatThrows }), ['dark'], 'getItem throws');
  // Storage blocked for the site: reading the global itself throws.
  let reads = 0;
  const blocked = Object.defineProperty({}, 'localStorage', { get() { reads += 1; throw new DOMException('denied', 'SecurityError'); } });
  assert.deepEqual(runScript(blocked), ['dark'], 'reading localStorage throws');
  assert.equal(reads, 1, 'the script did read the global that throws');
  assert.deepEqual(runScript({}), ['dark'], 'no localStorage at all');
});

test('the script leaves exactly one of the two classes, and no other class is touched', () => {
  assert.deepEqual(runScript({ localStorage: storageHolding('light') }, ['dark', 'other']), ['light', 'other']);
  assert.deepEqual(runScript({ localStorage: storageHolding(null) }, ['light', 'dark']), ['dark']);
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

test('the provider starts from the class the script set; with no class, from the stored choice, then dark', () => {
  assert.equal(currentTheme(root(['light']), storageHolding('dark')), 'light', 'the class wins: it is what is on screen');
  assert.equal(currentTheme(root(['dark']), storageHolding('light')), 'dark');
  assert.equal(currentTheme(root(), storageHolding('light')), 'light', 'no class: the stored choice');
  assert.equal(currentTheme(root(['other']), storageHolding(null)), DEFAULT_THEME);
  assert.equal(currentTheme(root(), storageThatThrows), DEFAULT_THEME);
  assert.equal(DEFAULT_THEME, 'dark');
});

test('the stored choice is read only when it is a theme, and never throws', () => {
  assert.equal(storedTheme(storageHolding('light')), 'light');
  assert.equal(storedTheme(storageHolding('dark')), 'dark');
  for (const value of [null, '', 'system', 'LIGHT']) assert.equal(storedTheme(storageHolding(value)), null);
  assert.equal(storedTheme(storageThatThrows), null);
  assert.equal(storedTheme(undefined), null, 'no storage here (the server, a test)');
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

test('the script and the provider agree on the key and on what counts as a theme', () => {
  assert.ok(THEME_FIRST_PAINT_SCRIPT.includes(`localStorage.getItem('${THEME_STORAGE_KEY}')`));
  for (const stored of ['light', 'dark', null, 'system']) {
    const byScript = runScript({ localStorage: storageHolding(stored) });
    assert.deepEqual(byScript, [currentTheme(root(), storageHolding(stored))], `stored ${JSON.stringify(stored)}`);
  }
});
