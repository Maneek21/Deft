'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, ImagePlus, Trash2 } from 'lucide-react';
import {
  CUSTOM_EMOJI_MAX_BYTES,
  resolveAllowedCustomEmojiType,
  type CustomEmojiItem,
  type CustomEmojiMutationResult,
} from '@/hooks/use-custom-emoji';
import { CustomEmojiImage, revokeCustomEmojiImage } from './custom-emoji';

type Props = {
  mode: 'add' | 'manage';
  items: readonly CustomEmojiItem[];
  canDelete: (item: CustomEmojiItem) => boolean;
  deletingId: string | null;
  sessionScope: string | null;
  role: string | undefined;
  onUpload: (name: string, file: File | null) => Promise<CustomEmojiMutationResult>;
  onDelete: (id: string) => Promise<CustomEmojiMutationResult>;
  onBack: () => void;
  onOpenAdd: () => void;
  onDone: () => void;
};

const Alert = ({ message }: { message: string }) => (
  <p role="alert" className="text-[12px]" style={{ color: 'var(--danger)' }}>
    {message}
  </p>
);

export function CustomEmojiManager({
  mode,
  items,
  canDelete,
  deletingId,
  sessionScope,
  role,
  onUpload,
  onDelete,
  onBack,
  onOpenAdd,
  onDone,
}: Props) {
  const nameId = useId();
  const fileId = useId();
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [fieldError, setFieldError] = useState<{
    field: 'name' | 'file' | 'form';
    message: string;
  } | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const previewSeqRef = useRef(0);
  const previewUrlRef = useRef<string | null>(null);

  const clearPreviewUrl = useCallback(() => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
  }, []);

  useEffect(() => {
    previewSeqRef.current += 1;
    const seq = previewSeqRef.current;
    let cancelled = false;
    clearPreviewUrl();
    setPreviewUrl(null);
    if (!file) {
      return;
    }
    const allowedType = resolveAllowedCustomEmojiType(file.type);
    if (!allowedType) {
      return;
    }
    if (file.size <= 0 || file.size > CUSTOM_EMOJI_MAX_BYTES) {
      return;
    }
    void (async () => {
      try {
        const bytes = await file.arrayBuffer();
        if (cancelled || seq !== previewSeqRef.current) {
          return;
        }
        if (bytes.byteLength <= 0 || bytes.byteLength > CUSTOM_EMOJI_MAX_BYTES) {
          return;
        }
        const safeBlob = new Blob([new Uint8Array(bytes)], { type: allowedType });
        const url = URL.createObjectURL(safeBlob);
        if (!url.startsWith('blob:')) {
          return;
        }
        if (cancelled || seq !== previewSeqRef.current) {
          URL.revokeObjectURL(url);
          return;
        }
        previewUrlRef.current = url;
        setPreviewUrl(url);
      } catch {
        if (!cancelled && seq === previewSeqRef.current) {
          clearPreviewUrl();
          setPreviewUrl(null);
        }
      }
    })();
    return () => {
      cancelled = true;
      previewSeqRef.current += 1;
      clearPreviewUrl();
    };
  }, [file, clearPreviewUrl]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) {
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setFieldError(null);
    try {
      const res = await onUpload(name, file);
      if (res.ok) {
        onDone();
        return;
      }
      setFieldError({ field: res.field ?? 'form', message: res.error });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (deletingId !== null) {
      return;
    }
    setDeleteError(null);
    const target = items.find((item) => item.id === id);
    const res = await onDelete(id);
    if (res.ok) {
      if (sessionScope && target) {
        revokeCustomEmojiImage(sessionScope, target.image_url);
      }
      setConfirmId(null);
    } else {
      setDeleteError(res.error);
    }
  };

  const safePreviewUrl = previewUrl && previewUrl.startsWith('blob:') ? previewUrl : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className="flex flex-shrink-0 items-center gap-2 px-2 py-1.5"
        style={{ borderBottom: '1px solid var(--ghost-border)' }}
      >
        <button
          type="button"
          onClick={onBack}
          className="deft-btn deft-btn-ghost deft-btn-sm"
        >
          <ArrowLeft size={14} strokeWidth={1.7} aria-hidden /> Back
        </button>
        <span
          className="min-w-0 truncate text-[13px] font-semibold"
          style={{ color: 'var(--on-surface)' }}
        >
          {mode === 'add' ? 'Add emoji' : 'Manage emoji'}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {mode === 'add' ? (
          <form
            onSubmit={(e) => {
              void handleSubmit(e);
            }}
            className="flex flex-col gap-2.5"
            noValidate
          >
            <div className="flex items-center gap-3">
              <div
                className="flex h-10 w-10 flex-shrink-0 items-center justify-center overflow-hidden rounded-[var(--radius-sm)]"
                style={{
                  background: 'var(--surface-container-low)',
                  border: '1px solid var(--ghost-border)',
                }}
              >
                {safePreviewUrl ? (
                  <img
                    src={safePreviewUrl}
                    alt="Emoji preview"
                    className="h-10 w-10 object-contain"
                    onError={() => {
                      clearPreviewUrl();
                      setPreviewUrl(null);
                    }}
                  />
                ) : (
                  <ImagePlus
                    size={18}
                    strokeWidth={1.7}
                    style={{ color: 'var(--outline)' }}
                    aria-hidden
                  />
                )}
              </div>
              <p className="text-[12px]" style={{ color: 'var(--outline)' }}>
                {name ? `:${name}:` : 'Preview'}
              </p>
            </div>
            <div className="flex flex-col gap-1">
              <label
                htmlFor={nameId}
                className="text-[12px] font-medium"
                style={{ color: 'var(--on-surface)' }}
              >
                Name
              </label>
              <input
                id={nameId}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (fieldError?.field === 'name') {
                    setFieldError(null);
                  }
                }}
                placeholder="party_fox"
                autoComplete="off"
                spellCheck={false}
                className="deft-input"
                aria-invalid={fieldError?.field === 'name'}
              />
              {fieldError?.field === 'name' && <Alert message={fieldError.message} />}
            </div>
            <div className="flex flex-col gap-1">
              <label
                htmlFor={fileId}
                className="text-[12px] font-medium"
                style={{ color: 'var(--on-surface)' }}
              >
                Choose image
              </label>
              <input
                id={fileId}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  if (fieldError?.field === 'file') {
                    setFieldError(null);
                  }
                }}
                className="w-full text-[12px]"
                style={{ color: 'var(--on-surface-variant)' }}
              />
              <p className="text-[11px]" style={{ color: 'var(--outline)' }}>
                PNG, JPEG, GIF, or WebP · Max 256 KB
              </p>
              {fieldError?.field === 'file' && <Alert message={fieldError.message} />}
            </div>
            {fieldError?.field === 'form' && <Alert message={fieldError.message} />}
            <button
              type="submit"
              disabled={submitting}
              aria-busy={submitting}
              className="deft-btn deft-btn-primary deft-btn-sm w-full justify-center"
            >
              {submitting ? 'Adding…' : 'Add emoji'}
            </button>
          </form>
        ) : !items.length ? (
          <div className="flex flex-col items-center justify-center gap-2 py-6 text-center">
            <p className="text-[13px]" style={{ color: 'var(--outline)' }}>
              No workspace emoji yet
            </p>
            <button
              type="button"
              onClick={onOpenAdd}
              className="deft-btn deft-btn-primary deft-btn-sm"
            >
              Add emoji
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {items.map((item) => {
              const allowed = canDelete(item);
              const busy = deletingId === item.id;
              return allowed && confirmId === item.id ? (
                <div
                  key={item.id}
                  className="flex flex-col gap-1.5 rounded-[var(--radius-sm)] p-2"
                  style={{
                    background: 'var(--surface-container-low)',
                    border: '1px solid var(--ghost-border)',
                  }}
                >
                  <div className="flex items-center gap-2">
                    <CustomEmojiImage
                      emoji={item}
                      size={20}
                      sessionScope={sessionScope}
                      role={role}
                    />
                    <span
                      className="min-w-0 flex-1 truncate text-[12px] font-medium"
                      style={{ color: 'var(--on-surface)' }}
                    >
                      Delete :{item.name}:?
                    </span>
                  </div>
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setConfirmId(null);
                        setDeleteError(null);
                      }}
                      className="deft-btn deft-btn-ghost deft-btn-sm"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      aria-busy={busy}
                      onClick={() => {
                        void handleDelete(item.id);
                      }}
                      className="deft-btn deft-btn-danger deft-btn-sm"
                    >
                      Delete
                    </button>
                  </div>
                  {deleteError && <Alert message={deleteError} />}
                </div>
              ) : (
                <div
                  key={item.id}
                  className="flex min-h-9 items-center gap-2 rounded-[var(--radius-sm)] px-1.5 py-1"
                >
                  <CustomEmojiImage
                    emoji={item}
                    size={20}
                    sessionScope={sessionScope}
                    role={role}
                  />
                  <span
                    className="min-w-0 flex-1 truncate text-[13px]"
                    style={{ color: 'var(--on-surface)' }}
                  >
                    :{item.name}:
                  </span>
                  {allowed && (
                    <button
                      type="button"
                      disabled={deletingId !== null}
                      onClick={() => {
                        if (deletingId !== null) {
                          return;
                        }
                        setConfirmId(item.id);
                        setDeleteError(null);
                      }}
                      aria-label={`Delete :${item.name}:`}
                      title={`Delete :${item.name}:`}
                      className="deft-icon-button flex-shrink-0"
                      style={{ color: 'var(--outline)' }}
                    >
                      <Trash2 size={14} strokeWidth={1.7} aria-hidden />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
