// Filling the read-only copy of a document (DocumentReadOnly) one microtask after React's effect, not inside it.
//
// A node view is a React component, and TipTap flushes it (flushSync) as the content arrives. Inside an effect that
// is inside React's commit, which React refuses with a console error ("flushSync was called from inside a lifecycle
// method"). One microtask later React has finished, and the fill is still before the next paint.
//
// The caller cancels the fill when the component unmounts or the document changes before it has run, so a stale
// document is never written and a destroyed editor is never touched.

import type { JSONContent } from '@tiptap/core';

/** The part of a TipTap editor this needs (a test seam). */
type EditorLike = {
  isDestroyed: boolean;
  commands: {
    setContent(content: JSONContent, options?: { emitUpdate?: boolean }): boolean;
    clearContent(emitUpdate?: boolean): boolean;
  };
};

/**
 * Fills `editor` with `content` one microtask from now, unless the returned cancel is called first or the editor
 * is destroyed by then. Content the schema refuses leaves the editor empty, as before.
 */
export function fillReadOnlyLater(
  editor: EditorLike, content: JSONContent, defer: (run: () => void) => void = queueMicrotask,
): () => void {
  let cancelled = false;
  defer(() => {
    if (cancelled || editor.isDestroyed) return;
    try {
      editor.commands.setContent(content, { emitUpdate: false });
    } catch {
      editor.commands.clearContent(false);
    }
  });
  return () => { cancelled = true; };
}
