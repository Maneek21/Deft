'use client';

// Video and audio on a file's page, in the browser's own player. Nothing is
// loaded before Play is pressed; then the whole file is loaded once through the
// signed-in content route and played from memory. What it is comes from its
// bytes (lib/drive-media.ts), never from its name. The file page mounts one per
// version; leaving the page or a new version stops a load and frees the memory.

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { Download, Play } from 'lucide-react';
import { fetchDriveFileBlob, formatBytes, type DriveFileDto } from '@/lib/drive-files';
import { mediaTypeOf, PHONE_MEDIA_BYTES } from '@/lib/drive-media';
import { useIsPhone } from '@/hooks/use-is-phone';
import { DriveFileIcon } from './drive-file-icon';

type State =
  | { kind: 'idle'; failed: boolean }
  | { kind: 'loading'; percent: number }
  | { kind: 'ready'; blob: Blob }
  | { kind: 'unplayable' };

function Card({ file, children }: { file: DriveFileDto; children: ReactNode }): JSX.Element {
  return (
    <div data-preview="media" className="deft-soft-card flex flex-col items-center gap-3 px-4 py-12 text-center">
      <span style={{ color: 'var(--on-surface-variant)' }}><DriveFileIcon name={file.name} mimeType={file.mime_type} size={36} /></span>
      {children}
    </div>
  );
}

/** The browser's player over a Blob whose type is on the list. The address is made here and taken back when it goes. */
function Player({ blob, name, onUnplayable }: { blob: Blob; name: string; onUnplayable: () => void }): JSX.Element {
  const media = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  useEffect(() => {
    const element = media.current;
    if (!element) return undefined;
    const url = URL.createObjectURL(blob);
    element.src = url;
    return () => {
      element.pause();
      element.removeAttribute('src');
      element.load();
      URL.revokeObjectURL(url);
    };
  }, [blob]);
  // The player's own download would save under a made-up name; the page has Download.
  const shared = { ref: media, controls: true, controlsList: 'nodownload', preload: 'metadata', 'aria-label': name, onError: () => { if (media.current?.error) onUnplayable(); } } as const;
  if (blob.type.startsWith('audio/')) return <audio {...shared} data-preview="audio" className="block w-full dark:[color-scheme:dark]" />;
  return (
    <video
      {...shared}
      data-preview="video"
      playsInline
      // A picture the browser can't decode, whose sound it can, would play as an empty box.
      onLoadedMetadata={() => { if (media.current?.videoWidth === 0) onUnplayable(); }}
      className="mx-auto block max-h-[70vh] w-full rounded-lg object-contain"
      style={{ background: 'var(--surface-container-high)' }}
    />
  );
}

export function MediaPlayer({ file, onDownload }: { file: DriveFileDto; onDownload: () => void }): JSX.Element {
  const [state, setState] = useState<State>({ kind: 'idle', failed: false });
  const running = useRef<AbortController | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const shown = useRef(state.kind);
  const large = useIsPhone() && file.size_bytes > PHONE_MEDIA_BYTES;
  const size = formatBytes(file.size_bytes);

  useEffect(() => () => { running.current?.abort(); running.current = null; }, []);

  // The pressed button goes with its state: focus moves on to what took its place, unless it is elsewhere by now.
  useEffect(() => {
    if (shown.current === state.kind) return;
    shown.current = state.kind;
    if (!document.activeElement || document.activeElement === document.body) {
      box.current?.querySelector<HTMLElement>('[data-media-focus], video, audio')?.focus({ preventScroll: true });
    }
  }, [state.kind]);

  const play = async () => {
    if (running.current) return;
    const controller = new AbortController();
    running.current = controller;
    setState({ kind: 'loading', percent: 0 });
    let next: State;
    try {
      const bytes = await fetchDriveFileBlob(file.id, 'application/octet-stream', null, controller.signal, 'preview', (received) => {
        const percent = file.size_bytes > 0 ? Math.min(100, Math.floor((received / file.size_bytes) * 100)) : 0;
        if (running.current === controller) setState((now) => (now.kind === 'loading' && now.percent !== percent ? { kind: 'loading', percent } : now));
      });
      const type = await mediaTypeOf(bytes);
      next = type ? { kind: 'ready', blob: bytes.slice(0, bytes.size, type) } : { kind: 'unplayable' };
    } catch {
      next = { kind: 'idle', failed: true };
    }
    // Stopped, or the page is gone.
    if (running.current !== controller) return;
    running.current = null;
    setState(next);
  };

  const stop = () => {
    running.current?.abort();
    running.current = null;
    setState({ kind: 'idle', failed: false });
  };

  const note = 'text-[13px]';
  const muted = { color: 'var(--on-surface-variant)' };
  const downloadButton = (
    <button type="button" onClick={onDownload} data-media-focus={state.kind === 'unplayable' ? '' : undefined} className="deft-btn deft-btn-primary">
      <Download size={14} aria-hidden="true" />Download
    </button>
  );
  return (
    <div ref={box}>
      {state.kind === 'ready' && <Player blob={state.blob} name={file.name} onUnplayable={() => setState({ kind: 'unplayable' })} />}
      {state.kind === 'unplayable' && (
        <Card file={file}>
          <p role="alert" className={note} style={muted}>This browser can&apos;t play this file.</p>
          {downloadButton}
        </Card>
      )}
      {state.kind === 'loading' && (
        <Card file={file}>
          <p className={note} style={muted}>Loading… {state.percent}%</p>
          <div role="progressbar" aria-label={`Loading ${file.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={state.percent}
            className="h-1 w-full max-w-[280px] overflow-hidden rounded-full" style={{ background: 'var(--surface-container-high)' }}>
            <div className="h-full rounded-full" style={{ width: `${state.percent}%`, background: 'var(--primary-container)' }} />
          </div>
          <button type="button" onClick={stop} data-media-focus="" aria-label={`Stop loading ${file.name}`} className="deft-btn deft-btn-secondary">Stop</button>
        </Card>
      )}
      {state.kind === 'idle' && (
        <Card file={file}>
          {state.failed && <p role="alert" className={note} style={muted}>Couldn&apos;t load the file. Try again.</p>}
          {large && <p className={`${note} text-balance`} style={muted}>This file is {size}. On a phone, it&apos;s better to download it.</p>}
          <div className="flex flex-wrap items-center justify-center gap-2">
            {large && downloadButton}
            <button type="button" onClick={() => { void play(); }} data-media-focus="" className={`deft-btn ${large ? 'deft-btn-secondary' : 'deft-btn-primary'}`}>
              <Play size={14} aria-hidden="true" />Play ({size})
            </button>
          </div>
        </Card>
      )}
    </div>
  );
}
