'use client';

// Sharing a file outside the workspace (lib/file-links.ts): the dialog that
// makes a link, the file page's list of live links, and the question before
// one is turned off (also in Settings → Links outside). For people with edit
// on the drive, never guests; the API decides.

import { useRef, useState, type JSX } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { Copy } from 'lucide-react';
import { api } from '@/lib/api';
import { driveWrite, fetchJson } from '@/lib/drive-actions';
import { downloadsLabel, FILE_LINK_DAY_OPTIONS, fileLinksKey, makerCannotShare, type FileLink, type FileLinks, type MadeFileLink } from '@/lib/file-links';
import { formatDateTime, formatFullDate, formatRelative } from '@/lib/time';
import { AppDialog } from '@/components/overlay-primitives';
import { Callout } from '@/components/controls/callout';
import { MenuSelect } from '@/components/controls/menu-select';

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** The link in a field, with Copy. */
export function LinkField({ url }: { url: string }): JSX.Element {
  const [copied, setCopied] = useState<boolean | null>(null);
  const field = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <input ref={field} readOnly value={url} aria-label="Link" className="deft-input min-w-0 flex-1" onFocus={(event) => event.currentTarget.select()} />
        <button type="button" className="deft-btn deft-btn-primary shrink-0" onClick={() => {
          void copyText(url).then((ok) => { setCopied(ok); if (!ok) field.current?.focus(); });
        }}>
          <Copy size={14} aria-hidden="true" />Copy
        </button>
      </div>
      <p role="status" className="min-h-5 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
        {copied === true ? 'Link copied.' : copied === false ? 'Couldn’t copy it. Select the link and copy it yourself.' : ''}
      </p>
    </div>
  );
}

export const absolute = (path: string) => `${window.location.origin}${path}`;

/** Makes a link to the file's current version, then shows it. */
export function ShareOutsideDialog({ file, onClose }: { file: { id: string; name: string; version_count: number }; onClose: () => void }): JSX.Element {
  const { mutate } = useSWRConfig();
  const [days, setDays] = useState('7');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ url: string; expiresAt: string } | null>(null);
  // The version the person saw when they opened this: the API refuses if there is a newer one by now.
  const [version] = useState(file.version_count);

  const make = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const outcome = await driveWrite<MadeFileLink>(() => api.post(fileLinksKey(file.id), { days: Number(days), version }), 'Could not make the link');
    setBusy(false);
    if (!outcome.ok) { setError(outcome.message); return; }
    setMade({ url: absolute(outcome.body.path), expiresAt: outcome.body.link.expires_at });
    void mutate(fileLinksKey(file.id));
  };

  return (
    <AppDialog
      onClose={onClose}
      title={made ? 'Your link is ready' : `Share “${file.name}” outside`}
      titleHint={made ? undefined : file.name}
      description="Anyone with this link can download this version of the file until it ends."
      width={460}
      footer={(
        <div className="flex justify-end gap-2">
          {made ? (
            <button type="button" className="deft-btn deft-btn-secondary" onClick={onClose}>Done</button>
          ) : (
            <>
              <button type="button" className="deft-btn deft-btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
              <button type="button" className="deft-btn deft-btn-primary" disabled={busy} aria-busy={busy} onClick={() => { void make(); }}>
                {busy ? 'Making…' : 'Make link'}
              </button>
            </>
          )}
        </div>
      )}
    >
      {made ? (
        <div className="flex flex-col gap-1">
          <LinkField url={made.url} />
          <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>It ends on {formatDateTime(made.expiresAt)}. You can turn it off sooner on the file’s page.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3 text-[13px]" style={{ color: 'var(--on-surface)' }}>
            Ends after
            <MenuSelect ariaLabel="Ends after" value={days} options={FILE_LINK_DAY_OPTIONS} onChange={setDays} disabled={busy} />
          </div>
          {error && <Callout tone="error" urgent>{error}</Callout>}
        </div>
      )}
    </AppDialog>
  );
}

/** Asks before a link is turned off: there is no way back. */
export function TurnOffLinkDialog({ path, onDone, onClose }: { path: string; onDone: () => void; onClose: () => void }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const turnOff = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const outcome = await driveWrite(() => api.delete(path), 'Could not turn off the link');
    setBusy(false);
    // Gone already (it ended, or its file was deleted): the list is read again either way.
    if (outcome.ok || outcome.status === 404) onDone(); else setError(outcome.message);
  };
  return (
    <AppDialog
      onClose={onClose}
      title="Turn off this link?"
      description="It stops working at once for everyone who has it. You can’t turn it on again, but you can make a new one."
      danger
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" className="deft-btn deft-btn-secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className="deft-btn deft-btn-danger" disabled={busy} aria-busy={busy} onClick={() => { void turnOff(); }}>
            {busy ? 'Turning off…' : 'Turn off'}
          </button>
        </div>
      )}
    >
      {error ? <Callout tone="error" urgent>{error}</Callout> : <span />}
    </AppDialog>
  );
}

function LinkRow({ link, enabled, onCopy, onTurnOff }: {
  link: FileLink; enabled: boolean; onCopy: () => void; onTurnOff: () => void;
}): JSX.Element {
  const ends = formatFullDate(link.expires_at);
  const who = link.created_by_name ?? 'someone';
  return (
    <li data-file-link="" className="flex min-w-0 flex-col gap-1 border-b py-3 first:pt-1 last:border-b-0 last:pb-0" style={{ borderColor: 'var(--ghost-border)' }}>
      <p className="text-[13px]" style={{ color: 'var(--on-surface)' }} title={formatDateTime(link.expires_at)}>
        Ends {ends}{!link.current_version ? ` · Version ${link.version_number}` : ''}
      </p>
      <p className="text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>Made by {who}, {formatRelative(link.created_at)}</p>
      <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{downloadsLabel(link, formatRelative)}</p>
      {enabled && !link.works && (
        <p className="text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{makerCannotShare(link)}</p>
      )}
      <div className="flex flex-wrap items-center gap-1 pt-1">
        {link.works && (
          <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" aria-label={`Copy the link that ends ${ends}, made by ${who}`} onClick={onCopy}>Copy</button>
        )}
        <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" aria-label={`Turn off the link that ends ${ends}, made by ${who}`} onClick={onTurnOff}>Turn off</button>
      </div>
    </li>
  );
}

/** A file's live links; none asked for with null. No retry by itself: a refusal means access changed or files are off, and the card has Try again. */
export function useFileLinks(fileId: string | null) {
  return useSWR<FileLinks>(fileId ? fileLinksKey(fileId) : null, fetchJson, { shouldRetryOnError: false });
}

/** The file page's live links, with Share outside. */
export function FileLinksCard({ fileId, onShare }: { fileId: string; onShare: () => void }): JSX.Element {
  const links = useFileLinks(fileId);
  const [status, setStatus] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [turningOff, setTurningOff] = useState<string | null>(null);
  const [shown, setShown] = useState<{ url: string } | null>(null);
  const copying = useRef(false);

  const copy = async (link: FileLink) => {
    // A second press before the answer asks nothing.
    if (copying.current) return;
    copying.current = true;
    setStatus(null);
    const outcome = await driveWrite<{ path: string }>(() => api.post(`${fileLinksKey(fileId)}/${encodeURIComponent(link.id)}/copy`), 'Could not copy the link');
    copying.current = false;
    if (!outcome.ok) { setStatus({ tone: 'error', text: outcome.message }); void links.mutate(); return; }
    const url = absolute(outcome.body.path);
    // Some browsers let a page copy only right after a click: then the link is shown, to copy from there.
    if (await copyText(url)) setStatus({ tone: 'info', text: 'Link copied.' }); else setShown({ url });
  };

  const { data } = links;
  return (
    <section aria-labelledby="file-links-heading" className="deft-soft-card p-4">
      <h2 id="file-links-heading" className="deft-section-title pb-2" style={{ color: 'var(--on-surface)' }}>Links outside</h2>
      {!data && links.error ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn’t load the links.</p>
          <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" onClick={() => { void links.mutate(); }}>Try again</button>
        </div>
      ) : !data ? (
        <div className="skeleton h-16 w-full" aria-busy="true" aria-label="Loading links" />
      ) : (
        <div className="flex flex-col gap-3">
          {!data.enabled && <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>An owner or admin turned links off for this workspace.</p>}
          {data.links.length > 0 ? (
            <ul className="flex flex-col">
              {data.links.map((link) => (
                <LinkRow key={link.id} link={link} enabled={data.enabled} onCopy={() => { void copy(link); }} onTurnOff={() => { setStatus(null); setTurningOff(link.id); }} />
              ))}
            </ul>
          ) : data.enabled && <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>No links. With one, people without an account can download this file.</p>}
          {status && (status.tone === 'error'
            ? <Callout tone="error" urgent onClose={() => setStatus(null)}>{status.text}</Callout>
            : <p role="status" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{status.text}</p>)}
          {data.enabled && <button type="button" className="deft-btn deft-btn-secondary self-start" onClick={onShare}>Share outside</button>}
        </div>
      )}
      {turningOff && (
        <TurnOffLinkDialog path={`${fileLinksKey(fileId)}/${encodeURIComponent(turningOff)}`} onClose={() => setTurningOff(null)}
          onDone={() => { setTurningOff(null); setStatus({ tone: 'info', text: 'Link turned off.' }); void links.mutate(); }} />
      )}
      {shown && (
        <AppDialog onClose={() => setShown(null)} title="Copy this link" width={460}
          footer={<div className="flex justify-end"><button type="button" className="deft-btn deft-btn-secondary" onClick={() => setShown(null)}>Done</button></div>}>
          <LinkField url={shown.url} />
        </AppDialog>
      )}
    </section>
  );
}
