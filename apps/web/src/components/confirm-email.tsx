'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, Mail, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { Callout } from '@/components/controls/callout';

/** Profile: the person's address, and whether they confirmed it. Nothing where Deft sends no email. */
export function EmailAddressField() {
  const { user, mail, refreshUser } = useAuth();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const confirmed = mail?.confirmed ?? false;

  // The link opens in another tab: look again when the person comes back.
  useEffect(() => {
    if (!sent || confirmed) return;
    const look = () => { void refreshUser(); };
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, [sent, confirmed, refreshUser]);

  if (!mail || !user) return null;

  const send = async () => {
    setBusy(true);
    setSent(false);
    setError('');
    try {
      const res = await api.post('/api/auth/email/confirm-request');
      const body = await res.json().catch(() => ({})) as { error?: string; code?: string };
      if (res.ok) setSent(true);
      else if (body.code === 'ALREADY_CONFIRMED') await refreshUser();
      else setError(body.error || 'The email could not be sent. Try again later.');
    } catch {
      setError('Could not reach the server. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div id="email" className="min-w-0 space-y-1.5 md:col-span-2">
      <div className="text-[12px] font-medium text-[var(--on-surface-variant)]">Email</div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <span className="min-w-0 text-[14px] text-[var(--on-surface)] [overflow-wrap:anywhere]">{user.email}</span>
        {confirmed ? (
          <span className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[var(--status-done-bg)] px-3 text-[13px] font-medium leading-none text-[var(--status-done-fg)]">
            <CheckCircle2 size={13} aria-hidden="true" /> Confirmed
          </span>
        ) : (
          <button type="button" onClick={() => void send()} disabled={busy} aria-busy={busy || undefined} className="deft-btn deft-btn-secondary">
            <Mail size={14} aria-hidden="true" /> {sent ? 'Send again' : 'Confirm your email'}
          </button>
        )}
      </div>
      {!confirmed && !sent && !error && (
        <p className="text-[12px] text-[var(--on-surface-variant)]">We email you a link. With a confirmed email you can reset your own password.</p>
      )}
      <div role="status">
        {!confirmed && sent && <p className="text-[12px] text-[var(--on-surface)]">Email sent. Open the link in it within 24 hours.</p>}
      </div>
      {error && <p role="alert" className="text-[12px] text-[var(--danger)]">{error}</p>}
    </div>
  );
}

const closedKey = (userId: string) => `deft-confirm-email-closed:${userId}`;
function wasClosed(userId: string): boolean {
  try { return localStorage.getItem(closedKey(userId)) !== null; } catch { return false; }
}

/** One line for a person whose email is not confirmed: in Settings, and on Home until they close it. */
export function ConfirmEmailLine({ closable = false }: { closable?: boolean }) {
  const { user, mail } = useAuth();
  const [closed, setClosed] = useState(false);
  if (!user || !mail || mail.confirmed || (closable && (closed || wasClosed(user.id)))) return null;
  const close = () => {
    setClosed(true);
    try { localStorage.setItem(closedKey(user.id), '1'); } catch { /* Closed until the page is loaded again. */ }
  };
  return (
    <div className="mb-4" data-testid="confirm-email-line">
      {/* The button is taller than the line: the margins keep it from making the notice taller too. */}
      <Callout tone="info" icon={<Mail size={16} />} action={closable && (
        <button type="button" aria-label="Close" onClick={close} className="deft-icon-button -my-2 shrink-0"><X size={16} aria-hidden="true" /></button>
      )}>
        Your email is not confirmed.{' '}
        <Link href="/settings/profile#email" className="font-medium text-[var(--primary)] underline underline-offset-4">Confirm it</Link>
      </Callout>
    </div>
  );
}
