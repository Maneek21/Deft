'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { isComposingKey } from '@/lib/composing-key';
import { useAuth } from '@/lib/auth-context';
import { api } from '@/lib/api';
import { read, send } from '@/lib/settings-request';
import ConfirmDialog from '@/components/confirm-dialog';
import { LoadFailed } from '@/components/load-failed';
import { useToast, withdrawToast } from '@/components/toast';
import { legacyNotesHref } from '@/lib/legacy-notes-redirect';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Plus, X, Loader2, Tag as TagIcon, MessageSquare, CheckSquare, Mic,
  FileText, ArrowRight,
} from 'lucide-react';
import { StatusMark } from '@/components/status-mark';

type Tag = {
  id: string;
  name: string;
  color: string | null;
  count: number;
  created_at: string;
};

type ResolvedEntity = {
  id: string;
  entity_type: 'message' | 'task' | 'clip' | 'daily_note' | 'note' | 'document';
  entity_id: string;
  title: string;
  status?: string;
  author?: string;
  task_ref?: string;
  space_id?: string;
  created_at: string;
};

const TAG_COLORS = [
  '#6366f1', '#8b5cf6', '#a855f7', '#d946ef',
  '#ec4899', '#f43f5e', '#ef4444', '#f97316',
  '#eab308', '#22c55e', '#14b8a6', '#06b6d4',
  '#3b82f6', '#6b7280',
];

const ENTITY_ICONS: Record<string, typeof MessageSquare> = {
  message: MessageSquare,
  task: CheckSquare,
  clip: Mic,
  daily_note: FileText,
};

export default function TagsPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user } = useAuth();
  // Deleting a tag removes it from every item; the API allows it for owners and admins only.
  const canDeleteTags = user?.role === 'owner' || user?.role === 'admin';
  const [tags, setTags] = useState<Tag[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(searchParams.get('new') === '1');
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState(TAG_COLORS[0]);
  const [selectedTag, setSelectedTag] = useState<Tag | null>(null);
  const [tagToDelete, setTagToDelete] = useState<Tag | null>(null);
  const [entities, setEntities] = useState<ResolvedEntity[]>([]);
  const [loadingEntities, setLoadingEntities] = useState(false);
  const [loadFailed, setLoadFailed] = useState<{ refused: boolean } | null>(null);
  const [entitiesFailed, setEntitiesFailed] = useState<{ refused: boolean } | null>(null);
  // Only the tag chosen last writes its items, whichever answer comes first.
  const entitiesRequest = useRef(0);
  const toast = useToast();
  const failed = (once: string, what: string, reason: string) => toast({ message: `${what} ${reason}`, tone: 'error', once });
  const countsUnknown = tags.length === 0 && (loading || !!loadFailed);
  const totalTaggedItems = tags.reduce((sum, tag) => sum + tag.count, 0);
  const activeTags = tags.filter((tag) => tag.count > 0).length;

  const loadTags = useCallback(async () => {
    const answer = await read<Tag[]>(api.get('/api/tags'));
    setLoadFailed(answer.ok ? null : { refused: answer.refused });
    if (answer.ok) setTags(answer.data);
    else if (answer.refused) {
      setTags([]);
      setSelectedTag(null);
    }
    setLoading(false);
  }, []);

  useEffect(() => { loadTags(); }, [loadTags]);

  // Auto-select tag from URL
  useEffect(() => {
    const tagId = searchParams.get('tag');
    if (tagId && tags.length > 0 && !selectedTag) {
      const found = tags.find(t => t.id === tagId);
      if (found) handleSelectTag(found);
    }
  }, [tags, searchParams]);

  const handleCreate = async () => {
    if (!newName.trim()) return;
    const created = await send(api.post('/api/tags', { name: newName.trim(), color: newColor }));
    if (!created.ok) return failed('tag-create', 'Could not create the tag.', created.reason);
    withdrawToast('tag-create');
    await loadTags();
    setNewName('');
    setCreating(false);
  };

  /** Tags whose delete is on its way or done: a second one would only be refused. */
  const deleting = useRef(new Set<string>());
  const handleDelete = async (tagId: string) => {
    setTagToDelete(null);
    if (deleting.current.has(tagId)) return;
    deleting.current.add(tagId);
    const deleted = await send(api.delete(`/api/tags/${tagId}`));
    if (!deleted.ok) {
      deleting.current.delete(tagId);
      return failed(`tag-delete:${tagId}`, 'Could not delete the tag.', deleted.reason);
    }
    withdrawToast(`tag-delete:${tagId}`);
    setTags(prev => prev.filter(t => t.id !== tagId));
    if (selectedTag?.id === tagId) { setSelectedTag(null); setEntities([]); }
  };

  const loadEntities = async (tag: Tag) => {
    const request = ++entitiesRequest.current;
    // What the last tag listed is never shown under this one's name.
    setEntities([]);
    setEntitiesFailed(null);
    setLoadingEntities(true);
    const answer = await read<ResolvedEntity[]>(api.get(`/api/tags/${tag.id}/entities`));
    if (request !== entitiesRequest.current) return;
    if (answer.ok) setEntities(answer.data);
    else setEntitiesFailed({ refused: answer.refused });
    setLoadingEntities(false);
  };

  const handleSelectTag = async (tag: Tag) => {
    if (selectedTag?.id === tag.id) { setSelectedTag(null); setEntities([]); return; }
    setSelectedTag(tag);
    await loadEntities(tag);
  };

  const navigateToEntity = (entity: ResolvedEntity) => {
    if (entity.entity_type === 'task' && entity.task_ref) {
      router.push(`/tasks?task=${entity.task_ref}`);
    } else if (entity.entity_type === 'task') {
      router.push('/tasks');
    } else if (entity.entity_type === 'message' && entity.space_id) {
      router.push(`/chat?space=${entity.space_id}&message=${entity.entity_id}`);
    } else if (entity.entity_type === 'message') {
      router.push('/chat');
    } else if (entity.entity_type === 'document') {
      router.push(`/d/${entity.entity_id}`);
    } else if (entity.entity_type === 'note' || entity.entity_type === 'daily_note') {
      router.push(legacyNotesHref(entity.entity_id));
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-[960px] mx-auto px-6 py-8">
        {/* Header */}
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="deft-page-title text-[var(--on-surface)] [overflow-wrap:anywhere]">
              Tags
            </h1>
            <p className="text-[13px] mt-0.5" style={{ color: 'var(--muted)' }}>
              Keep cross-surface labels consistent across tasks, messages, and notes.
            </p>
          </div>
          {!creating && (
            <button onClick={() => setCreating(true)}
              className="deft-btn deft-btn-primary shrink-0">
              <Plus size={14} /> New Tag
            </button>
          )}
        </div>

        <div className="grid grid-cols-3 gap-2 mb-6">
          <TagStat label="Tags" value={countsUnknown ? '—' : tags.length} />
          <TagStat label="Tagged items" value={countsUnknown ? '—' : totalTaggedItems} />
          <TagStat label="In use" value={countsUnknown ? '—' : activeTags} />
        </div>

        {/* Create tag */}
        {creating && (
          <div className="deft-soft-card mb-6 p-4">
            <div className="mb-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 sm:flex">
              <div className="hidden w-5 h-5 rounded-full flex-shrink-0 sm:block" style={{ background: newColor }} />
              <input autoFocus value={newName}
                onChange={e => setNewName(e.target.value)}
                onKeyDown={e => { if (isComposingKey(e)) return; if (e.key === 'Enter') handleCreate(); if (e.key === 'Escape') setCreating(false); }}
                placeholder="Tag name (e.g. launch, q3-planning)"
                aria-label="Tag name"
                className="deft-input col-span-2 min-w-0 w-full flex-1" />
              <button onClick={handleCreate} className="deft-btn deft-btn-primary">Create</button>
              <button aria-label="Cancel tag creation" onClick={() => setCreating(false)} className="deft-icon-button">
                <X size={16} /></button>
            </div>
            <div className="flex gap-1.5 flex-wrap">
              {TAG_COLORS.map(c => (
                <button key={c} aria-label={`Choose tag color ${c}`} aria-pressed={newColor === c} onClick={() => setNewColor(c)}
                  className="deft-control deft-control-sm flex items-center justify-center rounded-full">
                  <span aria-hidden="true" className="block h-6 w-6 rounded-full transition-all"
                    style={{ background: c, boxShadow: newColor === c ? `0 0 0 2px var(--background), 0 0 0 4px ${c}` : 'none' }} />
                </button>
              ))}
            </div>
          </div>
        )}

        {loading ? (
          <div className="flex items-center justify-center py-20">
            <Loader2 size={24} className="animate-spin" style={{ color: 'var(--muted)' }} />
          </div>
        ) : loadFailed && tags.length === 0 ? (
          <LoadFailed what="tags" refused={loadFailed.refused} onRetry={() => { setLoading(true); void loadTags(); }} />
        ) : tags.length === 0 ? (
          <div className="text-center py-20">
            <TagIcon size={36} style={{ color: 'var(--muted)', opacity: 0.3 }} className="mx-auto mb-3" />
            <p className="text-[14px] mb-1" style={{ color: 'var(--muted)' }}>No tags yet</p>
            <p className="text-[12px]" style={{ color: 'var(--muted)' }}>
              Start with a few durable labels like launch, customer, blocked, or urgent.
            </p>
          </div>
        ) : (
          <>
            {loadFailed && (
              <LoadFailed what="tags" refused={loadFailed.refused} onRetry={() => void loadTags()} className="mb-2" />
            )}

            {/* Tag grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 mb-6">
              {tags.map(tag => {
                const active = selectedTag?.id === tag.id;
                return (
                  <div key={tag.id}
                    className="flex items-center gap-1 rounded-xl pr-2 transition-all"
                    style={{
                      background: active ? 'var(--bg-active)' : 'var(--surface-container)',
                      border: `1.5px solid ${active ? (tag.color || 'var(--accent)') : 'transparent'}`,
                    }}>
                    <button type="button" onClick={() => handleSelectTag(tag)} aria-pressed={active}
                      className="deft-control deft-control-md flex min-w-0 flex-1 items-center gap-3 rounded-xl py-3 pl-4 pr-2 text-left">
                      <span aria-hidden="true" className="w-3.5 h-3.5 rounded-full flex-shrink-0"
                        style={{ background: tag.color || 'var(--muted)' }} />
                      <span title={tag.name} className="min-w-0 flex-1 text-[13px] font-medium block truncate"
                        style={{ color: 'var(--foreground)' }}>#{tag.name}</span>
                      <span className="text-[11px] tabular-nums flex-shrink-0"
                        style={{ color: 'var(--muted)' }}>{tag.count}</span>
                    </button>
                    {canDeleteTags && (
                      <button type="button" onClick={() => { if (!deleting.current.has(tag.id)) setTagToDelete(tag); }}
                        aria-label={`Delete tag ${tag.name}`}
                        className="deft-icon-button flex-shrink-0"
                        style={{ color: 'var(--muted)' }}>
                        <X size={13} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Entities panel */}
            {selectedTag && (
              <div className="deft-soft-card overflow-hidden">
                <div className="px-4 py-3 flex items-center gap-2"
                  style={{ background: 'var(--surface-container)', borderBottom: '1px solid var(--border)' }}>
                  <div className="w-3 h-3 flex-shrink-0 rounded-full" style={{ background: selectedTag.color || 'var(--muted)' }} />
                  <h3 className="deft-section-title min-w-0 [overflow-wrap:anywhere]">
                    #{selectedTag.name}
                  </h3>
                  <span className="text-[11px] ml-1 flex-shrink-0" style={{ color: 'var(--muted)' }}>
                    {selectedTag.count} item{selectedTag.count !== 1 ? 's' : ''}
                  </span>
                </div>

                {loadingEntities ? (
                  <div className="flex items-center justify-center py-10">
                    <Loader2 size={20} className="animate-spin" style={{ color: 'var(--muted)' }} />
                  </div>
                ) : entitiesFailed ? (
                  <LoadFailed what={`the items tagged #${selectedTag.name}`} refused={entitiesFailed.refused}
                    onRetry={() => void loadEntities(selectedTag)} className="m-3" />
                ) : entities.length === 0 ? (
                  <div className="px-4 py-8 text-center">
                    <p className="text-[13px] [overflow-wrap:anywhere]" style={{ color: 'var(--muted)' }}>
                      No items tagged with #{selectedTag.name} yet.
                    </p>
                    <p className="text-[12px] mt-1" style={{ color: 'var(--muted)' }}>
                      Open a task and use the tag picker to apply this tag.
                    </p>
                  </div>
                ) : (
                  <div>
                    {entities.map(entity => {
                      const Icon = ENTITY_ICONS[entity.entity_type] || TagIcon;
                      return (
                        <button type="button" key={entity.id}
                          onClick={() => navigateToEntity(entity)}
                          className="deft-control deft-control-md flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-[var(--bg-hover)] transition-colors"
                          style={{ borderBottom: '1px solid var(--border)' }}>
                          {entity.entity_type === 'task' && entity.status ? (
                            <StatusMark status={entity.status} size={15} />
                          ) : (
                            <Icon size={15} style={{ color: 'var(--muted)' }} />
                          )}
                          <span className="flex-1 min-w-0">
                            <span title={entity.title} className="text-[13px] block truncate" style={{
                              color: 'var(--foreground)',
                              textDecoration: entity.status === 'done' ? 'line-through' : 'none',
                            }}>{entity.title}</span>
                            {entity.author && (
                              <span className="text-[11px]" style={{ color: 'var(--muted)' }}>{entity.author}</span>
                            )}
                          </span>
                          <span className="text-[11px] flex-shrink-0 px-2 py-0.5 rounded-full"
                            style={{ color: 'var(--muted)', background: 'var(--surface-container)' }}>
                            {entity.entity_type.replace('_', ' ')}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
      {tagToDelete && (
        <ConfirmDialog
          title="Delete this tag?"
          message={`#${tagToDelete.name} will be deleted for everyone${tagToDelete.count > 0 ? ` and taken off the ${tagToDelete.count === 1 ? 'item' : `${tagToDelete.count} items`} that ${tagToDelete.count === 1 ? 'has' : 'have'} it` : ''}. This cannot be undone.`}
          confirmLabel="Delete tag"
          danger
          onConfirm={() => void handleDelete(tagToDelete.id)}
          onCancel={() => setTagToDelete(null)}
        />
      )}
    </div>
  );
}

function TagStat({ label, value }: { label: string; value: number | string }) {
  return (
    <div
      className="deft-soft-card px-3 py-3"
    >
      <p className="text-[20px] font-semibold tabular-nums" style={{ color: 'var(--foreground)', fontFamily: 'var(--font-heading)' }}>
        {value}
      </p>
      <p className="text-[11px] mt-0.5" style={{ color: 'var(--muted)' }}>{label}</p>
    </div>
  );
}
