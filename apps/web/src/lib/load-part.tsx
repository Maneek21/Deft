'use client';

import { createElement, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { useToast } from '@/components/toast';

/** What to say when a part of the app cannot be fetched: most often the server was updated while this tab stayed open. */
export const PART_MISSING = 'This part of Deft did not load. Try again. If that does not help, reload the page: Deft may have been updated.';

/** Fetches a part, and once more if that failed: a connection that dropped for a moment is not worth a message. */
export async function loadPart<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return load();
  }
}

/** The same, with one fetch for everyone who asks. One that failed is forgotten: whoever asks next starts a new one. */
export function loadPartOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let fetching: Promise<T> | null = null;
  return () => {
    fetching ??= loadPart(load).catch((error) => {
      fetching = null;
      throw error;
    });
    return fetching;
  };
}

type PartProps = {
  /** Opens it again, as its button does: what "Try again" does after it was closed because it did not load. */
  onReopen?: () => void;
  /** Told true while the part is on its way, and false once it is there or no longer wanted. */
  onLoading?: (loading: boolean) => void;
};
type Part<P> = ComponentType<P & PartProps> & {
  /** Fetches it ahead of its opening, for example while the pointer is over its button. */
  preload: () => void;
  /** Fetches it, for a caller that has something to keep until the part is there. Rejects when it cannot be fetched. */
  load: () => Promise<void>;
};

/**
 * A panel, dialog or tab whose code is fetched when it is first shown. Once fetched it is drawn with its
 * parent, without a wait. Until then it draws `loading` (nothing for a dialog, so no empty one shows), and Escape closes it.
 * If it cannot be fetched, a notice offers to try again or to reload the page. A part with `onClose` is closed first, so
 * that its button works again; one without draws the notice in its own place.
 */
export function partOnDemand<P extends object>(load: () => Promise<ComponentType<P>>, loading: ReactNode = null): Part<P> {
  let Loaded: ComponentType<P> | null = null;
  const fetchOnce = loadPartOnce(load);
  const fetchPart = async () => { Loaded = await fetchOnce(); };
  function PartOnDemand(props: P & PartProps) {
    const [state, setState] = useState<'loading' | 'ready' | 'missing'>(Loaded ? 'ready' : 'loading');
    const toast = useToast();
    const latest = useRef({ toast, close: undefined as (() => void) | undefined, reopen: props.onReopen, tell: props.onLoading });
    useEffect(() => {
      latest.current = { toast, close: (props as { onClose?: () => void }).onClose, reopen: props.onReopen, tell: props.onLoading };
    });
    useEffect(() => {
      if (state !== 'loading') return;
      let gone = false;
      latest.current.tell?.(true);
      fetchPart().then(
        () => { if (!gone) setState('ready'); },
        () => {
          if (gone) return;
          const { close, reopen, toast: say } = latest.current;
          if (!close) return setState('missing');
          say({
            message: PART_MISSING, tone: 'error', once: 'part-missing',
            action: { label: 'Try again', run: async () => (reopen ? reopen() : fetchPart()) },
            second: { label: 'Reload', run: () => window.location.reload() },
          });
          close();
        },
      );
      const onKey = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !latest.current.close) return;
        event.preventDefault();
        latest.current.close();
      };
      document.addEventListener('keydown', onKey);
      return () => {
        gone = true;
        latest.current.tell?.(false);
        document.removeEventListener('keydown', onKey);
      };
    }, [state]);
    if (state === 'missing') {
      return (
        <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
          {PART_MISSING}
          <button type="button" onClick={() => setState('loading')} className="deft-btn deft-btn-secondary deft-btn-sm">Try again</button>
          <button type="button" onClick={() => window.location.reload()} className="deft-btn deft-btn-secondary deft-btn-sm">Reload</button>
        </div>
      );
    }
    return state === 'ready' && Loaded ? createElement(Loaded, props) : loading;
  }
  return Object.assign(PartOnDemand, { load: fetchPart, preload: () => { void fetchPart().catch(() => {}); } });
}
