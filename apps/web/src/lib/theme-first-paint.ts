// The theme on the first paint.
//
// The stylesheet's :root tokens are dark and `.light` on <html> overrides them (app/globals.css); Tailwind's `dark:`
// variant needs `.dark` there. The person's choice lives in localStorage, which the server can't read, so the server's
// HTML carries no class. Until this script, the class was set by ThemeProvider after React mounted: a person who chose
// light saw the login page and the full-page loader in dark until the bundle had loaded and run, and with no class at
// all the `dark:` variant was off, so the dark page showed the wordmark drawn for a light one.
//
// THEME_FIRST_PAINT_SCRIPT is put in the root layout's <head> (app/layout.tsx). The browser runs it while it parses
// the page, before anything is painted. ThemeProvider then starts from the class it finds (components/theme-provider.tsx).
//
// The script is a constant: nothing from a request, a person or the environment is ever put into it. That is what
// lets its hash be pinned (below, and in theme-first-paint.test.ts).

export type Theme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'deft-theme';

/** With nothing stored, or storage that can't be read: dark. */
export const DEFAULT_THEME: Theme = 'dark';

/**
 * Sets `light` or `dark` on <html> from localStorage `deft-theme`; dark when nothing valid is stored or storage throws.
 * Change one character and THEME_FIRST_PAINT_SCRIPT_SHA256 must change with it (the test says what to).
 */
export const THEME_FIRST_PAINT_SCRIPT = "(function(){var t='dark';try{var s=localStorage.getItem('deft-theme');if(s==='light'||s==='dark')t=s}catch(e){}var c=document.documentElement.classList;c.remove('light','dark');c.add(t)})()";

/** base64 of the SHA-256 of THEME_FIRST_PAINT_SCRIPT, as a Content-Security-Policy hash wants it. */
export const THEME_FIRST_PAINT_SCRIPT_SHA256 = 'JSfRrsw8TZDYu1P/9uEPI+EOgJ+GFdRMFDWYMO0Pws8=';

/**
 * The script-src source for the script. The page policy allows inline scripts with 'unsafe-inline' today
 * (next.config.ts), so this is not in it: a hash in script-src makes browsers ignore 'unsafe-inline', which would
 * block Next's own inline scripts. The day 'unsafe-inline' is dropped, add this one source to script-src.
 */
export const THEME_FIRST_PAINT_SCRIPT_CSP_SOURCE = `'sha256-${THEME_FIRST_PAINT_SCRIPT_SHA256}'`;

const isTheme = (value: unknown): value is Theme => value === 'light' || value === 'dark';

/** The stored choice, or null when nothing valid is stored or storage can't be read. */
export function storedTheme(storage: Pick<Storage, 'getItem'> | undefined = globalStorage()): Theme | null {
  try {
    const value = storage?.getItem(THEME_STORAGE_KEY);
    return isTheme(value) ? value : null;
  } catch {
    return null;
  }
}

type ClassRoot = { classList: Pick<DOMTokenList, 'contains' | 'toggle'> };

/**
 * The theme the page is drawn in: the class on <html>. With no class (the first-paint script did not run, or React's
 * development remount cleared it), the stored choice, then dark; so the first client render is right either way.
 */
export function currentTheme(root: ClassRoot, storage?: Pick<Storage, 'getItem'>): Theme {
  if (root.classList.contains('light')) return 'light';
  if (root.classList.contains('dark')) return 'dark';
  return (storage === undefined ? storedTheme() : storedTheme(storage)) ?? DEFAULT_THEME;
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
