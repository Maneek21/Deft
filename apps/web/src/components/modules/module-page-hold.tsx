'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

/**
 * A page of an app gives way to an error when a reload in the background fails: the record was archived, the app was
 * turned off, the connection was lost. While somebody is editing on it, it must not: what they typed would go with it.
 * An open editor holds the page as it was last loaded and says what happened; when the last one closes, the page shows
 * its own state.
 */
export const ModulePageHold = createContext<{ hold: () => () => void; reason: string | null }>({ hold: () => () => {}, reason: null });

/** For the page. `current` is what it shows when all is well, else null, with the `reason` in words. */
export function useHeldModulePage<T>(current: T | null, reason: string) {
  const [editors, setEditors] = useState(0);
  const last = useRef<T | null>(null);
  if (current) last.current = current;
  const kept = !current && editors > 0 ? last.current : null;
  const hold = useCallback(() => {
    setEditors((count) => count + 1);
    return () => setEditors((count) => count - 1);
  }, []);
  const shownReason = kept ? reason : null;
  return { kept, value: useMemo(() => ({ hold, reason: shownReason }), [hold, shownReason]) };
}

/** For an editor on the page: holds it while `editing`, and gives the reason when there is something to say. */
export function useModulePageHold(editing: boolean): string | null {
  const { hold, reason } = useContext(ModulePageHold);
  useEffect(() => (editing ? hold() : undefined), [editing, hold]);
  return editing ? reason : null;
}

export function ModuleHeldNotice({ children, className = '' }: { children: string; className?: string }) {
  return (
    <p role="alert" className={`break-words rounded-lg px-3 py-2 text-[0.8125rem] ${className}`} style={{ color: 'var(--on-surface)', background: 'var(--danger-subtle)' }}>
      {children}
    </p>
  );
}
