'use client';

import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/lib/auth-context';
import { clearEnrolToken, takeEnrolToken, TwoStepError, twoStepApi } from '@/lib/two-step';
import { oauthMarkerQuery } from '@/lib/oauth-popup-marker';
import { QrCode } from '@/components/qr-code';
import { AuthAlert, LINK_TARGET } from '@/components/auth-screen';
import { Checkbox } from '@/components/controls/checkbox';

const mutedText = 'text-[var(--on-surface-variant)]';
/** A value to copy, on a well. */
const well = 'rounded-lg border border-[var(--ghost-border)] bg-[var(--surface-container-low)] font-mono text-[var(--on-surface)] select-all';

/** Recovery codes, shown once, with the "I have saved these" confirmation. */
export function RecoveryCodesOnce({ codes, onSaved, doneLabel = 'Continue' }: { codes: string[]; onSaved: () => void; doneLabel?: string }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <h2 className="deft-section-title text-[var(--on-surface)]">Save your recovery codes</h2>
      <p className={`text-[13px] ${mutedText}`}>
        Each code works once if you lose your authenticator: it lets you sign in and set up a new one. They are shown only now.
        If you lose both your authenticator and these codes, there is no way back into this account.
      </p>
      <pre className={`${well} overflow-x-auto p-4 text-[14px] leading-6`} data-testid="two-step-recovery-codes">{codes.join('\n')}</pre>
      <button type="button" onClick={copy} className="deft-btn deft-btn-secondary deft-btn-sm self-start">
        {copied ? 'Copied' : 'Copy codes'}
      </button>
      <Checkbox checked={saved} onChange={setSaved} label="I have saved these"
        className="min-h-11 justify-start! self-start text-[14px] text-[var(--on-surface)]" />
      <button type="button" disabled={!saved} onClick={onSaved} className="deft-btn deft-btn-primary w-full">
        {doneLabel}
      </button>
    </div>
  );
}

type Props = {
  /** The enrol-only token from sign-in; omit to enrol with the current session. */
  enrolToken?: string | null;
  /** The person already has two-step verification and is replacing the authenticator. */
  replacing?: boolean;
  onFinished: () => void;
  doneLabel?: string;
  /** Given only where setup is a choice: leaves it before anything is saved. */
  onCancel?: () => void;
};

/**
 * Sets up two-step verification: shows the secret as a QR code, as text and
 * as an otpauth:// link, checks one code, then shows the recovery codes once.
 */
export function TwoStepEnrolment({ enrolToken = null, replacing = false, onFinished, doneLabel, onCancel }: Props) {
  const [step, setStep] = useState<'intro' | 'secret' | 'codes'>('intro');
  const { sessionTicket, adoptSession } = useAuth();
  // Taken when setup begins: a sign-out or a sign-in as someone else in any
  // tab after this point means the session setup hands back is not installed.
  const [ticket] = useState(sessionTicket);
  const [proof, setProof] = useState('');
  // Signed in normally and turning it on for the first time: the server asks
  // for the password, so a stolen session alone cannot add an authenticator.
  const needsPassword = !enrolToken && !replacing;
  const [password, setPassword] = useState('');
  const [secret, setSecret] = useState('');
  const [otpauthUrl, setOtpauthUrl] = useState('');
  const [code, setCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [error, setError] = useState('');
  // The enrol-only token died (expired, used elsewhere, or the password
  // changed): this tab starts again from sign-in.
  const [signInAgain, setSignInAgain] = useState(false);
  const [busy, setBusy] = useState(false);
  const fail = (err: unknown) => {
    if (enrolToken && err instanceof TwoStepError && err.status === 401) {
      if (takeEnrolToken() === enrolToken) clearEnrolToken();
      setSignInAgain(true);
    }
    setError(err instanceof Error ? err.message : 'Something went wrong. Try again.');
  };

  const start = async () => {
    setError('');
    setBusy(true);
    try {
      const typed = proof.trim();
      const body = needsPassword ? { current_password: password }
        : !replacing ? {} : /^\d{6}$/.test(typed.replace(/\s/g, '')) ? { code: typed } : { recovery_code: typed };
      const started = await twoStepApi.startEnrolment(body, enrolToken);
      setSecret(started.secret);
      setOtpauthUrl(started.otpauth_url);
      setStep('secret');
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const confirmed = await twoStepApi.confirmEnrolment(code.trim(), enrolToken);
      // A signed-in person keeps their session. Someone finishing setup with
      // the enrol-only token gets a new one, installed only if nobody signed
      // out or in meanwhile. The recovery codes are shown either way.
      // An enrol-only setup is for someone who is not signed in: if anyone was
      // (another tab, a reload after signing in), their session is kept.
      if (confirmed.accessToken && confirmed.refreshToken && ticket.identity === null) {
        adoptSession(ticket, confirmed.accessToken, confirmed.refreshToken);
      }
      clearEnrolToken();
      setSecret('');
      setOtpauthUrl('');
      setRecoveryCodes(confirmed.recovery_codes);
      setStep('codes');
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  // Escape cancels from anywhere on the page, unless something above the page has it. Heard on the window, after every
  // menu and dialog; whether one was open is noted before, because it can be gone by then.
  const above = useRef(false);
  const cancelable = Boolean(onCancel) && !busy && step !== 'codes';
  useEffect(() => {
    if (!cancelable) return;
    const note = () => { above.current = document.querySelector('[aria-modal="true"], .deft-menu-surface') !== null; };
    const leave = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.shiftKey || event.isComposing || event.defaultPrevented || above.current) return;
      event.preventDefault();
      onCancel?.();
    };
    window.addEventListener('keydown', note, true);
    window.addEventListener('keydown', leave);
    return () => {
      window.removeEventListener('keydown', note, true);
      window.removeEventListener('keydown', leave);
    };
  }, [cancelable, onCancel]);

  if (step === 'codes') return <RecoveryCodesOnce codes={recoveryCodes} onSaved={onFinished} doneLabel={doneLabel} />;

  // Nothing is saved until the first code is accepted, so leaving before that leaves two-step verification as it was.
  const cancel = onCancel && (
    <button type="button" onClick={onCancel} disabled={busy} className="deft-btn deft-btn-ghost w-full">Cancel</button>
  );

  return (
    <div className="flex flex-col gap-4">
      {error && (
        <AuthAlert role="alert">
          {error}
          {signInAgain && <> <a href={`/login${oauthMarkerQuery()}`} className={`underline underline-offset-4 ${LINK_TARGET}`}>Sign in</a></>}
        </AuthAlert>
      )}
      {step === 'intro' && (
        <>
          <p className={`text-[14px] ${mutedText}`}>
            Two-step verification asks for a 6-digit code from an authenticator app each time you sign in.
            You will also get recovery codes. If you lose both your authenticator and your recovery codes,
            there is no way back into this account: nobody, including Deft, can restore access.
          </p>
          {needsPassword && (
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Current password"
              autoComplete="current-password" aria-label="Current password" autoFocus
              className="deft-input" />
          )}
          {replacing && (
            <input value={proof} onChange={(e) => setProof(e.target.value)} placeholder="Current code or a recovery code"
              autoComplete="one-time-code" aria-label="Current code or a recovery code" autoFocus
              className="deft-input" />
          )}
          <button type="button" onClick={start} disabled={busy || (replacing && !proof.trim()) || (needsPassword && !password)}
            aria-busy={busy} className="deft-btn deft-btn-primary w-full">
            {replacing ? 'Replace authenticator' : 'Set up two-step verification'}
          </button>
          {cancel}
        </>
      )}
      {step === 'secret' && (
        <form onSubmit={confirm} className="flex flex-col gap-4">
          <p className={`text-[14px] ${mutedText}`}>
            Scan this QR code with your authenticator app, then enter the 6-digit code it shows.
          </p>
          {/* Drawn here from the URL; the secret is never sent anywhere to make it. */}
          <div className="self-center overflow-hidden rounded-lg border border-[var(--outline-variant)]">
            <QrCode value={otpauthUrl} label="QR code for your authenticator app" />
          </div>
          <div className="flex flex-col gap-2">
            <span className={`text-[13px] ${mutedText}`}>Can&apos;t scan it? Enter this key instead:</span>
            <span className="deft-label">Setup key</span>
            <code className={`${well} break-all p-3 text-[14px]`} data-testid="two-step-secret">{secret.replace(/(.{4})/g, '$1 ').trim()}</code>
            <a href={otpauthUrl} className={`self-start break-all text-[13px] text-[var(--primary)] underline underline-offset-4 ${LINK_TARGET}`}>
              Open in an authenticator app on this device
            </a>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="two-step-enrol-code" className="deft-label">
              Code from the app
            </label>
            <input id="two-step-enrol-code" value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456"
              inputMode="numeric" autoComplete="one-time-code" maxLength={7} autoFocus required
              className="deft-input" />
          </div>
          <button type="submit" disabled={busy || code.trim().length < 6} aria-busy={busy} className="deft-btn deft-btn-primary w-full">
            Turn on two-step verification
          </button>
          {cancel}
        </form>
      )}
    </div>
  );
}
