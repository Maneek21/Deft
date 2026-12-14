'use client';

import { useEffect } from 'react';
import { X } from 'lucide-react';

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
        src={src}
        alt={alt}
        className="max-w-[90vw] max-h-[90vh] rounded-md object-contain"
        onClick={(e) => e.stopPropagation()}
      />
    </div>
  );
}
