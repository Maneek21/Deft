'use client';

import { createContext, useContext, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import {
  applyThemeClass, currentTheme, DEFAULT_THEME, THEME_STORAGE_KEY, type Theme,
} from '@/lib/theme-first-paint';

type ThemeContextValue = {
  theme: Theme;
  toggleTheme: () => void;
};

const noop = () => {};

const ThemeContext = createContext<ThemeContextValue>({ theme: DEFAULT_THEME, toggleTheme: noop });

export function useTheme() {
  return useContext(ThemeContext);
}

// The theme is the class on <html>. The first-paint script puts it there before anything is painted
// (lib/theme-first-paint.ts), so the provider reads it instead of keeping its own copy that starts at a default and
// flips after mount. One set of listeners, so a toggle reaches every reader.
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const readTheme = (): Theme => currentTheme(document.documentElement);
// The server has no document and no stored choice: its HTML is the default, and the script corrects the page.
const readServerTheme = (): Theme => DEFAULT_THEME;

function showTheme(theme: Theme) {
  applyThemeClass(document.documentElement, theme);
  for (const listener of listeners) listener();
}

function toggleTheme() {
  const next: Theme = readTheme() === 'light' ? 'dark' : 'light';
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Storage is blocked: the choice still holds for this page.
  }
  showTheme(next);
}

// The provider is rendered from the first paint, so the tree under it (AuthProvider and every page) mounts once,
// not a second time after mount (164 SPEED-002).
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const theme = useSyncExternalStore(subscribe, readTheme, readServerTheme);

  // Before paint, make sure the class is there. In production the script has already set it and this changes
  // nothing. In development React's Strict Mode remount resets <html> to the attributes in JSX, which clears the
  // class; and a page that never ran the script (a test harness) has none: readTheme then falls back to the stored
  // choice. The class comes first, never the store: what is on screen stays, even if another tab stored the other
  // theme while this page was loading.
  useLayoutEffect(() => {
    showTheme(readTheme());
  }, []);

  const value = useMemo<ThemeContextValue>(() => ({ theme, toggleTheme }), [theme]);

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  );
}
