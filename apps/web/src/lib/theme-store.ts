// The look of the running page. It is what <html> carries: `light` or `dark`, `data-mode` and `data-accent`, and for a
// colour of the person's own its ten values. The first-paint script puts them there (lib/theme-first-paint.ts); from
// then on everything that changes them comes through here, so every reader of useTheme() and useHighlight() hears
// about it. No React: sign-out and the account sync use it too.

import { DEFAULT_HIGHLIGHT, isCustomHighlight, isHighlight, type Highlight, type ThemeMode } from '@deft/shared/appearance';
import { CUSTOM_VARIABLES, customTones, keptForm } from './custom-highlight';
import {
  applyThemeClass, currentMode, currentTheme, DEFAULT_MODE, DEVICE_DARK, devicePrefersDark, HIGHLIGHT_STORAGE_KEY,
  isPublicPath, resolveTheme, SESSION_STORAGE_KEY, storedHighlight, storedMode, THEME_STORAGE_KEY, type Theme,
} from './theme-first-paint';

const listeners = new Set<() => void>();

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function changed() {
  for (const listener of listeners) listener();
}

/** The highlight last chosen in this tab, which holds when storage is blocked. Undefined: storage says. */
let chosen: Highlight | null | undefined;
let publicPage = false;
/** Held by a public frame at an address no list can name: the not-found page. */
let publicFrame = false;
let entered = false;

export function shownMode(): ThemeMode {
  return currentMode(document.documentElement);
}

export function shownTheme(): Theme {
  return currentTheme(document.documentElement);
}

export function shownHighlight(): Highlight {
  const painted = document.documentElement.getAttribute('data-accent');
  return isHighlight(painted) ? painted : DEFAULT_HIGHLIGHT;
}

/** The browser's own bar (the installed app) takes the page's colour, where the page asked for a bar colour. */
function colourBrowserBar() {
  const bars = document.querySelectorAll('meta[name="theme-color"]');
  if (bars.length === 0) return;
  const surface = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim();
  if (surface) for (const bar of bars) bar.setAttribute('content', surface);
}

function showTheme(mode: ThemeMode, theme: Theme = resolveTheme(mode, devicePrefersDark())) {
  const root = document.documentElement;
  root.setAttribute('data-mode', mode);
  applyThemeClass(root, theme);
  colourBrowserBar();
  changed();
}

/** Nobody's highlight is shown without a session. */
function signedInHighlight(): Highlight | null {
  try {
    return localStorage.getItem(SESSION_STORAGE_KEY) ? storedHighlight() : null;
  } catch {
    return null;
  }
}

function paintHighlight() {
  // A sign-out can run where there is no page (a test of the API client).
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const highlight = publicPage || publicFrame ? null : chosen === undefined ? signedInHighlight() : chosen;
  const own = isCustomHighlight(highlight) ? customTones(highlight) : null;
  for (const name of CUSTOM_VARIABLES) {
    if (own) root.style.setProperty(name, own[name]);
    else root.style.removeProperty(name);
  }
  if (highlight) root.setAttribute('data-accent', highlight);
  else root.removeAttribute('data-accent');
  changed();
}

function store(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage is blocked: the choice still holds for this page.
  }
}

export function setMode(mode: ThemeMode): void {
  store(THEME_STORAGE_KEY, mode);
  showTheme(mode);
}

/** Null takes the highlight away, which shows the default colour. */
export function setHighlight(highlight: Highlight | null): void {
  chosen = highlight;
  store(HIGHLIGHT_STORAGE_KEY, isCustomHighlight(highlight) ? keptForm(highlight) : highlight);
  paintHighlight();
}

/** Shows a colour while the person is still choosing it: on this page only, and not stored. */
export function showHighlight(highlight: Highlight): void {
  chosen = highlight;
  paintHighlight();
}

/** Goes back to what storage says, for a session that brought no choice of its own. */
export function followStoredHighlight(): void {
  chosen = undefined;
  paintHighlight();
}

/** Shows the default highlight until released. The saved choice is left as it is. */
export function holdDefaultHighlight(): () => void {
  publicFrame = true;
  paintHighlight();
  return () => {
    publicFrame = false;
    paintHighlight();
  };
}

/**
 * Call before paint for every page shown. The class comes first, never the store: in production the script has set
 * it and this changes nothing, even if another tab stored the other mode while this page was loading. In
 * development React's Strict Mode remount resets <html> to the attributes in JSX, and a test harness never ran the
 * script: then the stored choices are used.
 */
export function enterPage(pathname: string): void {
  const painted = document.documentElement.hasAttribute('data-mode');
  const first = !entered;
  entered = true;
  publicPage = isPublicPath(pathname);
  showTheme(shownMode(), shownTheme());
  if (first && painted && !publicPage) return;
  paintHighlight();
}

/** Follows other tabs and the device while the page runs. Returns what stops it. */
export function followBrowser(): () => void {
  const onStorage = (event: StorageEvent) => {
    const all = event.key === null;
    if (all || event.key === THEME_STORAGE_KEY) showTheme(storedMode() ?? DEFAULT_MODE);
    if (all || event.key === HIGHLIGHT_STORAGE_KEY) {
      chosen = undefined;
      paintHighlight();
    }
  };
  const onDevice = () => {
    if (shownMode() === 'system') showTheme('system');
  };
  window.addEventListener('storage', onStorage);
  let device: MediaQueryList | null = null;
  try {
    device = matchMedia(DEVICE_DARK);
  } catch {
    // The device can't be asked: the page stays as painted.
  }
  device?.addEventListener?.('change', onDevice);
  // The framework can put a fresh bar colour tag in <head> when the page changes.
  const head = new MutationObserver(colourBrowserBar);
  head.observe(document.head, { childList: true });
  return () => {
    window.removeEventListener('storage', onStorage);
    device?.removeEventListener?.('change', onDevice);
    head.disconnect();
    chosen = undefined;
    publicPage = false;
    entered = false;
  };
}
