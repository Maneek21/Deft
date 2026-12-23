'use client';

import { createElement, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { useToast } from '@/components/toast';

/** What to say when a part of the app cannot be fetched: most often the server was updated while this tab stayed open. */
export const PART_MISSING = 'This part of Deft did not load. Deft may have been updated: reload the page, then try again.';

/** Fetches a part, and once more if that failed: a connection that dropped for a moment is not worth a message. */
export async function loadPart<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return load();
  }
}

type Part<P> = ComponentType<P> & {
  /** Fetches it ahead of its opening, for example while the pointer is over its button. */
  preload: () => void;
};

/**
 * A panel, dialog or tab whose code is fetched when it is first shown. Once fetched it is drawn with its
 * parent, without a wait. Until then it draws `loading` (nothing for a dialog, so no empty one shows), and Escape closes it.
 * If it cannot be fetched, a notice offers to reload the page. A part with `onClose` is closed first, so that its button
 * works again; one without draws the notice in its own place.
 */
export function partOnDemand<P extends object>(load: () => Promise<ComponentType<P>>, loading: ReactNode = null): Part<P> {
  let Loaded: ComponentType<P> | null = null;
  const fetchPart = async () => {
    if (!Loaded) Loaded = await loadPart(load);
  };
  function PartOnDemand(props: P) {
    const [state, setState] = useState<'loading' | 'ready' | 'missing'>(Loaded ? 'ready' : 'loading');
    const toast = useToast();
    const latest = useRef({ toast, close: undefined as (() => void) | undefined });
    useEffect(() => {
      latest.current = { toast, close: (props as { onClose?: () => void }).onClose };
    });
    useEffect(() => {
      if (state !== 'loading') return;
      let gone = false;
      fetchPart().then(
        () => { if (!gone) setState('ready'); },
        () => {
          if (gone) return;
          const { close, toast: say } = latest.current;
          if (!close) return setState('missing');
          say({ message: PART_MISSING, tone: 'error', once: 'part-missing', action: { label: 'Reload', run: async () => window.location.reload() } });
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
        document.removeEventListener('keydown', onKey);
      };
    }, [state]);
    if (state === 'missing') {
      return (
        <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
          {PART_MISSING}
          <button type="button" onClick={() => window.location.reload()} className="deft-btn deft-btn-secondary deft-btn-sm">Reload</button>
        </div>
      );
    }
    return state === 'ready' && Loaded ? createElement(Loaded, props) : loading;
  }
  return Object.assign(PartOnDemand, { preload: () => { void fetchPart().catch(() => {}); } });
}
