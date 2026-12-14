'use client';
/**
 * Phase 10 — ConfirmDangerous typed-confirmation modal.
 *
 * Used anywhere a destructive action needs a speed-bump beyond a plain
 * "Are you sure?" dialog. The user must type a specific `confirmWord` —
 * the employee slug, the word "AUTONOMOUS", the org name, etc. — and the
 * confirm button stays disabled until the input matches exactly.
 *
 * Matching is case-SENSITIVE. If you want a case-insensitive flow, convert
 * the word upstream before passing it in.
 *
 * It is an AppDialog: focus moves to the input and stays inside, and goes back
 * to what opened it.
 *
 * Keyboard:
 *   - Escape    → close (unless in-flight)
 *   - Enter     → submit, but only when the input matches and not in-flight
 *
 * Variants:
 *   - "warning" for cautionary but reversible actions (e.g. trust-level
 *     upgrade): the main button
 *   - "danger" for destructive actions (employee delete, org delete): the
 *     red button
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import { AppDialog } from './overlay-primitives';

export type ConfirmDangerousVariant = 'warning' | 'danger';

type Props = {
  open: boolean;
  onClose: () => void;
  title: string;
  body: ReactNode;
  /** Exact string the user has to type to unlock the confirm button. */
  confirmWord: string;
  confirmLabel: string;
  cancelLabel?: string;
  variant?: ConfirmDangerousVariant;
  /** Async handler; the modal shows a spinner while it resolves. */
  onConfirm: () => Promise<void>;
  /** Optional data-testid prefix, used by audits. */
  testId?: string;
};

export function ConfirmDangerous({
  open,
  onClose,
  title,
  body,
  confirmWord,
  confirmLabel,
  cancelLabel = 'Cancel',
  variant = 'warning',
  onConfirm,
  testId = 'confirm-dangerous',
}: Props) {
  const [typed, setTyped] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const inputId = useId();

  useEffect(() => {
    if (open) return;
    setTyped('');
    setSubmitting(false);
    setError(null);
  }, [open]);

  // Both buttons are off while the action runs, so the focus waits in the field, which is read-only then: the keyboard
  // never leaves the dialog.
  useEffect(() => { if (submitting || error) inputRef.current?.focus(); }, [submitting, error]);

  const matches = typed === confirmWord;
  const close = () => { if (!submitting) onClose(); };

  const submit = async () => {
    if (!matches || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onConfirm();
      // Parent is expected to close on success; we also reset internal state.
      setSubmitting(false);
      setTyped('');
      onClose();
    } catch (err: any) {
      setSubmitting(false);
      setError(
        typeof err?.message === 'string' ? err.message : 'Failed to complete action',
      );
    }
  };

  return (
    <AppDialog
      open={open}
      onClose={close}
      title={title}
      danger={variant === 'danger'}
      width={460}
      initialFocusRef={inputRef}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={close} disabled={submitting} className="deft-btn deft-btn-secondary" data-testid={`${testId}-cancel`}>
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!matches || submitting}
            aria-busy={submitting}
            className={`deft-btn ${variant === 'danger' ? 'deft-btn-danger' : 'deft-btn-primary'}`}
            data-testid={`${testId}-confirm`}
          >
            {submitting ? 'Working…' : confirmLabel}
          </button>
        </div>
      }
    >
      <div className="flex flex-col gap-4" data-testid={testId}>
        <div className="text-[13px] leading-relaxed text-[var(--on-surface-variant)]">{body}</div>
        <div>
          <label htmlFor={inputId} className="deft-label mb-1.5 block">
            Type <span className="font-mono font-semibold text-[var(--on-surface)] [overflow-wrap:anywhere]">{confirmWord}</span> to confirm
          </label>
          <div className="relative">
            <input
              ref={inputRef}
              id={inputId}
              type="text"
              value={typed}
              readOnly={submitting}
              data-matched={matches || undefined}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && matches && !submitting) {
                  e.preventDefault();
                  void submit();
                }
              }}
              placeholder={confirmWord}
              autoComplete="off"
              spellCheck={false}
              className="deft-input pr-9 font-mono"
              data-testid={`${testId}-input`}
            />
            {matches && <Check size={16} aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[var(--status-done-fg)]" />}
          </div>
        </div>
        {error && (
          <div role="alert" className="rounded-[var(--radius-md)] bg-[var(--error-container)] px-3 py-2 text-[12px] text-[var(--on-error-container)]" data-testid={`${testId}-error`}>
            {error}
          </div>
        )}
      </div>
    </AppDialog>
  );
}
