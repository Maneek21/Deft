/** A person's saved look. `null` means "not chosen". `rev` counts the saves, so
 * a save that names an old one can be refused. */
export type Appearance = { mode: ThemeMode | null; accent: Highlight | null; rev: number };

/** The highlight colours a person can pick. The values live in apps/web/src/app/globals.css. */
export const HIGHLIGHTS = ['violet', 'moss', 'blue', 'plum', 'teal', 'graphite'] as const;
export type Highlight = (typeof HIGHLIGHTS)[number];

export const DEFAULT_HIGHLIGHT: Highlight = 'violet';

export function isHighlight(value: unknown): value is Highlight {
  return typeof value === 'string' && (HIGHLIGHTS as readonly string[]).includes(value);
}

export const THEME_MODES = ['light', 'dark', 'system'] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

export function isThemeMode(value: unknown): value is ThemeMode {
  return typeof value === 'string' && (THEME_MODES as readonly string[]).includes(value);
}
