import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HIGHLIGHT, type Highlight } from '@deft/shared';

// The colours of globals.css as a browser resolves them, for the contrast tests. Pure: no browser.
export const css = readFileSync(fileURLToPath(new URL('../app/globals.css', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

export type Tokens = Record<string, string>;
export type Theme = 'dark' | 'light';
export type Rgba = [number, number, number, number];

/** The custom properties declared in the first `selector {…}` block of globals.css. */
export function block(selector: string): Tokens {
  const start = css.indexOf(`\n${selector} {`);
  assert.ok(start >= 0, `${selector} block`);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start));
  const tokens: Tokens = {};
  for (const match of body.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) tokens[match[1]!] = match[2]!.trim();
  return tokens;
}

/** Every token on <html> in a theme with a highlight, in the order the browser applies the blocks. */
export function tokensFor(theme: Theme, highlight: Highlight = DEFAULT_HIGHLIGHT): Tokens {
  const picked = highlight === DEFAULT_HIGHLIGHT ? null : `[data-accent="${highlight}"]`;
  return {
    ...block(':root'),
    ...(theme === 'light' ? block('.light') : {}),
    ...(picked ? block(`:root${picked}`) : {}),
    ...(picked && theme === 'light' ? block(`.light${picked}`) : {}),
  };
}

/** A token or a colour value, through var() aliases. */
export function resolve(tokens: Tokens, value: string): Rgba {
  const v = value.trim();
  const ref = /^var\((--[\w-]+)(?:\s*,\s*(.+))?\)$/.exec(v);
  if (ref) {
    const next = tokens[ref[1]!] ?? ref[2];
    assert.ok(next, ref[1]);
    return resolve(tokens, next);
  }
  if (v === 'transparent') return [0, 0, 0, 0];
  if (v.startsWith('--')) return resolve(tokens, `var(${v})`);
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const h = hex[1]!.length === 3 ? [...hex[1]!].map((c) => c + c).join('') : hex[1]!;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v);
  if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] === undefined ? 1 : Number(rgba[4])];
  throw new Error(`unparsed colour ${v}`);
}

/** The names a token passes through until it reaches a value. */
export function chain(tokens: Tokens, name: string): string[] {
  const seen = [name];
  for (let next = /^var\((--[\w-]+)/.exec(tokens[name] ?? '')?.[1]; next && !seen.includes(next); next = /^var\((--[\w-]+)/.exec(tokens[next] ?? '')?.[1]) seen.push(next);
  return seen;
}

/** `top` (with its alpha, or `share` of it as in color-mix) over an opaque `bottom`. */
export function over(top: Rgba, bottom: Rgba, share = top[3]): Rgba {
  return [0, 1, 2].map((i) => top[i]! * share + bottom[i]! * (1 - share)).concat(1) as Rgba;
}

function luminance([r, g, b]: Rgba): number {
  const lin = (c: number) => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function ratio(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The six surfaces anything can sit on: ground, main panel, well, card, neutral chip, strong neutral. */
export const SURFACES = ['--surface-lowest', '--surface', '--surface-container-low', '--surface-container', '--surface-container-high', '--surface-container-highest'] as const;

export const cross = (inks: readonly string[], grounds: readonly string[]) => inks.flatMap((ink) => grounds.map((ground): [string, string] => [ink, ground]));

/** Each [ink, ground] pair whose contrast is under `floor`, named. Compared unrounded. */
export function below(tokens: Tokens, floor: number, pairs: ReadonlyArray<readonly [string, string]>): string[] {
  return pairs.flatMap(([ink, ground]) => {
    const value = ratio(resolve(tokens, ink), resolve(tokens, ground));
    return value < floor ? [`${ink} on ${ground}: ${value.toFixed(2)}`] : [];
  });
}
