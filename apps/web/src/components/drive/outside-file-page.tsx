'use client';

// What someone with a link sees (/f/link#<token>): the workspace's name, the
// file's name and size, when the link ends, and Download. Opening the page
// downloads nothing. A link that stopped, for any reason, and a wrong one
// show the same words. The token stays in the address, so a reload works.

import { useEffect, useRef, useState, type JSX } from 'react';
import { Download, LinkIcon } from 'lucide-react';
import { AuthAlert, AuthCard, AuthScreen } from '@/components/auth-screen';
import { DriveFileIcon } from './drive-file-icon';
import { formatBytes, saveBlob } from '@/lib/drive-files';
import { fetchOutsideFile, openOutsideFile, readFileLinkToken, type OutsideFile } from '@/lib/file-links';

type State = { kind: 'loading' } | { kind: 'gone' } | { kind: 'failed'; message: string } | { kind: 'open'; token: string; file: OutsideFile };

/** In the reader's own time zone, which it names: they have no account to take one from. */
export const endsAt = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });

/** The one page for a link that stopped, for any reason, and a wrong one. */
export function LinkGone(): JSX.Element {
  return (
    <div role="status" className="flex flex-col items-center gap-3 text-center">
      <LinkIcon size={22} strokeWidth={1.5} aria-hidden="true" className="text-[var(--on-surface-variant)]" />
      <h1 className="deft-page-title text-balance text-[var(--on-surface)]">This link doesn’t work any more</h1>
      <p className="text-[14px] leading-relaxed text-[var(--on-surface-variant)]">Ask the person who sent it for a new one.</p>
    </div>
  );
}

/** The link could not be asked for: too many tries, or no connection. */
export function LinkFailed({ message, onRetry }: { message: string; onRetry: () => void }): JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      <h1 className="deft-page-title text-[var(--on-surface)]">Couldn’t open the link</h1>
      <AuthAlert role="alert">{message}</AuthAlert>
      <button type="button" className="deft-btn deft-btn-primary w-full" onClick={onRetry}>Try again</button>
    </div>
  );
}

export function OutsideFilePage(): JSX.Element {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const running = useRef<AbortController | null>(null);
  const [notice, setNotice] = useState<{ tone: 'error' | 'done'; text: string } | null>(null);

  // Another link pasted over this one changes only what is after `#`. A download of the last one stops, as it does
  // when the page is left (below).
  useEffect(() => {
    const again = () => setAttempt((n) => n + 1);
    window.addEventListener('hashchange', again);
    return () => window.removeEventListener('hashchange', again);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const token = readFileLinkToken(window.location.hash);
    setNotice(null);
    setState(token ? { kind: 'loading' } : { kind: 'gone' });
    if (!token) return;
    void openOutsideFile(token, controller.signal).then((opened) => {
      if (controller.signal.aborted) return;
      setState(opened.ok ? { kind: 'open', token, file: opened.file } : opened.gone ? { kind: 'gone' } : { kind: 'failed', message: opened.message });
    });
    return () => {
      controller.abort();
      running.current?.abort();
      running.current = null;
      setDownloading(false);
    };
  }, [attempt]);

  const download = async (token: string, file: OutsideFile) => {
    if (downloading) return;
    const controller = new AbortController();
    running.current = controller;
    setDownloading(true);
    setNotice(null);
    const got = await fetchOutsideFile(token, controller.signal);
    // Stopped: the page shows another link by now, or is gone.
    if (controller.signal.aborted) return;
    running.current = null;
    setDownloading(false);
    if (got.ok) {
      saveBlob(got.blob, file.file_name);
      setNotice({ tone: 'done', text: 'Downloaded. Look in your downloads folder.' });
    } else if (got.gone) setState({ kind: 'gone' });
    else setNotice({ tone: 'error', text: got.message });
  };

  return (
    <AuthScreen width="md">
      <AuthCard>
        {state.kind === 'loading' && (
          <p role="status" className="text-center text-[14px] text-[var(--on-surface-variant)]">Opening the link…</p>
        )}
        {state.kind === 'gone' && <LinkGone />}
        {state.kind === 'failed' && <LinkFailed message={state.message} onRetry={() => setAttempt((n) => n + 1)} />}
        {state.kind === 'open' && (
          <div className="flex flex-col gap-5">
            <p className="text-[14px] text-[var(--on-surface-variant)] [overflow-wrap:anywhere]">
              A file from <strong className="font-medium text-[var(--on-surface)]">{state.file.workspace_name}</strong>
            </p>
            <div className="flex min-w-0 items-start gap-3">
              <div aria-hidden="true" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--surface-container-high)] text-[var(--on-surface-variant)]">
                <DriveFileIcon name={state.file.file_name} mimeType="" size={20} />
              </div>
              <div className="min-w-0">
                <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">{state.file.file_name}</h1>
                <p className="text-[13px] text-[var(--on-surface-variant)]">{formatBytes(state.file.size_bytes)}</p>
              </div>
            </div>
            <button type="button" className="deft-btn deft-btn-primary w-full" disabled={downloading} aria-busy={downloading}
              onClick={() => { void download(state.token, state.file); }}>
              <Download size={14} aria-hidden="true" />{downloading ? 'Downloading…' : 'Download'}
            </button>
            {notice && <AuthAlert tone={notice.tone} role={notice.tone === 'error' ? 'alert' : 'status'}>{notice.text}</AuthAlert>}
            <p className="text-center text-[13px] text-[var(--on-surface-variant)]">This link ends on {endsAt(state.file.expires_at)}.</p>
          </div>
        )}
      </AuthCard>
    </AuthScreen>
  );
}
