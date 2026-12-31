'use client';

// Collapsible Subpages section rendered below a document's body (outside the
// editor, only for visible drives). Loads the scoped drive tree on expansion
// and checks editable, unfrozen drive rights before offering "+ Add subpage".

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import useSWR, { useSWRConfig } from 'swr';
import { ChevronRight, FileText } from 'lucide-react';
import { api } from '@/lib/api';
import { atMostOnceEvery } from '@/lib/at-most-once-a-second';
import { getSocket } from '@/lib/socket';
import { HttpError } from '@/lib/drive-actions';
import {
  buildDriveTree,
  type DocumentDto,
  type DriveListItem,
  type DriveTreeNode,
  type FolderDto,
} from '@/lib/drive-tree';
import {
  drivesListKey,
  driveTreeListKey,
  fetchScopedJson,
  sendWrite,
  type SessionScope,
} from './document-keys';

type DriveTreeResponse = {
  folders: FolderDto[];
  documents: DocumentDto[];
};

type DrivesListResponse = {
  drives: DriveListItem[];
};

type CreateDocumentResponse = {
  document?: {
    id?: unknown;
  };
};

type DocumentSubpagesProps = {
  documentId: string;
  driveId: string;
  scope: SessionScope;
  canEdit: boolean;
  paused: boolean;
  onSubpageCreated: () => void;
  onNavigate: (href: string) => void;
};

function isAccessRefusal(error: unknown): boolean {
  if (!(error instanceof HttpError)) {
    return false;
  }
  return error.status === 401 || error.status === 403 || error.status === 404;
}

function isAccessRefusalStatus(status: number | null): boolean {
  return status === 401 || status === 403 || status === 404;
}

function isEditableUnfrozenDrive(drive: DriveListItem | undefined): boolean {
  if (!drive) {
    return false;
  }
  return (drive.role === 'edit' || drive.role === 'full') && !drive.frozen;
}

function findDocumentNode(nodes: DriveTreeNode[], documentId: string): DriveTreeNode | null {
  for (const node of nodes) {
    if (node.type === 'document' && node.id === documentId) {
      return node;
    }
    if (node.children.length > 0) {
      const found = findDocumentNode(node.children, documentId);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

function findCurrentDocumentNode(
  tree: DriveTreeResponse,
  documentId: string,
): DriveTreeNode | null {
  const folders = Array.isArray(tree.folders) ? tree.folders : [];
  const documents = Array.isArray(tree.documents) ? tree.documents : [];
  const roots = buildDriveTree({ folders, documents });
  return findDocumentNode(roots, documentId);
}

export function DocumentSubpages({
  documentId,
  driveId,
  scope,
  canEdit,
  paused,
  onSubpageCreated,
  onNavigate,
}: DocumentSubpagesProps) {
  const panelId = useId();
  const accessNoteId = useId();
  const [expanded, setExpanded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const creatingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const { cache } = useSWRConfig();
  const keepLoaded = expanded || creating;
  const treeKey = keepLoaded ? driveTreeListKey(scope, driveId) : null;
  const tree = useSWR<DriveTreeResponse>(treeKey, fetchScopedJson, {
    shouldRetryOnError: false,
    revalidateIfStale: false,
  });

  // The open list reads again when a page of its drive changes (first at once,
  // then at most once a second) and whenever the list is reopened.
  const mutateTreeRef = useRef(tree.mutate);
  const reopenRef = useRef(false);
  useEffect(() => {
    mutateTreeRef.current = tree.mutate;
  });
  useEffect(() => {
    if (!expanded || !scope) return;
    const cached = treeKey ? cache.get(treeKey) : undefined;
    const needsRefresh = reopenRef.current || cached?.data !== undefined || cached?.error !== undefined;
    reopenRef.current = false;
    if (needsRefresh) void mutateTreeRef.current();
    const token = api.getAccessToken();
    if (!token) return;
    const socket = getSocket(token);
    const readLater = atMostOnceEvery(() => {
      void mutateTreeRef.current();
    });
    const onUpdated = (payload: unknown) => {
      if (!payload || typeof payload !== 'object' || (payload as { drive_id?: unknown }).drive_id !== driveId) return;
      readLater.trigger();
    };
    socket.on('document:updated', onUpdated);
    return () => {
      readLater.cancel();
      socket.off('document:updated', onUpdated);
    };
  }, [expanded, scope, driveId, treeKey, cache]);

  const drivesKey = keepLoaded && canEdit ? drivesListKey(scope) : null;
  const drives = useSWR<DrivesListResponse>(drivesKey, fetchScopedJson, {
    shouldRetryOnError: false,
  });

  const listedDrive = useMemo(() => {
    const list = drives.data?.drives;
    if (!Array.isArray(list)) {
      return undefined;
    }
    return list.find((item: DriveListItem) => item.id === driveId);
  }, [drives.data, driveId]);

  const currentDocumentNode = useMemo(() => {
    if (!tree.data || tree.error) {
      return null;
    }
    return findCurrentDocumentNode(tree.data, documentId);
  }, [tree.data, tree.error, documentId]);

  const subpages = useMemo(() => {
    if (!currentDocumentNode) {
      return [];
    }
    return currentDocumentNode.children.filter((child: DriveTreeNode) => child.type === 'document');
  }, [currentDocumentNode]);

  const canAddSubpage = expanded
    && canEdit
    && currentDocumentNode !== null
    && !tree.error
    && !drives.error
    && isEditableUnfrozenDrive(listedDrive);

  const toggleExpanded = () => {
    const next = !expanded;
    setExpanded(next);
    if (!next) {
      reopenRef.current = true;
      setWriteError(null);
    }
  };

  const handleAddSubpage = async () => {
    if (paused || creatingRef.current || !canAddSubpage) {
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    setWriteError(null);
    try {
      const outcome = await sendWrite<CreateDocumentResponse>(
        () => api.post('/api/documents', {
          drive_id: driveId,
          parent_document_id: documentId,
        }),
        'Could not create the subpage.',
      );
      if (!outcome.ok) {
        if (mountedRef.current) {
          setWriteError(outcome.refusal.message);
        }
        if (isAccessRefusalStatus(outcome.refusal.status)) {
          await Promise.allSettled([tree.mutate(), drives.mutate()]);
        }
        return;
      }
      const rawId = outcome.body?.document?.id;
      const createdId = typeof rawId === 'string' ? rawId.trim() : '';
      if (!createdId) {
        if (mountedRef.current) {
          setWriteError('Could not open the new subpage.');
        }
        return;
      }
      onSubpageCreated();
      if (!mountedRef.current) {
        return;
      }
      onNavigate(`/d/${encodeURIComponent(createdId)}`);
    } finally {
      creatingRef.current = false;
      if (mountedRef.current) {
        setCreating(false);
      }
    }
  };

  const renderBody = () => {
    if (tree.error) {
      if (isAccessRefusal(tree.error)) {
        return (
          <p
            role="alert"
            className="py-1 text-[13px]"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            You don&apos;t have access to view subpages.
          </p>
        );
      }
      return (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 py-1 text-[13px]"
          style={{ color: 'var(--on-surface-variant)' }}
        >
          <span>Couldn&apos;t load subpages.</span>
          <button
            type="button"
            onClick={() => {
              void tree.mutate();
            }}
            disabled={tree.isValidating}
            className="deft-btn deft-btn-secondary deft-btn-sm"
          >
            Try again
          </button>
        </div>
      );
    }

    if (!tree.data) {
      return (
        <div
          role="status"
          aria-busy="true"
          aria-label="Loading subpages"
          className="flex flex-col gap-2 py-1"
        >
          <div aria-hidden="true" className="skeleton h-8 w-3/5" />
          <div aria-hidden="true" className="skeleton h-8 w-2/5" />
        </div>
      );
    }

    if (subpages.length === 0) {
      return (
        <p
          className="py-1 text-[13px]"
          style={{ color: 'var(--outline)' }}
        >
          No subpages yet.
        </p>
      );
    }

    return (
      <ul className="m-0 flex min-w-0 list-none flex-col gap-0.5 p-0">
        {subpages.map((subpage: DriveTreeNode) => {
          const label = subpage.title.trim() || 'Untitled';
          return (
            <li key={subpage.id} className="min-w-0">
              <Link
                href={`/d/${encodeURIComponent(subpage.id)}`}
                className="deft-list-row flex min-h-[44px] w-full min-w-0 items-center gap-2.5 text-[14px]"
              >
                {subpage.icon ? (
                  <span aria-hidden="true" className="shrink-0 leading-none">
                    {subpage.icon}
                  </span>
                ) : (
                  <FileText
                    size={15}
                    strokeWidth={1.75}
                    aria-hidden="true"
                    className="shrink-0"
                    style={{ color: 'var(--on-surface-variant)' }}
                  />
                )}
                <span className="min-w-0 flex-1 truncate">{label}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    );
  };

  return (
    <section
      aria-label="Subpages"
      data-print-hide=""
      className="mt-8 border-t border-[var(--ghost-border)] pt-4 print:hidden"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          aria-controls={panelId}
          className="deft-btn deft-btn-ghost deft-btn-sm"
        >
          <ChevronRight
            size={14}
            strokeWidth={1.75}
            aria-hidden="true"
            className={`transition-transform ${expanded ? 'rotate-90' : ''}`}
          />
          <span>Subpages</span>
        </button>
        {canAddSubpage && (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2.5 gap-y-1">
            <span
              id={accessNoteId}
              className="text-[12px]"
              style={{ color: 'var(--on-surface-variant)' }}
            >
              Starts with this page&apos;s access
            </span>
            <button
              type="button"
              onClick={() => {
                void handleAddSubpage();
              }}
              disabled={paused || creating}
              aria-busy={creating || undefined}
              aria-describedby={accessNoteId}
              className="deft-btn deft-btn-secondary deft-btn-sm"
            >
              {creating ? 'Adding…' : '+ Add subpage'}
            </button>
          </div>
        )}
      </div>
      {expanded && (
        <div id={panelId} className="mt-3 flex min-w-0 flex-col gap-2">
          {writeError && (
            <p
              role="alert"
              className="break-words text-[12px]"
              style={{ color: 'var(--error)' }}
            >
              {writeError}
            </p>
          )}
          {renderBody()}
        </div>
      )}
    </section>
  );
}
