import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_HIGHLIGHT, HIGHLIGHTS, isHighlight, isThemeMode } from '@deft/shared';
import { BrandSlash } from '@/components/brand/brand-slash';

const css = readFileSync(fileURLToPath(new URL('../app/globals.css', import.meta.url)), 'utf8');

/** The custom properties declared in the first `selector {…}` block of globals.css. */
function block(selector: string): Record<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  assert.ok(start >= 0, `${selector} block`);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

const ROOT = block(':root');
const THEMES = { dark: ROOT, light: { ...ROOT, ...block('.light') } };

const NAMES = [
  ...['fill', 'fill-hover', 'soft', 'text', 'ring'].map((n) => `--hl-${n}`),
  ...['neutral', 'progress', 'review', 'done', 'blocked'].flatMap((n) => [`--status-${n}-fg`, `--status-${n}-bg`]),
  '--agent-square-bg', '--agent-square-fg', '--defty-square-bg', '--defty-square-fg',
  ...[1, 2, 3, 4, 5, 6].flatMap((n) => [`--person-tint-${n}-bg`, `--person-tint-${n}-fg`]),
  '--shadow-card', '--shadow-pop', '--shadow-dialog',
];

for (const [theme, tokens] of Object.entries(THEMES) as Array<[string, Record<string, string>]>) {
  test(`every new name has a value in ${theme}, with no name left dangling`, () => {
    for (const name of NAMES) {
      let value = tokens[name];
      for (let hops = 0; value?.startsWith('var('); hops += 1) {
        assert.ok(hops < 10, `${name} never reaches a value`);
        const next = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
        assert.ok(next, `${name}: ${value}`);
        value = tokens[next];
      }
      assert.ok(value, `${name} in ${theme}`);
    }
  });
}

test('the brand slash is one decorative drawing in the current text colour', () => {
  const html = renderToStaticMarkup(createElement(BrandSlash, { className: 'size-4' }));
  assert.equal(html.match(/<svg/g)?.length, 1);
  assert.match(html, /^<svg[^>]*aria-hidden="true"/);
  assert.match(html, /fill="currentColor"/);
  assert.match(html, /class="size-4"/);
  assert.doesNotMatch(html, /<text|<title|role=/);
});

test('highlights and modes accept only their own names', () => {
  assert.deepEqual([...HIGHLIGHTS], ['rose', 'orange', 'gold', 'moss', 'jade', 'teal', 'sky', 'blue', 'violet', 'plum', 'graphite']);
  assert.equal(DEFAULT_HIGHLIGHT, 'violet');
  for (const name of HIGHLIGHTS) assert.equal(isHighlight(name), true);
  // Or a colour of one's own: # and six hex digits, in capitals.
  for (const own of ['#DC4D21', '#000000', '#FFFFFF', '#0A9F4C']) assert.equal(isHighlight(own), true, own);
  for (const bad of ['clay', 'Violet', '', 'toString', null, undefined, 0, ['violet'], ['#DC4D21'], '#dc4d21', '#FFF', '#GGGGGG', '#DC4D21FF', 'DC4D21', 'red',
    'url(#DC4D21)', '#DC4D21;', ' #DC4D21', '#DC4D21 ', '#DC4D21\n', '#DC4D21 #DC4D21']) assert.equal(isHighlight(bad), false, String(bad));
  for (const mode of ['light', 'dark', 'system']) assert.equal(isThemeMode(mode), true);
  for (const bad of ['auto', 'Light', '', null, undefined, 1, ['dark']]) assert.equal(isThemeMode(bad), false);
});
