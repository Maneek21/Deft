'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { takeSetupTokenFromAddress } from './setup-link';
import { captureLinkToken, MAILED_LINK_PAGES } from './link-token';
import { usePathname } from 'next/navigation';

const LinkTokenContext = createContext<string | null | undefined>(undefined);

/** Keep transient credential memory above ThemeProvider's hydration remount. */
export function LinkTokenBoundary({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const cleanPath = pathname === '/signup' || pathname === '/reset-password' || MAILED_LINK_PAGES.has(pathname ?? '') ? pathname : null;
  const captured = useRef<string | null | undefined>(undefined);
  const scope = useRef<string | null>(null);
  const [credential, setCredential] = useState<{ path: string; token: string | null }>();
  useEffect(() => {
    if (scope.current !== cleanPath) { captured.current = undefined; scope.current = cleanPath; }
    if (!cleanPath) { setCredential(undefined); return; }
    let active = true;
    const capture = () => {
      if (!active) return;
      if (cleanPath === '/signup') {
        const token = takeSetupTokenFromAddress(window.location, window.history);
        if (token || captured.current === undefined) captured.current = token;
        setCredential({ path: cleanPath, token: captured.current ?? null });
      } else setCredential({ path: cleanPath, token: captureLinkToken(captured, window.location, window.history, cleanPath) });
    };
    window.addEventListener('hashchange', capture);
    window.addEventListener('popstate', capture);
    // Parent AppRouter installs its external history integration in an effect.
    queueMicrotask(capture);
    return () => {
      active = false;
      window.removeEventListener('hashchange', capture);
      window.removeEventListener('popstate', capture);
    };
  }, [cleanPath]);
  return <LinkTokenContext.Provider value={credential?.path === cleanPath ? credential.token : undefined}>{children}</LinkTokenContext.Provider>;
}

export function useLinkToken() { return useContext(LinkTokenContext); }
