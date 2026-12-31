'use client';
import { useState, useEffect, useCallback, useId, useRef } from 'react';
import { isComposingKey } from '@/lib/composing-key';
import { api } from '@/lib/api';
import { getSocket } from '@/lib/socket';
import { noticeConcernsChat } from '@/lib/knowledge-dot';
import { X, Plus, BookOpen, Pencil, Trash2, ExternalLink, ChevronDown, RefreshCw, CircleCheck, RotateCcw } from 'lucide-react';
import ConfirmDialog from '@/components/confirm-dialog';
import { Callout } from '@/components/controls/callout';
import { WikiTypeTile, refusalWords, wikiTypeVisual } from '@/components/wiki-marks';
import { useAuth } from '@/lib/auth-context';
import { canWriteMemoryScope } from '@deft/shared/memory-scope';

function useIsMobile(breakpoint = 768) {
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < breakpoint);
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, [breakpoint]);
  return isMobile;
}

// Wiki's 7 canonical types
type KnowledgeType = 'concept' | 'entity' | 'decision' | 'resource' | 'procedure' | 'preference' | 'fact';

type KnowledgeEntry = {
  id: string;
  type: KnowledgeType;
  title: string;
  content: string | null;
  metadata: any;
  source_message_id: string | null;
  source_space_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  author_name: string | null;
  author_avatar: string | null;
  slug?: string;
  scope?: string;
  space_id?: string | null;
};

const NOT_DELETED = 'The entry could not be deleted.';

const FILTERS: { value: string; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'decision', label: 'Decisions' },
  { value: 'resource', label: 'Resources' },
  { value: 'procedure', label: 'Procedures' },
  { value: 'fact', label: 'Facts' },
  { value: 'concept', label: 'Concepts' },
  { value: 'entity', label: 'Entities' },
  { value: 'preference', label: 'Preferences' },
];

function timeAgo(dateStr: string): string {
  const d = new Date(dateStr);
  const now = new Date();
  const mins = Math.floor((now.getTime() - d.getTime()) / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

type Props = { spaceId: string; onClose: () => void };

export function KnowledgePanel({ spaceId, onClose }: Props) {
  const isMobile = useIsMobile();
  const [entries, setEntries] = useState<KnowledgeEntry[]>([]);
  const [filter, setFilter] = useState('all');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [isAdding, setIsAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState<{ id: string; text: string } | null>(null);
  const [entryToDelete, setEntryToDelete] = useState<KnowledgeEntry | null>(null);
  // Only the newest load counts.
  const request = useRef(0);

  const loadEntries = useCallback(async () => {
    const url = filter === 'all'
      ? `/api/spaces/${spaceId}/knowledge`
      : `/api/spaces/${spaceId}/knowledge?type=${filter}`;
    const mine = ++request.current;
    setLoadFailed(false);
    try {
      const res = await api.get(url);
      const data = res.ok ? await res.json() : null;
      if (mine !== request.current) return;
      if (data) setEntries(data.entries || []);
      else setLoadFailed(true);
    } catch {
      if (mine !== request.current) return;
      setLoadFailed(true);
    }
    setLoading(false);
  }, [spaceId, filter]);

  // A save that was running while the filter changed reads the list as it is asked for now, not as it was then.
  const loadRef = useRef(loadEntries);
  loadRef.current = loadEntries;
  const reread = () => { void loadRef.current(); };

  // Another channel or another kind is a new list: show that it is loading, not the old rows.
  useEffect(() => { setLoading(true); loadEntries(); }, [loadEntries]);
  const retry = () => { setLoading(true); void loadEntries(); };

  // Real-time updates. The room hears only which page changed in which chat
  // (no title or text), so a change in this chat reads the list again through
  // the checked read. A removed page leaves at once, and the list is read
  // again: a read still on its way began before the delete and could bring the
  // page back, so it no longer counts (loadEntries keeps only the newest).
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    if (!socket) return;

    const onChanged = (notice: unknown) => {
      if (noticeConcernsChat(notice, spaceId)) void loadRef.current();
    };
    const onDeleted = (notice: unknown) => {
      const id = notice && typeof notice === 'object' ? (notice as { id?: unknown }).id : undefined;
      if (typeof id !== 'string') return;
      setEntries(prev => prev.filter(e => e.id !== id));
      void loadRef.current();
    };

    socket.on('knowledge:created', onChanged);
    socket.on('knowledge:updated', onChanged);
    socket.on('knowledge:deleted', onDeleted);
    return () => {
      socket.off('knowledge:created', onChanged);
      socket.off('knowledge:updated', onChanged);
      socket.off('knowledge:deleted', onDeleted);
    };
  }, [spaceId]);

  // A row leaves only when the server agreed.
  /** Entries whose delete is on its way or done: a second one would only be refused. */
  const deleting = useRef(new Set<string>());
  const handleDelete = async (id: string) => {
    setEntryToDelete(null);
    if (deleting.current.has(id)) return;
    deleting.current.add(id);
    setDeleteFailed(null);
    let text = NOT_DELETED;
    try {
      const res = await api.delete(`/api/spaces/${spaceId}/knowledge/${id}`);
      if (!res.ok) {
        text = await refusalWords(res, text);
        throw new Error('refused');
      }
      setEntries(prev => prev.filter(e => e.id !== id));
      if (expandedId === id) setExpandedId(null);
      // A read begun before the delete may still bring the page: only a new one counts.
      void loadRef.current();
    } catch {
      deleting.current.delete(id);
      setDeleteFailed({ id, text });
    }
  };

  return (
    <div
      className={isMobile ? 'fixed inset-0 z-50 flex flex-col' : 'w-[400px] h-full flex flex-col flex-shrink-0'}
      style={{ background: 'var(--surface)', borderLeft: isMobile ? 'none' : '1px solid var(--ghost-border)' }}
    >
      {/* Header */}
      <div className="h-12 flex items-center justify-between px-4 flex-shrink-0 border-b border-[var(--ghost-border)]">
        <div className="flex items-center gap-2">
          <BookOpen size={14} strokeWidth={1.5} style={{ color: 'var(--outline)' }} aria-hidden="true" />
          <span className="deft-section-title" style={{ color: 'var(--on-surface)' }}>Knowledge</span>
          {!loading && !loadFailed && <span className="deft-count">{entries.length}</span>}
        </div>
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => { setIsAdding(true); setEditingId(null); }}
            className="deft-icon-button" title="Add entry" aria-label="Add entry">
            <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
          <button type="button" onClick={onClose}
            className="deft-icon-button" title="Close" aria-label="Close">
            <X size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Filter row */}
      <div className="no-scrollbar flex flex-shrink-0 items-center gap-1.5 overflow-x-auto border-b border-[var(--ghost-border)] px-3 py-2">
        {FILTERS.map(f => (
          <button key={f.value} type="button" onClick={() => setFilter(f.value)}
            aria-pressed={filter === f.value} data-active={filter === f.value}
            className="deft-pill">
            {f.label}
          </button>
        ))}
      </div>

      {/* Add form */}
      {isAdding && (
        <AddForm spaceId={spaceId} onDone={() => { setIsAdding(false); reread(); }} onCancel={() => setIsAdding(false)} />
      )}

      {/* Entries list */}
      <div className="flex-1 overflow-y-auto">
        {loading ? (
          <div className="flex items-center justify-center py-12" role="status" aria-label="Loading knowledge">
            <div className="w-4 h-4 rounded-full border-2 border-t-transparent animate-spin" style={{ borderColor: 'var(--outline)', borderTopColor: 'transparent' }} />
          </div>
        ) : loadFailed ? (
          <div className="p-3">
            <Callout tone="error" action={<button type="button" onClick={retry} className="deft-btn deft-btn-secondary deft-btn-sm"><RefreshCw size={12} aria-hidden="true" /> Retry</button>}>
              Knowledge could not be loaded.
            </Callout>
          </div>
        ) : entries.length === 0 && filter !== 'all' ? (
          <div className="px-4 py-12 text-center">
            <p className="text-[14px] font-medium" style={{ color: 'var(--on-surface)' }}>No pages match these filters</p>
            <button type="button" onClick={() => setFilter('all')} className="deft-btn deft-btn-secondary deft-btn-sm mt-3">Clear filters</button>
          </div>
        ) : entries.length === 0 ? (
          <div className="text-center py-12 px-4">
            <BookOpen size={28} className="mx-auto mb-3" style={{ color: 'var(--outline)' }} aria-hidden="true" />
            <p className="text-[14px] font-medium" style={{ color: 'var(--on-surface)' }}>No entries yet</p>
            <p className="text-[12px] mt-1" style={{ color: 'var(--outline)' }}>
              Capture decisions, resources, and notes for this space
            </p>
            <button type="button" onClick={() => { setIsAdding(true); setEditingId(null); }} className="deft-btn deft-btn-secondary deft-btn-sm mt-3">
              <Plus size={12} aria-hidden="true" /> Add entry
            </button>
          </div>
        ) : (
          <div>
            {entries.map(entry => (
              <EntryCard
                key={entry.id}
                entry={entry}
                isExpanded={expandedId === entry.id}
                isEditing={editingId === entry.id}
                onToggle={() => setExpandedId(expandedId === entry.id ? null : entry.id)}
                onEdit={() => { setEditingId(entry.id); setExpandedId(entry.id); }}
                onCancelEdit={() => setEditingId(null)}
                onSaved={() => { setEditingId(null); reread(); }}
                onDelete={() => { if (!deleting.current.has(entry.id)) setEntryToDelete(entry); }}
                deleteFailed={deleteFailed?.id === entry.id ? deleteFailed.text : null}
                spaceId={spaceId}
              />
            ))}
          </div>
        )}
      </div>

      {entryToDelete && (
        <ConfirmDialog
          title="Delete this entry?"
          message={`"${entryToDelete.title}" will be deleted for everyone in this chat. This cannot be undone.`}
          confirmLabel="Delete entry"
          danger
          onConfirm={() => void handleDelete(entryToDelete.id)}
          onCancel={() => setEntryToDelete(null)}
        />
      )}
    </div>
  );
}

// ── Add Form ────────────────────────────────────────────────
// Types shown in the create form (most commonly used)
const CREATE_TYPES: KnowledgeType[] = ['decision', 'resource', 'procedure', 'fact', 'concept', 'entity', 'preference'];

function AddForm({ spaceId, onDone, onCancel }: { spaceId: string; onDone: () => void; onCancel: () => void }) {
  const [type, setType] = useState<KnowledgeType>('fact');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [url, setUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    if (!title.trim() || saving) return;
    setSaving(true);
    setError(null);
    const metadata: any = {};
    if (type === 'resource' && url.trim()) metadata.url = url.trim();
    if (type === 'decision') metadata.status = 'accepted';
    if (type === 'procedure') metadata.status = 'open';

    try {
      const res = await api.post(`/api/spaces/${spaceId}/knowledge`, {
        type, title: title.trim(), content: content.trim() || null, metadata,
      });
      if (res.ok) onDone();
      else setError(await refusalWords(res, 'The entry could not be added. What you wrote is still here.'));
    } catch {
      setError('The entry could not be added. What you wrote is still here.');
    } finally {
      setSaving(false);
    }
  };

  const contentPlaceholder = type === 'decision' ? 'Context and reasoning...'
    : type === 'resource' ? 'Description...'
    : type === 'procedure' ? 'Steps or details...'
    : 'Details...';

  return (
    <div className="flex-shrink-0 border-b border-[var(--ghost-border)] bg-[var(--surface-container-low)] px-3 py-3">
      {/* Type selector — scrollable row */}
      <div className="no-scrollbar mb-2 flex items-center gap-1.5 overflow-x-auto max-[721px]:py-1.5 pointer-coarse:py-1.5" role="group" aria-label="Type">
        {CREATE_TYPES.map(t => {
          const { label, icon: Icon } = wikiTypeVisual(t);
          return (
            <button key={t} type="button" onClick={() => setType(t)} aria-pressed={type === t} className="deft-chip">
              <Icon size={11} aria-hidden="true" /> {label}
            </button>
          );
        })}
      </div>
      <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Title" aria-label="Title"
        className="deft-input mb-2 font-medium"
        autoFocus
        onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !isComposingKey(e)) { e.preventDefault(); handleSave(); } }}
      />
      {type === 'resource' && (
        <input value={url} onChange={e => setUrl(e.target.value)} placeholder="URL" aria-label="URL"
          className="deft-input mb-2"
        />
      )}
      <textarea value={content} onChange={e => setContent(e.target.value)}
        placeholder={contentPlaceholder} aria-label="Details"
        rows={2}
        className="deft-input mb-2 resize-none"
      />
      {error && <p role="alert" className="mb-2 text-[12px]" style={{ color: 'var(--error)' }}>{error}</p>}
      <div className="flex items-center justify-end gap-2">
        <button type="button" onClick={onCancel} className="deft-btn deft-btn-ghost deft-btn-sm">Cancel</button>
        <button type="button" onClick={handleSave} disabled={!title.trim() || saving} aria-busy={saving}
          className="deft-btn deft-btn-primary deft-btn-sm">
          {saving ? 'Saving...' : 'Add'}
        </button>
      </div>
    </div>
  );
}

export function safeResourceUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : null;
  } catch {
    return null;
  }
}

// ── Entry Card ──────────────────────────────────────────────
export function EntryCard({
  entry, isExpanded, isEditing, onToggle, onEdit, onCancelEdit, onSaved, onDelete, deleteFailed, spaceId,
}: {
  entry: KnowledgeEntry;
  isExpanded: boolean;
  isEditing: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onCancelEdit: () => void;
  onSaved: () => void;
  onDelete: () => void;
  deleteFailed: string | null;
  spaceId: string;
}) {
  const kind = wikiTypeVisual(entry.type);
  // Edit and Delete only where the API takes them: a guest never writes company (org) memory (W2-AI-001).
  const { user } = useAuth();
  const canWrite = canWriteMemoryScope(user?.role, entry.scope);
  const resourceUrl = entry.type === 'resource' ? safeResourceUrl(entry.metadata?.url) : null;
  const sourceHref = entry.source_message_id
    ? `/chat?space=${entry.source_space_id || entry.space_id || spaceId}&message=${entry.source_message_id}`
    : null;

  return (
    <div className="border-b border-[var(--ghost-border)] px-3 py-2 hover:bg-[var(--surface-container-low)]">
      {/* Summary row */}
      <button type="button" className="flex w-full items-start gap-2 text-left focus-visible:[outline-offset:-2px] max-[720px]:min-h-11 pointer-coarse:min-h-11" onClick={onToggle} aria-expanded={isExpanded}>
        <span className="mt-0.5"><WikiTypeTile type={entry.type} size={24} /></span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate text-[14px] font-medium" style={{ color: 'var(--on-surface)' }}>
              {entry.title}
            </span>
            {entry.type === 'procedure' && entry.metadata?.status === 'done' && (
              <span className="deft-chip" style={{ background: 'var(--status-done-bg)', color: 'var(--status-done-fg)', borderColor: 'transparent' }}><CircleCheck size={12} aria-hidden="true" />Done</span>
            )}
            {entry.type === 'decision' && entry.metadata?.status === 'revisited' && (
              <span className="deft-chip" style={{ background: 'var(--status-review-bg)', color: 'var(--status-review-fg)', borderColor: 'transparent' }}><RotateCcw size={12} aria-hidden="true" />Revisited</span>
            )}
          </span>
          <span className="deft-num mt-0.5 flex flex-wrap items-center gap-2 text-[12px]">
            <span style={{ color: 'var(--on-surface-variant)' }}>{kind.label}</span>
            <span style={{ color: 'var(--outline)' }}>{timeAgo(entry.created_at)}</span>
            {entry.author_name && (
              <span style={{ color: 'var(--outline)' }}>· {entry.author_name}</span>
            )}
          </span>
        </span>
        <ChevronDown size={14} className="mt-1 flex-shrink-0 transition-transform" aria-hidden="true"
          style={{ color: 'var(--outline)', transform: isExpanded ? 'rotate(180deg)' : 'rotate(0deg)' }} />
      </button>

      {/* Expanded content */}
      {isExpanded && !isEditing && (
        <div className="mt-2 ml-8">
          {entry.content && (
            <p className="mb-2 text-[13px] leading-relaxed [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>
              {entry.content}
            </p>
          )}
          {resourceUrl && (
            <a href={resourceUrl} target="_blank" rel="noopener noreferrer"
              className="mb-2 inline-flex max-w-full items-center gap-1 break-all text-[12px] hover:underline max-[720px]:min-h-11 pointer-coarse:min-h-11"
              style={{ color: 'var(--primary)' }}>
              <ExternalLink size={10} aria-hidden="true" /> {resourceUrl.replace(/^https?:\/\/(www\.)?/, '').slice(0, 40)}
            </a>
          )}
          {sourceHref && (
            <a href={sourceHref}
              className="mb-2 flex w-fit max-w-full items-center gap-1 text-[12px] hover:underline max-[720px]:min-h-11 pointer-coarse:min-h-11"
              style={{ color: 'var(--primary)' }}>
              <ExternalLink size={10} className="flex-shrink-0" aria-hidden="true" />
              <span className="truncate">Source message</span>
            </a>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {canWrite && (
              <>
                <button type="button" onClick={onEdit} className="deft-btn deft-btn-ghost deft-btn-sm">
                  <Pencil size={11} aria-hidden="true" /> Edit
                </button>
                <button type="button" onClick={onDelete} className="deft-btn deft-btn-ghost deft-btn-sm" style={{ color: 'var(--danger)' }}>
                  <Trash2 size={11} aria-hidden="true" /> Delete
                </button>
              </>
            )}
            <a href={`/knowledge?slug=${encodeURIComponent(entry.slug ?? '')}`} className="deft-btn deft-btn-ghost deft-btn-sm">
              <ExternalLink size={11} aria-hidden="true" /> View in Wiki
            </a>
          </div>
          {deleteFailed && <p role="alert" className="mt-1 text-[12px]" style={{ color: 'var(--error)' }}>{deleteFailed}</p>}
        </div>
      )}

      {/* Inline edit form */}
      {isExpanded && isEditing && canWrite && (
        <EditForm entry={entry} spaceId={spaceId} onDone={onSaved} onCancel={onCancelEdit} />
      )}
    </div>
  );
}

// ── Edit Form ───────────────────────────────────────────────
function EditForm({ entry, spaceId, onDone, onCancel }: { entry: KnowledgeEntry; spaceId: string; onDone: () => void; onCancel: () => void }) {
  const [title, setTitle] = useState(entry.title);
  const [content, setContent] = useState(entry.content || '');
  const [url, setUrl] = useState(typeof entry.metadata?.url === 'string' ? entry.metadata.url : '');
  const [status, setStatus] = useState(typeof entry.metadata?.status === 'string' ? entry.metadata.status : '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // An entry that has a text keeps one: what is missing is said at the field.
  const [needsText, setNeedsText] = useState<string | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const needsTextId = useId();
  const askForText = (words: string) => {
    setNeedsText(words);
    textRef.current?.focus();
  };

  const handleSave = async () => {
    if (!title.trim() || saving) return;
    setError(null);
    if (!content.trim() && entry.content?.trim()) {
      askForText('Write some text. An entry cannot be emptied.');
      return;
    }
    setSaving(true);
    const metadata: Record<string, unknown> = entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata)
      ? { ...entry.metadata }
      : {};
    if (entry.type === 'resource') {
      const trimmedUrl = url.trim();
      if (trimmedUrl) metadata.url = trimmedUrl;
      else delete metadata.url;
    }
    if (status) metadata.status = status;

    try {
      const res = await api.patch(`/api/spaces/${spaceId}/knowledge/${entry.id}`, {
        title: title.trim(), content: content.trim() || null, metadata,
      });
      if (res.ok) return onDone();
      const refused = await res.clone().json().catch(() => null);
      const words = await refusalWords(res, 'The entry could not be saved. Your edit is still open.');
      // Somebody wrote a text meanwhile: the server says that it may not be emptied.
      if (refused?.code === 'TEXT_REQUIRED') askForText(words);
      else setError(words);
    } catch {
      setError('The entry could not be saved. Your edit is still open.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-2 ml-8">
      <input value={title} onChange={e => setTitle(e.target.value)} aria-label="Title"
        className="deft-input mb-1.5 font-medium" autoFocus />
      {entry.type === 'resource' && (
        <input value={url} onChange={e => setUrl(e.target.value)} placeholder="URL" aria-label="URL"
          className="deft-input mb-1.5" />
      )}
      <textarea ref={textRef} value={content} onChange={e => { setContent(e.target.value); setNeedsText(null); }} aria-label="Details"
        aria-invalid={needsText ? true : undefined} aria-describedby={needsText ? needsTextId : undefined}
        rows={3} className="deft-input mb-1.5 resize-none" />
      {needsText && <p id={needsTextId} role="alert" className="mb-2 text-[12px]" style={{ color: 'var(--error)' }}>{needsText}</p>}
      {(entry.type === 'decision' || entry.type === 'procedure') && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5" role="group" aria-label="Status">
          <span className="deft-label">Status:</span>
          {(entry.type === 'decision' ? ['proposed', 'accepted', 'revisited'] : ['open', 'done']).map(s => (
            <button key={s} type="button" onClick={() => setStatus(s)} aria-pressed={status === s} className="deft-chip capitalize">
              {s}
            </button>
          ))}
        </div>
      )}
      {error && <p role="alert" className="mb-2 text-[12px]" style={{ color: 'var(--error)' }}>{error}</p>}
      <div className="flex items-center justify-end gap-2">
        <button type="button" onClick={onCancel} className="deft-btn deft-btn-ghost deft-btn-sm">Cancel</button>
        <button type="button" onClick={handleSave} disabled={!title.trim() || saving} aria-busy={saving}
          className="deft-btn deft-btn-primary deft-btn-sm">
          {saving ? 'Saving...' : 'Save'}
        </button>
      </div>
    </div>
  );
}
