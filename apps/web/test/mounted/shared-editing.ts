// One document open in several people's editors on one page: the live document editor's own extensions
// (lib/editor/document-extensions.ts) over Yjs documents joined through a server document, as the app joins them.
// A test bundles this and runs it in the browser (ui-tests/shared-paragraph-typing-mounted.test.ts). Every keystroke
// is one transaction, and reaches the others at once unless the person who should get it is `away`.
import { Editor, type JSONContent } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { yCursorPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { BLOCK_ID_TYPES } from '@deft/doc-schema/block-id-types';
import { followOwnChanges, type OwnChanges } from '@/lib/collab-own-changes';
import { createDocumentExtensions, refreshCarets } from '@/lib/editor/document-extensions';
// The conversions the API saves with. By path: the package's index also holds the server's own code.
import { applyJsonToYDoc, jsonToYDoc, yDocToJson } from '../../../../packages/doc-schema/src/convert';

/** How a node that is not text reads in `text()`: a line break, a picture, or a mention. */
const sign = (name: string) => ({ hardBreak: '↵', image: '▣' })[name] ?? '@';

export type Person = {
  mark: string;
  editor: Editor;
  ydoc: Y.Doc;
  /** Puts the cursor in the block `id` after `offset` characters, or selects from `offset` to `to`. */
  at(id: string, offset: number, to?: number): Person;
  /** Selects from `anchor` to `head`, each a block and an offset; backwards when `head` comes first. */
  select(anchor: [string, number], head: [string, number]): Person;
  /** Selects the first `words` in the block `id`. */
  selectWords(id: string, words: string): Person;
  /** Selects the first picture or mention, as a click on it does. */
  selectNode(type: 'image' | 'nativeMention'): Person;
  /** Moves the first line break or mention in the block `id` to `offset`, as one change. */
  moveInline(id: string, offset: number): Person;
  type(text: string): Person;
  backspace(times?: number): Person;
  del(times?: number): Person;
  enter(): Person;
  /** Shift+Enter. */
  lineBreak(): Person;
  mention(userId: string): Person;
  /** Drags the top-level block that holds `id` to `index`, or puts a copy there, as one change with the same content. */
  moveBlock(id: string, index: number): Person;
  copyBlock(id: string, index: number): Person;
  undo(): Person;
  redo(): Person;
  /** The selection's ends, as document positions. */
  ends(): { anchor: number; head: number };
  /** Stops getting (and sending) changes until `back`. */
  away(): Person;
  /**
   * `merged`: what was missed and what waited go over as one change each way. `queued`: what waited is sent change by
   * change, as the page's queue does. `synced` and `reopened`: nothing waited, as after a connection that died unnoticed;
   * with `repairing` the page sends its own changes again (lib/collab-own-changes.ts), then both sides compare what they have.
   */
  back(how?: 'merged' | 'queued' | 'synced' | 'reopened'): Person;
};

/** What the API's server does around a person's update (apps/api/src/collab/server.ts), for a test to run it here. */
export type Repairing = {
  /** Applies the update of `user` with `apply`; `whole` when it is a sync reply; `seen`: the clocks their page had seen, as it last said. */
  receive(update: Uint8Array, user: string, apply: () => void, whole: boolean, seen: Map<number, number>): void;
};

export type SharedDocument = {
  server: Y.Doc;
  people: Person[];
  /**
   * Every line of the saved document, with each person's cursor as [A], and a selection as [A>…>A], or [A<…<A] when it
   * was made backwards. Fails when anyone's editor differs.
   */
  text(): string;
  /** The saved document. */
  saved(): JSONContent;
  /** Where `viewer`'s screen draws the cursor of `person`. */
  drawnCaret(viewer: Person, person: Person): number | undefined;
  close(): void;
};

export const paragraph = (id: string, ...content: Array<string | JSONContent>): JSONContent => ({
  type: 'paragraph', attrs: { id }, content: content.filter((part) => part !== '').map((part) => (typeof part === 'string' ? { type: 'text', text: part } : part)),
});

/** What one person publishes about their cursor, and what they know of the others' (the part of Awareness the editor uses). */
class Presence {
  readonly states = new Map<number, Record<string, unknown>>();
  private readonly listeners = new Set<(change: { added: number[]; updated: number[]; removed: number[] }) => void>();
  constructor(readonly doc: Y.Doc, private readonly others: () => Presence[]) { this.states.set(doc.clientID, {}); }
  get clientID() { return this.doc.clientID; }
  getStates() { return this.states; }
  getLocalState() { return this.states.get(this.clientID)!; }
  setLocalStateField(field: string, value: unknown) { this.setLocalState({ ...this.getLocalState(), [field]: value }); }
  setLocalState(state: Record<string, unknown>) {
    this.receive(this.clientID, state);
    // Over the live connection it is JSON.
    for (const other of this.others()) if (other !== this) other.receive(this.clientID, JSON.parse(JSON.stringify(state)));
  }
  receive(client: number, state: Record<string, unknown>) {
    this.states.set(client, state);
    for (const listener of this.listeners) listener({ added: [], updated: [client], removed: [] });
  }
  on(_: string, listener: () => void) { this.listeners.add(listener); }
  off(_: string, listener: () => void) { this.listeners.delete(listener); }
}

/** The text in `node`, one character for each place in it. */
const textOf = (node: Node) => node.textBetween(0, node.content.size, '\n', (leaf) => sign(leaf.type.name));

/** Every block with an id, as saved documents have. */
export function withIds(node: JSONContent): JSONContent {
  const needsId = (BLOCK_ID_TYPES as readonly string[]).includes(node.type ?? '') && !node.attrs?.id;
  return { ...node, ...(needsId ? { attrs: { ...node.attrs, id: crypto.randomUUID() } } : {}), ...(node.content ? { content: node.content.map(withIds) } : {}) };
}

/** A pasted copy: the editor gives it new ids (UniqueID's transformPasted). */
function withFreshIds(node: Node): Node {
  const content: Node[] = [];
  node.forEach((child) => { content.push(withFreshIds(child)); });
  return node.isText ? node : node.type.create('id' in node.attrs && node.type.name !== 'nativeMention' ? { ...node.attrs, id: null } : node.attrs, content, node.marks);
}

/** What an agent's edit does to a block (apps/api/src/lib/document-edit.ts, applyToFragment): a new block with the same id in its place. */
export function replaceBlock(server: Y.Doc, block: JSONContent): void {
  const fragment = server.getXmlFragment('default');
  const at = fragment.toArray().findIndex((child) => child instanceof Y.XmlElement && child.getAttribute('id') === block.attrs!.id);
  const made = (jsonToYDoc(withIds({ type: 'doc', content: [block] })).getXmlFragment('default').get(0) as Y.XmlElement).clone();
  server.transact(() => { fragment.delete(at, 1); fragment.insert(at, [made as Y.XmlElement]); });
}

/** What restoring a version does (apps/api/src/lib/document-versions.ts): the document made equal to its content. */
export function restoreContent(server: Y.Doc, content: JSONContent[]): void {
  applyJsonToYDoc(server, withIds({ type: 'doc', content }));
}

/** The live document editor for one person. `focusEvents` off when several share a page, see `openShared`. */
function openEditor(ydoc: Y.Doc, awareness: Presence, name: string, focusEvents = true): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  return new Editor({
    element,
    enableCoreExtensions: focusEvents ? true : { focusEvents: false },
    extensions: createDocumentExtensions({
      ydoc, provider: { awareness, on() {}, off() {} } as never, user: { id: name, color: '#2563eb' }, nameFor: () => name, upload: null,
    }),
  });
}

/** The start of a shared document, for `openAlone`. */
export const startOf = (content: JSONContent[]): number[] => [...Y.encodeStateAsUpdate(jsonToYDoc(withIds({ type: 'doc', content })))];

/** One person's editor, alone on its page and used with the real keyboard; the test carries the changes between the pages. */
export function openAlone(name: string, clientId: number, start: number[], send: (update: number[]) => void) {
  const ydoc = new Y.Doc();
  ydoc.clientID = clientId;
  Y.applyUpdate(ydoc, Uint8Array.from(start), 'other page');
  ydoc.on('update', (update: Uint8Array, origin: unknown) => { if (origin !== 'other page') send([...update]); });
  const editor = openEditor(ydoc, new Presence(ydoc, () => []), name);
  return {
    receive(update: number[]) { Y.applyUpdate(ydoc, Uint8Array.from(update), 'other page'); },
    /** Puts the cursor in the first block, after `offset` characters. */
    focusAt(offset: number) { editor.commands.focus(1 + offset); },
    /** What the person sees, and what would be saved. */
    shown: () => textOf(editor.state.doc),
    saved: () => textOf(editor.schema.nodeFromJSON(yDocToJson(ydoc))),
    json: () => yDocToJson(ydoc),
    cursor: () => editor.state.selection.head - 1,
  };
}

/** Opens `content` in one editor for each name; a person's mark is the first letter of their name. */
export function openShared(
  content: JSONContent[], names: string[] = ['Ana', 'Ben'], options: { repairing?: (server: Y.Doc) => Repairing; clientIds?: number[] } = {},
): SharedDocument {
  const server = jsonToYDoc(withIds({ type: 'doc', content }));
  const rooms: Array<{ ydoc: Y.Doc; awareness: Presence; away: boolean; missed: Uint8Array[]; unsent: Uint8Array[]; late: Uint8Array[]; own: OwnChanges | null; told: Map<number, number> }> = [];

  const repairing = options.repairing?.(server) ?? null;
  /** With `repairing`: what the server changed while it handled one update. It goes out as one, to everybody. */
  let outgoing: Uint8Array[] | null = null;
  const broadcast = (update: Uint8Array, origin: unknown) => {
    for (const room of rooms) {
      if (origin === room.ydoc) continue;
      if (room.away) room.missed.push(update);
      else Y.applyUpdate(room.ydoc, update, server);
    }
  };
  server.on('update', (update: Uint8Array, origin: unknown) => {
    if (outgoing) outgoing.push(update);
    else broadcast(update, origin);
  });
  /** Gives a person what came back while their own change was still being made. */
  const catchUp = (room: typeof rooms[number]) => {
    for (const update of room.late.splice(0)) Y.applyUpdate(room.ydoc, update, server);
  };
  const receive = (update: Uint8Array, ydoc: Y.Doc, whole = false) => {
    const room = rooms.find((one) => one.ydoc === ydoc)!;
    if (!repairing) {
      Y.applyUpdate(server, update, ydoc);
      return;
    }
    const sent: Uint8Array[] = outgoing = [];
    try {
      repairing.receive(update, String(rooms.indexOf(room)), () => { Y.applyUpdate(server, update, ydoc); }, whole, room.told);
    } finally {
      outgoing = null;
    }
    if (sent.length === 0) return;
    const all = Y.mergeUpdates(sent);
    broadcast(all, ydoc);
    // To the sender too, as the server does, but not in the middle of their keystroke.
    room.late.push(all);
  };

  const people = names.map((name, index): Person => {
    const ydoc = new Y.Doc();
    // The same ids every run, so two people typing at the same moment always end up in the same order.
    ydoc.clientID = options.clientIds?.[index] ?? index + 1;
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(server));
    const awareness = new Presence(ydoc, () => rooms.map((one) => one.awareness));
    const room = { ydoc, awareness, away: false, missed: [] as Uint8Array[], unsent: [] as Uint8Array[], late: [] as Uint8Array[], own: null as OwnChanges | null, told: Y.decodeStateVector(Y.encodeStateVector(ydoc)) };
    rooms.push(room);
    const tell = () => { room.told = Y.decodeStateVector(room.own!.seen()); };
    if (repairing) room.own = followOwnChanges(ydoc, (origin) => origin === server, () => { if (!room.away) tell(); });
    ydoc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === server) return;
      if (room.away) room.unsent.push(update);
      else receive(update, ydoc);
    });
    // One page has one focus, and the editors here would pass it back and forth in the middle of a keystroke.
    const editor = openEditor(ydoc, awareness, name, false);
    editor.on('transaction', () => { catchUp(room); });
    // Every person has their cursor in their own editor.
    editor.view.hasFocus = () => true;

    const blockStart = (id: string): number => {
      let start = -1;
      editor.state.doc.descendants((node, pos) => {
        if (start === -1 && node.isTextblock && (node.attrs.id === id || (id === 'summary' && node.type.name === 'detailsSummary'))) start = pos + 1;
        return start === -1;
      });
      if (start === -1) throw new Error(`${name} has no text block ${id}`);
      return start;
    };
    const press = (key: string) => editor.commands.keyboardShortcut(key);
    const erase = (step: -1 | 1) => {
      const { selection, tr } = editor.state;
      if (!selection.empty) { editor.view.dispatch(tr.deleteSelection()); return; }
      const { $head } = selection;
      const edge = step === -1 ? $head.parentOffset === 0 : $head.parentOffset === $head.parent.content.size;
      // At the edge of a block the editor's own shortcut joins the blocks; inside one the browser deletes a character.
      if (edge) press(step === -1 ? 'Backspace' : 'Delete');
      else editor.view.dispatch(tr.delete(Math.min($head.pos, $head.pos + step), Math.max($head.pos, $head.pos + step)));
    };
    const place = (id: string, index: number, copy: boolean) => {
      const { tr, doc } = editor.state;
      const from = doc.resolve(blockStart(id)).before(1);
      const block = doc.nodeAt(from)!;
      if (!copy) tr.delete(from, from + block.nodeSize);
      let to = 0;
      for (let i = 0; i < index; i += 1) to += tr.doc.child(i).nodeSize;
      editor.view.dispatch(tr.insert(to, copy ? withFreshIds(block) : block));
      return person;
    };
    const person: Person = {
      mark: name[0]!,
      editor,
      ydoc,
      at: (id, offset, to) => person.select([id, offset], [id, to ?? offset]),
      select(anchor, head) {
        const [from, to] = [anchor, head].map(([id, offset]) => blockStart(id) + offset) as [number, number];
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));
        return person;
      },
      selectWords(id, words) {
        const from = textOf(editor.state.doc.resolve(blockStart(id)).parent).indexOf(words);
        if (from === -1) throw new Error(`${name} has no "${words}" in ${id}`);
        return person.at(id, from, from + words.length);
      },
      selectNode(type) {
        let at = -1;
        editor.state.doc.descendants((node, pos) => { if (at === -1 && node.type.name === type) at = pos; });
        editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, at)));
        return person;
      },
      moveInline(id, offset) {
        const start = blockStart(id);
        let from = -1;
        editor.state.doc.resolve(start).parent.forEach((child, at) => { if (from === -1 && !child.isText) from = start + at; });
        const { tr, doc } = editor.state;
        editor.view.dispatch(tr.delete(from, from + 1).insert(start + offset, doc.nodeAt(from)!));
        return person;
      },
      type(text) { for (const letter of text) editor.view.dispatch(editor.state.tr.insertText(letter)); return person; },
      backspace(times = 1) { for (let i = 0; i < times; i += 1) erase(-1); return person; },
      del(times = 1) { for (let i = 0; i < times; i += 1) erase(1); return person; },
      enter() { press('Enter'); return person; },
      lineBreak() { press('Shift-Enter'); return person; },
      mention(userId) { editor.commands.insertContent({ type: 'nativeMention', attrs: { kind: 'person', id: userId } }); return person; },
      moveBlock: (id, index) => place(id, index, false),
      copyBlock: (id, index) => place(id, index, true),
      undo() { editor.commands.undo(); catchUp(room); return person; },
      redo() { editor.commands.redo(); catchUp(room); return person; },
      ends: () => ({ anchor: editor.state.selection.anchor, head: editor.state.selection.head }),
      away() {
        room.away = true;
        room.own?.left();
        return person;
      },
      back(how = 'merged') {
        room.away = false;
        const { missed, unsent } = room;
        room.missed = [];
        room.unsent = [];
        if (how === 'synced' || how === 'reopened') {
          if (room.own) {
            tell();
            for (const update of room.own.missing(Y.encodeStateVector(server))) receive(update, ydoc);
            // The server's request comes before what the page misses.
            receive(Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(server)), ydoc, true);
          }
          Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(server, Y.encodeStateVector(ydoc)), server);
          room.own?.back();
          if (room.own) tell(); else receive(Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(server)), ydoc, true);
          catchUp(room);
          return person;
        }
        if (room.own) tell();
        const again = how === 'queued' ? room.own?.missing(Y.encodeStateVector(server)) ?? [] : [];
        // Coming back is one message each way, as the live connection sends it.
        if (missed.length > 0) Y.applyUpdate(ydoc, Y.mergeUpdates(missed), server);
        if (how === 'queued') for (const update of unsent) receive(update, ydoc);
        else if (unsent.length > 0) receive(Y.mergeUpdates(unsent), ydoc);
        // The server's request for what it lacks is older than what came from the queue.
        for (const update of again) receive(update, ydoc);
        room.own?.back();
        if (room.own) tell();
        catchUp(room);
        return person;
      },
    };
    return person;
  });

  const saved = () => yDocToJson(server);
  const lines = (person: Person, marks: Array<[number, string]>): string => {
    const out: string[] = [];
    person.editor.state.doc.descendants((node, pos) => {
      if (!node.isTextblock && node.type.name !== 'image') return true;
      let line = '';
      const markAt = (at: number) => { for (const [where, mark] of marks) if (where === at) line += mark; };
      if (!node.isTextblock) {
        markAt(pos);
        line += sign('image');
        markAt(pos + 1);
        out.push(line);
        return false;
      }
      node.forEach((child, offset) => {
        // ProseMirror counts UTF-16 code units, including both halves of a surrogate pair.
        let at = pos + 1 + offset;
        for (const unit of child.isText ? child.text! : [sign(child.type.name)]) {
          markAt(at);
          line += unit;
          at += unit.length;
        }
      });
      markAt(pos + 1 + node.content.size);
      out.push(line);
      return false;
    });
    return out.join('\n');
  };

  return {
    server,
    people,
    saved,
    text() {
      const stored = JSON.stringify(saved());
      const marks: Array<[number, string]> = [];
      for (const person of people) {
        const shown = JSON.stringify(person.editor.getJSON());
        if (JSON.stringify(yDocToJson(person.ydoc)) !== stored || shown !== stored) {
          throw new Error(`${person.mark}'s editor shows ${shown}, the saved document is ${stored}`);
        }
        const { anchor, head } = person.ends();
        const m = person.mark;
        const way = anchor < head ? '>' : '<';
        if (anchor === head) marks.push([head, `[${m}]`]);
        else marks.push([Math.min(anchor, head), `[${m}${way}`], [Math.max(anchor, head), `${way}${m}]`]);
      }
      return lines(people[0]!, marks);
    },
    drawnCaret(viewer, person) {
      refreshCarets(viewer.editor);
      const drawn = yCursorPluginKey.getState(viewer.editor.state)!.find();
      return drawn.find((one: { spec: { key?: string } }) => one.spec.key === String(person.ydoc.clientID))?.from;
    },
    close() {
      for (const person of people) person.editor.destroy();
      for (const room of rooms) room.ydoc.destroy();
      server.destroy();
    },
  };
}
