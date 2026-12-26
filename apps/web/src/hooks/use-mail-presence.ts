'use client';

import { useEffect } from 'react';
import { api } from '@/lib/api';

/** At most one report in this time. */
export const USE_REPORT_MS = 60_000;
const SIGNS = ['pointerdown', 'mousemove', 'keydown', 'wheel', 'touchstart'] as const;

/**
 * Tells a hosted workspace that somebody is at the app, so that the email about
 * missed messages goes only to people who are away. A tab left open says
 * nothing: only opening it, coming back to it or touching it counts.
 */
export function useMailPresence(on: boolean): void {
  useEffect(() => {
    if (!on) return;
    let reportedAt = -Infinity;
    const report = () => {
      if (document.visibilityState !== 'visible' || performance.now() - reportedAt < USE_REPORT_MS) return;
      reportedAt = performance.now();
      void api.post('/api/auth/email/used').catch(() => { /* The next sign of use reports again. */ });
    };
    report();
    for (const sign of SIGNS) window.addEventListener(sign, report, { passive: true });
    document.addEventListener('visibilitychange', report);
    return () => {
      for (const sign of SIGNS) window.removeEventListener(sign, report);
      document.removeEventListener('visibilitychange', report);
    };
  }, [on]);
}
