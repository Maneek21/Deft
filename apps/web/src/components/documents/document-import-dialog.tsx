'use client';

// Document import dialog (Lane IMPEX): imports a Markdown (.md), HTML (.html)
// or Word (.docx) file, or a zip of them (a Notion export, files downloaded
// from Google Drive), into a chosen drive and optional folder via streaming raw
// binary upload to POST /api/documents/import. Then it reports what was made,
// and names every file that was skipped, and what was left out of the others,
// as a list that can be copied.

import { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import useSWR, { useSWRConfig } from 'swr';
import { CheckCircle2, Copy, FileUp, Upload } from 'lucide-react';
import { api } from '@/lib/api';
import { driveTreeKey } from '@/lib/drive-actions';
import { driveLabel, type DriveListItem } from '@/lib/drive-tree';
import { AppDialog } from '@/components/overlay-primitives';
import { Callout } from '@/components/controls/callout';
import { MenuSelect, type MenuSelectOption } from '@/components/controls/menu-select';
import { drivesListKey, driveTreeListKey, fetchScopedJson, type SessionScope } from './document-keys';

export type ImportedDocumentItem = {
  id: string;
  title: string;
  drive_id: string;
  folder_id: string | null;
  parent_document_id: string | null;
  version_id: string;
};

export type DocumentImportReport = {
  format: 'markdown' | 'html' | 'docx' | 'notion_zip';
  partial: boolean;
  drive_id: string;
  container_folder_id: string | null;
  documents: ImportedDocumentItem[];
  folders_created: number;
  images_imported: number;
  skipped_csvs: string[];
  skipped_other_files: string[];
  /** Every file of a zip that became no document, with the reason in words. */
  skipped: Array<{ name: string; reason: string; detail: string }>;
  /** What was left out of a file that did become one. */
  notes: Array<{ name: string; detail: string }>;
  dropped_unsafe_count: number;
  dropped_remote_images: number;
  split_documents_count: number;
  warnings: string[];
};

const countOf = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;

/** The skipped files, and what was left out of the others, as text: one line each. */
export function importListText(report: Pick<DocumentImportReport, 'skipped' | 'notes'>): string {
  return [...report.skipped, ...report.notes].map((line) => `${line.name}: ${line.detail}`).join('\n');
}

const ROOT_FOLDER = '__root';
const ACCEPT_EXTENSIONS = '.md,.markdown,.html,.htm,.docx,.zip';
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_TEXT_BYTES = 5 * 1024 * 1024;

type TreeFolder = { id: string; name: string; parent_folder_id: string | null };

function editableDrives(drives: DriveListItem[] | undefined): DriveListItem[] {
  return (drives ?? []).filter((d) => d.role === 'edit' || d.role === 'full');
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * What the dialog says for a refusal the server names by code, where its own text says less than the person needs.
 * IMPORT_TIMEOUT (api lib/document-import-worker-runner.ts): the import ran out of time and nothing was added.
 */
export const IMPORT_TIMEOUT_MESSAGE = 'The import took too long and nothing was added. Try again.';
// A Map, so a code from the server such as "constructor" finds nothing of an object's own.
const MESSAGES_BY_CODE: ReadonlyMap<string, string> = new Map([['IMPORT_TIMEOUT', IMPORT_TIMEOUT_MESSAGE]]);

/** Uploads `file` as raw binary stream to POST /api/documents/import and returns the report or error message. */
export async function submitDocumentImport(
  file: File,
  driveId: string,
  folderId: string | null,
  /** Import a zip that is already in the drive, as a second copy. */
  again = false,
): Promise<{ ok: true; report: DocumentImportReport } | { ok: false; message: string; alreadyImported?: boolean }> {
  const params = new URLSearchParams({ filename: file.name, drive_id: driveId });
  if (folderId) params.set('folder_id', folderId);
  if (again) params.set('again', '1');
  try {
    const res = await api.fetch(`/api/documents/import?${params.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const body = await res.json().catch(() => null) as { import?: DocumentImportReport; error?: unknown; code?: unknown } | null;
    if (res.ok && body?.import) {
      // An older server, during an update, answers without the two lists.
      return { ok: true, report: { ...body.import, skipped: body.import.skipped ?? [], notes: body.import.notes ?? [] } };
    }
    const byCode = typeof body?.code === 'string' ? MESSAGES_BY_CODE.get(body.code) : undefined;
    return {
      ok: false,
      message: byCode ?? (typeof body?.error === 'string' && body.error.trim() ? body.error : 'Could not import this file.'),
      alreadyImported: body?.code === 'ALREADY_IMPORTED',
    };
  } catch {
    return { ok: false, message: 'Could not reach the server. Check your connection and try again.' };
  }
}

/** The files an import skipped, then what it left out of the others, in one list with a Copy button. */
function LeftOutList({ report }: { report: DocumentImportReport }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const parts = [
    { title: 'Skipped files', lines: report.skipped },
    { title: 'Imported, with something left out', lines: report.notes },
  ].filter((part) => part.lines.length > 0);
  if (parts.length === 0) return null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(importListText(report));
      setCopied(true);
    } catch {
      setCopied(false);
      if (list.current) window.getSelection()?.selectAllChildren(list.current);
    }
  };
  return (
    <section aria-label="Not imported" className="flex flex-col gap-1">
      <div className="flex min-h-8 items-center justify-between gap-2">
        <p role="status" className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
          {copied === true ? 'List copied.' : copied === false ? 'Couldn’t copy it. The list is selected: copy it yourself.' : 'Not imported'}
        </p>
        <button type="button" onClick={() => { void copy(); }} className="deft-btn deft-btn-secondary deft-btn-sm shrink-0">
          <Copy size={14} aria-hidden="true" />Copy list
        </button>
      </div>
      <div ref={list} tabIndex={0} role="group" aria-label="Files and reasons" className="max-h-56 overflow-y-auto rounded-md border px-3 py-2 text-[13px] leading-5" style={{ borderColor: 'var(--ghost-border)' }}>
        {parts.map((part) => (
          <div key={part.title} className="mb-2 last:mb-0">
            <h3 className="text-[12px] font-medium" style={{ color: 'var(--on-surface-variant)' }}>{part.title}</h3>
            <ul>
              {part.lines.map((line, index) => (
                <li key={index} className="py-1 [overflow-wrap:anywhere]">
                  {line.name}
                  <span className="block text-[12px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>{line.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

function ZipHelp() {
  return (
    <details className="text-[13px] leading-5" style={{ color: 'var(--on-surface-variant)' }}>
      <summary className="cursor-pointer rounded-[var(--radius-sm)] py-1 max-[720px]:py-3 pointer-coarse:py-3">How to get a zip of your docs</summary>
      <dl className="mt-1 flex flex-col gap-2">
        <div>
          <dt className="font-medium" style={{ color: 'var(--on-surface)' }}>Google Docs</dt>
          <dd>In Google Drive, choose the files or a folder, then Download. Google makes a zip of Word files.</dd>
        </div>
        <div>
          <dt className="font-medium" style={{ color: 'var(--on-surface)' }}>Confluence</dt>
          <dd>Export the space as HTML. For one page, export to Word, then open the file in Word and save it as .docx.</dd>
        </div>
        <div>
          <dt className="font-medium" style={{ color: 'var(--on-surface)' }}>Notion</dt>
          <dd>Export as Markdown &amp; CSV, or as HTML.</dd>
        </div>
      </dl>
      <p className="mt-2">One zip can hold up to 200 docs. Folders in it stay folders. Excel, PowerPoint and PDF files are skipped and listed.</p>
    </details>
  );
}

export function DocumentImportDialog({
  open,
  defaultDriveId,
  scope,
  onClose,
  onImported,
}: {
  open: boolean;
  defaultDriveId: string;
  scope: SessionScope;
  onClose: () => void;
  onImported: (firstDocumentId: string) => void | Promise<void>;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { mutate } = useSWRConfig();
  const [selectedDriveId, setSelectedDriveId] = useState(defaultDriveId);
  const [selectedFolderId, setSelectedFolderId] = useState<string>(ROOT_FOLDER);
  const [file, setFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [alreadyImported, setAlreadyImported] = useState<string | null>(null);
  const [report, setReport] = useState<DocumentImportReport | null>(null);

  const drives = useSWR<{ drives: DriveListItem[] }>(open ? drivesListKey(scope) : null, fetchScopedJson, {
    revalidateOnFocus: false,
  });
  const tree = useSWR<{ folders?: TreeFolder[] }>(
    open && selectedDriveId ? driveTreeListKey(scope, selectedDriveId) : null,
    fetchScopedJson,
    { revalidateOnFocus: false },
  );

  const driveOptions = useMemo<MenuSelectOption<string>[]>(() => {
    const list = editableDrives(drives.data?.drives);
    const opts = list.map((d) => ({ value: d.id, label: driveLabel(d) }));
    if (selectedDriveId && !opts.some((o) => o.value === selectedDriveId)) {
      opts.unshift({ value: selectedDriveId, label: 'Current drive' });
    }
    return opts;
  }, [drives.data?.drives, selectedDriveId]);

  const folderOptions = useMemo<MenuSelectOption<string>[]>(() => {
    const folders = Array.isArray(tree.data?.folders) ? tree.data.folders : [];
    const byId = new Map(folders.map((f) => [f.id, f]));
    const fullPath = (folder: TreeFolder): string => {
      const parts: string[] = [folder.name];
      const seen = new Set<string>([folder.id]);
      let parentId = folder.parent_folder_id;
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = byId.get(parentId);
        if (!parent) break;
        parts.unshift(parent.name);
        parentId = parent.parent_folder_id;
      }
      return parts.join(' / ');
    };
    return [
      { value: ROOT_FOLDER, label: 'Drive root' },
      ...folders.map((f) => ({ value: f.id, label: fullPath(f) })),
    ];
  }, [tree.data?.folders]);

  const handleClose = () => {
    if (importing) return;
    setFile(null);
    setError(null);
    setAlreadyImported(null);
    setReport(null);
    setSelectedDriveId(defaultDriveId);
    setSelectedFolderId(ROOT_FOLDER);
    onClose();
  };

  const handlePickFile = (picked: File | null) => {
    setError(null);
    setAlreadyImported(null);
    if (!picked) {
      setFile(null);
      return;
    }
    const lower = picked.name.toLowerCase();
    const isText = lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.html') || lower.endsWith('.htm');
    const isArchive = lower.endsWith('.docx') || lower.endsWith('.zip');
    if (!isText && !isArchive) {
      setFile(null);
      setError('Choose a Word (.docx), Markdown (.md) or HTML (.html) file, or a zip of them (.zip).');
      return;
    }
    const maxBytes = isText ? MAX_TEXT_BYTES : MAX_ARCHIVE_BYTES;
    if (picked.size > maxBytes) {
      setFile(null);
      setError(`This file is too large (max ${Math.round(maxBytes / (1024 * 1024))} MB for this format).`);
      return;
    }
    setFile(picked);
  };

  const handleImport = async () => {
    if (!file || importing) return;
    const again = alreadyImported !== null;
    setImporting(true);
    setError(null);
    setAlreadyImported(null);
    try {
      const folderId = selectedFolderId === ROOT_FOLDER ? null : selectedFolderId;
      const outcome = await submitDocumentImport(file, selectedDriveId, folderId, again);
      if (outcome.ok) {
        setReport(outcome.report);
        // The drive's page and the sidebar show the new documents now, whichever way this window is left.
        void mutate(driveTreeKey(selectedDriveId));
        void mutate(driveTreeListKey(scope, selectedDriveId));
      } else if (outcome.alreadyImported) {
        setAlreadyImported(outcome.message);
      } else {
        setError(outcome.message);
      }
    } finally {
      setImporting(false);
    }
  };

  const firstDoc = report?.documents[0] ?? null;

  return (
    <AppDialog
      open={open}
      onClose={handleClose}
      title={report ? 'Import complete' : 'Import documents'}
      description={report
        ? undefined
        : 'Import a Word (.docx), Markdown (.md) or HTML (.html) file, or a zip of them, into a drive.'}
      width={480}
      footer={report ? (
        <div className="flex justify-end gap-2">
          <button type="button" onClick={handleClose} className="deft-btn deft-btn-ghost">
            Close
          </button>
          {firstDoc && (
            <button
              type="button"
              onClick={() => {
                const targetId = firstDoc.id;
                handleClose();
                void onImported(targetId);
              }}
              className="deft-btn deft-btn-primary"
            >
              Open document
            </button>
          )}
        </div>
      ) : (
        <div className="flex justify-end gap-2">
          <button type="button" onClick={handleClose} disabled={importing} className="deft-btn deft-btn-ghost">
            Cancel
          </button>
          <button
            type="button"
            disabled={!file || importing}
            onClick={() => { void handleImport(); }}
            className="deft-btn deft-btn-primary"
          >
            {importing ? 'Importing…' : alreadyImported ? 'Import a second copy' : 'Import'}
          </button>
        </div>
      )}
    >
      {report ? (
        <div className="flex flex-col gap-3 text-[13px]" style={{ color: 'var(--on-surface)' }}>
          <div className="flex items-start gap-2.5 rounded-md border p-3" style={{ borderColor: 'var(--ghost-border)', background: 'var(--surface-container-low)' }}>
            <CheckCircle2 size={18} strokeWidth={1.75} className="mt-0.5 shrink-0" style={{ color: 'var(--status-green)' }} />
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                {countOf(report.documents.length, 'doc')} imported{report.skipped.length > 0 ? `, ${countOf(report.skipped.length, 'file')} skipped` : ''}.
              </p>
              {(report.folders_created > 0 || report.images_imported > 0) && (
                <p className="mt-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                  With {[
                    report.folders_created > 0 && countOf(report.folders_created, 'folder'),
                    report.images_imported > 0 && countOf(report.images_imported, 'picture'),
                  ].filter(Boolean).join(' and ')}.
                </p>
              )}
              {report.partial && (
                <p className="mt-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                  Import stopped early; the documents listed below were saved.
                </p>
              )}
            </div>
          </div>

          {report.documents.length > 0 && (
            <div className="flex flex-col gap-1">
              <p className="text-[12px] font-medium" style={{ color: 'var(--on-surface-variant)' }}>Created documents</p>
              <ul className="max-h-40 overflow-y-auto rounded-md border px-3 py-2 text-[13px]" style={{ borderColor: 'var(--ghost-border)' }}>
                {report.documents.slice(0, 25).map((doc) => (
                  <li key={doc.id} className="truncate py-0.5">
                    <Link
                      href={`/d/${encodeURIComponent(doc.id)}`}
                      onClick={handleClose}
                      className="hover:underline"
                      style={{ color: 'var(--primary)' }}
                    >
                      {doc.title || 'Untitled'}
                    </Link>
                  </li>
                ))}
                {report.documents.length > 25 && (
                  <li className="pt-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                    …and {report.documents.length - 25} more
                  </li>
                )}
              </ul>
            </div>
          )}

          <LeftOutList report={report} />

          {report.dropped_remote_images > 0 && (
            <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
              Replaced {report.dropped_remote_images} external image {report.dropped_remote_images === 1 ? 'reference' : 'references'} with placeholders to avoid remote loads.
            </p>
          )}

          {report.dropped_unsafe_count > 0 && (
            <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
              Removed {report.dropped_unsafe_count} unsafe HTML {report.dropped_unsafe_count === 1 ? 'element or attribute' : 'elements or attributes'}.
            </p>
          )}

          {report.warnings.length > 0 && (
            <ul className="list-disc pl-5 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
              {report.warnings.map((w, idx) => <li key={idx}>{w}</li>)}
            </ul>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3 text-[13px]">
          {error && <Callout tone="error" urgent onClose={() => setError(null)}>{error}</Callout>}
          {alreadyImported && <Callout tone="warn" urgent>{alreadyImported}</Callout>}

          <div className="flex flex-col gap-1">
            <span className="text-[12px] font-medium" style={{ color: 'var(--on-surface-variant)' }}>Destination drive</span>
            <MenuSelect
              ariaLabel="Destination drive"
              value={selectedDriveId}
              options={driveOptions}
              onChange={(nextDrive) => {
                setSelectedDriveId(nextDrive);
                setSelectedFolderId(ROOT_FOLDER);
                setAlreadyImported(null);
              }}
            />
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-[12px] font-medium" style={{ color: 'var(--on-surface-variant)' }}>Folder (optional)</span>
            <MenuSelect
              ariaLabel="Destination folder"
              value={selectedFolderId}
              options={folderOptions}
              onChange={setSelectedFolderId}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium" style={{ color: 'var(--on-surface-variant)' }}>File</span>
            <input
              ref={fileInputRef}
              type="file"
              accept={ACCEPT_EXTENSIONS}
              aria-label="Choose file to import"
              disabled={importing}
              onChange={(event) => handlePickFile(event.target.files?.[0] ?? null)}
              className="sr-only"
            />
            <button
              type="button"
              disabled={importing}
              onClick={() => fileInputRef.current?.click()}
              className="flex flex-col items-center justify-center gap-1.5 rounded-md border border-dashed px-4 py-6 text-center hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{ borderColor: 'var(--input-border)', color: 'var(--on-surface)' }}
            >
              {file ? <FileUp size={20} strokeWidth={1.5} /> : <Upload size={20} strokeWidth={1.5} />}
              <span className="font-medium">
                {file ? `${file.name} (${formatByteSize(file.size)})` : 'Choose a file to import'}
              </span>
              <span className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
                Word (.docx) or a zip (.zip) up to 50 MB · Markdown (.md) or HTML (.html) up to 5 MB
              </span>
            </button>
            <p role="status" className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
              {importing && file?.name.toLowerCase().endsWith('.zip') ? 'Reading one file at a time. A large zip can take a few minutes. Keep this window open.' : ''}
            </p>
            <ZipHelp />
          </div>
        </div>
      )}
    </AppDialog>
  );
}
