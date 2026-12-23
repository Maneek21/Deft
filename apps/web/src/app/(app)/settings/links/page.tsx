'use client';

// Settings → Links outside, owners and admins only: every live link of the
// workspace, to files and to copies of docs, a switch for all of them, and Turn off for each. A file
// or doc the viewer can't open has no name here (the API leaves it out). As in
// Settings → Drives, nothing is asked for until the viewer is known to be an
// owner or admin, and the key is scoped to their session.

import { useState } from 'react';
import Link from 'next/link';
import { useSWRConfig } from 'swr';
import useSWRInfinite from 'swr/infinite';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { driveWrite } from '@/lib/drive-actions';
import { downloadsLabel, makerCannotShare, WORKSPACE_FILE_LINKS_PATH, workspaceFileLinkPages, type WorkspaceFileLinks } from '@/lib/file-links';
import { formatDateTime, formatFullDate, formatRelative } from '@/lib/time';
import { opensLabel } from '@/lib/document-outside-links';
import { DRIVE_FILES_CAPABILITIES_KEY } from '@/lib/drive-files';
import { fetchScopedJson } from '@/components/documents/document-keys';
import { Callout } from '@/components/controls/callout';
import { TurnOffLinkDialog } from '@/components/drive/file-links';

export default function SettingsLinksPage() {
  const { user, sessionCacheScope } = useAuth();
  const { mutate } = useSWRConfig();
  const isAdmin = user?.role === 'owner' || user?.role === 'admin';
  const pages = useSWRInfinite<WorkspaceFileLinks>(workspaceFileLinkPages(isAdmin ? sessionCacheScope : null), fetchScopedJson, { revalidateOnFocus: false });
  const data = isAdmin ? pages.data : undefined;
  const enabled = data?.[0]?.enabled ?? true;
  // A link made while pages load can move one to the next page: each is shown once.
  const links = [...new Map((data ?? []).flatMap((page) => page.links).map((link) => [link.id, link])).values()];
  const more = Boolean(data?.at(-1)?.next);
  const loadingMore = pages.isValidating && pages.size > (data?.length ?? 0);
  // The next page was asked for and refused: what is loaded stays, and only that page is asked for again.
  const moreFailed = Boolean(pages.error) && pages.size > (data?.length ?? 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [turningOff, setTurningOff] = useState<string | null>(null);

  const flip = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const outcome = await driveWrite(() => api.patch(WORKSPACE_FILE_LINKS_PATH, { enabled: !enabled }), 'Could not change the setting');
    if (!outcome.ok) setError(outcome.message);
    await pages.mutate();
    // Share outside is offered, or not, by what the capabilities say.
    void mutate(DRIVE_FILES_CAPABILITIES_KEY);
    setBusy(false);
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-6 md:py-8">
        <div className="mb-6 border-b pb-6" style={{ borderColor: 'var(--border)' }}>
          <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">Links outside</h1>
          <p className="mt-2 max-w-2xl text-[14px] leading-6" style={{ color: 'var(--foreground-secondary)' }}>
            Links that let people without an account download a file or read a copy of a doc.
          </p>
        </div>
        {!user ? (
          <div aria-busy="true" aria-label="Loading" className="skeleton h-32 rounded-xl" />
        ) : !isAdmin ? (
          <div className="deft-soft-card p-5">
            <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Only workspace owners and admins can see this page.</p>
          </div>
        ) : !data ? (
          pages.error ? (
            <div className="deft-soft-card flex flex-col items-start gap-3 p-5">
              <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn’t load the links.</p>
              <button type="button" className="deft-btn deft-btn-secondary" onClick={() => { void pages.mutate(); }}>Try again</button>
            </div>
          ) : <div aria-busy="true" aria-label="Loading" className="skeleton h-32 rounded-xl" />
        ) : (
          <div className="flex flex-col gap-6">
            <section className="deft-soft-card flex items-center justify-between gap-4 p-5">
              <div className="min-w-0">
                <h2 id="links-switch" className="text-[14px] font-semibold" style={{ color: 'var(--on-surface)' }}>Allow links outside</h2>
                <p id="links-switch-help" className="mt-1 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
                  {enabled ? 'Off stops every link at once.' : 'No link works. Turned on again, links that haven’t ended work again.'}
                </p>
              </div>
              <button type="button" role="switch" aria-checked={enabled} aria-labelledby="links-switch" aria-describedby="links-switch-help" disabled={busy}
                onClick={() => { void flip(); }} className="deft-control deft-control-sm flex shrink-0 items-center justify-center">
                <span className="deft-switch relative block h-[18px] w-8 rounded-full border" style={{
                  background: enabled ? 'var(--accent-fill)' : 'var(--outline)', borderColor: enabled ? 'var(--primary-container)' : 'var(--input-border)',
                }}>
                  <span className="deft-switch-thumb absolute top-px h-3.5 w-3.5 rounded-full" style={{ background: 'white', left: 1, transform: enabled ? 'translateX(14px)' : 'none' }} />
                </span>
              </button>
            </section>
            {error && <Callout tone="error" urgent onClose={() => setError(null)}>{error}</Callout>}
            <section aria-labelledby="links-list" className="deft-soft-card p-5">
              <h2 id="links-list" className="deft-section-title pb-2" style={{ color: 'var(--on-surface)' }}>Links now</h2>
              {links.length === 0 ? (
                <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>No links. People with edit access make them on a file’s page or in a doc’s Share window.</p>
              ) : (
                <ul className="flex flex-col">
                  {links.map((link) => {
                    const isDoc = link.kind === 'document';
                    const title = isDoc ? link.document_title : link.file_name;
                    const href = isDoc ? link.document_id && `/d/${encodeURIComponent(link.document_id)}` : link.file_id && `/f/${encodeURIComponent(link.file_id)}`;
                    const what = isDoc ? 'doc' : 'file';
                    const name = title ?? (link.in_trash ? `A ${what} in the trash` : `A ${what} you can’t open`);
                    return (
                      <li key={link.id} data-workspace-link="" className="flex min-w-0 items-center gap-3 border-b py-3 last:border-b-0 last:pb-0" style={{ borderColor: 'var(--ghost-border)' }}>
                        <div className="min-w-0 flex-1">
                          <p className="text-[14px] [overflow-wrap:anywhere]" style={{ color: title ? 'var(--on-surface)' : 'var(--on-surface-variant)' }}>
                            {href ? <Link href={href} className="font-medium hover:underline">{name}</Link> : name}
                          </p>
                          <p className="mt-0.5 text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }} title={formatDateTime(link.expires_at)}>
                            {`Made by ${link.created_by_name ?? 'someone'}, ${formatRelative(link.created_at)} · Ends ${formatFullDate(link.expires_at)} · ${link.kind === 'document' ? `Copy of a doc · ${opensLabel(link, formatRelative)}` : downloadsLabel(link, formatRelative)}`}
                          </p>
                          {enabled && !link.works && <p className="mt-0.5 text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{href ? makerCannotShare(link, what) : 'Doesn’t work now'}</p>}
                        </div>
                        <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm shrink-0" aria-label={`Turn off the link to ${name}, made by ${link.created_by_name ?? 'someone'}`}
                          onClick={() => setTurningOff(link.id)}>Turn off</button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {more && moreFailed && (
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn’t load more links.</p>
                  <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm" aria-busy={loadingMore} onClick={() => { if (!loadingMore) void pages.setSize(pages.size); }}>Try again</button>
                </div>
              )}
              {more && !moreFailed && (
                <button type="button" className="deft-btn deft-btn-ghost mt-3" disabled={loadingMore} onClick={() => { void pages.setSize(pages.size + 1); }}>
                  {loadingMore ? 'Loading…' : 'Show more'}
                </button>
              )}
            </section>
          </div>
        )}
      </div>
      {turningOff && isAdmin && (
        <TurnOffLinkDialog path={`${WORKSPACE_FILE_LINKS_PATH}/${encodeURIComponent(turningOff)}`} onClose={() => setTurningOff(null)}
          onDone={() => { setTurningOff(null); void pages.mutate(); }} />
      )}
    </div>
  );
}
