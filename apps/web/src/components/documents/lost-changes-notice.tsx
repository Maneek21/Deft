'use client';

import { useEffect } from 'react';
import { dismissToastsAbout, useToast } from '@/components/toast';
import { copyFromMessage } from '@/lib/copy-text';
import { changesLostMessage, onChangesLost } from '@/lib/lost-changes';

/** Says that a document's last changes were not saved, on whatever screen is open, with its text to copy where there is one, for as long as it may be read. Rendered once by the (app) layout. */
export function LostChangesNotice() {
  const showToast = useToast();
  useEffect(() => onChangesLost((lost, document) => showToast({
    message: changesLostMessage(lost),
    tone: 'error',
    ...(lost.text ? { about: document, action: { label: 'Copy its text', run: () => copyFromMessage(lost.text) } } : {}),
  }), dismissToastsAbout), [showToast]);
  return null;
}
