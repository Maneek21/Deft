import { useCallback, useEffect, useRef } from 'react';
import { onUnsavedAsked } from './unsaved-changes';

/** The screens with something that is not saved, the one opened last at the end. */
const askers: ((leave: () => void) => boolean)[] = [];
/**
 * For a way out that is neither a link nor Back (Quick Find): `leave` is done at once, or once the person has agreed to
 * lose what is not saved. True when they are asked.
 */
export function leaveScreen(leave: () => void): boolean {
  if (askers.at(-1)?.(leave)) return true;
  leave();
  return false;
}

/**
 * While `changed`, nothing leaves the screen without a question: a link anywhere in the app and the browser's Back or
 * Forward give `ask` what they would do, and closing or reloading the browser tab gets the browser's own question.
 * Log out names it too, by its `kind` (lib/unsaved-changes.ts). What the screen itself does to leave asks by itself. The function returned lets the next step pass: the person agreed.
 */
export function useLeaveQuestion(changed: boolean, ask: (leave: () => void) => void, kind: 'page' | 'event' = 'page'): () => void {
  const asks = useRef(false);

  useEffect(() => {
    if (!changed) return;
    asks.current = true;
    const navigation = 'navigation' in window ? window.navigation : null;

    const unload = (event: BeforeUnloadEvent) => {
      if (asks.current) { event.preventDefault(); event.returnValue = ''; }
    };
    const click = (event: MouseEvent) => {
      if (!asks.current || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
      const to = new URL(link.href, window.location.href);
      // Another site is a page load, which `unload` asks about. A place on this same page leaves nothing.
      if (to.origin !== window.location.origin || (to.pathname === window.location.pathname && to.search === window.location.search)) return;
      event.preventDefault();
      event.stopPropagation();
      ask(() => { if (link.isConnected) link.click(); else window.location.assign(to); });
    };
    // Back and Forward, before the step is taken: `popstate` comes after it, and to the router first. A step to another
    // document is a page load again, and one the browser does not let a page stop is not asked about.
    const step = (event: NavigateEvent) => {
      if (!asks.current || event.navigationType !== 'traverse' || !event.cancelable || !event.destination.sameDocument) return;
      const steps = event.destination.index - (navigation?.currentEntry?.index ?? 0);
      event.preventDefault();
      ask(() => window.history.go(steps));
    };

    const asker = (leave: () => void) => { if (asks.current) ask(leave); return asks.current; };
    askers.push(asker);
    const stopSaying = onUnsavedAsked(() => (asks.current ? [{ kind }] : []));
    window.addEventListener('beforeunload', unload);
    document.addEventListener('click', click, true);
    navigation?.addEventListener('navigate', step);
    return () => {
      asks.current = false;
      askers.splice(askers.indexOf(asker), 1);
      stopSaying();
      window.removeEventListener('beforeunload', unload);
      document.removeEventListener('click', click, true);
      navigation?.removeEventListener('navigate', step);
    };
  }, [changed, ask, kind]);

  return useCallback(() => { asks.current = false; }, []);
}
