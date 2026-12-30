'use client';

import { useEffect, useRef, useState } from 'react';
import { PauseCircle } from 'lucide-react';
import { api, SIGN_IN_CHECK_TIMEOUT_MS } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { PAUSED_BANNER_TEXT, PAUSED_REFUSED_EVENT, REOPENED_BANNER_TEXT, reportPausedReopened, type PausedNotice } from '@/lib/paused-notice';

/**
 * The persistent notice shown at the top of the app while the workspace is
 * paused. Renders nothing when not paused. A refused change is explained
 * where it was made (the API client swaps in a calm message that points
 * here); the banner itself does not react, because the app also makes
 * background writes (marking a channel read) that are refused while paused.
 */
export function PausedBanner({ notice }: { notice: PausedNotice | null }) {
  if (!notice) return null;
  return (
    <section
      role="region"
      aria-label="Workspace paused"
      data-paused-reason={notice.reason}
      className="flex flex-shrink-0 items-start gap-2.5 px-4 py-2.5 text-[13px]"
      style={{
        background: 'var(--surface-container-high)',
        borderBottom: '1px solid var(--border)',
        color: 'var(--text-primary)',
      }}
    >
      <PauseCircle size={16} aria-hidden="true" className="mt-0.5 flex-shrink-0" style={{ color: 'var(--accent)' }} />
      <p className="min-w-0 flex-1">{PAUSED_BANNER_TEXT[notice.reason]}</p>
    </section>
  );
}

const RECHECK_MS = 30_000;

/** Keep the reload offer only for the person and workspace that saw the pause. */
export function PausedBannerHost() {
  const { paused, refreshUser, user, org } = useAuth();
  const userId = user?.id;
  const orgId = org?.id;
  const [pausedFor, setPausedFor] = useState<{ userId: string; orgId: string } | null>(null);
  const samePerson = pausedFor && pausedFor.userId === userId && pausedFor.orgId === orgId;
  const lastRecheck = useRef(-Infinity);
  const announcedReopen = useRef(false);

  useEffect(() => {
    if (paused && userId && orgId) {
      setPausedFor({ userId, orgId });
      announcedReopen.current = false;
    } else if (!samePerson) {
      setPausedFor(null);
      announcedReopen.current = false;
    } else if (!announcedReopen.current) {
      announcedReopen.current = true;
      reportPausedReopened();
    }
  }, [paused, userId, orgId, samePerson]);

  useEffect(() => {
    if (!userId || !orgId) return;
    const ready = () => {
      if (Date.now() - lastRecheck.current < RECHECK_MS) return false;
      lastRecheck.current = Date.now();
      return true;
    };
    const onRefused = () => {
      if (!paused && ready()) void refreshUser();
    };
    // A failed refreshUser would hide the page while the server restarts.
    let cancelled = false;
    const check = async () => {
      if (!paused || document.visibilityState !== 'visible' || !ready()) return;
      try {
        const response = await api.fetch('/api/auth/me', { once: true, requestTimeoutMs: SIGN_IN_CHECK_TIMEOUT_MS });
        if (!response.ok) return;
        const data = await response.json();
        if (!cancelled && data.user?.id === userId && data.org?.id === orgId && data.paused?.reason !== paused.reason) {
          await refreshUser();
        }
      } catch {
        // Keep the page and try again on the next check.
      }
    };
    window.addEventListener(PAUSED_REFUSED_EVENT, onRefused);
    const timer = paused ? setInterval(check, 60_000 + Math.random() * 5_000) : undefined;
    if (paused) document.addEventListener('visibilitychange', check);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener(PAUSED_REFUSED_EVENT, onRefused);
    };
  }, [paused, refreshUser, userId, orgId]);

  if (paused || !samePerson) return <PausedBanner notice={paused} />;
  return (
    <section role="status" className="flex flex-shrink-0 items-center gap-3 border-b border-[var(--border)] bg-[var(--surface-container-high)] px-4 py-2.5 text-[13px] text-[var(--text-primary)]">
      <p className="min-w-0 flex-1">{REOPENED_BANNER_TEXT}</p>
      <button type="button" className="deft-btn deft-btn-primary deft-btn-sm" onClick={() => window.location.reload()}>Reload</button>
    </section>
  );
}
