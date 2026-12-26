'use client';

import { useEffect } from 'react';
import { dismissToastsAbout, useToast } from '@/components/toast';
import { copyFromMessage, dropCopyByHand } from '@/lib/copy-text';
import { changesLostMessage, mayStillRead, onChangesLost, takeBackLostChanges } from '@/lib/lost-changes';

/** Says that a document's last changes were not saved, on whatever screen is open, with its text to copy where there is one, for as long as it may be read. Rendered once by the (app) layout. */
export function LostChangesNotice() {
  const showToast = useToast();
  useEffect(() => {
    /** The messages whose text may still be given out, and their documents. */
    const offered = new Map<object, string>();
    return onChangesLost((lost, document) => {
      if (lost.text) offered.set(lost, document);
      showToast({
        message: changesLostMessage(lost),
        tone: 'error',
        ...(lost.text ? { about: document, action: { label: 'Copy its text', run: async () => {
          // The access can have ended without this page hearing of it.
          if (!await mayStillRead(document)) {
            takeBackLostChanges(document);
            dropCopyByHand();
          }
          if (offered.has(lost)) return copyFromMessage(lost.text);
        } } } : {}),
      });
    }, (document) => {
      for (const [lost, of] of offered) if (of === document) offered.delete(lost);
      dismissToastsAbout(document);
    });
  }, [showToast]);
  return null;
}
