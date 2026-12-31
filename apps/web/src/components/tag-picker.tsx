'use client';

import { useState, useEffect, useRef } from 'react';
import { isComposingKey } from '@/lib/composing-key';
import { deletedProjectText } from '@/lib/deleted-project';
import { useToast, withdrawToast } from './toast';
import { api } from '@/lib/api';
import { Plus, X } from 'lucide-react';
import { AnchoredOverlay } from './overlay-primitives';
import { TaskLabelChip } from './task-label-chip';

type Tag = {
  id: string;
  name: string;
  color: string | null;
};

/** What is typed, as the tag is kept (createTagSchema in the API's routes/tags.ts). Empty when no letter or digit is left. */
function tagName(typed: string): string {
  const name = typed.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  return /[a-z0-9]/.test(name) ? name : '';
}

type Props = {
  entityType: 'message' | 'task' | 'clip' | 'daily_note';
  entityId: string;
  appliedTags: Tag[];
  /** Gets the change, for the list as it is by then. */
  onTagsChange: (change: (now: Tag[]) => Tag[]) => void;
  compact?: boolean;
};

export function TagPicker({ entityType, entityId, appliedTags, onTagsChange, compact }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [allTags, setAllTags] = useState<Tag[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadCount, setLoadCount] = useState(0);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLButtonElement>(null);

  // Load all tags when picker opens
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setLoadFailed(false);
    api.get('/api/tags').then(async res => {
      if (res.ok) {
        const data = await res.json();
        setAllTags(data.map((t: any) => ({ id: t.id, name: t.name, color: t.color })));
      } else {
        setLoadFailed(true);
      }
    }).catch(() => setLoadFailed(true)).finally(() => setLoading(false));
    setTimeout(() => inputRef.current?.focus(), 50);
  }, [open, loadCount]);

  const appliedIds = new Set(appliedTags.map(t => t.id));
  const newName = tagName(query);
  // Older tags have capitals, dots or underscores: they are found as they are typed, and in the form a new one gets.
  const typed = query.trim().toLowerCase();
  const fits = (name: string) => name.includes(typed) || (newName !== '' && (name.includes(newName) || tagName(name).includes(newName)));
  const isTyped = (t: Tag) => [newName, typed].includes(t.name.toLowerCase());
  const filtered = allTags.filter(t => fits(t.name.toLowerCase()) && !appliedIds.has(t.id));
  const canCreate = !loadFailed && newName !== '' && !allTags.some(isTyped);
  const added = appliedTags.find(isTyped);

  const toast = useToast();
  const changeTag = async (tag: Tag, add: boolean): Promise<boolean> => {
    const path = `/api/tags/${tag.id}/apply`;
    const body = { entity_type: entityType, entity_id: entityId };
    // The name lets a guest add a tag that was there before they made it.
    const result = await (add ? api.post(path, { ...body, name: tag.name })
      : api.fetch(path, { method: 'DELETE', body: JSON.stringify(body) })).catch(() => null);
    const once = `tag:${entityId}:${tag.id}`;
    if (!result?.ok) {
      toast({ message: await deletedProjectText(result) ?? 'The tag change could not be saved. Try again.', tone: 'error', once });
      return false;
    }
    withdrawToast(once);
    onTagsChange((now) => {
      if (!add) return now.filter(t => t.id !== tag.id);
      return now.some(t => t.id === tag.id) ? now : [...now, tag];
    });
    return true;
  };

  const createAndApply = async () => {
    if (!newName || creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    try {
      const res = await api.post('/api/tags', { name: newName }).catch(() => null);
      const once = `tag:${entityId}:create:${newName}`;
      const tag = res?.ok ? await res.json().catch(() => null) : null;
      if (!tag) {
        toast({ message: await deletedProjectText(res) ?? 'The tag change could not be saved. Try again.', tone: 'error', once });
        return;
      }
      withdrawToast(once);
      const applied = await changeTag(tag, true);
      setAllTags(prev => prev.some(t => t.id === tag.id) ? prev : [...prev, { id: tag.id, name: tag.name, color: tag.color }]);
      if (applied) setQuery(typed => typed === query ? '' : typed);
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-1">
      {appliedTags.map((tag) => (
        <TaskLabelChip key={tag.id} name={`#${tag.name}`} color={tag.color || 'var(--outline)'}>
          <button type="button" onClick={() => changeTag(tag, false)} className="-mr-1 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full hover:bg-[var(--surface-container-highest)] [@media(hover:none)]:-mr-2 [@media(hover:none)]:h-11 [@media(hover:none)]:w-11" aria-label={`Remove ${tag.name}`}>
            <X size={12} aria-hidden="true" />
          </button>
        </TaskLabelChip>
      ))}
      <button ref={anchorRef} type="button" aria-label={compact ? 'Add tag' : undefined} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)} className={compact ? 'deft-icon-button' : 'deft-btn deft-btn-ghost deft-btn-sm'}>
        <Plus size={14} aria-hidden="true" />
        {!compact && 'Tag'}
      </button>

      <AnchoredOverlay open={open} onClose={() => setOpen(false)} anchorRef={anchorRef} width={240} align="start" ariaLabel="Tags">
        <div className="px-2 pb-1">
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && canCreate && !isComposingKey(e)) createAndApply(); }}
            aria-label="Search or create tag"
            placeholder="Search or create tag..."
            className="deft-input min-h-8 px-2 text-[13px]"
          />
        </div>

        <div className="max-h-56 overflow-y-auto">
          {filtered.map(tag => (
            <button key={tag.id} type="button" onClick={() => { void changeTag(tag, true); setQuery(''); }} className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2 px-2 py-1.5 text-left text-[13px]">
              <span aria-hidden="true" className="h-2 w-2 flex-shrink-0 rounded-full" style={{ background: tag.color || 'var(--outline)' }} />
              <span className="min-w-0 truncate">#{tag.name}</span>
            </button>
          ))}

          {canCreate && (
            <button type="button" aria-disabled={creating || undefined} aria-busy={creating || undefined} onClick={() => { void createAndApply(); }} className="deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2 px-2 py-1.5 text-left text-[13px] text-[var(--primary)]">
              <Plus size={14} aria-hidden="true" className="flex-shrink-0" />
              <span className="min-w-0 truncate">Create &ldquo;#{newName}&rdquo;</span>
            </button>
          )}

          {loadFailed ? (
            <div role="alert" className="flex items-center justify-between gap-2 px-3 py-1.5 text-[13px] text-[var(--on-surface-variant)]">
              Tags could not load.
              <button type="button" onClick={() => setLoadCount((count) => count + 1)} className="deft-btn deft-btn-secondary deft-btn-sm">Retry</button>
            </div>
          ) : filtered.length === 0 && !canCreate && (
            <p className="px-3 py-2 text-[13px] text-[var(--outline)]">{loading ? 'Loading...' : added ? `#${added.name} is already added` : 'No tags found'}</p>
          )}
        </div>
      </AnchoredOverlay>
    </div>
  );
}
