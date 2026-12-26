'use client';

// Sharing a copy of a doc with people outside (lib/document-outside-links.ts), from
// the doc's Share window: its live links, and the window that shows the copy,
// exactly as people outside get it (outside-document.tsx), with what was left
// out, before a link is made or its copy updated. What is made is what was
// shown: the API refuses when the doc changed since, and the new preview is
// shown. For people who can edit the doc, never guests; the API decides.

import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { api } from '@/lib/api';
import {
  atMost, documentLinksKey, documentLinksPath, leftOutLabel, opensLabel, pictureOf, type DocumentCopyPreview, type DocumentLink, type DocumentLinks, type LoadImage,
} from '@/lib/document-outside-links';
import { copyText } from '@/lib/copy-text';
import { FILE_LINK_DAY_OPTIONS, linkMaker, whyNotWorking, type MadeFileLink } from '@/lib/file-links';
import { protectedFilePath } from '@/lib/protected-file';
import { formatDateTime, formatFullDate, formatRelative } from '@/lib/time';
import { AppDialog } from '@/components/overlay-primitives';
import { Callout } from '@/components/controls/callout';
import { MenuSelect } from '@/components/controls/menu-select';
import { absolute, LinkField, TurnOffLinkDialog } from '@/components/drive/file-links';
import { fetchScopedJson, sendWrite, type Refusal, type SessionScope } from './document-keys';
import { OutsideDocument } from './outside-document';

/** Previews and copies share a limit a minute with uploads, whose words are about those. */
const refusalText = ({ code, message }: Refusal) => (code === 'UPLOAD_RATE_LIMITED' ? 'That was a lot in one minute. Wait a moment and try again.' : message);

const muted = { color: 'var(--on-surface-variant)' } as const;

type Preview = { kind: 'loading' } | { kind: 'failed'; message: string } | { kind: 'ready'; copy: DocumentCopyPreview };

/** Shows the copy, then makes a link to it, or, with `link`, puts it in place of that link's. */
export function ShareDocumentOutsideDialog({ documentId, title, heading, scope, link, onClose }: {
  documentId: string; title: string; /** The Share window's own, with a long title cut. */ heading: string; scope: SessionScope; link: DocumentLink | null; onClose: () => void;
}): JSX.Element {
  const { mutate } = useSWRConfig();
  const [preview, setPreview] = useState<Preview>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [days, setDays] = useState('7');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: 'error' | 'warn'; text: string } | null>(null);
  const [made, setMade] = useState<{ url: string; expiresAt: string } | 'updated' | null>(null);
  const path = documentLinksPath(documentId);
  const leftOutId = useId();
  // Never the preview, however soon it is there: the window would move down to it, past what was left out.
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let current = true;
    setPreview({ kind: 'loading' });
    void sendWrite<DocumentCopyPreview>(() => api.post(`${path}/preview`), 'Could not make the preview').then((outcome) => {
      if (current) setPreview(outcome.ok ? { kind: 'ready', copy: outcome.body } : { kind: 'failed', message: refusalText(outcome.refusal) });
    });
    return () => { current = false; };
  }, [path, attempt]);

  const copy = preview.kind === 'ready' ? preview.copy : null;
  // The doc's own files, read as the person looking, three at a time: the same pictures the link will give by number.
  const load = useMemo<LoadImage>(() => atMost(3, async (image, signal) => {
    const fileId = copy?.images[image];
    return fileId ? pictureOf(await api.fetch(protectedFilePath(fileId), { signal })) : null;
  }), [copy]);
  const page = useMemo(() => copy && {
    ...copy.page, expires_at: link?.expires_at ?? new Date(Date.now() + Number(days) * 86_400_000).toISOString(),
  }, [copy, days, link]);

  const finish = async () => {
    if (busy || !copy) return;
    setBusy(true);
    setNote(null);
    const { fingerprint } = copy;
    const outcome = link
      ? await sendWrite<MadeFileLink>(() => api.put(`${path}/${encodeURIComponent(link.id)}/copy`, { fingerprint }), 'Could not update the copy')
      : await sendWrite<MadeFileLink>(() => api.post(path, { days: Number(days), fingerprint }), 'Could not make the link');
    setBusy(false);
    void mutate(documentLinksKey(scope, documentId));
    if (outcome.ok) {
      setMade(link ? 'updated' : { url: absolute(outcome.body.path), expiresAt: outcome.body.link.expires_at });
    } else if (outcome.refusal.code === 'COPY_CHANGED') {
      setNote({ tone: 'warn', text: 'The doc changed. This is the new preview: look at it again first.' });
      setAttempt((n) => n + 1);
    } else setNote({ tone: 'error', text: refusalText(outcome.refusal) });
  };

  if (made) {
    return (
      <AppDialog onClose={onClose} title={made === 'updated' ? 'Copy updated' : 'Your link is ready'} width={460}
        footer={<div className="flex justify-end"><button type="button" className="deft-btn deft-btn-secondary" onClick={onClose}>Done</button></div>}>
        {made === 'updated' ? <p role="status" className="text-[13px]" style={muted}>People with the link see the new copy now.</p> : (
          <div className="flex flex-col gap-1">
            <LinkField url={made.url} />
            <p className="text-[13px]" style={muted}>It ends on {formatDateTime(made.expiresAt)}. You can turn it off sooner in this doc’s Share window.</p>
          </div>
        )}
      </AppDialog>
    );
  }

  return (
    <AppDialog
      onClose={onClose}
      title={link ? 'Update the copy' : `${heading} outside`}
      titleHint={link ? undefined : title.trim() || 'Untitled'}
      description={link
        ? 'This is the doc as it is now. It takes the place of the copy people with the link see. The address and the end stay the same.'
        : 'Anyone with the link can read this copy until it ends. Later changes to the doc don’t show in it.'}
      width={760}
      initialFocusRef={cancelRef}
      footer={(
        <div className="flex flex-col gap-3">
          {note && <Callout tone={note.tone} urgent={note.tone === 'error'}>{note.text}</Callout>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {link ? <span /> : (
              <div className="flex items-center gap-3 text-[13px]" style={{ color: 'var(--on-surface)' }}>
                Ends after
                <MenuSelect ariaLabel="Ends after" value={days} options={FILE_LINK_DAY_OPTIONS} onChange={setDays} disabled={busy} />
              </div>
            )}
            <div className="ml-auto flex gap-2">
              <button ref={cancelRef} type="button" className="deft-btn deft-btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
              <button type="button" className="deft-btn deft-btn-primary" disabled={busy || !copy} aria-busy={busy} onClick={() => { void finish(); }}>
                {link ? (busy ? 'Updating…' : 'Update the copy') : (busy ? 'Making…' : 'Make link')}
              </button>
            </div>
          </div>
        </div>
      )}
    >
      {preview.kind === 'loading' && <div role="status" aria-label="Making the preview" className="skeleton h-72 w-full" />}
      {preview.kind === 'failed' && (
        <div className="flex flex-col items-start gap-3">
          <Callout tone="error" urgent>{preview.message}</Callout>
          <button type="button" className="deft-btn deft-btn-secondary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
        </div>
      )}
      {copy && page && (
        <div className="flex min-w-0 flex-col gap-4">
          <section aria-labelledby={leftOutId} className="text-[13px]" style={{ color: 'var(--on-surface)' }}>
            <h3 id={leftOutId} className="eyebrow mb-1">Left out of the copy</h3>
            {copy.left_out.length > 0 && (
              <ul data-left-out-list="" className="list-disc pl-5">{copy.left_out.map((item) => <li key={item.kind}>{leftOutLabel(item)}</li>)}</ul>
            )}
            <p className={copy.left_out.length > 0 ? 'mt-1' : undefined} style={muted}>
              {copy.left_out.length === 0 && 'Nothing in the text. '}Comments, suggestions and history are never in a copy.
            </p>
          </section>
          <section aria-label="Preview: what people outside see" tabIndex={0} data-outside-preview=""
            className="min-w-0 rounded-lg border" style={{ borderColor: 'var(--outline-variant)', background: 'var(--surface)' }}>
            <OutsideDocument page={page} load={load} />
          </section>
        </div>
      )}
    </AppDialog>
  );
}

function LinkRow({ link, enabled, onCopy, onUpdate, onTurnOff }: {
  link: DocumentLink; enabled: boolean; onCopy: () => void; onUpdate: () => void; onTurnOff: () => void;
}): JSX.Element {
  const ends = formatFullDate(link.expires_at);
  const who = linkMaker(link);
  const which = `the link that ends ${ends}, made by ${who}`;
  return (
    <li data-document-link="" className="flex min-w-0 flex-col gap-1 border-b py-3 first:pt-1 last:border-b-0 last:pb-0" style={{ borderColor: 'var(--ghost-border)' }}>
      <p className="text-[13px]" style={{ color: 'var(--on-surface)' }} title={formatDateTime(link.expires_at)}>Ends {ends}</p>
      <p className="text-[12px] [overflow-wrap:anywhere]" style={muted}>
        {`Made by ${who}, ${formatRelative(link.created_at)} · Copy from ${formatDateTime(link.copied_at)} · ${opensLabel(link, formatRelative)}`}
      </p>
      {enabled && !link.works && <p className="text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{whyNotWorking(link, 'doc')}</p>}
      <div className="flex flex-wrap items-center gap-1 pt-1">
        {link.works && <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" aria-label={`Copy ${which}`} onClick={onCopy}>Copy</button>}
        {link.works && <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" aria-label={`Update the copy behind ${which}`} onClick={onUpdate}>Update the copy</button>}
        <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" aria-label={`Turn off ${which}`} onClick={onTurnOff}>Turn off</button>
      </div>
    </li>
  );
}

/** The Share window's live links to copies of the doc, with Share outside. `onShare` gets the link whose copy to update, or null for a new link. */
export function OutsideLinksSection({ documentId, scope, onShare }: {
  documentId: string; scope: SessionScope; onShare: (link: DocumentLink | null) => void;
}): JSX.Element {
  const links = useSWR<DocumentLinks>(documentLinksKey(scope, documentId), fetchScopedJson, { shouldRetryOnError: false });
  const [status, setStatus] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [turningOff, setTurningOff] = useState<string | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const copying = useRef(false);
  const headingId = useId();
  const path = documentLinksPath(documentId);

  const copy = async (link: DocumentLink) => {
    // A second press before the answer asks nothing.
    if (copying.current) return;
    copying.current = true;
    setStatus(null);
    setShown(null);
    const outcome = await sendWrite<{ path: string }>(() => api.post(`${path}/${encodeURIComponent(link.id)}/copy`), 'Could not copy the link');
    copying.current = false;
    if (!outcome.ok) { setStatus({ tone: 'error', text: outcome.refusal.message }); void links.mutate(); return; }
    const url = absolute(outcome.body.path);
    // Some browsers let a page copy only right after a click: then the link is shown, to copy from there.
    if (await copyText(url)) setStatus({ tone: 'info', text: 'Link copied.' }); else setShown(url);
  };

  const { data } = links;
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-2">
      <h3 id={headingId} className="eyebrow">People outside</h3>
      {!data && links.error ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-[13px]" style={muted}>
          <span role="alert">Couldn’t load the links.</span>
          <button type="button" className="deft-btn deft-btn-ghost deft-btn-sm" onClick={() => { void links.mutate(); }}>Try again</button>
        </div>
      ) : !data ? (
        <div className="skeleton h-9 w-full" aria-busy="true" aria-label="Loading links" />
      ) : (
        <>
          {!data.enabled && <p className="text-[13px]" style={muted}>An owner or admin turned links off for this workspace.</p>}
          {data.links.length > 0 ? (
            <ul className="flex flex-col">
              {data.links.map((link) => (
                <LinkRow key={link.id} link={link} enabled={data.enabled} onCopy={() => { void copy(link); }} onUpdate={() => onShare(link)}
                  onTurnOff={() => { setStatus(null); setShown(null); setTurningOff(link.id); }} />
              ))}
            </ul>
          ) : data.enabled && <p className="text-[13px]" style={muted}>No links. With one, people without an account can read a copy of this doc.</p>}
          {shown && <LinkField url={shown} />}
          {status && (status.tone === 'error'
            ? <Callout tone="error" urgent onClose={() => setStatus(null)}>{status.text}</Callout>
            : <p role="status" className="text-[13px]" style={muted}>{status.text}</p>)}
          {data.enabled && <button type="button" className="deft-btn deft-btn-secondary self-start" onClick={() => onShare(null)}>Share outside</button>}
        </>
      )}
      {turningOff && (
        <TurnOffLinkDialog path={`${path}/${encodeURIComponent(turningOff)}`} onClose={() => setTurningOff(null)}
          onDone={() => { setTurningOff(null); setStatus({ tone: 'info', text: 'Link turned off.' }); void links.mutate(); }} />
      )}
    </section>
  );
}
