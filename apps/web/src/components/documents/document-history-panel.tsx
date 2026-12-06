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
//   default) compares it with the document as it is now, block by block
//   (lib/version-compare.ts, client-side), in the suggestion list's look:
//   the live editor's content while the page has one (fix round 1: it
//   follows every edit while open), else GET ?content=1 (which an editor can
//   already read), read again on the read-only interval and after a Restore.
//   "Full text" is the read-only preview. The two are tabs by keyboard too.
// - Restore (POST …/versions/:vid/restore) goes through the one writer, which
//   first saves the content just before as an automatic version, then saves
//   a "Restored from …" version, so history keeps both. A restore the writer
//   can't take now (503 BUSY) says "Busy, try again"; 413 is too large; 403
//   lost edit. It asks first, in a Callout.
// - "Name this version" (POST …/versions { name }) names the current content.
// Who made a version shows only when the viewer may see that person (the
// members list follows the people rule); otherwise nothing is said.
// S6: "Show changes" (changes-panel.tsx) compares any two listed versions
// through S5's server compare, and a full-access viewer whose history is
// over its size limit (`history_over_limit`, sent to full access only) is
// told so.

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent, type RefObject } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import useSWRInfinite from 'swr/infinite';
import { Check, History } from 'lucide-react';
import type { JSONContent } from '@tiptap/core';
import { api } from '@/lib/api';
import { READ_ONLY_RETRY_MS } from '@/lib/collab-provider';
import type { LiveContent } from '@/lib/document-live-content';
import { formatDateTime, formatRelative } from '@/lib/time';
import { compareVersions, documentFingerprint } from '@/lib/version-compare';
import { versionCredit, versionDisplayLabel, type VersionKind } from '@/lib/version-labels';
import { diffSheetSnapshots, evaluateSheet, sameSheetSnapshots, type SheetComputedV1, type SheetSnapshotV1 } from '@deft/sheet-schema';
import { Callout } from '@/components/controls/callout';
import { ChangesPanel } from './changes-panel';
import { LazyDocumentReadOnly, LazySheetReadOnly } from './document-lazy';
import { SuggestionChangeList } from './suggestion-change-list';
import { documentContentKey, documentSheetKey, documentVersionKey, documentVersionPages, fetchScopedJson, sendWrite, type Refusal, type SessionScope } from './document-keys';

export type { VersionKind } from '@/lib/version-labels';
export { versionLabel } from '@/lib/version-labels';

export type VersionSummary = {
  id: string; kind: VersionKind; name: string | null; title: string | null; created_by: string | null; agent_user_id: string | null;
  created_at: string; size_bytes: number;
};
type VersionPage = { versions: VersionSummary[]; next_before: string | null; history_over_limit?: boolean };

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

/** Polish3 fix round 1 (review I2): at most this many History row checks read a version at once. */
export const MAX_ROW_CHECKS = 4;
let checksRunning = 0;
const checksWaiting: Array<() => void> = [];
/** Runs `read` when one of the MAX_ROW_CHECKS slots is free; a finished read hands its slot straight to the next. */
async function inCheckSlot<T>(read: () => Promise<T>): Promise<T> {
  if (checksRunning >= MAX_ROW_CHECKS) await new Promise<void>((resolve) => { checksWaiting.push(resolve); });
  else checksRunning += 1;
  try {
    return await read();
  } finally {
    const next = checksWaiting.shift();
    if (next) next();
    else checksRunning -= 1;
  }
}
const fetchInCheckSlot = <T,>(key: string) => inCheckSlot(() => fetchScopedJson<T>(key));

/** A version's content; `slot` reads it through the row checks' bounded slots; a null-key `enabled: false` reads nothing. */
function useVersion(scope: SessionScope, documentId: string, versionId: string, { enabled = true, slot = false } = {}) {
  return useSWR<VersionRead>(enabled ? documentVersionKey(scope, documentId, versionId) : null, slot ? fetchInCheckSlot : fetchScopedJson,
    { revalidateOnFocus: false });
}

type ParsedSheetVersion =
  | { removed: true }
  | { removed: false; sheet: SheetSnapshotV1; computed?: SheetComputedV1 };

function parseSheetVersionContent(value: unknown): ParsedSheetVersion | null {
  if (!value || typeof value !== 'object') return null;
  const env = value as { format?: unknown; removed?: unknown; sheet?: unknown; computed?: unknown };
  if (env.format !== 'sheet.v1') return null;
  if (env.removed === true) return { removed: true };
  if (env.sheet && typeof env.sheet === 'object') {
    return {
      removed: false,
      sheet: env.sheet as SheetSnapshotV1,
      computed: env.computed && typeof env.computed === 'object' ? (env.computed as SheetComputedV1) : undefined,
    };
  }
  return null;
}

const sheetParagraphNode = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

/** "Full text": the version, read-only (renders read-only grid for spreadsheets). */
function VersionPreview({ scope, documentId, versionId, names }: {
  scope: SessionScope; documentId: string; versionId: string; names: ReadonlyMap<string, string>;
}) {
  const { data, error } = useVersion(scope, documentId, versionId);
  if (error) return <p role="alert" className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Could not open this version.</p>;
  if (!data) return <SkeletonRows rows={2} />;
  const sheetEnv = parseSheetVersionContent(data.version.content_json);
  if (sheetEnv) {
    if (sheetEnv.removed) {
      return <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>This version’s content was removed from history.</p>;
    }
    return (
      <div className="flex h-[40vh] flex-col overflow-hidden rounded-lg" style={{ background: 'var(--surface)', border: '1px solid var(--outline-variant)' }}>
        <LazySheetReadOnly snapshot={sheetEnv.sheet} computed={sheetEnv.computed ?? evaluateSheet(sheetEnv.sheet)} names={names} />
      </div>
    );
  }
  return (
    <div className="max-h-[40vh] overflow-y-auto rounded-lg px-3 py-2 text-[13px]" style={{ background: 'var(--surface)', border: '1px solid var(--outline-variant)' }}>
      <LazyDocumentReadOnly content={data.version.content_json} />
    </div>
  );
}

const NO_LIVE = () => () => {};
const NOTHING = () => null;

/**
 * "Changes": the version against the document as it is now, block by block (no one credited per block). Fix round 1:
 * the "now" side follows the document while the comparison is open. With the live editor, it is the editor's content
 * (every local, remote, agent or restored change); without it (read-only), GET ?content=1, read again on the read-only
 * interval, on focus, and after a Restore. The version side is read once.
 */
function useComparison(scope: SessionScope, documentId: string, versionId: string, liveContent: LiveContent | null,
  { withRows = true, enabled = true, slot = false, isSpreadsheet = false }: { withRows?: boolean; enabled?: boolean; slot?: boolean; isSpreadsheet?: boolean } = {}) {
  const version = useVersion(scope, documentId, versionId, { enabled, slot });
  const live = useSyncExternalStore(liveContent?.subscribe ?? NO_LIVE, liveContent?.read ?? NOTHING, NOTHING);
  const stored = useSWR<{ document: { content_json?: JSONContent | null } }>(
    liveContent || !enabled || isSpreadsheet ? null : documentContentKey(scope, documentId),
    fetchScopedJson,
    { refreshInterval: READ_ONLY_RETRY_MS, revalidateOnFocus: true },
  );
  const currentSheet = useSWR<{ sheet: { snapshot: SheetSnapshotV1; computed: SheetComputedV1 } }>(
    isSpreadsheet && enabled ? documentSheetKey(scope, documentId) : null,
    fetchScopedJson,
    { refreshInterval: READ_ONLY_RETRY_MS, revalidateOnFocus: true },
  );
  const saved = version.data ? version.data.version.content_json ?? null : null;
  const sheetEnv = parseSheetVersionContent(saved);
  const currentContent = liveContent ? live : stored.data ? (stored.data.document.content_json ?? null) : null;

  const sheetComparison = useMemo(() => {
    if (!sheetEnv) return null;
    if (sheetEnv.removed) return { removed: true as const, rows: [] as ReturnType<typeof compareVersions>, same: true };
    if (!currentSheet.data) return null;
    const diff = diffSheetSnapshots(sheetEnv.sheet, currentSheet.data.sheet.snapshot, {
      fromComputed: sheetEnv.computed,
      toComputed: currentSheet.data.sheet.computed,
    });
    const same = sameSheetSnapshots(sheetEnv.sheet, currentSheet.data.sheet.snapshot);
    let rows = withRows
      ? diff.cellChanges.map((cell) => ({
          block_id: cell.cellKey,
          before: cell.change !== 'added' ? sheetParagraphNode(`${cell.cellRef}: ${cell.beforeDisplay || '(empty)'}`) : null,
          after: cell.change !== 'removed' ? sheetParagraphNode(`${cell.cellRef}: ${cell.afterDisplay || '(empty)'}`) : null,
        }))
      : null;
    if (rows && rows.length === 0 && !same) {
      rows = [{
        block_id: 'sheet-structure',
        before: sheetParagraphNode('Previous row/column order or sheet settings'),
        after: sheetParagraphNode('Updated row/column order or sheet settings'),
      }];
    }
    return { removed: false as const, rows, same };
  }, [sheetEnv, currentSheet.data, withRows]);

  // Polish3 fix round 1 (review I2): the display diff only where it is shown (an open version); equality by cached
  // fingerprints, so a live change costs one traversal of the document, not one per row.
  const rows = useMemo(() => {
    if (sheetComparison) return sheetComparison.rows;
    return withRows && version.data && !isSpreadsheet ? compareVersions(saved, currentContent) : null;
  }, [sheetComparison, withRows, version.data, isSpreadsheet, saved, currentContent]);
  const same = sheetComparison
    ? sheetComparison.same
    : (version.data && !isSpreadsheet ? documentFingerprint(saved) === documentFingerprint(currentContent) : null);
  const current = liveContent ? live : stored.data ? (stored.data.document.content_json ?? null) : undefined;
  // Polish2 r2 (review M1): reads both sides again after a failure ("Try again").
  const retry = () => {
    void version.mutate();
    if (isSpreadsheet) void currentSheet.mutate();
    else if (!liveContent) void stored.mutate();
  };
  const retrying = version.isValidating || (isSpreadsheet ? currentSheet.isValidating : (!liveContent && stored.isValidating));
  if (version.error || (isSpreadsheet ? (currentSheet.error && !currentSheet.data) : (!liveContent && stored.error && !stored.data))) {
    return { state: 'error' as const, rows: null, same: null, removed: false, retry, retrying };
  }
  if (isSpreadsheet || sheetEnv) {
    if (!version.data || (!sheetEnv?.removed && !currentSheet.data)) {
      return { state: 'loading' as const, rows: null, same: null, removed: false, retry, retrying };
    }
    return { state: 'ready' as const, rows, same, removed: sheetComparison?.removed ?? false, retry, retrying };
  }
  if (!version.data || current === undefined || (liveContent && current === null)) {
    return { state: 'loading' as const, rows: null, same: null, removed: false, retry, retrying };
  }
  // Polish2 r1 (review I3): `rows` is the display diff (by block id); whether there is anything to restore is ordered,
  // full-content equality (`same`, sameDocument's rule as a fingerprint), so a reordering or a block without an id
  // still counts.
  return { state: 'ready' as const, rows, same, removed: false, retry, retrying };
}

/**
 * Polish3 fix round 1 (review I2): true once the element is in or near the viewport (within 300 px), and from then on.
 * Without IntersectionObserver, at once.
 */
function useNearView<T extends Element>(): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (near || !element) return;
    if (typeof IntersectionObserver === 'undefined') { setNear(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { rootMargin: '300px 0px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [near]);
  return [ref, near];
}

type Comparison = ReturnType<typeof useComparison>;

/**
 * A row's Restore (polish3 D7): the row checks its version against the document now as soon as the list shows it
 * (the same reads and the same ordered, full-content equality as View and the confirm; SWR shares the version read
 * with them). "Same as current" (disabled) when there is nothing to restore; Restore only once the check has found a
 * difference. While it runs, a disabled "Checking…"; after a failure, a disabled Restore, the error and "Try again".
 */
function RowRestore({ scope, documentId, versionId, label, liveContent, isSpreadsheet, busy, onRestore }: {
  scope: SessionScope; documentId: string; versionId: string; label: string; liveContent: LiveContent | null; isSpreadsheet: boolean; busy: boolean;
  onRestore: () => void;
}) {
  // Polish3 fix round 1 (review I2): a row checks only once it is in or near view, through the bounded slots, and
  // computes no display diff. Until its own check succeeds its Restore stays unavailable.
  const [anchor, near] = useNearView<HTMLSpanElement>();
  const { state, same, removed, retry, retrying } = useComparison(scope, documentId, versionId, liveContent, { withRows: false, enabled: near, slot: true, isSpreadsheet });
  const button = 'deft-btn deft-btn-sm deft-btn-ghost px-2 text-[12px]';
  if (state === 'ready' && removed) {
    return (
      <span role="note" aria-label={`Content removed: ${label}`}
        className="inline-flex min-h-[30px] items-center gap-1 px-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
        Removed
      </span>
    );
  }
  if (state === 'ready' && same) {
    // Polish2 P6: nothing to restore.
    return (
      // Polish3 r2: readable status text, not a (faded) disabled button: --on-surface-variant at full opacity, AA on the
      // row in both themes. Named "Same as current: {label}" for assistive technology (a note, so it can carry a name
      // without repeating the label's text in the row).
      <span role="note" aria-label={`Same as current: ${label}`} data-same-as-current={label}
        className="inline-flex min-h-[30px] items-center gap-1 px-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
        <Check size={13} strokeWidth={2} aria-hidden="true" />
        Same as current
      </span>
    );
  }
  const checking = state === 'loading';
  return (
    <>
      <span ref={anchor} aria-hidden className="-mr-1 w-0 self-stretch" />
      {/* Polish3 r2: while checking or after a failure its text ("Checking…", "Restore") is readable, at full opacity in
          --on-surface-variant (AA on the row), not the disabled fade. */}
      <button type="button" disabled={busy || state !== 'ready'} aria-busy={checking || undefined} onClick={onRestore} aria-label={`Restore ${label}`}
        className={button} style={{ color: state === 'ready' ? 'var(--primary)' : 'var(--on-surface-variant)', ...(state !== 'ready' ? { opacity: 1 } : {}) }}>
        {checking ? 'Checking…' : 'Restore'}
      </button>
      {state === 'error' && (
        <>
          <button type="button" disabled={retrying} onClick={retry} aria-label={`Try again: ${label}`} className={button} style={{ color: 'var(--primary)' }}>
            Try again
          </button>
          <p role="alert" className="w-full text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Could not open this version.</p>
        </>
      )}
    </>
  );
}

function VersionChanges({ comparison: { state, rows, removed } }: { comparison: Comparison }) {
  if (state === 'error') {
    return <p role="alert" className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>Could not open this version.</p>;
  }
  if (removed) {
    return <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>This version’s content was removed from history.</p>;
  }
  if (!rows) return <SkeletonRows rows={2} />;
  if (rows.length === 0) return <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>No changes since this version.</p>;
  return (
    <div className="max-h-[40vh] min-w-0 overflow-y-auto">
      <SuggestionChangeList blocks={rows.map((row) => ({ ...row, conflict: false }))} selected={NONE} density="compact" />
    </div>
  );
}

type ViewMode = 'changes' | 'full';
const VIEW_LABEL: Record<ViewMode, string> = { changes: 'Changes', full: 'Full text' };

const VIEW_MODES: readonly ViewMode[] = ['changes', 'full'];

/** The tab a key moves to (the WAI-ARIA tabs pattern): Left and Right wrap around, Home and End go to the ends. */
export function nextTabIndex(key: string, index: number, count: number): number | null {
  if (key === 'ArrowRight') return (index + 1) % count;
  if (key === 'ArrowLeft') return (index - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

/**
 * An open version: "Changes" (the default) and "Full text", as segmented tabs, full width. Fix round 1: the tabs
 * pattern by keyboard: one tab stop (the selected tab, roving tabIndex), arrows and Home/End select and focus.
 */
function VersionView({ scope, documentId, versionId, liveContent, names, isSpreadsheet }: {
  scope: SessionScope; documentId: string; versionId: string; liveContent: LiveContent | null; names: ReadonlyMap<string, string>; isSpreadsheet: boolean;
}) {
  const [mode, setMode] = useState<ViewMode>('changes');
  const comparison = useComparison(scope, documentId, versionId, liveContent, { isSpreadsheet });
  const ids = useId();
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = nextTabIndex(event.key, index, VIEW_MODES.length);
    if (next === null) return;
    event.preventDefault();
    setMode(VIEW_MODES[next]!);
    tabs.current[next]?.focus();
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div role="tablist" aria-label="Compare with current" className="flex min-w-0 gap-1 rounded-[10px] p-0.5" style={{ background: 'var(--surface-container-high)' }}>
        {VIEW_MODES.map((value, index) => (
          <button
            key={value}
            ref={(element) => { tabs.current[index] = element; }}
            type="button"
            role="tab"
            id={`${ids}-${value}-tab`}
            aria-selected={mode === value}
            aria-controls={`${ids}-view`}
            tabIndex={mode === value ? 0 : -1}
            onKeyDown={(event) => onKeyDown(event, index)}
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
      <div role="tabpanel" id={`${ids}-view`} aria-labelledby={`${ids}-${mode}-tab`} className="min-w-0">
        {mode === 'changes'
          ? <VersionChanges comparison={comparison} />
          : <VersionPreview scope={scope} documentId={documentId} versionId={versionId} names={names} />}
      </div>
    </div>
  );
}

/**
 * Restore's confirmation (polish2 P6, fix round 1). It compares the version with the document now first (ordered,
 * full-content equality, review I3): the same text has nothing to restore, so it says "Same as current" with only
 * Cancel. While the check runs, Restore is unavailable ("Checking…", review M1). Fix round 2: if the check fails, it
 * says so with "Try again", and Restore stays unavailable until a check succeeds.
 */
function RestoreConfirm({ scope, documentId, versionId, liveContent, isSpreadsheet, busy, onRestore, onCancel }: {
  scope: SessionScope; documentId: string; versionId: string; liveContent: LiveContent | null; isSpreadsheet: boolean; busy: boolean;
  onRestore: () => void; onCancel: () => void;
}) {
  const { state, same, retry, retrying } = useComparison(scope, documentId, versionId, liveContent, { withRows: false, isSpreadsheet });
  const checking = state === 'loading';
  return (
    <div data-restore-confirm="" className="ml-6 min-w-0">
      <Callout tone={same ? 'info' : 'warn'}>
        <div className="flex min-w-0 flex-col gap-2">
          {state === 'error' && <span role="alert">Could not open this version.</span>}
          <span>{same ? 'Same as current' : 'Restore this version? The current text is saved as a version first.'}</span>
          <div className="flex flex-wrap gap-2">
            {!same && (
              // Only a successful check makes Restore available (review M1): not while checking, not after a failure.
              <button type="button" disabled={busy || state !== 'ready'} aria-busy={checking || undefined} onClick={onRestore}
                className="deft-btn deft-btn-sm deft-btn-primary">
                {busy ? 'Restoring…' : checking ? 'Checking…' : 'Restore'}
              </button>
            )}
            {state === 'error' && (
              <button type="button" disabled={retrying} onClick={retry} className="deft-btn deft-btn-sm deft-btn-secondary">
                Try again
              </button>
            )}
            <button type="button" disabled={busy} onClick={onCancel} className="deft-btn deft-btn-sm deft-btn-ghost">
              Cancel
            </button>
          </div>
        </div>
      </Callout>
    </div>
  );
}

export function DocumentHistoryPanel({ documentId, scope, names, liveContent = null, isSpreadsheet = false }: {
  documentId: string;
  /** The signed-in session's cache scope: every read here is cached under it. */
  scope: SessionScope;
  /** People the viewer may see, by id (the members list). */
  names: ReadonlyMap<string, string>;
  /** The live editor's content while the page shows it (lib/document-live-content.ts); null when read-only. */
  liveContent?: LiveContent | null;
  isSpreadsheet?: boolean;
}) {
  const { mutate: mutateCache } = useSWRConfig();
  const pages = useSWRInfinite<VersionPage>(documentVersionPages(scope, documentId), fetchScopedJson, { revalidateFirstPage: true });
  const versions = pages.data?.flatMap((page) => page.versions) ?? [];
  const last = pages.data?.[pages.data.length - 1];
  const overLimit = pages.data?.[0]?.history_over_limit === true;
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
    // An open comparison reads the document again (the live editor gets the restore as an update by itself).
    const contentKey = documentContentKey(scope, documentId);
    if (contentKey) void mutateCache(contentKey);
    const sheetKey = documentSheetKey(scope, documentId);
    if (sheetKey) void mutateCache(sheetKey);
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
          style={{ color: note.tone === 'error' ? 'var(--error)' : 'var(--on-surface-variant)' }}>
          {note.text}
        </p>
      )}
      {overLimit && <Callout tone="warn">History is over its size limit</Callout>}
      <ChangesPanel documentId={documentId} scope={scope} names={names} versions={versions} />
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
                  <RowRestore scope={scope} documentId={documentId} versionId={version.id} label={label} liveContent={liveContent} isSpreadsheet={isSpreadsheet} busy={busy}
                    onRestore={() => { setNote(null); setConfirming(version.id); }} />
                </div>
                {confirming === version.id && (
                  <RestoreConfirm scope={scope} documentId={documentId} versionId={version.id} liveContent={liveContent} isSpreadsheet={isSpreadsheet} busy={busy}
                    onRestore={() => { void restore(version); }} onCancel={() => setConfirming(null)} />
                )}
                {open && <div className="min-w-0 pl-6"><VersionView key={version.id} scope={scope} documentId={documentId} versionId={version.id} liveContent={liveContent} names={names} isSpreadsheet={isSpreadsheet} /></div>}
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
