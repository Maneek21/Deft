'use client';

import { createContext, useContext, useEffect, useMemo, useState } from 'react';

type Theme = 'light' | 'dark';

type ThemeContextValue = {
  theme: Theme;
  toggleTheme: () => void;
};

const noop = () => {};

// What readers see before mount: the same value the context default gave
// them when no provider was rendered yet. The provider itself is rendered
// from the first paint, so the tree under it (AuthProvider and every page)
// mounts once, not a second time after mount (164 SPEED-002).
const PRE_MOUNT: ThemeContextValue = { theme: 'light', toggleTheme: noop };

const ThemeContext = createContext<ThemeContextValue>({ theme: 'light', toggleTheme: noop });

export function useTheme() {
  return useContext(ThemeContext);
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<Theme>('dark');
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    const stored = localStorage.getItem('deft-theme') as Theme;
    if (stored) {
      setTheme(stored);
    }
    // Default is dark — Obsidian design system is dark-first
  }, []);

  useEffect(() => {
    if (!mounted) return;
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.documentElement.classList.toggle('light', theme === 'light');
    localStorage.setItem('deft-theme', theme);
  }, [theme, mounted]);

  const value = useMemo<ThemeContextValue>(
    () => ({ theme, toggleTheme: () => setTheme((t) => (t === 'light' ? 'dark' : 'light')) }),
    [theme],
  );

  return (
    <ThemeContext.Provider value={mounted ? value : PRE_MOUNT}>
      {children}
    </ThemeContext.Provider>
  );
}
