'use client';

// Moving a document from its ⋯ menu:
// POST /api/documents/:id/move { drive_id, folder_id, parent_document_id }.
// The move needs edit on the document and on both drives, so only drives the
// viewer can edit and that are not frozen are offered; its sub-pages move with
// it. Moving into a private drive can take access away from people who had it
// through the old drive, and moving into or out of a chat-linked folder changes
// who can open what is inside. Drive and Place use the shared MenuSelect.

import { useEffect, useMemo, useRef, useState } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { api } from '@/lib/api';
import { driveTreeKey, HttpError } from '@/lib/drive-actions';
import {
  driveLabel,
  type DocumentDto,
  type DriveListItem,
  type FolderDto,
} from '@/lib/drive-tree';
import {
  buildPlaceOptions,
  initialPlaceForDrive,
  isPlaceStale,
  isUnchangedPlacement,
  movePayloadOf,
  pickChatFolderProbeId,
  TOP_PLACE,
  type DocumentKind,
  type DocumentPlacement,
  type PlaceKey,
  type PlaceOption,
} from '@/lib/document-place';
import { PAUSED_WRITE_MESSAGE } from '@/lib/paused-notice';
import { AppDialog } from '@/components/overlay-primitives';
import { MenuSelect } from '@/components/controls/menu-select';
import {
  docFolderContentsKey,
  driveTreeListKey,
  drivesListKey,
  fetchScopedJson,
  sendWrite,
  type SessionScope,
} from './document-keys';

/** The drives a document can move into: ones the viewer can edit that aren't frozen. */
export function moveTargets(drives: DriveListItem[]): DriveListItem[] {
  return drives.filter((drive) => (drive.role === 'edit' || drive.role === 'full') && !drive.frozen);
}

type DriveTreeResponse = {
  folders?: FolderDto[];
  documents?: DocumentDto[];
};

type FolderContentsResponse = {
  chat_folders?: {
    inside?: number;
    in_drive?: boolean;
  };
};

export type DocumentMoveDialogProps = {
  documentId: string;
  scope: SessionScope;
  currentDriveId: string;
  currentFolderId?: string | null;
  currentParentDocumentId?: string | null;
  kind?: DocumentKind;
  paused?: boolean;
  /** `linksWorkAgain`: its links for people outside had stopped, and the move made them work again. */
  onMoved: (linksWorkAgain: boolean) => void;
  onClose: () => void;
};

const UNSELECTED_PLACE = '' as const;
const TOP_ONLY_OPTIONS: readonly PlaceOption[] = [
  { value: TOP_PLACE, label: 'Top of the drive' },
];
const PAUSED_DIALOG_MESSAGE = 'This workspace is paused. Nothing can be moved right now.';
const CHAT_FOLDER_ACCESS_NOTE = 'A chat has a folder in this drive. Moving into or out of it changes who can open what is inside.';

function isAccessRefusalStatus(status: number | null | undefined): boolean {
  return status === 401 || status === 403 || status === 404;
}

function isAccessRefusalError(error: unknown): error is HttpError {
  return error instanceof HttpError && isAccessRefusalStatus(error.status);
}

function isPausedFetchError(error: unknown): boolean {
  return error instanceof HttpError && error.status === 503 && error.code === 'PAUSED';
}

function isConflictRefusal(status: number | null, code: string | null): boolean {
  return status === 409
    || code === 'FOLDER_NOT_IN_DRIVE'
    || code === 'PARENT_NOT_IN_DRIVE';
}

function isPausedRefusalResult(status: number | null, code: string | null): boolean {
  return status === 503 && code === 'PAUSED';
}

function accessRefusalMessage(
  status: number,
  context: 'drives' | 'tree' | 'move',
): string {
  if (status === 401) {
    return 'Your session expired. Sign in again to move this document.';
  }
  if (context === 'drives') {
    return 'You don’t have access to your drives.';
  }
  if (context === 'tree') {
    return 'You don’t have access to this drive.';
  }
  if (status === 403) {
    return 'You need edit access to this document and to both drives to move it.';
  }
  return 'This document or drive is no longer available.';
}

export function DocumentMoveDialog(props: DocumentMoveDialogProps) {
  return <DocumentMoveDialogContent key={props.scope ?? ''} {...props} />;
}

function DocumentMoveDialogContent({
  documentId,
  scope,
  currentDriveId,
  currentFolderId = null,
  currentParentDocumentId = null,
  kind = 'document',
  paused = false,
  onMoved,
  onClose,
}: DocumentMoveDialogProps) {
  const { mutate: mutateCache } = useSWRConfig();

  const origin = useMemo<DocumentPlacement>(() => ({
    driveId: currentDriveId,
    folderId: currentFolderId,
    parentDocumentId: currentParentDocumentId,
  }), [currentDriveId, currentFolderId, currentParentDocumentId]);

  const [userSelection, setUserSelection] = useState<{
    driveId: string;
    place: PlaceKey | typeof UNSELECTED_PLACE;
  } | null>(null);
  const [explicitTopDriveId, setExplicitTopDriveId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reloadingTree, setReloadingTree] = useState(false);
  const [pausedRefused, setPausedRefused] = useState(false);
  const [accessRefusal, setAccessRefusal] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const driveId = userSelection ? userSelection.driveId : currentDriveId;
  const place = userSelection
    ? userSelection.place
    : initialPlaceForDrive(currentDriveId, origin);

  const drivesKey = drivesListKey(scope);
  const drives = useSWR<{ drives: DriveListItem[] }>(
    drivesKey,
    fetchScopedJson,
    {
      shouldRetryOnError: (err: unknown) => !isAccessRefusalError(err) && !isPausedFetchError(err),
      onError: (err: unknown) => {
        if (isPausedFetchError(err)) {
          setPausedRefused(true);
          return;
        }
        if (isAccessRefusalError(err)) {
          setUserSelection({ driveId, place: UNSELECTED_PLACE });
          setExplicitTopDriveId(null);
          setAccessRefusal(accessRefusalMessage(err.status, 'drives'));
          if (err.status === 401 && drivesKey) {
            void mutateCache(drivesKey, undefined, { revalidate: false });
          }
        }
      },
    },
  );

  const drivesAccessError = isAccessRefusalError(drives.error) ? drives.error : null;
  const drivesPausedError = isPausedFetchError(drives.error);
  const drivesAccessDenied = drivesAccessError !== null;
  const drivesTransientError = Boolean(drives.error && !drivesAccessDenied && !drivesPausedError);
  const drivesReady = Boolean(drives.data) && !drives.error;

  const targets = useMemo(() => {
    if (!drivesReady || accessRefusal || !Array.isArray(drives.data?.drives)) {
      return [];
    }
    return moveTargets(drives.data.drives);
  }, [drivesReady, accessRefusal, drives.data]);

  const chosen = useMemo(
    () => targets.find((drive) => drive.id === driveId) ?? null,
    [targets, driveId],
  );

  const treeKey = chosen && !drivesAccessDenied && !accessRefusal
    ? driveTreeListKey(scope, chosen.id)
    : null;
  const tree = useSWR<DriveTreeResponse>(
    treeKey,
    fetchScopedJson,
    {
      shouldRetryOnError: (err: unknown) => !isAccessRefusalError(err) && !isPausedFetchError(err),
      onError: (err: unknown) => {
        if (isPausedFetchError(err)) {
          setPausedRefused(true);
          return;
        }
        if (isAccessRefusalError(err)) {
          setUserSelection({ driveId, place: UNSELECTED_PLACE });
          setExplicitTopDriveId(null);
          setAccessRefusal(accessRefusalMessage(err.status, 'tree'));
          if (err.status === 401) {
            void drives.mutate(undefined, { revalidate: false });
          } else {
            void drives.mutate();
          }
        }
      },
    },
  );

  const treeAccessError = isAccessRefusalError(tree.error) ? tree.error : null;
  const treePausedError = isPausedFetchError(tree.error);
  const treeAccessDenied = treeAccessError !== null;
  const treeTransientError = Boolean(tree.error && !treeAccessDenied && !treePausedError);
  const treeReady = Boolean(tree.data) && !tree.error;

  const allChoicesClearedMessage = accessRefusal
    ?? (drivesAccessError ? accessRefusalMessage(drivesAccessError.status, 'drives') : null)
    ?? (treeAccessError ? accessRefusalMessage(treeAccessError.status, 'tree') : null);

  const effectivePaused = paused || pausedRefused || drivesPausedError || treePausedError;

  const probeFolderId = useMemo(() => {
    if (
      !chosen
      || !treeReady
      || !tree.data
      || allChoicesClearedMessage
      || treeAccessDenied
      || treePausedError
      || effectivePaused
      || reloadingTree
    ) {
      return null;
    }
    const folders = Array.isArray(tree.data.folders) ? tree.data.folders : [];
    return pickChatFolderProbeId(folders);
  }, [
    chosen,
    treeReady,
    tree.data,
    allChoicesClearedMessage,
    treeAccessDenied,
    treePausedError,
    effectivePaused,
    reloadingTree,
  ]);

  const folderContentsKey = probeFolderId ? docFolderContentsKey(scope, probeFolderId) : null;
  const folderContents = useSWR<FolderContentsResponse>(
    folderContentsKey,
    fetchScopedJson,
    {
      dedupingInterval: 0,
      shouldRetryOnError: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
    },
  );
  const hasChatFolderInDrive = Boolean(
    probeFolderId
    && !folderContents.error
    && !folderContents.isValidating
    && folderContents.data?.chat_folders?.in_drive === true,
  );

  const placeOptions = useMemo<readonly PlaceOption[]>(() => {
    if (!chosen || allChoicesClearedMessage || treeAccessDenied || treePausedError) {
      return [];
    }
    if (treeTransientError) {
      return TOP_ONLY_OPTIONS;
    }
    if (!treeReady || !tree.data) {
      return [];
    }
    const folders = Array.isArray(tree.data.folders) ? tree.data.folders : [];
    const documents = Array.isArray(tree.data.documents) ? tree.data.documents : [];
    return buildPlaceOptions({
      folders,
      documents,
      movingDocumentId: documentId,
      movingKind: kind,
    });
  }, [
    chosen,
    allChoicesClearedMessage,
    treeAccessDenied,
    treePausedError,
    treeTransientError,
    treeReady,
    tree.data,
    documentId,
    kind,
  ]);

  const explicitTopChosen = Boolean(
    chosen && treeTransientError && explicitTopDriveId === chosen.id && place === TOP_PLACE,
  );
  const stale = treeReady && place !== UNSELECTED_PLACE && isPlaceStale(place, placeOptions);
  const hasValidPlace = treeReady
    ? place !== UNSELECTED_PLACE && !stale
    : explicitTopChosen;
  const selectedPlace: PlaceKey | null = hasValidPlace && place !== UNSELECTED_PLACE
    ? place
    : null;
  const displayedPlace: PlaceKey | typeof UNSELECTED_PLACE = selectedPlace ?? UNSELECTED_PLACE;
  const unchanged = Boolean(
    chosen && selectedPlace && isUnchangedPlacement(origin, chosen.id, selectedPlace),
  );
  const canSelectPlace = Boolean(chosen)
    && !allChoicesClearedMessage
    && !treeAccessDenied
    && !treePausedError
    && !busy
    && !reloadingTree
    && (treeReady || treeTransientError);
  const canMove = Boolean(chosen)
    && selectedPlace !== null
    && !unchanged
    && !busy
    && !reloadingTree
    && !effectivePaused
    && !allChoicesClearedMessage
    && !treeAccessDenied;

  const handleClose = () => {
    if (busyRef.current || busy) {
      return;
    }
    onClose();
  };

  const reloadTree = async () => {
    if (reloadingTree || busyRef.current) {
      return;
    }
    setReloadingTree(true);
    try {
      await tree.mutate();
    } catch {
      // SWR records any revalidation error on tree.error.
    } finally {
      if (mountedRef.current) {
        setReloadingTree(false);
      }
    }
  };

  const handleDriveChange = (nextDriveId: string) => {
    if (busyRef.current || busy || reloadingTree) {
      return;
    }
    if (nextDriveId === origin.driveId) {
      setUserSelection(null);
    } else {
      setUserSelection({
        driveId: nextDriveId,
        place: initialPlaceForDrive(nextDriveId, origin),
      });
    }
    setExplicitTopDriveId(null);
    setError(null);
  };

  const handlePlaceChange = (nextPlace: PlaceKey | typeof UNSELECTED_PLACE) => {
    if (!nextPlace || !chosen || busyRef.current || busy || reloadingTree) {
      return;
    }
    if (!treeTransientError && isUnchangedPlacement(origin, chosen.id, nextPlace)) {
      setUserSelection(null);
    } else {
      setUserSelection({ driveId: chosen.id, place: nextPlace });
    }
    setError(null);
    if (treeTransientError && nextPlace === TOP_PLACE) {
      setExplicitTopDriveId(chosen.id);
    }
  };

  const move = async () => {
    if (!chosen || !selectedPlace || !canMove || busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const targetDriveId = chosen.id;
    const payload = movePayloadOf(targetDriveId, selectedPlace);
    let outcome: Awaited<ReturnType<typeof sendWrite<{ links_work_again?: boolean }>>>;
    try {
      outcome = await sendWrite<{ links_work_again?: boolean }>(
        () => api.post(`/api/documents/${encodeURIComponent(documentId)}/move`, payload),
        'Could not move the document',
      );
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }

    if (!mountedRef.current) {
      return;
    }

    if (!outcome.ok) {
      const { status, code, message } = outcome.refusal;
      if (isPausedRefusalResult(status, code)) {
        setPausedRefused(true);
        setError(PAUSED_WRITE_MESSAGE);
        return;
      }
      if (status !== null && isAccessRefusalStatus(status)) {
        setUserSelection({ driveId: targetDriveId, place: UNSELECTED_PLACE });
        setExplicitTopDriveId(null);
        setAccessRefusal(accessRefusalMessage(status, 'move'));
        if (status === 401) {
          void drives.mutate(undefined, { revalidate: false });
        } else {
          void drives.mutate();
        }
        return;
      }
      if (isConflictRefusal(status, code)) {
        setUserSelection({ driveId: targetDriveId, place: UNSELECTED_PLACE });
        setExplicitTopDriveId(null);
        setError(
          code === 'MOVE_CYCLE'
            ? 'A page can’t move under itself or one of its sub-pages. Choose a new place.'
            : 'That place is no longer available. Choose a new place to move this document.',
        );
        await reloadTree();
        return;
      }
      setError(message);
      return;
    }

    const affectedDrives = [...new Set([currentDriveId, targetDriveId])];
    for (const id of affectedDrives) {
      const scopedTreeKey = driveTreeListKey(scope, id);
      if (scopedTreeKey) {
        void mutateCache(scopedTreeKey);
      }
      void mutateCache(driveTreeKey(id));
    }

    onMoved(outcome.body.links_work_again === true);
    onClose();
  };

  const driveOptions = targets.map((drive) => ({
    value: drive.id,
    label: driveLabel(drive),
  }));
  const label = 'flex min-w-0 flex-col gap-1 text-[12px] [&>button]:w-full [&>button]:min-w-0';

  return (
    <AppDialog
      onClose={handleClose}
      title="Move document"
      description="Its sub-pages move with it. People who could open it only through the old drive may lose access."
      footer={(
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={handleClose}
            disabled={busy}
            className="deft-btn deft-btn-ghost"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => {
              void move();
            }}
            disabled={!canMove}
            aria-busy={busy || undefined}
            className="deft-btn deft-btn-primary"
          >
            {busy ? 'Moving…' : 'Move'}
          </button>
        </div>
      )}
    >
      <div className="flex min-w-0 flex-col gap-3">
        {allChoicesClearedMessage ? (
          <p
            role="alert"
            className="break-words text-[13px]"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            {allChoicesClearedMessage}
          </p>
        ) : drivesPausedError ? (
          <p
            role="alert"
            className="break-words text-[13px]"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            {PAUSED_DIALOG_MESSAGE}
          </p>
        ) : drivesTransientError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-3 text-[13px]"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            <span>Could not load your drives.</span>
            <button
              type="button"
              onClick={() => {
                void drives.mutate();
              }}
              disabled={drives.isValidating}
              className="deft-btn deft-btn-secondary deft-btn-sm"
            >
              {drives.isValidating ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        ) : !drivesReady ? (
          <div role="status" aria-label="Loading your drives" className="flex flex-col gap-3">
            <div aria-hidden="true" className="skeleton h-9 w-full" />
            <div aria-hidden="true" className="skeleton h-9 w-full" />
          </div>
        ) : targets.length === 0 ? (
          <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
            There is no drive you can move this document into.
          </p>
        ) : (
          <>
            <div className={label} style={{ color: 'var(--on-surface-variant)' }}>
              <span aria-hidden="true">Drive</span>
              <MenuSelect
                value={chosen ? chosen.id : ''}
                options={driveOptions}
                onChange={handleDriveChange}
                ariaLabel="Drive"
                disabled={busy || reloadingTree}
                fullWidth
                renderValue={(option) => option?.label ?? 'Choose a drive'}
              />
            </div>
            {chosen && !treeAccessDenied && !treePausedError && (
              <div className={label} style={{ color: 'var(--on-surface-variant)' }}>
                <span aria-hidden="true">Place</span>
                <MenuSelect<PlaceKey | typeof UNSELECTED_PLACE>
                  value={displayedPlace}
                  options={placeOptions}
                  onChange={handlePlaceChange}
                  ariaLabel="Place"
                  disabled={!canSelectPlace}
                  fullWidth
                  menuWidth={360}
                  renderValue={(option) => {
                    if (option) {
                      return option.label;
                    }
                    if (!treeReady && !treeTransientError) {
                      return 'Loading places…';
                    }
                    if (reloadingTree) {
                      return 'Loading places…';
                    }
                    return 'Choose a place';
                  }}
                />
              </div>
            )}
            {hasChatFolderInDrive && (
              <p
                className="break-words text-[13px] leading-relaxed"
                style={{ color: 'var(--on-surface-variant)' }}
              >
                {CHAT_FOLDER_ACCESS_NOTE}
              </p>
            )}
            {chosen && treePausedError && (
              <p
                role="alert"
                className="break-words text-[13px]"
                style={{ color: 'var(--on-surface-variant)' }}
              >
                {PAUSED_DIALOG_MESSAGE}
              </p>
            )}
            {chosen && treeTransientError && (
              <div
                role="alert"
                className="flex flex-wrap items-center gap-3 text-[13px]"
                style={{ color: 'var(--on-surface-variant)' }}
              >
                <span className="min-w-0 flex-1 basis-52">
                  Couldn&apos;t load the folders and pages of this drive. You can still choose Top of the drive or retry.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void reloadTree();
                  }}
                  disabled={reloadingTree || tree.isValidating}
                  className="deft-btn deft-btn-secondary deft-btn-sm"
                >
                  {reloadingTree || tree.isValidating ? 'Retrying…' : 'Retry'}
                </button>
              </div>
            )}
            {chosen && treeReady && stale && !error && (
              <p
                className="break-words text-[12px]"
                style={{ color: 'var(--on-surface-variant)' }}
              >
                That place is no longer available. Choose a new place to move this document.
              </p>
            )}
          </>
        )}
        {effectivePaused && !error && !allChoicesClearedMessage && !drivesPausedError && !treePausedError && (
          <p
            role="status"
            className="break-words text-[12px]"
            style={{ color: 'var(--on-surface-variant)' }}
          >
            {PAUSED_DIALOG_MESSAGE}
          </p>
        )}
        {error && !allChoicesClearedMessage && !treeAccessDenied && (
          <p
            role="alert"
            className="break-words text-[12px] [overflow-wrap:anywhere]"
            style={{ color: 'var(--error)' }}
          >
            {error}
          </p>
        )}
      </div>
    </AppDialog>
  );
}
