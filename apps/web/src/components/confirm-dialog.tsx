'use client';

import { useRef, type RefObject } from 'react';
import { AppDialog } from './overlay-primitives';

interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export default function ConfirmDialog({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger,
  onConfirm,
  onCancel,
  returnFocusRef,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  return (
    <AppDialog
      open
      onClose={onCancel}
      title={title}
      description={message}
      danger={danger}
      width={380}
      initialFocusRef={cancelRef}
      returnFocusRef={returnFocusRef}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            className="deft-btn deft-btn-secondary"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`deft-btn ${danger ? 'deft-btn-danger' : 'deft-btn-primary'}`}
          >
            {confirmLabel}
          </button>
        </div>
      }
    >
      <span className="sr-only">Confirmation required.</span>
    </AppDialog>
  );
}
