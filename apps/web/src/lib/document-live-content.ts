// The live editor's content as a small store, for History's "Changes" (DOCS-UI U13, fix round 1): the comparison
// follows the document as it is now while it stays open, through local edits, other people's and agents' edits (Yjs
// updates the editor applies) and a Restore (which reaches the editor the same way). `read` is the editor's
// `getJSON()`, the canonical JSON the server stores (@deft/doc-schema's yDocToJson gives the same form), cached
// between changes so it can be a useSyncExternalStore snapshot. Listeners hear about a change once the document has
// been still for `delayMs` (a burst of typing is one recompute).

import type { Editor, JSONContent } from '@tiptap/core';

export type LiveContent = {
  /** The content now (the same object until the document changes); null once the editor is gone. */
  read(): JSONContent | null;
  /** Called after the document changes; returns the unsubscribe. */
  subscribe(onChange: () => void): () => void;
};

/** The part of a TipTap editor this needs (a test seam). */
type EditorLike = Pick<Editor, 'getJSON' | 'on' | 'off' | 'isDestroyed'>;

export const LIVE_CONTENT_DELAY_MS = 200;

export function liveContentOf(editor: EditorLike, delayMs = LIVE_CONTENT_DELAY_MS): LiveContent {
  let snapshot: JSONContent | null = null;
  let stale = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const onTransaction = ({ transaction }: { transaction: { docChanged: boolean } }) => {
    if (!transaction.docChanged) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      stale = true;
      for (const listener of [...listeners]) listener();
    }, delayMs);
  };
  return {
    read() {
      if (stale) {
        snapshot = editor.isDestroyed ? null : editor.getJSON();
        stale = false;
      }
      return snapshot;
    },
    subscribe(onChange) {
      if (listeners.size === 0) {
        editor.on('transaction', onTransaction);
        // A change between a read and this subscription isn't missed: the next read (useSyncExternalStore's check
        // right after subscribing) reads the editor again.
        stale = true;
      }
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
        if (listeners.size > 0) return;
        editor.off('transaction', onTransaction);
        clearTimeout(timer);
        // Changes made while nobody listens aren't seen: the next read reads the editor again.
        stale = true;
      };
    },
  };
}
