// An accent colour of the person's own. From its one HEX come ten values, five for light and five for dark, that read
// as well as the named colours do (ui-tests/highlight.test.ts measures them). This is the only place that works them
// out: globals.css maps them for `data-accent="#…"`, and the browser keeps them beside the HEX, so the first paint
// needs no maths (theme-first-paint.ts).

import { isCustomHighlight, type CustomHighlight } from '@deft/shared/appearance';

/** The ten values, in the order they are kept. The names are those of the variables on <html>. */
export const CUSTOM_VARIABLES = (['light', 'dark'] as const).flatMap((mode) =>
  (['fill', 'fill-hover', 'soft', 'text', 'ring'] as const).map((role) => `--own-${mode}-${role}` as const));
export type CustomTones = Record<(typeof CUSTOM_VARIABLES)[number], string>;

type Rgb = readonly [number, number, number];
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
/** What the dark soft fill is mixed over: between the page and a card. */
const DARK_GROUND: Rgb = [18, 17, 16];

/** White text on a fill lighter than this is under 4.5:1. */
const LIGHTEST_FILL = 0.181;
/** In the dark, the edge of a button darker than this is under 3:1 on the palest surface, once hovered or pressed. */
const DARKEST_FILL_IN_DARK = 0.15;
/** On a light tint darker than this, quiet text is under 4.5:1. */
const DARKEST_LIGHT_SOFT = 0.75;

const rgbOf = (hex: string): Rgb => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) as unknown as Rgb;
const hexOf = (rgb: Rgb): CustomHighlight => `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
const mix = (from: Rgb, to: Rgb, share: number): Rgb => from.map((v, i) => Math.round(v + (to[i]! - v) * share)) as unknown as Rgb;

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as unknown as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The colour itself when it will do, else the nearest one on the way to black or white that does. */
function nearest(from: Rgb, to: Rgb, willDo: (rgb: Rgb) => boolean): Rgb {
  for (let step = 0; step < 100; step += 1) {
    const rgb = mix(from, to, step / 100);
    if (willDo(rgb)) return rgb;
  }
  return to;
}

/** A little darker; a little lighter where darker could not be seen. */
const hovered = (fill: Rgb) => (Math.max(...fill) < 64 ? mix(fill, WHITE, 0.16) : mix(fill, BLACK, 0.1));

export function customTones(hex: CustomHighlight): CustomTones {
  const own = rgbOf(hex);
  const light = nearest(own, BLACK, (rgb) => luminance(rgb) <= LIGHTEST_FILL);
  const dark = nearest(light, WHITE, (rgb) => luminance(rgb) >= DARKEST_FILL_IN_DARK);
  const paleText = hexOf(mix(own, WHITE, 0.69));
  return {
    '--own-light-fill': hexOf(light),
    '--own-light-fill-hover': hexOf(hovered(light)),
    '--own-light-soft': hexOf(nearest(mix(WHITE, light, 0.15), WHITE, (rgb) => luminance(rgb) >= DARKEST_LIGHT_SOFT)),
    '--own-light-text': hexOf(mix(light, BLACK, 0.27)),
    '--own-light-ring': hexOf(light),
    '--own-dark-fill': hexOf(dark),
    '--own-dark-fill-hover': hexOf(hovered(dark)),
    '--own-dark-soft': hexOf(mix(DARK_GROUND, dark, 0.18)),
    '--own-dark-text': paleText,
    '--own-dark-ring': paleText,
  };
}

/** What the browser keeps for the first paint: the HEX, then its ten values, with a space between. */
export const KEPT_CUSTOM = /^#[0-9A-F]{6}( #[0-9A-F]{6}){10}$/;

export function keptForm(hex: CustomHighlight): string {
  const tones = customTones(hex);
  return [hex, ...CUSTOM_VARIABLES.map((name) => tones[name])].join(' ');
}

// ── The picker's three handles ──────────────────────────────────────────────────────────────────────────────────────

/** Hue 0 to 360, saturation and brightness 0 to 1. */
export type Hsv = { h: number; s: number; v: number };

/** `before` lends its hue to a grey, and its saturation to black, so that a handle does not jump. */
export function toHsv(hex: CustomHighlight, before: Hsv = { h: 0, s: 0, v: 0 }): Hsv {
  const [r, g, b] = rgbOf(hex);
  const max = Math.max(r, g, b);
  const range = max - Math.min(r, g, b);
  if (max === 0) return { ...before, v: 0 };
  if (range === 0) return { h: before.h, s: 0, v: max / 255 };
  const sixth = max === r ? (g - b) / range : max === g ? 2 + (b - r) / range : 4 + (r - g) / range;
  return { h: (sixth * 60 + 360) % 360, s: range / max, v: max / 255 };
}

export function fromHsv({ h, s, v }: Hsv): CustomHighlight {
  return hexOf([5, 3, 1].map((offset) => {
    const at = (offset + h / 60) % 6;
    return Math.round(255 * v * (1 - s * Math.min(1, Math.max(0, Math.min(at, 4 - at)))));
  }) as unknown as Rgb);
}

/** What a person typed or pasted, as a colour; null when it is not six hex digits. The `#` may be left out. */
export function typedColour(text: string): CustomHighlight | null {
  const hex = `#${text.trim().replace(/^#/, '').toUpperCase()}`;
  return isCustomHighlight(hex) ? hex : null;
}
