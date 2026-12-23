// The text of the chat box while messages are on their way (components/rich-composer.tsx): taken out when it is sent,
// put back before anything newer when it could not be.
import type { Editor, JSONContent } from '@tiptap/core';
import { EditorState, Selection } from '@tiptap/pm/state';
import { CHAT_DRAFT_MAX_BYTES, mayWriteChatDraft, readChatDraft, writeChatDraft } from './chat-drafts';
import { onSessionEnd } from './session-local-data';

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

/** A message's place among those sent to one room (or thread), also from a box that was closed since. */
export type Place = {
  /** Grows with each Send. */
  readonly at: number;
  /** Resolves when every message sent there before it is answered; refused when it is not to go any more. */
  readonly turn: Promise<void>;
  readonly first: boolean;
  /** It was answered, or does not go. */
  leave(): void;
};
type Queued = Place & { go(): void; refuse(why: Error): void };

const lines = new Map<string, Queued[]>();
let sent = 0;

/** Taken when Send is pressed. Without a key there is nothing to wait for. */
export function takePlace(key: string | null): Place {
  const line = (key && lines.get(key)) || [];
  let go = () => {};
  let refuse: Queued['refuse'] = () => {};
  const turn = new Promise<void>((resolve, reject) => { go = resolve; refuse = reject; });
  turn.catch(() => {}); // Not every page waits for it.
  const place: Queued = {
    at: ++sent, turn, go, refuse,
    get first() { return line[0] === place; },
    leave() {
      refuse(new Error('Failed to send message'));
      const index = line.indexOf(place);
      if (index < 0) return;
      line.splice(index, 1);
      line[0]?.go();
      if (key && line.length === 0 && lines.get(key) === line) lines.delete(key);
    },
  };
  line.push(place);
  if (key) lines.set(key, line);
  if (place.first) go();
  return place;
}

type Receiver = (doc: JSONContent | null, message: string) => void;
const openBoxes = new Map<string, Receiver>();
/** What came back while no box was open: why, and how many blocks of the kept draft it is. */
const cameBack = new Map<string, { message: string; blocks: number }>();

onSessionEnd(() => {
  cameBack.clear();
  for (const line of lines.values()) for (const place of line.splice(0)) place.refuse(new Error('Failed to send message'));
  lines.clear();
});

/** The box that is open now for this draft takes what a closed one could not send. */
export function onGivenBack(key: string, receive: Receiver): () => void {
  openBoxes.set(key, receive);
  return () => { if (openBoxes.get(key) === receive) openBoxes.delete(key); };
}

/** For the box that opens: what came back into its kept draft meanwhile. Told once. */
export function takeCameBack(key: string): { message: string; blocks: number } | undefined {
  const back = cameBack.get(key);
  cameBack.delete(key);
  return back;
}

/**
 * From a box that is closed: the text goes to the box open for the same draft, or is kept before the draft there. With
 * `message`, why it was not sent, also of files alone.
 */
export function giveBack(key: string | null, docs: JSONContent[], message = ''): void {
  const doc = joinTexts(docs);
  if (!key || !(doc || message)) return;
  const open = openBoxes.get(key);
  if (open) return open(doc, message);
  if (!mayWriteChatDraft(key)) return;
  const kept = readChatDraft(key)?.content ?? [];
  const back = cameBack.get(key);
  // What came back before is older.
  const older = Math.min(back?.blocks ?? 0, kept.length);
  // Two texts may be over the size of one; neither is dropped for it.
  if (doc) writeChatDraft(key, { type: 'doc', content: [...kept.slice(0, older), ...doc.content!, ...kept.slice(older)] }, CHAT_DRAFT_MAX_BYTES * 2);
  cameBack.set(key, { message: message || (back?.message ?? ''), blocks: older + (doc?.content!.length ?? 0) });
}
