'use client';

import { useEffect } from 'react';
import { useToast } from '@/components/toast';
import { changesLostMessage, onChangesLost } from '@/lib/lost-changes';

/** Says that a document's last changes were not saved, on whatever screen is open, with its text to copy where there is one. Rendered once by the (app) layout. */
export function LostChangesNotice() {
  const showToast = useToast();
  useEffect(() => onChangesLost((lost) => showToast({
    message: changesLostMessage(lost),
    tone: 'error',
    ...(lost.text ? { action: { label: 'Copy its text', run: () => navigator.clipboard.writeText(lost.text) } } : {}),
  })), [showToast]);
  return null;
}
