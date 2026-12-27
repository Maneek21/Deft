'use client';

// The documents linked to a project or a task: the list, "Link a document"
// and "Remove". Everything comes from GET /api/projects/:id/documents or
// GET /api/tasks/:id/documents, which list only what this viewer can open:
// a link to a document they can't open is not shown and not counted, so
// nothing here says whether one exists. A link is a pointer and gives nobody
// access. Linking offers only documents the viewer can open (the chat's
// document picker). Both surfaces are behind the server's switch
// (GET /api/linked-documents/capabilities); every read is cached under the
// signed-in session (keys.ts).

import { useState } from 'react';
import useSWR from 'swr';
import useSWRInfinite from 'swr/infinite';
import { FileText, Plus, X } from 'lucide-react';
import { api } from '@/lib/api';
import { sessionSWRKey } from '@/lib/session-cache';
import { sessionHeld } from '@/lib/session-writer';
import { DocumentPicker, type DocumentPickerCopy, type PickedDocument } from './document-picker';
import { fetchScoped, type SessionScope } from './keys';
import { SkeletonRows } from './skeleton-rows';
import { DocRow, errorText, type SpaceDocumentsPage } from './space-docs-tab';

export type LinkedDocumentTarget = 'project' | 'task';
export type LinkedDocumentRow = SpaceDocumentsPage['shared'][number];
export type LinkedDrive = NonNullable<SpaceDocumentsPage['linked_drive']>;
export type LinkedDocumentsPage = {
  /** A project's first page: the linked drives this viewer holds a role on. */
  linked_drives?: LinkedDrive[];
  linked: LinkedDocumentRow[];
  next_cursor: string | null;
};

/** At most this many documents are linked in one go. */
export const LINK_BATCH = 5;

const enc = encodeURIComponent;
const targetPath = (kind: LinkedDocumentTarget, id: string) => `/api/${kind}s/${enc(id)}`;

/** A page of a project's or a task's linked documents. */
export const linkedDocumentsPageKey = (scope: SessionScope, kind: LinkedDocumentTarget, id: string, cursor: string | null) =>
  sessionSWRKey(scope ?? null, `${targetPath(kind, id)}/documents${cursor ? `?cursor=${enc(cursor)}` : ''}`);

/** useSWRInfinite's key function for a project's or a task's linked documents. */
export function linkedDocumentsPages(scope: SessionScope, kind: LinkedDocumentTarget, id: string) {
  return (index: number, previous: { next_cursor: string | null } | null) => {
    if (index === 0) return linkedDocumentsPageKey(scope, kind, id, null);
    return previous?.next_cursor ? linkedDocumentsPageKey(scope, kind, id, previous.next_cursor) : null;
  };
}

/** True once the server says project docs and task linked docs are on. Off, and while unknown, neither surface shows. */
export function useProjectDocsEnabled(scope: SessionScope): boolean {
  const capabilities = useSWR<{ enabled?: boolean }>(sessionSWRKey(scope ?? null, '/api/linked-documents/capabilities'), fetchScoped,
    { revalidateOnFocus: false });
  return capabilities.data?.enabled === true;
}

/**
 * The task tab to show for the one asked for (a click, or the URL's hash):
 * "Linked docs" only while the switch is known to be on, otherwise
 * Description, so "#docs" never leaves a task with no tab and no panel.
 */
export function shownTaskTab<T extends string>(requested: T, linkedDocsEnabled: boolean): T | 'description' {
  return requested === 'docs' && !linkedDocsEnabled ? 'description' : requested;
}

export type LinkedDocumentsState = {
  first: LinkedDocumentsPage | undefined;
  docs: LinkedDocumentRow[];
  error: unknown;
  hasMore: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  refresh: () => Promise<unknown>;
};

/** The linked documents of a project or a task, 50 a page; nothing is read while `scope` is null. */
export function useLinkedDocuments(scope: SessionScope, kind: LinkedDocumentTarget, id: string): LinkedDocumentsState {
  const { data: pages, error, mutate, size, setSize, isValidating } = useSWRInfinite<LinkedDocumentsPage>(
    linkedDocumentsPages(scope, kind, id), fetchScoped, { revalidateOnFocus: true, revalidateFirstPage: true },
  );
  const last = pages?.[pages.length - 1];
  return {
    first: pages?.[0],
    docs: (pages ?? []).flatMap((page) => page.linked),
    error,
    hasMore: Boolean(last?.next_cursor),
    loadingMore: isValidating && pages !== undefined && size > pages.length,
    loadMore: () => { void setSize(size + 1); },
    refresh: () => mutate(),
  };
}

export const WHERE: Record<LinkedDocumentTarget, string> = { project: 'this project', task: 'this task' };

/** The list itself, without any fetching: rows, each with "Remove", the empty state, "Load more" and "Link a document". Without `onRemove` and `onLink` it is only read. */
export function LinkedDocumentsView({
  kind, docs, names, loaded, loadError, hasMore, loadingMore, busyId, actionError, onRemove, onLoadMore, onLink, onRetry,
}: {
  kind: LinkedDocumentTarget;
  docs: readonly LinkedDocumentRow[];
  names: ReadonlyMap<string, string>;
  /** False until the first page has arrived. */
  loaded: boolean;
  loadError: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  /** The document whose link is being removed. */
  busyId: string | null;
  actionError: string | null;
  onRemove?: (doc: LinkedDocumentRow) => void;
  onLoadMore: () => void;
  onLink?: () => void;
  onRetry: () => void;
}) {
  if (!loaded) {
    if (!loadError) return <SkeletonRows />;
    return (
      <div className="flex flex-wrap items-center gap-2 px-2 py-3 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
        Couldn&apos;t load the linked documents.
        <button type="button" onClick={onRetry} className="deft-btn deft-btn-ghost" style={{ color: 'var(--primary)' }}>Try again</button>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col" data-testid="linked-docs">
      {docs.length === 0 && (
        <div className="flex min-w-0 flex-col items-center gap-2 px-4 py-6 text-center" data-testid="linked-docs-empty">
          <span className="flex h-10 w-10 items-center justify-center rounded-md" style={{ background: 'var(--surface-container-high)' }}>
            <FileText size={18} strokeWidth={1.5} style={{ color: 'var(--on-surface-variant)' }} />
          </span>
          <p className="text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>No documents linked to {WHERE[kind]} yet</p>
          {onLink && <p className="max-w-[420px] text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            Link a document you can open. Linking doesn&apos;t share it: people see it here only if they can already open it.
          </p>}
        </div>
      )}
      {docs.map((doc) => (
        <div key={doc.id} className="flex min-w-0 items-center gap-1" data-testid="linked-docs-item">
          <div className="min-w-0 flex-1"><DocRow doc={doc} names={names} testId="linked-docs-row" /></div>
          {onRemove && <button type="button" disabled={busyId !== null} onClick={() => onRemove(doc)}
            aria-label={`Remove the link to ${doc.title.trim() || 'Untitled'}`}
            className="deft-icon-button flex-shrink-0">
            <X size={14} strokeWidth={1.8} />
          </button>}
        </div>
      ))}
      {hasMore && (
        <button type="button" disabled={loadingMore} onClick={onLoadMore} className="deft-btn deft-btn-ghost mt-1 self-start max-[720px]:mt-1.5 pointer-coarse:mt-1.5" style={{ color: 'var(--primary)' }}>
          {loadingMore ? 'Loading…' : 'Load more'}
        </button>
      )}
      {loadError && <p role="alert" className="px-2 py-1 text-[12px]" style={{ color: 'var(--error)' }}>Couldn&apos;t load more documents.</p>}
      {actionError && <p role="alert" className="px-2 py-1 text-[12px]" style={{ color: 'var(--error)' }}>{actionError}</p>}
      {onLink && <button type="button" onClick={onLink}
        className="deft-control deft-control-sm mt-2 flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left hover:bg-[var(--bg-hover)]" style={{ color: 'var(--primary)' }}>
        <Plus size={14} strokeWidth={1.8} /> <span className="text-[13px] font-medium">Link a document</span>
      </button>}
    </div>
  );
}

const PICKER_COPY: Record<LinkedDocumentTarget, DocumentPickerCopy> = {
  project: {
    title: 'Link a document',
    description: `Pick up to ${LINK_BATCH} documents to link to this project. Linking doesn't share them.`,
    confirm: (count) => (count > 1 ? `Link ${count} documents` : 'Link'),
  },
  task: {
    title: 'Link a document',
    description: `Pick up to ${LINK_BATCH} documents to link to this task. Linking doesn't share them.`,
    confirm: (count) => (count > 1 ? `Link ${count} documents` : 'Link'),
  },
};

/** Links them one after the other. Answers what went wrong last; undefined when the session ended meanwhile: the rest is not linked. */
export async function linkInTurn(path: string, picked: Array<{ id: string }>): Promise<string | null | undefined> {
  let failure: string | null = null;
  const held = sessionHeld();
  for (const doc of picked) {
    if (!held()) return undefined;
    try {
      const res = await api.post(path, { document_id: doc.id });
      if (!res.ok) failure = await errorText(res, 'Could not link the document');
    } catch {
      failure = 'Could not link the document';
    }
  }
  return held() ? failure : undefined;
}

/** The linked documents of a project or a task, with linking and removing where the viewer may (`canLink`). */
export function LinkedDocuments({ sessionScope, kind, id, state, names, canLink = true }: {
  canLink?: boolean; sessionScope: SessionScope; kind: LinkedDocumentTarget; id: string; state: LinkedDocumentsState; names: ReadonlyMap<string, string>;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const path = `${targetPath(kind, id)}/documents`;

  const link = async (picked: PickedDocument[]) => {
    setActionError(null);
    const failure = await linkInTurn(path, picked);
    if (failure === undefined) return;
    setActionError(failure);
    await state.refresh();
  };

  const remove = async (doc: LinkedDocumentRow) => {
    setBusyId(doc.id);
    setActionError(null);
    try {
      const res = await api.delete(`${path}/${enc(doc.id)}`);
      // A link that is already gone is what was asked for.
      if (!res.ok && res.status !== 404) setActionError(await errorText(res, 'Could not remove the link'));
    } catch {
      setActionError('Could not remove the link');
    } finally {
      setBusyId(null);
      await state.refresh();
    }
  };

  const picked = state.docs.map((doc) => ({ id: doc.id, title: doc.title }));
  return (
    <>
      <LinkedDocumentsView
        kind={kind} docs={state.docs} names={names} loaded={state.first !== undefined} loadError={Boolean(state.error)}
        hasMore={state.hasMore} loadingMore={state.loadingMore} busyId={busyId} actionError={actionError}
        onRemove={canLink ? (doc) => { void remove(doc); } : undefined} onLoadMore={state.loadMore} onLink={canLink ? () => setPickerOpen(true) : undefined}
        onRetry={() => { void state.refresh(); }}
      />
      {canLink && pickerOpen && (
        <DocumentPicker sessionScope={sessionScope} alreadyPicked={picked} max={picked.length + LINK_BATCH} copy={PICKER_COPY[kind]}
          onPick={(documents) => { void link(documents); }} onClose={() => setPickerOpen(false)} />
      )}
    </>
  );
}
