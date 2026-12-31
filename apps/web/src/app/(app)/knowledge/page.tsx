'use client';
import { NativeMentionTextarea } from '@/components/native-mention-textarea';
import { isComposingKey } from '@/lib/composing-key';
import { NativeMentionMarkdown } from '@/components/native-mention-markdown';
import { NativeMentionBacklinks } from '@/components/native-mention-backlinks';

import { useState, useEffect, useLayoutEffect, useCallback, useRef, useSyncExternalStore, lazy, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { createWikiExportDownload } from '@/lib/wiki-export-download';
import { loadWikiDetail, wikiDetailFailureStatus, type WikiDetailSnapshot } from '@/lib/wiki-detail-loader';
import { loadWikiHistory, type WikiHistorySnapshot } from '@/lib/wiki-history-loader';
import { WikiDetailStateCard } from '@/components/wiki-detail-state-card';
import { formatRelative } from '@/lib/time';
import { createNativeCreateIntent } from '@/lib/native-create-intent';

const KnowledgeGraph = lazy(() => import('./graph'));
import {
  Loader2, BookOpen, ArrowLeft, Link2, Link as LinkIcon, ArrowUpRight,
  Plus, Pencil, Trash2, X, Check, History,
  AlertTriangle, RotateCcw, RefreshCw, MessageCircleQuestion, CircleCheck, Info,
} from 'lucide-react';
import { PageHeader } from '@/components/page-header';
import { OverflowMenu } from '@/components/overflow-menu';
import { AppBottomSheet, AppDialog } from '@/components/overlay-primitives';
import ConfirmDialog from '@/components/confirm-dialog';
import { Callout } from '@/components/controls/callout';
import { SegmentedTabs, segmentedTabId } from '@/components/segmented-tabs';
import { WIKI_SCOPE_NAMES, WikiFilters } from '@/components/wiki-filters';
import {
  ConfidenceMark, DecisionState, MemoryRouteBadge, WikiTypeTag, WikiTypeTile,
  WIKI_TYPES, WIKI_TYPE_VISUALS, linkCountLabel, refusalWords, wikiTypeVisual, type MemoryRoutablePage,
} from '@/components/wiki-marks';
import { AppIntegrationKnowledgeCitation } from '@/lib/app-experience-knowledge-citation';
import { changedParts } from '@deft/shared/knowledge-changes';
import { canWriteMemoryScope } from '@deft/shared/memory-scope';
import { defaultWikiScope, newPageScopes } from '@/lib/wiki-write-scope';
import { CHANNEL_WITH_COMPANY_SCOPE, INCLUDE_COMPANY_MEMORY_HINT, companyMemoryNote } from '@/lib/graph-company-memory';
import { GraphNoLines, graphCountWords, linesOf, reasonOf, type GraphEdgeData } from './graph-lines';
import { addressWithoutPage, graphKeyOf, scopeOfAddress, stepsBackToList, viewOfAddress, withGraphScope, type GraphScope, type KnowledgeView } from './knowledge-address';
import { useNativeMentionsCapability } from '@/lib/native-mentions';
import { useLeaveQuestion } from '@/lib/use-leave-question';
import { dropCopyByHand } from '@/lib/copy-text';


/** A link or a slider that stands alone is 44 px where a finger uses it. */
const TOUCH_LINK = 'max-[720px]:min-h-11 pointer-coarse:min-h-11';
const TOUCH_SLIDER = 'h-8 max-[720px]:h-11 pointer-coarse:h-11';

/** How a page's text is set, on the page and in the dialog with a newer version of it. */
const PAGE_BODY = 'text-[16px] leading-[26px] max-w-none min-w-0 overflow-x-auto break-words [&_h1]:text-xl [&_h1]:font-semibold [&_h1]:mb-4 [&_h2]:text-base [&_h2]:font-semibold [&_h2]:mt-6 [&_h2]:mb-3 [&_h3]:font-semibold [&_h3]:mt-4 [&_h3]:mb-2 [&_p]:mb-3 [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:mb-4 [&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:mb-4 [&_li]:mb-1 [&_a]:text-[var(--primary)] [&_a]:underline [&_a]:underline-offset-2 [&_table]:w-full [&_table]:min-w-[680px] [&_table]:mb-4 [&_th]:text-left [&_th]:p-3 [&_td]:p-3 [&_td]:align-top [&_tr]:border-b [&_tr]:border-[var(--ghost-border)] [&_blockquote]:rounded-[var(--radius-md)] [&_blockquote]:bg-[var(--quote-bg)] [&_blockquote]:px-3 [&_blockquote]:py-2 [&_blockquote]:my-4 [&_blockquote]:text-[var(--on-surface-variant)] [&_blockquote_p:last-child]:mb-0 [&_blockquote_p:first-child]:mt-0 [&_pre]:overflow-x-auto [&_pre]:p-3 [&_pre]:rounded-[var(--radius-md)] [&_pre]:bg-[var(--surface-container-low)]';

const VIEWS: ReadonlyArray<{ id: KnowledgeView; label: string }> = [
  { id: 'pages', label: 'Pages' },
  { id: 'graph', label: 'Graph' },
  { id: 'activity', label: 'Activity' },
  { id: 'stats', label: 'Stats' },
  { id: 'doctor', label: 'Doctor' },
];

const PHONE = '(max-width: 767px)';
const NOT_DELETED = 'This page could not be deleted.';

/** True below 768 px: the page opened from the map is a sheet there, a side panel above. False on the server. */
function useIsPhone(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(PHONE);
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    },
    () => window.matchMedia(PHONE).matches,
    () => false,
  );
}

function formatActivityDetails(operation: string, details: any): string {
  if (!details) return '';
  if (details.message) return details.message;
  if (details.title) return `${operation === 'create' ? 'Created' : 'Updated'} "${details.title}"${details.type ? ` (${details.type})` : ''}`;
  const fields = details.updated_fields ?? details.changed_fields;
  if (fields) return changedParts(fields);
  if (details.triggered_by) return `Cascade from "${details.triggered_by}"`;
  if (details.appended_text) return details.appended_text.slice(0, 100);
  // What two pages say differently, or why an agent suggests a change.
  return String(details.description ?? details.reason ?? '').slice(0, 100);
}

/** Who made a change: Deft itself, an agent, or a person, by hand or through one. A guest gets no name of a person they may not see. */
function activityBy(entry: { performed_by: string | null; performed_by_name?: string | null; performed_by_kind?: string | null; details?: { by_agent?: unknown } | null }): string {
  if (entry.performed_by === 'system') return 'Deft';
  const name = entry.performed_by_name?.trim() || 'Someone';
  return entry.details?.by_agent === true && entry.performed_by_kind !== 'agent' ? `${name}, through an agent` : name;
}

type WikiPage = {
  id: string;
  type: string;
  scope: string;
  title: string;
  slug: string;
  summary: string | null;
  metadata?: Record<string, unknown> | null;
  confidence: number;
  tags?: string[] | null;
  version: number;
  space_id: string | null;
  origin_space_id?: string | null;
  origin_message_id?: string | null;
  origin_user_id?: string | null;
  created_via?: string | null;
  created_at: string;
  updated_at: string;
  link_count: number;
};

type SpaceOption = {
  id: string;
  name: string;
  type: string;
};

/** Returns true if a decision wiki page has been reversed: its tag says so, not its confidence. */
function isDecisionReversed(entry: Pick<WikiPage, 'tags'>): boolean {
  return (entry.tags ?? []).includes('reversed');
}

function getMetadataString(metadata: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

function getCreatedViaLabel(createdVia: string | null | undefined): string | null {
  switch (createdVia) {
    case 'email_knowledge_auto':
      return 'Captured from email';
    case 'memory_extract':
      return 'Captured from chat';
    case 'wiki_create':
      return 'Saved by agent';
    case 'space_knowledge_panel':
      return 'Saved from channel notes';
    case 'human_mcp':
      return 'Saved through MCP';
    case 'manual':
      return 'Saved manually';
    default:
      return null;
  }
}

function getMemoryProvenanceLabels(page: MemoryRoutablePage): string[] {
  return [
    getCreatedViaLabel(page.created_via),
    page.origin_message_id ? 'source message linked' : null,
    page.origin_space_id && page.scope !== 'space' ? 'channel-originated' : null,
  ].filter((label): label is string => Boolean(label));
}

function getGraphScopeHint(mode: 'org' | 'space', includeOrg: boolean): string {
  if (mode === 'org') return 'Company memory graph';
  return includeOrg ? CHANNEL_WITH_COMPANY_SCOPE : 'Channel-only context graph';
}

type WikiPageDetail = WikiPage & {
  content: string;
  linked_pages: { slug: string; title: string; type: string; summary: string | null; confidence?: number; context?: string }[];
  backlinks: { slug: string; title: string; type: string; summary?: string | null; context?: string }[];
  citations: { id: string; source_type: string; source_id: string; excerpt: string | null; created_at: string; source_space_id?: string | null; source_url?: string | null; source_label?: string }[];
};

type AskKnowledgeSource = {
  index: number;
  source_type: string;
  source_id: string;
  title: string;
  excerpt: string;
  score: number;
  scope: string | null;
  confidence: number | null;
  slug: string | null;
  type: string;
  summary: string | null;
  space_id: string | null;
  origin_space_id: string | null;
  origin_message_id: string | null;
  created_via: string | null;
};

type AskKnowledgeResponse = {
  answer: string;
  mode: 'answered' | 'retrieval_only';
  model: string | null;
  sources: AskKnowledgeSource[];
};

function CreatePageModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  // Only scopes the API accepts from this form, for this person (lib/wiki-write-scope.ts).
  const { user } = useAuth();
  const scopes = newPageScopes(user?.role);
  const titleRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [type, setType] = useState<string>('concept');
  const [scope, setScope] = useState<string>(() => defaultWikiScope(user?.role));
  const [summary, setSummary] = useState('');
  const [confidence, setConfidence] = useState(1.0);
  const [tags, setTags] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key for one written text: pressing Create again after a lost answer does not make a second page.
  const createIntent = useRef(createNativeCreateIntent('wiki:create-page'));
  const sentKey = useRef<string | null>(null);
  /** The key is done with: the next press, here or in another window, makes a new page. */
  const giveUpKey = () => { if (sentKey.current) createIntent.current.acknowledgeSuccess(sentKey.current); };
  // Closed while a request is under way, its key stays: the page may be made yet.
  const close = () => {
    if (!saving) giveUpKey();
    onClose();
  };
  // A click outside or Escape must not throw away what was typed; Cancel and the cross still close.
  const dirty = Boolean(title || content || summary || tags);
  /** What leaves the form, held while the person is asked whether to throw away what they typed. */
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const letLeave = useLeaveQuestion(dirty, useCallback((leave: () => void) => setLeaving(() => leave), []));

  const handleSubmit = async () => {
    if (!title.trim() || !content.trim()) return;
    setSaving(true);
    setError(null);
    const parsedTags = tags.split(',').map(t => t.trim()).filter(Boolean).filter((t, i, arr) => arr.indexOf(t) === i);
    try {
      const body = {
        title: title.trim(),
        content: content.trim(),
        type,
        scope,
        summary: summary.trim() || null,
        confidence,
        tags: parsedTags,
      };
      const key = await createIntent.current.keyFor(body);
      sentKey.current = key;
      const res = await api.post('/api/wiki', body, { headers: { 'Idempotency-Key': key } });
      if (res.ok) {
        createIntent.current.acknowledgeSuccess(key);
        letLeave();
        onCreated();
        onClose();
        return;
      }
      // The page this key made has been deleted since.
      if (res.status === 404) createIntent.current.acknowledgeSuccess(key);
      setError(await refusalWords(res, 'The page could not be created. What you wrote is still here.'));
    } catch {
      setError('The page could not be created. What you wrote is still here.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <AppDialog
      title="Create page"
      width={520}
      initialFocusRef={titleRef}
      onClose={() => { if (!dirty) close(); }}
      headerActions={
        <button type="button" onClick={close} aria-label="Close create page" className="deft-icon-button">
          <X size={16} aria-hidden="true" />
        </button>
      }
      footer={
        // The line shows that the form goes on below it: on a phone a field is cut at this edge. What went wrong is said
        // here, beside the buttons, where it is seen however far the form is scrolled.
        <div className="-mx-5 flex flex-wrap justify-end gap-2 border-t border-[var(--ghost-border)] px-5 pt-3">
          {error && <p role="alert" className="basis-full text-[13px]" style={{ color: 'var(--error)' }}>{error}</p>}
          <button type="button" onClick={close} className="deft-btn deft-btn-secondary">
            Cancel
          </button>
          <button type="button" onClick={handleSubmit} disabled={saving || !title.trim() || !content.trim()} aria-busy={saving} className="deft-btn deft-btn-primary">
            {saving ? <Loader2 size={14} className="animate-spin" aria-label="Creating" /> : 'Create'}
          </button>
        </div>
      }
    >
      {leaving && (
        <ConfirmDialog title="Discard what you wrote?" message="This page has not been created." confirmLabel="Discard" cancelLabel="Keep writing" danger
          onConfirm={() => { letLeave(); close(); leaving(); }} onCancel={() => setLeaving(null)} />
      )}
      <div className="space-y-4">
        {/* Title */}
        <div>
          <label className="deft-label mb-1 block">Title</label>
          <input ref={titleRef} value={title} onChange={e => setTitle(e.target.value)} placeholder="Page title..." aria-label="Title" className="deft-input" />
        </div>

        {/* Type */}
        <div>
          <span className="deft-label mb-1 block">Type</span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Type">
            {WIKI_TYPES.map(t => (
              <button key={t} type="button" aria-pressed={type === t} onClick={() => setType(t)} className="deft-chip">
                {WIKI_TYPE_VISUALS[t].label}
              </button>
            ))}
          </div>
        </div>

        {/* Scope */}
        <div>
          <span className="deft-label mb-1 block">Scope</span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Scope">
            {scopes.map(s => (
              <button key={s} type="button" aria-pressed={scope === s} data-active={scope === s} data-scope={s} onClick={() => setScope(s)} className="deft-pill">
                {WIKI_SCOPE_NAMES[s as keyof typeof WIKI_SCOPE_NAMES] ?? s}
              </button>
            ))}
          </div>
        </div>

        {/* Summary */}
        <div>
          <label className="deft-label mb-1 block">Summary (optional)</label>
          <input value={summary} onChange={e => setSummary(e.target.value)} placeholder="Brief summary..." aria-label="Summary" className="deft-input" />
        </div>

        {/* Tags */}
        <div>
          <label className="deft-label mb-1 block">Tags (optional, comma-separated)</label>
          <input value={tags} onChange={e => setTags(e.target.value)} placeholder="e.g. security, workflow, audit" aria-label="Tags" className="deft-input" />
        </div>

        {/* Content */}
        <div>
          <label className="deft-label mb-1 block">Content</label>
          <NativeMentionTextarea value={content} onChange={e => setContent(e.target.value)} placeholder="Write page content..."
            rows={6} aria-label="Content" className="deft-input resize-y" />
        </div>

        {/* Confidence */}
        <div>
          <label className="deft-label deft-num mb-1 block">
            Confidence: {Math.round(confidence * 100)}%
          </label>
          <input type="range" min="0" max="100" value={Math.round(confidence * 100)} aria-label="Confidence"
            onChange={e => setConfidence(parseInt(e.target.value) / 100)}
            className={`w-full accent-[var(--accent-fill)] ${TOUCH_SLIDER}`} />
        </div>
      </div>
    </AppDialog>
  );
}

/**
 * The page as someone else saved it, over the editor: the draft stays where it is underneath. `onLoaded` is told which
 * version is shown, since it may be newer than the one that refused the save.
 */
function NewerVersionDialog({ slug, saving, onLoaded, onClose, onSaveMine }: {
  slug: string; saving: boolean; onLoaded: (version: number) => void; onClose: () => void; onSaveMine: () => void;
}) {
  const [snapshot, setSnapshot] = useState<WikiDetailSnapshot<WikiPageDetail> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const loaded = useRef(onLoaded);
  loaded.current = onLoaded;
  useEffect(() => loadWikiDetail<WikiPageDetail>({
    slug,
    request: (at, signal) => api.fetch(`/api/wiki/${encodeURIComponent(at)}`, { method: 'GET', signal }),
    publish: (next) => {
      if (next.status === 'not_found') dropCopyByHand();
      setSnapshot(next);
      if (next.status === 'ready') loaded.current(next.detail.version);
    },
  }).dispose, [slug, attempt]);
  const newer = snapshot?.status === 'ready' ? snapshot.detail : null;
  const failed = snapshot?.status === 'error' || snapshot?.status === 'not_found';
  return (
    <AppDialog
      title="The new version"
      description="Your draft is still in the editor."
      width={640}
      onClose={onClose}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className="deft-btn deft-btn-secondary">Back to my draft</button>
          <button type="button" onClick={onSaveMine} disabled={saving || !newer} className="deft-btn deft-btn-primary">Save mine anyway</button>
        </div>
      }
    >
      {newer ? (
        <div>
          <h3 className="deft-section-title mb-1 text-[var(--on-surface)] [overflow-wrap:anywhere]">{newer.title}</h3>
          <p className="deft-label deft-num mb-3">v{newer.version} &middot; Updated {formatRelative(newer.updated_at)}</p>
          {newer.summary && <p className="mb-3 text-[14px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>{newer.summary}</p>}
          <div className={PAGE_BODY} style={{ color: 'var(--on-surface)' }}><NativeMentionMarkdown content={newer.content} /></div>
        </div>
      ) : failed ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-[13px]" style={{ color: 'var(--error)' }}>
          The new version could not be loaded.
          <button type="button" onClick={() => setAttempt((n) => n + 1)} className="deft-btn deft-btn-secondary deft-btn-sm">Try again</button>
        </div>
      ) : (
        <div className="flex justify-center py-8" role="status" aria-label="Loading the new version">
          <Loader2 size={20} className="animate-spin" style={{ color: 'var(--outline)' }} />
        </div>
      )}
    </AppDialog>
  );
}

export default function KnowledgePage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [pages, setPages] = useState<WikiPage[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<string>(() => {
    // Support ?type=decision (or any valid type) deep-link
    const typeParam = typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('type')
      : null;
    const validTypes = ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'];
    return typeParam && validTypes.includes(typeParam) ? typeParam : 'all';
  });
  const [scopeFilter, setScopeFilter] = useState<string>('all');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const { sessionCacheScope, user } = useAuth();
  const exportSessionRef = useRef(sessionCacheScope);
  useLayoutEffect(() => {
    exportSessionRef.current = sessionCacheScope;
    return () => { exportSessionRef.current = null; };
  }, [sessionCacheScope]);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const exportDownloadRef = useRef<ReturnType<typeof createWikiExportDownload> | null>(null);
  if (!exportDownloadRef.current) exportDownloadRef.current = createWikiExportDownload({
    get: path => api.get(path),
    currentSession: () => exportSessionRef.current,
    state: (busy, error) => { setExporting(busy); setExportError(error); },
  });
  // A page in the address is open from the first render: nothing under it is fetched first.
  const [selectedSlug, setSelectedSlug] = useState<string | null>(() => searchParams.get('slug'));
  const activeSlug = useRef(selectedSlug);
  useEffect(() => { activeSlug.current = selectedSlug; }, [selectedSlug]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [detailSnapshot, setDetailSnapshot] = useState<WikiDetailSnapshot<WikiPageDetail> | null>(null);
  const [detailReloadToken, setDetailReloadToken] = useState(0);
  // A link by page id, until its slug is found.
  const pageId = searchParams.get('slug') ? null : searchParams.get('id') || null;
  const [lookupFailure, setLookupFailure] = useState<{ id: string; status: 'error' | 'not_found' } | null>(null);
  const detailCurrent = pageId === null && selectedSlug !== null && detailSnapshot?.slug === selectedSlug;
  const detailStatus = pageId !== null
    ? (lookupFailure?.id === pageId ? lookupFailure.status : 'loading')
    : detailCurrent ? detailSnapshot.status : 'loading';
  const detail = detailCurrent && detailSnapshot.status === 'ready' ? detailSnapshot.detail : null;
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const [pagesError, setPagesError] = useState<string | null>(null);
  /** The window for a new page that is open, by its number: an answer that comes late closes only its own. */
  const [creating, setCreating] = useState<number | null>(null);
  const createCount = useRef(0);
  const openCreate = () => { createCount.current += 1; setCreating(createCount.current); };
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState<{ title: string; content: string; summary: string; type: string; confidence: number; tags: string }>({
    title: '', content: '', summary: '', type: 'concept', confidence: 1.0, tags: '',
  });
  /** The draft as it was opened: only what was typed since is asked about. */
  const openedForm = useRef(editForm);
  /** What leaves the open draft, held while the person is asked whether to throw it away. */
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const changed = editing && JSON.stringify(editForm) !== JSON.stringify(openedForm.current);
  const changedNow = useRef(changed);
  changedNow.current = changed;
  /** Leaves the draft at once when nothing was typed, else asks first. */
  const leaveDraft = useCallback((leave: () => void) => {
    if (changedNow.current) setLeaving(() => leave);
    else leave();
  }, []);
  const letLeave = useLeaveQuestion(changed, leaveDraft);
  const [saving, setSaving] = useState(false);
  /** The version the open draft was started from. */
  const [baseVersion, setBaseVersion] = useState(1);
  /** Someone else saved the page under the open draft: the version that is there now. */
  const [conflict, setConflict] = useState<number | null>(null);
  const [showNewer, setShowNewer] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [historySnapshot, setHistorySnapshot] = useState<WikiHistorySnapshot<any> | null>(null);
  const historyKey = sessionCacheScope && detail?.slug === selectedSlug
    ? JSON.stringify([sessionCacheScope, selectedSlug, detail.version]) : null;
  const historyCurrent = historyKey !== null && historySnapshot?.key === historyKey;
  const historyVersions = historyCurrent ? historySnapshot.versions : [];
  const historyLoading = !historyCurrent || historySnapshot.status === 'loading';
  const historyError = historyCurrent && historySnapshot.status === 'error';
  const [selectedVersion, setSelectedVersion] = useState<any>(null);
  // Knowledge opens on the map; the address says otherwise (viewOfAddress).
  const [showGraph, setShowGraph] = useState(() => viewOfAddress(searchParams) === 'graph');
  /** `key` says which scope the map was fetched for (graphKeyOf). */
  const [graphData, setGraphData] = useState<{ key: string; nodes: any[]; edges: GraphEdgeData[]; total?: number; mode?: string; scope_label?: string; space_id?: string | null; include_org?: boolean } | null>(null);
  // The map starts as loading, never as an empty map before its first answer.
  const [graphLoading, setGraphLoading] = useState(() => viewOfAddress(searchParams) === 'graph');
  // The map's scope starts from the address, so a link to a channel's map fetches only that map.
  const [graphMode, setGraphMode] = useState<'org' | 'space'>(() => scopeOfAddress(searchParams).mode ?? 'org');
  const [graphSpaceId, setGraphSpaceId] = useState<string>(() => scopeOfAddress(searchParams).spaceId ?? '');
  const [graphIncludeOrg, setGraphIncludeOrg] = useState(() => scopeOfAddress(searchParams).includeOrg ?? true);
  const [spaces, setSpaces] = useState<SpaceOption[]>([]);
  const [spacesLoading, setSpacesLoading] = useState(false);
  const [spacesFailed, setSpacesFailed] = useState(false);
  const [spacesReload, setSpacesReload] = useState(0);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // An answer or a graph that comes back after a newer request is thrown away.
  const askRequest = useRef(0);
  const activityRequest = useRef(0);
  const graphRequest = useRef(0);
  const [viewMode, setViewMode] = useState<'pages' | 'activity' | 'stats' | 'doctor'>(() => {
    const view = viewOfAddress(searchParams);
    return view === 'graph' ? 'pages' : view;
  });
  // A page pressed on the map opens beside it (a sheet on a phone) and the map stays. The address then holds
  // ?view=graph&slug=…, so Back closes the page and a link opens it the same way. A bare ?slug= opens the whole page.
  const [inPanel, setInPanel] = useState(() => Boolean(searchParams.get('slug')) && searchParams.get('view') === 'graph');
  const pushedPanel = useRef(false);
  const addressBefore = useRef(addressWithoutPage(searchParams));
  const addressSlug = useRef<string | null>(null);
  const isPhone = useIsPhone();
  // A page opened from the map stands beside it (a sheet on a phone); any other opens as the whole page.
  const mapPanel = pageId === null && showGraph && inPanel && selectedSlug !== null;
  /** A key press opened the page beside the map: the focus moves to it. */
  const focusPanel = useRef(false);
  // Only what is on screen is fetched: the map unless a page covers it, the list on the Pages tab.
  const pageOpen = pageId !== null || Boolean(selectedSlug);
  const graphShown = showGraph && (!pageOpen || mapPanel);
  const pagesShown = !showGraph && viewMode === 'pages' && !pageOpen;
  const activityShown = !showGraph && viewMode === 'activity' && !pageOpen;
  const shown = useRef({ graph: graphShown, pages: pagesShown, activity: activityShown });
  shown.current = { graph: graphShown, pages: pagesShown, activity: activityShown };
  const graphScope = useRef<GraphScope>({ mode: graphMode, spaceId: graphSpaceId, includeOrg: graphIncludeOrg });
  graphScope.current = { mode: graphMode, spaceId: graphSpaceId, includeOrg: graphIncludeOrg };
  /** The map's scope as it is fetched. */
  const graphKey = graphKeyOf(graphScope.current);
  /**
   * The scope chosen while a page the map opened stood beside it. That page's step in the history sits on the map as it
   * was, so whichever Back closes the page lands there; the address is then set to this scope.
   */
  const scopeAfterBack = useRef<GraphScope | null>(null);
  const mentionsOn = useNativeMentionsCapability();
  /** Under 1052 px the page lies over the map (as the container query in the markup says). */
  const [panelOver, setPanelOver] = useState(false);
  // Watched from whenever the map's box is in the page, however the map came to be shown.
  const mapObserver = useRef<ResizeObserver | null>(null);
  const mapArea = useCallback((area: HTMLDivElement | null) => {
    mapObserver.current?.disconnect();
    mapObserver.current = null;
    if (!area || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setPanelOver(entry!.contentRect.width < 1052));
    observer.observe(area);
    mapObserver.current = observer;
  }, []);
  const [activityLog, setActivityLog] = useState<any[]>([]);
  const [activityLoading, setActivityLoading] = useState(false);
  const [stats, setStats] = useState<any>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [doctor, setDoctor] = useState<any>(null);
  const [doctorLoading, setDoctorLoading] = useState(false);
  const [activityError, setActivityError] = useState(false);
  const [statsError, setStatsError] = useState(false);
  const [doctorError, setDoctorError] = useState(false);
  const [graphError, setGraphError] = useState(false);
  const [reversing, setReversing] = useState<{ entry: WikiPage; title: string; to: boolean } | null>(null);
  const [reversingId, setReversingId] = useState<string | null>(null);
  const [reverseError, setReverseError] = useState<string | null>(null);
  const [askQuery, setAskQuery] = useState('');
  const [askScope, setAskScope] = useState<'company' | 'channel'>('company');
  const [askLoading, setAskLoading] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [askResult, setAskResult] = useState<AskKnowledgeResponse | null>(null);
  const pagesAbortRef = useRef<AbortController | null>(null);
  const pagesRequestIdRef = useRef(0);
  const limit = 50;
  const isSearchSettling = searchQuery.trim() !== debouncedSearchQuery;

  const fetchPages = useCallback(async () => {
    const requestId = pagesRequestIdRef.current + 1;
    pagesRequestIdRef.current = requestId;
    pagesAbortRef.current?.abort();
    const controller = new AbortController();
    pagesAbortRef.current = controller;

    setLoading(true);
    setPagesError(null);
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (filter !== 'all') params.set('type', filter);
    if (scopeFilter !== 'all') params.set('scope', scopeFilter);
    if (debouncedSearchQuery) params.set('q', debouncedSearchQuery);

    try {
      const res = await api.fetch(`/api/wiki?${params.toString()}`, { signal: controller.signal });
      if (requestId !== pagesRequestIdRef.current) return;

      if (!res.ok) {
        let message = 'Could not load Knowledge pages.';
        try {
          const data = await res.json();
          message = data.error || message;
        } catch {
          // Keep the generic message.
        }
        if (res.status === 429) {
          message = 'Knowledge search is being rate limited. Pause briefly and try again.';
        }
        setPagesError(message);
        return;
      }

      const data = await res.json();
      if (requestId !== pagesRequestIdRef.current) return;
      setPages(data.pages || []);
      setTotal(data.total || 0);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (requestId === pagesRequestIdRef.current) {
        setPagesError(err instanceof Error ? err.message : 'Could not load Knowledge pages.');
      }
    } finally {
      if (requestId === pagesRequestIdRef.current) {
        setLoading(false);
        if (pagesAbortRef.current === controller) {
          pagesAbortRef.current = null;
        }
      }
    }
  }, [page, filter, scopeFilter, debouncedSearchQuery]);

  // Resolve an id in place so Back skips the lookup and the usual slug opens the page.
  useEffect(() => {
    setLookupFailure(null);
    if (pageId === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        const response = await api.fetch(`/api/wiki/by-id/${encodeURIComponent(pageId)}`, { method: 'GET', signal });
        if (signal.aborted) return;
        if (!response.ok) {
          const status = wikiDetailFailureStatus(response.status);
          if (status === 'not_found') dropCopyByHand();
          setLookupFailure({ id: pageId, status });
          return;
        }
        const slug = (await response.json())?.slug;
        if (signal.aborted) return;
        if (typeof slug !== 'string' || !slug) throw new Error('Missing page slug');
        const next = new URLSearchParams(searchParams.toString());
        next.delete('id');
        next.set('slug', slug);
        // Open at once, and as the address's own page: gone again if the address goes elsewhere first.
        setSelectedSlug(slug);
        addressSlug.current = slug;
        router.replace(`/knowledge?${next.toString()}`);
      } catch {
        if (!signal.aborted) setLookupFailure({ id: pageId, status: 'error' });
      }
    })();
    return () => controller.abort();
  }, [pageId, router, searchParams, detailReloadToken]);

  // Sync deep-link state from URL params.
  useEffect(() => {
    // A page opened from a list, or closed again, leaves what was chosen over that list as it is.
    const address = addressWithoutPage(searchParams);
    const onlyPage = address === addressBefore.current && viewOfAddress(searchParams) !== 'graph';
    addressBefore.current = address;

    const typeParam = searchParams.get('type');
    const validTypes = ['concept', 'entity', 'decision', 'resource', 'procedure', 'preference', 'fact'];
    if (!onlyPage && typeParam && validTypes.includes(typeParam)) {
      setFilter(typeParam);
    }

    const viewParam = searchParams.get('view');
    const addressView = viewOfAddress(searchParams);
    if (addressView === 'graph') {
      setShowGraph(true);
      setViewMode('pages');
    } else {
      setShowGraph(false);
      setViewMode(addressView);
    }

    // Back from a page beside the map, after the map's scope was changed: the map stays as chosen, and the address
    // says so. Otherwise the address sets the scope.
    const held = scopeAfterBack.current;
    const landed = held !== null && !searchParams.get('slug') && !searchParams.get('id');
    if (landed) scopeAfterBack.current = null;
    if (held && landed && addressView === 'graph') {
      router.replace(`/knowledge?${withGraphScope(searchParams, held).toString()}`);
    } else if (!onlyPage) {
      const scope = scopeOfAddress(searchParams);
      if (scope.mode) setGraphMode(scope.mode);
      if (scope.spaceId) setGraphSpaceId(scope.spaceId);
      if (scope.includeOrg !== undefined) setGraphIncludeOrg(scope.includeOrg);
    }

    const slugParam = searchParams.get('slug');
    if (slugParam) {
      setSelectedSlug(slugParam);
      setInPanel(viewParam === 'graph');
    } else if (addressSlug.current) {
      // Back from a page the address had opened: the view under it shows again, and the page pressed on the map has
      // the focus again (unless the focus is already somewhere).
      const was = addressSlug.current;
      setSelectedSlug(null);
      setInPanel(false);
      pushedPanel.current = false;
      window.setTimeout(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        document.querySelector<SVGGElement>(`[data-graph-node="${CSS.escape(was)}"]`)?.focus();
      }, 0);
    }
    addressSlug.current = slugParam;
  }, [router, searchParams]);

  useEffect(() => {
    const handle = window.setTimeout(() => {
      setDebouncedSearchQuery(searchQuery.trim());
    }, 300);
    return () => window.clearTimeout(handle);
  }, [searchQuery]);

  // Fetch wiki pages list, once the Pages tab shows it.
  useEffect(() => {
    if (!pagesShown) return;
    fetchPages();
    return () => {
      pagesAbortRef.current?.abort();
    };
  }, [fetchPages, pagesShown]);
  /** After a change: a list is fetched again only while it is shown; its tab fetches it when it opens. */
  const refreshPages = () => {
    if (shown.current.pages) void fetchPages();
    if (shown.current.activity) void fetchActivity();
  };

  useEffect(() => {
    let cancelled = false;
    setSpacesLoading(true);
    setSpacesFailed(false);
    api.get('/api/spaces').then(async res => {
      if (!res.ok) {
        if (!cancelled) setSpacesFailed(true);
        return;
      }
      const data = await res.json();
      if (cancelled) return;
      const nextSpaces = (Array.isArray(data) ? data : [])
        .filter((s: any) => s && s.type !== 'dm' && s.type !== 'group_dm')
        .map((s: any) => ({ id: s.id, name: s.name, type: s.type }));
      setSpaces(nextSpaces);
      setGraphSpaceId(prev => (nextSpaces.some((s: { id: string }) => s.id === prev) ? prev : nextSpaces[0]?.id || ''));
    }).catch(() => {
      if (!cancelled) setSpacesFailed(true);
    }).finally(() => {
      if (!cancelled) setSpacesLoading(false);
    });
    return () => { cancelled = true; };
  }, [spacesReload]);

  const handleBackToKnowledge = useCallback(() => {
    setSelectedSlug(null);
    setDetailSnapshot(null);
    setEditing(false);
    setShowDeleteConfirm(false);
    setShowHistory(false);
    setSaveError(null);
    setDeleteError(null);
    if (searchParams.get('slug') || searchParams.get('id')) {
      // The list this page was opened from is there already: no second one is written.
      const steps = stepsBackToList(searchParams);
      if (steps > 0) {
        window.history.go(-steps);
        return;
      }
      const next = new URLSearchParams(searchParams.toString());
      next.delete('slug');
      next.delete('id');
      const qs = next.toString();
      router.replace(qs ? `/knowledge?${qs}` : '/knowledge');
    }
  }, [router, searchParams]);

  /** Opens a page beside the map, and writes it and the map's scope to the address: Back then closes it. */
  const showFromMap = useCallback((slug: string, how: 'key' | 'pointer') => {
    const next = withGraphScope(searchParams, graphScope.current);
    focusPanel.current = how === 'key';
    next.set('view', 'graph');
    next.set('slug', slug);
    // A page already open beside the map is swapped for this one in the same step; else this is a new step, which
    // Back undoes. Decided by what is open now, not by the address, which may still be catching up with a Back.
    const swapping = inPanel && selectedSlug !== null;
    setInPanel(true);
    setSelectedSlug(slug);
    if (swapping) {
      router.replace(`/knowledge?${next.toString()}`);
    } else {
      pushedPanel.current = true;
      router.push(`/knowledge?${next.toString()}`);
    }
  }, [router, searchParams, inPanel, selectedSlug]);
  const openFromMap = useCallback((slug: string, how: 'key' | 'pointer' = 'pointer') => {
    // The page that is open already is not left.
    if (slug === selectedSlug) showFromMap(slug, how);
    else leaveDraft(() => showFromMap(slug, how));
  }, [showFromMap, leaveDraft, selectedSlug]);

  /** The panel's own Back: as the browser's Back when the map opened it, else the address loses the page. */
  const closePanel = useCallback(() => {
    const slug = selectedSlug;
    setSelectedSlug(null);
    setInPanel(false);
    if (pushedPanel.current) {
      pushedPanel.current = false;
      router.back();
    } else {
      const next = withGraphScope(searchParams, graphScope.current);
      next.delete('slug');
      next.delete('id');
      next.set('view', 'graph');
      router.replace(`/knowledge?${next.toString()}`);
    }
    // The page that was pressed has the focus again.
    if (slug) window.setTimeout(() => document.querySelector<SVGGElement>(`[data-graph-node="${CSS.escape(slug)}"]`)?.focus(), 0);
  }, [router, searchParams, selectedSlug]);

  /**
   * Opens a page and writes it to the address, so that a copied link and a reload come back to it. Beside the map a
   * linked page takes the place in the panel; anywhere else the page is a step, which the browser's Back undoes.
   */
  const openPage = (slug: string) => {
    const next = new URLSearchParams(searchParams.toString());
    next.set('slug', slug);
    if (showGraph && inPanel) {
      router.replace(`/knowledge?${next.toString()}`);
      // The row pressed goes with the page it was on: the focus starts the new page.
      focusPanel.current = true;
    } else {
      if (!showGraph) next.set('view', viewMode);
      router.push(`/knowledge?${next.toString()}`);
    }
    setSelectedSlug(slug);
  };

  /**
   * A change of the map's scope is written to the address, so that Back and a page opened from the map keep it. With a
   * page the map opened beside it, the step under that page still holds the old scope: either Back lands there and is
   * set to this scope (scopeAfterBack).
   */
  const changeGraphScope = (patch: Partial<GraphScope>) => {
    const scope = { ...graphScope.current, ...patch };
    if (patch.mode !== undefined) setGraphMode(patch.mode);
    if (patch.spaceId !== undefined) setGraphSpaceId(patch.spaceId);
    if (patch.includeOrg !== undefined) setGraphIncludeOrg(patch.includeOrg);
    if (mapPanel && pushedPanel.current) scopeAfterBack.current = scope;
    router.replace(`/knowledge?${withGraphScope(searchParams, scope).toString()}`);
  };

  // A page opened by a key press: the focus goes to the panel's Back, so the page is the next thing the keyboard reaches.
  useEffect(() => {
    if (!mapPanel || isPhone || !focusPanel.current) return;
    focusPanel.current = false;
    document.querySelector<HTMLElement>('[data-map-panel] [data-panel-back]')?.focus();
  }, [mapPanel, isPhone, selectedSlug]);

  // Fetch page detail when selected
  useEffect(() => {
    setEditing(false);
    setLeaving(null);
    setShowDeleteConfirm(false);
    setShowHistory(false);
    setSaveError(null);
    setDeleteError(null);
    if (!selectedSlug) {
      setDetailSnapshot(null);
      return;
    }
    const request = loadWikiDetail<WikiPageDetail>({
      slug: selectedSlug,
      request: (slug, signal) => api.fetch(`/api/wiki/${encodeURIComponent(slug)}`, { method: 'GET', signal }),
      publish: (next) => {
        // Not theirs to read any more: what was copied from it goes too.
        if (next.status === 'not_found') dropCopyByHand();
        setDetailSnapshot(next);
      },
    });
    return request.dispose;
  }, [selectedSlug, detailReloadToken]);

  const startEditing = () => {
    if (!detail) return;
    const form = {
      title: detail.title,
      content: detail.content,
      summary: detail.summary || '',
      type: detail.type,
      confidence: detail.confidence,
      tags: (detail.tags ?? []).join(', '),
    };
    openedForm.current = form;
    setEditForm(form);
    setBaseVersion(detail.version);
    setConflict(null);
    setShowNewer(false);
    setEditing(true);
  };

  const cancelEditing = () => {
    setEditing(false);
    // The page under the draft is not the newest one: read it again.
    if (conflict !== null) setDetailReloadToken((n) => n + 1);
  };
  const cancelNow = useRef(cancelEditing);
  cancelNow.current = cancelEditing;

  // Escape does what Cancel does, wherever the focus is; a menu, a list or a dialog that is open takes it first. On a
  // phone the sheet over the map has its own.
  const sheetTakesEscape = mapPanel && isPhone;
  useEffect(() => {
    if (!editing || sheetTakesEscape) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey({ nativeEvent: event }) || event.repeat) return;
      if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      leaveDraft(() => cancelNow.current());
    };
    window.addEventListener('keydown', cancel);
    return () => window.removeEventListener('keydown', cancel);
  }, [editing, sheetTakesEscape, leaveDraft]);

  /** `base` is the version this save may replace: the one the draft started from, or a newer one the person was told of. */
  const saveEdit = async (base: number) => {
    if (!detail) return;
    const savedSlug = detail.slug;
    setSaving(true);
    setSaveError(null);
    // Whatever the answer, it is told beside the draft.
    setShowNewer(false);
    try {
      const parsedTags = editForm.tags
        .split(',')
        .map(t => t.trim())
        .filter(Boolean)
        .filter((t, i, arr) => arr.indexOf(t) === i);
      const res = await api.patch(`/api/wiki/${encodeURIComponent(detail.slug)}`, {
        title: editForm.title.trim(),
        content: editForm.content.trim(),
        summary: editForm.summary.trim() || null,
        type: editForm.type,
        confidence: editForm.confidence,
        tags: parsedTags,
        base_version: base,
      });
      const refused = res.status === 409 ? await res.json().catch(() => null) : null;
      if (refused?.code === 'PAGE_CHANGED' && typeof refused.current_version === 'number') {
        if (activeSlug.current === savedSlug) setConflict(refused.current_version);
      } else if (res.ok) {
        if (activeSlug.current !== savedSlug) return;
        setEditing(false);
        // A question that still stands was about words that are saved now.
        setLeaving(null);
        setConflict(null);
        refreshPages();
        // A new mention draws a new line.
        if (shown.current.graph) refreshGraph();
        // The edit is saved. If the page cannot be read again, the load says so and offers Try again.
        try {
          const detailRes = await api.get(`/api/wiki/${encodeURIComponent(detail.slug)}`);
          if (!detailRes.ok) throw new Error('reload');
          const payload = await detailRes.json();
          if (activeSlug.current === savedSlug) {
            setDetailSnapshot({ slug: savedSlug, status: 'ready', detail: payload });
          }
        } catch {
          if (activeSlug.current === savedSlug) setDetailReloadToken((n) => n + 1);
        }
      } else {
        const words = await refusalWords(res, 'Page could not be saved. Your edit is still open.');
        if (activeSlug.current === savedSlug) setSaveError(words);
      }
    } catch {
      if (activeSlug.current === savedSlug) setSaveError('Page could not be saved. Your edit is still open.');
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    // A saved content version invalidates the open list and selected old body.
    setSelectedVersion(null);
    if (!showHistory || !historyKey || !selectedSlug) {
      setHistorySnapshot(null);
      return;
    }
    const request = loadWikiHistory<any>({
      key: historyKey,
      slug: selectedSlug,
      request: (slug, signal) => api.fetch(`/api/wiki/${encodeURIComponent(slug)}/history`, { method: 'GET', signal }),
      publish: setHistorySnapshot,
    });
    return request.dispose;
  }, [selectedSlug, detail?.version, showHistory, sessionCacheScope, historyKey]);

  const fetchActivity = async () => {
    const request = ++activityRequest.current;
    setActivityLoading(true);
    setActivityError(false);
    try {
      const res = await api.get('/api/wiki/log?limit=30');
      const data = res.ok ? await res.json() : null;
      if (request !== activityRequest.current) return;
      if (data) setActivityLog(data.entries || []);
      else setActivityError(true);
    } catch {
      if (request === activityRequest.current) setActivityError(true);
    } finally {
      if (request === activityRequest.current) setActivityLoading(false);
    }
  };

  const fetchStats = async () => {
    setStatsLoading(true);
    setStatsError(false);
    try {
      const res = await api.get('/api/wiki/stats');
      if (res.ok) {
        setStats(await res.json());
      } else setStatsError(true);
    } catch {
      setStatsError(true);
    } finally {
      setStatsLoading(false);
    }
  };

  const fetchGraph = useCallback(async (mode: 'org' | 'space', spaceId: string, includeOrg: boolean) => {
    const request = ++graphRequest.current;
    const key = graphKeyOf({ mode, spaceId, includeOrg });
    if (mode === 'space' && !spaceId) {
      setGraphData({ key, nodes: [], edges: [], mode, scope_label: 'Channel', space_id: null, include_org: includeOrg });
      setGraphError(false);
      setGraphLoading(false);
      return;
    }
    setGraphLoading(true);
    setGraphError(false);
    try {
      const params = new URLSearchParams({ mode });
      if (mode === 'space') {
        params.set('space_id', spaceId);
        params.set('include_org', String(includeOrg));
      }
      const res = await api.get(`/api/wiki/graph?${params.toString()}`);
      if (!res.ok) {
        if (request === graphRequest.current) setGraphError(true);
        return;
      }
      const data = await res.json();
      if (request === graphRequest.current) setGraphData({ ...data, key });
    } catch {
      if (request === graphRequest.current) setGraphError(true);
    } finally {
      if (request === graphRequest.current) setGraphLoading(false);
    }
  }, []);
  /** The map of the scope chosen now (also after an await). */
  const refreshGraph = useCallback(() => {
    const { mode, spaceId, includeOrg } = graphScope.current;
    void fetchGraph(mode, spaceId, includeOrg);
  }, [fetchGraph]);

  // One fetch for each scope shown: a channel loading in the background does not fetch the company map again.
  useEffect(() => {
    if (!graphShown) return;
    refreshGraph();
  }, [refreshGraph, graphShown, graphKey]);

  const reverseDecision = async (entry: WikiPage, targetReversed: boolean) => {
    setReversingId(entry.id);
    setReverseError(null);
    try {
      const res = await api.patch(`/api/decisions/${entry.id}`, { is_reversed: targetReversed });
      if (res.ok) {
        // Update the page in local state so badge refreshes immediately (no full refetch needed)
        const data = await res.json();
        setPages(prev => prev.map(p => {
          if (p.id !== entry.id) return p;
          return {
            ...p,
            confidence: data.confidence ?? p.confidence,
            tags: data.tags ?? p.tags,
          };
        }));
      } else {
        const errData = await res.json().catch(() => ({}));
        setReverseError(errData.error || 'Failed to update decision. Please try again.');
      }
    } catch {
      setReverseError('Failed to update decision. Please try again.');
    } finally {
      setReversingId(null);
    }
  };

  const deletePage = async () => {
    if (!detail) return;
    // A late answer acts only on the page it was for: another page opened meanwhile stays open, with no error.
    const deletedSlug = detail.slug;
    const fromMap = mapPanel;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await api.delete(`/api/wiki/${encodeURIComponent(deletedSlug)}`);
      if (res.ok) {
        refreshPages();
        if (shown.current.graph) refreshGraph();
        if (activeSlug.current !== deletedSlug) return;
        if (fromMap) closePanel(); else handleBackToKnowledge();
      } else {
        const said = await refusalWords(res, NOT_DELETED);
        if (activeSlug.current === deletedSlug) setDeleteError(said);
      }
    } catch {
      if (activeSlug.current === deletedSlug) setDeleteError(NOT_DELETED);
    } finally {
      setDeleting(false);
    }
  };

  const fetchDoctor = async () => {
    setDoctorLoading(true);
    setDoctorError(false);
    try {
      const res = await api.get('/api/wiki/doctor');
      if (res.ok) {
        setDoctor(await res.json());
      } else setDoctorError(true);
    } catch {
      setDoctorError(true);
    } finally {
      setDoctorLoading(false);
    }
  };

  // A link can name a channel that is not there, or the list may not have come: then there is nothing to ask about.
  const askReady = !askLoading && askQuery.trim() !== '' && (askScope !== 'channel' || spaces.some(space => space.id === graphSpaceId));
  const askAbout = askScope === 'channel' ? `${graphSpaceId}|${graphIncludeOrg}` : 'company';
  useEffect(() => {
    askRequest.current += 1;
    setAskResult(null);
    setAskError(null);
    setAskLoading(false);
  }, [askAbout]);

  const askKnowledge = async () => {
    if (!askReady) return;
    const query = askQuery.trim();
    const request = ++askRequest.current;
    setAskLoading(true);
    setAskError(null);
    setAskResult(null);
    try {
      const body: Record<string, unknown> = {
        query,
        limit: 6,
        include_org: askScope === 'channel' ? graphIncludeOrg : true,
      };
      if (askScope === 'channel' && graphSpaceId) {
        body.space_id = graphSpaceId;
      }
      const res = await api.post('/api/wiki/ask', body);
      const data = await res.json().catch(() => null);
      if (request !== askRequest.current) return;
      if (!res.ok) {
        setAskError(data?.error || 'Could not ask knowledge.');
        return;
      }
      setAskResult(data);
    } catch (err) {
      if (request === askRequest.current) setAskError(err instanceof Error ? err.message : 'Could not ask knowledge.');
    } finally {
      if (request === askRequest.current) setAskLoading(false);
    }
  };

  const showKnowledgeView = (view: KnowledgeView) => {
    // A page open beside the map closes with it, in the same render: the whole page never shows in between.
    setSelectedSlug(null);
    setInPanel(false);
    pushedPanel.current = false;
    if (view === 'graph') {
      setShowGraph(true);
      setViewMode('pages');
    } else {
      setShowGraph(false);
      setViewMode(view);
    }
    // Each tab is a step in the history, so Back returns to the one before; a shared link opens the same view.
    const next = view === 'graph' ? withGraphScope(searchParams, graphScope.current) : new URLSearchParams(searchParams.toString());
    next.set('view', view);
    next.delete('slug');
    next.delete('id');
    router.push(`/knowledge?${next.toString()}`);
  };
  const openKnowledgeView = (view: KnowledgeView) => {
    if (view !== (showGraph ? 'graph' : viewMode)) leaveDraft(() => showKnowledgeView(view));
  };

  // The changes are read each time they are shown: a page may have been changed since.
  useEffect(() => {
    if (activityShown) void fetchActivity();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activityShown]);

  // Whichever way a view was opened, a tab or a link, it loads what it shows.
  useEffect(() => {
    if (showGraph) return;
    if (viewMode === 'stats' && !stats) void fetchStats();
    if (viewMode === 'doctor' && !doctor) void fetchDoctor();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, showGraph]);

  const rawDetailResourceUrl = getMetadataString(detail?.metadata, 'url');
  const detailResourceUrl = (() => {
    if (!rawDetailResourceUrl || !/^https?:\/\//i.test(rawDetailResourceUrl.trim())) return null;
    try {
      const parsed = new URL(rawDetailResourceUrl.trim());
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? rawDetailResourceUrl.trim() : null;
    } catch {
      return null;
    }
  })();

  // A filter or a search with nothing under it is not an empty wiki.
  const filtered = filter !== 'all' || scopeFilter !== 'all' || debouncedSearchQuery !== '';
  const clearFilters = () => {
    setFilter('all');
    setScopeFilter('all');
    setSearchQuery('');
    setDebouncedSearchQuery('');
    setPage(1);
  };

  /**
   * The lines of the page open beside the map, with the page at the other end and the reason for each. Only from a map
   * that loaded for the scope chosen now: while it loads or after it fails, no lines of an older map are offered.
   */
  const renderConnections = (slug: string) => {
    if (!graphData || graphData.key !== graphKey || graphLoading || graphError) return null;
    const nodes: Array<{ id: string; slug: string; title: string; type: string }> = graphData.nodes;
    const self = nodes.find(n => n.slug === slug);
    if (!self) return null;
    const byId = new Map(nodes.map(n => [n.id, n]));
    const rows = linesOf(graphData.edges, self.id).flatMap(({ edge, other }) => {
      const page = byId.get(other);
      return page ? [{ edge, page }] : [];
    });
    return (
      <div data-map-connections>
        <h3 className="deft-section-title mb-2 flex items-center gap-1.5" style={{ color: 'var(--on-surface)' }}>
          <Link2 size={14} aria-hidden="true" />
          On the map ({rows.length})
        </h3>
        {rows.length === 0 ? (
          <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>No lines to other pages on this map yet.</p>
        ) : (
          <ul className="deft-soft-card overflow-hidden divide-y divide-[var(--ghost-border)]">
            {rows.map(({ edge, page }) => (
              <li key={page.id}>
                <button type="button" onClick={() => openPage(page.slug)}
                  className="flex w-full min-h-11 flex-col items-start justify-center gap-0.5 px-3 py-2 text-left hover:bg-[var(--bg-hover)] focus-visible:[outline-offset:-2px]">
                  <span className="flex min-w-0 items-center gap-2">
                    <WikiTypeTag type={page.type} />
                    <span className="min-w-0 text-[13px] font-medium [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{page.title}</span>
                  </span>
                  <span className="text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>{reasonOf(edge)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  };

  const renderDetail = (panel: boolean) => (
      <div className={panel ? 'flex min-h-0 flex-1 flex-col overflow-hidden p-3 md:p-4' : 'flex flex-col h-full p-4 md:p-6 overflow-hidden'}>
        {/* Back button + actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4 flex-shrink-0">
          <button type="button" onClick={() => leaveDraft(panel ? closePanel : handleBackToKnowledge)} data-panel-back={panel ? '' : undefined} className="deft-btn deft-btn-ghost deft-btn-sm">
            <ArrowLeft size={14} aria-hidden="true" />
            {panel ? 'Back to map' : 'Back to Knowledge'}
          </button>
          {detail && !editing && canWriteMemoryScope(user?.role, detail.scope) && (
            <div className="flex items-center gap-2">
              <button type="button" onClick={startEditing} className="deft-btn deft-btn-secondary deft-btn-sm">
                <Pencil size={12} aria-hidden="true" /> Edit
              </button>
              <button type="button" onClick={() => { setDeleteError(null); setShowDeleteConfirm(true); }} className="deft-btn deft-btn-secondary deft-btn-sm" style={{ color: 'var(--danger)' }}>
                <Trash2 size={12} aria-hidden="true" /> Delete
              </button>
            </div>
          )}
          {editing && (
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => leaveDraft(cancelEditing)} className="deft-btn deft-btn-secondary deft-btn-sm">
                <X size={12} aria-hidden="true" /> Cancel
              </button>
              <button type="button" onClick={() => void saveEdit(baseVersion)} disabled={saving} aria-busy={saving} className="deft-btn deft-btn-primary deft-btn-sm">
                {saving ? <Loader2 size={12} className="animate-spin" aria-label="Saving" /> : <><Check size={12} aria-hidden="true" /> Save</>}
              </button>
            </div>
          )}
        </div>

        {leaving && (
          <ConfirmDialog title="Discard what you wrote?" message="Your changes to this page have not been saved." confirmLabel="Discard" cancelLabel="Keep writing" danger
            onConfirm={() => { setLeaving(null); letLeave(); setEditing(false); leaving(); }} onCancel={() => setLeaving(null)} />
        )}

        {/* Delete confirmation */}
        {showDeleteConfirm && detail && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] p-3" style={{ background: 'var(--danger-subtle)' }}>
            <span className="text-[13px] [overflow-wrap:anywhere]" style={{ color: 'var(--danger)' }}>
              Delete &ldquo;{detail?.title}&rdquo;? This can&apos;t be undone.
            </span>
            <div className="flex gap-2">
              <button type="button" onClick={() => setShowDeleteConfirm(false)} className="deft-btn deft-btn-secondary deft-btn-sm">
                Cancel
              </button>
              <button type="button" onClick={deletePage} disabled={deleting} aria-busy={deleting} className="deft-btn deft-btn-danger deft-btn-sm">
                {deleting ? 'Deleting...' : 'Delete'}
              </button>
            </div>
            {deleteError && <p role="alert" className="basis-full text-[13px]" style={{ color: 'var(--danger)' }}>{deleteError}</p>}
          </div>
        )}

        {editing && detail && conflict !== null && (
          <div className="mb-4 flex-shrink-0">
            <Callout tone="warn" urgent>
              <p>
                Someone else saved this page while you were editing. Your text is still here, but it is not saved yet.
                If you save yours anyway, their text stays in Version History.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" onClick={() => setShowNewer(true)} className="deft-btn deft-btn-secondary deft-btn-sm">See the new version</button>
                <button type="button" onClick={() => void saveEdit(conflict)} disabled={saving} aria-busy={saving} className="deft-btn deft-btn-secondary deft-btn-sm">Save mine anyway</button>
              </div>
            </Callout>
            {showNewer && (
              <NewerVersionDialog slug={detail.slug} saving={saving} onLoaded={setConflict}
                onClose={() => setShowNewer(false)} onSaveMine={() => void saveEdit(conflict)} />
            )}
          </div>
        )}

        {detailStatus === 'not_found' ? (
          <WikiDetailStateCard status="not_found" onBack={panel ? closePanel : handleBackToKnowledge} />
        ) : detailStatus === 'error' ? (
          <WikiDetailStateCard
            status="error"
            onBack={panel ? closePanel : handleBackToKnowledge}
            onRetry={() => setDetailReloadToken((n) => n + 1)}
          />
        ) : detailStatus === 'loading' || !detail ? (
          <div className="flex items-center justify-center py-12" role="status" aria-label="Loading page">
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--outline)' }} />
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-[40rem] space-y-4 px-px pb-1">
              {/* Page header */}
              <div>
                {editing ? (
                  <>
                    {/* Edit: type selector */}
                    <div className="mb-2 flex flex-wrap gap-1.5" role="group" aria-label="Type">
                      {WIKI_TYPES.map(t => (
                        <button key={t} type="button" aria-pressed={editForm.type === t} onClick={() => setEditForm(f => ({ ...f, type: t }))} className="deft-chip">
                          {WIKI_TYPE_VISUALS[t].label}
                        </button>
                      ))}
                    </div>
                    {/* Edit: title */}
                    <input value={editForm.title} onChange={e => setEditForm(f => ({ ...f, title: e.target.value }))} aria-label="Page title"
                      className="deft-doc-title w-full mb-1 rounded-[var(--radius-md)] border border-[var(--input-border)] bg-[var(--input-bg)] px-3 py-1 text-[var(--on-surface)] outline-none" />
                    {/* Edit: summary */}
                    <input value={editForm.summary} onChange={e => setEditForm(f => ({ ...f, summary: e.target.value }))}
                      placeholder="Summary (optional)..." aria-label="Summary"
                      className="deft-input mt-1" />
                    {/* Edit: confidence */}
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <span className="deft-label deft-num">
                        Confidence: {Math.round(editForm.confidence * 100)}%
                      </span>
                      <input type="range" min="0" max="100" value={Math.round(editForm.confidence * 100)} aria-label="Confidence"
                        onChange={e => setEditForm(f => ({ ...f, confidence: parseInt(e.target.value) / 100 }))}
                        className={`min-w-40 flex-1 accent-[var(--accent-fill)] ${TOUCH_SLIDER}`} />
                    </div>
                    {/* Edit: tags */}
                    <div className="mt-2">
                      <label className="deft-label mb-1 block">
                        Tags (comma-separated)
                      </label>
                      <input value={editForm.tags} onChange={e => setEditForm(f => ({ ...f, tags: e.target.value }))}
                        placeholder="e.g. security, workflow, audit" aria-label="Tags"
                        className="deft-input" />
                    </div>
                  </>
                ) : (
                  <>
                    {/* Beside the map the page is part of Knowledge, under its heading: a second-level heading, the same look. */}
                    {panel ? (
                      <h2 className="deft-doc-title mb-1 text-[var(--on-surface)] [overflow-wrap:anywhere]">{detail.title}</h2>
                    ) : (
                      <h1 className="deft-doc-title mb-1 text-[var(--on-surface)] [overflow-wrap:anywhere]">
                        {detail.title}
                      </h1>
                    )}
                    <div data-wiki-meta className="deft-label deft-num flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="inline-flex items-center gap-1.5"><WikiTypeTile type={detail.type} size={18} />{wikiTypeVisual(detail.type).label}</span>
                      {detail.type === 'decision' && <DecisionState reversed={isDecisionReversed(detail)} />}
                      <MemoryRouteBadge page={detail} />
                      <span>v{detail.version}</span>
                      <ConfidenceMark value={detail.confidence} />
                      {detail.tags?.map(tag => (
                        <span key={tag} className="deft-chip !whitespace-normal [overflow-wrap:anywhere]">{tag}</span>
                      ))}
                      <span>Updated {formatRelative(detail.updated_at)}</span>
                      {getMemoryProvenanceLabels(detail).length > 0 && <span>{getMemoryProvenanceLabels(detail).join(' / ')}</span>}
                    </div>
                    {detail.summary && (
                      <p className="mt-3 text-[14px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>{detail.summary}</p>
                    )}
                    {detailResourceUrl && (
                      <a href={detailResourceUrl} target="_blank" rel="noopener noreferrer"
                        className={`mt-2 inline-flex max-w-full items-center gap-1.5 break-all text-[13px] hover:underline ${TOUCH_LINK}`}
                        style={{ color: 'var(--primary)' }}>
                        <LinkIcon size={12} className="shrink-0" aria-hidden="true" />
                        {detailResourceUrl.replace(/^https?:\/\/(www\.)?/, '').slice(0, 80)}
                        <ArrowUpRight size={11} className="shrink-0" aria-hidden="true" />
                      </a>
                    )}
                  </>
                )}
              </div>

              {/* Content */}
              {saveError && <p role="alert" className="text-[13px]" style={{ color: 'var(--error)' }}>{saveError}</p>}
              <div data-wiki-body>
                {editing ? (
                  <NativeMentionTextarea value={editForm.content} onChange={e => setEditForm(f => ({ ...f, content: e.target.value }))}
                    rows={12} aria-label="Content"
                    className="deft-input resize-y !text-[16px] !leading-[26px]" />
                ) : (
                  <div className={PAGE_BODY} style={{ color: 'var(--on-surface)' }}>
                    <NativeMentionMarkdown content={detail.content} />
                  </div>
                )}
              </div>

              {/* Beside the map: every line of this page and why it is drawn, a row each, reached without a mouse. */}
              {!editing && panel && renderConnections(detail.slug)}

              {/* Linked Pages */}
              {!editing && <NativeMentionBacklinks kind="wiki_page" id={detail.id} />}
              {!editing && detail.linked_pages.length > 0 && (
                <div>
                  <h3 className="deft-section-title mb-2 flex items-center gap-1.5" style={{ color: 'var(--on-surface)' }}>
                    <Link2 size={14} aria-hidden="true" />
                    Linked Pages ({detail.linked_pages.length})
                  </h3>
                  <div className="deft-soft-card overflow-hidden divide-y divide-[var(--ghost-border)]">
                    {detail.linked_pages.map(lp => (
                      <button key={lp.slug} type="button" onClick={() => openPage(lp.slug)}
                        className={`flex w-full min-h-10 items-center gap-2 px-3 py-2 text-left hover:bg-[var(--bg-hover)] focus-visible:[outline-offset:-2px] ${TOUCH_LINK}`}>
                        <WikiTypeTag type={lp.type} />
                        <span className="min-w-0 text-[13px] font-medium [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{lp.title}</span>
                        {lp.summary && (
                          <span className="min-w-0 flex-1 truncate text-[12px]" style={{ color: 'var(--outline)' }}>{lp.summary}</span>
                        )}
                        <ArrowUpRight size={12} className="ml-auto shrink-0" style={{ color: 'var(--outline)' }} aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Backlinks */}
              {!editing && detail.backlinks.length > 0 && (
                <div>
                  <h3 className="deft-section-title mb-2 flex items-center gap-1.5" style={{ color: 'var(--on-surface)' }}>
                    <ArrowLeft size={14} aria-hidden="true" />
                    Referenced By ({detail.backlinks.length})
                  </h3>
                  <div className="deft-soft-card overflow-hidden divide-y divide-[var(--ghost-border)]">
                    {detail.backlinks.map(bl => (
                      <button key={bl.slug} type="button" onClick={() => openPage(bl.slug)}
                        className={`flex w-full min-h-10 items-center gap-2 px-3 py-2 text-left hover:bg-[var(--bg-hover)] focus-visible:[outline-offset:-2px] ${TOUCH_LINK}`}>
                        <WikiTypeTag type={bl.type} />
                        <span className="min-w-0 text-[13px] font-medium [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{bl.title}</span>
                        <ArrowUpRight size={12} className="ml-auto shrink-0" style={{ color: 'var(--outline)' }} aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Citations / Sources */}
              {!editing && detail.citations.length > 0 && (
                <div>
                  <h3 className="deft-section-title mb-2" style={{ color: 'var(--on-surface)' }}>
                    Sources ({detail.citations.length})
                  </h3>
                  <div className="deft-soft-card divide-y divide-[var(--ghost-border)]">
                    {detail.citations.map(cit => (
                      <div key={cit.id} className="px-3 py-2 text-[12px]">
                        {cit.source_type === 'app_integration' ? (
                          <span className="max-[720px]:[&_a]:min-h-11 pointer-coarse:[&_a]:min-h-11">
                            <AppIntegrationKnowledgeCitation source_url={cit.source_url} source_label={cit.source_label} />
                          </span>
                        ) : cit.source_type === 'email' && cit.source_url ? (
                          <a href={cit.source_url} className={`inline-flex items-center gap-1 font-medium hover:underline ${TOUCH_LINK}`}
                            style={{ color: 'var(--primary)' }} title="Opening the original email requires mailbox access">
                            Source email <ArrowUpRight size={10} aria-hidden="true" />
                          </a>
                        ) : cit.source_type === 'message' && cit.source_space_id ? (
                          <a href={`/chat?space=${cit.source_space_id}&message=${cit.source_id}`}
                            className={`inline-flex items-center gap-1 font-medium hover:underline ${TOUCH_LINK}`}
                            style={{ color: 'var(--primary)' }}>
                            Chat message <ArrowUpRight size={10} aria-hidden="true" />
                          </a>
                        ) : (
                          <span className="font-medium" style={{ color: 'var(--on-surface-variant)' }}>
                            {cit.source_type === 'message' ? 'Chat message' : cit.source_type === 'email' ? 'Email · original requires mailbox access' : cit.source_type}
                          </span>
                        )}
                        {cit.excerpt && (
                          <p className="mt-0.5 line-clamp-2" style={{ color: 'var(--outline)' }}>
                            &ldquo;{cit.excerpt}&rdquo;
                          </p>
                        )}
                        <span style={{ color: 'var(--outline)' }}> &middot; {formatRelative(cit.created_at)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Version History */}
              {!editing && detail.version > 1 && (
                <div>
                  <button type="button" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)} className="deft-btn deft-btn-ghost deft-btn-sm mb-2">
                    <History size={14} aria-hidden="true" />
                    Version History ({detail.version} versions)
                  </button>
                  {showHistory && (
                    <div className="deft-soft-card space-y-1 p-2">
                      {historyLoading ? (
                        <Loader2 size={14} className="m-2 animate-spin" style={{ color: 'var(--outline)' }} aria-label="Loading version history" />
                      ) : historyError ? (
                        <p className="p-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Version history could not be loaded. Close and reopen to retry.</p>
                      ) : historyVersions.length === 0 ? (
                        <p className="p-2 text-[12px]" style={{ color: 'var(--outline)' }}>No previous versions</p>
                      ) : (
                        historyVersions.map(v => (
                          <button key={v.id} type="button"
                            onClick={() => setSelectedVersion(selectedVersion?.id === v.id ? null : v)}
                            aria-pressed={selectedVersion?.id === v.id}
                            data-selected={selectedVersion?.id === v.id ? 'true' : undefined}
                            className="deft-list-row block w-full text-left !text-[12px]">
                            <span className="deft-num font-medium">v{v.version}</span>
                            <span className="[overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}> &middot; {v.title} &middot; {formatRelative(v.created_at)}</span>
                          </button>
                        ))
                      )}
                      {historyCurrent && !historyLoading && !historyError && selectedVersion && (
                        <div className="rounded-[var(--radius-md)] p-3" style={{ background: 'var(--surface-container-low)' }}>
                          <div className="deft-label deft-num mb-1">
                            v{selectedVersion.version} content:
                          </div>
                          <div className="whitespace-pre-wrap text-[13px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
                            {selectedVersion.content}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
  );
  if (pageOpen && !mapPanel) return renderDetail(false);

  const activeView: KnowledgeView = showGraph ? 'graph' : viewMode;
  const spinner = (label: string) => (
    <div className="flex items-center justify-center py-12" role="status" aria-label={label}>
      <Loader2 size={20} className="animate-spin" style={{ color: 'var(--outline)' }} />
    </div>
  );
  const loadFailed = (message: string, retry: () => void) => (
    <Callout tone="error" action={<button type="button" onClick={retry} className="deft-btn deft-btn-secondary deft-btn-sm"><RefreshCw size={12} aria-hidden="true" /> Retry</button>}>
      {message}
    </Callout>
  );

  const channelsFailed = (
    <div className="w-full">{loadFailed('Channels could not be loaded.', () => setSpacesReload((n) => n + 1))}</div>
  );
  const nothing = (title: string, next: string) => (
    <div className="flex flex-1 flex-col items-center justify-center gap-1 px-4 py-10 text-center">
      <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{title}</p>
      <p className="text-[12px]" style={{ color: 'var(--outline)' }}>{next}</p>
    </div>
  );

  // List view. On a phone the whole page scrolls, so what stands above the list goes with it.
  return (
    <div className="flex flex-col h-full overflow-y-auto md:overflow-hidden">
      <PageHeader
        title="Knowledge"
        note={<>What your workspace knows<span className="max-md:hidden">: decisions, facts and how things are done</span>.</>}
        actions={
          <>
            <button type="button" onClick={openCreate} className="deft-btn deft-btn-primary">
              <Plus size={14} aria-hidden="true" /> New
            </button>
            <OverflowMenu
              items={[
                {
                  label: exporting ? 'Exporting…' : 'Export',
                  disabled: exporting,
                  onClick: async () => { await exportDownloadRef.current?.(); },
                },
              ]}
            />
          </>
        }
        tabs={
          <div className="flex flex-col items-start gap-2">
            {exportError && <p role="alert" className="text-[13px]" style={{ color: 'var(--error)' }}>{exportError}</p>}
            <SegmentedTabs label="Knowledge views" items={VIEWS} value={activeView} onChange={openKnowledgeView} panelId="knowledge-view" className="max-w-full max-sm:[&_.deft-tab]:px-2.5" />
            {activeView === 'pages' && (
              <div className="w-full">
                <WikiFilters
                  search={searchQuery}
                  onSearch={val => {
                    // Auto-clear type filter when starting a search so results span all types
                    if (val && !searchQuery) setFilter('all');
                    setSearchQuery(val);
                    setPage(1);
                  }}
                  type={filter}
                  onType={value => { setFilter(value); setPage(1); }}
                  scope={scopeFilter}
                  onScope={value => { setScopeFilter(value); setPage(1); }}
                />
              </div>
            )}
          </div>
        }
      />

      {/* Entries */}
      <div id="knowledge-view" role="tabpanel" aria-labelledby={segmentedTabId('knowledge-view', activeView)}
        className={`flex flex-col px-4 pb-4 md:min-h-0 md:flex-1 md:overflow-hidden md:pb-6 ${showGraph ? 'min-h-[480px] flex-1 max-md:shrink-0 max-md:basis-auto' : 'shrink-0'}`}>
      {/* Graph View — interactive force-directed graph */}
      {showGraph && (
        // The map, and a page opened from it beside it. Where the map would be left under 640 px wide, the page lies
        // over the map instead of squeezing it. On a phone the map grows with what it holds, and the page scrolls.
        <div ref={mapArea} className="@container relative flex flex-1 gap-3 md:min-h-0 max-md:shrink-0 max-md:basis-auto"
          onKeyDown={e => {
            // Escape closes the page beside the map, unless it is being edited or a choice is waiting.
            if (e.key !== 'Escape' || e.defaultPrevented || !mapPanel || isPhone) return;
            if (editing || showDeleteConfirm || saving || deleting) return;
            e.preventDefault();
            closePanel();
          }}>
        <div data-graph-card inert={mapPanel && !isPhone && panelOver ? true : undefined}
          className="deft-soft-card flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-[var(--ghost-border)] px-3 py-2">
            <div className="flex items-center gap-1.5" role="group" aria-label="Graph of">
              <button type="button" aria-pressed={graphMode === 'org'} data-active={graphMode === 'org'} onClick={() => changeGraphScope({ mode: 'org' })} className="deft-pill">
                Company
              </button>
              <button type="button" aria-pressed={graphMode === 'space'} data-active={graphMode === 'space'} onClick={() => changeGraphScope({ mode: 'space' })} className="deft-pill">
                Channel
              </button>
            </div>
            {graphMode === 'space' && !spacesFailed && (
              <>
                <select
                  aria-label="Channel for the graph"
                  value={graphSpaceId}
                  onChange={e => changeGraphScope({ spaceId: e.target.value })}
                  disabled={spacesLoading || spaces.length === 0}
                  className="deft-input !w-auto max-w-[200px]"
                >
                  {spaces.length === 0 ? (
                    <option value="">{spacesLoading ? 'Loading channels...' : 'No channels'}</option>
                  ) : spaces.map(space => (
                    <option key={space.id} value={space.id}>{space.name}</option>
                  ))}
                </select>
                <button type="button" aria-pressed={graphIncludeOrg} data-active={graphIncludeOrg} onClick={() => changeGraphScope({ includeOrg: !graphIncludeOrg })} className="deft-pill"
                  title={INCLUDE_COMPANY_MEMORY_HINT} aria-describedby="graph-company-memory-hint">
                  Include company memory
                </button>
                {/* What the toggle adds (Q23): its description; on, the scope line beside it says the same on screen. */}
                <span id="graph-company-memory-hint" className="sr-only">{INCLUDE_COMPANY_MEMORY_HINT}</span>
              </>
            )}
            <span className="deft-label">
              {getGraphScopeHint(graphMode, graphIncludeOrg)}
            </span>
            {!graphLoading && !graphError && graphData && graphData.nodes.length > 0 && (
              <span className="deft-label deft-num">
                {graphData.scope_label || (graphMode === 'space' ? 'Channel' : 'Company')} &middot; {graphCountWords(graphData.nodes.length, graphData.total, graphData.edges.length)}
              </span>
            )}
            <button type="button" onClick={() => fetchGraph(graphMode, graphSpaceId, graphIncludeOrg)} className="deft-btn deft-btn-ghost deft-btn-sm ml-auto">
              <RefreshCw size={12} aria-hidden="true" /> Refresh
            </button>
          </div>
          {(() => {
            // Q23: on, and nothing from outside the channel came, say so: the press was not ignored.
            const note = companyMemoryNote({
              mode: graphMode, includeOrg: graphIncludeOrg, spaceId: graphSpaceId,
              // Only the graph read for this channel and this toggle: just after a press the old one is still held (round 3, point 6).
              nodes: !graphLoading && !graphError && graphData?.space_id === graphSpaceId && graphData.include_org === graphIncludeOrg ? graphData.nodes : null,
              channelName: spaces.find((space) => space.id === graphSpaceId)?.name,
            });
            return note && <p role="status" data-graph-company-note className="deft-label m-0 border-b border-[var(--ghost-border)] px-3 py-1.5">{note}</p>;
          })()}
          {graphMode === 'space' && spacesFailed ? (
            <div className="p-3">{channelsFailed}</div>
          ) : graphLoading || (!graphData && !graphError) || (graphMode === 'space' && spacesLoading) ? (
            <div className="flex-1">{spinner('Loading graph')}</div>
          ) : graphError ? (
            <div className="p-3">{loadFailed('The graph could not be loaded.', () => void fetchGraph(graphMode, graphSpaceId, graphIncludeOrg))}</div>
          ) : !graphData || graphData.nodes.length === 0 ? (
            graphMode === 'space'
              ? nothing('No channel graph data yet', 'Choose Company, or add knowledge in this channel.')
              : nothing('No graph data', 'Pages that link to each other draw it. Add pages on the Pages tab.')
          ) : (
            // On a phone the map's body is never shorter than it needs (a 200 px drawing, the readout and the legend),
            // for instance under the company-memory note: the card grows and the page scrolls (the drawing takes its own
            // touches and wheel, so a swipe outside it moves the page). It still fills a tall phone; wider screens are unchanged.
            <div className="flex flex-1 flex-col md:min-h-0 max-md:shrink-0 max-md:basis-auto">
              {graphData.edges.length === 0 && <GraphNoLines mentions={mentionsOn} />}
              <Suspense fallback={spinner('Loading graph')}>
                <KnowledgeGraph
                  nodes={graphData.nodes}
                  edges={graphData.edges}
                  onNodeClick={openFromMap}
                  selectedSlug={mapPanel ? selectedSlug : null}
                />
              </Suspense>
            </div>
          )}
        </div>
        {mapPanel && !isPhone && (
          <aside data-map-panel aria-label="Page beside the map"
            className="deft-soft-card flex w-[400px] max-w-full shrink-0 flex-col overflow-hidden @max-[1052px]:absolute @max-[1052px]:inset-y-0 @max-[1052px]:right-0 @max-[1052px]:z-10 @max-[1052px]:shadow-lg">
            {renderDetail(true)}
          </aside>
        )}
        </div>
      )}
      {mapPanel && isPhone && (
        <AppBottomSheet open onClose={() => leaveDraft(closePanel)} title={detail?.title ?? 'Page'} titleHidden>
          <div data-map-panel className="flex max-h-[72vh] min-h-[40vh] min-w-0 flex-col">{renderDetail(true)}</div>
        </AppBottomSheet>
      )}

      {/* Activity View */}
      {viewMode === 'activity' && !showGraph && (
        <div className="-mx-px px-px pb-1 md:flex-1 md:overflow-y-auto">
          {activityLoading && activityLog.length === 0 ? (
            spinner('Loading activity')
          ) : activityError ? (
            loadFailed('Activity could not be loaded.', () => void fetchActivity())
          ) : activityLog.length === 0 ? (
            nothing('No activity yet', 'Changes to pages show here. Add a page with New.')
          ) : (
            <div className="deft-soft-card divide-y divide-[var(--ghost-border)]">
              {activityLog.map(entry => {
                const pair = entry.operation === 'create' ? 'done' : entry.operation === 'contradiction' ? 'blocked' : 'neutral';
                const details = formatActivityDetails(entry.operation, entry.details);
                return (
                  <div key={entry.id} className="px-3 py-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="deft-chip" style={{ background: `var(--status-${pair}-bg)`, color: `var(--status-${pair}-fg)`, borderColor: 'transparent' }}>
                        {entry.operation === 'create' ? <Plus size={12} aria-hidden="true" />
                          : entry.operation === 'contradiction' ? <AlertTriangle size={12} aria-hidden="true" />
                          : entry.operation === 'reverse' ? <RotateCcw size={12} aria-hidden="true" />
                          : <History size={12} aria-hidden="true" />}
                        {entry.operation}
                      </span>
                      {entry.page_title && (
                        <button type="button" onClick={() => openPage(entry.page_slug)}
                          className={`inline-flex min-w-0 items-center text-left text-[13px] font-medium hover:underline [overflow-wrap:anywhere] ${TOUCH_LINK}`}
                          style={{ color: 'var(--primary)' }}>
                          {entry.page_title}
                        </button>
                      )}
                      <span className="deft-label deft-num ml-auto [overflow-wrap:anywhere]">
                        {activityBy(entry)} &middot; {formatRelative(entry.created_at)}
                      </span>
                    </div>
                    {details && (
                      <p className="mt-1 text-[12px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
                        {details}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Stats View */}
      {viewMode === 'stats' && !showGraph && (
        <div className="-mx-px space-y-4 px-px pb-1 md:flex-1 md:overflow-y-auto">
          {statsError ? (
            loadFailed('Stats could not be loaded.', () => void fetchStats())
          ) : statsLoading || !stats ? (
            spinner('Loading stats')
          ) : (
            <>
              {/* Overview cards */}
              <div className="grid grid-cols-3 gap-3">
                {[
                  { label: 'Total Pages', value: stats.total },
                  { label: 'Total Links', value: stats.total_links },
                  { label: 'High Confidence', value: stats.by_confidence?.high || 0 },
                ].map(card => (
                  <div key={card.label} className="deft-soft-card p-3 text-center">
                    <div className="deft-num text-[16px] font-semibold" style={{ color: 'var(--on-surface)' }}>{card.value}</div>
                    <div className="deft-label">{card.label}</div>
                  </div>
                ))}
              </div>

              {/* By type */}
              <div className="deft-soft-card p-3">
                <h3 className="deft-section-title mb-2" style={{ color: 'var(--on-surface)' }}>Pages by Type</h3>
                <div className="space-y-1.5">
                  {Object.entries(stats.by_type || {}).map(([type, count]) => (
                    <div key={type} className="flex items-center gap-2">
                      <span className="w-28 shrink-0"><WikiTypeTag type={type} /></span>
                      <div className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--surface-container-high)]">
                        <div className="h-full rounded-full" style={{ width: `${Math.min(100, ((count as number) / Math.max(stats.total, 1)) * 100)}%`, background: wikiTypeVisual(type).fg }} />
                      </div>
                      <span className="deft-num w-8 text-right text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{count as number}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Confidence distribution */}
              <div className="deft-soft-card p-3">
                <h3 className="deft-section-title mb-2" style={{ color: 'var(--on-surface)' }}>Confidence distribution</h3>
                <div className="flex gap-3">
                  {[
                    { band: 'high', label: 'High (80% and up)', pair: 'done' },
                    { band: 'medium', label: 'Medium (50–79%)', pair: 'review' },
                    { band: 'low', label: 'Low (under 50%)', pair: 'blocked' },
                  ].map(b => (
                    <div key={b.band} className="flex-1 rounded-[var(--radius-md)] p-2 text-center" style={{ background: `var(--status-${b.pair}-bg)`, color: `var(--status-${b.pair}-fg)` }}>
                      <div className="deft-num text-[16px] font-semibold">{stats.by_confidence?.[b.band] || 0}</div>
                      <div className="text-[11px]">{b.label}</div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Needs review */}
              {stats.needs_review?.length > 0 && (
                <div className="deft-soft-card p-3">
                  <h3 className="deft-section-title mb-2 flex items-center gap-1.5" style={{ color: 'var(--status-blocked-fg)' }}>
                    <AlertTriangle size={14} aria-hidden="true" /> Needs Review
                  </h3>
                  <div className="space-y-1">
                    {stats.needs_review.map((p: any) => (
                      <button key={p.id} type="button" onClick={() => openPage(p.slug)}
                        className="deft-list-row block w-full text-left !text-[13px] [overflow-wrap:anywhere]">
                        {p.title} — {Math.round(p.confidence * 100)}% confidence
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Recent operations */}
              {Object.keys(stats.recent_ops || {}).length > 0 && (
                <div className="deft-soft-card p-3">
                  <h3 className="deft-section-title mb-2" style={{ color: 'var(--on-surface)' }}>Last 7 Days</h3>
                  <div className="flex flex-wrap gap-2">
                    {Object.entries(stats.recent_ops).map(([op, count]) => (
                      <span key={op} className="deft-chip deft-num">
                        {op}: {count as number}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Doctor View */}
      {viewMode === 'doctor' && !showGraph && (
        <div className="-mx-px space-y-4 px-px pb-1 md:flex-1 md:overflow-y-auto">
          {doctorError ? (
            loadFailed('The health check could not be loaded.', () => void fetchDoctor())
          ) : doctorLoading || !doctor ? (
            spinner('Loading health check')
          ) : (
            <>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                {[
                  { key: 'low_confidence', label: 'Low confidence', color: 'var(--status-blocked-fg)' },
                  { key: 'stale', label: 'Stale', color: 'var(--status-review-fg)' },
                  { key: 'orphaned', label: 'Orphaned', color: 'var(--on-surface)' },
                  { key: 'contradictions', label: 'Contradictions', color: 'var(--status-blocked-fg)' },
                ].map(item => (
                  <div key={item.key} className="deft-soft-card p-3">
                    <div data-doctor-total className="deft-num text-[16px] font-semibold" style={{ color: doctor.summary?.[item.key] ? item.color : 'var(--on-surface)' }}>{doctor.summary?.[item.key] ?? 0}</div>
                    <div className="deft-label">{item.label}</div>
                  </div>
                ))}
              </div>

              {[
                { key: 'low_confidence', label: 'Low confidence pages', hint: 'Review source evidence or confidence before agents rely on these.' },
                { key: 'stale', label: 'Stale pages', hint: 'These have not changed in 90+ days; confirm they still match reality.' },
                { key: 'orphaned', label: 'Orphaned pages', hint: 'These have no links or citations, so they are harder for people to trust.' },
              ].map(section => {
                const rows = doctor.issues?.[section.key] ?? [];
                return (
                  <div key={section.key} className="deft-soft-card p-3">
                    <div className="mb-1 flex items-center justify-between gap-3">
                      <h3 className="deft-section-title" style={{ color: 'var(--on-surface)' }}>{section.label}</h3>
                      <span className="deft-count">{rows.length}</span>
                    </div>
                    <p className="mb-2 text-[12px]" style={{ color: 'var(--outline)' }}>{section.hint}</p>
                    {rows.length === 0 ? (
                      <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>No issues found.</p>
                    ) : (
                      <div className="space-y-1">
                        {rows.map((row: any) => (
                          <button key={row.id} type="button" onClick={() => openPage(row.slug)}
                            className="deft-list-row block w-full text-left [overflow-wrap:anywhere]">
                            <span className="text-[13px] font-medium">{row.title}</span>{' '}
                            <span className="deft-num ml-2 text-[11px]" style={{ color: 'var(--outline)' }}>
                              {row.type} / {row.scope} / {Math.round((row.confidence ?? 0) * 100)}%
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}

              <div className="deft-soft-card p-3">
                <h3 className="deft-section-title mb-1" style={{ color: 'var(--on-surface)' }}>Contradictions</h3>
                <p className="mb-2 text-[12px]" style={{ color: 'var(--outline)' }}>
                  These are lint findings only. Deft shows them for review; it does not rewrite memory automatically.
                </p>
                {(doctor.issues?.contradictions ?? []).length === 0 ? (
                  <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>No visible contradictions found.</p>
                ) : (
                  <div className="space-y-1">
                    {doctor.issues.contradictions.map((row: any) => {
                      const about = (
                        <>
                          <span className="text-[13px] font-medium">{row.page_title || 'Knowledge contradiction'}</span>{' '}
                          <span className="deft-num ml-2 text-[11px]" style={{ color: 'var(--outline)' }}>
                            {formatRelative(row.created_at)}
                          </span>
                          {row.details?.description && (
                            <span className="mt-1 line-clamp-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>{row.details.description}</span>
                          )}
                        </>
                      );
                      return row.page_slug ? (
                        <button key={row.id} type="button" onClick={() => openPage(row.page_slug)}
                          className="deft-list-row block w-full text-left [overflow-wrap:anywhere]">
                          {about}
                        </button>
                      ) : (
                        <div key={row.id} className="px-2 py-1.5 [overflow-wrap:anywhere]">{about}</div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* List View */}
      <div className="-mx-px space-y-2 px-px pb-1 md:flex-1 md:overflow-y-auto" style={{ display: (showGraph || viewMode !== 'pages') ? 'none' : undefined }}>
        <div className="deft-soft-card mb-3 p-2 md:p-3">
          <div className="flex flex-col md:flex-row md:items-center gap-2">
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-[var(--radius-md)]"
                style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
                <MessageCircleQuestion size={16} aria-hidden="true" />
              </span>
              <input
                value={askQuery}
                onChange={e => setAskQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey && !isComposingKey(e)) {
                    e.preventDefault();
                    void askKnowledge();
                  }
                }}
                placeholder="Ask what the workspace knows..."
                aria-label="Ask what the workspace knows"
                className="deft-input flex-1"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Ask from"
                value={askScope}
                onChange={e => setAskScope(e.target.value as 'company' | 'channel')}
                className="deft-input !w-auto flex-1 md:flex-none"
              >
                <option value="company">Company memory</option>
                <option value="channel">Channel context</option>
              </select>
              {askScope === 'channel' && (spacesFailed ? channelsFailed : (
                <>
                  <select
                    aria-label="Channel to ask about"
                    value={graphSpaceId}
                    onChange={e => setGraphSpaceId(e.target.value)}
                    disabled={spacesLoading || spaces.length === 0}
                    className="deft-input !w-auto max-w-[180px]"
                  >
                    {spaces.length === 0 ? (
                      <option value="">{spacesLoading ? 'Loading channels...' : 'No channels'}</option>
                    ) : spaces.map(space => (
                      <option key={space.id} value={space.id}>{space.name}</option>
                    ))}
                  </select>
                  <button type="button" aria-pressed={graphIncludeOrg} data-active={graphIncludeOrg} onClick={() => setGraphIncludeOrg(!graphIncludeOrg)} className="deft-pill">
                    Include company
                  </button>
                </>
              ))}
              <button type="button"
                onClick={() => void askKnowledge()}
                disabled={!askReady}
                aria-busy={askLoading}
                className="deft-btn deft-btn-secondary"
              >
                {askLoading ? <Loader2 size={13} className="animate-spin" /> : null}
                Ask
              </button>
            </div>
          </div>
          {askError && (
            <p role="alert" className="mt-2 text-[13px]" style={{ color: 'var(--error)' }}>{askError}</p>
          )}
          {askResult && (
            <div className="mt-3 rounded-[var(--radius-md)] p-3" style={{ background: 'var(--surface-container-low)' }}>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="deft-chip"
                  style={{ background: `var(--status-${askResult.mode === 'answered' ? 'done' : 'review'}-bg)`, color: `var(--status-${askResult.mode === 'answered' ? 'done' : 'review'}-fg)`, borderColor: 'transparent' }}>
                  {askResult.mode === 'answered' ? <CircleCheck size={12} aria-hidden="true" /> : <Info size={12} aria-hidden="true" />}
                  {askResult.mode === 'answered' ? 'Answered from sources' : 'Sources only'}
                </span>
                {askResult.model && (
                  <span className="deft-label">{askResult.model}</span>
                )}
                <button type="button" onClick={() => setAskResult(null)} aria-label="Close answer" title="Close answer" className="deft-icon-button ml-auto">
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
              <div className="text-[14px] leading-relaxed [&_a]:text-[var(--primary)] [&_a]:underline [&_a]:underline-offset-2" style={{ color: 'var(--on-surface)' }}>
                <NativeMentionMarkdown content={askResult.answer} ownPicturesOnly />
              </div>
              {askResult.sources.length > 0 && (
                <div className="mt-3 grid gap-2 md:grid-cols-2">
                  {askResult.sources.map(source => (
                    <div key={`${source.source_type}:${source.source_id}`} className="rounded-[var(--radius-md)] border border-[var(--ghost-border)] bg-[var(--surface-container)] p-2">
                      <div className="flex items-start gap-2">
                        <span className="deft-num flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
                          style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
                          {source.index}
                        </span>
                        <div className="min-w-0 flex-1">
                          {source.slug ? (
                            <button type="button" onClick={() => openPage(source.slug!)}
                              className={`inline-flex items-center text-left text-[13px] font-medium hover:underline [overflow-wrap:anywhere] ${TOUCH_LINK}`}
                              style={{ color: 'var(--primary)' }}>
                              {source.title}
                            </button>
                          ) : (
                            <p className="text-[13px] font-medium [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{source.title}</p>
                          )}
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            <span className="deft-chip">{source.type}</span>
                            <span className="deft-chip">{source.scope || 'workspace'}</span>
                            <span className="deft-num text-[11px]" style={{ color: 'var(--outline)' }}>
                              {Math.round(source.score * 100)}% match
                            </span>
                          </div>
                          {source.excerpt && (
                            <p className="mt-1 line-clamp-2 text-[12px]" style={{ color: 'var(--outline)' }}>
                              {source.excerpt}
                            </p>
                          )}
                          {source.origin_message_id && (source.space_id || source.origin_space_id) && (
                            <a href={`/chat?space=${source.space_id || source.origin_space_id}&message=${source.origin_message_id}`}
                              className={`mt-1 inline-flex items-center gap-1 text-[12px] hover:underline ${TOUCH_LINK}`}
                              style={{ color: 'var(--primary)' }}>
                              Open source message <ArrowUpRight size={10} aria-hidden="true" />
                            </a>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        {/* Reverse action error banner */}
        {reverseError && (
          <Callout tone="error" urgent onClose={() => setReverseError(null)} closeLabel="Dismiss error">{reverseError}</Callout>
        )}
        {pagesError && loadFailed(pagesError, () => void fetchPages())}
        {(loading || isSearchSettling) && pages.length > 0 && (
          <div className="deft-label flex items-center gap-2 px-2 py-1" role="status">
            <Loader2 size={12} className="animate-spin" />
            Searching knowledge...
          </div>
        )}
        {loading && pages.length === 0 ? (
          spinner('Loading pages')
        ) : pages.length === 0 && !pagesError ? (
          <div className="py-12 text-center">
            <BookOpen size={24} className="mx-auto mb-2" style={{ color: 'var(--outline)' }} aria-hidden="true" />
            <p className="text-[14px]" style={{ color: 'var(--on-surface)' }}>
              {debouncedSearchQuery && filter === 'all' && scopeFilter === 'all' ? `No pages match "${debouncedSearchQuery}"`
                : filtered ? 'No pages match these filters' : 'No pages yet'}
            </p>
            <p className="mt-1 text-[12px]" style={{ color: 'var(--outline)' }}>
              {debouncedSearchQuery
                ? 'Try a broader term or clear the search.'
                : filtered ? 'Try another type or scope.'
                : 'Knowledge is automatically captured from conversations and agent interactions'}
            </p>
            {filtered ? (
              <button type="button" onClick={clearFilters} className="deft-btn deft-btn-secondary mt-3">
                Clear filters
              </button>
            ) : (
              <button type="button" onClick={openCreate} className="deft-btn deft-btn-secondary mt-3">
                Create First Page
              </button>
            )}
          </div>
        ) : pages.length > 0 ? (
          <div className="deft-soft-card overflow-hidden divide-y divide-[var(--ghost-border)]">
            {pages.map((entry) => {
              const isDecision = entry.type === 'decision';
              const reversed = isDecision && isDecisionReversed(entry);
              const isBeingReversed = reversingId === entry.id;
              const facts = getMemoryProvenanceLabels(entry);
              return (
                <div key={entry.id} data-wiki-row className="flex items-start hover:bg-[var(--bg-hover)]">
                  <button type="button" className="block min-w-0 flex-1 px-3 py-2.5 text-left focus-visible:[outline-offset:-2px] md:p-4" onClick={() => openPage(entry.slug)}>
                    <span className="flex items-start gap-3">
                      <WikiTypeTile type={entry.type} />
                      <span className="block min-w-0 flex-1">
                        <span className="block text-[14px] font-medium leading-5 [overflow-wrap:anywhere]">
                          <span style={{ color: reversed ? 'var(--outline)' : 'var(--on-surface)', textDecoration: reversed ? 'line-through' : 'none' }}>{entry.title}</span>
                          {/* On a phone a decision's state stands by its name: beside Reverse there is no room for it below. */}
                          {isDecision && <>{' '}<span className="ml-1 align-middle md:hidden [&_.deft-chip]:!py-0"><DecisionState reversed={reversed} /></span></>}
                        </span>{' '}
                        {entry.summary && (
                          <>
                            <span className="line-clamp-1 text-[13px] leading-[18px] [overflow-wrap:anywhere] md:line-clamp-2" style={{ color: 'var(--on-surface-variant)' }}>
                              {entry.summary}
                            </span>{' '}
                          </>
                        )}
                        {/* The spaces are read out: without them a screen reader runs one fact into the next. */}
                        {/* On a phone it is one line: the confidence and the date keep their room, the kind shortens, and
                            what follows the date takes what is left. */}
                        <span data-wiki-facts className="deft-label deft-num mt-1 block truncate max-md:flex max-md:items-center md:whitespace-normal [&>*]:mr-2 [&_.deft-chip]:!py-0">
                          <span className="max-md:min-w-0 max-md:truncate">{wikiTypeVisual(entry.type).label}</span>{' '}
                          {isDecision && <><span className="max-md:hidden"><DecisionState reversed={reversed} /></span>{' '}</>}
                          <ConfidenceMark value={entry.confidence} />{' '}
                          <span>{formatRelative(entry.updated_at)}</span>{' '}
                          {/* Under 3 rem of room it would be one cut letter or a lone ellipsis: then it is left unseen, and still read out. */}
                          <span className="max-md:@container max-md:w-0 max-md:flex-1 max-md:truncate">
                          <span className="@max-[3rem]:sr-only [&>*]:mr-2">
                            <MemoryRouteBadge page={entry} />{' '}
                            {entry.link_count > 0 && (
                              <>
                                <span className="inline-flex items-center gap-0.5">
                                  <Link2 size={10} aria-hidden="true" /> {linkCountLabel(entry.link_count)}
                                </span>{' '}
                              </>
                            )}
                            {facts.length > 0 && <span>{facts.join(' / ')}</span>}
                          </span>
                          </span>
                        </span>
                      </span>
                    </span>
                  </button>
                  {/* Decision reverse / re-activate actions, only where this person may write (W2-AI-001) */}
                  {isDecision && canWriteMemoryScope(user?.role, entry.scope) && (
                    <div className="flex-shrink-0 pr-1 pt-1.5 md:pr-4 md:pt-3">
                      <button type="button"
                        onClick={() => setReversing({ entry, title: entry.title, to: !reversed })}
                        disabled={isBeingReversed}
                        aria-busy={isBeingReversed}
                        title={reversed ? 'Re-activate' : 'Reverse'}
                        className="deft-btn deft-btn-secondary deft-btn-sm" style={reversed ? undefined : { color: 'var(--danger)' }}>
                        {isBeingReversed ? <Loader2 size={11} className="animate-spin" aria-hidden="true" />
                          : reversed ? <RefreshCw size={11} aria-hidden="true" /> : <RotateCcw size={11} aria-hidden="true" />}
                        <span className="max-md:sr-only">{reversed ? 'Re-activate' : 'Reverse'}</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : null}

        {/* Pagination */}
        {total > limit && (
          <div className="flex items-center justify-center gap-3 py-4">
            <button type="button" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1} className="deft-btn deft-btn-secondary deft-btn-sm">
              Previous
            </button>
            <span className="deft-label deft-num">
              Page {page} of {Math.ceil(total / limit)}
            </span>
            <button type="button" onClick={() => setPage(p => p + 1)} disabled={page >= Math.ceil(total / limit)} className="deft-btn deft-btn-secondary deft-btn-sm">
              Next
            </button>
          </div>
        )}
      </div>

      </div>{/* /entries wrapper */}

      {/* Create Modal */}
      {creating !== null && (
        <CreatePageModal key={creating} onClose={() => setCreating((now) => (now === creating ? null : now))}
          onCreated={() => { refreshPages(); if (shown.current.graph) refreshGraph(); }} />
      )}
      {reversing && (
        <ConfirmDialog
          title={reversing.to ? 'Reverse decision' : 'Re-activate decision'}
          message={reversing.to
            ? `Mark "${reversing.title}" as reversed? It stays in Knowledge, with the tag “reversed”.`
            : `Re-activate "${reversing.title}"? This removes the tag “reversed”.`}
          confirmLabel={reversing.to ? 'Reverse' : 'Re-activate'}
          danger={reversing.to}
          onConfirm={() => { const { entry, to } = reversing; setReversing(null); void reverseDecision(entry, to); }}
          onCancel={() => setReversing(null)}
        />
      )}
    </div>
  );
}
