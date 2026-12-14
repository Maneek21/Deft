'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AlertCircle, X } from 'lucide-react';

export type ToastInput = {
  message: string;
  tone?: 'info' | 'error';
  /** One thing to do about it. When it fails, the toast says so and stays, to try again. */
  action?: { label: string; run: () => Promise<void> };
};
type Toast = ToastInput & { id: number; /** Its action is running, or failed and can be tried again. */ kept?: boolean };

/** How long a toast stays, unless it is an error, its action is running or failed, or someone is on it. */
export const TOAST_MS = 6000;
const TOAST_MAX = 3;

const NONE: readonly Toast[] = [];
let toasts = NONE;
let nextId = 1;
const listeners = new Set<() => void>();

function set(next: readonly Toast[]) {
  toasts = next;
  listeners.forEach((listener) => listener());
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const dismiss = (id: number) => set(toasts.filter((toast) => toast.id !== id));
const keep = (id: number) => set(toasts.map((toast) => (toast.id === id ? { ...toast, kept: true } : toast)));
function show(toast: ToastInput) {
  const next = [...toasts, { ...toast, id: nextId++ }];
  // Over three, the oldest that only said something goes first.
  if (next.length > TOAST_MAX) next.splice(Math.max(0, next.findIndex((old) => old.tone !== 'error' && !old.kept)), 1);
  set(next);
}

/** Says something in passing, in the shell's bottom notice column: "Post undone", or an error with "Try again". */
export function useToast(): (toast: ToastInput) => void {
  return show;
}

/** The toasts on screen. Rendered once by the (app) layout, in the bottom notice column, keyed by the signed-in person. */
export function Toasts() {
  const current = useSyncExternalStore(subscribe, () => toasts, () => NONE);
  // Nothing said to one person is left for the next to sign in here.
  useEffect(() => () => set(NONE), []);
  return (
    // Always on the page, so that what arrives is announced; while empty it takes no gap in the column.
    <div role="region" aria-label="Messages" aria-live="polite" className="flex flex-shrink-0 flex-col gap-2 empty:absolute">
      {current.map((toast) => <ToastCard key={toast.id} toast={toast} />)}
    </div>
  );
}

function ToastCard({ toast }: { toast: Toast }) {
  const { id, message, tone = 'info', action } = toast;
  const [state, setState] = useState<'ready' | 'running' | 'failed'>('ready');
  const [reason, setReason] = useState('');
  const [held, setHeld] = useState({ pointer: false, focus: false });
  const running = useRef(false);
  const stays = tone === 'error' || state !== 'ready' || held.pointer || held.focus;

  useEffect(() => {
    if (stays) return;
    const timer = setTimeout(() => dismiss(id), TOAST_MS);
    return () => clearTimeout(timer);
  }, [stays, id]);

  const run = async () => {
    if (!action || running.current) return;
    running.current = true;
    setState('running');
    keep(id);
    try {
      await action.run();
      dismiss(id);
    } catch (error) {
      const said = (error as { message?: unknown } | null)?.message;
      setReason(typeof said === 'string' ? said : '');
      setState('failed');
    } finally {
      running.current = false;
    }
  };

  const wrong = tone === 'error' || state === 'failed';
  return (
    <div
      data-toast
      role={tone === 'error' ? 'alert' : undefined}
      onMouseEnter={() => setHeld((now) => ({ ...now, pointer: true }))}
      onMouseLeave={() => setHeld((now) => ({ ...now, pointer: false }))}
      onFocus={() => setHeld((now) => ({ ...now, focus: true }))}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHeld((now) => ({ ...now, focus: false })); }}
      className="pointer-events-auto flex items-center gap-2 rounded-xl py-1.5 pl-3.5 pr-1.5 text-[13px]"
      style={{
        background: 'var(--surface-container-highest, var(--card-bg))',
        border: `1px solid ${wrong ? 'var(--status-red)' : 'var(--border)'}`,
        boxShadow: 'var(--shadow-lg)',
        color: 'var(--on-surface)',
      }}
    >
      {wrong && <AlertCircle size={16} className="flex-shrink-0" style={{ color: 'var(--status-red)' }} aria-hidden="true" />}
      <div className="min-w-0 flex-1 break-words py-1">
        {message}
        {state === 'failed' && action && (
          <p role="alert" className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            {`“${action.label}” did not work. ${reason}`.trim()}
          </p>
        )}
      </div>
      {action && (
        <button
          type="button"
          onClick={() => { void run(); }}
          disabled={state === 'running'}
          aria-busy={state === 'running'}
          className="deft-control deft-control-sm flex-shrink-0 rounded-lg px-2.5 text-[13px] font-medium disabled:cursor-wait disabled:opacity-60"
          style={{ color: 'var(--primary)' }}
        >
          {state === 'failed' ? 'Try again' : action.label}
        </button>
      )}
      <button
        type="button"
        onClick={() => dismiss(id)}
        aria-label="Dismiss message"
        className="deft-control deft-control-sm flex flex-shrink-0 items-center justify-center rounded-lg"
        style={{ color: 'var(--on-surface-variant)' }}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
