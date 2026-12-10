// Open comments drawn in the live document (S6): each thread's anchor
// (lib/comment-anchors.ts) resolved to the text it is on now, as an inline
// decoration. Decorations only: nothing here changes the document or enters
// the undo history.
// - The list is set with setCommentHighlights (a meta transaction) and drawn
//   from the anchors then.
// - A local edit maps the drawn ranges through the edit. An edit from Yjs
//   (someone else's, or a restore) draws them from the anchors again, since
//   y-tiptap may replace whole blocks.
// - Clicking highlighted text calls `onOpen` with its thread's id.

import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Editor } from '@tiptap/core';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import { resolveAnchor } from '@/lib/comment-anchors';
import type { CommentHighlight } from '@/lib/document-comments';

type Highlights = { highlights: readonly CommentHighlight[]; active: string | null };
type State = Highlights & { decorations: DecorationSet };

export const commentHighlightsKey = new PluginKey<State>('deftCommentHighlights');

const BASE_STYLE = 'background-color: var(--warning-subtle); border-bottom: 2px solid var(--warning); border-radius: 2px; cursor: pointer;';
const ACTIVE_STYLE = 'background-color: var(--warning-subtle); border-bottom: 2px solid var(--warning); outline: 2px solid var(--warning); border-radius: 2px; cursor: pointer;';

function draw(ydoc: Y.Doc, state: EditorState, { highlights, active }: Highlights): DecorationSet {
  const decorations: Decoration[] = [];
  for (const highlight of highlights) {
    const range = resolveAnchor(ydoc, highlight, state);
    if (!range) continue;
    const isActive = highlight.id === active;
    decorations.push(Decoration.inline(range.from, range.to, {
      class: 'deft-comment-highlight',
      'data-comment-id': highlight.id,
      ...(isActive ? { 'data-comment-active': 'true' } : {}),
      style: isActive ? ACTIVE_STYLE : BASE_STYLE,
    }, { commentId: highlight.id }));
  }
  return DecorationSet.create(state.doc, decorations);
}

/** The highlights plugin for `ydoc`'s editor; `onOpen` gets the thread clicked. */
export function commentHighlightsPlugin(ydoc: Y.Doc, onOpen: (commentId: string) => void): Plugin<State> {
  return new Plugin<State>({
    key: commentHighlightsKey,
    state: {
      init: () => ({ highlights: [], active: null, decorations: DecorationSet.empty }),
      apply(tr, value, _old, state) {
        const set = tr.getMeta(commentHighlightsKey) as Highlights | undefined;
        if (set) return { ...set, decorations: draw(ydoc, state, set) };
        if (!tr.docChanged || value.highlights.length === 0) return value;
        if (tr.getMeta(ySyncPluginKey) !== undefined) return { ...value, decorations: draw(ydoc, state, value) };
        return { ...value, decorations: value.decorations.map(tr.mapping, tr.doc) };
      },
    },
    props: {
      decorations: (state) => commentHighlightsKey.getState(state)?.decorations ?? DecorationSet.empty,
      handleClick(view, pos) {
        const found = commentHighlightsKey.getState(view.state)?.decorations.find(pos, pos) ?? [];
        const id = found.map((decoration) => (decoration.spec as { commentId?: unknown }).commentId).find((value) => typeof value === 'string');
        if (typeof id === 'string') onOpen(id);
        return false;
      },
    },
  });
}

/** The threads to draw and the one open in the panel. A meta transaction: no document change, not in the undo history. */
export function setCommentHighlights(editor: Editor | null, highlights: readonly CommentHighlight[], active: string | null): void {
  if (!editor || editor.isDestroyed || !commentHighlightsKey.getState(editor.state)) return;
  editor.view.dispatch(editor.state.tr.setMeta(commentHighlightsKey, { highlights, active }).setMeta('addToHistory', false));
}
