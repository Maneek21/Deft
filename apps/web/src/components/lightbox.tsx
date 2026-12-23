'use client';

import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { fetchProtectedFile, pictureOriginal } from '@/lib/protected-file';

type Props = {
  src: string;
  alt: string;
  onClose: () => void;
};

export function Lightbox({ src, alt, onClose }: Props) {
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [onClose]);

  // A preview is shown at once, at the full picture's size, until the full picture has loaded.
  const original = useMemo(() => pictureOriginal(src), [src]);
  const [full, setFull] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFull(null);
    setFailed(false);
    if (!original) return;
    const controller = new AbortController();
    let url: string | null = null;
    void fetchProtectedFile(original.id, undefined, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setFull(url);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [original]);

  return (
    <div
      // Darker than the ground of a dialog, in both modes: only the picture is left.
      className="fixed inset-0 z-[100] flex items-center justify-center bg-[color-mix(in_srgb,var(--on-surface)_92%,transparent)] dark:bg-[color-mix(in_srgb,var(--surface-lowest)_92%,transparent)]"
      onClick={onClose}
    >
      <button
        type="button"
        aria-label="Close image preview"
        onClick={onClose}
        className="deft-btn deft-btn-secondary deft-control-lg absolute right-4 top-4 px-0"
      >
        <X size={20} strokeWidth={1.5} aria-hidden="true" />
      </button>
      <img
        src={full ?? src}
        alt={alt}
        className="max-w-[90vw] max-h-[90vh] rounded-md object-contain"
        style={original ? {
          width: `min(${original.width}px, 90vw, calc(90vh * ${original.width / original.height}))`,
          aspectRatio: `${original.width} / ${original.height}`,
        } : undefined}
        onClick={(e) => e.stopPropagation()}
      />
      {original && !full && (
        <p role={failed ? 'alert' : 'status'}
          className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-md bg-[var(--surface-container)] px-3 py-1.5 text-[12px] text-[var(--on-surface)]">
          {failed ? 'Could not load the full picture. This is a small preview.' : 'Loading the full picture'}
        </p>
      )}
    </div>
  );
}
