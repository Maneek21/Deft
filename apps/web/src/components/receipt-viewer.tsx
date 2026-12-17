'use client';
/**
 * Phase 7 — ReceiptViewer modal.
 *
 * Opens when a user clicks "View receipt" on an action log row in the
 * Settings → Agent page. Fetches the signed receipt from
 * `GET /api/agent/actions/:id/receipt`, recomputes the HMAC server-side
 * (the endpoint returns `verified: boolean`), and renders the full
 * envelope + a green/red verification pill. "Copy as JSON" exports the
 * complete receipt payload so compliance teams can paste it into a ticket.
 *
 * The modal is intentionally read-only — receipts are an audit overlay
 * and must never be editable from this surface. PDF export lands in v1.1.
 */
import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { api } from '@/lib/api';
import { AppDialog } from './overlay-primitives';

type Receipt = {
  id: string;
  org_id: string;
  action_id: string;
  employee_id: string | null;
  proposer: 'defty' | 'employee' | 'user' | 'cron' | 'unknown';
  proposer_id: string | null;
  proposer_name: string | null;
  approver_id: string | null;
  approver_name: string | null;
  decision: 'auto_executed' | 'approved' | 'rejected' | 'expired';
  decision_reason: string | null;
  action_name: string;
  action_params_json: unknown;
  result_json: unknown;
  signature_hmac: string;
  signed_at: string;
  created_at: string;
  updated_at: string;
};

type Props = {
  actionId: string;
  isOpen: boolean;
  onClose: () => void;
};

const DECISION_STYLES: Record<
  Receipt['decision'],
  { bg: string; fg: string; label: string }
> = {
  auto_executed: { bg: 'var(--status-neutral-bg)', fg: 'var(--on-surface-variant)', label: 'Auto-executed' },
  approved: { bg: 'var(--status-done-bg)', fg: 'var(--status-done-fg)', label: 'Approved' },
  rejected: { bg: 'var(--status-blocked-bg)', fg: 'var(--status-blocked-fg)', label: 'Rejected' },
  expired: { bg: 'var(--status-neutral-bg)', fg: 'var(--on-surface-variant)', label: 'Expired' },
};

export function ReceiptViewer({ actionId, isOpen, onClose }: Props) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [verified, setVerified] = useState<boolean | null>(null);
  const [showParams, setShowParams] = useState(true);
  const [showResult, setShowResult] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setReceipt(null);
    setVerified(null);
    (async () => {
      try {
        const res = await api.get(`/api/agent/actions/${actionId}/receipt`);
        if (cancelled) return;
        if (res.status === 404) {
          setError('No receipt has been generated for this action.');
          setLoading(false);
          return;
        }
        if (res.status === 403) {
          setError('You do not have access to this receipt.');
          setLoading(false);
          return;
        }
        if (!res.ok) {
          setError(`Failed to load receipt (${res.status})`);
          setLoading(false);
          return;
        }
        const body = await res.json();
        setReceipt(body.receipt as Receipt);
        setVerified(Boolean(body.verified));
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unexpected error');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, actionId]);

  if (!isOpen) return null;

  const copyAsJson = async () => {
    if (!receipt) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify({ receipt, verified }, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  const decisionStyle = receipt
    ? DECISION_STYLES[receipt.decision] ?? DECISION_STYLES.auto_executed
    : null;

  return (
    <AppDialog
      onClose={onClose}
      title="Signed Audit Receipt"
      width={672}
      headerActions={(
        <button type="button" onClick={onClose} className="deft-icon-button" aria-label="Close" data-testid="receipt-close">
          <X size={16} aria-hidden="true" />
        </button>
      )}
      footer={receipt ? (
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className="deft-btn deft-btn-ghost">
            Close
          </button>
          <button type="button" onClick={() => { void copyAsJson(); }} data-testid="receipt-copy-json" className="deft-btn deft-btn-primary">
            {copied ? 'Copied!' : 'Copy as JSON'}
          </button>
        </div>
      ) : undefined}
    >
      <div data-testid="receipt-viewer-modal" className="min-w-0 text-[13px]" style={{ color: 'var(--on-surface)' }}>
        {loading && (
          <div role="status" aria-label="Loading receipt..." className="flex flex-col gap-3">
            <div aria-hidden="true" className="skeleton h-6 w-1/2" />
            <div aria-hidden="true" className="skeleton h-16 w-full" />
          </div>
        )}

        {error && (
          <p role="alert" style={{ color: 'var(--on-surface-variant)' }} data-testid="receipt-error">
            {error}
          </p>
        )}

        {receipt && decisionStyle && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="deft-chip min-w-0 truncate font-mono">{receipt.action_name}</span>
              <span className={PILL} style={{ background: decisionStyle.bg, color: decisionStyle.fg }}>
                {decisionStyle.label}
              </span>
              <span
                className={PILL}
                data-testid="receipt-verified-pill"
                style={verified
                  ? { background: 'var(--status-done-bg)', color: 'var(--status-done-fg)' }
                  : { background: 'var(--status-blocked-bg)', color: 'var(--status-blocked-fg)' }}
              >
                {verified ? 'Verified' : 'Tampered'}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <MetaField label="Proposer">
                <span style={{ color: 'var(--foreground)' }}>
                  {receipt.proposer === 'unknown' ? 'An agent' : receipt.proposer_name ?? receipt.proposer}
                  {receipt.proposer !== 'unknown' && <span className="ml-1" style={{ color: 'var(--muted)' }}>({receipt.proposer})</span>}
                </span>
              </MetaField>
              <MetaField label="Approver">
                {receipt.approver_name ?? (receipt.approver_id ? 'unknown user' : '—')}
              </MetaField>
              <MetaField label="Signed at">{new Date(receipt.signed_at).toLocaleString()}</MetaField>
              <MetaField label="Action ID">
                <span className="font-mono text-[12px]">{receipt.action_id.slice(0, 12)}...</span>
              </MetaField>
            </div>

            {receipt.decision_reason && (
              <MetaField label="Decision reason">{receipt.decision_reason}</MetaField>
            )}

            <Collapsible label="Params" open={showParams} onToggle={() => setShowParams((v) => !v)}>
              <pre data-testid="receipt-params" className={CODE} style={CODE_GROUND}>
                {JSON.stringify(receipt.action_params_json, null, 2)}
              </pre>
            </Collapsible>

            {receipt.result_json != null && (
              <Collapsible label="Result" open={showResult} onToggle={() => setShowResult((v) => !v)}>
                <pre className={CODE} style={CODE_GROUND}>
                  {JSON.stringify(receipt.result_json, null, 2)}
                </pre>
              </Collapsible>
            )}

            <MetaField label="Signature (HMAC-SHA256)">
              <span className="break-all font-mono text-[12px]" data-testid="receipt-signature">
                {receipt.signature_hmac}
              </span>
            </MetaField>
          </div>
        )}
      </div>
    </AppDialog>
  );
}

const PILL = 'inline-flex items-center rounded-full px-2.5 py-0.5 text-[12px] font-medium';
const CODE = 'max-h-64 overflow-auto rounded-md p-3 font-mono text-[12px]';
const CODE_GROUND = { background: 'var(--surface-container-low)' } as const;

function MetaField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="deft-label mb-0.5">{label}</div>
      <div className="min-w-0 break-words">{children}</div>
    </div>
  );
}

function Collapsible({
  label,
  open,
  onToggle,
  children,
}: {
  label: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="min-w-0">
      <button type="button" aria-expanded={open} onClick={onToggle} className="deft-btn deft-btn-ghost deft-btn-sm -ml-2.5 mb-1">
        <Chevron size={14} aria-hidden="true" />
        {label}
      </button>
      {open && children}
    </div>
  );
}
