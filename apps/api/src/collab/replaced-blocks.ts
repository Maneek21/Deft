// Text typed into a block that somebody else replaces at the same time.
//
// Changing a block's kind (paragraph to heading, into or out of a list, a
// quote or code) replaces its Y.XmlElement with a new one that has the same
// block `id`. Yjs deletes the old element with everything in it, also what
// the person who replaced it had never seen, and drops what arrives for it
// later. ReplacedBlocks puts that text into the element that took its place.
// The server calls it around every update frame of a document, under the
// document's writer lock: `before` right before Yjs applies the frame (it
// changes nothing), `after` right after.
//
// Only ids say what happened; two texts being alike never does. An element
// replaces another one when:
// - the frame deletes the element of block `a` and brings a new one for `a`,
//   the only one;
// - or the frame brings one for `a` and deletes an element of `a` that had
//   been replaced already: a page's own change deletes only what the page
//   still had, so two people replaced the block at once, and the two become
//   one;
// - or the editor used the element again for another block (it does so for
//   the empty paragraph at the end), gave `a` a new one, and the page has
//   said what it had seen by then (Sender.seen).
// What the sender knew of the old text is what the frame deletes; live text
// that it doesn't delete moves. Each unit of the old text is linked to the
// unit it became, which gives moved text its place and carries later
// deletions over. A replacement whose text is a plain copy also shows what
// the sender couldn't know was deleted; that is deleted again. A sync reply
// deletes everything its page ever saw deleted, so it proves less.
//
// An undo is a frame that brings back, in its old place (Yjs writes the new
// element right before the old one), an earlier version that the same page
// had replaced, with exactly the text the page knew it with. Then what
// others typed since stays, though the sender knew it.
//
// `after` first plans everything and then writes, in one transaction. All
// planning counts its steps and gives up past MAX_STEPS, which leaves the
// document as Yjs made it. Copies of replaced blocks are kept in memory only,
// up to REMEMBERED_BYTES, the oldest dropped first.
import { randomInt } from 'node:crypto';
import * as Y from 'yjs';
import { getDocumentSchema } from '@deft/doc-schema/extensions';
import { nativeMentionText } from '@deft/doc-schema/nodes/native-mention';

/** What is kept for one document may take this much memory, estimated. */
export const REMEMBERED_BYTES = 3_000_000;
/** The part of it for text deleted from blocks that stay, and for who typed what. */
const NOTES_BYTES = REMEMBERED_BYTES / 4;
/** What one frame may cost: units and items looked at, and cells compared. */
export const MAX_STEPS = 3_000_000;
const MAX_CELLS = 1_000_000;
/** The items copied before one frame; with more to copy, the frame is left as it is. */
const MAX_COPIED = 100_000;
/** Structs that Yjs holds back are looked through only when they are at most this many bytes. */
const PENDING_BYTES = 64 * 1024;
const RUN_BYTES = 250;
const BLOCK_BYTES = 400;
const AUTHOR_BYTES = 100;
/** The most a struct costs besides its text (size-account.ts adds as much for each). */
const STRUCT_BYTES = 200;

type Id = { readonly client: number; readonly clock: number };
type DecodedUpdate = ReturnType<typeof Y.decodeUpdate>;
type Ranges = ReadonlyMap<number, ReadonlyArray<{ clock: number; len: number }>>;
type Marks = Record<string, unknown>;
type Kind = 'text' | 'box' | 'leaf' | 'inline';
type Parent = Y.XmlElement | Y.XmlFragment;
/** A person on one page: the same person in two tabs is two. */
type Author = { readonly user: string; readonly client: number };

const ITEMS = new Set(['listItem', 'taskItem']);

/** Who sent an update. */
export type Sender = {
  user: string;
  /** The update is a sync reply. */
  whole: boolean;
  /** The clocks the page had seen, as it last said. */
  seen: ReadonlyMap<number, number> | null;
};

/** What `after` did, for the credits: whose text went into which element, and which mention became which. */
export type Repair = {
  texts: Array<{ element: Y.XmlElement; user: string | null }>;
  mentions: Array<{ from: Y.XmlElement | null; to: Y.XmlElement; user: string | null }>;
  /** What broke on the way, if anything; the rest is as Yjs left it. */
  error: unknown;
};

/** What a frame is about to do. */
export type Frame = {
  sender: Sender;
  /** What it brings: its `own` content first, then what Yjs held back and may land with it. */
  structs: Y.Item[];
  own: number;
  deletes: Ranges;
  /** The document's clocks before the frame, for the clients in it. */
  clocks: Map<number, number>;
  /** Copies of the elements it deletes or uses again for another block. */
  gone: Block[];
  /** Text it deletes from blocks that stay. */
  deleted: Run[];
  /** The block right before the only one it deletes. */
  joining: Y.XmlElement | null;
  /** All it brings was there before: its page sent it again. */
  isRepeated: boolean;
};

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
  /** The element that took its place, and the block id that had then. */
  next: { id: Id; blockId: string | null } | null = null;
  /** Who replaced it. */
  by: Author | null = null;
  /** The editor used the element again: the item that gave it its next id. */
  reused: Id | null = null;
  /** The item that gave it its own id. */
  idItem: Id | null = null;
  constructor(
    readonly id: Id, readonly name: string, readonly parent: Block | null,
    /** For a mention or line break: the element itself, which carries its credit. */
    readonly element: Y.XmlElement | null = null,
  ) {
    this.kind = kindOf(name);
  }
  get blockId(): string | null {
    const id = this.attrs.get('id');
    return this.kind !== 'inline' && typeof id === 'string' && id !== '' ? id : null;
  }
}

/** `xtext` opens a Y.XmlText; what follows at level 1 is in it. A `child` without a block is something else or gone. */
type What = 'text' | 'mark' | 'child' | 'xtext';

class Run {
  prev: Run | null = null;
  next: Run | null = null;
  /** Where its first unit lives now; the others follow it. */
  link: Id | null = null;
  /** Its block's sender knew it when they replaced the block. */
  known = false;
  /** The frame of ReplacedBlocks that brought it when its block had been replaced already. */
  frame = 0;
  constructor(
    readonly owner: Block | null, readonly client: number, readonly clock: number, public len: number, readonly level: 0 | 1, readonly what: What,
    public live: boolean, public text: string | null = null, readonly mark: readonly [string, unknown] | null = null, readonly block: Block | null = null,
    public author: Author | null = null,
  ) {}
}

const keyOf = (id: Id) => `${id.client}:${id.clock}`;
const plus = (id: Id, offset: number): Id => (offset === 0 ? id : { client: id.client, clock: id.clock + offset });
const isContent = (run: Run) => (run.what === 'text' && run.text !== null) || (run.what === 'child' && run.block?.kind === 'inline');
const isSame = (a: Author | null, b: Author | null) => a !== null && b !== null && a.user === b.user && a.client === b.client;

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

/** The parts of `ranges` within `len` units from `clock`, as [start, end). */
function* overlap(ranges: Ranges, client: number, clock: number, len: number): Generator<[number, number]> {
  const list = ranges.get(client);
  if (!list) return;
  for (let i = placeOf(list, clock); i < list.length && list[i]!.clock < clock + len; i += 1) {
    yield [Math.max(clock, list[i]!.clock), Math.min(clock + len, list[i]!.clock + list[i]!.len)];
  }
}

const holds = (ranges: Ranges, id: Id) => !overlap(ranges, id.client, id.clock, 1).next().done;

/** The parts of `list`, which is in order, within `len` units from `at`, as [part, start, end). */
function* partsWithin<T extends Part>(list: readonly T[], at: number, len: number): Generator<[T, number, number]> {
  let low = 0;
  for (let high = list.length; low < high;) {
    const middle = (low + high) >> 1;
    if (list[middle]!.at + list[middle]!.len <= at) low = middle + 1; else high = middle;
  }
  for (let i = low; i < list.length && list[i]!.at < at + len; i += 1) yield [list[i]!, Math.max(at, list[i]!.at), Math.min(at + len, list[i]!.at + list[i]!.len)];
}

/** Puts `run` behind `prev` in its block (first when null). */
function insertRun(owner: Block, run: Run, prev: Run | null): void {
  const next = prev ? prev.next : owner.first;
  [run.prev, run.next] = [prev, next];
  if (prev) prev.next = run; else owner.first = run;
  if (next) next.prev = run; else owner.last = run;
}

function* runsOf(block: Block): Generator<Run> {
  for (let run = block.first; run; run = run.next) yield run;
}

/** `block` and every element copied in it that isn't inline, in document order. */
function* blocksOf(block: Block): Generator<Block> {
  yield block;
  if (block.kind === 'box') for (const run of runsOf(block)) if (run.block) yield* blocksOf(run.block);
}

/** Runs by the ids of their units. */
class RunIndex {
  private readonly runs = new Map<number, Run[]>();

  add(added: Iterable<Run>): void {
    const lists = new Map<number, Run[]>();
    for (const run of added) {
      const list = lists.get(run.client);
      if (list) list.push(run); else lists.set(run.client, [run]);
    }
    for (const [client, list] of lists) {
      const held = this.runs.get(client);
      if (held && list.length < 10) for (const run of list) held.splice(placeOf(held, run.clock), 0, run);
      else this.runs.set(client, [...(held ?? []), ...list].sort((a, b) => a.clock - b.clock));
    }
  }

  find(id: Id): { run: Run; offset: number } | null {
    const list = this.runs.get(id.client);
    const run = list?.[placeOf(list, id.clock)];
    return run && run.clock <= id.clock ? { run, offset: id.clock - run.clock } : null;
  }

  within(client: number, clock: number, len: number): Run[] {
    const list = this.runs.get(client);
    const out: Run[] = [];
    if (list) for (let i = placeOf(list, clock); i < list.length && list[i]!.clock < clock + len; i += 1) out.push(list[i]!);
    return out;
  }

  remove(gone: ReadonlySet<Run>): void {
    for (const client of new Set([...gone].map((run) => run.client))) {
      const kept = (this.runs.get(client) ?? []).filter((run) => !gone.has(run));
      if (kept.length > 0) this.runs.set(client, kept); else this.runs.delete(client);
    }
  }
}

/** Cuts `run`, which is in `index` unless a later copy took its place there, before its unit `offset`; returns the second part. */
function split(run: Run, offset: number, index: RunIndex): Run {
  const rest = new Run(run.owner, run.client, run.clock + offset, run.len - offset, run.level, run.what, run.live, run.text?.slice(offset) ?? null, run.mark, run.block, run.author);
  [rest.known, rest.frame] = [run.known, run.frame];
  if (run.link) rest.link = plus(run.link, offset);
  run.len = offset;
  run.text = run.text?.slice(0, offset) ?? null;
  if (run.owner) insertRun(run.owner, rest, run);
  if (index.find(run)?.run === run) index.add([rest]);
  return rest;
}

/** A part of a text: from `at`, `len` units long. */
type Part = { readonly at: number; readonly len: number };
/** What a text block holds, each mention or line break as one private character, and the ids of its parts. `first`: it was written from left to right, as a new block is, and not put before something. */
type Content = { text: string; parts: Array<Part & { id: Id; first: boolean }> };
/** Where something goes: in a Y.XmlText, or among an element's children. */
type Place = { text: Y.XmlText; index: number } | { parent: Parent; index: number };
type Built = { block: Block; element: Y.XmlElement; children: Built[] };

/** Runs that go to `to` together: text with the same marks, or one mention or line break. `leaves`: it still is elsewhere, and goes from there. */
type Move = { runs: Run[]; marks: Marks; to: Y.XmlElement; leaves: boolean };

class TooMuch extends Error {}

class Budget {
  constructor(public steps: number) {}
  spend(steps: number): void {
    this.steps -= steps;
    if (this.steps < 0) throw new TooMuch();
  }
}

/** One frame's repair: what is planned, and what it may still cost. */
class Work extends Budget {
  cells = MAX_CELLS;
  /** An upper bound of what writing the plan adds to the document. */
  bytes = 0;
  readonly signs = new Map<string, string>();
  /** Copies of the blocks the frame takes away, by block id; null for an id that two have. */
  readonly gone = new Map<string, Block | null>();
  /** What came for copied blocks, and the blocks among it. */
  readonly arrived: Run[] = [];
  readonly newBlocks = new Set<Block>();
  /** Live text of an element that was used again which belongs to the block it was before. */
  readonly strays = new Map<number, Array<{ clock: number; len: number }>>();
  readonly settled = new Set<Block>();
  /** Copies whose sender still had them and replaced them now, and where text of such copies is because it was moved. */
  readonly bases = new Set<Block>();
  readonly movedBefore: Array<{ owner: Block; id: Id; len: number; isMoved: boolean }> = [];
  readonly undone = new Set<Block>();
  /** Text blocks in which text is back that others had deleted, or moved behind them, since it isn't known which. */
  readonly returned = new Set<Block>();
  /** The live blocks that got their id in this frame, by it; null for an id that more than one got. */
  made = new Map<string, Y.XmlElement | null>();
  readonly deletes: Array<{ id: Id; len: number }> = [];
  readonly moves: Move[] = [];
  readonly children: Run[] = [];
  readonly removals = new Set<Y.XmlElement>();
  /** Live elements that may be among them. */
  readonly others = new Set<Y.XmlElement>();
  readonly done: Repair = { texts: [], mentions: [], error: null };
  constructor(readonly frame: Frame, private readonly number: number) { super(MAX_STEPS); }
  isFresh(run: Run): boolean { return run.frame === this.number; }
  get isEmpty(): boolean {
    return this.deletes.length + this.moves.length + this.children.length + this.removals.size === 0;
  }
}

export class ReplacedBlocks {
  /** Runs of blocks whose element is gone, and of blocks whose element holds another block now. */
  private index = new RunIndex();
  private reusedIndex = new RunIndex();
  /** Copies by their element, the elements used again apart, and text blocks by block id. */
  private blocks = new Map<string, Block>();
  private reused = new Map<string, Block[]>();
  private byId = new Map<string, Block[]>();
  private roots = new Map<Block, number>();
  private rootBytes = 0;
  private deleted = new RunIndex();
  private deletedRuns: Run[] = [];
  private deletedBytes = 0;
  /** By Yjs client, from which clock on who wrote its content. */
  private authors = new Map<number, Array<{ clock: number; len: number; author: Author }>>();
  private authorCount = 0;
  /** Text of a joined block that its page, which didn't know, has in a block of its own. */
  private joined: Array<{ id: Id; len: number }> = [];
  /** Children of containers whose text may be back in the block before them (Work.returned). */
  private cutOff = new Set<string>();
  /** Who sent what Yjs holds back, by Yjs client; '' when it was more than one person. */
  private readonly heldBack = new Map<number, string>();
  private frames = 0;
  /** The Yjs client moved text is written as; 0 until it is needed. */
  private client = 0;
  private readonly ownClients = new Set<number>();

  /** `isTaken` tells whether a Yjs client id is in use outside the document's content. */
  constructor(private readonly doc: Y.Doc, private readonly fragment: Y.XmlFragment, private readonly isTaken: (client: number) => boolean = () => false) {}

  /** An estimate of the memory this takes. */
  get bytes(): number {
    return this.rootBytes + this.deletedBytes + (this.authorCount + this.joined.length + this.cutOff.size) * AUTHOR_BYTES;
  }

  // -------------------------------------------------------------------------
  // Before the frame

  /** Copies what `update` is about to delete and may replace. Changes nothing, here or in the document. */
  before(update: DecodedUpdate, sender: Sender): Frame {
    const { store } = this.doc;
    const structs = update.structs.filter((struct): struct is Y.Item => struct instanceof Y.Item);
    const own = structs.length;
    const deletes = new Map<number, Array<{ clock: number; len: number }>>();
    const addDeletes = ({ clients }: DecodedUpdate['ds']) => { for (const [client, ranges] of clients) deletes.set(client, [...(deletes.get(client) ?? []), ...ranges]); };
    addDeletes(update.ds);
    // What Yjs holds back may land with this frame.
    if (store.pendingStructs && store.pendingStructs.update.byteLength <= PENDING_BYTES) {
      for (const struct of Y.decodeUpdateV2(store.pendingStructs.update).structs) if (struct instanceof Y.Item) structs.push(struct);
    }
    if (store.pendingDs && store.pendingDs.byteLength <= PENDING_BYTES) addDeletes(Y.decodeUpdateV2(store.pendingDs).ds);
    for (const ranges of deletes.values()) ranges.sort((a, b) => a.clock - b.clock);
    const clocks = new Map<number, number>();
    for (const { id } of structs) if (!clocks.has(id.client)) clocks.set(id.client, Y.getState(store, id.client));
    const isRepeated = update.structs.length > 0 && update.structs.every(({ id, length }) => id.clock + length <= Y.getState(store, id.client));
    const frame: Frame = { sender, structs, own, deletes, clocks, gone: [], deleted: [], joining: null, isRepeated };
    if (deletes.size === 0 || isRepeated) return frame;

    // An attribute that is overwritten doesn't say which one it is.
    const newIds = new Set<unknown>();
    for (const { content, parentSub, origin } of structs) if (content instanceof Y.ContentAny && (parentSub === 'id' || (parentSub === null && origin))) newIds.add(content.arr[0]);
    const dying = new Set<Y.Item>();
    const renamed = new Map<Y.XmlElement, Y.Item>();
    const texts: Array<{ item: Y.Item; from: number; to: number }> = [];
    for (const [client, ranges] of deletes) {
      const known = store.clients.get(client);
      if (!known) continue;
      const end = Y.getState(store, client);
      for (const { clock, len } of ranges) {
        if (clock >= end) continue;
        for (let i = Y.findIndexSS(known, clock); i < known.length && known[i]!.id.clock < clock + len; i += 1) {
          const item = known[i]!;
          if (!(item instanceof Y.Item) || item.deleted) continue;
          if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement && !inlineOf(item)) dying.add(item);
          else if (item.parentSub === 'id' && item.parent instanceof Y.XmlElement && kindOf(item.parent.nodeName) === 'text') renamed.set(item.parent, item);
          else if (item.parentSub === null && (item.content instanceof Y.ContentString || inlineOf(item))) {
            texts.push({ item, from: Math.max(0, clock - item.id.clock), to: Math.min(item.length, clock + len - item.id.clock) });
          }
        }
      }
    }
    /** Whether an element around `item` goes too. */
    const goesWith = (item: Y.Item) => {
      for (let up = parentItem(item); up; up = parentItem(up)) if (dying.has(up)) return true;
      return false;
    };
    try {
      const budget = new Budget(MAX_COPIED);
      const roots = [...dying].filter((item) => Y.isParentOf(this.fragment, item) && !goesWith(item));
      for (const item of roots) {
        const element = elementIn(item)!;
        if (hasId(element, newIds)) frame.gone.push(this.copy(element, budget));
        else if (roots.length === 1 && kindOf(element.nodeName) === 'text') {
          let before = item.left;
          while (before?.deleted) before = before.left;
          frame.joining = before ? elementIn(before) : null;
          if (frame.joining && kindOf(frame.joining.nodeName) === 'text') frame.gone.push(this.copy(element, budget));
          else frame.joining = null;
        }
      }
      for (const [element, item] of renamed) {
        if (dying.has(element._item!) || goesWith(element._item!) || !isLiveType(element) || !newIds.has(element.getAttribute('id'))) continue;
        const block = this.copy(element, budget);
        block.reused = item.id;
        frame.gone.push(block);
      }
    } catch (error) {
      if (!(error instanceof TooMuch)) throw error;
      [frame.gone, frame.joining] = [[], null];
    }
    for (const { item, from, to } of texts) {
      if (goesWith(item)) continue;
      const inline = inlineOf(item);
      const text = inline ? null : (item.content as Y.ContentString).str.slice(from, to);
      frame.deleted.push(new Run(null, item.id.client, item.id.clock + from, to - from, 0, inline ? 'child' : 'text', false, text, null, inline ? copyInline(inline, item.id, null) : null));
    }
    return frame;
  }

  private authorsWithin(client: number, clock: number, len: number): Array<{ clock: number; len: number; author: Author | null }> {
    const list = this.authors.get(client);
    if (!list) return [{ clock, len, author: null }];
    const out: Array<{ clock: number; len: number; author: Author | null }> = [];
    let from = clock;
    for (let i = placeOf(list, clock); i < list.length && list[i]!.clock < clock + len; i += 1) {
      const part = list[i]!;
      if (part.clock > from) out.push({ clock: from, len: part.clock - from, author: null });
      from = Math.max(from, part.clock);
      const end = Math.min(clock + len, part.clock + part.len);
      out.push({ clock: from, len: end - from, author: part.author });
      from = end;
    }
    if (from < clock + len) out.push({ clock: from, len: clock + len - from, author: null });
    return out;
  }

  /** Copies `element` with everything in it. Deleted units have a text only when their deletion was noted. */
  private copy(element: Y.XmlElement, budget: Budget, parent: Block | null = null): Block {
    const block = new Block(element._item!.id, element.nodeName, parent);
    for (const [key, value] of Object.entries(element.getAttributes())) block.attrs.set(key, value);
    block.idItem = element._map.get('id')?.id ?? null;
    const add = (run: Run) => insertRun(block, run, block.last);
    const visit = (start: Y.Item | null, level: 0 | 1) => {
      for (let item = start; item; item = item.right) {
        const { client, clock } = item.id;
        const { content, length } = item;
        budget.spend(1);
        if (item.deleted) {
          let from = clock;
          const gap = (end: number) => { if (end > from) add(new Run(block, client, from, end - from, level, level ? 'text' : 'child', false)); };
          for (const note of this.deleted.within(client, clock, length)) {
            const start = Math.max(clock, note.clock);
            const end = Math.min(clock + length, note.clock + note.len);
            gap(start);
            add(new Run(block, client, start, end - start, level, note.what, false, note.text?.slice(start - note.clock, end - note.clock) ?? null, null, note.block));
            from = end;
          }
          gap(clock + length);
        } else if (content instanceof Y.ContentString) {
          for (const part of this.authorsWithin(client, clock, length)) {
            add(new Run(block, client, part.clock, part.len, level, 'text', true, content.str.slice(part.clock - clock, part.clock - clock + part.len), null, null, part.author));
          }
        } else if (content instanceof Y.ContentFormat) add(new Run(block, client, clock, 1, level, 'mark', true, null, [String(content.key), content.value]));
        else if (content instanceof Y.ContentType && content.type instanceof Y.XmlText) {
          add(new Run(block, client, clock, 1, 0, 'xtext', true));
          visit(content.type._start, 1);
        } else {
          const child = elementIn(item);
          const copied = child && (inlineOf(item) ? copyInline(child, item.id, block) : this.copy(child, budget, block));
          add(new Run(block, client, clock, length, level, 'child', true, null, null, copied, this.authorsWithin(client, clock, 1)[0]!.author));
        }
      }
    };
    visit(element._start, 0);
    return block;
  }

  // -------------------------------------------------------------------------
  // After the frame

  /**
   * Repairs what `frame` did to replaced blocks, in one transaction with
   * `origin`. `allow` is asked with an upper bound of what that adds to the
   * document; when it refuses, nothing is written. Returns null when there
   * was nothing to do.
   */
  after(frame: Frame, origin: unknown, allow: (bytes: number) => boolean = () => true): Repair | null {
    const work = new Work(frame, this.frames += 1);
    try {
      this.note(frame);
      if (!this.plan(work)) return null;
      if (work.isEmpty) return null;
      if (!allow(work.bytes)) {
        this.clear();
        return null;
      }
    } catch (error) {
      this.clear();
      if (error instanceof TooMuch) return null;
      work.done.error = error;
      return work.done;
    }
    const own = this.doc.clientID;
    this.doc.clientID = this.ownClient();
    try {
      this.doc.transact(() => { this.write(work); }, origin);
    } catch (error) {
      work.done.error = error;
    } finally {
      this.doc.clientID = own;
    }
    if (work.done.error) this.clear(); else this.evict();
    return work.done;
  }

  /** Forgets everything but who wrote what. */
  private clear(): void {
    this.index = new RunIndex();
    this.reusedIndex = new RunIndex();
    this.blocks = new Map();
    this.reused = new Map();
    this.byId = new Map();
    this.roots = new Map();
    this.rootBytes = 0;
    this.deleted = new RunIndex();
    [this.deletedRuns, this.deletedBytes, this.joined, this.cutOff] = [[], 0, [], new Set()];
  }

  /** The client id is chosen when something is first written, and again when anybody else has used it. */
  private ownClient(): number {
    // Mostly below the ids of pages, so that Yjs puts moved text before what its typist goes on to type at the same place.
    while (this.client === 0) {
      const client = randomInt(1, 2 ** 28);
      if (!this.doc.store.clients.has(client) && !this.isTaken(client)) this.ownClients.add(this.client = client);
    }
    return this.client;
  }

  /** Notes who wrote the content that came into the document, and what the frame deleted from blocks that stay. */
  private note(frame: Frame): void {
    const { user } = frame.sender;
    const { store } = this.doc;
    frame.structs.forEach(({ id, length }, i) => {
      const from = Math.max(id.clock, frame.clocks.get(id.client)!);
      const end = Math.min(id.clock + length, Y.getState(store, id.client));
      if (id.client === this.client && id.clock + length > from) this.client = 0;
      // Content that Yjs held back is whoever's who sent it.
      const sender = i < frame.own ? user : this.heldBack.get(id.client);
      if (end > from) this.noteAuthor(id.client, from, end - from, sender ? { user: sender, client: id.client } : null);
      else if (i < frame.own && id.clock > end) this.heldBack.set(id.client, (this.heldBack.get(id.client) ?? user) === user ? user : '');
    });
    if (!store.pendingStructs || this.heldBack.size > 1_000) this.heldBack.clear();
    if (this.authorCount * AUTHOR_BYTES > NOTES_BYTES) {
      for (const [client, list] of this.authors) {
        if (this.authorCount * AUTHOR_BYTES <= NOTES_BYTES / 2) break;
        this.authorCount -= list.length;
        this.authors.delete(client);
      }
    }
    this.noteDeleted(frame.deleted);
  }

  /** Keeps text that was deleted: a page that doesn't know may have it in a copy. */
  private noteDeleted(runs: Run[]): void {
    this.deleted.add(runs);
    for (const run of runs) {
      this.deletedRuns.push(run);
      this.deletedBytes += sizeOf(run);
    }
    if (this.deletedBytes <= NOTES_BYTES) return;
    let count = 0;
    while (this.deletedBytes > NOTES_BYTES / 2) this.deletedBytes -= sizeOf(this.deletedRuns[count++]!);
    this.deleted.remove(new Set(this.deletedRuns.splice(0, count)));
  }

  private noteAuthor(client: number, clock: number, len: number, author: Author | null): void {
    let list = this.authors.get(client);
    if (!list) this.authors.set(client, list = []);
    const last = list.at(-1);
    const place = placeOf(list, clock);
    if (last && last.clock + last.len === clock && isSame(last.author, author)) last.len += len;
    else if (author && (place === list.length || list[place]!.clock >= clock + len)) {
      list.splice(place, 0, { clock, len, author });
      this.authorCount += 1;
    }
  }

  /** Plans the repair. False when the frame has nothing to do with replaced blocks. */
  private plan(work: Work): boolean {
    const { frame } = work;
    const gone = frame.gone.filter((block) => (block.reused ? this.elementAt(block.id)?.getAttribute('id') !== block.blockId : isDead(this.itemAt(block.id))));
    if (frame.isRepeated || (gone.length === 0 && this.roots.size === 0)) return false;
    for (const block of gone.flatMap((root) => [...blocksOf(root)])) {
      if (block.kind === 'text' && block.blockId !== null) work.gone.set(block.blockId, work.gone.has(block.blockId) ? null : block);
      if (!block.reused) continue;
      const id = this.elementAt(block.id)?._map.get('id');
      // Without a next id, nothing tells who knew.
      block.reused = id && !id.deleted ? id.id : { client: 0, clock: -1 };
      block.by = { user: frame.sender.user, client: block.reused.client };
    }
    this.remember(gone);
    this.takeIn(work);
    this.passOnDeletions(work);
    for (const block of gone) if (block.reused) this.findStrays(work, block);
    const made = work.made = this.newBlocks(work);
    if (!frame.sender.whole) this.findOthers(work, made);
    for (const [id, element] of made) if (element) this.settle(work, element, id);
    // Its page took the old block away otherwise, or its text into another one: then it goes from where it was moved to.
    for (const { owner, id, len, isMoved } of work.movedBefore) {
      if (work.bases.has(owner)) continue;
      if (isMoved) this.planDelete(work, id, len);
      // Somebody else had joined it to another block: there it stays, but goes nowhere else from there.
      else if (this.joined.length < 1_000) this.joined.push({ id, len });
    }
    if (frame.joining && gone.length === 1 && work.settled.size === 0) this.join(work, gone[0]!, frame.joining);
    const kept = new Set(gone.filter((root) => [...blocksOf(root)].some((block) => work.settled.has(block))));
    this.forget(gone.filter((root) => !kept.has(root)));
    for (const root of kept) {
      this.keepChildren(work, root);
      // What was cut off it is behind it, now or when the rest of the list changes too.
      if (![...blocksOf(root)].some((block) => work.returned.has(block))) continue;
      let behind = this.itemAt(root.id)?.right;
      while (behind?.deleted) behind = behind.right;
      if (behind && this.cutOff.size < 1_000) this.cutOff.add(keyOf(behind.id));
    }
    this.placeArrived(work);
    this.evict();
    return true;
  }

  // -------------------------------------------------------------------------
  // Looking things up

  /** The item that holds `id`, or null when Yjs has forgotten or never seen it. */
  private itemAt(id: Id): Y.Item | null {
    if (id.clock >= Y.getState(this.doc.store, id.client)) return null;
    const struct: unknown = Y.getItem(this.doc.store, Y.createID(id.client, id.clock));
    return struct instanceof Y.Item ? struct : null;
  }

  /** The live element whose item is `id`. */
  private elementAt(id: Id): Y.XmlElement | null {
    const item = this.itemAt(id);
    const element = item && !item.deleted ? elementIn(item) : null;
    return element && isLiveType(element) ? element : null;
  }

  /** The live element that holds `block` now, or null. */
  private holderOf(block: Block): Y.XmlElement | null {
    let { next } = block;
    for (let hops = 0; next && hops < 1_000; hops += 1) {
      const { id, blockId }: NonNullable<Block['next']> = next;
      const later: Block | undefined = lastOf(this.reused.get(keyOf(id)), (one) => one.blockId === blockId) ?? this.blocks.get(keyOf(id));
      if (later) next = later.next; else return this.elementAt(id);
    }
    return null;
  }

  /** Where `len` units from `id` of a copy live now, following links: in the document, or, with `owner`, in its runs. */
  private* trace(id: Id | null, len: number, owner: Block | null, work?: Work): Generator<Part & { id: Id | null }> {
    for (let at = 0; at < len;) {
      let to = id && plus(id, at);
      let left = len - at;
      while (to) {
        work?.spend(1);
        const item = owner ? null : this.itemAt(to);
        const isLive = item !== null && !item.deleted && isLiveType(item.parent);
        const found: { run: Run; offset: number } | null = this.index.find(to) ?? (isLive ? null : this.reusedIndex.find(to));
        if (!found) {
          if (item) left = Math.min(left, item.id.clock + item.length - to.clock);
          if (!isLive) to = null;
          break;
        }
        left = Math.min(left, found.run.len - found.offset);
        if (found.run.owner === owner) {
          if (!found.run.live) to = null;
          break;
        }
        to = found.run.link && plus(found.run.link, found.offset);
      }
      yield { at, len: left, id: to };
      at += left;
    }
  }

  /**
   * Whether the sender had not seen that the editor used the element of `block` again. Whoever did that knows, though
   * what their page said may be older than its changes.
   */
  private isUnaware({ frame: { sender } }: Work, { reused, by }: Block): boolean {
    return sender.seen !== null && reused !== null && by?.user !== sender.user && (sender.seen.get(reused.client) ?? 0) <= reused.clock;
  }

  private indexOf(block: Block): RunIndex { return block.reused ? this.reusedIndex : this.index; }

  /** The runs of exactly the units from `from` to `to`. */
  private cut(index: RunIndex, client: number, from: number, to: number): Run[] {
    return index.within(client, from, to - from).map((run) => {
      const part = run.clock < from ? split(run, from - run.clock, index) : run;
      if (part.clock + part.len > to) split(part, to - part.clock, index);
      return part;
    });
  }

  // -------------------------------------------------------------------------
  // Memory

  private remember(roots: Block[]): void {
    for (const index of [this.index, this.reusedIndex]) {
      const runs: Run[] = [];
      const older = new Set<Run>();
      for (const root of roots) {
        if ((root.reused !== null) !== (index === this.reusedIndex)) continue;
        let bytes = 0;
        for (const block of blocksOf(root)) {
          bytes += BLOCK_BYTES + JSON.stringify([...block.attrs]).length * 2;
          const key = keyOf(block.id);
          if (block.reused) this.reused.set(key, [...(this.reused.get(key) ?? []), block]); else this.blocks.set(key, block);
          if (block.kind === 'text' && block.blockId !== null) this.byId.set(block.blockId, [...(this.byId.get(block.blockId) ?? []), block]);
          for (const run of runsOf(block)) {
            runs.push(run);
            bytes += sizeOf(run);
            // An element used twice: its latest copy counts.
            for (const old of index.within(run.client, run.clock, run.len)) older.add(old);
          }
        }
        this.roots.set(root, bytes);
        this.rootBytes += bytes;
      }
      if (older.size > 0) index.remove(older);
      if (runs.length > 0) index.add(runs);
    }
  }

  /** Drops the oldest copies past the limit. */
  private evict(): void {
    if (this.bytes <= REMEMBERED_BYTES) return;
    let bytes = this.bytes;
    const oldest: Block[] = [];
    for (const [root, size] of this.roots) {
      if (bytes <= REMEMBERED_BYTES * 0.75) break;
      oldest.push(root);
      bytes -= size;
    }
    this.forget(oldest);
  }

  private forget(roots: Block[]): void {
    if (roots.length === 0) return;
    const runs = new Set<Run>();
    const without = (map: Map<string, Block[]>, key: string, block: Block) => {
      const left = map.get(key)?.filter((one) => one !== block) ?? [];
      if (left.length > 0) map.set(key, left); else map.delete(key);
    };
    for (const root of roots) {
      this.rootBytes -= this.roots.get(root) ?? 0;
      this.roots.delete(root);
      for (const block of blocksOf(root)) {
        const key = keyOf(block.id);
        if (block.reused) without(this.reused, key, block); else if (this.blocks.get(key) === block) this.blocks.delete(key);
        if (block.blockId !== null) without(this.byId, block.blockId, block);
        for (const run of runsOf(block)) runs.add(run);
      }
    }
    this.index.remove(runs);
    this.reusedIndex.remove(runs);
  }

  // -------------------------------------------------------------------------
  // What arrives for a replaced block

  /** Adds what the frame brought for copied elements to their copies, each struct after the one it was typed behind. */
  private takeIn(work: Work): void {
    const { frame } = work;
    const news = new Map<number, Array<{ clock: number; len: number; item: Y.Item; done: boolean }>>();
    for (const item of frame.structs) {
      const { client, clock } = item.id;
      const end = clock + item.length;
      if (end <= frame.clocks.get(client)! || end > Y.getState(this.doc.store, client)) continue;
      const list = news.get(client);
      const entry = { clock, len: item.length, item, done: false };
      if (list) list.push(entry); else news.set(client, [entry]);
    }
    for (const list of news.values()) list.sort((a, b) => a.clock - b.clock);
    const newAt = (id: Id | null) => {
      const list = id && news.get(id.client);
      const entry = list ? list[placeOf(list, id.clock)] : undefined;
      return entry && entry.clock <= id!.clock && !entry.done ? entry : null;
    };
    for (const list of news.values()) {
      for (const first of list) {
        const stack = first.done ? [] : [first];
        while (stack.length > 0) {
          work.spend(1);
          const entry = stack.at(-1)!;
          const { item } = entry;
          const needs = newAt(item.origin) ?? (item.origin ? null : newAt(item.rightOrigin) ?? newAt(item.parent instanceof Y.ID ? item.parent : null));
          if (needs && needs !== entry) {
            stack.push(needs);
            continue;
          }
          stack.pop();
          if (!entry.done) this.takeInOne(work, item);
          entry.done = true;
        }
      }
    }
    for (const run of [...work.arrived]) {
      for (const [from, to] of [...overlap(frame.deletes, run.client, run.clock, run.len)]) {
        const index = this.indexOf(run.owner!);
        for (const part of this.cut(index, run.client, from, to)) part.live = false;
      }
    }
  }

  private takeInOne(work: Work, item: Y.Item): void {
    const { client } = item.id;
    const skip = Math.max(0, work.frame.clocks.get(client)! - item.id.clock);
    const clock = item.id.clock + skip;
    const len = item.length - skip;
    const parentId = item.parent instanceof Y.ID ? item.parent : null;
    if (item.parentSub !== null) {
      const parent = parentId && this.blocks.get(keyOf(parentId));
      if (parent && work.newBlocks.has(parent) && item.content instanceof Y.ContentAny) {
        parent.attrs.set(item.parentSub, item.content.arr[0]);
        this.addBytes(parent, JSON.stringify(item.content.arr[0] ?? null).length * 2);
        if (item.parentSub === 'id' && parent.blockId !== null && parent.kind === 'text') this.byId.set(parent.blockId, [...(this.byId.get(parent.blockId) ?? []), parent]);
      }
      return;
    }
    // In an element that was used again, only for a page that didn't know.
    const find = (id: Id | null) => {
      const reused = id && this.reusedIndex.find(id);
      return (reused && this.isUnaware(work, reused.run.owner!) ? reused : null) ?? (id && this.index.find(id));
    };
    const origin: Id | null = skip > 0 ? { client, clock: clock - 1 } : item.origin;
    const before = find(origin);
    const behind = before ? null : find(item.rightOrigin);
    let owner: Block | null = null;
    let level: 0 | 1 = 0;
    let prev: Run | null = null;
    if (before) {
      ({ owner, level } = before.run);
      prev = before.run;
      if (before.offset + 1 < prev.len) split(prev, before.offset + 1, this.indexOf(owner!));
      // Behind a whole Y.XmlText: behind what is in it.
      if (prev.what === 'xtext') while (prev.next?.level === 1) { work.spend(1); prev = prev.next; }
      // Typed at the same place in the same frame: in the order Yjs gives them.
      while (prev.next && work.isFresh(prev.next) && prev.next.client < client && prev.next.level === level && prev.next.what !== 'xtext') { work.spend(1); prev = prev.next; }
    } else if (behind) {
      ({ owner, level } = behind.run);
      if (behind.offset > 0) split(behind.run, behind.offset, this.indexOf(owner!));
      prev = behind.offset > 0 ? behind.run : behind.run.prev;
    } else if (parentId && !origin && !item.rightOrigin) {
      owner = this.blocks.get(keyOf(parentId)) ?? null;
      if (!owner) {
        prev = find(parentId)?.run ?? null;
        if (prev?.what !== 'xtext') return;
        [owner, level] = [prev.owner, 1];
      }
    }
    // Something of its own that lives next to copied units is no part of the copy.
    const own = owner && !owner.reused ? this.itemAt({ client, clock }) : null;
    if (!owner || (own && !own.deleted && isLiveType(own.parent))) return;
    const { content } = item;
    const author: Author = { user: work.frame.sender.user, client };
    let run: Run;
    if (content instanceof Y.ContentString) run = new Run(owner, client, clock, len, level, 'text', true, content.str.slice(skip), null, null, author);
    else if (content instanceof Y.ContentFormat) run = new Run(owner, client, clock, len, level, 'mark', true, null, [String(content.key), content.value]);
    else if (content instanceof Y.ContentType && content.type instanceof Y.XmlText) run = new Run(owner, client, clock, 1, 0, 'xtext', true);
    else if (content instanceof Y.ContentType && content.type instanceof Y.XmlElement) {
      const block = new Block({ client, clock }, content.type.nodeName, owner);
      this.blocks.set(keyOf(block.id), block);
      work.newBlocks.add(block);
      run = new Run(owner, client, clock, 1, 0, 'child', true, null, null, block, author);
    } else run = new Run(owner, client, clock, len, level, level ? 'text' : 'child', false);
    run.frame = this.frames;
    insertRun(owner, run, prev);
    this.indexOf(owner).add([run]);
    work.arrived.push(run);
    this.addBytes(owner, sizeOf(run) + (run.block ? BLOCK_BYTES : 0));
  }

  private addBytes(block: Block, bytes: number): void {
    let root = block;
    while (root.parent) root = root.parent;
    this.roots.set(root, (this.roots.get(root) ?? 0) + bytes);
    this.rootBytes += bytes;
  }

  /** Deletes from the new blocks what the frame deleted from the old ones, for a sender who still had those. */
  private passOnDeletions(work: Work): void {
    const { deletes } = work.frame;
    const stillHasIt = (block: Block): boolean => (block.reused ? this.isUnaware(work, block) : !this.hadIt(work.frame, block) && !holds(deletes, block.id) && (!block.parent || stillHasIt(block.parent)));
    for (const [client, ranges] of deletes) {
      for (const { clock, len } of ranges) {
        for (const index of [this.index, this.reusedIndex]) {
          for (const run of index.within(client, clock, len)) {
            work.spend(1);
            if (!run.live || work.isFresh(run) || !isContent(run)) continue;
            const isHad = stillHasIt(run.owner!);
            if (!isHad && work.frame.sender.whole) continue;
            for (const part of this.cut(index, client, Math.max(clock, run.clock), Math.min(clock + len, run.clock + run.len))) {
              if (isHad) part.live = false;
              for (const { id, len: count } of this.trace(part.link, part.len, null, work)) {
                if (!id) continue;
                if (isHad) this.planDelete(work, id, count);
                else work.movedBefore.push({ owner: run.owner!, id, len: count, isMoved: part.frame > 0 || this.ownClients.has(id.client) });
              }
            }
          }
        }
      }
    }
  }

  private planDelete(work: Work, id: Id, len: number): void {
    work.deletes.push({ id, len });
    work.bytes += 40;
    this.spendOn(work, this.itemAt(id)!.parent as Parent);
  }

  /** Finding a place in `type` means walking its items. */
  private spendOn(work: Work, type: { _start: Y.Item | null }): void {
    let count = 1;
    for (let item = type._start; item && count < work.steps; item = item.right) count += 1;
    work.spend(count);
  }

  /** Plans to put what arrived for replaced blocks into the blocks that took their place. */
  private placeArrived(work: Work): void {
    if (work.arrived.length === 0) return;
    // Text that comes with a replaced block's end is that block's, joined or cut and pasted: the block itself is still there.
    const { made, frame: { sender, deletes } } = work;
    if (!sender.whole && deletes.size > 0) {
      work.spend(this.blocks.size);
      for (const block of this.blocks.values()) if (block.kind === 'text' && block.next && !made.has(block.blockId ?? '') && !work.settled.has(block) && holds(deletes, block.id)) return;
    }
    for (const owner of new Set(work.arrived.map((run) => run.owner!))) {
      if (work.newBlocks.has(owner)) continue;
      const isNew = (run: Run) => work.isFresh(run) && run.live && !run.link;
      if (owner.kind === 'box') for (const run of runsOf(owner)) if (run.block && isNew(run)) this.planChild(work, run);
      const to = owner.kind === 'text' ? this.holderOf(owner) : null;
      if (to) this.planMoves(work, owner, to, isNew);
    }
  }

  // -------------------------------------------------------------------------
  // Replacements

  private newBlocks({ frame }: Work): Map<string, Y.XmlElement | null> {
    const blocks = new Map<string, Y.XmlElement | null>();
    for (const { id, content } of frame.structs) {
      if (!(content instanceof Y.ContentAny) || id.clock < frame.clocks.get(id.client)!) continue;
      const item = this.itemAt(id);
      const element: unknown = item && !item.deleted && item.parentSub === 'id' ? item.parent : null;
      const blockId: unknown = content.arr[0];
      if (!(element instanceof Y.XmlElement) || kindOf(element.nodeName) !== 'text' || !isLiveType(element) || typeof blockId !== 'string' || blockId === '') continue;
      blocks.set(blockId, blocks.has(blockId) ? null : element);
    }
    return blocks;
  }

  /** The private character that stands for a mention or line break. */
  private signOf(work: Work, name: string, attrs: Iterable<[string, unknown]>): string {
    const key = JSON.stringify([name, [...attrs].filter(([, value]) => value !== null && value !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))]);
    let sign = work.signs.get(key);
    if (work.signs.size >= 6_000) throw new TooMuch();
    if (!sign) work.signs.set(key, sign = String.fromCharCode(0xe000 + work.signs.size));
    return sign;
  }

  /** What `element` holds for the frame's sender. */
  private contentOf(work: Work, element: Y.XmlElement): Content {
    const texts: string[] = [];
    const content: Content = { text: '', parts: [] };
    let at = 0;
    const add = ({ id, rightOrigin }: Y.Item, text: string) => {
      let from = 0;
      const push = (end: number) => {
        if (end <= from) return;
        texts.push(text.slice(from, end));
        content.parts.push({ at, len: end - from, id: plus(id, from), first: rightOrigin === null });
        at += end - from;
      };
      for (const [start, end] of overlap(work.strays, id.client, id.clock, text.length)) {
        push(start - id.clock);
        from = end - id.clock;
      }
      push(text.length);
    };
    const visit = (start: Y.Item | null) => {
      for (let item = start; item; item = item.right) {
        work.spend(1);
        if (item.deleted || !item.countable) continue;
        const child = elementIn(item);
        if (item.content instanceof Y.ContentString) add(item, item.content.str);
        else if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText) visit(item.content.type._start);
        // Nothing copied has this sign.
        else add(item, child ? this.signOf(work, child.nodeName, Object.entries(child.getAttributes())) : '\uf8ff'.repeat(item.length));
      }
    };
    visit(element._start);
    content.text = texts.join('');
    return content;
  }

  /** What `runs` hold; `blind` when the text of one isn't known. */
  private textOf(work: Work, runs: Iterable<Run>): { text: string; parts: Array<Part & { run: Run }>; blind: boolean } {
    const texts: string[] = [];
    const parts: Array<Part & { run: Run }> = [];
    let [at, blind] = [0, false];
    for (const run of runs) {
      work.spend(1);
      if (run.what === 'mark' || run.what === 'xtext') continue;
      if (!isContent(run)) {
        blind = true;
        continue;
      }
      parts.push({ at, len: run.len, run });
      texts.push(run.text ?? this.signOf(work, run.block!.name, run.block!.attrs));
      at += run.len;
    }
    return { text: texts.join(''), parts, blind };
  }

  /** Cuts the runs of `block` so that each is wholly deleted by the frame or wholly not; returns those that are. */
  private knownRuns(work: Work, block: Block): Run[] {
    const index = this.indexOf(block);
    const known: Run[] = [];
    for (let run = block.first; run; run = run.next) {
      work.spend(1);
      const [part] = overlap(work.frame.deletes, run.client, run.clock, run.len);
      if (!part) continue;
      if (part[0] > run.clock) {
        split(run, part[0] - run.clock, index);
        continue;
      }
      if (part[1] < run.clock + run.len) split(run, part[1] - run.clock, index);
      known.push(run);
    }
    return known;
  }

  /** Marks what others typed into the element of `block` before it was used again, without its sender having seen it. */
  private findStrays(work: Work, block: Block): void {
    const { deletes, sender } = work.frame;
    if (!sender.seen) return;
    for (let run = block.first; run; run = run.next) {
      work.spend(1);
      const seen = sender.seen.get(run.client) ?? 0;
      if (!run.live || !isContent(run) || run.client === block.reused!.client || holds(deletes, run) || seen >= run.clock + run.len) continue;
      if (seen > run.clock) {
        split(run, seen - run.clock, this.reusedIndex);
        continue;
      }
      const [part] = overlap(deletes, run.client, run.clock, run.len);
      if (part) split(run, part[0] - run.clock, this.reusedIndex);
      const list = work.strays.get(run.client) ?? [];
      list.splice(placeOf(list, run.clock), 0, { clock: run.clock, len: run.len });
      work.strays.set(run.client, list);
    }
  }

  /** Decides what the new element `element` of block `id` replaces, and plans to merge that into it. */
  private settle(work: Work, element: Y.XmlElement, id: string): void {
    const { frame } = work;
    const { sender } = frame;
    const by: Author = { user: sender.user, client: element._map.get('id')!.id.client };
    const next = { id: element._item!.id, blockId: id };
    const first = work.gone.get(id);
    if (first === null) return;
    const old = first && this.hadIt(frame, first) ? first : null;
    if (old) {
      // Without the page's word on what it had seen, nothing says whose text a used element holds.
      if (old.reused && !sender.seen) return;
      const known = this.knownRuns(work, old).filter((run) => run.live || !sender.whole);
      for (const run of known) run.known = true;
      if (old.reused) for (const run of runsOf(old)) if (run.live && isContent(run) && !holds(work.strays, run)) run.known = true;
      // An undo that leaves the element of the block there, for others' text in it, leaves that text there too.
      const version = sender.whole || old.reused ? null : this.versionBefore(frame, element, old, by);
      if (version && this.takeBack(work, version, old, element, by)) work.undone.add(old);
      else this.merge(work, [...runsOf(old)].filter((run) => run.known), old, element);
      old.next = next;
      old.by = by;
      work.settled.add(old);
      return;
    }
    // Two people replaced it at once; the other one's went already when what it was in did.
    const base = sender.whole ? null : lastOf(this.byId.get(id), (block) => this.hadIt(frame, block));
    if (!base) return;
    let copy = first ?? null;
    if (!copy) {
      const other = this.holderOf(base);
      if (!other || !work.others.has(other)) return;
      copy = this.copy(other, work);
      // Something that can't be moved is in it.
      if ([...runsOf(copy)].some((run) => run.live && run.what === 'child' && !run.block)) return;
      this.remember([copy]);
      work.removals.add(other);
      work.bytes += STRUCT_BYTES;
    }
    work.bases.add(base);
    this.merge(work, this.knownRuns(work, base), copy, element);
    copy.next = next;
    work.settled.add(copy);
  }

  /** Whether the frame deletes `block` as the block it was, or gives its element another id. */
  private hadIt({ deletes }: Frame, block: Block): boolean {
    return holds(deletes, block.idItem ?? block.id);
  }

  /**
   * The elements that others had put in the place of blocks that `made` replaces too, and that can go: the schema has
   * to allow what stays around them.
   */
  private findOthers(work: Work, made: Map<string, Y.XmlElement | null>): void {
    for (const [id, element] of made) {
      const base = element && lastOf(this.byId.get(id), (block) => this.hadIt(work.frame, block));
      const other = base && this.holderOf(base);
      if (other && other !== element && other.getAttribute('id') === id) work.others.add(other);
    }
    for (const other of this.fixed(work, work.others)) work.others.delete(other);
  }

  /**
   * Plans to make `element` the place of the block `old`, whose sender had
   * `known` of it: runs of `old` itself, or of an earlier copy that others
   * had replaced by `old`. What they didn't know moves.
   */
  private merge(work: Work, known: Run[], old: Block, element: Y.XmlElement): void {
    const own = this.indexOf(old);
    const now = this.contentOf(work, element);
    const had = this.textOf(work, known);
    // What its sender went on to type in the same update came after the copy was made.
    const first = now.parts.filter((part) => part.first);
    const copied = had.blind ? null : had.text === now.text ? now.parts : had.text === first.map(({ at, len }) => now.text.slice(at, at + len)).join('') ? first : null;
    if (!copied && known.some((run) => !run.live && !work.isFresh(run))) work.returned.add(old);
    /** Where the parts of it are in `old`; `id` null when somebody deleted them, `run` when they only came with this frame. */
    const parts: Array<Part & { id: Id | null; run: Run | null }> = [];
    let text = '';
    for (const { at, len, run } of had.parts) {
      const isOwn = run.owner === old;
      const late = work.isFresh(run) ? run : null;
      for (const part of isOwn || late ? [{ at: 0, len, id: isOwn && run.live && !late ? run : null }] : this.trace(run.live ? run.link : null, len, old, work)) {
        if (copied) parts.push({ ...part, at: at + part.at, run: late });
        // Only for the place of what moves: text that was deleted is left out.
        else if (part.id || late) {
          parts.push({ ...part, at: text.length, run: late });
          text += had.text.slice(at + part.at, at + part.at + part.len);
        }
      }
    }
    let end = 0;
    const same = copied ? copied.map(({ at, len }) => ({ at: (end += len) - len, len, to: at })) : align(text, now.text, work);
    for (const { at, len, id, run } of parts) {
      if (id) for (const one of this.cut(own, id.client, id.clock, id.clock + len)) one.known = true;
      for (const [match, from, to] of partsWithin(same, at, len)) {
        for (const [there, start, end] of partsWithin(now.parts, match.to + from - match.at, to - from)) {
          const target = plus(there.id, start - there.at);
          const offset = start - match.to + match.at - at;
          if (id) this.link(own, plus(id, offset), end - start, target);
          else if (run) this.link(this.indexOf(run.owner!), plus(run, offset), end - start, target);
          else this.planDelete(work, target, end - start);
        }
      }
    }
    for (const { id, len } of this.joined) for (const run of this.cut(own, id.client, id.clock, id.clock + len)) if (run.owner === old) run.known = true;
    this.planMoves(work, old, element, (run) => run.live && !run.known && !run.link);
  }

  private link(index: RunIndex, id: Id, len: number, to: Id): void {
    for (const run of this.cut(index, id.client, id.clock, id.clock + len)) {
      run.link = plus(to, run.clock - id.clock);
      run.known = true;
    }
  }

  // -------------------------------------------------------------------------
  // Undo

  /** The earlier version that `element` brings back in its old place, when `by` had replaced it and `old` is what it became. */
  private versionBefore(frame: Frame, element: Y.XmlElement, old: Block, by: Author): Block | null {
    let version: Block | undefined;
    const own = this.reused.get(keyOf(element._item!.id));
    if (own) version = lastOf(own, (block) => block.blockId === old.blockId);
    else {
      let root = element._item!;
      // With the containers that came with it.
      for (let up = parentItem(root); up && up.id.clock >= (frame.clocks.get(up.id.client) ?? Infinity); up = parentItem(up)) root = up;
      const place = root.rightOrigin && this.blocks.get(keyOf(root.rightOrigin));
      if (place) version = [...blocksOf(place)].find((block) => block.kind === 'text' && block.blockId === old.blockId);
    }
    if (!version || version.name !== element.nodeName || !isSame(version.by, by)) return null;
    let now: Block | undefined = version;
    for (let hops = 0; now && now !== old && hops < 1_000; hops += 1) now = now.next ? this.blocks.get(keyOf(now.next.id)) : undefined;
    return now === old ? version : null;
  }

  /** Plans an undo that brings `version` back in `element`: what others typed since then stays. False when it is none. */
  private takeBack(work: Work, version: Block, old: Block, element: Y.XmlElement, by: Author): boolean {
    const had = this.textOf(work, [...runsOf(version)].filter((run) => run.known));
    const now = this.contentOf(work, element);
    if (had.blind || had.text !== now.text) return false;
    const own = this.indexOf(old);
    for (const { at, len, run } of had.parts) {
      for (const part of this.trace(run.link, len, old, work)) if (part.id) this.linkTo(own, part.id, now, at + part.at, part.len);
    }
    this.planMoves(work, old, element, (run) => run.live && !run.link && (!run.known || (run.author !== null && !isSame(run.author, by))));
    return true;
  }

  /** Links `len` units from `id` to those of `content` from `at` on. */
  private linkTo(index: RunIndex, id: Id, content: Content, at: number, len: number): void {
    for (const [part, start, end] of partsWithin(content.parts, at, len)) this.link(index, plus(id, start - at), end - start, plus(part.id, start - part.at));
  }

  // -------------------------------------------------------------------------
  // Joined blocks

  /** The only deleted block stood right behind `element`, which got exactly its text, as the sender knew it, at its end. */
  private join(work: Work, old: Block, element: Y.XmlElement): void {
    const { clocks, sender } = work.frame;
    if (sender.whole || old.reused || !isLiveType(element)) return;
    const known = this.knownRuns(work, old);
    const had = this.textOf(work, known);
    const now = this.contentOf(work, element);
    const isNew = ({ id }: { id: Id }) => id.clock >= (clocks.get(id.client) ?? Infinity);
    const first = now.parts.findIndex(isNew);
    const from = now.parts[first]?.at ?? 0;
    if (had.blind || first < 0 || !now.parts.slice(first).every(isNew) || had.text !== now.text.slice(from)) return;
    const own = this.indexOf(old);
    for (const run of known) run.known = true;
    for (const { at, len, run } of had.parts) if (run.live) this.linkTo(own, run, now, from + at, len);
    this.planMoves(work, old, element, (run) => run.live && !run.known);
    old.next = { id: element._item!.id, blockId: element.getAttribute('id') ?? null };
    work.settled.add(old);
  }

  // -------------------------------------------------------------------------
  // New children of replaced lists, quotes and other containers

  /** Plans to keep the children of a replaced container that its sender didn't know, and after an undo those others added. */
  private keepChildren(work: Work, root: Block): void {
    const { deletes } = work.frame;
    const blocks = [...blocksOf(root)];
    const undone = blocks.find((block) => work.undone.has(block)) ?? null;
    for (const box of blocks) {
      if (box.kind !== 'box' || (box.parent && !holds(deletes, box.id))) continue;
      // What was cut off a block whose text is all back is there already.
      let isBack = false;
      for (const run of runsOf(box)) {
        work.spend(1);
        if (!run.live || !run.block) continue;
        const isUnknown = !holds(deletes, run);
        if (!isUnknown) isBack = [...blocksOf(run.block)].some((block) => work.returned.has(block));
        if (isUnknown && (isBack || this.cutOff.has(keyOf(run)))) continue;
        const isOthers = undone !== null && run.author !== null && !isSame(run.author, undone.by) && ![...blocksOf(run.block)].some((block) => work.settled.has(block));
        if (isUnknown || isOthers) this.planChild(work, run);
      }
    }
  }

  private planChild(work: Work, run: Run): void {
    if (run.block!.kind === 'inline') return;
    work.children.push(run);
    for (const block of blocksOf(run.block!)) {
      work.bytes += STRUCT_BYTES * (2 + block.attrs.size) + JSON.stringify([...block.attrs]).length * 3;
      let marks: Marks = {};
      for (const one of runsOf(block)) {
        if (one.what === 'mark') marks = { ...marks, [one.mark![0]]: one.mark![1] };
        if (one.live) work.bytes += this.bytesOf(one, marks);
      }
    }
    for (const sibling of runsOf(run.owner!)) work.spend(sibling.block ? 2 : 1);
    this.spendOn(work, this.fragment);
  }

  // -------------------------------------------------------------------------
  // Writing

  /** The most that writing `run` with `marks` takes. */
  private bytesOf(run: Run, marks: Marks): number {
    if (run.block) return run.block.kind === 'inline' ? STRUCT_BYTES * (2 + run.block.attrs.size) + JSON.stringify([...run.block.attrs]).length * 3 : 0;
    return STRUCT_BYTES * (1 + 2 * Object.keys(marks).length) + (run.text?.length ?? 0) * 3 + JSON.stringify(marks).length * 6;
  }

  /** Plans to move the runs of `owner` that `which` accepts into `to`, those next to each other together. */
  private planMoves(work: Work, owner: Block, to: Y.XmlElement, which: (run: Run) => boolean): void {
    let move: Move | null = null;
    let marks: Marks = {};
    let count = 0;
    for (const run of runsOf(owner)) {
      work.spend(1);
      count += 1;
      if (run.what === 'xtext') marks = {};
      if (run.what === 'mark' && run.live) {
        const [key, value] = run.mark!;
        marks = { ...marks, [key]: value };
        if (value === null) delete marks[key];
      }
      if (!isContent(run)) continue;
      if (!which(run)) {
        if (run.live) move = null;
        continue;
      }
      if (move && !run.block && !move.runs[0]!.block && move.runs[0]!.level === run.level && sameMarks(move.marks, marks)) move.runs.push(run);
      else work.moves.push(move = { runs: [run], marks: run.level ? marks : {}, to, leaves: owner.reused !== null });
      work.bytes += this.bytesOf(run, move.runs.length > 1 ? {} : marks) + 40;
      if (move.runs.length > 1) continue;
      this.spendOn(work, to);
      work.spend(count);
      for (const child of to.toArray()) {
        if (!(child instanceof Y.XmlText)) continue;
        this.spendOn(work, child);
        // A mention in the middle of a text writes what is behind it again.
        if (run.block) for (let item = child._start; item; item = item.right) if (!item.deleted) work.bytes += STRUCT_BYTES + item.length * 3 + (item.content instanceof Y.ContentFormat ? JSON.stringify(item.content.value ?? null).length * 3 : 0);
      }
    }
  }

  private write(work: Work): void {
    try {
      for (const { id, len } of work.deletes) this.deleteLive(id, len);
      for (const move of work.moves) {
        if (isLiveType(move.to) && this.move(work, move) && move.leaves) for (const run of move.runs) this.deleteLive(run, run.len);
      }
      for (const run of work.children) this.placeChild(work, run);
    } catch (error) {
      work.done.error = error;
    }
    // Whatever happened, no block is there twice.
    for (const element of work.removals) this.removeBlock(element);
  }

  private deleteLive(id: Id, len: number): void {
    for (let clock = id.clock; clock < id.clock + len;) {
      const item = this.itemAt({ client: id.client, clock });
      if (!item) return;
      const offset = clock - item.id.clock;
      const count = Math.min(item.length - offset, id.clock + len - clock);
      clock += count;
      const { parent } = item;
      if (item.deleted || !isLiveType(parent)) continue;
      if (item.content instanceof Y.ContentString) this.noteDeleted([new Run(null, id.client, clock - count, count, 0, 'text', false, item.content.str.slice(offset, offset + count))]);
      parent.delete(lengthBefore(item) + offset, count);
    }
  }

  /** The place in `block` next to the nearest unit before (or behind) `run` that is there. */
  private placeBeside(run: Run, block: Y.XmlElement, behind: boolean): Place | null {
    for (let one = behind ? run.prev : run.next; one; one = behind ? one.prev : one.next) {
      if (!one.link || !isContent(one)) continue;
      const [part] = this.trace(plus(one.link, behind ? one.len - 1 : 0), 1, null);
      const item = part!.id && this.itemAt(part!.id);
      if (!item) continue;
      const { parent } = item;
      const index = lengthBefore(item) + part!.id!.clock - item.id.clock + (behind ? 1 : 0);
      if (parent === block) return { parent: block, index };
      if (parent instanceof Y.XmlText && parent.parent === block) return { text: parent, index };
    }
    return null;
  }

  /** Writes `runs` into `to`, next to what their neighbours became, or at the end, and links them. */
  private move(work: Work, { runs, marks, to }: Move): boolean {
    const [first] = runs as [Run];
    const place = this.placeBeside(first, to, true) ?? this.placeBeside(runs.at(-1)!, to, false) ?? { parent: to, index: to.length };
    const start = Y.getState(this.doc.store, this.doc.clientID);
    let id = first.block ? this.insertInline(work, place, to, first) : this.insertText(place, to, runs.map((run) => run.text).join(''), marks);
    if (!id) return false;
    if (first.block && first.author) this.noteAuthor(this.doc.clientID, start, Y.getState(this.doc.store, this.doc.clientID) - start, first.author);
    for (const run of runs) {
      run.link = id;
      if (run.author && !run.block) this.noteAuthor(id.client, id.clock, run.len, run.author);
      id = plus(id, run.len);
      work.done.texts.push({ element: to, user: run.author?.user ?? null });
    }
    return true;
  }

  /** Inserts `text`; returns the id of its first letter. */
  private insertText(place: Place, block: Y.XmlElement, text: string, marks: Marks): Id {
    let target: Y.XmlText;
    let index: number;
    if ('text' in place) ({ text: target, index } = place);
    else {
      const behind = block.get(place.index);
      const before = place.index > 0 ? block.get(place.index - 1) : null;
      if (before instanceof Y.XmlText) [target, index] = [before, before.length];
      else if (behind instanceof Y.XmlText) [target, index] = [behind, 0];
      else {
        [target, index] = [new Y.XmlText(), 0];
        block.insert(place.index, [target]);
      }
    }
    const schema = getDocumentSchema();
    const allowed: Marks = {};
    for (const [key, value] of Object.entries(marks)) {
      const mark = schema.marks[key.replace(/--[a-zA-Z0-9+/=]{8}$/, '')];
      if (mark && schema.nodes[block.nodeName]?.allowsMarkType(mark)) allowed[key] = value;
    }
    const { clientID: client } = this.doc;
    const clock = Y.getState(this.doc.store, client);
    target.insert(index, text, allowed);
    let item = this.itemAt({ client, clock })!;
    while (!(item.content instanceof Y.ContentString)) item = this.itemAt({ client, clock: item.id.clock + item.length })!;
    return { client, clock: item.id.clock };
  }

  /** A mention or line break; as text where the block holds only text. */
  private insertInline(work: Work, place: Place, block: Y.XmlElement, run: Run): Id | null {
    const schema = getDocumentSchema();
    const copied = run.block!;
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
    if ('parent' in place) block.insert(place.index, [element]);
    else {
      const { text, index } = place;
      const at = lengthBefore(text._item!);
      const rest = index > 0 && index < text.length && block.get(block.length - 1) === text ? textFrom(text, index) : null;
      if (!rest) block.insert(index === 0 ? at : at + 1, [element]);
      else {
        // What is behind it goes into a Y.XmlText of its own, as the editor does it.
        const before = this.contentOf(work, block);
        const made = new Y.XmlText();
        made.applyDelta(rest);
        block.insert(at + 1, [element, made]);
        text.delete(index, text.length - index);
        this.linkRest(before, this.contentOf(work, block), made.length);
      }
    }
    work.done.mentions.push({ from: copied.element, to: element, user: run.author?.user ?? null });
    return element._item!.id;
  }

  /** Remembers where the last `len` units of a live block went when its text was cut in two. */
  private linkRest(before: Content, now: Content, len: number): void {
    const from = before.text.length - len;
    const first = [...partsWithin(before.parts, from, len)][0]![0].id;
    const block = new Block({ client: -1 - first.client, clock: first.clock }, 'paragraph', null);
    for (const [part, start, end] of partsWithin(before.parts, from, len)) {
      for (const [there, begin, stop] of partsWithin(now.parts, start + now.text.length - before.text.length, end - start)) {
        const id = plus(part.id, begin - now.text.length + before.text.length - part.at);
        const run = new Run(block, id.client, id.clock, stop - begin, 1, 'text', true);
        run.link = plus(there.id, begin - there.at);
        insertRun(block, run, block.last);
        for (const { clock, len: count, author } of this.authorsWithin(run.client, run.clock, run.len)) this.noteAuthor(run.link.client, run.link.clock + clock - run.clock, count, author);
      }
    }
    this.remember([block]);
  }

  /** Whether the schema lets `parent` hold its children with `names` put in at `index`, or without `removed`. */
  private fits(parent: Parent, index: number, names: string[], removed: ReadonlySet<unknown> = new Set()): boolean {
    const schema = getDocumentSchema();
    const type = parent instanceof Y.XmlElement ? schema.nodes[parent.nodeName] : schema.topNodeType;
    const children = parent.toArray().map((one) => (removed.has(one) ? '' : one instanceof Y.XmlElement ? one.nodeName : 'text'));
    children.splice(index, 0, ...names);
    let match: NonNullable<typeof type>['contentMatch'] | null = type?.contentMatch ?? null;
    for (const name of children) if (name) match = match && schema.nodes[name] ? match.matchType(schema.nodes[name]!) : null;
    return match?.validEnd ?? false;
  }

  /** Those of `elements` that can't go, with the containers that leaves empty, since the schema doesn't allow what would stay. */
  private fixed(work: Work, elements: ReadonlySet<Y.XmlElement>): Set<Y.XmlElement> {
    const fixed = new Set<Y.XmlElement>();
    for (let count = -1; count !== fixed.size;) {
      count = fixed.size;
      const removed = new Set([...elements].filter((one) => !fixed.has(one)));
      const counts = new Map<Parent, number>();
      for (const one of removed) {
        const parent = one.parent as Parent;
        counts.set(parent, (counts.get(parent) ?? 0) + 1);
        // Also what gets empty is looked at.
        if (parent instanceof Y.XmlElement && counts.get(parent) === parent.length) removed.add(parent);
      }
      const bad = new Set([...counts.keys()].filter((parent) => {
        work.spend(parent.length);
        return !removed.has(parent as Y.XmlElement) && !this.fits(parent, 0, [], removed);
      }));
      if (bad.size > 0) for (const one of elements) {
        let parent = one.parent as Parent;
        while (removed.has(parent as Y.XmlElement)) parent = parent.parent as Parent;
        if (bad.has(parent)) fixed.add(one);
      }
    }
    return fixed;
  }

  private removeBlock(element: Y.XmlElement): void {
    let one = element;
    while (one.parent instanceof Y.XmlElement && one.parent.length === 1) one = one.parent;
    if (isLiveType(one)) one._item!.delete(this.doc._transaction!);
  }

  /** Puts a copied child of a container next to what its neighbours became. */
  private placeChild(work: Work, run: Run): void {
    for (const behind of [true, false]) {
      for (let one = behind ? run.prev : run.next; one; one = behind ? one.prev : one.next) {
        const next = one.block && ((one.link && this.elementAt(one.link)) ?? this.counterpart(one.block));
        if (next && this.insertChild(work, run, next, behind)) return;
      }
    }
  }

  /** The element that `block` of a container became, by the text blocks in it. */
  private counterpart(block: Block): Y.XmlElement | null {
    for (const inner of blocksOf(block)) {
      const element = inner.kind === 'text' ? this.holderOf(inner) : null;
      if (!element) continue;
      const names = ITEMS.has(block.name) ? ITEMS : new Set([block.name]);
      for (let up: unknown = element; up instanceof Y.XmlElement; up = up.parent) if (names.has(up.nodeName)) return up;
      return element;
    }
    return null;
  }

  private insertChild(work: Work, run: Run, next: Y.XmlElement, behind: boolean): boolean {
    const child = run.block!;
    /** Whether the document has the block already, as its sender didn't know. */
    const isElsewhere = (block: Block) => block.next !== null || (block.blockId !== null
      && (work.made.has(block.blockId) || (this.byId.get(block.blockId) ?? []).some((one) => one !== block && this.holderOf(one)?.getAttribute('id') === block.blockId)));
    for (let beside: unknown = next; beside instanceof Y.XmlElement; beside = beside.parent) {
      const parent = beside.parent as Parent;
      const index = lengthBefore(beside._item!) + (behind ? 1 : 0);
      const shapes: Array<() => Built[]> = [
        () => build(child, isElsewhere, ITEMS.has(child.name) && ITEMS.has((beside as Y.XmlElement).nodeName) ? (beside as Y.XmlElement).nodeName : child.name),
        // Where its container isn't allowed, what is in it.
        () => (child.kind === 'box' ? [...runsOf(child)].flatMap((one) => (one.live && one.block ? build(one.block, isElsewhere) : [])) : []),
      ];
      for (const shape of shapes) {
        const made = shape();
        if (made.length === 0 || !this.fits(parent, index, made.map((one) => one.element.nodeName))) continue;
        const { clientID: client } = this.doc;
        const clock = Y.getState(this.doc.store, client);
        parent.insert(index, made.map((one) => one.element));
        if (run.author) this.noteAuthor(client, clock, Y.getState(this.doc.store, client) - clock, run.author);
        run.link = made[0]!.element._item!.id;
        for (const one of made) this.linkBuilt(work, one, run.author?.user ?? null);
        return true;
      }
    }
    return false;
  }

  /** Links a copied element, now in the document, to it, all the way down. */
  private linkBuilt(work: Work, { block, element, children }: Built, user: string | null): void {
    block.next = { id: element._item!.id, blockId: block.blockId };
    if (block.kind === 'text') {
      const runs = [...runsOf(block)].filter((run) => run.live && isContent(run));
      const content = this.contentOf(work, element);
      for (const { at, len, run } of this.textOf(work, runs).parts) this.linkTo(this.index, run, content, at, len);
      const inline = element.toArray().filter((one): one is Y.XmlElement => one instanceof Y.XmlElement);
      for (const run of runs) if (run.block) work.done.mentions.push({ from: run.block.element, to: inline.shift()!, user: run.author?.user ?? user });
      work.done.texts.push({ element, user });
    }
    for (const child of children) this.linkBuilt(work, child, user);
    for (const run of runsOf(block)) {
      const made = run.block && children.find((one) => one.block === run.block);
      if (made) run.link = made.element._item!.id;
    }
  }
}

const sizeOf = (run: Run) => RUN_BYTES + (run.text?.length ?? 0) * 2 + (run.mark ? JSON.stringify(run.mark).length * 2 : 0) + (run.block?.kind === 'inline' ? BLOCK_BYTES + JSON.stringify([...run.block.attrs]).length * 2 : 0);
const lastOf = (blocks: Block[] | undefined, is: (block: Block) => boolean) => [...(blocks ?? [])].reverse().find(is);
const sameMarks = (a: Marks, b: Marks) => a === b || JSON.stringify(a) === JSON.stringify(b);
const isDead = (item: Y.Item | null) => item === null || item.deleted;
const parentItem = (item: Y.Item): Y.Item | null => (item.parent as Y.AbstractType<unknown>)._item;

function elementIn(item: Y.Item): Y.XmlElement | null {
  return item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement ? item.content.type : null;
}

function inlineOf(item: Y.Item): Y.XmlElement | null {
  const element = elementIn(item);
  return element && kindOf(element.nodeName) === 'inline' ? element : null;
}

/** Whether `type` is still in the document. */
function isLiveType(type: unknown): type is Y.XmlText | Y.XmlElement | Y.XmlFragment {
  for (let up = type; up instanceof Y.AbstractType; up = up._item.parent) {
    if (up._item === null) return true;
    if (up._item.deleted) return false;
  }
  return false;
}

/** Whether `element`, or a block in it, has one of `ids`. */
function hasId(element: Y.XmlElement, ids: ReadonlySet<unknown>): boolean {
  const kind = kindOf(element.nodeName);
  if (kind === 'text') return ids.has(element.getAttribute('id'));
  return kind === 'box' && element.toArray().some((child) => child instanceof Y.XmlElement && hasId(child, ids));
}

function copyInline(element: Y.XmlElement, id: Id, parent: Block | null): Block {
  const block = new Block(id, element.nodeName, parent, element);
  for (const [key, value] of Object.entries(element.getAttributes())) block.attrs.set(key, value);
  return block;
}

/** What `text` holds from `index` on; null when that is more than letters and marks. */
function textFrom(text: Y.XmlText, index: number): Array<{ insert: string; attributes?: Marks }> | null {
  let end = 0;
  const parts = (text.toDelta() as Array<{ insert: unknown; attributes?: Marks }>).map(({ insert, attributes }) => {
    const from = end;
    end += typeof insert === 'string' ? insert.length : 1;
    return { insert: typeof insert === 'string' ? insert.slice(Math.max(0, index - from)) : null, ...(attributes ? { attributes } : {}) };
  });
  return parts.some(({ insert }) => insert === null) ? null : (parts as Array<{ insert: string }>).filter(({ insert }) => insert !== '');
}

/** How much live content comes before `item` in its parent. */
function lengthBefore(item: Y.Item): number {
  let length = 0;
  for (let one = item.left; one; one = one.left) if (!one.deleted && one.countable) length += one.length;
  return length;
}

function elementOf(block: Block, name = block.name): Y.XmlElement {
  const element = new Y.XmlElement(name);
  const known = getDocumentSchema().nodes[name]?.spec.attrs ?? {};
  for (const [key, value] of block.attrs) {
    if (value !== null && value !== undefined && (name === block.name || key in known)) element.setAttribute(key, value as string);
  }
  return element;
}

/** A new element with a copied one's live content, without the blocks that are elsewhere. */
function build(block: Block, isElsewhere: (block: Block) => boolean, name = block.name): Built[] {
  if (!getDocumentSchema().nodes[name] || isElsewhere(block)) return [];
  const element = elementOf(block, name);
  if (name === 'taskItem' && block.name !== 'taskItem') element.setAttribute('checked', false as unknown as string);
  if (block.kind === 'leaf') return [{ block, element, children: [] }];
  if (block.kind === 'text') {
    const content: Array<Y.XmlText | Y.XmlElement> = [];
    let delta: Array<{ insert: string; attributes: Marks }> = [];
    let marks: Marks = {};
    const close = () => {
      if (delta.length > 0) {
        const text = new Y.XmlText();
        text.applyDelta(delta);
        content.push(text);
      }
      [delta, marks] = [[], {}];
    };
    for (const run of runsOf(block)) {
      if (run.level === 0) close();
      if (!run.live) continue;
      if (run.what === 'mark') {
        const [key, value] = run.mark!;
        marks = { ...marks, [key]: value };
        if (value === null) delete marks[key];
      } else if (run.what === 'text' && run.text) delta.push({ insert: run.text, attributes: marks });
      else if (run.block) content.push(elementOf(run.block));
    }
    close();
    if (content.length > 0) element.insert(0, content);
    return [{ block, element, children: [] }];
  }
  const children = [...runsOf(block)].flatMap((run) => (run.live && run.block ? build(run.block, isElsewhere) : []));
  if (children.length === 0) return [];
  const content = children.map((child) => child.element);
  // An item starts with a paragraph.
  if (ITEMS.has(name) && content[0]!.nodeName !== 'paragraph') content.unshift(new Y.XmlElement('paragraph'));
  element.insert(0, content);
  return [{ block, element, children }];
}

/** The parts that `a` and `b` have in common, in order: `at` in `a` and `to` in `b`. A longest common sequence, when that isn't too long to look for. */
function align(a: string, b: string, budget: { cells: number }): Array<Part & { to: number }> {
  const out: Array<{ at: number; len: number; to: number }> = [];
  const add = (at: number, to: number, len = 1) => {
    const last = out.at(-1);
    if (last && last.at + last.len === at && last.to + last.len === to) last.len += len; else if (len > 0) out.push({ at, len, to });
  };
  let start = 0;
  let [endA, endB] = [a.length, b.length];
  while (start < endA && start < endB && a.charCodeAt(start) === b.charCodeAt(start)) start += 1;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA -= 1;
    endB -= 1;
  }
  add(0, 0, start);
  const [n, m] = [endA - start, endB - start];
  if (n * m > 0 && n * m <= budget.cells && Math.min(n, m) <= 0xffff) {
    budget.cells -= n * m;
    const width = m + 1;
    const best = new Uint16Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        best[i * width + j] = a.charCodeAt(start + i) === b.charCodeAt(start + j) ? best[(i + 1) * width + j + 1]! + 1 : Math.max(best[(i + 1) * width + j]!, best[i * width + j + 1]!);
      }
    }
    for (let i = 0, j = 0; i < n && j < m;) {
      if (a.charCodeAt(start + i) === b.charCodeAt(start + j)) add(start + i++, start + j++);
      else if (best[(i + 1) * width + j]! >= best[i * width + j + 1]!) i += 1;
      else j += 1;
    }
  }
  add(endA, endB, a.length - endA);
  return out;
}
