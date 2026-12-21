/** A person's saved look. `null` means "not chosen". `rev` counts the saves, so
 * a save that names an old one can be refused. */
export type Appearance = { mode: ThemeMode | null; accent: Highlight | null; rev: number };

/** The named highlight colours, in the order they are shown. Their values are in apps/web/src/app/globals.css. */
export const HIGHLIGHTS = ['rose', 'orange', 'gold', 'moss', 'jade', 'teal', 'sky', 'blue', 'violet', 'plum', 'graphite'] as const;
export type NamedHighlight = (typeof HIGHLIGHTS)[number];

/** A colour of the person's own: `#` and six hex digits, in capitals. */
export type CustomHighlight = `#${string}`;
export type Highlight = NamedHighlight | CustomHighlight;

export function isCustomHighlight(value: unknown): value is CustomHighlight {
  return typeof value === 'string' && /^#[0-9A-F]{6}$/.test(value);
}

/** The colour each name stands for: its swatch, and where a colour of one's own starts from. */
export const HIGHLIGHT_COLOURS: Record<NamedHighlight, CustomHighlight> = {
  rose: '#C73661', orange: '#E05B12', gold: '#B17B06', moss: '#3D6B52', jade: '#008561', teal: '#1C6A73',
  sky: '#138CCE', blue: '#2F63B0', violet: '#5F4FD1', plum: '#8A3F6B', graphite: '#45413B',
};

export const DEFAULT_HIGHLIGHT: Highlight = 'violet';

export function isHighlight(value: unknown): value is Highlight {
  return isCustomHighlight(value) || (typeof value === 'string' && (HIGHLIGHTS as readonly string[]).includes(value));
}

export const THEME_MODES = ['light', 'dark', 'system'] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

export function isThemeMode(value: unknown): value is ThemeMode {
  return typeof value === 'string' && (THEME_MODES as readonly string[]).includes(value);
}
