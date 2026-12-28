'use client';

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { fetchProtectedFile, fetchProtectedPicture, forgetShownPicture, rememberShownPicture } from '@/lib/protected-file';
import { sessionHeld } from '@/lib/session-writer';

export type ProtectedFileDescriptor = {
  id: string;
  name: string;
};

/** The tallest a picture is drawn in chat, as its class says too (max-h-[300px]). */
const PICTURE_MAX_HEIGHT = 300;

/** A picture's box from its known size, so the messages around it stay put while it loads; its class still caps the width. */
function pictureBox({ width, height }: { width?: number; height?: number }): CSSProperties | undefined {
  if (!width || !height) return undefined;
  return { width: Math.min(width, (PICTURE_MAX_HEIGHT * width) / height), aspectRatio: `${width} / ${height}` };
}

type ProtectedImageProps = {
  /** Shown as its small preview (lib/protected-file.ts). The size, when known, keeps its place. */
  file: ProtectedFileDescriptor & { width?: number; height?: number };
  alt?: string;
  className?: string;
  buttonClassName?: string;
  onOpen?: (objectUrl: string) => void;
  /** Called just before the picture's address is revoked, or when it turns out not to be a picture, so a preview showing it can close. */
  onRevoke?: (objectUrl: string) => void;
};

export function ProtectedImage({
  file,
  alt = file.name,
  className,
  buttonClassName,
  onOpen,
  onRevoke,
}: ProtectedImageProps) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const revoked = useRef(onRevoke);
  revoked.current = onRevoke;
  const shownFile = useRef(file);
  shownFile.current = file;
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let nextObjectUrl: string | null = null;
    setObjectUrl(null);
    setError(null);

    void fetchProtectedPicture(file.id, undefined, controller.signal)
      .then(({ blob, original }) => {
        if (controller.signal.aborted) return;
        nextObjectUrl = URL.createObjectURL(blob);
        const { id, name, width, height } = shownFile.current;
        rememberShownPicture(nextObjectUrl, { file: { id, name }, original: original && { width, height, ...original } });
        setObjectUrl(nextObjectUrl);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : 'Unable to open attachment');
      });

    return () => {
      controller.abort();
      if (nextObjectUrl) {
        revoked.current?.(nextObjectUrl);
        forgetShownPicture(nextObjectUrl);
        URL.revokeObjectURL(nextObjectUrl);
      }
    };
  }, [file.id]);

  if (error) {
    return (
      <div
        role="alert"
        className="rounded-md px-3 py-2 text-[12px]"
        style={{ background: 'var(--surface-container)', color: 'var(--on-surface-variant)' }}
      >
        {file.name}: {error}
      </div>
    );
  }

  const box = pictureBox(file);
  if (!objectUrl) {
    return (
      <div
        role="status"
        aria-label={`Loading ${file.name}`}
        className={box ? `skeleton rounded-md ${className ?? ''}` : 'skeleton h-24 w-40 rounded-md'}
        style={box}
      />
    );
  }

  // A picture the browser cannot decode is no use anywhere: a preview opened from it
  // before the error landed closes too.
  const image = <img src={objectUrl} alt={alt} className={className} style={box} onError={() => {
    setError('Unable to show this picture');
    revoked.current?.(objectUrl);
  }} />;
  if (!onOpen) return image;

  return (
    <button type="button" onClick={() => onOpen(objectUrl)} className={buttonClassName}>
      {image}
    </button>
  );
}

type ProtectedDownloadProps = {
  file: ProtectedFileDescriptor;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  title?: string;
};

export function ProtectedDownload({
  file,
  children,
  className,
  style,
  title,
}: ProtectedDownloadProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const download = async () => {
    if (loading) return;
    setLoading(true);
    setError(null);
    const held = sessionHeld();
    try {
      const blob = await fetchProtectedFile(file.id);
      // Not for the next person who signs in here.
      if (!held()) return;
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = file.name;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to download attachment');
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => void download()}
        disabled={loading}
        aria-busy={loading}
        className={className}
        style={style}
        title={title}
      >
        {children}
        {loading && <span className="sr-only">Downloading</span>}
        {error && (
          <span role="alert" className="ml-2 text-[12px]" style={{ color: 'var(--error)' }}>
            {error}
          </span>
        )}
      </button>
    </>
  );
}
