'use client';

// What someone with a link to a copy of a doc sees (/d-shared#<token>): the
// copy (outside-document.tsx). A link that stopped, for any reason, and a
// wrong one show the same page as a link to a file. The token stays in the
// address, so a reload works.

import { useEffect, useState, type JSX } from 'react';
import { AuthCard, AuthScreen } from '@/components/auth-screen';
import { LinkFailed, LinkGone } from '@/components/drive/outside-file-page';
import { openOutsideDocument, outsideImages, type LoadImage, type OutsideDocumentPage as Page } from '@/lib/document-outside-links';
import { readFileLinkToken } from '@/lib/file-links';
import { OutsideDocument } from './outside-document';

type State = { kind: 'loading' } | { kind: 'gone' } | { kind: 'failed'; message: string } | { kind: 'open'; page: Page; load: LoadImage };

export function OutsideDocumentPage(): JSX.Element {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  // Another link pasted over this one changes only what is after `#`.
  useEffect(() => {
    const again = () => setAttempt((n) => n + 1);
    window.addEventListener('hashchange', again);
    return () => window.removeEventListener('hashchange', again);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const token = readFileLinkToken(window.location.hash);
    setState(token ? { kind: 'loading' } : { kind: 'gone' });
    if (!token) return;
    void openOutsideDocument(token, controller.signal).then((opened) => {
      if (controller.signal.aborted) return;
      setState(opened.ok ? { kind: 'open', page: opened.page, load: outsideImages(token) } : opened.gone ? { kind: 'gone' } : { kind: 'failed', message: opened.message });
    });
    return () => controller.abort();
  }, [attempt]);

  if (state.kind === 'open') {
    return <main className="min-h-screen bg-[var(--surface)]"><OutsideDocument page={state.page} load={state.load} /></main>;
  }
  return (
    <AuthScreen width="md">
      <AuthCard>
        {state.kind === 'loading' && <p role="status" className="text-center text-[14px] text-[var(--on-surface-variant)]">Opening the link…</p>}
        {state.kind === 'gone' && <LinkGone />}
        {state.kind === 'failed' && <LinkFailed message={state.message} onRetry={() => setAttempt((n) => n + 1)} />}
      </AuthCard>
    </AuthScreen>
  );
}
