'use client';

// Uploading files into a drive (lib/drive-files.ts): the Upload button, the
// drop zone and the progress list. Self-contained, so the button can move
// into a "+ New" menu later: a caller gives a target (a drive, and a folder
// or the root) and hears about each file that finished.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type JSX, type ReactNode } from 'react';
import useSWR from 'swr';
import { CheckCircle2, FileUp, X, XCircle } from 'lucide-react';
import { fetchJson, HttpError } from '@/lib/drive-actions';
import {
  DRIVE_FILES_CAPABILITIES_KEY, formatBytes, uploadDriveFile, uploadProblem, type DriveFileDto,
} from '@/lib/drive-files';

/** The API's own answer is the limit; this is only the fallback before it arrives. */
const FALLBACK_MAX_BYTES = 50 * 1024 * 1024;
/** Uploads sent at once (the API allows a person three). */
const PARALLEL_UPLOADS = 2;
const SWITCHED_OFF = 'Files aren’t switched on in this workspace.';

/**
 * Whether files in drives are on (DEFT_DRIVE_FILES_ENABLED), the size
 * limit and whether the PDF viewer is on. Off until the API says otherwise; a 404 (a server without the
 * route) is off too. Any other failure is `failed`, retried a few times and
 * on focus, with `retry` for the page to offer: never shown as an empty drive.
 * `loading` is true until the first answer (or failure) arrives.
 * A 404 is off even after an earlier "on": the server no longer has file
 * routes. A refresh that fails any other way keeps the last answer: a network
 * blip doesn't hide files, and the API refuses every file route when files are
 * off whatever the page believes.
 */
export function useDriveFilesCapabilities(): { enabled: boolean; maxBytes: number; pdfViewer: boolean; linksOutside: boolean; failed: boolean; loading: boolean; retry: () => void } {
  const { data, error, mutate } = useSWR<{ files_enabled?: boolean; max_file_bytes?: number; pdf_viewer?: boolean; links_outside?: boolean }>(DRIVE_FILES_CAPABILITIES_KEY, fetchJson, {
    revalidateOnFocus: true, errorRetryCount: 4,
    shouldRetryOnError: (err) => !(err instanceof HttpError && err.status === 404),
  });
  const gone = error instanceof HttpError && error.status === 404;
  const on = !gone && data?.files_enabled === true;
  return {
    enabled: on,
    maxBytes: typeof data?.max_file_bytes === 'number' && data.max_file_bytes > 0 ? data.max_file_bytes : FALLBACK_MAX_BYTES,
    // The PDF viewer (DEFT_PDF_VIEWER_ENABLED): off unless the API says exactly true.
    pdfViewer: on && data?.pdf_viewer === true,
    // Links outside (lib/file-links.ts): an owner or admin can turn them off for the workspace.
    linksOutside: on && data?.links_outside === true,
    failed: data === undefined && error !== undefined && !gone,
    loading: data === undefined && error === undefined,
    retry: () => { void mutate(); },
  };
}

export type UploadTarget = { driveId: string; folderId: string | null };

export type UploadItem = {
  key: string; name: string; size: number; sent: number;
  status: 'waiting' | 'uploading' | 'done' | 'failed';
  message: string | null;
};

/**
 * The upload queue: `add` takes files for a target, sends PARALLEL_UPLOADS
 * at a time with progress, and calls `onUploaded` for each one that
 * finished. A file the size limit refuses fails at once, without sending.
 * `enabled` is whether files are on (useDriveFilesCapabilities): while they
 * are off nothing is added or started, and when they go off what is queued
 * fails and what is sending is cancelled.
 */
export function useDriveUploads(options: { maxBytes: number; enabled: boolean; onUploaded: (file: DriveFileDto) => void }) {
  const [items, setItems] = useState<UploadItem[]>([]);
  const queue = useRef<Array<{ key: string; file: File; target: UploadTarget }>>([]);
  const controllers = useRef(new Map<string, AbortController>());
  const running = useRef(0);
  /** Set when the page goes: the pump starts nothing more. */
  const disposed = useRef(false);
  const enabled = useRef(options.enabled);
  /** Uploads cancelled because files went off: they end saying so, whatever the switch is by then. */
  const stoppedByOff = useRef(new Set<string>());
  const onUploaded = useRef(options.onUploaded);
  useEffect(() => { onUploaded.current = options.onUploaded; }, [options.onUploaded]);

  const update = useCallback((key: string, change: Partial<UploadItem>) => {
    setItems((list) => list.map((item) => (item.key === key ? { ...item, ...change } : item)));
  }, []);

  const pump = useCallback(() => {
    const run = (): void => {
      while (!disposed.current && enabled.current && running.current < PARALLEL_UPLOADS && queue.current.length > 0) {
        const next = queue.current.shift()!;
        const controller = new AbortController();
        controllers.current.set(next.key, controller);
        running.current += 1;
        update(next.key, { status: 'uploading' });
        void uploadDriveFile(next.target, next.file, {
          signal: controller.signal,
          onProgress: (sent) => update(next.key, { sent }),
        }).then((outcome) => {
          if (outcome.ok) {
            update(next.key, { status: 'done', sent: next.file.size, message: null });
            onUploaded.current(outcome.file);
          } else {
            update(next.key, { status: 'failed', message: stoppedByOff.current.has(next.key) ? SWITCHED_OFF : outcome.message });
          }
        }).finally(() => {
          controllers.current.delete(next.key);
          stoppedByOff.current.delete(next.key);
          running.current -= 1;
          run();
        });
      }
    };
    run();
  }, [update]);

  const add = useCallback((files: File[], target: UploadTarget) => {
    const added: UploadItem[] = [];
    for (const file of files) {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const problem = enabled.current ? uploadProblem(file, options.maxBytes) : SWITCHED_OFF;
      added.push({ key, name: file.name, size: file.size, sent: 0, status: problem ? 'failed' : 'waiting', message: problem });
      if (!problem) queue.current.push({ key, file, target });
    }
    setItems((list) => [...list, ...added]);
    pump();
  }, [options.maxBytes, pump]);

  const cancel = useCallback((key: string) => {
    const controller = controllers.current.get(key);
    if (controller) { controller.abort(); return; }
    // Only a file still waiting; one that already ended (done or failed) keeps what it says.
    const waiting = queue.current.length;
    queue.current = queue.current.filter((entry) => entry.key !== key);
    if (queue.current.length !== waiting) update(key, { status: 'failed', message: 'Upload cancelled.' });
  }, [update]);

  const dismissFinished = useCallback(() => {
    setItems((list) => list.filter((item) => item.status === 'waiting' || item.status === 'uploading'));
  }, []);

  // Files switched off: nothing queued starts, and what is sending is cancelled. A layout effect,
  // so the switch reaches the queue as the render commits, before an upload that settles next can
  // start the one after it.
  useLayoutEffect(() => {
    enabled.current = options.enabled;
    if (options.enabled) { pump(); return; }
    const waiting = queue.current;
    queue.current = [];
    for (const entry of waiting) update(entry.key, { status: 'failed', message: SWITCHED_OFF });
    for (const [key, controller] of controllers.current) {
      stoppedByOff.current.add(key);
      controller.abort();
    }
  }, [options.enabled, pump, update]);

  // Leaving the page cancels what is still sending, and nothing queued starts after it.
  useEffect(() => {
    disposed.current = false;
    const active = controllers.current;
    return () => {
      disposed.current = true;
      queue.current = [];
      for (const controller of active.values()) controller.abort();
    };
  }, []);

  return { items, add, cancel, dismissFinished };
}

/** The Upload button: picks one or more files. */
export function DriveUploadButton({ disabled, onFiles, compact = false }: {
  disabled?: boolean; onFiles: (files: File[]) => void; compact?: boolean;
}): JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        aria-label="Upload files"
        disabled={disabled}
        onClick={() => input.current?.click()}
        className="deft-btn deft-btn-secondary deft-control-md px-3"
      >
        <FileUp size={14} strokeWidth={1.5} aria-hidden="true" />
        <span className={compact ? 'hidden md:inline' : undefined}>Upload</span>
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (files.length > 0) onFiles(files);
        }}
      />
    </>
  );
}

/** The files a drop holds; folders are left out (and counted), since folder upload isn't there yet. */
export function droppedFiles(transfer: DataTransfer): { files: File[]; folders: number } {
  const items = Array.from(transfer.items ?? []);
  if (items.length === 0) return { files: Array.from(transfer.files ?? []), folders: 0 };
  const files: File[] = [];
  let folders = 0;
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory: boolean } | null }).webkitGetAsEntry?.();
    if (entry?.isDirectory) { folders += 1; continue; }
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return { files, folders };
}

/** A drop zone around the drive's listing: files dropped on it are uploaded. Off when `enabled` is false. */
export function DriveDropZone({ enabled, onFiles, onFolders, children }: {
  enabled: boolean; onFiles: (files: File[]) => void; onFolders?: (count: number) => void; children: ReactNode;
}): JSX.Element {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  if (!enabled) return <>{children}</>;
  return (
    <div
      className="relative"
      onDragEnter={(event) => { if (!carriesFiles(event)) return; event.preventDefault(); depth.current += 1; setOver(true); }}
      onDragOver={(event) => { if (!carriesFiles(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }}
      onDragLeave={() => { depth.current = Math.max(0, depth.current - 1); if (depth.current === 0) setOver(false); }}
      onDrop={(event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        depth.current = 0;
        setOver(false);
        const { files, folders } = droppedFiles(event.dataTransfer);
        if (folders > 0) onFolders?.(folders);
        if (files.length > 0) onFiles(files);
      }}
    >
      {children}
      {over && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-[2] flex items-center justify-center rounded-xl border-2 border-dashed text-[13px] font-medium"
          style={{ borderColor: 'var(--primary-container)', background: 'color-mix(in srgb, var(--surface) 85%, transparent)', color: 'var(--on-surface)' }}
        >
          Drop files to upload
        </div>
      )}
    </div>
  );
}

/** The progress list: each file's name, size and progress, with Cancel while it sends and the reason when it failed. */
export function DriveUploadList({ items, onCancel, onDismiss }: {
  items: UploadItem[]; onCancel: (key: string) => void; onDismiss: () => void;
}): JSX.Element | null {
  if (items.length === 0) return null;
  const active = items.filter((item) => item.status === 'waiting' || item.status === 'uploading').length;
  const failed = items.filter((item) => item.status === 'failed').length;
  const summary = active > 0
    ? `Uploading ${active} ${active === 1 ? 'file' : 'files'}`
    : failed > 0 ? `${failed} ${failed === 1 ? 'upload' : 'uploads'} failed` : 'Uploads finished';
  return (
    <section aria-label="Uploads" className="deft-soft-card p-3">
      <div className="flex items-center justify-between gap-2 pb-2">
        <p role="status" aria-live="polite" className="text-[13px] font-medium" style={{ color: 'var(--on-surface)' }}>{summary}</p>
        {active === 0 && (
          <button type="button" onClick={onDismiss} className="deft-btn deft-btn-ghost text-[13px]">Clear</button>
        )}
      </div>
      <ul className="flex flex-col gap-2">
        {items.map((item) => {
          const percent = item.size > 0 ? Math.min(100, Math.round((item.sent / item.size) * 100)) : item.status === 'done' ? 100 : 0;
          return (
            <li key={item.key} className="flex min-w-0 items-center gap-2">
              <span aria-hidden="true" className="flex w-4 shrink-0 justify-center">
                {item.status === 'done' ? <CheckCircle2 size={14} style={{ color: 'var(--success, var(--primary))' }} />
                  : item.status === 'failed' ? <XCircle size={14} style={{ color: 'var(--danger)' }} /> : null}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate text-[13px]" style={{ color: 'var(--on-surface)' }} title={item.name}>{item.name}</span>
                  <span className="shrink-0 text-[12px]" style={{ color: 'var(--outline)' }}>{formatBytes(item.size)}</span>
                </div>
                {item.status === 'failed' && item.message ? (
                  <p className="text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--danger)' }}>{item.message}</p>
                ) : item.status !== 'done' ? (
                  <div
                    role="progressbar"
                    aria-label={`Uploading ${item.name}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                    className="mt-1 h-1 w-full overflow-hidden rounded-full"
                    style={{ background: 'var(--surface-container-high)' }}
                  >
                    <div className="h-full rounded-full transition-[width]" style={{ width: `${percent}%`, background: 'var(--primary-container)' }} />
                  </div>
                ) : null}
              </div>
              {(item.status === 'waiting' || item.status === 'uploading') && (
                <button type="button" aria-label={`Cancel ${item.name}`} onClick={() => onCancel(item.key)} className="deft-icon-button shrink-0">
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
