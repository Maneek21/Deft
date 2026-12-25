// The text of the chat box while messages are on their way (components/rich-composer.tsx): taken out when it is sent,
// put back before anything newer when it could not be.
import type { Editor, JSONContent } from '@tiptap/core';
import { EditorState, Selection } from '@tiptap/pm/state';
import type { Mapping } from '@tiptap/pm/transform';
import { CHAT_DRAFT_MAX_BYTES, draftWaitsForItsPerson, readChatDraft, writeChatDraft } from './chat-drafts';
import { onSessionEnd } from './session-local-data';

/** An empty box: one paragraph with nothing in it. */
const isBlank = (doc: JSONContent) => !doc.content?.length
  || (doc.content.length === 1 && doc.content[0]!.type === 'paragraph' && !doc.content[0]!.content?.length);

/** The texts one under the other, without the empty ones; null when nothing is left. */
export function joinTexts(docs: JSONContent[]): JSONContent | null {
  const content = docs.filter((doc) => !isBlank(doc)).flatMap((doc) => doc.content!);
  return content.length > 0 ? { type: 'doc', content } : null;
}

/** Where text that ended at `end` ends after a change: at 0 when all of it was taken out, or written over. */
export function movedEnd(end: number, { maps }: Mapping): number {
  return maps.reduce((at, map) => {
    let gone = false;
    map.forEach((from, to) => { gone ||= from <= 1 && to >= at - 1; });
    return gone ? 0 : map.map(at, -1);
  }, end);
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

export const NOT_SENT = 'Failed to send message';

/** A message's place among those sent to one room (or thread), also from a box that was closed since. */
export type Place = {
  /** Grows with each Send. */
  readonly at: number;
  /** Resolves when every message sent there before it is answered; refused when it is not to go any more. */
  readonly turn: Promise<void>;
  /** Nothing was before it. */
  readonly first: boolean;
  /** The session it was sent in. */
  readonly of: number;
  /** That session ended. */
  readonly over: boolean;
  /** It was answered, or does not go. */
  leave(): void;
};
type Queued = Place & { go(): void; end(): void };

const lines = new Map<string | symbol, Queued[]>();
let sent = 0;

/** Taken when Send is pressed. `after`: also waits for this. Without a key there is no line to wait in. */
export function takePlace(key: string | null, after?: Promise<unknown>): Place {
  const name = key ?? Symbol();
  const of = session;
  const line = lines.get(name) ?? [];
  let go = () => {};
  let refuse: (why: Error) => void = () => {};
  const ahead = new Promise<void>((resolve) => { go = resolve; });
  const turn = new Promise<void>((resolve, reject) => {
    refuse = reject;
    void Promise.all([ahead, after]).then(() => resolve());
  });
  turn.catch(() => {}); // Not every page waits for it.
  const place: Queued = {
    at: ++sent, of, turn, go,
    first: line.length === 0 && !after,
    get over() { return of !== session; },
    end() { refuse(new Error(NOT_SENT)); },
    leave() {
      refuse(new Error(NOT_SENT));
      const index = line.indexOf(place);
      if (index < 0) return;
      line.splice(index, 1);
      line[0]?.go();
      if (line.length === 0 && lines.get(name) === line) lines.delete(name);
    },
  };
  line.push(place);
  lines.set(name, line);
  if (line[0] === place) go();
  return place;
}

/** Whether a message sent there before `at` is still on its way: if it comes back, it stands before that one. */
export const olderOnItsWay = (key: string | null, at: number) => Boolean(key && lines.get(key)?.some((place) => place.at < at));

let session = 0;
/** Moves on when a session ends: after its own a box keeps a draft only for the same person's return. */
export const draftSession = () => session;

/** Drafts that the tab's storage did not take: over its limit, or it refuses. */
const unstored = new Map<string, JSONContent>();

/** Keeps the draft in the tab's storage, or else in memory for the session. `of`: the session it was written in. Answers whether the storage took it. */
export function keepDraft(key: string, doc: JSONContent | null, of: number, maxBytes?: number): boolean {
  const late = of !== session;
  if (late && !(doc && draftWaitsForItsPerson(key))) return false;
  const stored = writeChatDraft(key, doc, maxBytes);
  // After the session what the storage does not take is gone: nothing is held in memory.
  if (stored || !doc || late) unstored.delete(key);
  else unstored.set(key, doc);
  return stored;
}

export const keptDraft = (key: string): JSONContent | null => unstored.get(key) ?? readChatDraft(key);

/** `at`: the place of the first message in `doc`. */
type Receiver = (doc: JSONContent | null, message: string, at: number) => void;
const openBoxes = new Map<string, Receiver>();
/** For the box that opens next: why a message was not sent, and how many blocks of the kept draft came back. */
type CameBack = { message: string; blocks: number };
const cameBack = new Map<string, CameBack>();

onSessionEnd(() => {
  session += 1;
  cameBack.clear();
  unstored.clear();
  for (const line of lines.values()) for (const place of line.splice(0)) place.end();
  lines.clear();
});

/** The box that is open now for this draft takes what a closed one could not send. */
export function onGivenBack(key: string, receive: Receiver): () => void {
  openBoxes.set(key, receive);
  return () => { if (openBoxes.get(key) === receive) openBoxes.delete(key); };
}

/** From a box of session `of` that closes, about the draft it keeps. */
export function leaveCameBack(key: string, back: CameBack, of: number): void {
  if ((back.message || back.blocks) && of === session) cameBack.set(key, back);
}

/** For the box that opens: what came back into its kept draft meanwhile. Told once. */
export function takeCameBack(key: string): CameBack | undefined {
  const back = cameBack.get(key);
  cameBack.delete(key);
  return back;
}

/**
 * From a box that is closed: the text goes to the box open for the same draft, or is kept before the draft there. With
 * `message`, why it was not sent, also of files alone. `place`: that of the first of them.
 */
export function giveBack(key: string | null, docs: JSONContent[], message: string, place: Place): void {
  const { at, of, over } = place;
  const doc = joinTexts(docs);
  if (!key || !(doc || message)) return;
  const open = openBoxes.get(key);
  if (open) return open(doc, message, at);
  const kept = keptDraft(key)?.content ?? [];
  const back = cameBack.get(key);
  // What came back before is older.
  const older = Math.min(back?.blocks ?? 0, kept.length);
  // Two texts may be over the size of one; neither is dropped for it.
  const stored = Boolean(doc) && keepDraft(key, { type: 'doc', content: [...kept.slice(0, older), ...doc!.content!, ...kept.slice(older)] }, of, CHAT_DRAFT_MAX_BYTES * 2);
  // Of a session that ended only what the storage took stays, and not why it came back.
  if (over && !stored) return;
  cameBack.set(key, { message: over ? '' : message || (back?.message ?? ''), blocks: older + (olderOnItsWay(key, at) ? 0 : doc?.content!.length ?? 0) });
}
