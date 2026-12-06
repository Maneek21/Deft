'use client';

// Live and read-only spreadsheet entry components loaded lazily by document-page.tsx
// via next/dynamic({ ssr: false }) so @tanstack/react-virtual and @deft/sheet-schema
// stay out of rich-text document bundles.
import type * as Y from 'yjs';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { SheetComputedV1, SheetSnapshotV1 } from '@deft/sheet-schema';
import { SheetGrid } from './sheet-grid';
import { useSheetModel } from './use-sheet-model';

export function SheetEditor({
  documentId,
  ydoc,
  provider,
  canEdit,
  userId,
  userColor,
  names,
}: {
  documentId: string;
  ydoc: Y.Doc;
  provider: HocuspocusProvider;
  canEdit: boolean;
  userId?: string | null;
  userColor?: string;
  names: ReadonlyMap<string, string>;
}) {
  const model = useSheetModel({ documentId, ydoc, provider, canEdit, userId, userColor });
  return <SheetGrid model={model} canEdit={canEdit} names={names} />;
}

export function SheetReadOnly({
  snapshot,
  computed,
  names,
}: {
  snapshot: SheetSnapshotV1;
  computed?: SheetComputedV1 | null;
  names: ReadonlyMap<string, string>;
}) {
  const model = useSheetModel({ initialSnapshot: snapshot, initialComputed: computed ?? null, canEdit: false });
  return <SheetGrid model={model} canEdit={false} names={names} />;
}
