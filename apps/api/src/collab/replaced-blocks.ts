// Text typed into a block that somebody else replaces at the same time.
//
// Changing a block's kind (paragraph to heading, into or out of a list, a
// quote or code), indenting, joining and moving it replaces its Y.XmlElement
// with a new one that carries the same block `id`. Yjs deletes the old
// element with everything in it, also what the person who replaced it had
// never seen, and drops what arrives for it later. ReplacedBlocks puts that
// text into the block that took its place. The server calls it around every
// update frame of a document, under the document's writer lock:
// `before(...)` right before Yjs applies the frame, `after(...)` right after.
//
// - `before` copies the blocks the frame is about to delete (Yjs forgets
//   their content), and notes the text deleted from blocks that stay.
// - `after` changes the document once, in one transaction:
//   1. what the frame brings for a block replaced earlier is added to the
//      copy of that block, and from there put into the block that took its
//      place, next to the same neighbours; what the frame deletes from the
//      old block is deleted from the new one;
//   2. a block the frame replaced is compared with its replacement. What the
//      sender knew is in the frame's delete set; live text that isn't there
//      moves to the replacement. An undo or redo brings an older version of
//      the block back: then what other people typed since that version moves
//      too, though the sender knew it;
//   3. a replacement of a block that already has another one takes its place:
//      the other one's new text moves over and the other one goes.
//
// Three things the editor does look different. A block that is joined to
// another one, or gets a new id with its new kind, is found by its text
// (`findJoined`). An element can be used again for the block next to it, with
// another `id` (`reusedAt`, `renewKept`). And an undo may leave the old
// element behind without an `id`, when others typed in it.
//
// A copy is a sequence of runs. Each run keeps its Yjs ids and, once its text
// lives somewhere else, the id it has there (`link`), so a place in an old
// block is found by following links, however often it was replaced. Copies
// are kept only for blocks that have a replacement, up to REMEMBERED_BYTES
// for a document, the oldest dropped first, and only while it is loaded. When
// a page returns that still has a replaced block of which no copy is kept,
// `misses` says so, and `recall` takes the copy from that page's document.
//
// A block deleted without a replacement stays deleted. A new block is a
// replacement only when its frame deletes a version of the block with its id,
// or when it brings a remembered version back; any other block with a known
// id is a copy and is left alone.
import * as Y from 'yjs';
import { getDocumentSchema } from '@deft/doc-schema/extensions';
import { nativeMentionText } from '@deft/doc-schema/nodes/native-mention';

/** What a document's copies of replaced blocks may take, estimated. */
export const REMEMBERED_BYTES = 3_000_000;
/** Text deleted from blocks that stay, kept to recognize it in a replacement made without knowing the deletion. */
const DELETED_RUNS = 2_000;
const DELETED_CHARS = 100_000;
/** The latest frames whose content is noted. */
const FRAMES = 2_000;
const LATENCY_MS = 5_000;
/** Versions kept of one block. */
const VERSIONS = 32;
/** Cells one frame may spend on comparing texts that differ in the middle. */
const COMPARE_CELLS = 4_000_000;
/** Notes of who typed what, kept for a document. */
const AUTHOR_NOTES = 20_000;
/** What a run costs in memory besides its text. */
const RUN_BYTES = 200;

type Id = { client: number; clock: number };
/** An update's structs and deletions, read without applying it. */
type DecodedUpdate = ReturnType<typeof Y.decodeUpdate>;
type Ranges = DecodedUpdate['ds'];
type Kind = 'text' | 'box' | 'leaf' | 'inline';
type Marks = Record<string, unknown>;

const ITEMS = new Set(['listItem', 'taskItem']);

function kindOf(name: string): Kind {
  const type = getDocumentSchema().nodes[name];
  if (!type) return 'box';
  if (type.isTextblock) return 'text';
  if (type.isInline) return 'inline';
  return type.isLeaf || type.isAtom ? 'leaf' : 'box';
}

/** A copied element. Its content is a linked list of runs. */
class Block {
  readonly kind: Kind;
  first: Run | null = null;
  last: Run | null = null;
  readonly attrs = new Map<string, unknown>();
  /** It has a replacement, so its copy is worth keeping. */
  replaced = false;
  /** Its replacement brought an older version back. */
  undone = false;
  /** The pages that replaced it: only they can bring it back with an undo. */
  readonly replacedBy = new Set<number>();
  /** The item of its `id` attribute. */
  idItem: Id | null = null;
  /** The id of the block it took the place of, when it got a new one. */
  alias: string | null = null;
  /**
   * The editor reused the element for another block: it gave it a new id and
   * took the text out. It does so when the last block changes its kind, for
   * the empty paragraph behind it. Set to the frame that did.
   */
  reusedAt = 0;
  /** It copies only a Y.XmlText of a block that stayed: that Y.XmlText's item. */
  home: Id | null = null;
  constructor(
    readonly id: Id, readonly name: string, readonly parent: Block | null,
    /** Made of what a frame brought for an element that was already gone. */
    public fresh: boolean,
    /** For a mention or line break: the element itself, which carries its credit. */
    readonly element: Y.XmlElement | null = null,
  ) {
    this.kind = kindOf(name);
  }
  get blockId(): string | null {
    const id = this.kind === 'inline' ? null : this.attrs.get('id');
    return typeof id === 'string' && id !== '' ? id : null;
  }
  get root(): Block { return this.parent?.root ?? this; }
}

/** `xtext` opens a Y.XmlText; what follows at level 1 is in it. A `child` is an element, or a deleted thing of unknown kind (block null). */
type What = 'text' | 'mark' | 'child' | 'xtext';

class Run {
  prev: Run | null = null;
  next: Run | null = null;
  /** Where its first unit lives now; the others follow it. */
  link: Id | null = null;
  live = true;
  fresh = false;
  /** It arrived when its block had already been replaced. */
  late = false;
  /** Whose page deleted it, when it was deleted before its block was, and in which frame of the server's. */
  deletedBy: number | null = null;
  deletedAt = 0;
  constructor(
    readonly owner: Block | null, readonly client: number, readonly clock: number, public len: number, readonly level: 0 | 1, readonly what: What,
    public text: string | null, readonly mark: readonly [string, unknown] | null, readonly block: Block | null,
    /** The Yjs client of the page it was typed on. */
    public author: number,
  ) {}
}

/** The first place in `list`, which is in order of clocks, that ends after `clock`. */
function placeOf(list: ReadonlyArray<{ clock: number; len: number }>, clock: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle]!.clock + list[middle]!.len <= clock) low = middle + 1; else high = middle;
  }
  return low;
}

/** Runs by id. */
class RunIndex {
  private readonly runs = new Map<number, Run[]>();
  size = 0;

  add(added: Run[]): void {
    const clients = new Map<number, Run[]>();
    for (const run of added) {
      const list = clients.get(run.client);
      if (list) list.push(run); else clients.set(run.client, [run]);
    }
    for (const [client, list] of clients) {
      const held = this.runs.get(client) ?? [];
      if (list.length === 1) held.splice(placeOf(held, list[0]!.clock), 0, list[0]!);
      else {
        for (const run of list) held.push(run);
        held.sort((a, b) => a.clock - b.clock);
      }
      this.runs.set(client, held);
    }
    this.size += added.length;
  }

  find(id: Id): { run: Run; offset: number } | null {
    const list = this.runs.get(id.client);
    const run = list?.[placeOf(list, id.clock)];
    return run && run.clock <= id.clock ? { run, offset: id.clock - run.clock } : null;
  }

  /** The runs that overlap `len` units from `clock`. */
  within(client: number, clock: number, len: number): Run[] {
    const list = this.runs.get(client);
    if (!list) return [];
    const out: Run[] = [];
    for (let i = placeOf(list, clock); i < list.length && list[i]!.clock < clock + len; i += 1) out.push(list[i]!);
    return out;
  }

  /** Cuts `run` before its unit `offset`; returns the second part. */
  split(run: Run, offset: number): Run {
    const rest = new Run(run.owner, run.client, run.clock + offset, run.len - offset, run.level, run.what, run.text?.slice(offset) ?? null, run.mark, run.block, run.author);
    rest.live = run.live;
    rest.fresh = run.fresh;
    rest.late = run.late;
    rest.deletedBy = run.deletedBy;
    rest.deletedAt = run.deletedAt;
    if (run.link) rest.link = { client: run.link.client, clock: run.link.clock + offset };
    run.len = offset;
    if (run.text !== null) run.text = run.text.slice(0, offset);
    if (run.owner) insertRun(run.owner, rest, run);
    this.add([rest]);
    return rest;
  }

  drop(run: Run): void {
    const list = this.runs.get(run.client);
    const at = list?.indexOf(run) ?? -1;
    if (at < 0) return;
    list!.splice(at, 1);
    this.size -= 1;
  }

  remove(gone: (run: Run) => boolean): void {
    for (const [client, list] of this.runs) {
      const kept = list.filter((run) => !gone(run));
      this.size -= list.length - kept.length;
      if (kept.length > 0) this.runs.set(client, kept); else this.runs.delete(client);
    }
  }

  clear(): void {
    this.runs.clear();
    this.size = 0;
  }
}

/** Puts `run` behind `prev` in `owner` (first when null). */
function insertRun(owner: Block, run: Run, prev: Run | null): void {
  const next = prev ? prev.next : owner.first;
  run.prev = prev;
  run.next = next;
  if (prev) prev.next = run; else owner.first = run;
  if (next) next.prev = run; else owner.last = run;
}

function* runsOf(block: Block): Generator<Run> {
  for (let run = block.first; run; run = run.next) yield run;
}

/** The runs of a text block, with those of a Y.XmlText that was removed from it before. */
function* contentOf(block: Block): Generator<Run> {
  for (const run of runsOf(block)) if (run.block?.home) yield* contentOf(run.block); else yield run;
}

/** `block` and every element copied in it that isn't inline, in document order. */
function* blocksOf(block: Block): Generator<Block> {
  yield block;
  if (block.kind !== 'box') return;
  for (const run of runsOf(block)) if (run.block) yield* blocksOf(run.block);
}

const lastOf = <T>(list: readonly T[], is: (one: T) => boolean): T | undefined => [...list].reverse().find(is);
/** The ids `block` goes by. */
const idsOf = (block: Block): string[] => [block.blockId, block.alias].filter((id) => id !== null);
const keyOf = (id: Id) => `${id.client}:${id.clock}`;
const isDead = (item: Y.Item | null) => item === null || item.deleted;

/** Whether `type` is still in the document. */
function isLiveType(type: unknown): type is Y.XmlText | Y.XmlElement | Y.XmlFragment {
  let at = type;
  while (at instanceof Y.AbstractType) {
    if (at._item === null) return true;
    if (at._item.deleted) return false;
    at = at._item.parent;
  }
  return false;
}

/** The part of `ranges` that overlaps `len` units from `clock`, as [start, end). */
function* overlap(ranges: Ranges, client: number, clock: number, len: number): Generator<[number, number]> {
  const list = ranges.clients.get(client);
  if (!list) return;
  for (let i = placeOf(list, clock); i < list.length && list[i]!.clock < clock + len; i += 1) {
    yield [Math.max(clock, list[i]!.clock), Math.min(clock + len, list[i]!.clock + list[i]!.len)];
  }
}

function addRange(ranges: Ranges, { client, clock }: Id, len: number): void {
  const list = ranges.clients.get(client) ?? [];
  ranges.clients.set(client, [...list, { clock, len } as (typeof list)[number]].sort((a, b) => a.clock - b.clock));
}

const holds = (ranges: Ranges, id: Id) => !overlap(ranges, id.client, id.clock, 1).next().done;
/**
 * Whether `ranges` delete the element that `block` copies, as that block, or give it another id. The id is an item of
 * its own, so somebody who deletes the element as another block than it is by now doesn't name it.
 */
const dropped = (block: Block, ranges: Ranges) => holds(ranges, block.idItem ?? block.id);

/** The live units of a text block: a code for each (UTF-16 unit, or a number past it for a mention or line break) and its id. */
type Units = { codes: number[]; clients: number[]; clocks: number[] };

/** Where text or an element goes: in a Y.XmlText, or among an element's children. */
type Place = { text: Y.XmlText; index: number } | { parent: Y.XmlElement | Y.XmlFragment; index: number };

/** Who sent an update, and what is known of what their page had seen. */
export type Sender = {
  /** The Yjs client of the page. */
  page: number | null;
  /** The update is a sync reply. */
  whole: boolean;
  /** The clocks the page had seen when it made the update, when it was made before this connection was in sync. */
  seen?: Map<number, number> | null;
  /** `framesHandled` when the page last told where its cursor is. */
  cursorAt?: number;
  /** `framesHandled` when the page's last connection before this one closed: it had seen nothing after that. */
  leftAt?: number | null;
  /** How long, in ms, a page in sync may take to hear of a change. */
  latency?: number;
};

export type Frame = {
  structs: Y.Item[];
  deletes: Ranges;
  /** The document's clocks before the frame, for the clients in it. */
  clocks: Map<number, number>;
  /** The Yjs client of the page that sent it. */
  page: number | null;
  /** It carries everything its page ever deleted (a sync reply), not only what is new. */
  whole: boolean;
  /** The clocks its page had seen, when known (Sender). */
  seen: Map<number, number> | null;
  /** The last frame before which its page told where its cursor is. */
  cursorAt: number;
  leftAt: number | null;
  /** Its page had seen what came before this moment, when it was in sync. */
  at: number;
  /** It holds things its page made and deleted again, without saying what. */
  hides: boolean;
  blocks: Block[];
};

/** What `after` did, for the credits: whose text went into which element, and which mention became which. */
export type Repair = {
  texts: Array<{ element: Y.XmlElement; author: number }>;
  mentions: Array<{ from: Y.XmlElement | null; to: Y.XmlElement; author: number }>;
};

export class ReplacedBlocks {
  private readonly index = new RunIndex();
  private readonly deleted = new RunIndex();
  /** What `renewKept` wrote again: the old units and the new ones, each linked to the other. */
  private readonly renewals = new RunIndex();
  private deletedOrder: Run[] = [];
  private deletedChars = 0;
  private roots: Array<{ block: Block; bytes: number }> = [];
  /** The copies of each element, by its item: more than one when the editor reused it. */
  private readonly copies = new Map<string, Block[]>();
  private readonly versions = new Map<string, Block[]>();
  /** Copies of a Y.XmlText that was removed from a block that stayed, by its item. */
  private readonly inlineTexts = new Map<string, Block>();
  /** The element that holds a replaced block now. */
  private readonly heads = new Map<string, Id>();
  /** For an element that took the place of a block with another id: that id. */
  private readonly aliases = new Map<string, string>();
  /** By Yjs client: which of its content was typed on another page, in order of clocks. */
  private readonly typed = new Map<number, Array<{ clock: number; len: number; author: number }>>();
  private typedCount = 0;
  /** `client` is this document's to use. */
  private owns = false;
  private readonly codes = new Map<string, number>();
  /** Frames handled so far, and what the latest ones brought: which of them a page had seen tells which deletions it knew. */
  private frames = 0;
  get framesHandled(): number { return this.frames; }
  private brought: Array<{ frame: number; client: number; start: number; end: number; at: number }> = [];

  /**
   * `client` is the Yjs client the moved text is written as. It is small, so
   * that Yjs puts the text before what its typist goes on to type at the
   * same place.
   */
  constructor(private readonly doc: Y.Doc, private readonly fragment: Y.XmlFragment, private client = 0) {}

  /** An estimate of the memory the copies take. */
  get bytes(): number {
    return this.roots.reduce((sum, root) => sum + root.bytes, 0) + this.deletedChars * 2 + (this.deletedOrder.length + this.renewals.size) * RUN_BYTES + this.typedCount * 50;
  }

  // -------------------------------------------------------------------------
  // Before the frame

  /** Copies what `update` is about to delete. Changes nothing in the document. */
  before(update: DecodedUpdate, sender: Sender): Frame {
    const { store } = this.doc;
    this.frames += 1;
    const now = Date.now();
    const structs = update.structs.filter((struct): struct is Y.Item => struct instanceof Y.Item);
    const deletes: Ranges = { clients: new Map(update.ds.clients) } as Ranges;
    // What Yjs holds back may land with this frame.
    if (store.pendingStructs) for (const struct of Y.decodeUpdateV2(store.pendingStructs.update).structs) if (struct instanceof Y.Item) structs.push(struct);
    if (store.pendingDs) {
      for (const [client, ranges] of Y.decodeUpdateV2(store.pendingDs).ds.clients) {
        deletes.clients.set(client, [...(deletes.clients.get(client) ?? []), ...ranges]);
      }
    }
    for (const [client, ranges] of deletes.clients) deletes.clients.set(client, [...ranges].sort((a, b) => a.clock - b.clock));
    const clocks = new Map<number, number>();
    for (const struct of structs) if (!clocks.has(struct.id.client)) clocks.set(struct.id.client, Y.getState(store, struct.id.client));

    const ends = new Map<number, number>();
    for (const { id, length } of structs) ends.set(id.client, Math.max(ends.get(id.client) ?? 0, id.clock + length));
    for (const [client, end] of ends) if (end > clocks.get(client)!) this.brought.push({ frame: this.frames, client, start: clocks.get(client)!, end, at: now });
    if (this.brought.length > FRAMES) this.brought.splice(0, FRAMES / 2);
    const dying = new Set<Y.Item>();
    const renamed: Y.XmlElement[] = [];
    const leaving: Array<{ item: Y.Item; from: number; to: number }> = [];
    for (const [client, ranges] of deletes.clients) {
      const known = store.clients.get(client);
      const end = Y.getState(store, client);
      if (!known) continue;
      for (const { clock, len } of ranges) {
        if (clock >= end) continue;
        for (let i = Y.findIndexSS(known, clock); i < known.length && known[i]!.id.clock < clock + len; i += 1) {
          const item = known[i]!;
          if (!(item instanceof Y.Item) || item.deleted) continue;
          if (item.content instanceof Y.ContentType) dying.add(item);
          if (item.parentSub === 'id' && item.parent instanceof Y.XmlElement && kindOf(item.parent.nodeName) === 'text') renamed.push(item.parent);
          if (item.content instanceof Y.ContentString || this.inline(item)) {
            leaving.push({ item, from: Math.max(0, clock - item.id.clock), to: Math.min(item.length, clock + len - item.id.clock) });
          }
        }
      }
    }
    const inDyingBlock = (item: Y.Item) => {
      for (let at = (item.parent as Y.AbstractType<unknown>)._item; at; at = (at.parent as Y.AbstractType<unknown>)._item) {
        if (dying.has(at) && at.content instanceof Y.ContentType && at.content.type instanceof Y.XmlElement) return true;
      }
      return false;
    };
    const blocks: Block[] = [];
    for (const item of dying) {
      const type = (item.content as Y.ContentType).type;
      if (type instanceof Y.XmlElement && !this.inline(item) && isLiveType(type) && Y.isParentOf(this.fragment, item) && !inDyingBlock(item)) blocks.push(this.copy(type, null, item.id));
    }
    for (const element of renamed) {
      if (dying.has(element._item!) || inDyingBlock(element._item!) || !isLiveType(element)) continue;
      const block = this.copy(element, null, element._item!.id);
      block.reusedAt = this.frames;
      blocks.push(block);
    }
    for (const item of dying) {
      const { type } = item.content as Y.ContentType;
      const parent = item.parent;
      if (!(type instanceof Y.XmlText) || !(parent instanceof Y.XmlElement) || !isLiveType(parent) || inDyingBlock(item) || renamed.includes(parent)) continue;
      const block = this.copy(parent, null, item.id, item);
      block.home = { client: item.id.client, clock: item.id.clock };
      blocks.push(block);
    }
    for (const { item, from, to } of leaving) if (!inDyingBlock(item)) this.noteDeleted(item, from, to, sender.page);
    const hides = update.structs.some((struct) => struct.id.clock + struct.length > Y.getState(store, struct.id.client)
      && (struct instanceof Y.GC || (struct instanceof Y.Item && struct.content instanceof Y.ContentDeleted)));
    return { structs, deletes, clocks, page: sender.page, whole: sender.whole, seen: sender.seen ?? null, cursorAt: sender.cursorAt ?? 0, leftAt: sender.leftAt ?? null, at: now - (sender.latency ?? LATENCY_MS), hides, blocks };
  }

  private inline(item: Y.Item): Y.XmlElement | null {
    const type = item.content instanceof Y.ContentType ? item.content.type : null;
    return type instanceof Y.XmlElement && kindOf(type.nodeName) === 'inline' ? type : null;
  }

  private noteDeleted(item: Y.Item, from: number, to: number, page: number | null): void {
    const element = this.inline(item);
    const text = item.content instanceof Y.ContentString ? item.content.str.slice(from, to) : null;
    const run = new Run(null, item.id.client, item.id.clock + from, to - from, 0, element ? 'child' : 'text', text, null, element ? this.copyInline(element, item.id, null) : null, item.id.client);
    run.live = false;
    run.deletedBy = page;
    run.deletedAt = this.frames;
    this.deleted.add([run]);
    this.deletedOrder.push(run);
    this.deletedChars += run.len;
    if (this.deletedOrder.length <= DELETED_RUNS && this.deletedChars <= DELETED_CHARS) return;
    const dropped = new Set<Run>();
    while (this.deletedOrder.length > DELETED_RUNS / 2 || this.deletedChars > DELETED_CHARS / 2) {
      const oldest = this.deletedOrder.shift()!;
      this.deletedChars -= oldest.len;
      dropped.add(oldest);
    }
    this.deleted.remove((one) => dropped.has(one));
  }

  private copyInline(element: Y.XmlElement, id: Id, parent: Block | null): Block {
    const block = new Block({ client: id.client, clock: id.clock }, element.nodeName, parent, false, element);
    for (const [key, value] of Object.entries(element.getAttributes())) block.attrs.set(key, value);
    return block;
  }

  /** The page `id` was typed on: a replacement holds its text as if whoever made it had typed it. */
  private authorOf(id: Id): number {
    const list = this.typed.get(id.client);
    const found = list?.[placeOf(list, id.clock)];
    return found && found.clock <= id.clock ? found.author : id.client;
  }

  private noteAuthor(id: Id, len: number, author: number): void {
    if (author === id.client) return;
    let list = this.typed.get(id.client);
    if (!list) this.typed.set(id.client, list = []);
    list.splice(placeOf(list, id.clock), 0, { clock: id.clock, len, author });
    this.typedCount += 1;
    for (const [client, oldest] of this.typed) {
      if (this.typedCount <= AUTHOR_NOTES) break;
      const dropped = oldest.splice(0, Math.min(oldest.length, AUTHOR_NOTES / 2)).length;
      this.typedCount -= dropped;
      if (oldest.length === 0) this.typed.delete(client);
    }
  }

  /** Copies `element`, or only its Y.XmlText `only`; of each client's content only what comes before `until`. */
  private copy(element: Y.XmlElement, parent: Block | null, id: Id, only?: Y.Item, until?: (client: number) => number): Block {
    const block = new Block({ client: id.client, clock: id.clock }, element.nodeName, parent, false);
    if (!only) for (const [key, value] of Object.entries(element.getAttributes())) block.attrs.set(key, value);
    const idItem = element._map.get('id');
    if (idItem && !only) block.idItem = { client: idItem.id.client, clock: idItem.id.clock };
    block.alias = this.aliases.get(keyOf(id)) ?? null;
    // An element that was reused may still hold what an earlier copy of it lists.
    const add = (run: Run) => {
      const len = until ? Math.min(run.len, until(run.client) - run.clock) : run.len;
      if (len <= 0 || this.index.find(run)) return;
      if (len < run.len) [run.len, run.text] = [len, run.text?.slice(0, len) ?? null];
      insertRun(block, run, block.last);
    };
    // Letters that moved out of it, one by one: they are part of what others know it as.
    const addMoved = (client: number, clock: number, len: number, level: 0 | 1) => {
      for (const moved of this.cut(client, clock, clock + len)) {
        if (moved.owner) continue;
        this.index.drop(moved);
        const run = new Run(block, client, moved.clock, moved.len, level, 'text', moved.text, null, null, moved.author);
        run.live = false;
        run.link = moved.link;
        insertRun(block, run, block.last);
      }
    };
    const visit = (start: Y.Item | null, level: 0 | 1) => {
      for (let item = start; item; item = item === only ? null : item.right) {
        const { client, clock } = item.id;
        const author = this.authorOf(item.id);
        if (item.deleted) {
          const inside = level === 0 ? this.inlineTexts.get(keyOf(item.id)) : undefined;
          if (inside) {
            // Its units are listed in its own copy; this one stands for it here, with no unit of its own.
            const run = new Run(block, -1, clock, 1, 0, 'child', null, null, inside, author);
            run.live = false;
            insertRun(block, run, block.last);
            continue;
          }
          if (level === 1) addMoved(client, clock, item.length, level);
          let at = clock;
          const gap = (end: number) => {
            if (end <= at) return;
            const run = new Run(block, client, at, end - at, level, level === 1 ? 'text' : 'child', null, null, null, author);
            run.live = false;
            add(run);
          };
          for (const known of this.deleted.within(client, clock, item.length)) {
            const from = Math.max(clock, known.clock);
            const to = Math.min(clock + item.length, known.clock + known.len);
            gap(from);
            const run = new Run(block, client, from, to - from, level, known.what, known.text?.slice(from - known.clock, to - known.clock) ?? null, null, known.block, author);
            run.live = false;
            run.deletedBy = known.deletedBy;
            run.deletedAt = known.deletedAt;
            add(run);
            at = to;
          }
          gap(clock + item.length);
        } else if (item.content instanceof Y.ContentString) {
          add(new Run(block, client, clock, item.length, level, 'text', item.content.str, null, null, author));
        } else if (item.content instanceof Y.ContentFormat) {
          add(new Run(block, client, clock, 1, level, 'mark', null, [String(item.content.key), item.content.value], null, author));
        } else if (item.content instanceof Y.ContentType) {
          const { type } = item.content;
          if (type instanceof Y.XmlText) {
            add(new Run(block, client, clock, 1, 0, 'xtext', null, null, null, author));
            visit(type._start, 1);
          } else if (type instanceof Y.XmlElement) {
            const child = this.inline(item) ? this.copyInline(type, item.id, block) : this.copy(type, block, item.id);
            add(new Run(block, client, clock, 1, 0, 'child', null, null, child, author));
          }
        }
      }
    };
    visit(only ?? element._start, 0);
    return block;
  }

  // -------------------------------------------------------------------------
  // Blocks replaced before the document was loaded

  /** Whether `update` brings content for something that is gone here and that no copy is kept of. */
  misses(update: DecodedUpdate): boolean {
    return update.structs.some((struct) => {
      if (!(struct instanceof Y.Item) || struct.parentSub !== null) return false;
      const near = struct.origin ?? struct.rightOrigin ?? (struct.parent instanceof Y.ID ? struct.parent : null);
      if (!near || near.clock >= Y.getState(this.doc.store, near.client) || this.index.find(near) || this.copies.has(keyOf(near))) return false;
      const item = this.itemAt(near);
      const type = item?.content instanceof Y.ContentType && struct.parent instanceof Y.ID ? item.content.type : item?.parent;
      return !isLiveType(type);
    });
  }

  /**
   * Takes copies of replaced blocks from `fragment`, the document as a page holds
   * it that hasn't heard of their replacement: the text blocks that are gone
   * here while another element has their id. Their text is matched with that
   * element's. What the page hasn't sent yet isn't taken.
   */
  recall(fragment: Y.XmlFragment): void {
    const here = new Map<string, Y.XmlElement>();
    const visit = (parent: Y.XmlFragment | Y.XmlElement, found: (element: Y.XmlElement, id: string) => void) => {
      for (const child of parent.toArray()) {
        if (!(child instanceof Y.XmlElement)) continue;
        const id: unknown = child.getAttribute('id');
        if (kindOf(child.nodeName) === 'text' && typeof id === 'string' && id !== '') found(child, id);
        else visit(child, found);
      }
    };
    visit(this.fragment, (element, id) => { if (!here.has(id)) here.set(id, element); });
    const budget = { cells: COMPARE_CELLS };
    visit(fragment, (element, id) => {
      const now = here.get(id);
      const { client, clock } = element._item!.id;
      if (!now || this.elementAt({ client, clock }) || this.copies.has(keyOf({ client, clock })) || clock >= Y.getState(this.doc.store, client)) return;
      const block = this.copy(element, null, { client, clock }, undefined, (one) => Y.getState(this.doc.store, one));
      this.remember(block);
      block.replaced = true;
      this.setHead(id, now);
      const units = this.unitsOf(now);
      const old = this.copiedUnits(block, (run) => run.live);
      const became = align(old.codes, units.codes, budget);
      const ids = old.runs.map((run, i) => ({ client: run.client, clock: run.clock + old.offsets[i]! }));
      ids.forEach((one, i) => {
        const to = became[i]!;
        if (to >= 0) for (const part of this.cut(one.client, one.clock, one.clock + 1)) part.link = { client: units.clients[to]!, clock: units.clocks[to]! };
      });
    });
    this.forget();
  }

  // -------------------------------------------------------------------------
  // After the frame

  /**
   * Repairs what `frame` did to replaced blocks, in one transaction with
   * `origin`. `allow` is asked with an upper bound of what moving the text
   * may add to the document; when it refuses, nothing is moved. Returns null
   * when there was nothing to do.
   */
  after(frame: Frame, origin: unknown, allow: (bytes: number) => boolean = () => true): Repair | null {
    const { store } = this.doc;
    const gone = frame.blocks.filter((block) => {
      const item = this.itemAt(block.id);
      if (block.reusedAt === 0) return item === null || item.deleted;
      return this.elementAt(block.id)?.getAttribute('id') !== block.blockId;
    });
    if (gone.length === 0 && this.roots.length === 0) return null;
    for (const block of gone) this.remember(block);
    const work = new FrameWork(frame, new Set(gone));
    try {
      this.takeIn(work);
      const bytes = this.mostBytes(work);
      if (bytes > 0 && !allow(bytes)) return null;
      while (!this.owns) {
        if (this.client === 0 || store.clients.has(this.client)) this.client = 1 + Math.floor(Math.random() * 0xfffff);
        else this.owns = true;
      }
      const own = this.doc.clientID;
      this.doc.clientID = this.client;
      try {
        this.doc.transact(() => { this.repair(work); }, origin);
      } finally {
        this.doc.clientID = own;
      }
    } finally {
      for (const [run, len] of work.lengths) for (const part of this.index.within(run.client, run.clock, len)) part.fresh = false;
      for (const block of work.arrivedBlocks) block.fresh = false;
      this.forget();
    }
    return work.done;
  }

  private repair(work: FrameWork): void {
    this.deleteRenewed(work);
    this.renewKept(work);
    this.passOnDeletions(work);
    this.placeArrived(work);
    for (const element of this.newBlocks(work)) this.settle(work, element);
    this.findJoined(work);
    this.findEmpty(work);
    this.placeUnknownChildren(work);
    this.cutSplitEnds(work);
    this.keepStrays(work);
    // The block some of it was typed into may only now be back.
    this.placeArrived(work);
    this.revive(work);
    for (const element of work.surplus) this.removeBlock(element);
  }

  /** The item that holds `id`, or null when Yjs has forgotten or never seen it. */
  private itemAt(id: Id): Y.Item | null {
    if (id.clock >= Y.getState(this.doc.store, id.client)) return null;
    const struct: unknown = Y.getItem(this.doc.store, Y.createID(id.client, id.clock));
    return struct instanceof Y.Item ? struct : null;
  }

  private elementAt(id: Id): Y.XmlElement | null {
    const item = this.itemAt(id);
    const type = item && !item.deleted && item.content instanceof Y.ContentType ? item.content.type : null;
    return type instanceof Y.XmlElement && isLiveType(type) ? type : null;
  }

  private remember(block: Block): void {
    const runs: Run[] = [];
    let chars = 0;
    for (const one of blocksOf(block)) {
      if (one.home) this.inlineTexts.set(keyOf(one.home), one);
      else this.copies.set(keyOf(one.id), [...(this.copies.get(keyOf(one.id)) ?? []), one]);
      for (const id of idsOf(one)) {
        const versions = this.versions.get(id);
        if (versions) versions.push(one); else this.versions.set(id, [one]);
      }
      for (const run of runsOf(one)) {
        runs.push(run);
        chars += run.text?.length ?? 0;
      }
    }
    this.index.add(runs);
    this.grew = true;
    this.roots.push({ block, bytes: runs.length * RUN_BYTES + chars * 2 });
  }

  /** Copies were added since `forget` last looked. */
  private grew = false;
  /** Drops the copies without a replacement, and the oldest ones past the limits. */
  private forget(): void {
    if (!this.grew) return;
    this.grew = false;
    const dropped = new Set<Block>();
    let bytes = this.bytes - this.roots.reduce((sum, root) => sum + root.bytes, 0);
    for (const root of [...this.roots].reverse()) {
      const kept = [...blocksOf(root.block)].some((block) => block.replaced);
      if (!kept || bytes + root.bytes > REMEMBERED_BYTES) dropped.add(root.block);
      else bytes += root.bytes;
    }
    for (const versions of this.versions.values()) {
      if (versions.length > VERSIONS) for (const block of versions.slice(0, versions.length - VERSIONS)) if (block.parent === null && block.kind !== 'box') dropped.add(block);
    }
    if (dropped.size === 0) return;
    this.roots = this.roots.filter((root) => !dropped.has(root.block));
    for (const root of dropped) {
      for (const block of blocksOf(root)) {
        if (this.inlineTexts.get(keyOf(block.id)) === block) this.inlineTexts.delete(keyOf(block.id));
        const others = this.copies.get(keyOf(block.id))?.filter((one) => one !== block) ?? [];
        if (others.length > 0) this.copies.set(keyOf(block.id), others); else this.copies.delete(keyOf(block.id));
        for (const id of idsOf(block)) {
          const left = this.versions.get(id)?.filter((one) => one !== block);
          if (!left) continue;
          if (left.length > 0) this.versions.set(id, left);
          else {
            const head = this.heads.get(id);
            if (head) this.aliases.delete(keyOf(head));
            this.versions.delete(id);
            this.heads.delete(id);
          }
        }
      }
    }
    if (this.roots.length === 0) this.index.clear();
    else this.index.remove((run) => run.owner !== null && dropped.has(run.owner.root));
  }

  // -------------------------------------------------------------------------
  // What arrives for a replaced block

  /** Adds what the frame brought for copied elements to their copies. */
  private takeIn(work: FrameWork): void {
    const { store } = this.doc;
    let left = work.frame.structs.filter((item) => {
      const end = item.id.clock + item.length;
      return end > work.frame.clocks.get(item.id.client)! && end <= Y.getState(store, item.id.client);
    });
    for (let count = -1; left.length > 0 && left.length !== count;) {
      count = left.length;
      left = left.filter((item) => !this.takeInOne(work, item));
    }
    for (const run of [...work.arrived]) {
      for (const [from, to] of [...overlap(work.frame.deletes, run.client, run.clock, run.len)]) {
        for (const part of this.cut(run.client, from, to)) part.live = false;
      }
    }
    // Cutting may have left parts that aren't listed.
    work.arrived = work.arrived.flatMap((run) => this.index.within(run.client, run.clock, work.lengths.get(run)!));
  }

  /** The runs of exactly the units from `from` to `to`. */
  private cut(client: number, from: number, to: number, index = this.index): Run[] {
    return index.within(client, from, to - from).map((run) => {
      const part = run.clock < from ? index.split(run, from - run.clock) : run;
      if (part.clock + part.len > to) index.split(part, to - part.clock);
      return part;
    });
  }

  private takeInOne(work: FrameWork, item: Y.Item): boolean {
    const { client } = item.id;
    const skip = Math.max(0, work.frame.clocks.get(client)! - item.id.clock);
    const clock = item.id.clock + skip;
    const len = item.length - skip;
    const parentId = item.parent instanceof Y.ID ? item.parent : null;
    if (item.parentSub !== null) {
      const parent = parentId ? lastOf(this.copies.get(keyOf(parentId)) ?? [], () => true) : undefined;
      if (!parent) return false;
      if (parent.fresh && item.content instanceof Y.ContentAny) parent.attrs.set(item.parentSub, item.content.arr[0]);
      return true;
    }
    const origin: Id | null = skip > 0 ? { client, clock: clock - 1 } : item.origin;
    const before = origin ? this.index.find(origin) : null;
    const behind = !before && item.rightOrigin ? this.index.find(item.rightOrigin) : null;
    let owner: Block | null = null;
    let level: 0 | 1 = 0;
    let prev: Run | null = null;
    // Next to text that is still there, it is there too.
    if (!before && origin && this.isLiveUnit(origin)) return false;
    if (before) {
      owner = before.run.owner;
      level = before.run.level;
      prev = before.run;
      if (before.offset + 1 < prev.len) this.index.split(prev, before.offset + 1);
      // Behind a whole Y.XmlText: behind what is in it.
      if (prev.what === 'xtext') while (prev.next?.level === 1) prev = prev.next;
    } else if (behind) {
      owner = behind.run.owner;
      level = behind.run.level;
      prev = behind.offset > 0 ? behind.run : behind.run.prev;
      if (behind.offset > 0) this.index.split(behind.run, behind.offset);
    } else if (parentId && !origin && !item.rightOrigin) {
      owner = this.copyOf(work, parentId);
      if (!owner) {
        prev = this.index.find(parentId)?.run ?? null;
        owner = prev?.owner ?? null;
        level = 1;
      }
    }
    if (!owner) return false;
    // Text at either end of a reused element is for the block it was, unless its page knew that it became another.
    // What follows on from such text belongs with it.
    // Typed after the same frame had given the element to the other block.
    const live = this.isLiveUnit({ client, clock });
    // In a block that stayed, next to a Y.XmlText that was removed from it.
    if (live && owner.reusedAt === 0) return false;
    if (owner.reusedAt === this.frames && live) return false;
    const leads = before?.run ?? behind?.run ?? (level === 1 ? prev : null);
    if (owner.reusedAt > 0 && !(leads?.late && leads.client === client) && this.knew(work, owner)) {
      // For the page it was the other block by then; that may have been replaced too.
      const then = this.copyOf(work, owner.id);
      if (then && then !== owner && (then.reusedAt === 0 || !((then.reusedAt === this.frames && live) || this.knew(work, then)))) {
        owner = then;
        const next = item.rightOrigin && this.index.find(item.rightOrigin)?.run;
        prev = next && next.owner === then ? next.prev : then.last;
      } else if (live) return false;
      // Else the element is gone after all: better next to its old text than nowhere.
    }
    let run: Run | null = null;
    if (item.content instanceof Y.ContentString) run = new Run(owner, client, clock, len, level, 'text', item.content.str.slice(skip), null, null, client);
    else if (item.content instanceof Y.ContentFormat) run = new Run(owner, client, clock, len, level, 'mark', null, [String(item.content.key), item.content.value], null, client);
    else if (item.content instanceof Y.ContentType) {
      const { type } = item.content;
      if (type instanceof Y.XmlText) run = new Run(owner, client, clock, 1, 0, 'xtext', null, null, null, client);
      else if (type instanceof Y.XmlElement) {
        const block = new Block({ client, clock }, type.nodeName, owner, true);
        this.copies.set(keyOf(block.id), [block]);
        work.arrivedBlocks.push(block);
        run = new Run(owner, client, clock, 1, 0, 'child', null, null, block, client);
      }
    }
    if (!run) {
      run = new Run(owner, client, clock, len, level, level === 1 ? 'text' : 'child', null, null, null, client);
      run.live = false;
    }
    run.fresh = true;
    run.late = true;
    insertRun(owner, run, prev);
    this.index.add([run]);
    const root = this.roots.find((one) => one.block === owner!.root);
    this.grew = true;
    if (root) root.bytes += RUN_BYTES + (run.text?.length ?? 0) * 2;
    work.arrived.push(run);
    work.lengths.set(run, run.len);
    return true;
  }

  /** The copy of the element `id` as the sender last knew it. */
  private copyOf(work: FrameWork, id: Id): Block | null {
    const copies = this.copies.get(keyOf(id)) ?? [];
    const { seen } = work.frame;
    return lastOf(copies, ({ idItem }) => !seen || !idItem || (seen.get(idItem.client) ?? 0) > idItem.clock) ?? copies[0] ?? null;
  }

  /** Whether the sender knew that `block` had been replaced. */
  private knew(work: FrameWork, block: Block): boolean {
    const { page, seen, cursorAt } = work.frame;
    if (page !== null && block.replacedBy.has(page)) return true;
    if (seen) return !this.unseen(work, block);
    // Whoever sees a block go somewhere else has their cursor moved, or moves it, before typing on.
    return cursorAt >= block.reusedAt;
  }

  /** Whether what took the place of `block` was new to the page that sent the frame. */
  private unseen(work: FrameWork, block: Block): boolean {
    const { seen } = work.frame;
    let link: Id | null = null;
    for (const run of runsOf(block)) if ((link ??= run.link)) break;
    link ??= (block.blockId !== null && this.heads.get(block.blockId)) || null;
    return !seen || !link || (seen.get(link.client) ?? 0) <= link.clock;
  }

  /** An upper bound of what `repair` may write: everything it could move. */
  private mostBytes(work: FrameWork): number {
    let bytes = 0;
    const count = (run: Run, from = 0, to = run.len) => {
      if (!run.live || (run.what !== 'text' && run.what !== 'child')) return;
      bytes += 256;
      for (let i = from; run.text !== null && i < to; i += 1) bytes += run.text.charCodeAt(i) < 0x80 ? 1 : 3;
      if (run.block) bytes += JSON.stringify([...run.block.attrs]).length * 3;
    };
    for (const run of work.arrived) count(run);
    for (const root of work.gone) {
      for (const block of blocksOf(root)) {
        const older = (this.versions.get(block.blockId ?? '')?.length ?? 0) > 1;
        for (const run of runsOf(block)) {
          let at = run.clock;
          for (const [from, to] of older ? [] : overlap(work.frame.deletes, run.client, run.clock, run.len)) {
            if (from > at) count(run, at - run.clock, from - run.clock);
            at = to;
          }
          if (at < run.clock + run.len) count(run, at - run.clock);
        }
      }
    }
    return bytes;
  }

  /** Deletes from the new blocks what the frame deleted from the old ones. */
  private passOnDeletions(work: FrameWork): void {
    if (this.roots.length === 0) return;
    const { deletes } = work.frame;
    const replacedThere = new Map<Block, boolean>();
    const wasReplaced = (block: Block): boolean => {
      const known = replacedThere.get(block);
      if (known !== undefined) return known;
      const is = dropped(block, deletes) || (block.parent !== null && wasReplaced(block.parent));
      replacedThere.set(block, is);
      return is;
    };
    for (const [client, ranges] of deletes.clients) {
      for (const { clock, len } of ranges) {
        for (const run of this.index.within(client, clock, len)) {
          if (!run.owner || run.fresh || !run.live || work.gone.has(run.owner.root) || wasReplaced(run.owner)) continue;
          if (run.what !== 'text' && !(run.what === 'child' && run.block?.kind === 'inline')) continue;
          for (const part of this.cut(client, Math.max(clock, run.clock), Math.min(clock + len, run.clock + run.len))) {
            if (work.renewed.some((one) => one.client === client && one.clock <= part.clock && part.clock < one.clock + one.len)) continue;
            part.live = false;
            part.deletedBy = work.frame.page;
            this.deleteLinked(part, work.frame.page);
          }
        }
      }
    }
  }

  /** Follows links from `id` for at most `len` units: to where they are in the document, or to the run where the links end. */
  private follow(id: Id, len: number): { id: Id; len: number; run: Run | null; offset: number } {
    let at = id;
    let left = len;
    for (let hops = 0; hops < 1_000; hops += 1) {
      const found = this.index.find(at);
      if (!found) return { id: at, len: left, run: null, offset: 0 };
      left = Math.min(left, found.run.len - found.offset);
      if (!found.run.link) return { id: at, len: left, run: found.run, offset: found.offset };
      at = { client: found.run.link.client, clock: found.run.link.clock + found.offset };
    }
    return { id: at, len: left, run: null, offset: 0 };
  }

  private deleteLinked(run: Run, page: number | null): void {
    if (!run.link) return;
    for (let offset = 0; offset < run.len;) {
      const to = this.follow({ client: run.client, clock: run.clock + offset }, run.len - offset);
      if (!to.run) this.deleteLive(to.id, to.len, page);
      offset += to.len;
    }
  }

  private deleteLive(id: Id, len: number, page: number | null): void {
    for (let clock = id.clock; clock < id.clock + len;) {
      const item = this.itemAt({ client: id.client, clock });
      if (!item) return;
      const offset = clock - item.id.clock;
      const count = Math.min(item.length - offset, id.clock + len - clock);
      clock += count;
      const parent = item.parent;
      if (item.deleted || !isLiveType(parent)) continue;
      this.noteDeleted(item, offset, offset + count, page);
      parent.delete(this.lengthBefore(item) + offset, count);
    }
  }

  /** How much live content comes before `item` in its parent. */
  private lengthBefore(item: Y.Item): number {
    let length = 0;
    for (let at = item.left; at; at = at.left) if (!at.deleted && at.countable) length += at.length;
    return length;
  }

  /** Puts what arrived for replaced blocks into the blocks that took their place. */
  private placeArrived(work: FrameWork): void {
    const owners = new Set<Block>();
    for (const run of work.arrived) if (run.owner && !run.owner.fresh) owners.add(run.owner);
    for (const owner of owners) {
      // What the sender typed and then replaced itself is in its replacement.
      if (work.gone.has(owner.root)) continue;
      for (const run of [...runsOf(owner)]) {
        if (!run.fresh || !run.live || run.link) continue;
        if (owner.kind !== 'text') this.placeChild(work, run);
        else if (this.move(work, run) && owner.reusedAt > 0) this.deleteLive(run, run.len, null);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Moving text

  /** The marks that apply to `run` in its copy. */
  private marksAt(run: Run): Marks {
    const marks: Marks = {};
    if (run.level === 0) return marks;
    let start: Run | null = run;
    while (start && start.what !== 'xtext') start = start.prev;
    for (let at = start ?? run.owner?.first ?? null; at && at !== run; at = at.next) {
      if (at.what !== 'mark' || !at.live) continue;
      if (at.mark![1] === null) delete marks[at.mark![0]]; else marks[at.mark![0]] = at.mark![1];
    }
    return marks;
  }

  /** The place in the document next to the unit `id`: behind it, or before it. */
  private placeAt(id: Id, behind: boolean): Place | null {
    const item = this.itemAt(id);
    const parent = item?.parent;
    if (!item || !isLiveType(parent)) return null;
    const index = this.lengthBefore(item) + (item.deleted ? 0 : id.clock - item.id.clock + (behind ? 1 : 0));
    return parent instanceof Y.XmlText ? { text: parent, index } : { parent, index };
  }

  /** The place next to the nearest unit before (or behind) `run` that is still in a block, or whose block at least is. */
  private neighbour(run: Run, behind: boolean, live: boolean, visited = new Set<Run>()): Place | null {
    for (let at = behind ? run.prev : run.next; at && !visited.has(at); at = behind ? at.prev : at.next) {
      visited.add(at);
      if (!at.link || (at.what !== 'text' && at.what !== 'child')) continue;
      const to = this.follow({ client: at.client, clock: at.clock + (behind ? at.len - 1 : 0) }, 1);
      if (!to.run) {
        const place = live && !this.isLiveUnit(to.id) ? null : this.placeAt(to.id, behind);
        if (place) return place;
      } else if (to.run !== at) {
        const place = this.neighbour(to.run, behind, live, visited);
        if (place) return place;
      }
    }
    return null;
  }

  private placeFor(run: Run): Place | null {
    const place = this.neighbour(run, true, true) ?? this.neighbour(run, false, true) ?? this.neighbour(run, true, false) ?? this.neighbour(run, false, false);
    if (place) return place;
    if (run.owner?.home) return this.placeAt(run.owner.home, true);
    const id = run.owner?.blockId;
    const element = id ? this.liveBlock(id) : null;
    // Nothing of it is left to go by: at its end.
    return element && kindOf(element.nodeName) === 'text' ? { parent: element, index: element.length } : null;
  }

  /** The live element with block id `id`: the one known to hold it, else the first in the document. */
  private liveBlock(id: string): Y.XmlElement | null {
    const head = this.heads.get(id);
    const known = head ? this.elementAt(head) : null;
    if (known) return known;
    if (!this.versions.has(id)) return null;
    const visit = (parent: Y.XmlFragment | Y.XmlElement): Y.XmlElement | null => {
      for (const child of parent.toArray()) {
        if (!(child instanceof Y.XmlElement)) continue;
        const kind = kindOf(child.nodeName);
        if (kind !== 'inline' && child.getAttribute('id') === id) return child;
        const found = kind === 'box' ? visit(child) : null;
        if (found) return found;
      }
      return null;
    };
    const found = visit(this.fragment);
    if (found) this.heads.set(id, found._item!.id);
    return found;
  }

  /** Copies `run` to where its neighbours are now, and links it. False when there is no such place. */
  private move(work: FrameWork, run: Run): boolean {
    const place = this.placeFor(run);
    if (!place) return false;
    const block = 'text' in place ? place.text.parent : place.parent;
    if (!(block instanceof Y.XmlElement) || kindOf(block.nodeName) !== 'text') return false;
    if (run.what === 'text') run.link = this.insertText(place, block, run.text!, this.marksAt(run));
    else if (run.block?.kind === 'inline') run.link = this.insertInline(work, place, block, run.block, run.author);
    if (!run.link) return false;
    this.noteAuthor(run.link, run.what === 'text' ? run.len : 1, run.author);
    work.done.texts.push({ element: block, author: run.author });
    return true;
  }

  private insertText(place: Place, block: Y.XmlElement, text: string, marks: Marks): Id {
    let target: Y.XmlText;
    let index: number;
    if ('text' in place) ({ text: target, index } = place);
    else {
      const children = place.parent.toArray();
      const behind = children[place.index];
      const before = children[place.index - 1];
      if (behind instanceof Y.XmlText) [target, index] = [behind, 0];
      else if (before instanceof Y.XmlText) [target, index] = [before, before.length];
      else {
        [target, index] = [new Y.XmlText(), 0];
        block.insert(place.index, [target]);
      }
    }
    const type = getDocumentSchema().nodes[block.nodeName];
    const allowed: Marks = {};
    for (const [key, value] of Object.entries(marks)) {
      const mark = getDocumentSchema().marks[key.replace(/--[a-zA-Z0-9+/=]{8}$/, '')];
      if (mark && type?.allowsMarkType(mark)) allowed[key] = value;
    }
    return this.write(target, index, text, allowed);
  }

  /** Inserts `text`; returns the id of its first letter. */
  private write(target: Y.XmlText, index: number, text: string, marks: Marks): Id {
    const clock = Y.getState(this.doc.store, this.doc.clientID);
    target.insert(index, text, marks);
    let item = this.itemAt({ client: this.doc.clientID, clock })!;
    while (!(item.content instanceof Y.ContentString)) item = this.itemAt({ client: this.doc.clientID, clock: item.id.clock + item.length })!;
    return { client: item.id.client, clock: item.id.clock };
  }

  /** A mention or line break; as text where the block holds only text. */
  private insertInline(work: FrameWork, place: Place, block: Y.XmlElement, copied: Block, author: number): Id | null {
    const schema = getDocumentSchema();
    const type = schema.nodes[copied.name];
    if (!type) return null;
    if (!schema.nodes[block.nodeName]?.contentMatch.matchType(type)) {
      const text = copied.name === 'hardBreak' ? '\n' : nativeMentionText(copied.attrs.get('kind'), copied.attrs.get('id'));
      if (!text) return null;
      // What follows goes behind all of it.
      const { client, clock } = this.insertText(place, block, text, {});
      return { client, clock: clock + text.length - 1 };
    }
    const element = elementOf(copied);
    if ('text' in place) {
      const { text, index } = place;
      const at = this.lengthBefore(text._item!);
      if (index === 0) block.insert(at, [element]);
      else if (index >= text.length) block.insert(at + 1, [element]);
      else {
        // What is behind it goes into a Y.XmlText of its own, as the editor does it.
        const moved = textUnits(text, index);
        const rest = new Y.XmlText();
        rest.applyDelta(deltaFrom(text, index));
        text.delete(index, text.length - index);
        block.insert(at + 1, [element, rest]);
        const now = textUnits(rest, 0);
        const links: Run[] = [];
        for (let i = 0; i < moved.clocks.length;) {
          let len = 1;
          while (i + len < moved.clocks.length && follows(moved, i, len) && follows(now, i, len)) len += 1;
          const link = new Run(null, moved.clients[i]!, moved.clocks[i]!, len, 1, 'text', textOf(moved.codes.slice(i, i + len)), null, null, moved.clients[i]!);
          link.link = { client: now.clients[i]!, clock: now.clocks[i]! };
          this.noteAuthor(link.link, len, this.authorOf(link));
          links.push(link);
          i += len;
        }
        this.index.add(links);
      }
    } else block.insert(place.index, [element]);
    work.done.mentions.push({ from: copied.element, to: element, author });
    return element._item!.id;
  }

  // -------------------------------------------------------------------------
  // Replacements

  /** The live blocks that got their id in this frame, and those `placeArrived` put in. */
  private newBlocks(work: FrameWork): Set<Y.XmlElement> {
    const blocks = new Set<Y.XmlElement>();
    for (const { id, length } of work.frame.structs) {
      if (id.clock + length <= work.frame.clocks.get(id.client)!) continue;
      const item = this.itemAt(id);
      const element: unknown = item && !item.deleted && item.parentSub === 'id' ? item.parent : null;
      if (element instanceof Y.XmlElement && kindOf(element.nodeName) !== 'inline' && isLiveType(element)) blocks.add(element);
    }
    for (const element of work.placed) blocks.add(element);
    return blocks;
  }

  private codeOf(block: { name: string; attrs: Iterable<[string, unknown]> }): number {
    const key = JSON.stringify([block.name, [...block.attrs].filter(([, value]) => value !== null && value !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))]);
    let code = this.codes.get(key);
    if (code === undefined) {
      if (this.codes.size > 10_000) this.codes.clear();
      code = 0x10000 + this.codes.size;
      this.codes.set(key, code);
    }
    return code;
  }

  private unitsOf(element: Y.XmlElement): Units {
    const units: Units = { codes: [], clients: [], clocks: [] };
    for (let item = element._start; item; item = item.right) {
      if (item.deleted || !(item.content instanceof Y.ContentType)) continue;
      const { type } = item.content;
      if (type instanceof Y.XmlText) textUnits(type, 0, units);
      else if (type instanceof Y.XmlElement) {
        units.codes.push(this.codeOf({ name: type.nodeName, attrs: Object.entries(type.getAttributes()) }));
        units.clients.push(item.id.client);
        units.clocks.push(item.id.clock);
      }
    }
    return units;
  }

  /** The units of a copy that `use` accepts, with where each is. Runs of unknown content are left out. */
  private copiedUnits(block: Block, use: (run: Run) => boolean): { codes: number[]; runs: Run[]; offsets: number[] } {
    const out = { codes: [] as number[], runs: [] as Run[], offsets: [] as number[] };
    for (const run of contentOf(block)) {
      if (!use(run)) continue;
      if (run.what === 'text' && run.text !== null) {
        for (let i = 0; i < run.len; i += 1) {
          out.codes.push(run.text.charCodeAt(i));
          out.runs.push(run);
          out.offsets.push(i);
        }
      } else if (run.what === 'child' && run.block?.kind === 'inline') {
        out.codes.push(this.codeOf({ name: run.block.name, attrs: run.block.attrs }));
        out.runs.push(run);
        out.offsets.push(0);
      }
    }
    return out;
  }

  /** Cuts the runs of `block` so that each is wholly in the frame's delete set or wholly not; returns those in it. */
  private knownRuns(work: FrameWork, block: Block): Set<Run> {
    const known = new Set<Run>();
    for (const run of [...contentOf(block)]) {
      for (const [from, to] of [...overlap(work.frame.deletes, run.client, run.clock, run.len)]) for (const part of this.cut(run.client, from, to)) known.add(part);
    }
    return known;
  }

  /**
   * For each unit of `now`, the unit of the copy `old` it was made of: its
   * run and offset. Text deleted from `old` before (which the sender may not
   * have known) counts where the live text leaves a gap that holds it.
   */
  private compare(work: FrameWork, old: Block, known: Set<Run> | null, now: Units): { runs: Array<Run | null>; offsets: number[]; all: boolean } {
    const every = this.copiedUnits(old, (run) => known === null || known.has(run));
    const live = this.copiedUnits(old, (run) => run.live && (known === null || known.has(run)));
    const result = { runs: new Array<Run | null>(now.codes.length).fill(null), offsets: new Array<number>(now.codes.length).fill(0), all: false };
    const use = (units: typeof every, at: number, i: number) => {
      result.runs[i] = units.runs[at]!;
      result.offsets[i] = units.offsets[at]!;
    };
    const match = (units: typeof every, at: number, length: number, from: number, to: number) => {
      align(units.codes.slice(at, at + length), now.codes.slice(from, to), work).forEach((i, k) => { if (i >= 0) use(units, at + k, from + i); });
    };
    if (sameCodes(live.codes, now.codes)) now.codes.forEach((_, i) => use(live, i, i));
    // What a single change deleted with the block was all there for its page.
    else if (!work.frame.whole && known !== null) match(every, 0, every.codes.length, 0, now.codes.length);
    else {
      const matched = align(live.codes, now.codes, work);
      matched.forEach((i, at) => { if (i >= 0) use(live, at, i); });
      // Text deleted before, a run at a time, where it was: between the live text around it.
      let from = 0;
      for (let at = 0, liveAt = 0; at < every.codes.length;) {
        const run = every.runs[at]!;
        if (run.live) {
          if (matched[liveAt]! >= 0) from = matched[liveAt]! + 1;
          liveAt += 1;
          at += 1;
          continue;
        }
        let length = 1;
        while (every.runs[at + length] === run) length += 1;
        let to = from;
        while (to < now.codes.length && result.runs[to] === null) to += 1;
        if (known === null || this.unaware(work, run)) match(every, at, length, from, to);
        // The page may have known. Only a longer stretch is surely the old text and not typed again.
        else if (length >= 4) {
          const found = indexOfCodes(now.codes.slice(from, to), every.codes.slice(at, at + length), work);
          if (found >= 0) match(every, at, length, from + found, from + found + length);
        }
        while (from < to && result.runs[from] !== null) from += 1;
        at += length;
      }
    }
    result.all = result.runs.every((run) => run !== null);
    return result;
  }

  /**
   * Whether the sender may not have known that `run` was deleted. An update's
   * delete set says so. A sync reply also names what its page knew to be
   * deleted; the server sends its changes in order, so what else the page had
   * seen tells.
   */
  private unaware(work: FrameWork, run: Run): boolean {
    const { whole, seen, page, leftAt } = work.frame;
    if (!whole || run.fresh || (leftAt !== null && run.deletedAt > leftAt)) return true;
    if (seen && run.deletedAt > 0) {
      for (const { frame, client, end } of this.brought) {
        if (client === page) continue;
        const had = (seen.get(client) ?? 0) >= end;
        if (!had && frame <= run.deletedAt) return true;
        if (had && frame > run.deletedAt) return false;
      }
    }
    // The page typed nothing that it doesn't show here, so it can't have typed the text again.
    if (run.block?.name === 'nativeMention') return true;
    return !work.frame.hides && !work.arrived.some((one) => one.text !== null && run.text !== null && one.text.includes(run.text));
  }

  /**
   * The older version that an undo or redo brought back as `now`: a remembered
   * one named `name` that the page itself had replaced, `base` itself when
   * the page never sent the older one, or null. `versions` are those of the
   * block, `current` the one the document held. A sync reply may hold an undo
   * and another change of kind after it.
   */
  private broughtBackBy(work: FrameWork, versions: Block[], name: string, current: Block | null, base: Block | null, now: Units): Block | null {
    const { page, whole } = work.frame;
    if (page === null) return null;
    // Its leftover may still hold what others typed, so that its page didn't delete that.
    const rest = current?.reusedAt ? this.elementAt(current.id) : null;
    if (base && !(rest && !rest.getAttribute('id')) && this.isSame(work, base, now)) return null;
    return lastOf(versions, (block) => block !== current && (block.name === name || whole) && block.replacedBy.has(page) && this.broughtBack(work, block, now))
      ?? (base && base === current && this.leavesOutOthers(work, base, now) ? base : null);
  }

  /** Decides what the new block `element` replaces, and merges that into it. */
  private settle(work: FrameWork, element: Y.XmlElement): void {
    const id: unknown = element.getAttribute('id');
    if (typeof id !== 'string' || id === '' || work.settled.has(id)) return;
    const versions = this.versions.get(id)?.filter((block) => !block.fresh);
    if (!versions) return;
    const kind = kindOf(element.nodeName);
    if (kind === 'box') return;
    const { deletes, whole, page } = work.frame;
    let old = lastOf(versions, (block) => work.gone.has(block.root)) ?? null;
    const head = this.heads.get(id);
    let other = head ? this.elementAt(head) : null;
    if (other === element) other = null;
    let base = old && dropped(old, deletes) ? old : lastOf(versions, (block) => dropped(block, deletes)) ?? null;
    if (base && base !== old && whole && !this.unseen(work, base)) base = null;

    const now = this.unitsOf(element);
    const undone = kind === 'text' ? this.broughtBackBy(work, versions, element.nodeName, old, base, now) : null;
    if (!old && other && !base && !undone) return;
    if (!old && !other && !base && !undone) return;
    if (!old && other) {
      old = this.copy(other, null, other._item!.id);
      this.remember(old);
      work.surplus.push(other);
    }
    // An undo may leave the element it took the block out of, without an id, when others typed in it.
    const rest = old?.reusedAt ? this.elementAt(old.id) : null;
    if (rest && rest !== element && !rest.getAttribute('id')) work.surplus.push(rest);
    work.settled.add(id);
    this.setHead(id, element);
    // It may have been a block with another id before that.
    if (old?.alias && !work.settled.has(old.alias)) {
      work.settled.add(old.alias);
      this.setHead(old.alias, element);
    }
    for (const block of [old, base]) if (block) this.replaceBy(work, block);
    // The text may be the same as before the undo, when others only added blocks beside it.
    const back = undone !== null || (!whole && versions.some((block) => block !== old && block.name === element.nodeName && page !== null && block.replacedBy.has(page)));
    if (old && back) old.undone = true;
    if (kind !== 'text' || (old && old.kind !== 'text')) return;
    this.merge(work, element, now, old, base, undone);
  }

  private setHead(id: string, element: Y.XmlElement): void {
    const key = element._item!.id;
    this.heads.set(id, { client: key.client, clock: key.clock });
    if (element.getAttribute('id') !== id) this.aliases.set(keyOf(key), id);
  }

  private replaceBy(work: FrameWork, block: Block): void {
    block.replaced = true;
    if (block.home) return;
    if (work.frame.page !== null) block.replacedBy.add(work.frame.page);
  }

  /** Whether `now` was all in `base`, and has everything others had there, as far as its sender knew it. */
  private isSame(work: FrameWork, base: Block, now: Units): boolean {
    const known = this.knownRuns(work, base);
    const foreign = this.copiedUnits(base, (run) => run.live && known.has(run) && run.author !== work.frame.page);
    const made = this.compare(work, base, known, now);
    return made.all && isWithin(foreign.codes, now.codes);
  }

  /**
   * Whether `now` is the copy `block` as an undo or redo brings it back: with
   * all it held, except what its page typed there itself or didn't know. The
   * page may have typed on since.
   */
  private broughtBack(work: FrameWork, block: Block, now: Units): boolean {
    const made = this.compare(work, block, null, now);
    if (!made.all && made.runs.every((run) => run === null)) return false;
    const others = this.copiedUnits(block, (run) => run.live && run.what === 'text' && run.author !== work.frame.page && run.link?.client !== this.client);
    return isWithin(others.codes, now.codes);
  }

  /**
   * Whether `now` is `base`, a block the sender's page made itself, without
   * anything others put in since: the page went back to a version this server
   * never saw. Only said of a single change, which is never an edit as well.
   */
  private leavesOutOthers(work: FrameWork, base: Block, now: Units): boolean {
    const { page, whole } = work.frame;
    if (whole || page === null || base.id.client !== page) return false;
    if (this.copiedUnits(base, (run) => run.live && run.client !== page).codes.length === 0) return false;
    // An undo also writes again what others had deleted.
    return [false, true].some((deleted) => sameCodes(this.copiedUnits(base, (run) => run.client === page && (run.live || (deleted && run.deletedBy !== page))).codes, now.codes));
  }

  /**
   * Makes the units `now` of `element` (all of it, or the stretch a join
   * added) the place of the block that `old` copies: `old` is what the
   * document held, null when its text is spread over live blocks; `base` the
   * version the sender replaced; `undone` the older version it brought back.
   */
  private merge(work: FrameWork, element: Y.XmlElement, now: Units, old: Block | null, base: Block | null, undone: Block | null): void {
    const { page } = work.frame;
    const from = undone ?? base;
    if (!from) return;
    work.taken.add(element);
    const known = base ? this.knownRuns(work, base) : new Set<Run>();
    const removed = !old || base === old ? known : this.knownRuns(work, old);
    const made = this.compare(work, from, undone && undone !== base ? null : known, now);
    if (undone && base && undone !== base) {
      // What came into the block after the version that is back, and is in it all the same; or what that version doesn't lead to.
      const rest = this.compare(work, base, known, now);
      rest.runs.forEach((run, i) => {
        const was = made.runs[i];
        const leads = was && old && this.upTo({ client: was.client, clock: was.clock + made.offsets[i]! }, old);
        if (run && !leads) [made.runs[i], made.offsets[i]] = [run, rest.offsets[i]!];
      });
    }

    // Which unit of `now` each unit of `old` became.
    const became = new Map<Run, Int32Array>();
    const elsewhere: Array<{ id: Id; i: number }> = [];
    const unlinked: Array<{ id: Id; i: number }> = [];
    const taken: Array<{ i: number; by: number | null }> = [];
    made.runs.forEach((run, i) => {
      if (!run) return;
      const id = { client: run.client, clock: run.clock + made.offsets[i]! };
      const at = run.owner === old && !run.link ? { run, offset: made.offsets[i]! } : old && this.upTo(id, old);
      if (at) {
        let list = became.get(at.run);
        if (!list) became.set(at.run, list = new Int32Array(at.run.len).fill(-1));
        if (list[at.offset]! < 0) list[at.offset] = i;
        return;
      }
      const to = this.follow(id, 1);
      if (to.run) {
        // A version since then left it out.
        unlinked.push({ id: to.id, i });
        if (!to.run.live && !to.run.fresh && !(page !== null && to.run.deletedBy === page)) taken.push({ i, by: to.run.deletedBy });
      } else if (!this.isLiveUnit(to.id)) {
        const by = this.deleted.find(to.id)?.run.deletedBy ?? null;
        if (undone && by !== null && by !== page) taken.push({ i, by });
      } else if (!(to.id.client === now.clients[i] && to.id.clock === now.clocks[i])) elsewhere.push({ id: to.id, i });
    });

    // Text of `old` that the sender knew in `base` and left out: it was deleted on purpose.
    const leftOut = new Set<string>();
    if (old && base && base !== old && !undone) {
      for (const run of known) {
        for (let offset = 0; run.link && offset < run.len; offset += 1) {
          const at = this.upTo({ client: run.client, clock: run.clock + offset }, old);
          if (at) leftOut.add(keyOf({ client: at.run.client, clock: at.run.clock + at.offset }));
        }
      }
    }

    const moving: Run[] = [];
    for (const run of old ? [...runsOf(old)] : []) {
      if (run.what !== 'text' && !(run.what === 'child' && run.block)) continue;
      const list = became.get(run);
      const { live, link } = run;
      const moves = (i: number): boolean => {
        if (!live || run.fresh || link) return false;
        // An undo takes back what its own page typed, as far as it deleted it.
        if (undone) return run.author !== page || !removed.has(run);
        return base === old ? !known.has(run) : !leftOut.has(keyOf({ client: run.client, clock: run.clock + i }));
      };
      const total = run.len;
      let rest = run;
      for (let start = 0; start < total;) {
        const to = list ? list[start]! : -1;
        const move = to < 0 && moves(start);
        let end = start + 1;
        while (end < total && (to < 0 ? (list ? list[end]! : -1) < 0 && moves(end) === move : list![end] === to + end - start && follows(now, to, end - start))) end += 1;
        const part = rest;
        if (end < total) rest = this.index.split(part, end - start);
        if (to >= 0) {
          part.link = { client: now.clients[to]!, clock: now.clocks[to]! };
          this.noteAuthor(part.link, end - start, part.author);
          // Somebody else deleted it and the sender didn't know. What the page itself had deleted it took back.
          if (!part.live && !part.fresh && !(page !== null && part.deletedBy === page)) for (let i = to; i < to + end - start; i += 1) taken.push({ i, by: part.deletedBy });
        } else if (move) moving.push(part);
        else if (part.live) {
          part.live = false;
          part.deletedBy = page;
          part.deletedAt = this.frames;
        }
        start = end;
      }
    }
    if (old) {
      old.undone ||= undone !== null;
      work.merged.push(old);
      // Text without a neighbour left goes by the block's id, also by one that only `old` had.
      const { id } = element._item!;
      for (const one of idsOf(old)) if (!work.settled.has(one)) this.heads.set(one, { client: id.client, clock: id.clock });
    }
    const idOf = (i: number): Id => ({ client: now.clients[i]!, clock: now.clocks[i]! });
    for (const { id, i } of unlinked) {
      for (const part of this.cut(id.client, id.clock, id.clock + 1)) {
        part.link = idOf(i);
        this.noteAuthor(part.link, 1, part.author);
      }
    }
    for (const run of moving) if (this.move(work, run) && old!.reusedAt > 0) this.deleteLive(run, run.len, null);
    for (const { id, i } of elsewhere) {
      this.deleteLive(id, 1, page);
      if (this.index.find(id)) continue;
      const link = new Run(null, id.client, id.clock, 1, 1, 'text', now.codes[i]! < 0x10000 ? textOf([now.codes[i]!]) : null, null, null, id.client);
      link.link = idOf(i);
      this.index.add([link]);
    }
    for (const { i, by } of taken) this.deleteLive(idOf(i), 1, by);
  }

  /**
   * An element that the editor reused keeps what its next text has in common
   * with the old one. Writes that again, so that the old units stand for the
   * old block alone, and counts it as deleted by the frame.
   */
  private renewKept(work: FrameWork): void {
    // Without an id it is no other block, but what an undo left behind.
    const reused = [...work.gone].filter((block) => block.kind === 'text' && block.reusedAt === this.frames && block.home === null && this.elementAt(block.id)?.getAttribute('id'));
    if (reused.length === 0) return;
    const made = new Map([...this.newBlocks(work)].map((element) => [element.getAttribute('id') as unknown, element]));
    const { page, seen, deletes } = work.frame;
    const recent = this.brought.filter((one) => one.client !== page && one.at > work.frame.at);
    const isOld = (id: Id) => this.authorOf(id) === page || !recent.some((one) => one.client === id.client && one.start <= id.clock && id.clock < one.end);
    // All are compared before any is changed: two blocks may have changed places.
    const kept = reused.flatMap((block) => {
      const element = made.get(block.blockId);
      if (!element || kindOf(element.nodeName) !== 'text') return [];
      const old = this.copiedUnits(block, (run) => run.live);
      const matched = align(old.codes, this.unitsOf(element).codes, work);
      const left = old.runs.flatMap((run, i) => {
        const id = { client: run.client, clock: run.clock + old.offsets[i]! };
        if (holds(deletes, id)) return [];
        const known = seen ? (seen.get(id.client) ?? 0) > id.clock || this.renewals.find(id)?.run.deletedBy === page : isOld(id);
        return [{ id, run, matched: matched[i]! >= 0, known }];
      });
      // The end of a block that was split: it goes on as a block of its own, in the element it was in.
      if (left.some((one) => one.known && !one.matched)) {
        for (const run of new Set(left.map((one) => one.run))) {
          for (const part of this.cut(run.client, run.clock, run.clock + run.len)) if (!holds(deletes, part)) this.leaveOut(part);
        }
        return [];
      }
      // The same letters again, which its page hadn't seen: somebody took back their deletion.
      return left.flatMap(({ id, run, matched, known }) => (matched && run.what === 'text' ? [{ id, stays: known || !seen }] : []));
    });
    for (let i = 0; i < kept.length;) {
      const { id, stays } = kept[i]!;
      const item = this.itemAt(id);
      let len = 1;
      while (i + len < kept.length && kept[i + len]!.stays === stays && kept[i + len]!.id.client === id.client && kept[i + len]!.id.clock === id.clock + len) len += 1;
      if (item) len = Math.min(len, item.id.clock + item.length - id.clock);
      i += len;
      const text = item?.parent;
      if (!item || item.deleted || !(text instanceof Y.XmlText)) continue;
      const index = this.lengthBefore(item) + id.clock - item.id.clock;
      if (stays) {
        const [part] = deltaFrom(text, index);
        // Behind the old one, so that what its page goes on to write around that comes out in order.
        const now = this.write(text, index + len, part!.insert.slice(0, len), part!.attributes ?? {});
        this.noteAuthor(now, len, this.authorOf(id));
        this.noteRenewal(id, now, len, page);
      }
      text.delete(index, len);
      addRange(deletes, id, len);
    }
  }

  /** Takes `run` out of its copy: its text stays where it is. */
  private leaveOut(run: Run): void {
    const { owner, prev, next } = run;
    if (prev) prev.next = next; else owner!.first = next;
    if (next) next.prev = prev; else owner!.last = prev;
    this.index.drop(run);
  }

  /** Until it hears of it, `page` knows the units from `now` as those from `id`. */
  private noteRenewal(id: Id, now: Id, len: number, page: number | null): void {
    if (this.renewals.size > DELETED_RUNS) this.renewals.clear();
    for (const [from, to] of [[id, now], [now, id]] as const) {
      const run = new Run(null, from.client, from.clock, len, 1, 'text', null, null, null, from.client);
      run.link = { client: to.client, clock: to.clock };
      run.deletedBy = page;
      // The new units, for `renewKept`; the old ones, for `passOnDeletions`.
      run.live = from === now;
      this.renewals.add([run]);
    }
  }

  /** Deletes what `renewKept` wrote again when its page, which hasn't heard of that, now deletes the text it knows. */
  private deleteRenewed(work: FrameWork): void {
    if (this.renewals.size === 0) return;
    const { deletes, page } = work.frame;
    const queue = [...deletes.clients].flatMap(([client, ranges]) => ranges.map(({ clock, len }) => ({ client, clock, len })));
    for (let at = 0; at < queue.length; at += 1) {
      const { client, clock, len } = queue[at]!;
      for (const run of this.renewals.within(client, clock, len)) {
        if (run.live || run.deletedBy !== page) continue;
        const from = Math.max(clock, run.clock);
        const count = Math.min(clock + len, run.clock + run.len) - from;
        const now = { client: run.link!.client, clock: run.link!.clock + from - run.clock };
        work.renewed.push({ client, clock: from, len: count });
        this.deleteLive(now, count, page);
        addRange(deletes, now, count);
        queue.push({ ...now, len: count });
      }
    }
  }

  private isLiveUnit(id: Id): boolean {
    const item = this.itemAt(id);
    return !isDead(item) && isLiveType(item!.parent);
  }

  /** Follows links from `id` until a run of `block`. */
  private upTo(id: Id, block: Block): { run: Run; offset: number } | null {
    let at = id;
    for (let hops = 0; hops < 1_000; hops += 1) {
      const found = this.index.find(at);
      if (!found || (found.run.owner === block && !found.run.link)) return found;
      if (!found.run.link) return null;
      at = { client: found.run.link.client, clock: found.run.link.clock + found.offset };
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Joined blocks

  /** A block the frame deleted while it added the same text to another block was joined to it. */
  private findJoined(work: FrameWork): void {
    const { deletes, whole, clocks } = work.frame;
    const joined = [...work.gone].filter((block) => block.home !== null);
    for (const [id, versions] of this.versions) {
      if (work.settled.has(id)) continue;
      const block = lastOf(versions, (one) => one.kind === 'text' && !one.fresh && dropped(one, deletes) && (work.gone.has(one.root) || !whole || this.unseen(work, one)));
      if (block && !joined.includes(block) && !idsOf(block).some((one) => work.settled.has(one))) joined.push(block);
    }
    if (joined.length === 0) return;
    const blocks = new Set<Y.XmlElement>();
    for (const { id, length } of work.frame.structs) {
      if (id.clock + length <= clocks.get(id.client)!) continue;
      const item = this.itemAt(id);
      const parent: unknown = item && !item.deleted && item.countable ? item.parent : null;
      const block: unknown = parent instanceof Y.XmlText ? parent.parent : parent;
      if (block instanceof Y.XmlElement && kindOf(block.nodeName) === 'text' && isLiveType(block)) blocks.add(block);
    }
    for (const { element } of work.done.texts) if (isLiveType(element)) blocks.add(element);
    if (blocks.size === 0) return;
    const claimed = new Set<string>();
    for (const old of work.merged) for (const run of runsOf(old)) for (let i = 0; !run.fresh && run.link && i < run.len; i += 1) claimed.add(keyOf({ client: run.link.client, clock: run.link.clock + i }));
    const stretches: Array<{ element: Y.XmlElement; units: Units; all: number }> = [];
    for (const element of blocks) {
      const all = this.unitsOf(element);
      let units: Units | null = null;
      for (let i = 0; i < all.codes.length; i += 1) {
        const id = { client: all.clients[i]!, clock: all.clocks[i]! };
        const isNew = (id.client === this.client ? id.clock >= work.firstClock(this.doc, this.client) : clocks.has(id.client) && id.clock >= clocks.get(id.client)!) && !claimed.has(keyOf(id));
        if (!isNew) { units = null; continue; }
        if (!units) stretches.push({ element, all: all.codes.length, units: units = { codes: [], clients: [], clocks: [] } });
        units.codes.push(all.codes[i]!);
        units.clients.push(id.client);
        units.clocks.push(id.clock);
      }
    }
    for (const block of joined) {
      const known = this.knownRuns(work, block);
      const texts = [this.copiedUnits(block, (run) => known.has(run)).codes, this.copiedUnits(block, (run) => known.has(run) && run.live).codes];
      for (const stretch of stretches) {
        const { codes } = stretch.units;
        // Text of a block that nobody else replaced may also have been cut or changed since: all the rest of it is gone.
        const gone = work.gone.has(block.root);
        const match = texts.map((text) => matchJoined(codes, text, whole ? 4 : 1, work)).find((one) => one !== null)
          ?? (texts.some((text) => text.length > 0 && this.alike(work, codes, text, stretch.all === codes.length, gone)) ? { at: 0, length: codes.length } : undefined);
        if (!match) continue;
        const { at, length } = match;
        const start = Math.max(0, at);
        const units: Units = {
          codes: stretch.units.codes.slice(start, start + length), clients: stretch.units.clients.slice(start, start + length), clocks: stretch.units.clocks.slice(start, start + length),
        };
        // The same text can't be the place of a second block; what is before and behind it can.
        const { codes: all, clients, clocks: at0 } = stretch.units;
        stretches.push({ element: stretch.element, all: stretch.all, units: { codes: all.slice(start + length), clients: clients.slice(start + length), clocks: at0.slice(start + length) } });
        for (const list of [all, clients, at0]) list.length = start;
        const id = block.blockId;
        let old: Block | null = work.gone.has(block.root) ? block : null;
        const head = id === null ? undefined : this.heads.get(id);
        const now = head ? this.elementAt(head) : null;
        const other = !old && now !== stretch.element ? now : null;
        if (other) {
          old = this.copy(other, null, other._item!.id);
          this.remember(old);
          work.surplus.push(other);
          this.replaceBy(work, old);
        }
        this.replaceBy(work, block);
        if (id !== null) {
          work.settled.add(id);
          const element = stretch.element._item!.id;
          // A block of its own, which only got a new id; or a part of another block.
          if (stretch.all === length && element.clock >= (clocks.get(element.client) ?? Infinity)) this.setHead(id, stretch.element);
          else if (now !== stretch.element) this.heads.delete(id);
        }
        this.merge(work, stretch.element, units, old, block, old === block ? this.broughtBackBy(work, idsOf(block).flatMap((one) => this.versions.get(one) ?? []), stretch.element.nodeName, block, block, units) : null);
        break;
      }
    }
  }

  /**
   * A block that was empty for whoever replaced it, and whose replacement got
   * a new id, is known only by its place: right next to the new block.
   */
  private findEmpty(work: FrameWork): void {
    const { deletes, clocks } = work.frame;
    for (const root of work.gone) {
      const texts = [...blocksOf(root)].filter((block) => block.kind === 'text');
      const [block] = texts;
      if (texts.length !== 1 || !block || block.home || work.merged.includes(block) || !dropped(block, deletes) || idsOf(block).some((id) => work.settled.has(id))) continue;
      const known = this.knownRuns(work, block);
      const text = (run: Run) => run.live && (run.what === 'text' || (run.what === 'child' && run.block !== null));
      if ([...known].some(text)) continue;
      const item = this.itemAt(root.id);
      if (!item) continue;
      let next = item.right;
      while (next?.deleted) next = next.right;
      let before = item.left;
      while (before?.deleted) before = before.left;
      const made = [before, next].map((one) => {
        let type: unknown = one && one.id.clock >= (clocks.get(one.id.client) ?? Infinity) && one.content instanceof Y.ContentType ? one.content.type : null;
        while (type instanceof Y.XmlElement && kindOf(type.nodeName) === 'box') type = type.get(0);
        return type instanceof Y.XmlElement && kindOf(type.nodeName) === 'text' && !work.taken.has(type) ? type : null;
      }).find((one) => one !== null);
      if (!made) continue;
      this.replaceBy(work, block);
      const id = block.blockId;
      if (id !== null) {
        work.settled.add(id);
        this.setHead(id, made);
      }
      this.merge(work, made, this.unitsOf(made), block, block, null);
    }
  }

  /** Whether `added` is a part of `text` or holds all of it (`part`: that counts), or, when it is `all` of its block, mostly the same. */
  private alike(work: FrameWork, added: number[], text: number[], all: boolean, part: boolean): boolean {
    if (part && added.length >= 3 && indexOfCodes(text, added, work) >= 0) return true;
    if (!all && !part) return false;
    // Only stretches count: any two sentences have many single letters in common.
    const at = align(text, added, work);
    let same = 0;
    for (let i = 0; i < at.length;) {
      let len = 1;
      while (at[i]! >= 0 && at[i + len] === at[i]! + len) len += 1;
      if (at[i]! >= 0 && len >= 3) same += len;
      i += len;
    }
    // A short block that only lost letters.
    if (all && added.length >= 3 && added.length * 3 >= text.length && isWithin(added, text)) return true;
    // Joined to another block, and changed since.
    if (!all) return same * 4 >= text.length * 3;
    return same > 0 && same * 2 >= Math.min(text.length, added.length) && same * 3 >= Math.max(text.length, added.length);
  }

  // -------------------------------------------------------------------------
  // New children of replaced lists, quotes and other containers

  /** Moves the children of a replaced container that its sender didn't know. */
  private placeUnknownChildren(work: FrameWork): void {
    const { deletes, page } = work.frame;
    for (const root of work.gone) {
      const blocks = [...blocksOf(root)];
      if (!blocks.some((block) => block.replaced)) continue;
      for (const box of blocks) {
        if (box.kind !== 'box' || (box.parent && !holds(deletes, box.id) && !work.undoneAround(box))) continue;
        for (const run of [...runsOf(box)]) {
          if (!run.live || run.fresh || run.link || !run.block) continue;
          if (holds(deletes, run) && !(run.author !== page && work.undoneAround(run.block))) continue;
          this.placeChild(work, run);
        }
      }
    }
  }

  /**
   * Somebody split a block, and a page that hadn't heard of it replaces the
   * whole block. When the text that the split took out of it was deleted
   * before the document was loaded, only the blocks behind it tell: what they
   * hold goes from the end of the replacement.
   */
  private cutSplitEnds(work: FrameWork): void {
    const { seen, whole } = work.frame;
    if (!whole || !seen) return;
    for (const old of work.merged) {
      if (old.home || !old.blockId) continue;
      let gone = false;
      for (let run = old.last; run && !run.live; run = run.prev) gone ||= run.what === 'text' && run.text === null;
      const element = gone ? this.liveBlock(old.blockId) : null;
      if (!element || !work.taken.has(element)) continue;
      const behind: number[] = [];
      let cut = 0;
      const now = this.unitsOf(element);
      for (let next = nextText(element), count = 0; next && count < 8; next = nextText(next), count += 1) {
        const id = next._map.get('id')?.id;
        if (!work.placed.includes(next) && !(id && (seen.get(id.client) ?? 0) <= id.clock)) break;
        behind.push(...this.unitsOf(next).codes);
        if (behind.length > now.codes.length) break;
        if (behind.length > 0 && sameCodes(now.codes.slice(-behind.length), behind)) cut = behind.length;
      }
      for (let i = now.codes.length - cut; i < now.codes.length; i += 1) this.deleteLive({ client: now.clients[i]!, clock: now.clocks[i]! }, 1, null);
    }
  }

  /**
   * Keeps what the sender can't have meant to delete: text that others typed
   * into a Y.XmlText of a block that stays, and into an element that the
   * sender deleted as the block it had been before it was reused.
   */
  private keepStrays(work: FrameWork): void {
    const { deletes, page } = work.frame;
    for (const root of work.gone) {
      for (const block of blocksOf(root)) {
        if (block.kind !== 'text' || work.merged.includes(block)) continue;
        const reused = block.home === null && block.idItem !== null && !dropped(block, deletes) && holds(deletes, block.id);
        if (block.home === null && !reused) continue;
        const known = this.knownRuns(work, block);
        const unknown = [...runsOf(block)].filter((run) => run.live && !known.has(run) && !run.link && (run.what === 'text' || run.block));
        this.replaceBy(work, block);
        if (block.home) {
          for (const run of unknown) this.move(work, run);
          for (const run of known) if (!run.link) [run.live, run.deletedBy, run.deletedAt] = [false, page, this.frames];
          continue;
        }
        if (unknown.length === 0) continue;
        const place = this.placeAt(block.id, true);
        for (const run of known) if (run.what === 'text' || run.block) run.live = false;
        const [made] = build(work, block, block.name);
        if (!made || !place || 'text' in place || !this.fits(place.parent, place.index, [block.name])) continue;
        place.parent.insert(place.index, [made.element]);
        this.linkBuilt(work, made);
      }
    }
  }

  /**
   * An undo may write into an element that is gone here, because somebody
   * else replaced the block too, and delete the block that took its place:
   * then the element comes back with what the undo wrote.
   */
  private revive(work: FrameWork): void {
    const owners = new Set(work.arrived.filter((run) => run.live && !run.link && run.level === 1).map((run) => run.owner!));
    for (const block of owners) {
      if (block.kind !== 'text' || block.home || block.fresh) continue;
      const last = lastOf([...work.gone].flatMap((root) => [...blocksOf(root)]), (one) => !work.merged.includes(one)
        && dropped(one, work.frame.deletes) && idsOf(one).some((id) => idsOf(block).includes(id) && !work.settled.has(id)));
      const place = last && this.placeAt(last.id, true);
      if (!place || 'text' in place) continue;
      work.revived = block;
      const [made] = build(work, block, block.name);
      if (made && this.fits(place.parent, place.index, [block.name])) {
        place.parent.insert(place.index, [made.element]);
        this.linkBuilt(work, made);
        this.settle(work, made.element);
      }
      work.revived = null;
    }
  }

  /** The element in the document that `block` became. */
  private counterpart(block: Block): Y.XmlElement | null {
    const own = block.blockId ? this.liveBlock(block.blockId) : null;
    if (own) return own;
    const inner = [...blocksOf(block)].filter((one) => one !== block && one.kind !== 'box' && one.blockId !== null)
      .map((one) => this.liveBlock(one.blockId!)).filter((one) => one !== null);
    const first = inner[0];
    if (!first) return null;
    const names = ITEMS.has(block.name) ? ITEMS : new Set([block.name]);
    for (let at: unknown = first.parent; at instanceof Y.XmlElement; at = at.parent) if (names.has(at.nodeName)) return at;
    for (let at: unknown = inner.at(-1); at instanceof Y.XmlElement; at = at.parent) if (at.parent === first.parent) return at;
    return first;
  }

  /** Puts a copied child of a container next to what its neighbours became. */
  private placeChild(work: FrameWork, run: Run): void {
    const child = run.block;
    if (!child || child.kind === 'inline') return;
    for (const behind of [true, false]) {
      for (let at = behind ? run.prev : run.next; at; at = behind ? at.prev : at.next) {
        if (!at.block) continue;
        const next = (at.link && this.elementAt(at.link)) || this.counterpart(at.block);
        if (next && this.insertChild(work, run, child, next, behind)) return;
      }
    }
  }

  private insertChild(work: FrameWork, run: Run, child: Block, next: Y.XmlElement, behind: boolean): boolean {
    for (let at: Y.XmlElement = next; ;) {
      const parent = at.parent;
      if (!(parent instanceof Y.XmlElement) && parent !== this.fragment) return false;
      const index = this.lengthBefore(at._item!) + (behind ? 1 : 0);
      const isItem = ITEMS.has(child.name);
      const shapes: Array<() => Built[]> = [
        () => build(work, child, isItem && ITEMS.has(at.nodeName) ? at.nodeName : child.name),
        () => (child.kind === 'box' ? [...runsOf(child)].flatMap((one) => (one.live && one.block ? build(work, one.block, one.block.name) : [])) : []),
        () => [...blocksOf(child)].filter((one) => one.kind === 'text').flatMap((one) => build(work, one, 'paragraph')),
      ];
      for (const shape of shapes) {
        const made = shape();
        if (made.length === 0 || !this.fits(parent as Y.XmlElement | Y.XmlFragment, index, made.map((one) => one.element.nodeName))) continue;
        (parent as Y.XmlElement).insert(index, made.map((one) => one.element));
        run.link = made[0]!.element._item!.id;
        for (const one of made) this.linkBuilt(work, one);
        // What went in without its container is placed as well.
        for (const box of blocksOf(child)) {
          for (const one of runsOf(box)) {
            const built = one.block && made.find(({ block }) => block === one.block);
            if (built) one.link = built.element._item!.id;
          }
        }
        return true;
      }
      if (!(parent instanceof Y.XmlElement)) return false;
      at = parent;
    }
  }

  /** Whether the schema allows children named `names` at `index` in `parent`. */
  private fits(parent: Y.XmlElement | Y.XmlFragment, index: number, names: string[], removed = 0): boolean {
    const schema = getDocumentSchema();
    const type = parent instanceof Y.XmlElement ? schema.nodes[parent.nodeName] : schema.topNodeType;
    const now = parent.toArray().map((one) => (one instanceof Y.XmlElement ? one.nodeName : 'text'));
    now.splice(index, removed, ...names);
    let match: ReturnType<NonNullable<typeof type>['contentMatch']['matchType']> = type?.contentMatch ?? null;
    for (const name of now) match = match && schema.nodes[name] ? match.matchType(schema.nodes[name]!) : null;
    return match?.validEnd ?? false;
  }

  /** Links a copied element, now in the document, to it, all the way down. */
  private linkBuilt(work: FrameWork, { block, element, children }: Built): void {
    block.replaced = true;
    const id = block.blockId;
    if (id !== null) {
      if (block.fresh && !this.versions.get(id)?.includes(block)) this.versions.set(id, [...(this.versions.get(id) ?? []), block]);
      if (block.kind !== 'box') {
        work.placed.push(element);
        const head = this.heads.get(id);
        if (!head || !this.elementAt(head)) this.heads.set(id, element._item!.id);
      }
    }
    if (block.kind === 'text') {
      const now = this.unitsOf(element);
      const runs = [...runsOf(block)].filter((run) => run.live && (run.fresh || work.revived !== block) && (run.what === 'text' || (run.what === 'child' && run.block)));
      const authors = new Set<number>();
      const inline = element.toArray().filter((one): one is Y.XmlElement => one instanceof Y.XmlElement);
      let i = 0;
      for (let run of runs) {
        for (let left = run.len; left > 0;) {
          let len = 1;
          while (len < left && follows(now, i, len)) len += 1;
          const rest = len < left ? this.index.split(run, len) : null;
          run.link = { client: now.clients[i]!, clock: now.clocks[i]! };
          this.noteAuthor(run.link, len, run.author);
          authors.add(run.author);
          i += len;
          left -= len;
          if (rest) run = rest;
        }
        if (run.block) work.done.mentions.push({ from: run.block.element, to: inline.shift()!, author: run.author });
      }
      for (const author of authors) work.done.texts.push({ element, author });
    }
    for (const child of children) this.linkBuilt(work, child);
    for (const run of runsOf(block)) {
      const made = run.block && children.find((one) => one.block === run.block);
      if (made) run.link = made.element._item!.id;
    }
  }

  /** Removes a block whose content moved, and the containers that leaves empty. */
  private removeBlock(element: Y.XmlElement): void {
    for (let at = element; ;) {
      const parent = at.parent;
      if (!isLiveType(at) || !(parent instanceof Y.XmlElement || parent instanceof Y.XmlFragment)) return;
      const index = this.lengthBefore(at._item!);
      if (parent.length > 1 || !(parent instanceof Y.XmlElement)) {
        if (this.fits(parent, index, [], 1)) parent.delete(index, 1);
        else if (kindOf(element.nodeName) === 'text') {
          // The container needs a block here: an empty one, with an id of its own.
          at = element;
          at.delete(0, at.length);
          at.removeAttribute('id');
        }
        return;
      }
      at = parent;
    }
  }
}

/** One frame's repair in progress. */
class FrameWork {
  /** What the frame brought for copied elements. */
  arrived: Run[] = [];
  readonly arrivedBlocks: Block[] = [];
  /** How long each run was when it arrived; it may have been cut since. */
  readonly lengths = new Map<Run, number>();
  readonly done: Repair = { texts: [], mentions: [] };
  /** What the frame deletes of text that was written again. */
  readonly renewed: Array<Id & { len: number }> = [];
  /** Block ids that have their replacement. */
  readonly settled = new Set<string>();
  /** Copied blocks whose text was matched with their replacement's. */
  readonly merged: Block[] = [];
  /** Live blocks that another one took the place of. */
  readonly surplus: Y.XmlElement[] = [];
  readonly placed: Y.XmlElement[] = [];
  /** Live blocks that took the place of another. */
  readonly taken = new Set<Y.XmlElement>();
  cells = COMPARE_CELLS;
  /** A copy of which only what the frame brought is used. */
  revived: Block | null = null;
  private first: number | null = null;
  constructor(readonly frame: Frame, readonly gone: ReadonlySet<Block>) {}

  /** The clock the repair's own client had when its transaction began. */
  firstClock(doc: Y.Doc, client: number): number {
    this.first ??= doc._transaction?.beforeState.get(client) ?? 0;
    return this.first;
  }

  /** Whether a block next to `block`, or around it, went back to an older version in this frame. */
  undoneAround(block: Block): boolean {
    return block.parent !== null && [...blocksOf(block.root)].some((one) => one.undone);
  }
}

type Built = { block: Block; element: Y.XmlElement; children: Built[] };

function elementOf(block: Block, name = block.name): Y.XmlElement {
  const element = new Y.XmlElement(name);
  const known = getDocumentSchema().nodes[name]?.spec.attrs ?? {};
  for (const [key, value] of block.attrs) {
    if (value !== null && value !== undefined && (name === block.name || key in known)) element.setAttribute(key, value as string);
  }
  return element;
}

/** A new element with a copied one's live content, without the blocks that already have a replacement. */
function build(work: FrameWork, block: Block, name: string): Built[] {
  if (idsOf(block).some((id) => work.settled.has(id))) return [];
  const element = elementOf(block, name);
  if (name === 'taskItem' && block.name !== 'taskItem') element.setAttribute('checked', false as unknown as string);
  if (block.kind === 'leaf') return [{ block, element, children: [] }];
  if (block.kind === 'text') {
    const content: Array<Y.XmlText | Y.XmlElement> = [];
    let text: Y.XmlText | null = null;
    let delta: Array<{ insert: string; attributes: Marks }> = [];
    let marks: Marks = {};
    const close = () => {
      if (text && delta.length > 0) {
        text.applyDelta(delta);
        content.push(text);
      }
      text = null;
    };
    for (const run of runsOf(block)) {
      if (run.level === 0) close();
      if (!run.live || (work.revived === block && !run.fresh)) continue;
      if (run.what === 'text') text ??= new Y.XmlText();
      if (run.what === 'xtext') [text, delta, marks] = [new Y.XmlText(), [], {}];
      else if (run.what === 'mark') {
        const [key, value] = run.mark!;
        marks = { ...marks };
        if (value === null) delete marks[key]; else marks[key] = value;
      } else if (run.what === 'text' && run.text) delta.push({ insert: run.text, attributes: marks });
      else if (run.block) content.push(elementOf(run.block));
    }
    close();
    if (content.length > 0) element.insert(0, content);
    return [{ block, element, children: [] }];
  }
  const children = [...runsOf(block)].flatMap((run) => (run.live && run.block ? build(work, run.block, run.block.name) : []));
  if (children.length === 0) return [];
  const content = children.map((child) => child.element);
  // An item starts with a paragraph.
  if (ITEMS.has(name) && content[0]!.nodeName !== 'paragraph') content.unshift(new Y.XmlElement('paragraph'));
  element.insert(0, content);
  return [{ block, element, children }];
}

/** Whether unit `i + len` of `units` comes right behind the `len` units from `i` in Yjs. */
const follows = (units: Units, i: number, len: number) => units.clients[i + len] === units.clients[i] && units.clocks[i + len] === units.clocks[i]! + len;

function textUnits(text: Y.XmlText, from: number, into: Units = { codes: [], clients: [], clocks: [] }): Units {
  let at = 0;
  for (let item = text._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue;
    for (let i = 0; i < item.length; i += 1, at += 1) {
      if (at < from) continue;
      into.codes.push(item.content instanceof Y.ContentString ? item.content.str.charCodeAt(i) : -1);
      into.clients.push(item.id.client);
      into.clocks.push(item.id.clock + i);
    }
  }
  return into;
}

function deltaFrom(text: Y.XmlText, from: number): Array<{ insert: string; attributes?: Marks }> {
  let at = 0;
  const out: Array<{ insert: string; attributes?: Marks }> = [];
  for (const { insert, attributes } of text.toDelta() as Array<{ insert: string; attributes?: Marks }>) {
    const part = insert.slice(Math.max(0, from - at));
    at += insert.length;
    if (at > from && part) out.push({ insert: part, ...(attributes ? { attributes } : {}) });
  }
  return out;
}

/** The text block that follows `element` in the document, or null. */
function nextText(element: Y.XmlElement): Y.XmlElement | null {
  for (let at: unknown = element; at instanceof Y.XmlElement; at = at.parent) {
    for (let item = at._item?.right ?? null; item; item = item.right) {
      if (item.deleted || !(item.content instanceof Y.ContentType)) continue;
      let type: unknown = item.content.type;
      while (type instanceof Y.XmlElement && kindOf(type.nodeName) === 'box' && type.length > 0) type = type.get(0);
      if (type instanceof Y.XmlElement && kindOf(type.nodeName) === 'text') return type;
      return null;
    }
  }
  return null;
}

const textOf = (codes: number[]) => codes.map((code) => String.fromCharCode(code)).join('');
const sameCodes = (a: number[], b: number[]) => a.length === b.length && a.every((code, i) => code === b[i]);

/** Whether `list` holds `part`, in order, with anything in between. */
function isWithin(part: number[], list: number[]): boolean {
  let at = 0;
  for (const code of list) if (at < part.length && code === part[at]) at += 1;
  return at === part.length;
}

/** Where `added` holds all of `text` (`at`), or that it is all of the end of `text`, of at least `least` units (`at` -1). */
function matchJoined(added: number[], text: number[], least: number, budget: { cells: number }): { at: number; length: number } | null {
  if (text.length === 0 || added.length === 0) return null;
  const at = indexOfCodes(added, text, budget);
  if (at >= 0) return { at, length: text.length };
  const { length } = added;
  return length >= least && length < text.length && sameCodes(text.slice(text.length - length), added) ? { at, length } : null;
}

/** Where `list` holds all of `part`, or -1; also when that costs more than is left of `budget`. */
function indexOfCodes(list: number[], part: number[], budget: { cells: number }): number {
  for (let i = 0; i + part.length <= list.length && budget.cells > 0; i += 1) {
    let k = 0;
    while (k < part.length && list[i + k] === part[k]) k += 1;
    budget.cells -= k + 1;
    if (k === part.length) return i;
  }
  return -1;
}

/** For each unit of `a` the unit of `b` it matches in a longest common sequence, or -1. */
function align(a: number[], b: number[], budget: { cells: number }): Int32Array {
  const out = new Int32Array(a.length).fill(-1);
  let start = 0;
  let [endA, endB] = [a.length, b.length];
  while (start < endA && start < endB && a[start] === b[start]) {
    out[start] = start;
    start += 1;
  }
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
    out[endA] = endB;
  }
  const [n, m] = [endA - start, endB - start];
  if (n === 0 || m === 0 || n * m > budget.cells || Math.min(n, m) > 0xffff) return out;
  budget.cells -= n * m;
  const width = m + 1;
  const best = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      best[i * width + j] = a[start + i] === b[start + j] ? best[(i + 1) * width + j + 1]! + 1 : Math.max(best[(i + 1) * width + j]!, best[i * width + j + 1]!);
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[start + i] === b[start + j]) out[start + i++] = start + j++;
    else if (best[(i + 1) * width + j]! >= best[i * width + j + 1]!) i += 1;
    else j += 1;
  }
  return out;
}
