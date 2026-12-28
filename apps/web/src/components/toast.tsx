'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { AlertCircle, X } from 'lucide-react';
import { useAuth } from '@/lib/auth-context';

export type ToastInput = {
  message: string;
  tone?: 'info' | 'error';
  /** One thing to do about it. When it fails, the toast says so and stays, to try again; when it answers `'stay'`, it stays as it was. */
  action?: { label: string; run: () => Promise<void | 'stay'> };
  /** Another way out, beside `action`. */
  second?: { label: string; run: () => void };
  /** Takes the place of a toast already on screen with the same name, so that pressing a button again does not stack them. */
  once?: string;
  /** What it is about, for `dismissToastsAbout`. */
  about?: string;
};
type Toast = ToastInput & { id: number; /** The keyboard is or was on it, or its action is running, or failed and can be tried again. */ kept?: boolean; /** The pointer is on it. */ pointed?: boolean };

/** How long a toast stays, unless it is an error, its action is running or failed, or someone is on it. */
export const TOAST_MS = 6000;
const TOAST_MAX = 3;

const NONE: readonly Toast[] = [];
let toasts = NONE;
/** The person whose screen shows toasts now; undefined while nobody's does. */
let reader: string | undefined;
let nextId = 1;
const listeners = new Set<() => void>();

function set(next: readonly Toast[]) {
  toasts = next;
  listeners.forEach((listener) => listener());
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const dismiss = (id: number) => set(toasts.filter((toast) => toast.id !== id));
/** Takes away what is on screen about something the person may not see any more. */
export const dismissToastsAbout = (about: string) => set(toasts.filter((toast) => toast.about !== about));
const mark = (id: number, how: Pick<Toast, 'kept' | 'pointed'>) => set(toasts.map((toast) => (toast.id === id ? { ...toast, ...how } : toast)));
/** Whether the message of this `once` name is on the screen. */
export const isToastShown = (once: string): boolean => toasts.some((toast) => toast.once === once);
/** The `once` names of the messages on the screen. */
export const shownToasts = (): string[] => toasts.flatMap((toast) => toast.once ?? []);
/** Takes a message away that something newer has made pointless, by its `once` name. Whether there was one. */
export function withdrawToast(once: string): boolean {
  const there = isToastShown(once);
  if (there) set(toasts.filter((toast) => toast.once !== once));
  return there;
}
function show(person: string | undefined, toast: ToastInput) {
  // Something that ends after its person has signed out is nobody else's business.
  if (!person || person !== reader) return;
  const others = toasts.filter((one) => !(toast.once && one.once === toast.once));
  // Over three, the oldest that only said something makes room. Errors and the like all stay: the column scrolls.
  const old = others.length < TOAST_MAX ? undefined : others.find((one) => one.tone !== 'error' && !one.kept && !one.pointed);
  set([...others.filter((one) => one !== old), { ...toast, id: nextId++ }]);
}

/** Says something in passing to the person signed in, in the shell's bottom notice column: "Post undone", or an error with "Try again". */
export function useToast(): (toast: ToastInput) => void {
  const person = useAuth().user?.id;
  return useCallback((toast) => show(person, toast), [person]);
}

/** The toasts on screen. Rendered once by the (app) layout, in the bottom notice column, keyed by the signed-in person. */
export function Toasts() {
  const person = useAuth().user?.id;
  const current = useSyncExternalStore(subscribe, () => toasts, () => NONE);
  const region = useRef<HTMLDivElement>(null);
  // Where the keyboard was before it came here.
  const before = useRef<HTMLElement | null>(null);
  useEffect(() => {
    reader = person;
    return () => {
      reader = undefined;
      set(NONE);
    };
  }, [person]);
  return (
    // Always on the page, so that what arrives is announced; while empty it takes no gap in the column.
    <div
      ref={region}
      role="region"
      aria-label="Messages"
      aria-live="polite"
      onFocus={({ relatedTarget }) => { if (relatedTarget instanceof HTMLElement && !region.current?.contains(relatedTarget)) before.current = relatedTarget; }}
      className="flex flex-shrink-0 flex-col gap-2 empty:absolute"
    >
      {current.map((toast) => <ToastCard key={toast.id} toast={toast} before={before} />)}
    </div>
  );
}

function ToastCard({ toast, before }: { toast: Toast; before: RefObject<HTMLElement | null> }) {
  const { id, message, tone = 'info', action, second } = toast;
  const card = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'ready' | 'running' | 'failed'>('ready');
  const [reason, setReason] = useState('');
  const [focused, setFocused] = useState(false);
  const running = useRef(false);
  const stays = tone === 'error' || state !== 'ready' || toast.pointed || focused;

  useEffect(() => {
    if (stays) return;
    const timer = setTimeout(() => dismiss(id), TOAST_MS);
    return () => clearTimeout(timer);
  }, [stays, id]);

  /** The keyboard goes on to the next message, or back to where it came from; after a click, always back. */
  const close = (byKeyboard: boolean) => {
    if (card.current?.contains(document.activeElement)) {
      const next = card.current.nextElementSibling ?? card.current.previousElementSibling;
      (byKeyboard && next ? next.querySelector<HTMLElement>('[data-toast-close]') : before.current)?.focus();
    }
    dismiss(id);
  };

  const run = async (byKeyboard: boolean) => {
    if (!action || running.current) return;
    running.current = true;
    setState('running');
    mark(id, { kept: true });
    try {
      if ((await action.run()) === 'stay') setState('ready');
      else close(byKeyboard);
    } catch (error) {
      const said = (error as { message?: unknown } | null)?.message;
      setReason(typeof said === 'string' ? said : '');
      setState('failed');
    } finally {
      running.current = false;
    }
  };

  const wrong = tone === 'error' || state === 'failed';
  const actionButton = action && (
    <button
      type="button"
      onClick={(event) => { void run(event.detail === 0); }}
      // Not disabled: that would lose the keyboard's place.
      aria-disabled={state === 'running'}
      aria-busy={state === 'running'}
      className="deft-control deft-control-sm flex-shrink-0 rounded-lg px-2.5 text-[13px] font-medium aria-disabled:cursor-wait aria-disabled:opacity-60"
      style={{ color: 'var(--primary)' }}
    >
      {state === 'failed' ? 'Try again' : action.label}
    </button>
  );
  return (
    <div
      ref={card}
      data-toast
      role={tone === 'error' ? 'alert' : undefined}
      onMouseEnter={() => mark(id, { pointed: true })}
      onMouseLeave={() => mark(id, { pointed: false })}
      onFocus={() => { setFocused(true); if (!toast.kept) mark(id, { kept: true }); }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false); }}
      className="deft-motion-rise pointer-events-auto flex items-center gap-2 rounded-xl py-1.5 pl-3.5 pr-1.5 text-[13px]"
      style={{
        background: 'var(--surface-container)',
        border: '1px solid var(--ghost-border)',
        boxShadow: 'var(--shadow-pop)',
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
        {/* Two of them do not fit beside the words. */}
        {second && (
          <div className="-ml-2.5 flex flex-wrap gap-1">
            {actionButton}
            <button type="button" onClick={second.run} className="deft-control deft-control-sm rounded-lg px-2.5 text-[13px] font-medium" style={{ color: 'var(--primary)' }}>
              {second.label}
            </button>
          </div>
        )}
      </div>
      {!second && actionButton}
      <button
        type="button"
        data-toast-close
        // Not while its action runs: how that ends would never be said.
        onClick={(event) => { if (!running.current) close(event.detail === 0); }}
        aria-disabled={state === 'running'}
        aria-label="Dismiss message"
        className="deft-control deft-control-sm flex flex-shrink-0 items-center justify-center rounded-lg aria-disabled:cursor-wait aria-disabled:opacity-60"
        style={{ color: 'var(--on-surface-variant)' }}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
