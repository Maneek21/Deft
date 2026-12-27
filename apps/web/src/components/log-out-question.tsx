'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { unsavedNow, unsavedText } from '@/lib/unsaved-changes';
import ConfirmDialog from './confirm-dialog';

const LOOK_AGAIN_MS = 500;

/**
 * For what a person chooses and what ends their session: `choose` does it at once, or asks first while something is not
 * saved. The question stands where `question` is put. Staying changes nothing: what waits is saved when it can be.
 */
export function useLogOutQuestion(leave: () => void, { title = 'Log out without saving?', result = 'If you log out now, you may lose what is not saved.', confirmLabel = 'Log out anyway' } = {}): { choose: () => void; question: ReactNode } {
  const [asked, setAsked] = useState(false);
  const [text, setText] = useState('');
  // It may be saved while the question is open.
  useEffect(() => {
    if (!asked) return;
    const timer = setInterval(() => setText(unsavedText(unsavedNow())), LOOK_AGAIN_MS);
    return () => clearInterval(timer);
  }, [asked]);
  const choose = useCallback(() => {
    const unsaved = unsavedText(unsavedNow());
    if (!unsaved) return leave();
    setText(unsaved);
    setAsked(true);
  }, [leave]);
  return {
    choose,
    question: asked && (
      <ConfirmDialog
        title={title}
        message={text ? `${text} ${result}` : 'Everything is saved now.'}
        cancelLabel="Stay"
        confirmLabel={confirmLabel}
        danger={Boolean(text)}
        onCancel={() => setAsked(false)}
        onConfirm={() => { setAsked(false); leave(); }}
      />
    ),
  };
}
