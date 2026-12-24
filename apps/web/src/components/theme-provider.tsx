'use client';

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { usePathname } from 'next/navigation';
import { DEFAULT_HIGHLIGHT, type Highlight, type ThemeMode } from '@deft/shared/appearance';
import { saveAppearance } from '@/lib/appearance-sync';
import { DEFAULT_MODE, type Theme } from '@/lib/theme-first-paint';
import { enterPage, followBrowser, holdDefaultHighlight, shownHighlight, shownMode, shownTheme, subscribe } from '@/lib/theme-store';

type ThemeContextValue = {
  /** What the person chose: light, dark, or match the device. */
  mode: ThemeMode;
  /** What is on screen. */
  theme: Theme;
  setMode: (mode: ThemeMode) => void;
  setHighlight: (highlight: Highlight) => void;
  toggleTheme: () => void;
};

const noop = () => {};

const ThemeContext = createContext<ThemeContextValue>({
  mode: DEFAULT_MODE, theme: 'dark',
  setMode: noop, setHighlight: noop, toggleTheme: noop,
});

export function useTheme() {
  return useContext(ThemeContext);
}

/** Apart from useTheme(): it changes with every movement of the colour picker, which the side menu need not hear of. */
export function useHighlight(): Highlight {
  return useSyncExternalStore(subscribe, shownHighlight, serverHighlight);
}

// The server has no document and no stored choice: its HTML is the stylesheet's own dark page with the default
// highlight, and the first-paint script corrects it.
const serverMode = (): ThemeMode => DEFAULT_MODE;
const serverTheme = (): Theme => 'dark';
const serverHighlight = (): Highlight => DEFAULT_HIGHLIGHT;

// Each shows at once, and is saved to the account of whoever is signed in (lib/appearance-sync.ts).
const setMode = (mode: ThemeMode) => saveAppearance({ mode });
const setHighlight = (accent: Highlight) => saveAppearance({ accent });

/** The opposite of what is on screen; used on match system, it leaves match system. */
function toggleTheme() {
  setMode(shownTheme() === 'light' ? 'dark' : 'light');
}

/** For a public page at an address the list of public paths cannot name: it shows the default highlight. */
export function DefaultHighlight() {
  useLayoutEffect(() => holdDefaultHighlight(), []);
  return null;
}

// The look is what is on <html> (lib/theme-store.ts). The provider reads it instead of keeping its own copy that
// starts at a default and flips after mount. It is rendered from the first paint, so the tree under it (AuthProvider
// and every page) mounts once, not a second time after mount (164 SPEED-002).
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const mode = useSyncExternalStore(subscribe, shownMode, serverMode);
  const theme = useSyncExternalStore(subscribe, shownTheme, serverTheme);
  const pathname = usePathname();

  useLayoutEffect(() => {
    enterPage(pathname);
  }, [pathname]);
  useEffect(() => followBrowser(), []);

  const value = useMemo<ThemeContextValue>(
    () => ({ mode, theme, setMode, setHighlight, toggleTheme }),
    [mode, theme],
  );

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  );
}
