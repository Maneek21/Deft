'use client';

import { useCallback, useEffect, useRef, type Ref } from 'react';
import { deftSays, heardFromApp, type SaidByApp, type SaidByDeft } from '@/lib/address-app-words';
import { holderAddress } from '@/lib/app-holder';

/**
 * The words with the app at `origin`, which is in the one frame of the holder in `frame`. Heard is only what that window
 * says from that address, and only it is told anything: the window is looked up each time, not kept.
 */
export function useAppWords(origin: string, onSaid: (said: SaidByApp) => void) {
  const frame = useRef<HTMLIFrameElement>(null);
  const appWindow = useCallback((): Window | null => frame.current?.contentWindow?.[0] ?? null, []);
  const latest = useRef(onSaid);
  useEffect(() => { latest.current = onSaid; });
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== origin || !event.source || event.source !== appWindow()) return;
      const said = heardFromApp(event.data);
      if (said) latest.current(said);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [origin, appWindow]);
  const tell = useCallback((words: SaidByDeft) => { appWindow()?.postMessage(deftSays(words), origin); }, [origin, appWindow]);
  return { frame, tell };
}

/** The holder in a frame. `onEmpty`: it came without the app, because the browser does not say what it asks for. */
export function AppHolder({ frame, origin, title, onEmpty, hidden = false }: { frame: Ref<HTMLIFrameElement>; origin: string; title: string; onEmpty: () => void; hidden?: boolean }) {
  return (
    <iframe
      ref={frame}
      src={holderAddress(origin)}
      title={title}
      allow="clipboard-write"
      onLoad={(event) => { if (!event.currentTarget.contentDocument?.querySelector('iframe')) onEmpty(); }}
      className="absolute inset-0 h-full w-full border-0"
      style={{ visibility: hidden ? 'hidden' : undefined }}
    />
  );
}
