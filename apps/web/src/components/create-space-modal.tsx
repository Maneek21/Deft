'use client';

import { useId, useState, useEffect, useRef } from 'react';
import { api } from '@/lib/api';
import { X, Hash, Lock } from 'lucide-react';
import { useChatContext } from '@/lib/chat-context';
import { useAuth } from '@/lib/auth-context';
import { AppDialog } from './overlay-primitives';

type Props = {
  onClose: () => void;
  onCreated?: (space: { id: string; name: string; type: string }) => void;
};

export function CreateSpaceModal({ onClose, onCreated }: Props) {
  const { user } = useAuth();
  const canCreatePublic = Boolean(user && user.role !== 'guest');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [type, setType] = useState<'public' | 'private'>(canCreatePublic ? 'public' : 'private');
  const userPickedTypeRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const formId = useId();
  const { refreshSpaces, setActiveSpaceId } = useChatContext();

  useEffect(() => {
    if (!canCreatePublic) {
      setType('private');
    } else if (!userPickedTypeRef.current) {
      setType('public');
    }
  }, [canCreatePublic]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;

    setSubmitting(true);
    setError(null);

    try {
      const res = await api.post('/api/spaces', {
        name: name.trim(),
        description: description.trim() || null,
        type: canCreatePublic ? type : 'private',
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({ error: 'Failed to create space' }));
        throw new Error(data.error || 'Failed to create space');
      }

      const space = await res.json();
      refreshSpaces();
      setActiveSpaceId(space.id);
      onCreated?.(space);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create space');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AppDialog
      onClose={onClose}
      title="Create a space"
      initialFocusRef={nameRef}
      headerActions={(
        <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button">
          <X size={16} strokeWidth={1.5} />
        </button>
      )}
      footer={(
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className="deft-btn deft-btn-secondary">Cancel</button>
          <button type="submit" form={formId} disabled={!name.trim() || submitting} aria-busy={submitting} className="deft-btn deft-btn-primary">
            {submitting ? 'Creating…' : 'Create space'}
          </button>
        </div>
      )}
    >
      <form id={formId} onSubmit={handleSubmit} className="space-y-4">
        <div>
          <div role="group" aria-label="Who can join" className="mb-2 flex flex-wrap gap-2">
            {(canCreatePublic ? (['public', 'private'] as const) : (['private'] as const)).map((t) => (
              <button
                key={t}
                type="button"
                aria-pressed={type === t}
                data-active={type === t}
                onClick={() => {
                  userPickedTypeRef.current = true;
                  setType(t);
                }}
                className="deft-pill"
              >
                {t === 'public' ? <Hash size={14} strokeWidth={1.5} /> : <Lock size={14} strokeWidth={1.5} />}
                {t.charAt(0).toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
          <ul className="space-y-0.5 text-[12px] leading-[16px]" style={{ color: 'var(--outline)' }}>
            {canCreatePublic && <li>Public: any member of the workspace can find and join it.</li>}
            <li>Private: only people who are added.</li>
          </ul>
        </div>

        <div>
          <label htmlFor={`${formId}-name`} className="mb-1 block text-[12px] font-medium" style={{ color: 'var(--on-surface-variant)' }}>Name</label>
          <input
            id={`${formId}-name`}
            ref={nameRef}
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. engineering"
            className="deft-input"
          />
        </div>

        <div>
          <label htmlFor={`${formId}-description`} className="mb-1 block text-[12px] font-medium" style={{ color: 'var(--on-surface-variant)' }}>
            Description <span style={{ color: 'var(--outline)' }}>(optional)</span>
          </label>
          <textarea
            id={`${formId}-description`}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What's this space about?"
            className="deft-input resize-none py-2"
            rows={2}
          />
        </div>

        {error && <p role="alert" className="text-[13px]" style={{ color: 'var(--danger)' }}>{error}</p>}
      </form>
    </AppDialog>
  );
}
