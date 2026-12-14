'use client';

import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  Mail,
  RefreshCw,
  Users,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import {
  BULK_INVITE_MAX_ADDRESSES,
  buildInviteMailtoHref,
  didPreflightChange,
  evaluateBulkInviteSeats,
  parseBulkInviteInput,
  reconcileUncertainInvites,
  runBulkInvite,
  type BulkInvitePlan,
  type BulkInviteRole,
  type BulkInviteRowResult,
  type BulkInviteSeatStatus,
  type PendingInviteRef,
} from '@/lib/bulk-invite';

const ROLE_OPTIONS: readonly BulkInviteRole[] = ['member', 'admin', 'guest'];

function roleLabel(role: BulkInviteRole): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

function rowTone(status: BulkInviteRowResult['status']): { label: string; color: string; bg: string } {
  switch (status) {
    case 'invited':
      return { label: 'Invited', color: 'var(--success)', bg: 'rgba(34,197,94,0.12)' };
    case 'already_member':
      return { label: 'Already a member', color: 'var(--foreground-secondary)', bg: 'var(--surface)' };
    case 'seat_limit':
      return { label: 'Out of seats', color: 'var(--error)', bg: 'var(--danger-subtle)' };
    case 'seat_frozen':
      return { label: 'Seats paused', color: 'var(--error)', bg: 'var(--danger-subtle)' };
    case 'validation_error':
      return { label: 'Not invited', color: 'var(--warning)', bg: 'rgba(234,179,8,0.14)' };
    case 'invalid':
      return { label: 'Invalid address', color: 'var(--warning)', bg: 'rgba(234,179,8,0.14)' };
    case 'forbidden':
      return { label: 'Not allowed', color: 'var(--error)', bg: 'var(--danger-subtle)' };
    case 'created_link_recoverable':
      return { label: 'Link in Pending invites', color: 'var(--warning)', bg: 'rgba(234,179,8,0.14)' };
    case 'uncertain':
      return { label: 'Needs check', color: 'var(--warning)', bg: 'rgba(234,179,8,0.14)' };
    default:
      return { label: 'Failed', color: 'var(--error)', bg: 'var(--danger-subtle)' };
  }
}

function BuySeatsInlineLink({ href }: { href: string | null }) {
  if (!href) return null;
  return (
    <>
      {' '}
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="font-semibold underline underline-offset-2"
        style={{ color: 'var(--accent)' }}
      >
        Buy more seats
      </a>
    </>
  );
}

export type BulkInvitePreflight = {
  seatStatus: BulkInviteSeatStatus | null;
  existingActiveEmails: string[];
};

type BulkInvitePanelProps = {
  existingActiveEmails: string[];
  seatStatus: BulkInviteSeatStatus | null;
  onRefreshPreflight: () => Promise<BulkInvitePreflight | null>;
  onRefreshDirectory: () => Promise<PendingInviteRef[]>;
  onSendingChange?: (sending: boolean) => void;
  onClose: () => void;
};

export function BulkInvitePanel({
  existingActiveEmails,
  seatStatus,
  onRefreshPreflight,
  onRefreshDirectory,
  onSendingChange,
  onClose,
}: BulkInvitePanelProps) {
  const [step, setStep] = useState<'input' | 'confirm' | 'results'>('input');
  const [rawInput, setRawInput] = useState('');
  const [role, setRole] = useState<BulkInviteRole>('member');
  const [checkingSeats, setCheckingSeats] = useState(false);
  const [confirmedSeatStatus, setConfirmedSeatStatus] = useState<BulkInviteSeatStatus | null>(seatStatus);
  const [confirmedPlan, setConfirmedPlan] = useState<BulkInvitePlan | null>(null);
  const [confirmedRawInput, setConfirmedRawInput] = useState('');
  const [preflightNotice, setPreflightNotice] = useState('');
  const [sending, setSending] = useState(false);
  const [results, setResults] = useState<BulkInviteRowResult[]>([]);
  const [copiedEmail, setCopiedEmail] = useState<string | null>(null);
  const [copyErrorEmail, setCopyErrorEmail] = useState<string | null>(null);
  const [reissuingEmail, setReissuingEmail] = useState<string | null>(null);
  const [reissueError, setReissueError] = useState('');

  const livePlan = useMemo(
    () => parseBulkInviteInput(rawInput, existingActiveEmails),
    [rawInput, existingActiveEmails],
  );

  const activePlan = step === 'input' ? livePlan : (confirmedPlan ?? livePlan);
  const activeSeatStatus = step === 'confirm' ? confirmedSeatStatus : seatStatus;

  const seatCheck = useMemo(
    () => evaluateBulkInviteSeats(activePlan, role, activeSeatStatus),
    [activePlan, role, activeSeatStatus],
  );

  const handleReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (checkingSeats || livePlan.totalUnique === 0 || livePlan.overMaxAddresses || livePlan.valid.length === 0) return;
    const reviewedInput = rawInput;
    setCheckingSeats(true);
    onSendingChange?.(true);
    setPreflightNotice('');
    setReissueError('');
    try {
      const preflight = await onRefreshPreflight();
      const freshPlan = parseBulkInviteInput(reviewedInput, preflight?.existingActiveEmails ?? existingActiveEmails);
      setConfirmedRawInput(reviewedInput);
      setConfirmedSeatStatus(preflight ? preflight.seatStatus : null);
      setConfirmedPlan(freshPlan);
      setStep('confirm');
    } finally {
      setCheckingSeats(false);
      onSendingChange?.(false);
    }
  };

  const handleRetrySeatCheck = async () => {
    if (checkingSeats) return;
    const reviewedInput = confirmedRawInput || rawInput;
    setCheckingSeats(true);
    onSendingChange?.(true);
    setPreflightNotice('');
    try {
      const preflight = await onRefreshPreflight();
      const freshPlan = parseBulkInviteInput(reviewedInput, preflight?.existingActiveEmails ?? existingActiveEmails);
      setConfirmedSeatStatus(preflight ? preflight.seatStatus : null);
      setConfirmedPlan(freshPlan);
    } finally {
      setCheckingSeats(false);
      onSendingChange?.(false);
    }
  };

  const handleConfirmSend = async () => {
    if (sending || checkingSeats || !seatCheck.allowed || activePlan.newValidCount === 0) return;
    const reviewedInput = confirmedRawInput || rawInput;
    setCheckingSeats(true);
    onSendingChange?.(true);
    setPreflightNotice('');
    let planToRun: BulkInvitePlan;
    try {
      const preflight = await onRefreshPreflight();
      const latestPlan = parseBulkInviteInput(reviewedInput, preflight?.existingActiveEmails ?? existingActiveEmails);
      const latestSeatStatus = preflight ? preflight.seatStatus : null;
      const latestCheck = evaluateBulkInviteSeats(latestPlan, role, latestSeatStatus);
      if (
        !preflight ||
        !latestCheck.allowed ||
        didPreflightChange(activePlan, seatCheck, latestPlan, latestCheck)
      ) {
        setConfirmedPlan(latestPlan);
        setConfirmedSeatStatus(latestSeatStatus);
        setPreflightNotice(
          preflight
            ? 'Workspace seats or membership changed since you reviewed. Review the updated details below before sending — nothing has been sent.'
            : '',
        );
        onSendingChange?.(false);
        return;
      }
      planToRun = latestPlan;
    } catch {
      setConfirmedSeatStatus(null);
      onSendingChange?.(false);
      return;
    } finally {
      setCheckingSeats(false);
    }

    setSending(true);
    setResults([]);
    setCopiedEmail(null);
    setCopyErrorEmail(null);
    setReissueError('');
    setStep('results');

    try {
      const sentResults = await runBulkInvite(
        planToRun,
        role,
        async (email, inviteRole) => {
          const res = await api.post('/api/members/invite', { email, role: inviteRole });
          const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
          return { ok: res.ok, status: res.status, body };
        },
        (snapshot) => {
          setResults(snapshot);
        },
      );
      try {
        const latestPending = await onRefreshDirectory();
        const reconciled = reconcileUncertainInvites(sentResults, latestPending);
        setResults(reconciled);
      } catch {
        // Keep the streamed per-row results even if directory refresh fails transiently.
      }
    } finally {
      setSending(false);
      onSendingChange?.(false);
    }
  };

  const handleCopyRowLink = async (email: string, url: string) => {
    setCopyErrorEmail(null);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedEmail(email);
      setTimeout(() => {
        setCopiedEmail((current) => (current === email ? null : current));
      }, 1500);
    } catch {
      setCopyErrorEmail(email);
    }
  };

  const handleRecoverLink = async (row: BulkInviteRowResult) => {
    if (!row.pendingInviteId) return;
    setReissuingEmail(row.email);
    setReissueError('');
    try {
      const res = await api.post(`/api/members/invites/${row.pendingInviteId}/reissue`, {});
      const data = (await res.json().catch(() => null)) as {
        invite_url?: string;
        expires_at?: string | null;
        error?: string;
      } | null;
      if (!res.ok || !data?.invite_url) {
        setReissueError(data?.error || `Could not fetch a fresh invite link for ${row.email}`);
        return;
      }
      setResults((prev) =>
        prev.map((item) =>
          item.email === row.email
            ? {
                ...item,
                status: 'invited',
                message: 'Fresh invitation link generated',
                inviteUrl: data.invite_url!,
                expiresAt: data.expires_at ?? item.expiresAt,
              }
            : item,
        ),
      );
      try {
        await onRefreshDirectory();
      } catch {
        // The fresh invite link is already displayed on the row; don't surface a false error banner.
      }
    } catch (err: unknown) {
      setReissueError(err instanceof Error ? err.message : `Could not fetch a fresh invite link for ${row.email}`);
    } finally {
      setReissuingEmail(null);
    }
  };

  const handleStartAnother = () => {
    setRawInput('');
    setConfirmedRawInput('');
    setConfirmedPlan(null);
    setResults([]);
    setCopiedEmail(null);
    setCopyErrorEmail(null);
    setReissueError('');
    setStep('input');
  };

  const invitedCount = results.filter((r) => r.status === 'invited' || r.status === 'created_link_recoverable').length;
  const failedCount = results.length - invitedCount;

  return (
    <div
      data-testid="bulk-invite-panel"
      className="rounded-lg p-4"
      style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}
    >
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Users size={15} style={{ color: 'var(--accent)' }} />
            <p className="text-[13px] font-semibold" style={{ color: 'var(--foreground)' }}>
              Bulk invite teammates
            </p>
          </div>
          <p className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--muted)' }}>
            Paste up to {BULK_INVITE_MAX_ADDRESSES} email addresses. You will review valid rows, invalid rows, and seat usage before anything is sent.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          disabled={sending || checkingSeats}
          className="shrink-0 disabled:opacity-50"
          style={{ color: 'var(--muted)' }}
          aria-label="Close bulk invite"
        >
          <X size={16} />
        </button>
      </div>

      {step === 'input' && (
        <form onSubmit={handleReview} className="space-y-3">
          <div>
            <label
              htmlFor="bulk-invite-textarea"
              className="mb-1 block text-[12px] font-medium"
              style={{ color: 'var(--foreground-secondary)' }}
            >
              Email addresses (separated by comma, semicolon, space, or new line)
            </label>
            <textarea
              id="bulk-invite-textarea"
              data-testid="bulk-invite-textarea"
              rows={4}
              disabled={checkingSeats}
              value={rawInput}
              onChange={(e) => setRawInput(e.target.value)}
              placeholder={'maya@company.com, omar@company.com\npriya@company.com'}
              className="w-full min-w-0 rounded-md p-3 font-mono text-[12px] outline-none disabled:opacity-60"
              style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--foreground)' }}
            />
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--muted)' }}>
              <span>
                {livePlan.totalUnique === 0
                  ? `0 of ${BULK_INVITE_MAX_ADDRESSES} addresses`
                  : `${livePlan.totalUnique} unique (${livePlan.valid.length} valid${livePlan.invalid.length > 0 ? `, ${livePlan.invalid.length} invalid` : ''}${livePlan.duplicateCount > 0 ? `, ${livePlan.duplicateCount} duplicate${livePlan.duplicateCount === 1 ? '' : 's'} removed` : ''})`}
              </span>
              {livePlan.overMaxAddresses && (
                <span role="alert" style={{ color: 'var(--error)' }}>
                  Maximum {BULK_INVITE_MAX_ADDRESSES} unique addresses at once (found {livePlan.totalUnique}).
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
            <div className="min-w-0">
              <label
                htmlFor="bulk-invite-role"
                className="mb-1 block text-[12px] font-medium"
                style={{ color: 'var(--foreground-secondary)' }}
              >
                Role for all invited addresses
              </label>
              <select
                id="bulk-invite-role"
                data-testid="bulk-invite-role"
                disabled={checkingSeats}
                value={role}
                onChange={(e) => setRole(e.target.value as BulkInviteRole)}
                className="h-9 w-full rounded-md px-2 text-[12px] outline-none disabled:opacity-60 sm:w-40"
                style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--foreground)' }}
              >
                {ROLE_OPTIONS.map((r) => (
                  <option key={r} value={r}>
                    {roleLabel(r)}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              data-testid="bulk-invite-review-btn"
              disabled={checkingSeats || livePlan.valid.length === 0 || livePlan.overMaxAddresses}
              className="h-9 rounded-md px-4 text-[12px] font-semibold disabled:opacity-50"
              style={{ background: 'var(--accent-fill)', color: 'white' }}
            >
              {checkingSeats ? 'Checking seats...' : 'Review & check seats'}
            </button>
          </div>
        </form>
      )}

      {step === 'confirm' && (
        <div data-testid="bulk-invite-confirm" className="space-y-3">
          {preflightNotice && (
            <div
              data-testid="bulk-invite-preflight-notice"
              role="alert"
              className="rounded-md px-3 py-2 text-[12px]"
              style={{ background: 'rgba(234,179,8,0.14)', border: '1px solid var(--warning)', color: 'var(--warning)' }}
            >
              {preflightNotice}
            </div>
          )}
          <div
            data-testid="bulk-invite-seat-summary"
            role={seatCheck.allowed ? undefined : 'alert'}
            className="rounded-md p-3 text-[12px]"
            style={{
              background: seatCheck.allowed ? 'var(--surface)' : 'var(--danger-subtle)',
              border: `1px solid ${seatCheck.allowed ? 'var(--border)' : 'var(--error)'}`,
              color: seatCheck.allowed ? 'var(--foreground)' : 'var(--error)',
            }}
          >
            {seatCheck.blockedReason === 'over_seat_limit' ? (
              <div className="flex items-start gap-2">
                <AlertTriangle size={15} className="mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <p className="font-semibold">
                    Over seat limit — nothing has been sent.
                  </p>
                  <p className="mt-0.5">
                    This batch uses {seatCheck.seatsNeeded} paid seat{seatCheck.seatsNeeded === 1 ? '' : 's'}, but only {seatCheck.seatsLeft} seat{seatCheck.seatsLeft === 1 ? '' : 's'} left ({seatCheck.seatsInUse} of {seatCheck.seatLimit} paid seats in use). Remove {seatCheck.overBy} address{seatCheck.overBy === 1 ? '' : 'es'} or buy more seats before sending.
                    <BuySeatsInlineLink href={seatCheck.buySeatsUrl} />
                  </p>
                </div>
              </div>
            ) : seatCheck.blockedReason === 'growth_frozen' ? (
              <div className="flex items-start gap-2">
                <AlertTriangle size={15} className="mt-0.5 shrink-0" />
                <p>
                  Adding people is paused while the workspace seat limit is unconfirmed. Nothing has been sent.
                </p>
              </div>
            ) : seatCheck.blockedReason === 'seat_status_unavailable' ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>Could not check workspace seat availability. Nothing has been sent.</span>
                <button
                  type="button"
                  onClick={handleRetrySeatCheck}
                  disabled={checkingSeats}
                  className="inline-flex h-7 items-center gap-1 rounded px-2 text-[11px] font-semibold"
                  style={{ border: '1px solid var(--border)', color: 'var(--foreground)', background: 'var(--card-bg)' }}
                >
                  <RefreshCw size={11} />
                  Retry
                </button>
              </div>
            ) : role === 'guest' ? (
              <p>
                <strong>Role: Guest</strong> · Uses <strong>0 paid seats</strong> (guests do not use a paid seat).
                {seatCheck.hosted && seatCheck.seatsLeft !== null && (
                  <> {seatCheck.seatsLeft} paid seat{seatCheck.seatsLeft === 1 ? '' : 's'} remain.</>
                )}
              </p>
            ) : seatCheck.hosted && seatCheck.seatLimit !== null && seatCheck.seatsLeft !== null ? (
              <p>
                <strong>Role: {roleLabel(role)}</strong> · Uses <strong>{seatCheck.seatsNeeded} paid seat{seatCheck.seatsNeeded === 1 ? '' : 's'}</strong> ·{' '}
                <strong>{seatCheck.seatsLeft} left now</strong> ·{' '}
                <strong>{seatCheck.seatsLeftAfter} left after sending</strong> ({seatCheck.seatsInUse} of {seatCheck.seatLimit} in use).
              </p>
            ) : (
              <p>
                <strong>Role: {roleLabel(role)}</strong> · Uses <strong>{seatCheck.seatsNeeded} seat{seatCheck.seatsNeeded === 1 ? '' : 's'}</strong> · Self-hosted (no paid seat limit).
              </p>
            )}
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <div className="min-w-0 rounded-md p-3" style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}>
              <p className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                Valid addresses ({activePlan.valid.length})
              </p>
              <ul className="mt-2 max-h-44 space-y-1.5 overflow-y-auto text-[12px]">
                {activePlan.rows
                  .filter((r) => r.status === 'valid')
                  .map((r) => (
                    <li key={r.email} className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="min-w-0 break-all font-mono" style={{ color: 'var(--foreground)' }}>
                        {r.email}
                      </span>
                      {r.alreadyMember ? (
                        <span
                          className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium"
                          style={{ background: 'var(--card-bg)', color: 'var(--muted)' }}
                        >
                          Already a member · 0 seats
                        </span>
                      ) : (
                        <span
                          className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium"
                          style={{ background: 'rgba(34,197,94,0.12)', color: 'var(--success)' }}
                        >
                          {role === 'guest' ? '0 paid seats' : '1 seat'}
                        </span>
                      )}
                    </li>
                  ))}
              </ul>
            </div>

            <div className="min-w-0 rounded-md p-3" style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}>
              <p className="text-[11px] font-semibold uppercase tracking-wide" style={{ color: 'var(--muted)' }}>
                Invalid addresses — will not be sent ({activePlan.invalid.length})
              </p>
              {activePlan.invalid.length === 0 ? (
                <p className="mt-2 text-[12px]" style={{ color: 'var(--muted)' }}>
                  None — every pasted address looks valid.
                </p>
              ) : (
                <ul className="mt-2 max-h-44 space-y-1.5 overflow-y-auto text-[12px]">
                  {activePlan.invalid.map((bad) => (
                    <li key={bad} className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="min-w-0 break-all font-mono" style={{ color: 'var(--warning)' }}>
                        {bad}
                      </span>
                      <span
                        className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium"
                        style={{ background: 'rgba(234,179,8,0.14)', color: 'var(--warning)' }}
                      >
                        Invalid
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {activePlan.duplicateCount > 0 && (
                <p className="mt-2 text-[11px]" style={{ color: 'var(--muted)' }}>
                  {activePlan.duplicateCount} duplicate address{activePlan.duplicateCount === 1 ? '' : 'es'} removed automatically.
                </p>
              )}
            </div>
          </div>

          <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
            Each new non-guest invite reserves a paid seat immediately and creates a 7-day link. Check the list above for typos before sending.
          </p>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              data-testid="bulk-invite-back-btn"
              disabled={sending || checkingSeats}
              onClick={() => { setPreflightNotice(''); setStep('input'); }}
              className="inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-[12px] font-semibold disabled:opacity-50"
              style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--foreground)' }}
            >
              <ArrowLeft size={13} />
              Back to edit
            </button>
            <button
              type="button"
              data-testid="bulk-invite-send-btn"
              disabled={!seatCheck.allowed || activePlan.newValidCount === 0 || sending || checkingSeats}
              onClick={handleConfirmSend}
              className="h-9 rounded-md px-4 text-[12px] font-semibold disabled:opacity-50"
              style={{ background: 'var(--accent-fill)', color: 'white' }}
            >
              {checkingSeats
                ? 'Re-checking seats...'
                : activePlan.newValidCount === 0
                  ? 'No new invites to send'
                  : `Send ${activePlan.newValidCount} invite${activePlan.newValidCount === 1 ? '' : 's'}`}
            </button>
          </div>
        </div>
      )}

      {step === 'results' && (
        <div data-testid="bulk-invite-results" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <p aria-live="polite" className="font-semibold" style={{ color: 'var(--foreground)' }}>
              {sending
                ? `Sending invites (${results.length} of ${activePlan.totalUnique})...`
                : `Done: ${invitedCount} invited, ${failedCount} skipped or refused.`}
            </p>
            <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
              Copy or email each link individually
            </span>
          </div>

          {reissueError && (
            <div role="alert" className="rounded-md px-3 py-2 text-[12px]" style={{ background: 'var(--danger-subtle)', color: 'var(--error)' }}>
              {reissueError}
            </div>
          )}

          <div className="space-y-2">
            {results.map((row) => {
              const tone = rowTone(row.status);
              const mailtoHref = row.inviteUrl ? buildInviteMailtoHref(row.email, row.inviteUrl) : null;
              const isCopied = copiedEmail === row.email;
              return (
                <div
                  key={row.email}
                  data-testid={`bulk-invite-row-${row.email}`}
                  className="rounded-md p-3"
                  style={{ background: 'var(--surface)', border: '1px solid var(--border)' }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 break-all font-mono text-[12px] font-semibold" style={{ color: 'var(--foreground)' }}>
                      {row.email}
                    </span>
                    <span
                      className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium"
                      style={{ color: tone.color, background: tone.bg }}
                    >
                      {tone.label}
                    </span>
                  </div>

                  {row.status !== 'invited' && (
                    <p className="mt-1 text-[11px]" style={{ color: 'var(--muted)' }}>
                      {row.message}
                      <BuySeatsInlineLink href={row.buySeatsUrl} />
                    </p>
                  )}

                  {row.status === 'invited' && row.inviteUrl && (
                    <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
                      <input
                        type="text"
                        readOnly
                        aria-label={`Invite link for ${row.email}`}
                        value={row.inviteUrl}
                        onFocus={(e) => e.currentTarget.select()}
                        className="h-8 min-w-0 flex-1 rounded-md px-2.5 font-mono text-[11px] outline-none"
                        style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', color: 'var(--foreground)' }}
                      />
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          data-testid={`bulk-invite-copy-${row.email}`}
                          onClick={() => handleCopyRowLink(row.email, row.inviteUrl!)}
                          className="inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-[11px] font-semibold"
                          style={{
                            background: isCopied ? 'var(--accent-fill)' : 'var(--card-bg)',
                            color: isCopied ? 'white' : 'var(--foreground)',
                            border: '1px solid var(--border)',
                          }}
                        >
                          {isCopied ? <Check size={12} /> : <Copy size={12} />}
                          {isCopied ? 'Copied' : 'Copy link'}
                        </button>
                        {mailtoHref && (
                          <a
                            href={mailtoHref}
                            data-testid={`bulk-invite-mailto-${row.email}`}
                            className="inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-[11px] font-semibold"
                            style={{
                              background: 'var(--card-bg)',
                              color: 'var(--foreground)',
                              border: '1px solid var(--border)',
                            }}
                          >
                            <Mail size={12} />
                            Email invite
                          </a>
                        )}
                      </div>
                    </div>
                  )}

                  {copyErrorEmail === row.email && (
                    <p className="mt-1 text-[11px]" style={{ color: 'var(--warning)' }}>
                      Clipboard blocked — select the link field above to copy it.
                    </p>
                  )}

                  {row.status === 'created_link_recoverable' && row.pendingInviteId && (
                    <div className="mt-2">
                      <button
                        type="button"
                        onClick={() => handleRecoverLink(row)}
                        disabled={reissuingEmail === row.email}
                        className="inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-[11px] font-semibold disabled:opacity-50"
                        style={{ background: 'var(--card-bg)', color: 'var(--foreground)', border: '1px solid var(--border)' }}
                      >
                        <RefreshCw size={12} />
                        {reissuingEmail === row.email ? 'Generating...' : 'Get fresh link'}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
            Every created invite stays in Pending invites below so you can reissue a fresh link or revoke it any time.
          </p>

          {!sending && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={handleStartAnother}
                className="h-9 rounded-md px-3 text-[12px] font-semibold"
                style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--foreground)' }}
              >
                Invite more
              </button>
              <button
                type="button"
                onClick={onClose}
                className="h-9 rounded-md px-4 text-[12px] font-semibold"
                style={{ background: 'var(--accent-fill)', color: 'white' }}
              >
                Done
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
