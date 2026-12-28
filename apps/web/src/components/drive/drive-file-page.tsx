'use client';

// /f/<fileId>: one file in a drive (lib/drive-files.ts). Where it is (its
// drive and folders), a preview or its download, its details and, for
// editors who aren't guests, its versions. Editors also replace it with a
// new version, rename, move, delete it and share it outside the workspace.
//
// Previews (chooseDrivePreview): a PNG, JPEG, GIF or WebP image in <img>,
// from a Blob whose type comes from this app's own allowlist; text and CSV
// through GET /api/drive-files/:id/preview, as plain text or a table; a PDF in
// the sandboxed PDF viewer (pdf-viewer.tsx) only when the API's capabilities
// say pdf_viewer (on by default), otherwise as a download; video and audio in the
// browser's own player (media-player.tsx), loaded only after Play. Nothing else is
// shown here: a Blob of any other type would open on Deft's origin.

import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import useSWR, { useSWRConfig } from 'swr';
import { ChevronRight, Download, Lock, MoreHorizontal } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { usePageTitle } from '@/lib/use-page-title';
import { driveWrite, fetchJson, isNoAccess } from '@/lib/drive-actions';
import { namesWithDefty } from '@/lib/collab-people';
import { formatDateTime, formatRelative } from '@/lib/time';
import {
  CATEGORY_LABEL, chooseDrivePreview, downloadDriveFile, driveFileCategory, driveFileKey, driveFilePageKey, driveFilePreviewKey, driveFilesKey,
  driveFileTrashKey, driveFileVersionsKey, fetchDriveFileBlob, formatBytes, LINKS_WORK_AGAIN, parseCsvPreview, uploadDriveFile,
  type DriveFileDetail, type DriveFileDto, type DriveFileVersion,
} from '@/lib/drive-files';
import { EmptyState } from '@/components/empty-state';
import { Callout } from '@/components/controls/callout';
import { AppMenu, type AppMenuItem } from '@/components/overlay-primitives';
import { fetchScopedJson, membersKey } from '@/components/documents/document-keys';
import { DriveFileIcon } from './drive-file-icon';
import { DriveFileDeleteDialog, DriveFileMoveDialog, DriveFileRenameDialog } from './drive-file-dialogs';
import { useDriveFilesCapabilities } from './drive-upload';
import { FileLinksCard, ShareOutsideDialog, useFileLinks } from './file-links';
import { PdfViewer } from './pdf-viewer';
import { MediaPlayer } from './media-player';
import { mayBePlayable } from '@/lib/drive-media';

const CONTAINER = 'mx-auto w-full max-w-[1120px] px-4 md:px-8';

function ImagePreview({ file, blobType }: { file: DriveFileDto; blobType: string }): JSX.Element {
  // A new version is a new current file: updated_at changes with it. The
  // result is kept with the key it was loaded for, so an older one never shows.
  const key = `${file.id}:${file.updated_at}:${blobType}`;
  const [loaded, setLoaded] = useState<{ key: string; url: string | null; failed: boolean } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let made: string | null = null;
    void fetchDriveFileBlob(file.id, blobType, null, controller.signal, 'preview')
      .then((blob) => { if (!controller.signal.aborted) { made = URL.createObjectURL(blob); setLoaded({ key, url: made, failed: false }); } })
      .catch(() => { if (!controller.signal.aborted) setLoaded({ key, url: null, failed: true }); });
    return () => { controller.abort(); if (made) URL.revokeObjectURL(made); };
  }, [file.id, blobType, key]);
  const current = loaded?.key === key ? loaded : null;
  const url = current?.url ?? null;
  const failed = current?.failed ?? false;
  if (failed) return <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load the preview.</p>;
  if (!url) return <div aria-busy="true" aria-label="Loading preview" className="skeleton h-64 w-full rounded-xl" />;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- a Blob URL of the file's own bytes, never optimised
    <img src={url} alt={file.name} className="mx-auto max-h-[70vh] max-w-full rounded-lg object-contain" />
  );
}

function TextPreview({ file, csv }: { file: DriveFileDto; csv: ',' | '\t' | null }): JSX.Element {
  const preview = useSWR<{ kind: string; text: string; truncated: boolean }>(`${driveFilePreviewKey(file.id)}#${file.updated_at}`,
    () => fetchJson(driveFilePreviewKey(file.id)), { revalidateOnFocus: false });
  const table = useMemo(() => (csv && preview.data ? parseCsvPreview(preview.data.text, csv) : null), [csv, preview.data]);
  if (preview.error) return <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load the preview.</p>;
  if (!preview.data) return <div aria-busy="true" aria-label="Loading preview" className="skeleton h-48 w-full rounded-xl" />;
  const cut = preview.data.truncated || (table !== null && (table.truncatedRows || table.truncatedColumns));
  return (
    <div className="flex flex-col gap-2">
      {table ? (
        <div className="deft-soft-card max-h-[70vh] overflow-auto">
          <table className="min-w-full border-collapse text-[13px]" style={{ color: 'var(--on-surface)' }}>
            <tbody>
              {table.rows.map((row, r) => (
                <tr key={r} style={r === 0 ? { background: 'var(--surface-container-high)', fontWeight: 600 } : undefined}>
                  {row.map((cell, c) => (
                    <td key={c} className="max-w-[320px] truncate border-b border-r px-2 py-1" style={{ borderColor: 'var(--ghost-border)' }} title={cell}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <pre className="deft-soft-card max-h-[70vh] overflow-auto whitespace-pre-wrap p-3 text-[13px] [overflow-wrap:anywhere]"
          style={{ color: 'var(--on-surface)' }}>
          {preview.data.text}
        </pre>
      )}
      {cut && <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Showing the start of the file. Download it to see all of it.</p>}
    </div>
  );
}

function Preview({ file, onDownload }: { file: DriveFileDto; onDownload: () => void }): JSX.Element {
  const choice = chooseDrivePreview(file);
  const { pdfViewer } = useDriveFilesCapabilities();
  if (choice.kind === 'download' && choice.reason === 'pdf' && pdfViewer) return <PdfViewer key={`${file.id}:${file.updated_at}`} file={file} onDownload={onDownload} />;
  if (choice.kind === 'image') return <ImagePreview file={file} blobType={choice.blobType} />;
  if (choice.kind === 'text') return <TextPreview file={file} csv={null} />;
  if (choice.kind === 'csv') return <TextPreview file={file} csv={choice.delimiter} />;
  // Keyed by version, so a new version starts over and a rename doesn't.
  if (mayBePlayable(file)) return <MediaPlayer key={`${file.id}:${file.version_count}`} file={file} onDownload={onDownload} />;
  const reason = choice.reason === 'pdf'
    ? 'PDF preview is turned off on this server. Download the file to view it.'
    : choice.reason === 'download_only'
      ? 'This kind of file is kept for download only.'
      : 'There’s no preview for this kind of file.';
  return (
    <div data-preview="download" className="deft-soft-card flex flex-col items-center gap-3 px-4 py-12 text-center">
      <span style={{ color: 'var(--on-surface-variant)' }}><DriveFileIcon name={file.name} mimeType={file.mime_type} size={36} /></span>
      <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{reason}</p>
      <button type="button" onClick={onDownload} className="deft-btn deft-btn-primary">
        <Download size={14} aria-hidden="true" />Download
      </button>
    </div>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{label}</dt>
      <dd className="min-w-0 text-[13px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{children}</dd>
    </div>
  );
}

export function DriveFilePage({ fileId }: { fileId: string }): JSX.Element {
  const router = useRouter();
  const { org, sessionCacheScope } = useAuth();
  const { mutate } = useSWRConfig();
  // Files switched off (DEFT_DRIVE_FILES_ENABLED): no request, and nothing cached is shown.
  const fileCaps = useDriveFilesCapabilities();
  const detail = useSWR<DriveFileDetail>(driveFilePageKey(fileId, fileCaps.enabled), fetchJson, { shouldRetryOnError: (err) => !isNoAccess(err) });
  // What was read stays when a later look at it fails: a window may be open over it, with a name typed into it.
  const unreadable = Boolean(detail.error) && (!detail.data || isNoAccess(detail.error));
  usePageTitle(detail.data && !unreadable && fileCaps.enabled ? detail.data.file.name : null);
  const versions = useSWR<{ versions: DriveFileVersion[] }>(detail.data?.can_see_versions ? driveFileVersionsKey(fileId) : null, fetchJson);
  // Links outside: edit on the drive, and not a guest, as for versions. The card reads the same key.
  const canShareOutside = Boolean(detail.data?.can_edit && detail.data.can_see_versions);
  const links = useFileLinks(canShareOutside ? fileId : null);
  const people = useSWR<Array<{ id: string; name: string | null }>>(detail.data ? membersKey(sessionCacheScope) : null, fetchScopedJson, { revalidateOnFocus: false });
  const names = useMemo(() => namesWithDefty(new Map((Array.isArray(people.data) ? people.data : [])
    .filter((m) => typeof m.name === 'string' && m.name.trim()).map((m) => [m.id, m.name!] as const)), org?.defty_user_id ?? null), [people.data, org?.defty_user_id]);
  const [message, setMessage] = useState<string | null>(null);
  /** Said after a change that went through. */
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'rename' | 'move' | 'delete' | 'share' | null>(null);
  // A window shows why its own change was not made, not what was said before it was opened.
  const openDialog = (which: 'rename' | 'move' | 'delete' | 'share') => { setMessage(null); setDialog(which); };
  /** What its window said goes with it. */
  const closeDialog = () => { setMessage(null); setDialog(null); };
  const [menuOpen, setMenuOpen] = useState(false);
  const [uploading, setUploading] = useState<{ sent: number; total: number } | null>(null);
  const menuAnchor = useRef<HTMLButtonElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);

  const refresh = async (driveIds: string[] = []) => {
    await Promise.allSettled([
      detail.mutate(), versions.mutate(), links.mutate(),
      ...driveIds.flatMap((id) => [mutate(driveFilesKey(id)), mutate(driveFileTrashKey(id))]),
    ]);
  };

  /** Not made: its window says so at once, not after a server that is away was asked again. */
  const refreshAfter = async (made: boolean, driveIds: string[]) => {
    const refreshed = refresh(driveIds);
    if (made) await refreshed;
  };

  const download = (versionId?: string, name?: string) => {
    const file = detail.data?.file;
    if (!file) return;
    void downloadDriveFile(file.id, name ?? file.name, versionId).catch((error: unknown) => {
      setMessage(error instanceof Error ? error.message : 'Could not download the file.');
    });
  };

  const write = async (request: () => Promise<{ ok: boolean; message?: string }>) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    setNotice(null);
    const outcome = await request();
    if (!outcome.ok) setMessage(outcome.message ?? 'Something went wrong');
    setBusy(false);
  };

  if (!fileCaps.enabled && !fileCaps.loading) {
    return (
      <div className="flex-1 overflow-y-auto">
        <div className={CONTAINER}>
          {fileCaps.failed ? (
            <div className="flex flex-col items-center gap-3 py-16">
              <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load this file.</p>
              <button type="button" className="deft-btn deft-btn-secondary" onClick={fileCaps.retry}>Try again</button>
            </div>
          ) : (
            <EmptyState
              icon={<Lock size={18} strokeWidth={1.5} style={{ color: 'var(--on-surface-variant)' }} />}
              title="This file isn’t available"
              description="Files aren’t switched on in this workspace."
              action={{ label: 'All drives', href: '/drive' }}
            />
          )}
        </div>
      </div>
    );
  }
  if (unreadable) {
    return (
      <div className="flex-1 overflow-y-auto">
        <div className={CONTAINER}>
          {isNoAccess(detail.error) ? (
            <EmptyState
              icon={<Lock size={18} strokeWidth={1.5} style={{ color: 'var(--on-surface-variant)' }} />}
              title="This file isn’t available"
              description="It may have been deleted, or you don’t have access to its drive."
              action={{ label: 'All drives', href: '/drive' }}
            />
          ) : (
            <div className="flex flex-col items-center gap-3 py-16">
              <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load this file.</p>
              <button type="button" className="deft-btn deft-btn-secondary" onClick={() => { void detail.mutate(); }}>Try again</button>
            </div>
          )}
        </div>
      </div>
    );
  }
  if (!detail.data) {
    return (
      <div className="flex-1 overflow-y-auto">
        <div className={`${CONTAINER} flex flex-col gap-4 pt-8`} aria-busy="true" aria-label="Loading">
          <div className="skeleton h-6 w-2/5" />
          <div className="skeleton h-64 w-full rounded-xl" />
        </div>
      </div>
    );
  }

  const { file, drive, folders, can_edit: canEdit, can_see_versions: canSeeVersions } = detail.data;
  const person = (id: string | null) => (id ? names.get(id) ?? null : null);
  const category = driveFileCategory(file);
  const driveHref = `/drive/${encodeURIComponent(drive.id)}`;
  const menuItems: AppMenuItem[] = [
    { label: 'Rename', onSelect: () => openDialog('rename') },
    { label: 'Move…', onSelect: () => openDialog('move') },
    ...(canShareOutside && links.data?.enabled ? [{ label: 'Share outside', onSelect: () => openDialog('share') }] : []),
    { label: 'Delete', danger: true, separatorBefore: true, onSelect: () => openDialog('delete') },
  ];

  const replace = (picked: File) => write(async () => {
    setUploading({ sent: 0, total: picked.size });
    const outcome = await uploadDriveFile({ fileId: file.id }, picked, { onProgress: (sent, total) => setUploading({ sent, total }) });
    setUploading(null);
    await refresh([drive.id]);
    return outcome.ok ? { ok: true } : { ok: false, message: outcome.message };
  });

  return (
    <div className="flex-1 overflow-y-auto">
      <div className={`${CONTAINER} flex flex-col gap-4 pb-10`}>
        <nav aria-label="Where this file is" className="flex min-w-0 flex-wrap items-center gap-1 pt-6 text-[13px] md:pt-8" style={{ color: 'var(--on-surface-variant)' }}>
          {/* Not deft-row-link: on touch its ::after fills the nearest positioned ancestor, which here
              covered the whole page and took every tap. The link's own padding makes it 44 px tall. */}
          {/* No drive crumb for someone who reaches the file only through a chat's folder: they can't open the drive. */}
          {drive.name !== null && (
            <Link href={driveHref} className="block max-w-[40vw] truncate py-3 leading-5 md:max-w-[240px] md:py-0">{drive.kind === 'personal' ? 'My drive' : drive.name}</Link>
          )}
          {folders.map((folder, index) => (
            <span key={folder.id} className="flex min-w-0 items-center gap-1">
              {(drive.name !== null || index > 0) && <ChevronRight size={12} aria-hidden="true" />}
              <span className="max-w-[30vw] truncate md:max-w-[200px]">{folder.name}</span>
            </span>
          ))}
        </nav>
        <header className="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <div aria-hidden="true" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl" style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
              <DriveFileIcon name={file.name} mimeType={file.mime_type} size={20} />
            </div>
            <div className="min-w-0">
              <h1 title={file.name} className="deft-page-title -mb-1 line-clamp-2 pb-1 pr-0.5 [overflow-wrap:anywhere] lg:truncate" style={{ color: 'var(--on-surface)' }}>{file.name}</h1>
              <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{CATEGORY_LABEL[category]} · {formatBytes(file.size_bytes)}</p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button type="button" onClick={() => download()} className="deft-btn deft-btn-primary">
              <Download size={14} aria-hidden="true" />Download
            </button>
            {canEdit && (
              <>
                <button type="button" disabled={busy} onClick={() => replaceInput.current?.click()} className="deft-btn deft-btn-secondary">
                  Upload new version
                </button>
                <button
                  ref={menuAnchor}
                  type="button"
                  className="deft-icon-button"
                  aria-label={`More actions for ${file.name}`}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen((open) => !open)}
                >
                  <MoreHorizontal size={16} aria-hidden="true" />
                </button>
                <input
                  ref={replaceInput}
                  type="file"
                  hidden
                  tabIndex={-1}
                  aria-hidden="true"
                  onChange={(event) => {
                    const picked = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (picked) void replace(picked);
                  }}
                />
              </>
            )}
          </div>
        </header>
        {message && !dialog && <Callout tone="error" urgent onClose={() => setMessage(null)}>{message}</Callout>}
        {notice && <Callout tone="info" onClose={() => setNotice(null)}>{notice}</Callout>}
        {uploading && (
          <div role="status" aria-live="polite" className="flex flex-col gap-1">
            <span className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Uploading the new version…</span>
            <div role="progressbar" aria-label="Uploading the new version" aria-valuemin={0} aria-valuemax={100}
              aria-valuenow={uploading.total > 0 ? Math.round((uploading.sent / uploading.total) * 100) : 0}
              className="h-1 w-full overflow-hidden rounded-full" style={{ background: 'var(--surface-container-high)' }}>
              <div className="h-full rounded-full" style={{ width: `${uploading.total > 0 ? (uploading.sent / uploading.total) * 100 : 0}%`, background: 'var(--primary-container)' }} />
            </div>
          </div>
        )}
        <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
          <section aria-label="Preview" className="min-w-0">
            <Preview file={file} onDownload={() => download()} />
          </section>
          <aside className="flex min-w-0 flex-col gap-6">
            <section aria-labelledby="file-details-heading" className="deft-soft-card p-4">
              <h2 id="file-details-heading" className="deft-section-title pb-2" style={{ color: 'var(--on-surface)' }}>Details</h2>
              <dl className="grid grid-cols-2 gap-3 lg:grid-cols-1">
                <Detail label="Type">{CATEGORY_LABEL[category]}</Detail>
                <Detail label="Size">{formatBytes(file.size_bytes)}</Detail>
                <Detail label="Added">
                  <span title={formatDateTime(file.created_at)}>{formatRelative(file.created_at)}</span>
                  {person(file.created_by) && <> by {person(file.created_by)}</>}
                </Detail>
                <Detail label="Last changed">
                  <span title={formatDateTime(file.updated_at)}>{formatRelative(file.updated_at)}</span>
                  {person(file.updated_by) && <> by {person(file.updated_by)}</>}
                </Detail>
                <Detail label="Versions">{file.version_count}</Detail>
              </dl>
            </section>
            {canShareOutside && <FileLinksCard fileId={file.id} onShare={() => openDialog('share')} />}
            {canSeeVersions && (
              <section aria-labelledby="file-versions-heading" className="deft-soft-card p-4">
                <h2 id="file-versions-heading" className="deft-section-title pb-2" style={{ color: 'var(--on-surface)' }}>Versions</h2>
                {versions.error ? (
                  <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Couldn&apos;t load the versions.</p>
                ) : !versions.data ? (
                  <div className="skeleton h-16 w-full" aria-busy="true" aria-label="Loading versions" />
                ) : (
                  <ul className="flex flex-col">
                    {versions.data.versions.map((version) => (
                      <li key={version.id} data-version-row="" className="flex min-h-[44px] min-w-0 items-center gap-2 border-b py-1 last:border-b-0" style={{ borderColor: 'var(--ghost-border)' }}>
                        <div className="min-w-0 flex-1">
                          <div className="text-[13px]" style={{ color: 'var(--on-surface)' }}>
                            Version {version.version_number}{version.current ? ' · Current' : ''}
                          </div>
                          <div className="truncate text-[12px]" style={{ color: 'var(--on-surface-variant)' }} title={formatDateTime(version.created_at)}>
                            {[formatRelative(version.created_at), person(version.created_by), formatBytes(version.size_bytes)].filter(Boolean).join(' · ')}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="deft-icon-button shrink-0"
                          aria-label={`Download version ${version.version_number}`}
                          onClick={() => download(version.current ? undefined : version.id,
                            version.current ? file.name : versionedName(file.name, version.version_number))}
                        >
                          <Download size={14} aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
          </aside>
        </div>
      </div>
      {canEdit && <AppMenu open={menuOpen} onClose={() => setMenuOpen(false)} anchorRef={menuAnchor} items={menuItems} ariaLabel={`Actions for ${file.name}`} />}
      {dialog === 'rename' && (
        <DriveFileRenameDialog name={file.name} busy={busy} failure={message} onClose={closeDialog} onRename={(name) => {
          void write(async () => {
            const outcome = await driveWrite(() => api.patch(driveFileKey(file.id), { name }), 'Could not rename the file');
            if (outcome.ok) setDialog(null);
            await refreshAfter(outcome.ok, [drive.id]);
            return outcome;
          });
        }} />
      )}
      {dialog === 'move' && (
        <DriveFileMoveDialog
          fileName={file.name} currentDriveId={drive.id} currentFolderId={file.folder_id} busy={busy} failure={message} onClose={closeDialog}
          onMove={(target) => {
            void write(async () => {
              const outcome = await driveWrite<{ links_work_again?: boolean }>(() => api.patch(driveFileKey(file.id), { drive_id: target.driveId, folder_id: target.folderId }),
                'Could not move the file');
              if (outcome.ok) setDialog(null);
              if (outcome.ok && outcome.body.links_work_again) setNotice(LINKS_WORK_AGAIN);
              await refreshAfter(outcome.ok, [drive.id, target.driveId]);
              return outcome;
            });
          }}
        />
      )}
      {dialog === 'share' && canShareOutside && <ShareOutsideDialog file={file} onClose={() => setDialog(null)} />}
      {dialog === 'delete' && (
        <DriveFileDeleteDialog busy={busy} failure={message} onClose={closeDialog} onConfirm={() => {
          void write(async () => {
            const outcome = await driveWrite(() => api.delete(driveFileKey(file.id)), 'Could not delete the file');
            if (outcome.ok) {
              setDialog(null);
              await Promise.allSettled([mutate(driveFilesKey(drive.id)), mutate(driveFileTrashKey(drive.id))]);
              router.push(driveHref);
            }
            return outcome;
          });
        }} />
      )}
    </div>
  );
}

/** `report.pdf` as version 3: `report (version 3).pdf`, as the API names it. */
export function versionedName(name: string, version: number): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (version ${version})${name.slice(dot)}` : `${name} (version ${version})`;
}
