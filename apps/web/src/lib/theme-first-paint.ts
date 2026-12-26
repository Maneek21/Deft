// The mode and highlight on the first paint.
//
// The stylesheet's :root tokens are dark and `.light` on <html> overrides them (app/globals.css); Tailwind's `dark:`
// variant needs `.dark` there; `data-accent` on <html> picks the highlight colour. Both choices live in localStorage,
// which the server can't read, so the server's HTML carries neither. Until this script, the class was set by
// ThemeProvider after React mounted: a person who chose light saw the login page and the full-page loader in dark
// until the bundle had loaded and run, and with no class at all the `dark:` variant was off, so the dark page showed
// the wordmark drawn for a light one.
//
// THEME_FIRST_PAINT_SCRIPT is put in the root layout's <head> (app/layout.tsx). The browser runs it while it parses
// the page, before anything is painted. ThemeProvider then starts from what it finds (lib/theme-store.ts, components/theme-provider.tsx).
//
// The script is a constant, built only from the constants below: nothing from a request, a person or the environment
// is ever put into it. That is what lets its hash be pinned (below, and in theme-first-paint.test.ts).

import { HIGHLIGHTS, isCustomHighlight, isHighlight, isThemeMode, THEME_MODES, type Highlight, type ThemeMode } from '@deft/shared/appearance';
import { CUSTOM_VARIABLES, KEPT_CUSTOM } from './custom-highlight';

export type Theme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'deft-theme';
export const HIGHLIGHT_STORAGE_KEY = 'deft-accent';

/** With nothing stored, or storage that can't be read: match the device. */
export const DEFAULT_MODE: ThemeMode = 'system';

/** Held while someone is signed in (lib/api.ts). Without it nobody's highlight is shown. */
export const SESSION_STORAGE_KEY = 'deft-refresh-token';

export const DEVICE_DARK = '(prefers-color-scheme: dark)';

/** Pages anyone can open: always the default highlight, also for a person who is signed in. */
export const PUBLIC_PATHS = [
  '/login', '/signup', '/invite', '/forgot-password', '/reset-password', '/confirm-email', '/stop-emails', '/setup', '/setup-ai', '/two-step-setup',
  '/welcome', '/license', '/oauth',
] as const;

/** Matched on the whole first part of the address, so `/settings` is not `/setup` and `/logins` is not `/login`. */
export function isPublicPath(pathname: string): boolean {
  return (PUBLIC_PATHS as readonly string[]).includes(`/${pathname.split('/')[1] ?? ''}`);
}

const PUBLIC_PATTERN = PUBLIC_PATHS.map((path) => path.slice(1)).join('|');

/**
 * Sets `light` or `dark` and `data-mode` on <html> from localStorage `deft-theme` and the device, and `data-accent`
 * from `deft-accent` for a signed-in person on a page that is not public. A colour of the person's own is kept as its
 * HEX and the ten values worked out from it: nothing but HEX codes gets past the pattern, and each goes into a variable
 * of its own. Change one character and THEME_FIRST_PAINT_SCRIPT_SHA256 must change with it (the test says what to). No
 * less-than, greater-than or ampersand, which HTML could read as its own.
 */
export const THEME_FIRST_PAINT_SCRIPT = `(function(){var m='${DEFAULT_MODE}',a=null;`
  + `try{var s=localStorage.getItem('${THEME_STORAGE_KEY}');if(/^(${THEME_MODES.join('|')})$/.test(s))m=s;`
  + `var h=localStorage.getItem('${HIGHLIGHT_STORAGE_KEY}');if(/^(${HIGHLIGHTS.join('|')})$/.test(h)||/${KEPT_CUSTOM.source}/.test(h))`
  + `if(localStorage.getItem('${SESSION_STORAGE_KEY}'))if(!/^\\/(${PUBLIC_PATTERN})(\\/|$)/.test(location.pathname))a=h}catch(e){}`
  + `var t=m;if(m==='system'){t='dark';try{if(!matchMedia('${DEVICE_DARK}').matches)t='light'}catch(e){}}`
  + `var r=document.documentElement,c=r.classList;c.remove('light','dark');c.add(t);`
  + `r.setAttribute('data-mode',m);if(a){a=a.split(' ');r.setAttribute('data-accent',a[0]);`
  + `if(a[1])'${CUSTOM_VARIABLES.join(' ')}'.split(' ').forEach(function(n,i){r.style.setProperty(n,a[i+1])})}})()`;

/** base64 of the SHA-256 of THEME_FIRST_PAINT_SCRIPT, as a Content-Security-Policy hash wants it. */
export const THEME_FIRST_PAINT_SCRIPT_SHA256 = 'hY6PJSFR8H9ODHedUGdDTRfhTRJlaCxK8nxFvzW6jS4=';

/**
 * The script-src source for the script. The page policy allows inline scripts with 'unsafe-inline' today
 * (next.config.ts), so this is not in it: a hash in script-src makes browsers ignore 'unsafe-inline', which would
 * block Next's own inline scripts. The day 'unsafe-inline' is dropped, add this one source to script-src.
 */
export const THEME_FIRST_PAINT_SCRIPT_CSP_SOURCE = `'sha256-${THEME_FIRST_PAINT_SCRIPT_SHA256}'`;

type Readable = Pick<Storage, 'getItem'>;

function read<T>(key: string, known: (value: unknown) => value is T, storage: Readable | undefined): T | null {
  try {
    const value = storage?.getItem(key);
    return known(value) ? value : null;
  } catch {
    return null;
  }
}

/** The stored mode, or null when nothing valid is stored or storage can't be read. */
export function storedMode(storage: Readable | undefined = globalStorage()): ThemeMode | null {
  return read(THEME_STORAGE_KEY, isThemeMode, storage);
}

/** A name, or a colour of one's own with its ten values: what the first-paint script accepts, and nothing else. */
const isKeptHighlight = (value: unknown): value is string =>
  typeof value === 'string' && (KEPT_CUSTOM.test(value) || (isHighlight(value) && !isCustomHighlight(value)));

/** The stored highlight, or null when nothing valid is stored or storage can't be read. */
export function storedHighlight(storage: Readable | undefined = globalStorage()): Highlight | null {
  return (read(HIGHLIGHT_STORAGE_KEY, isKeptHighlight, storage)?.split(' ')[0] as Highlight | undefined) ?? null;
}

export function resolveTheme(mode: ThemeMode, prefersDark: boolean): Theme {
  if (mode !== 'system') return mode;
  return prefersDark ? 'dark' : 'light';
}

/** What the device prefers; dark when it can't be asked. */
export function devicePrefersDark(): boolean {
  try {
    return typeof matchMedia === 'function' ? matchMedia(DEVICE_DARK).matches : true;
  } catch {
    return true;
  }
}

type ClassRoot = { classList: Pick<DOMTokenList, 'contains' | 'toggle'> };
type ModeRoot = { getAttribute(name: string): string | null };

/**
 * The person's mode as the page knows it: `data-mode` on <html>. Without it (the first-paint script did not run, or
 * React's development remount cleared it), the stored choice, then the default.
 */
export function currentMode(root: ModeRoot, storage?: Readable): ThemeMode {
  const painted = root.getAttribute('data-mode');
  if (isThemeMode(painted)) return painted;
  return (storage === undefined ? storedMode() : storedMode(storage)) ?? DEFAULT_MODE;
}

/**
 * The theme the page is drawn in: the class on <html>. With no class, the stored mode, then the default, resolved
 * for this device; so the first client render is right either way.
 */
export function currentTheme(root: ClassRoot, storage?: Readable, prefersDark: boolean = devicePrefersDark()): Theme {
  if (root.classList.contains('light')) return 'light';
  if (root.classList.contains('dark')) return 'dark';
  return resolveTheme((storage === undefined ? storedMode() : storedMode(storage)) ?? DEFAULT_MODE, prefersDark);
}

/** Puts exactly one of `light` and `dark` on <html>. */
export function applyThemeClass(root: ClassRoot, theme: Theme): void {
  root.classList.toggle('dark', theme === 'dark');
  root.classList.toggle('light', theme === 'light');
}

function globalStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    // Reading the property itself can throw (storage blocked for the site).
    return undefined;
  }
}
