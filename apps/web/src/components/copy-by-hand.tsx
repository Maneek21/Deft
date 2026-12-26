'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { AppDialog } from '@/components/overlay-primitives';
import { useAuth } from '@/lib/auth-context';
import { onCopyRefused, selectAll } from '@/lib/copy-text';

/** What was pressed: its control, none for one that is chosen (a menu closes once its item is), and where. */
type Press = { control: Element | null; place: number; over: Promise<void> };

function pressOf(control: Element | null, place: number): Press {
  const press: Press = { control: control?.closest('[role="menu"]') ? null : control, place, over: Promise.resolve() };
  // What goes with the press itself was chosen too, from a sheet that closed.
  press.over = new Promise((resolve) => setTimeout(() => { if (!control?.isConnected) press.control = null; resolve(); }));
  return press;
}

/** What a Copy button could not copy (lib/copy-text.ts), selected. It goes when the page, the person or the button that asked for it does, and does not come after that. */
export function CopyByHand() {
  const [shown, setShown] = useState<{ text: string; control: Element | null } | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  /** Counts the pages and persons that were here. */
  const place = useRef(0);
  const pathname = usePathname();
  const person = useAuth().user?.id;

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
      return async (text) => {
        await press.over;
        const { control } = press;
        if (press.place !== place.current || (control && !control.isConnected)) return false;
        setShown({ text, control });
        return true;
      };
    });
    return () => {
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      forget();
    };
  }, []);
  useEffect(() => { place.current += 1; setShown(null); }, [pathname, person]);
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
