import assert from 'node:assert/strict';
import test from 'node:test';
import type { DocumentDto, FolderDto } from './drive-tree';
import {
  buildPlaceOptions,
  initialPlaceForDrive,
  isPlaceStale,
  isUnchangedPlacement,
  movePayloadOf,
  movingSubtreeIds,
  pickChatFolderProbeId,
  placeKeyOf,
  TOP_PLACE,
  type DocumentPlacement,
} from './document-place';

const folder = (
  id: string,
  name: string,
  parent_folder_id: string | null = null,
  position = 0,
): FolderDto => ({
  id,
  name,
  parent_folder_id,
  position,
});

const doc = (
  id: string,
  title: string,
  over: Partial<Omit<DocumentDto, 'id' | 'title'>> = {},
): DocumentDto => ({
  id,
  title,
  kind: 'document',
  icon: null,
  folder_id: null,
  parent_document_id: null,
  position: 0,
  updated_at: '2026-12-01T00:00:00Z',
  ...over,
});

test('document-place: flattens folders and pages into grouped options and prunes self + deep subtree', () => {
  const folders = [
    folder('f-specs', 'Specs', null, 0),
    folder('f-2026', '2026', 'f-specs', 0),
  ];
  const documents = [
    doc('doc-launch', 'Launch', { folder_id: 'f-specs', position: 0 }),
    doc('doc-budget', 'Budget', { parent_document_id: 'doc-launch', position: 0 }),
    doc('doc-costs', 'Costs', { parent_document_id: 'doc-budget', position: 0 }),
    doc('doc-q1', 'Q1', { parent_document_id: 'doc-costs', position: 0 }),
    doc('doc-jan', 'January', { parent_document_id: 'doc-q1', position: 0 }),
    doc('doc-roadmap', 'Roadmap', { folder_id: 'f-specs', position: 1 }),
  ];

  assert.deepEqual(
    [...movingSubtreeIds(documents, 'doc-budget')].sort(),
    ['doc-budget', 'doc-costs', 'doc-jan', 'doc-q1'],
  );

  const options = buildPlaceOptions({ folders, documents, movingDocumentId: 'doc-budget' });
  assert.deepEqual(options, [
    { value: 'top', label: 'Top of the drive' },
    { value: 'folder:f-specs', label: 'Specs', group: 'Folders' },
    { value: 'folder:f-2026', label: 'Specs / 2026', group: 'Folders' },
    { value: 'page:doc-launch', label: 'Specs / Launch', group: 'Pages' },
    { value: 'page:doc-roadmap', label: 'Specs / Roadmap', group: 'Pages' },
  ]);

  // Orphan descendants are still pruned even if the moving document itself is absent from the tree snapshot.
  const withoutSelf = documents.filter((item) => item.id !== 'doc-budget');
  const orphanOptions = buildPlaceOptions({ folders, documents: withoutSelf, movingDocumentId: 'doc-budget' });
  assert.deepEqual(
    orphanOptions.map((item) => item.value),
    ['top', 'folder:f-specs', 'folder:f-2026', 'page:doc-launch', 'page:doc-roadmap'],
  );
});

test('document-place: cycle-safe pruning handles moving cycles, self-parenting, and unrelated cycles', () => {
  const folders = [
    folder('f-ok', 'Specs', null, 0),
    folder('f-cyc-a', 'Loop A', 'f-cyc-b', 0),
    folder('f-cyc-b', 'Loop B', 'f-cyc-a', 1),
  ];
  const documents = [
    doc('doc-a', 'Alpha', { parent_document_id: 'doc-c', position: 0 }),
    doc('doc-b', 'Beta', { parent_document_id: 'doc-a', position: 0 }),
    doc('doc-c', 'Gamma', { parent_document_id: 'doc-b', position: 0 }),
    doc('doc-self', 'SelfRef', { parent_document_id: 'doc-self', folder_id: 'f-ok', position: 0 }),
    doc('doc-x', 'Unrelated X', { parent_document_id: 'doc-y', position: 0 }),
    doc('doc-y', 'Unrelated Y', { parent_document_id: 'doc-x', position: 0 }),
    doc('doc-ok', 'Valid', { folder_id: 'f-ok', position: 1 }),
  ];

  assert.deepEqual([...movingSubtreeIds(documents, 'doc-a')].sort(), ['doc-a', 'doc-b', 'doc-c']);
  const options = buildPlaceOptions({ folders, documents, movingDocumentId: 'doc-a' });
  assert.deepEqual(options, [
    { value: 'top', label: 'Top of the drive' },
    { value: 'folder:f-ok', label: 'Specs', group: 'Folders' },
    { value: 'page:doc-self', label: 'Specs / SelfRef', group: 'Pages' },
    { value: 'page:doc-ok', label: 'Specs / Valid', group: 'Pages' },
  ]);

  const selfMoving = buildPlaceOptions({
    folders: [folder('f-ok', 'Specs')],
    documents: [doc('doc-self', 'SelfRef', { parent_document_id: 'doc-self' })],
    movingDocumentId: 'doc-self',
  });
  assert.deepEqual(selfMoving, [
    { value: 'top', label: 'Top of the drive' },
    { value: 'folder:f-ok', label: 'Specs', group: 'Folders' },
  ]);
});

test('document-place: excludes spreadsheets as parents and hides Pages choices when moving a spreadsheet', () => {
  const folders = [folder('f-specs', 'Specs', null, 0)];
  const documents = [
    doc('doc-launch', 'Launch', { folder_id: 'f-specs', position: 0 }),
    doc('sheet-metrics', 'Metrics', { kind: 'spreadsheet', folder_id: 'f-specs', position: 1 }),
    doc('doc-budget', 'Budget', { parent_document_id: 'doc-launch', position: 0 }),
  ];

  const forDocument = buildPlaceOptions({ folders, documents, movingDocumentId: 'doc-budget', movingKind: 'document' });
  assert.deepEqual(forDocument, [
    { value: 'top', label: 'Top of the drive' },
    { value: 'folder:f-specs', label: 'Specs', group: 'Folders' },
    { value: 'page:doc-launch', label: 'Specs / Launch', group: 'Pages' },
  ]);

  const forSpreadsheet = buildPlaceOptions({
    folders,
    documents,
    movingDocumentId: 'sheet-metrics',
    movingKind: 'spreadsheet',
  });
  assert.deepEqual(forSpreadsheet, [
    { value: 'top', label: 'Top of the drive' },
    { value: 'folder:f-specs', label: 'Specs', group: 'Folders' },
  ]);
  assert.equal(forSpreadsheet.some((option) => option.group === 'Pages' || option.value.startsWith('page:')), false);
});

test('document-place: disambiguates duplicate titles by full path and keys folders vs pages by type and ID', () => {
  const folders = [
    folder('f-specs', 'Specs', null, 0),
    folder('f-q1', 'Q1', 'f-specs', 0),
    folder('f-archive', 'Archive', null, 1),
    folder('f-blank', '   ', null, 2),
  ];
  const documents = [
    doc('d-q1-notes', 'Notes', { folder_id: 'f-q1', position: 0 }),
    doc('d-specs-notes', 'Notes', { folder_id: 'f-specs', position: 0 }),
    doc('d-archive-notes', 'Notes', { folder_id: 'f-archive', position: 0 }),
    doc('d-root-notes', 'Notes', { position: 0 }),
    doc('d-same-name', 'Specs', { position: 1 }),
    doc('d-blank', '  ', { position: 2 }),
    doc('d-moving', 'Moving', { position: 3 }),
  ];

  const options = buildPlaceOptions({ folders, documents, movingDocumentId: 'd-moving' });
  assert.deepEqual(options, [
    { value: 'top', label: 'Top of the drive' },
    { value: 'folder:f-specs', label: 'Specs', group: 'Folders' },
    { value: 'folder:f-q1', label: 'Specs / Q1', group: 'Folders' },
    { value: 'folder:f-archive', label: 'Archive', group: 'Folders' },
    { value: 'folder:f-blank', label: 'Untitled folder', group: 'Folders' },
    { value: 'page:d-q1-notes', label: 'Specs / Q1 / Notes', group: 'Pages' },
    { value: 'page:d-specs-notes', label: 'Specs / Notes', group: 'Pages' },
    { value: 'page:d-archive-notes', label: 'Archive / Notes', group: 'Pages' },
    { value: 'page:d-root-notes', label: 'Notes', group: 'Pages' },
    { value: 'page:d-same-name', label: 'Specs', group: 'Pages' },
    { value: 'page:d-blank', label: 'Untitled', group: 'Pages' },
  ]);
});

test('document-place: drive switch resets to Top of the drive and returning restores original place', () => {
  const pageOrigin: DocumentPlacement = { driveId: 'd1', folderId: null, parentDocumentId: 'doc-launch' };
  const folderOrigin: DocumentPlacement = { driveId: 'd1', folderId: 'f-specs', parentDocumentId: null };
  const rootOrigin: DocumentPlacement = { driveId: 'd1', folderId: null, parentDocumentId: null };

  assert.equal(placeKeyOf(pageOrigin), 'page:doc-launch');
  assert.equal(initialPlaceForDrive('d1', pageOrigin), 'page:doc-launch');
  assert.equal(initialPlaceForDrive('d2', pageOrigin), TOP_PLACE);
  assert.equal(initialPlaceForDrive('d1', pageOrigin), 'page:doc-launch');

  assert.equal(placeKeyOf(folderOrigin), 'folder:f-specs');
  assert.equal(initialPlaceForDrive('d2', folderOrigin), TOP_PLACE);
  assert.equal(initialPlaceForDrive('d1', folderOrigin), 'folder:f-specs');

  assert.equal(placeKeyOf(rootOrigin), TOP_PLACE);
  assert.equal(initialPlaceForDrive('d1', rootOrigin), TOP_PLACE);
  assert.equal(initialPlaceForDrive('d2', rootOrigin), TOP_PLACE);
});

test('document-place: detects stale places, unchanged no-op moves, and builds exact move payloads without position', () => {
  const origin: DocumentPlacement = { driveId: 'd1', folderId: null, parentDocumentId: 'doc-launch' };
  const rootOrigin: DocumentPlacement = { driveId: 'd1', folderId: null, parentDocumentId: null };
  const options = [
    { value: TOP_PLACE, label: 'Top of the drive' },
    { value: 'folder:f-specs' as const, label: 'Specs', group: 'Folders' as const },
    { value: 'page:doc-launch' as const, label: 'Specs / Launch', group: 'Pages' as const },
    { value: 'page:doc-roadmap' as const, label: 'Specs / Roadmap', group: 'Pages' as const },
  ];

  assert.equal(isPlaceStale('page:doc-launch', options), false);
  assert.equal(isPlaceStale('page:doc-gone', options), true);
  assert.equal(isPlaceStale('folder:f-gone', options), true);
  assert.equal(isPlaceStale('page:doc-launch', [{ value: TOP_PLACE, label: 'Top of the drive' }]), true);

  assert.equal(isUnchangedPlacement(origin, 'd1', 'page:doc-launch'), true);
  assert.equal(isUnchangedPlacement(origin, 'd1', 'page:doc-roadmap'), false);
  assert.equal(isUnchangedPlacement(origin, 'd1', 'folder:f-specs'), false);
  assert.equal(isUnchangedPlacement(origin, 'd1', TOP_PLACE), false);
  assert.equal(isUnchangedPlacement(origin, 'd2', 'page:doc-launch'), false);
  assert.equal(isUnchangedPlacement(rootOrigin, 'd1', TOP_PLACE), true);
  assert.equal(isUnchangedPlacement(rootOrigin, 'd2', TOP_PLACE), false);

  const topPayload = movePayloadOf('d2', TOP_PLACE);
  const folderPayload = movePayloadOf('d1', 'folder:f-specs');
  const pagePayload = movePayloadOf('d1', 'page:doc-roadmap');

  assert.deepEqual(topPayload, { drive_id: 'd2', folder_id: null, parent_document_id: null });
  assert.deepEqual(folderPayload, { drive_id: 'd1', folder_id: 'f-specs', parent_document_id: null });
  assert.deepEqual(pagePayload, { drive_id: 'd1', folder_id: null, parent_document_id: 'doc-roadmap' });
  for (const payload of [topPayload, folderPayload, pagePayload]) {
    assert.deepEqual(Object.keys(payload).sort(), ['drive_id', 'folder_id', 'parent_document_id']);
    assert.equal('position' in payload, false);
  }
});

test('document-place: picks a stable leaf folder id to inspect drive chat-folder links', () => {
  assert.equal(pickChatFolderProbeId([]), null);
  assert.equal(pickChatFolderProbeId([folder('f-only', 'Only')]), 'f-only');

  const nested = [
    folder('f-specs', 'Specs', null, 0),
    folder('f-2026', '2026', 'f-specs', 0),
    folder('f-archive', 'Archive', null, 1),
  ];
  assert.equal(pickChatFolderProbeId(nested), 'f-2026');

  const cyclic = [
    folder('f-a', 'Loop A', 'f-b', 0),
    folder('f-b', 'Loop B', 'f-a', 1),
  ];
  assert.equal(pickChatFolderProbeId(cyclic), 'f-a');
});
