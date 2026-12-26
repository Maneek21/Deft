'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { AppDialog } from '@/components/overlay-primitives';
import { useAuth } from '@/lib/auth-context';
import { onCopyDropped, onCopyRefused, selectAll } from '@/lib/copy-text';

/** What was pressed: its control, none for one that closes by itself (an item of a menu, or marked `data-closes-itself`), and where. */
type Press = { control: Element | null; place: number };

const pressOf = (control: Element | null, place: number): Press => ({ control: control?.closest('[role="menu"], [data-closes-itself]') ? null : control, place });

/**
 * What a Copy button could not copy (lib/copy-text.ts), selected. It goes with the button that asked for it, the page,
 * the room, task or page that the address names, the access to it (`dropCopyByHand`), the session and the person, and
 * does not come after that.
 */
export function CopyByHand() {
  const [shown, setShown] = useState<{ text: string; control: Element | null } | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  /** Counts the places and sessions that were here. */
  const place = useRef(0);
  const pathname = usePathname();
  const query = useSearchParams();
  const open = ['space', 'task', 'slug'].map((name) => query?.get(name) ?? '').join('\n');
  const { user, sessionCacheScope } = useAuth();

  useEffect(() => {
    let last: Press | null = null;
    // Not the focus: Safari gives a pressed button none. The keyboard presses a button with a click too, right after its key.
    const onClick = ({ target }: MouseEvent) => {
      last = pressOf((target instanceof Element && target.closest('button, a, [role="button"], [role^="menuitem"]')) || document.activeElement, place.current);
    };
    const onKey = () => { last = null; };
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    const forget = onCopyRefused(() => {
      const press = last ?? pressOf(document.activeElement, place.current);
      return (text) => {
        const { control } = press;
        if (press.place !== place.current || (control && !control.isConnected)) return false;
        setShown({ text, control });
        return true;
      };
    });
    const stop = onCopyDropped(() => { place.current += 1; setShown(null); });
    return () => {
      // A copy that is refused after this shows nothing.
      place.current += 1;
      stop();
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      forget();
    };
  }, []);
  useEffect(() => { place.current += 1; setShown(null); }, [pathname, open, user?.id, sessionCacheScope]);
  useEffect(() => {
    const control = shown?.control;
    if (!control) return;
    const look = () => { if (!control.isConnected) setShown(null); };
    const gone = new MutationObserver(look);
    gone.observe(document.body, { childList: true, subtree: true });
    // It may have gone before anything watched it.
    look();
    return () => gone.disconnect();
  }, [shown]);

  if (!shown) return null;
  const { text } = shown;
  const close = () => setShown(null);
  return (
    <AppDialog
      onClose={close}
      title="Couldn’t copy"
      description="Your browser did not allow it. The text is selected here: copy it yourself."
      initialFocusRef={field}
      footer={<div className="flex justify-end"><button type="button" className="deft-btn deft-btn-secondary" onClick={close}>Close</button></div>}
    >
      <textarea
        ref={field}
        readOnly
        value={text}
        rows={Math.min(8, Math.max(3, text.split('\n').length))}
        aria-label="Text to copy"
        onFocus={(event) => selectAll(event.currentTarget)}
        className="deft-input w-full resize-none break-all font-mono"
      />
    </AppDialog>
  );
}
