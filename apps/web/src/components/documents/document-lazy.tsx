'use client';

// The document body's editors, loaded on demand (plan Task F12, fix round 1):
// next/dynamic keeps document-editor.tsx, and with it the collaboration
// packages, Yjs bindings and the document image view
// (lib/editor/document-extensions.ts), out of every bundle but the one the
// document page loads. Never rendered on the server.
//
// The props are the editors' own (a type-only import, so nothing is bundled):
// the live editor also takes `suggestionPreview` (a suggested edit drawn in
// place, DOCS-UI U5), `onAgentEdit` and `onEditor`.

import type { ComponentProps } from 'react';
import dynamic from 'next/dynamic';
import type { DocumentEditor, DocumentReadOnly } from './document-editor';
import type { SheetEditor, SheetReadOnly } from '@/components/sheets/sheet-editor';

function Loading() {
  return <p className="text-[13px]" style={{ color: 'var(--outline)' }}>Loading…</p>;
}

export const LazyDocumentEditor = dynamic<ComponentProps<typeof DocumentEditor>>(
  () => import('./document-editor').then((m) => m.DocumentEditor), { ssr: false, loading: Loading },
);
export const LazyDocumentReadOnly = dynamic<ComponentProps<typeof DocumentReadOnly>>(
  () => import('./document-editor').then((m) => m.DocumentReadOnly), { ssr: false, loading: Loading },
);
export const LazySheetEditor = dynamic<ComponentProps<typeof SheetEditor>>(
  () => import('@/components/sheets/sheet-editor').then((m) => m.SheetEditor), { ssr: false, loading: Loading },
);
export const LazySheetReadOnly = dynamic<ComponentProps<typeof SheetReadOnly>>(
  () => import('@/components/sheets/sheet-editor').then((m) => m.SheetReadOnly), { ssr: false, loading: Loading },
);
