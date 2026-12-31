// How text leaves the chat box and comes back into it (lib/composer-text.ts).
import type { Editor, JSONContent } from '@tiptap/core';
import { EditorState, Selection } from '@tiptap/pm/state';
import type { Mapping } from '@tiptap/pm/transform';
import { isBlank } from './composer-text';

/** Where text that ended at `end` ends after a change: at 0 when all of it was taken out, or written over. */
export function movedEnd(end: number, { maps }: Mapping): number {
  return maps.reduce((at, map) => {
    let gone = false;
    map.forEach((from, to) => { gone ||= from <= 1 && to >= at - 1; });
    return gone ? 0 : map.map(at, -1);
  }, end);
}

/** Starts undo afresh without changing what is in the box or where the cursor sits. */
export function resetUndo(editor: Pick<Editor, 'state'> & { view: Pick<Editor['view'], 'updateState'> }): void {
  const { state } = editor;
  editor.view.updateState(EditorState.create({ doc: state.doc, selection: state.selection, plugins: state.plugins }));
}

/** Empties the box without touching the focus. Undo starts afresh: it would bring back pieces of what was sent. */
export function takeText(editor: Editor): JSONContent {
  const doc = editor.getJSON();
  editor.commands.clearContent(true);
  resetUndo(editor);
  return doc;
}

/**
 * Puts text back before what the box holds now, but after the first `at` positions: text that came back earlier, and is
 * older. Answers where it ends. The cursor stays with the newer text, and undo leaves it alone.
 */
export function addAtStart(editor: Editor, doc: JSONContent, at = 0): number {
  const { content } = editor.schema.nodeFromJSON(doc);
  const { tr } = editor.state;
  const blank = isBlank(editor.getJSON());
  if (blank) tr.replaceWith(0, tr.doc.content.size, content).setSelection(Selection.atEnd(tr.doc));
  else tr.insert(at, content);
  editor.view.dispatch(tr.setMeta('addToHistory', false));
  return (blank ? 0 : at) + content.size;
}
