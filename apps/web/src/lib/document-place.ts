// Placement helpers for moving a document or spreadsheet to top, folder, or parent page.
import {
  buildDriveTree,
  type DocumentDto,
  type DriveTreeNode,
  type FolderDto,
} from './drive-tree';

export type DocumentKind = 'document' | 'spreadsheet';

export type DocumentPlacement = {
  driveId: string;
  folderId: string | null;
  parentDocumentId: string | null;
};

export type PlaceKey = 'top' | `folder:${string}` | `page:${string}`;

export type PlaceOption = {
  value: PlaceKey;
  label: string;
  group?: 'Folders' | 'Pages';
};

export type MoveDocumentPayload = {
  drive_id: string;
  folder_id: string | null;
  parent_document_id: string | null;
};

export const TOP_PLACE: PlaceKey = 'top';

export function placeKeyOf(placement: {
  folderId: string | null;
  parentDocumentId: string | null;
}): PlaceKey {
  if (placement.parentDocumentId) {
    return `page:${placement.parentDocumentId}`;
  }
  if (placement.folderId) {
    return `folder:${placement.folderId}`;
  }
  return TOP_PLACE;
}

export function initialPlaceForDrive(
  targetDriveId: string,
  origin: DocumentPlacement,
): PlaceKey {
  if (targetDriveId === origin.driveId) {
    return placeKeyOf(origin);
  }
  return TOP_PLACE;
}

export function movingSubtreeIds(
  documents: readonly DocumentDto[],
  movingId: string,
): Set<string> {
  const byParent = new Map<string, string[]>();
  for (const doc of documents) {
    if (!doc.parent_document_id) {
      continue;
    }
    const list = byParent.get(doc.parent_document_id);
    if (list) {
      list.push(doc.id);
    } else {
      byParent.set(doc.parent_document_id, [doc.id]);
    }
  }
  const excluded = new Set<string>([movingId]);
  const queue = [movingId];
  for (let i = 0; i < queue.length; i += 1) {
    const children = byParent.get(queue[i]!) ?? [];
    for (const id of children) {
      if (!excluded.has(id)) {
        excluded.add(id);
        queue.push(id);
      }
    }
  }
  return excluded;
}

export function buildPlaceOptions({
  folders,
  documents,
  movingDocumentId,
  movingKind = 'document',
}: {
  folders: readonly FolderDto[];
  documents: readonly DocumentDto[];
  movingDocumentId: string;
  movingKind?: DocumentKind;
}): PlaceOption[] {
  const allowPages = movingKind !== 'spreadsheet';
  const excluded = movingSubtreeIds(documents, movingDocumentId);
  const folderOptions: PlaceOption[] = [];
  const pageOptions: PlaceOption[] = [];
  const visited = new Set<string>();

  const walk = (nodes: readonly DriveTreeNode[], path: readonly string[]) => {
    for (const node of nodes) {
      const nodeKey = `${node.type}:${node.id}`;
      if (visited.has(nodeKey)) {
        continue;
      }
      visited.add(nodeKey);
      if (node.type === 'folder') {
        const nextPath = [...path, node.title.trim() || 'Untitled folder'];
        folderOptions.push({
          value: `folder:${node.id}`,
          label: nextPath.join(' / '),
          group: 'Folders',
        });
        walk(node.children, nextPath);
      } else if (node.type === 'document' && allowPages && !excluded.has(node.id)) {
        const nextPath = [...path, node.title.trim() || 'Untitled'];
        if (node.kind !== 'spreadsheet') {
          pageOptions.push({
            value: `page:${node.id}`,
            label: nextPath.join(' / '),
            group: 'Pages',
          });
        }
        walk(node.children, nextPath);
      }
    }
  };

  walk(buildDriveTree({ folders: [...folders], documents: [...documents] }), []);
  return [
    { value: TOP_PLACE, label: 'Top of the drive' },
    ...folderOptions,
    ...(allowPages ? pageOptions : []),
  ];
}

export function isPlaceStale(
  selected: PlaceKey,
  options: readonly PlaceOption[],
): boolean {
  return !options.some((option) => option.value === selected);
}

export function isUnchangedPlacement(
  origin: DocumentPlacement,
  targetDriveId: string,
  place: PlaceKey,
): boolean {
  return targetDriveId === origin.driveId && place === placeKeyOf(origin);
}

export function movePayloadOf(
  driveId: string,
  place: PlaceKey,
): MoveDocumentPayload {
  if (place.startsWith('folder:')) {
    return {
      drive_id: driveId,
      folder_id: place.slice(7),
      parent_document_id: null,
    };
  }
  if (place.startsWith('page:')) {
    return {
      drive_id: driveId,
      folder_id: null,
      parent_document_id: place.slice(5),
    };
  }
  return {
    drive_id: driveId,
    folder_id: null,
    parent_document_id: null,
  };
}

/** Picks one stable folder id (preferring a leaf folder) to inspect drive-level chat-folder links. */
export function pickChatFolderProbeId(folders: readonly FolderDto[]): string | null {
  if (folders.length === 0) {
    return null;
  }
  const parentIds = new Set<string>();
  for (const folder of folders) {
    if (folder.parent_folder_id) {
      parentIds.add(folder.parent_folder_id);
    }
  }
  const leaf = folders.find((folder) => !parentIds.has(folder.id));
  return (leaf ?? folders[0])!.id;
}
