// The text of the chat box while messages are on their way (components/rich-composer.tsx): taken out when it is sent,
// put back before anything newer when it could not be.
import type { Editor, JSONContent } from '@tiptap/core';
import { EditorState, Selection } from '@tiptap/pm/state';
import { CHAT_DRAFT_MAX_BYTES, readChatDraft, writeChatDraft } from './chat-drafts';

/** An empty box: one paragraph with nothing in it. */
const isBlank = (doc: JSONContent) => !doc.content?.length
  || (doc.content.length === 1 && doc.content[0]!.type === 'paragraph' && !doc.content[0]!.content?.length);

/** The texts one under the other, without the empty ones; null when nothing is left. */
export function joinTexts(docs: JSONContent[]): JSONContent | null {
  const content = docs.filter((doc) => !isBlank(doc)).flatMap((doc) => doc.content!);
  return content.length > 0 ? { type: 'doc', content } : null;
}

/** Empties the box without touching the focus. Undo starts afresh: it would bring back pieces of what was sent. */
export function takeText(editor: Editor): JSONContent {
  const doc = editor.getJSON();
  editor.commands.clearContent(true);
  const { state } = editor;
  editor.view.updateState(EditorState.create({ doc: state.doc, selection: state.selection, plugins: state.plugins }));
  return doc;
}

/** Puts text back before what the box holds now. The cursor stays with the newer text, and undo leaves it alone. */
export function addAtStart(editor: Editor, doc: JSONContent): void {
  const { content } = editor.schema.nodeFromJSON(doc);
  const { tr } = editor.state;
  if (isBlank(editor.getJSON())) tr.replaceWith(0, tr.doc.content.size, content).setSelection(Selection.atEnd(tr.doc));
  else tr.insert(0, content);
  editor.view.dispatch(tr.setMeta('addToHistory', false));
}

type Receiver = (doc: JSONContent, message: string) => void;
const openBoxes = new Map<string, Receiver>();

/** The box that is open now for this draft takes what a closed one could not send. */
export function onGivenBack(key: string, receive: Receiver): () => void {
  openBoxes.set(key, receive);
  return () => { if (openBoxes.get(key) === receive) openBoxes.delete(key); };
}

/** From a box that is closed: the text goes to the box open for the same draft, or is kept before the draft there. */
export function giveBack(key: string | null, docs: JSONContent[], message = ''): void {
  const doc = joinTexts(docs);
  if (!key || !doc) return;
  const open = openBoxes.get(key);
  if (open) return open(doc, message);
  const kept = readChatDraft(key);
  // Two texts may be over the size of one; neither is dropped for it.
  writeChatDraft(key, joinTexts(kept ? [doc, kept] : [doc]), CHAT_DRAFT_MAX_BYTES * 2);
}
