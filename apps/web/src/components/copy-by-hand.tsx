'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { AppDialog } from '@/components/overlay-primitives';
import { useAuth } from '@/lib/auth-context';
import { onCopyRefused } from '@/lib/copy-text';

/** What a Copy button could not copy (lib/copy-text.ts), selected. It goes when the page, the person or the button that asked for it does. */
export function CopyByHand() {
  const [text, setText] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const button = useRef<Element | null>(null);
  const pathname = usePathname();
  const person = useAuth().user?.id;

  useEffect(() => onCopyRefused((refused) => {
    const active = document.activeElement;
    // A menu closes once its item is chosen.
    button.current = active?.closest('[role="menu"]') ? null : active;
    setText(refused);
  }), []);
  useEffect(() => setText(null), [pathname, person]);
  useEffect(() => {
    const asked = button.current;
    if (text === null || !asked?.isConnected) return;
    const gone = new MutationObserver(() => { if (!asked.isConnected) setText(null); });
    gone.observe(document.body, { childList: true, subtree: true });
    return () => gone.disconnect();
  }, [text]);

  if (text === null) return null;
  const close = () => setText(null);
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
        onFocus={(event) => event.currentTarget.select()}
        className="deft-input w-full resize-none break-all font-mono"
      />
    </AppDialog>
  );
}
