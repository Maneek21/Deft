'use client';

// The History tab: a document's version list (spec 5.6; plan Tasks F8 and
// F12; DOCS-UI U13, design 3.6). Only someone who can edit sees it (F8's
// routes all need edit).
// - GET /api/documents/:id/versions lists newest first, a page at a time;
//   "Show older" continues from the page's `next_before`.
// - Each row's label is clamped to two lines with the whole label as its
//   title (O3); an undo's stored name reads "Undid {Agent}'s edit: …" (O4,
//   lib/version-labels.ts). Line 2: "{relative} · by {name}", or
//   "{relative} · {Agent} for {Asker}" for an agent's version.
// - View opens a version (GET …/versions/:vid) with two tabs: "Changes" (the
//   default) compares it with the document as it is now (GET ?content=1,
//   which an editor can already read), block by block (lib/version-compare.ts,
//   client-side), in the suggestion list's look; "Full text" is the
//   read-only preview.
// - Restore (POST …/versions/:vid/restore) goes through the one writer, which
//   first saves the content just before as an automatic version, then saves
//   a "Restored from …" version, so history keeps both. A restore the writer
//   can't take now (503 BUSY) says "Busy, try again"; 413 is too large; 403
//   lost edit. It asks first, in a Callout.
// - "Name this version" (POST …/versions { name }) names the current content.
// Who made a version shows only when the viewer may see that person (the
// members list follows the people rule); otherwise nothing is said.

import { useState, type FormEvent } from 'react';
import useSWR from 'swr';
import useSWRInfinite from 'swr/infinite';
import { History } from 'lucide-react';
import type { JSONContent } from '@tiptap/core';
import { api } from '@/lib/api';
import { formatDateTime, formatRelative } from '@/lib/time';
import { compareVersions } from '@/lib/version-compare';
import { versionCredit, versionDisplayLabel, type VersionKind } from '@/lib/version-labels';
import { Callout } from '@/components/controls/callout';
import { LazyDocumentReadOnly } from './document-lazy';
import { SuggestionChangeList } from './suggestion-change-list';
import { documentContentKey, documentVersionKey, documentVersionPages, fetchScopedJson, sendWrite, type Refusal, type SessionScope } from './document-keys';

export type { VersionKind } from '@/lib/version-labels';
export { versionLabel } from '@/lib/version-labels';

export type VersionSummary = {
  id: string; kind: VersionKind; name: string | null; title: string | null; created_by: string | null; agent_user_id: string | null;
  created_at: string; size_bytes: number;
};
type VersionPage = { versions: VersionSummary[]; next_before: string | null };

/** What a refused restore says (F8's writer refusals). */
export function restoreRefusalText(refusal: Refusal): string {
  if (refusal.status === 503 || refusal.code === 'BUSY') return 'Busy, try again';
  if (refusal.status === 413 || refusal.code === 'TOO_LARGE') return 'This version is too large to restore. Split the document into sub-pages first.';
  if (refusal.status === 403) return 'You need edit access to restore a version.';
  if (refusal.status === 404) return 'That version is no longer available.';
  if (refusal.code === 'REVISION_CHANGED') return 'The document changed while restoring. Try again.';
  return refusal.message;
}

type VersionRead = { version: VersionSummary & { content_json: JSONContent } };

const NONE: ReadonlySet<string> = new Set();

/** Skeleton rows while something loads (design 3.6: three for the list). */
function SkeletonRows({ rows = 3 }: { rows?: number }) {
  return (
    <div aria-busy="true" className="flex flex-col gap-2">
      {Array.from({ length: rows }, (_, index) => <div key={index} aria-hidden className="skeleton h-10 w-full" />)}
    </div>
  );
}

function useVersion(scope: SessionScope, documentId: string, versionId: string) {
  return useSWR<VersionRead>(documentVersionKey(scope, documentId, versionId), fetchScopedJson, { revalidateOnFocus: false });
}

/** "Full text": the version, read-only. */
function VersionPreview({ scope, documentId, versionId }: { scope: SessionScope; documentId: string; versionId: string }) {
  const { data, error } = useVersion(scope, documentId, versionId);
  if (error) return <p role="alert" className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Could not open this version.</p>;
  if (!data) return <SkeletonRows rows={2} />;
  return (
    <div className="max-h-[40vh] overflow-y-auto rounded-lg px-3 py-2 text-[13px]" style={{ background: 'var(--surface)', border: '1px solid var(--outline-variant)' }}>
      <LazyDocumentReadOnly content={data.version.content_json} />
    </div>
  );
}

/** "Changes": the version against the document as it is now, block by block (no one credited per block). */
function VersionChanges({ scope, documentId, versionId }: { scope: SessionScope; documentId: string; versionId: string }) {
  const version = useVersion(scope, documentId, versionId);
  const current = useSWR<{ document: { content_json?: JSONContent | null } }>(documentContentKey(scope, documentId), fetchScopedJson,
    { revalidateOnFocus: false });
  if (version.error || current.error) {
    return <p role="alert" className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Could not open this version.</p>;
  }
  if (!version.data || !current.data) return <SkeletonRows rows={2} />;
  const rows = compareVersions(version.data.version.content_json ?? null, current.data.document.content_json ?? null);
  if (rows.length === 0) return <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>No changes since this version.</p>;
  return (
    <div className="max-h-[40vh] min-w-0 overflow-y-auto">
      <SuggestionChangeList blocks={rows.map((row) => ({ ...row, conflict: false }))} selected={NONE} density="compact" />
    </div>
  );
}

type ViewMode = 'changes' | 'full';
const VIEW_LABEL: Record<ViewMode, string> = { changes: 'Changes', full: 'Full text' };

/** An open version: "Changes" (the default) and "Full text", as segmented tabs, full width. */
function VersionView({ scope, documentId, versionId }: { scope: SessionScope; documentId: string; versionId: string }) {
  const [mode, setMode] = useState<ViewMode>('changes');
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div role="tablist" aria-label="Compare with current" className="flex min-w-0 gap-1 rounded-[10px] p-0.5" style={{ background: 'var(--surface-container-high)' }}>
        {(['changes', 'full'] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={mode === value}
            onClick={() => setMode(value)}
            className="deft-control deft-control-sm min-w-0 flex-1 rounded-lg px-2 text-[12px]"
            style={{
              background: mode === value ? 'var(--surface)' : 'transparent',
              color: mode === value ? 'var(--on-surface)' : 'var(--on-surface-variant)',
              fontWeight: mode === value ? 600 : 400,
            }}
          >
            {VIEW_LABEL[value]}
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-label={VIEW_LABEL[mode]} className="min-w-0">
        {mode === 'changes'
          ? <VersionChanges scope={scope} documentId={documentId} versionId={versionId} />
          : <VersionPreview scope={scope} documentId={documentId} versionId={versionId} />}
      </div>
    </div>
  );
}

export function DocumentHistoryPanel({ documentId, scope, names }: {
  documentId: string;
  /** The signed-in session's cache scope: every read here is cached under it. */
  scope: SessionScope;
  /** People the viewer may see, by id (the members list). */
  names: ReadonlyMap<string, string>;
}) {
  const pages = useSWRInfinite<VersionPage>(documentVersionPages(scope, documentId), fetchScopedJson, { revalidateFirstPage: true });
  const versions = pages.data?.flatMap((page) => page.versions) ?? [];
  const last = pages.data?.[pages.data.length - 1];
  const [viewing, setViewing] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: 'error' | 'done'; text: string } | null>(null);
  const [name, setName] = useState('');
  const base = `/api/documents/${encodeURIComponent(documentId)}/versions`;

  const restore = async (version: VersionSummary) => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    const outcome = await sendWrite(() => api.post(`${base}/${encodeURIComponent(version.id)}/restore`), 'Could not restore this version');
    setBusy(false);
    setConfirming(null);
    if (!outcome.ok) {
      setNote({ tone: 'error', text: restoreRefusalText(outcome.refusal) });
      return;
    }
    setNote({ tone: 'done', text: `Restored “${versionDisplayLabel(version, names)}”. Everyone with the document open sees it now.` });
    void pages.mutate();
  };

  const saveName = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setNote(null);
    const outcome = await sendWrite(() => api.post(base, { name: trimmed }), 'Could not save this version');
    setBusy(false);
    if (!outcome.ok) {
      setNote({ tone: 'error', text: outcome.refusal.status === 503 ? 'Busy, try again' : outcome.refusal.message });
      return;
    }
    setName('');
    setNote({ tone: 'done', text: `Saved “${trimmed}”.` });
    void pages.mutate();
  };

  return (
    <div className="flex min-w-0 flex-col gap-3 p-3">
      <form onSubmit={(event) => { void saveName(event); }} className="flex min-w-0 gap-2">
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Name this version"
          aria-label="Name this version"
          maxLength={200}
          className="min-w-0 flex-1 rounded-lg px-2.5 py-1.5 text-[13px]"
          style={{ background: 'var(--surface)', border: '1px solid var(--outline-variant)', color: 'var(--on-surface)' }}
        />
        <button type="submit" disabled={busy || !name.trim()} className="deft-btn deft-btn-sm deft-btn-secondary flex-shrink-0">
          Save
        </button>
      </form>
      {note && (
        <p role={note.tone === 'error' ? 'alert' : 'status'} className="text-[12px]"
          style={{ color: note.tone === 'error' ? 'var(--error, #b3261e)' : 'var(--on-surface-variant)' }}>
          {note.text}
        </p>
      )}
      {pages.error && !pages.data ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Could not load the history.</p>
          <button type="button" onClick={() => { void pages.mutate(); }} className="deft-btn deft-btn-sm deft-btn-secondary">Try again</button>
        </div>
      ) : !pages.data ? (
        <SkeletonRows />
      ) : versions.length === 0 ? (
        <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>No versions yet. One is saved after a pause in editing.</p>
      ) : (
        <ol className="flex min-w-0 flex-col gap-1">
          {versions.map((version) => {
            const label = versionDisplayLabel(version, names);
            const open = viewing === version.id;
            return (
              <li key={version.id} className="flex min-w-0 flex-col gap-1.5 rounded-lg px-2 py-2" style={{ background: open ? 'var(--surface-container)' : 'transparent' }}>
                <div className="flex min-w-0 items-start gap-2">
                  <History size={14} strokeWidth={1.5} className="mt-0.5 flex-shrink-0" style={{ color: 'var(--outline)' }} />
                  <div className="min-w-0 flex-1">
                    <div className="line-clamp-2 break-words text-[13px] font-medium" style={{ color: 'var(--on-surface)' }} title={label}>{label}</div>
                    <div className="truncate text-[12px]" style={{ color: 'var(--on-surface-variant)' }} title={formatDateTime(version.created_at)}>
                      {`${formatRelative(version.created_at)}${versionCredit(version, names)}`}
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1 pl-6">
                  <button type="button" onClick={() => setViewing(open ? null : version.id)} aria-expanded={open} aria-label={`${open ? 'Hide' : 'View'} ${label}`}
                    className="deft-btn deft-btn-sm deft-btn-ghost px-2 text-[12px]" style={{ color: 'var(--primary)' }}>
                    {open ? 'Hide' : 'View'}
                  </button>
                  <button type="button" disabled={busy} onClick={() => { setNote(null); setConfirming(version.id); }} aria-label={`Restore ${label}`}
                    className="deft-btn deft-btn-sm deft-btn-ghost px-2 text-[12px]" style={{ color: 'var(--primary)' }}>
                    Restore
                  </button>
                </div>
                {confirming === version.id && (
                  <div className="ml-6 min-w-0">
                    <Callout tone="warn">
                      <div className="flex min-w-0 flex-col gap-2">
                        <span>Restore this version? The current text is saved as a version first.</span>
                        <div className="flex flex-wrap gap-2">
                          <button type="button" disabled={busy} onClick={() => { void restore(version); }} className="deft-btn deft-btn-sm deft-btn-primary">
                            {busy ? 'Restoring…' : 'Restore'}
                          </button>
                          <button type="button" disabled={busy} onClick={() => setConfirming(null)} className="deft-btn deft-btn-sm deft-btn-ghost">
                            Cancel
                          </button>
                        </div>
                      </div>
                    </Callout>
                  </div>
                )}
                {open && <div className="min-w-0 pl-6"><VersionView key={version.id} scope={scope} documentId={documentId} versionId={version.id} /></div>}
              </li>
            );
          })}
        </ol>
      )}
      {last?.next_before && (
        <button type="button" disabled={pages.isValidating} onClick={() => { void pages.setSize(pages.size + 1); }}
          className="deft-btn deft-btn-sm deft-btn-ghost self-start px-2 text-[12px]" style={{ color: 'var(--primary)' }}>
          Show older
        </button>
      )}
    </div>
  );
}
