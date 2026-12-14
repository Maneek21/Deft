'use client';

// Deft was dark unless someone chose light; it now matches the device. Anyone who never chose, and whose screen has
// therefore turned light, is asked once. Either answer is a choice, saved to their account, so no other device asks.

import { useState } from 'react';
import { useTheme } from '@/components/theme-provider';
import { useSignedInLook } from '@/lib/appearance-sync';
import { storedMode } from '@/lib/theme-first-paint';

const answeredKey = (userId: string) => `deft-keep-dark-answered:${userId}`;

/** Storage that can't be read counts as answered: the question must not come back on every page. */
function answered(userId: string): boolean {
  try {
    return localStorage.getItem(answeredKey(userId)) !== null;
  } catch {
    return true;
  }
}

export function KeepDarkNote() {
  const { mode, theme, setMode } = useTheme();
  const look = useSignedInLook();
  const [closed, setClosed] = useState<string | null>(null);

  // Only when the server has said the account has no mode, and nothing was ever chosen in this browser either.
  if (!look?.account || look.account.mode !== null || mode !== 'system' || theme !== 'light') return null;
  if (closed === look.userId || storedMode() !== null || answered(look.userId)) return null;

  const answer = (choice: 'dark' | 'system') => {
    try {
      localStorage.setItem(answeredKey(look.userId), '1');
    } catch {
      // Storage is refused: it stays closed for this page.
    }
    setClosed(look.userId);
    setMode(choice);
  };

  return (
    <div role="status" className="pointer-events-auto flex-shrink-0 rounded-xl border border-[var(--ghost-border)] bg-[var(--surface-container)] p-3 shadow-[var(--shadow-pop)]">
      <p className="text-[13px] font-semibold text-[var(--on-surface)]">Deft now matches your device. Keep it dark?</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" onClick={() => answer('dark')} className="deft-btn deft-btn-primary deft-btn-sm">Keep it dark</button>
        <button type="button" onClick={() => answer('system')} className="deft-btn deft-btn-ghost deft-btn-sm">Match my device</button>
      </div>
    </div>
  );
}
