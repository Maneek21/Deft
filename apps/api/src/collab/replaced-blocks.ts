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
// replaces another one when the frame deletes the element of block `a` and
// brings a new one for `a`, the only one. When two people replace a block at
// once, both new blocks stay.
// What the sender knew of the old text is what the frame deletes; live text
// that it doesn't delete moves. Each unit of the old text is linked to the
// unit it became, which gives moved text its place and carries later
// deletions over. A replacement whose text is a plain copy also shows what
// the sender couldn't know was deleted; that is deleted again. A sync reply
// deletes everything its page ever saw deleted, so it proves less.
//
// An undo is a frame that brings back, in its old place (Yjs writes the new
// element right before the old one), an earlier version that the same page
// had replaced by one of another kind or in other containers, with exactly
// the text the page knew it with. Then what others typed since stays, though
// the sender knew it, and what they deleted since goes again.
//
// `after` first plans everything and then writes, in one transaction: first
// what is added, then what is deleted, and nothing more after an error. All
// planning counts its steps, those of writing too, and gives up past
// MAX_STEPS, which leaves the document as Yjs made it. Copies of replaced
// blocks are kept in memory only, up to REMEMBERED_BYTES, the oldest dropped
// first.
import { randomInt } from 'node:crypto';
import * as Y from 'yjs';
import { getDocumentSchema } from '@deft/doc-schema/extensions';
import { nativeMentionText } from '@deft/doc-schema/nodes/native-mention';

/** What is kept for one document may take this much memory, estimated. */
export const REMEMBERED_BYTES = 3_000_000;
/** The part of it for text deleted from blocks that stay, and for who typed what. */
const NOTES_BYTES = REMEMBERED_BYTES / 4;
/** What one frame may cost: units and items looked at. */
export const MAX_STEPS = 3_000_000;
/** The items copied before one frame; with more to copy, the frame is left as it is. */
const MAX_COPIED = 100_000;
/** Structs that Yjs holds back are looked through only when they are at most this many bytes. */
const PENDING_BYTES = 64 * 1024;
/** The Yjs clients whose sender is noted while Yjs holds their content back. */
const MAX_HELD_BACK = 1_000;
const RUN_BYTES = 250;
const BLOCK_BYTES = 400;
const AUTHOR_BYTES = 100;
/** The most a struct costs besides its text (size-account.ts adds as much for each). */
const STRUCT_BYTES = 200;

type Id = { readonly client: number; readonly clock: number };
type Range = { clock: number; len: number };
type DecodedUpdate = ReturnType<typeof Y.decodeUpdate>;
type Ranges = ReadonlyMap<number, readonly Range[]>;
type Marks = Record<string, unknown>;
type Kind = 'text' | 'box' | 'leaf' | 'inline';
type Parent = Y.XmlElement | Y.XmlFragment;
/** A person on one page: the same person in two tabs is two. */
type Author = { readonly user: string; readonly client: number };

const ITEMS = new Set(['listItem', 'taskItem']);

/** Who sent an update; `whole` when it is a sync reply. */
export type Sender = { user: string; whole: boolean };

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
  /** What it brings, then what Yjs held back and may land with it; each with who sent it, null when that isn't clear. */
  structs: Array<{ item: Y.Item; user: string | null; isOwn: boolean }>;
  /** In order, without overlaps. */
  deletes: Ranges;
  /** The document's clocks before the frame, for the clients in it. */
  clocks: Map<number, number>;
  /** Copies of the elements it deletes. */
  gone: Block[];
  /** Text it deletes from blocks that stay. */
  deleted: Run[];
  /** The block right before the only one it deletes. */
  joining: Y.XmlElement | null;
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
  /** The element that took its place. */
  next: Id | null = null;
  /** Who replaced it. */
  by: Author | null = null;
  /** The item that gave it its id: a change that deletes only that uses the element for another block. */
  idItem: Id | null = null;
  constructor(
    readonly id: Id, readonly name: string, readonly parent: Block | null,
    /** The names of what it stood in, and its own. */
    readonly path: string,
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
  /** Where its first unit lives now; the others follow it. A mention that became text has `span` letters there. */
  link: Id | null = null;
  span = 1;
  /** Its block's sender knew it when they replaced the block. */
  known = false;
  /** The frame of ReplacedBlocks that brought it when its block had been replaced already. */
  frame = 0;
  /** The server moved it to where it is. */
  moved = false;
  constructor(
    readonly owner: Block | null, readonly client: number, readonly clock: number, public len: number, readonly level: 0 | 1, readonly what: What,
    public live: boolean, public text: string | null = null, readonly mark: readonly [string, unknown] | null = null, readonly block: Block | null = null,
    /** Who typed it, or, when it isn't live, who deleted it. */
    public author: Author | null = null,
  ) {}
}

const keyOf = (id: Id) => `${id.client}:${id.clock}`;
const plus = (id: Id, offset: number): Id => (offset === 0 ? id : { client: id.client, clock: id.clock + offset });
const isContent = (run: Run) => (run.what === 'text' && run.text !== null) || (run.what === 'child' && run.block?.kind === 'inline');
const isSame = (a: Author | null, b: Author | null) => a !== null && b !== null && a.user === b.user && a.client === b.client;

/** The first place in `list`, which is in order of clocks, that ends after `clock`. */
function placeOf(list: ReadonlyArray<Range>, clock: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle]!.clock + list[middle]!.len <= clock) low = middle + 1; else high = middle;
  }
  return low;
}

/** The ranges of delete sets, in order and joined where they touch: a frame may repeat them. */
function joinRanges(sets: Array<DecodedUpdate['ds']>): Map<number, Range[]> {
  const all = new Map<number, Range[]>();
  for (const { clients } of sets) {
    for (const [client, ranges] of clients) {
      const list = all.get(client) ?? [];
      for (const { clock, len } of ranges) if (len > 0) list.push({ clock, len });
      if (list.length > 0) all.set(client, list);
    }
  }
  for (const [client, list] of all) {
    const joined: Range[] = [];
    for (const range of list.sort((a, b) => a.clock - b.clock)) {
      const last = joined.at(-1);
      if (last && range.clock <= last.clock + last.len) last.len = Math.max(last.len, range.clock + range.len - last.clock); else joined.push(range);
    }
    all.set(client, joined);
  }
  return all;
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

/** A part of a text: from `at`, `len` units long. */
type Part = { readonly at: number; readonly len: number };
/** What a text block holds, each mention or line break as one private character, and the ids of its parts. `first`: it was written from left to right, as a new block is, and not put before something. */
type Content = { text: string; parts: Array<Part & { id: Id; first: boolean }> };
/** Where something goes: in a Y.XmlText, or among an element's children. */
type Place = { text: Y.XmlText; index: number } | { parent: Parent; index: number };
type Built = { block: Block; element: Y.XmlElement; children: Built[] };

/** Runs that go to `to` together: text with the same marks, or one mention or line break. */
type Move = { runs: Run[]; marks: Marks; to: Y.XmlElement };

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
  /** An upper bound of what writing the plan adds to the document, and of the items that makes. */
  bytes = 0;
  items = 0;
  readonly signs = new Map<string, string>();
  /** Copies of the blocks the frame takes away, by block id; null for an id that two have. */
  readonly gone = new Map<string, Block | null>();
  /** What came for copied blocks, and the elements among it by their id. */
  readonly arrived: Run[] = [];
  readonly newBlocks = new Map<string, Block>();
  readonly settled = new Set<Block>();
  readonly undone = new Set<Block>();
  /** The live blocks that got their id in this frame, by it; null for an id that more than one got. */
  made = new Map<string, Y.XmlElement | null>();
  /** The ids of those, and of replaced blocks that are still there, when children move. */
  present: Set<string> | null = null;
  readonly deletes: Array<Id & Range> = [];
  readonly moves: Move[] = [];
  readonly children: Run[] = [];
  readonly done: Repair = { texts: [], mentions: [], error: null };
  constructor(readonly frame: Frame, private readonly number: number) { super(MAX_STEPS); }
  isFresh(run: Run): boolean { return run.frame === this.number; }
  get isEmpty(): boolean { return this.deletes.length + this.moves.length + this.children.length === 0; }
}

export class ReplacedBlocks {
  /** Runs of blocks whose element is gone. */
  private index = new RunIndex();
  /** Copies by their element. */
  private blocks = new Map<string, Block>();
  private roots = new Map<Block, number>();
  private rootBytes = 0;
  private deleted = new RunIndex();
  private deletedRuns: Run[] = [];
  private deletedBytes = 0;
  /** By Yjs client, from which clock on who wrote its content. */
  private authors = new Map<number, Array<Range & { author: Author }>>();
  private authorCount = 0;
  /** Who sent what Yjs holds back, by Yjs client; '' when it was more than one person. */
  private readonly heldBack = new Map<number, string>();
  private frames = 0;
  /** The Yjs client moved text is written as; 0 until it is needed. */
  private client = 0;

  /** `isTaken` tells whether a Yjs client id is in use outside the document's content. */
  constructor(private readonly doc: Y.Doc, private readonly fragment: Y.XmlFragment, private readonly isTaken: (client: number) => boolean = () => false) {}

  /** An estimate of the memory this takes. */
  get bytes(): number {
    return this.rootBytes + this.deletedBytes + (this.authorCount + this.heldBack.size) * AUTHOR_BYTES;
  }

  // --- Before the frame ---

  /** Copies what `update` is about to delete and may replace. Changes nothing, here or in the document. */
  before(update: DecodedUpdate, sender: Sender): Frame {
    const { store } = this.doc;
    const structs: Frame['structs'] = [];
    for (const item of update.structs) if (item instanceof Y.Item) structs.push({ item, user: sender.user, isOwn: true });
    const sets = [update.ds];
    // What Yjs holds back may land with this frame.
    if (store.pendingStructs && store.pendingStructs.update.byteLength <= PENDING_BYTES) {
      for (const item of Y.decodeUpdateV2(store.pendingStructs.update).structs) if (item instanceof Y.Item) structs.push({ item, user: this.heldBack.get(item.id.client) || null, isOwn: false });
    }
    if (store.pendingDs && store.pendingDs.byteLength <= PENDING_BYTES) sets.push(Y.decodeUpdateV2(store.pendingDs).ds);
    const clocks = new Map<number, number>();
    for (const { item: { id } } of structs) if (!clocks.has(id.client)) clocks.set(id.client, Y.getState(store, id.client));
    const frame: Frame = { sender, structs, deletes: joinRanges(sets), clocks, gone: [], deleted: [], joining: null };
    try {
      this.copyDying(frame, new Budget(MAX_STEPS), store.pendingDs ? null : { user: sender.user, client: 0 });
    } catch (error) {
      if (!(error instanceof TooMuch)) throw error;
      [frame.gone, frame.deleted, frame.joining] = [[], [], null];
    }
    return frame;
  }

  private copyDying(frame: Frame, budget: Budget, deleter: Author | null): void {
    const { store } = this.doc;
    // An attribute that is overwritten doesn't say which one it is.
    const newIds = new Set<unknown>();
    for (const { item: { content, parentSub, origin } } of frame.structs) if (content instanceof Y.ContentAny && (parentSub === 'id' || (parentSub === null && origin))) newIds.add(content.arr[0]);
    const dying = new Set<Y.Item>();
    const texts: Array<{ item: Y.Item; from: number; to: number }> = [];
    for (const [client, ranges] of frame.deletes) {
      const known = store.clients.get(client);
      if (!known) continue;
      const end = Y.getState(store, client);
      for (const { clock, len } of ranges) {
        budget.spend(1);
        if (clock >= end) break;
        for (let i = Y.findIndexSS(known, clock); i < known.length && known[i]!.id.clock < clock + len; i += 1) {
          budget.spend(1);
          const item = known[i]!;
          if (!(item instanceof Y.Item) || item.deleted) continue;
          if (elementIn(item) && !inlineOf(item)) dying.add(item);
          else if (item.parentSub === null && (item.content instanceof Y.ContentString || inlineOf(item))) {
            texts.push({ item, from: Math.max(0, clock - item.id.clock), to: Math.min(item.length, clock + len - item.id.clock) });
          }
        }
      }
    }
    /** Whether `item` is in the document's content, and nothing around it goes too. */
    const goesAlone = (item: Y.Item) => {
      let type = item.parent as Y.AbstractType<unknown>;
      for (; type._item; type = type._item.parent as Y.AbstractType<unknown>) {
        budget.spend(1);
        if (dying.has(type._item)) return false;
      }
      return type === this.fragment;
    };
    const copied = new Budget(MAX_COPIED);
    const roots = [...dying].filter(goesAlone);
    for (const item of roots) {
      const element = elementIn(item)!;
      if (hasId(element, newIds)) frame.gone.push(this.copy(element, copied));
      else if (roots.length === 1 && kindOf(element.nodeName) === 'text') {
        let before = item.left;
        while (before?.deleted) before = before.left;
        const joining = before && elementIn(before);
        if (joining && kindOf(joining.nodeName) === 'text') [frame.joining, frame.gone] = [joining, [this.copy(element, copied)]];
      }
    }
    let bytes = 0;
    for (const { item, from, to } of texts) {
      if (bytes > NOTES_BYTES) break;
      if (!goesAlone(item)) continue;
      const inline = inlineOf(item);
      const text = inline ? null : (item.content as Y.ContentString).str.slice(from, to);
      const run = new Run(null, item.id.client, item.id.clock + from, to - from, 0, inline ? 'child' : 'text', false, text, null, inline ? copyInline(inline, item.id, null) : null, deleter);
      frame.deleted.push(run);
      bytes += sizeOf(run);
    }
  }

  private authorsWithin(client: number, clock: number, len: number): Array<Range & { author: Author | null }> {
    const out: Array<Range & { author: Author | null }> = [];
    const list = this.authors.get(client) ?? [];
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
    const block = new Block(element._item!.id, element.nodeName, parent, parent ? `${parent.path}>${element.nodeName}` : pathOf(element));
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
            add(new Run(block, client, start, end - start, level, note.what, false, note.text?.slice(start - note.clock, end - note.clock) ?? null, null, note.block, note.author));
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

  // --- After the frame ---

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
      if (!this.plan(work) || work.isEmpty) return null;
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
      this.doc.transact(() => {
        // An error in here must not keep the transaction from ending.
        try { this.write(work); } catch (error) { work.done.error = error; }
      }, origin);
    } catch (error) {
      work.done.error ??= error;
    } finally {
      this.doc.clientID = own;
    }
    if (work.done.error) this.clear(); else this.evict();
    return work.done;
  }

  /** Forgets everything but who wrote what. */
  private clear(): void {
    [this.index, this.blocks, this.roots, this.rootBytes] = [new RunIndex(), new Map(), new Map(), 0];
    [this.deleted, this.deletedRuns, this.deletedBytes] = [new RunIndex(), [], 0];
  }

  /** The client id is chosen when something is first written, and again when anybody else has used it. */
  private ownClient(): number {
    // Mostly below the ids of pages, so that Yjs puts moved text before what its typist goes on to type at the same place.
    while (this.client === 0) {
      const client = randomInt(1, 2 ** 28);
      if (!this.doc.store.clients.has(client) && !this.isTaken(client)) this.client = client;
    }
    return this.client;
  }

  /** Notes who wrote the content that came into the document, and what the frame deleted from blocks that stay. */
  private note(frame: Frame): void {
    const { store } = this.doc;
    for (const { item: { id, length }, user, isOwn } of frame.structs) {
      const from = Math.max(id.clock, frame.clocks.get(id.client)!);
      const state = Y.getState(store, id.client);
      const end = Math.min(id.clock + length, state);
      if (id.client === this.client && id.clock + length > from) this.client = 0;
      if (end > from) this.noteAuthor(id.client, from, end - from, user === null ? null : { user, client: id.client });
      if (!isOwn || id.clock + length <= state || user === null) continue;
      const held = this.heldBack.get(id.client);
      if (held !== undefined || this.heldBack.size < MAX_HELD_BACK) this.heldBack.set(id.client, (held ?? user) === user ? user : '');
    }
    if (!store.pendingStructs) this.heldBack.clear();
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
    if (!author) return;
    const list = this.authors.get(client) ?? [];
    const last = list.at(-1);
    const place = placeOf(list, clock);
    if (last && last.clock + last.len === clock && isSame(last.author, author)) last.len += len;
    else if (place === list.length || list[place]!.clock >= clock + len) {
      list.splice(place, 0, { clock, len, author });
      this.authors.set(client, list);
      this.authorCount += 1;
    }
  }

  /** Plans the repair. False when the frame has nothing to do with replaced blocks. */
  private plan(work: Work): boolean {
    const { frame } = work;
    const gone = frame.gone.filter((block) => this.itemAt(block.id)?.deleted ?? true);
    if (gone.length === 0 && this.roots.size === 0) return false;
    for (const block of gone.flatMap((root) => [...blocksOf(root)])) {
      if (block.kind === 'text' && block.blockId !== null) work.gone.set(block.blockId, work.gone.has(block.blockId) ? null : block);
    }
    this.remember(gone);
    this.takeIn(work);
    this.passOnDeletions(work);
    work.made = this.newBlocks(work);
    for (const [id, element] of work.made) {
      const old = element && work.gone.get(id);
      // One that its sender never saw went with what it stood in; they replaced an earlier one.
      if (old && holds(frame.deletes, old.id)) this.settle(work, element, old);
    }
    if (frame.joining && gone.length === 1 && work.settled.size === 0) this.join(work, gone[0]!, frame.joining);
    const kept = new Set(gone.filter((root) => [...blocksOf(root)].some((block) => work.settled.has(block))));
    this.forget(gone.filter((root) => !kept.has(root)));
    for (const root of kept) this.keepChildren(work, root);
    this.placeArrived(work);
    this.evict();
    return true;
  }

  // --- Looking things up ---

  /** The item that holds `id`, or null when Yjs has forgotten or never seen it. */
  private itemAt(id: Id): Y.Item | null {
    if (id.clock >= Y.getState(this.doc.store, id.client)) return null;
    const struct: unknown = Y.getItem(this.doc.store, Y.createID(id.client, id.clock));
    return struct instanceof Y.Item ? struct : null;
  }

  /** Whether `type` is still in the document's content. */
  private isLive(type: unknown): type is Y.XmlText | Y.XmlElement | Y.XmlFragment {
    let up = type;
    while (up instanceof Y.AbstractType && up._item && !up._item.deleted) up = up._item.parent;
    return up === this.fragment;
  }

  /** The live element that holds `block` now, or null. */
  private holderOf(block: Block): Y.XmlElement | null {
    let { next } = block;
    for (let hops = 0; next && hops < 1_000; hops += 1) {
      const later = this.blocks.get(keyOf(next));
      if (!later) {
        const item = this.itemAt(next);
        const element = item && !item.deleted ? elementIn(item) : null;
        return element && this.isLive(element) ? element : null;
      }
      next = later.next;
    }
    return null;
  }

  /**
   * Where `len` units from `id` of a copy live now, following links: in the document, or, with `owner`, in its runs. A
   * mention that became text is all its letters in the document. `dead`: the deleted run that a part without a place led to.
   */
  private* trace(id: Id | null, len: number, owner: Block | null, work?: Work): Generator<Part & { id: Id | null; dead: Run | null }> {
    for (let at = 0; at < len;) {
      let to = id && plus(id, at);
      let left = len - at;
      let span = 1;
      let dead: Run | null = null;
      while (to) {
        work?.spend(1);
        const found = this.index.find(to);
        if (!found) {
          const item = this.itemAt(to);
          if (item) left = Math.min(left, item.id.clock + item.length - to.clock);
          if (!item || item.deleted || !this.isLive(item.parent)) to = null;
          break;
        }
        const { run, offset } = found;
        left = Math.min(left, run.len - offset);
        if (!run.live) dead = run;
        if (run.owner === owner) {
          if (!run.live) to = null;
          break;
        }
        to = run.link && plus(run.link, offset);
        if (run.span > 1 && !owner) {
          span = run.span;
          break;
        }
      }
      if (to && span > 1) for (const part of this.trace(to, span, null, work)) yield { ...part, at };
      else yield { at, len: left, id: to, dead: to ? null : dead };
      at += left;
    }
  }

  /** Cuts `run`, which is in the index, before its unit `offset`; returns the second part. */
  private split(run: Run, offset: number): Run {
    const rest = new Run(run.owner, run.client, run.clock + offset, run.len - offset, run.level, run.what, run.live, run.text?.slice(offset) ?? null, run.mark, run.block, run.author);
    [rest.known, rest.frame, rest.moved] = [run.known, run.frame, run.moved];
    if (run.link) rest.link = plus(run.link, offset);
    run.len = offset;
    run.text = run.text?.slice(0, offset) ?? null;
    insertRun(run.owner!, rest, run);
    this.index.add([rest]);
    this.addBytes(run.owner!, RUN_BYTES);
    return rest;
  }

  /** The runs of exactly the units from `from` to `to`. */
  private cut(client: number, from: number, to: number): Run[] {
    return this.index.within(client, from, to - from).map((run) => {
      const part = run.clock < from ? this.split(run, from - run.clock) : run;
      if (part.clock + part.len > to) this.split(part, to - part.clock);
      return part;
    });
  }

  // --- Memory ---

  private remember(roots: Block[]): void {
    const runs: Run[] = [];
    for (const root of roots) {
      let bytes = 0;
      for (const block of blocksOf(root)) {
        bytes += BLOCK_BYTES + (block.path.length + JSON.stringify([...block.attrs]).length) * 2;
        this.blocks.set(keyOf(block.id), block);
        for (const run of runsOf(block)) {
          runs.push(run);
          bytes += sizeOf(run);
        }
      }
      this.roots.set(root, bytes);
      this.rootBytes += bytes;
    }
    if (runs.length > 0) this.index.add(runs);
  }

  private addBytes(block: Block, bytes: number): void {
    let root = block;
    while (root.parent) root = root.parent;
    // One that isn't kept, or not any more, doesn't count.
    if (!this.roots.has(root)) return;
    this.roots.set(root, this.roots.get(root)! + bytes);
    this.rootBytes += bytes;
  }

  /** Drops the oldest copies past the limit. */
  private evict(): void {
    let { bytes } = this;
    if (bytes <= REMEMBERED_BYTES) return;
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
    for (const root of roots) {
      this.rootBytes -= this.roots.get(root) ?? 0;
      this.roots.delete(root);
      for (const block of blocksOf(root)) {
        this.blocks.delete(keyOf(block.id));
        for (const run of runsOf(block)) runs.add(run);
      }
    }
    this.index.remove(runs);
  }

  // --- What arrives for a replaced block ---

  /** Adds what the frame brought for copied elements to their copies, each struct after the one it was typed behind. */
  private takeIn(work: Work): void {
    const { frame } = work;
    const news = new Map<number, Array<Range & { item: Y.Item; user: string | null; done: boolean }>>();
    for (const { item, user } of frame.structs) {
      const { client, clock } = item.id;
      const end = clock + item.length;
      if (end <= frame.clocks.get(client)! || end > Y.getState(this.doc.store, client)) continue;
      news.set(client, news.get(client) ?? []);
      news.get(client)!.push({ clock, len: item.length, item, user, done: false });
    }
    for (const list of news.values()) list.sort((a, b) => a.clock - b.clock);
    const isWaiting = (id: Id | null) => {
      const list = id && news.get(id.client);
      const entry = list ? list[placeOf(list, id.clock)] : undefined;
      return entry !== undefined && entry.clock <= id!.clock && !entry.done;
    };
    let left = [...news].sort(([a], [b]) => a - b).flatMap(([, list]) => list);
    for (let count = Infinity; left.length < count;) {
      count = left.length;
      left = left.filter((entry) => {
        work.spend(1);
        const { item } = entry;
        if (isWaiting(item.origin) || (!item.origin && (isWaiting(item.rightOrigin) || isWaiting(item.parent instanceof Y.ID ? item.parent : null)))) return true;
        this.takeInOne(work, item, entry.user);
        entry.done = true;
        return false;
      });
    }
    for (const run of [...work.arrived]) {
      for (const [from, to] of [...overlap(frame.deletes, run.client, run.clock, run.len)]) for (const part of this.cut(run.client, from, to)) part.live = false;
    }
  }

  private takeInOne(work: Work, item: Y.Item, user: string | null): void {
    const { client } = item.id;
    const skip = Math.max(0, work.frame.clocks.get(client)! - item.id.clock);
    const clock = item.id.clock + skip;
    const len = item.length - skip;
    const parentId = item.parent instanceof Y.ID ? item.parent : null;
    if (item.parentSub !== null) {
      const parent = parentId && work.newBlocks.get(keyOf(parentId));
      if (parent && item.content instanceof Y.ContentAny) {
        parent.attrs.set(item.parentSub, item.content.arr[0]);
        this.addBytes(parent, JSON.stringify(item.content.arr[0] ?? null).length * 2);
      }
      return;
    }
    const origin: Id | null = skip > 0 ? { client, clock: clock - 1 } : item.origin;
    const before = origin && this.index.find(origin);
    const behind = before ? null : item.rightOrigin && this.index.find(item.rightOrigin);
    let owner: Block | null = null;
    let level: 0 | 1 = 0;
    let prev: Run | null = null;
    if (before) {
      ({ owner, level } = before.run);
      prev = before.run;
      if (before.offset + 1 < prev.len) this.split(prev, before.offset + 1);
      // Behind a whole Y.XmlText: behind what is in it.
      if (prev.what === 'xtext') while (prev.next?.level === 1) { work.spend(1); prev = prev.next; }
    } else if (behind) {
      ({ owner, level } = behind.run);
      if (behind.offset > 0) this.split(behind.run, behind.offset);
      prev = behind.offset > 0 ? behind.run : behind.run.prev;
    } else if (parentId && !origin && !item.rightOrigin) {
      owner = this.blocks.get(keyOf(parentId)) ?? null;
      if (!owner) {
        prev = this.index.find(parentId)?.run ?? null;
        if (prev?.what !== 'xtext') return;
        [owner, level] = [prev.owner, 1];
      }
    }
    // Something of its own that lives next to copied units is no part of the copy.
    const own = owner && this.itemAt({ client, clock });
    if (!owner || (own && !own.deleted && this.isLive(own.parent))) return;
    const { content } = item;
    const author = user === null ? null : { user, client };
    let run: Run;
    if (content instanceof Y.ContentString) run = new Run(owner, client, clock, len, level, 'text', true, content.str.slice(skip), null, null, author);
    else if (content instanceof Y.ContentFormat) run = new Run(owner, client, clock, len, level, 'mark', true, null, [String(content.key), content.value]);
    else if (content instanceof Y.ContentType && content.type instanceof Y.XmlText) run = new Run(owner, client, clock, 1, 0, 'xtext', true);
    else if (content instanceof Y.ContentType && content.type instanceof Y.XmlElement) {
      const block = new Block({ client, clock }, content.type.nodeName, owner, `${owner.path}>${content.type.nodeName}`);
      work.newBlocks.set(keyOf(block.id), block);
      // Nothing comes for a mention or line break later.
      if (block.kind !== 'inline') this.blocks.set(keyOf(block.id), block);
      run = new Run(owner, client, clock, 1, 0, 'child', true, null, null, block, author);
    } else run = new Run(owner, client, clock, len, level, level ? 'text' : 'child', false);
    run.frame = this.frames;
    insertRun(owner, run, prev);
    this.index.add([run]);
    work.arrived.push(run);
    this.addBytes(owner, sizeOf(run) + (run.block ? BLOCK_BYTES + run.block.path.length * 2 : 0));
  }

  /** Deletes from the new blocks what the frame deleted from the old ones, for a sender who still had those. */
  private passOnDeletions(work: Work): void {
    const { deletes, sender } = work.frame;
    const stillHasIt = (block: Block): boolean => !holds(deletes, block.idItem ?? block.id) && !holds(deletes, block.id) && (!block.parent || stillHasIt(block.parent));
    for (const [client, ranges] of deletes) {
      for (const { clock, len } of ranges) {
        for (const run of this.index.within(client, clock, len)) {
          work.spend(1);
          if (!run.live || work.isFresh(run) || !isContent(run)) continue;
          const isHad = stillHasIt(run.owner!);
          if (!isHad && sender.whole) continue;
          for (const part of this.cut(client, Math.max(clock, run.clock), Math.min(clock + len, run.clock + run.len))) {
            if (isHad) part.live = false;
            for (const { id, len: count } of [...this.trace(part, part.len, null, work)]) {
              // The block went too, or is another one: text that had only been moved into the new one is where its page has put it.
              if (id && (isHad || part.moved)) this.planDelete(work, id, count);
            }
          }
        }
      }
    }
  }

  private planDelete(work: Work, id: Id, len: number): void {
    work.deletes.push({ ...id, len });
    work.bytes += 40;
    this.spendOn(work, this.itemAt(id)!.parent as Parent);
  }

  /** Finding a place in `type` means walking its items, and those that are written before. */
  private spendOn(work: Work, type: { _start: Y.Item | null }): void {
    let count = 1 + work.items;
    for (let item = type._start; item && count < work.steps; item = item.right) count += 1;
    work.spend(count);
  }

  /** Plans to put what arrived for replaced blocks into the blocks that took their place. */
  private placeArrived(work: Work): void {
    if (work.arrived.length === 0) return;
    // A block that its page took away, joined or cut and pasted, is still there: its text isn't put where that went too.
    const { made, frame: { sender, deletes } } = work;
    const there = new Set<string>();
    if (!sender.whole && deletes.size > 0) {
      work.spend(this.blocks.size);
      for (const block of this.blocks.values()) {
        if (block.kind !== 'text' || !block.next || made.has(block.blockId ?? '') || work.settled.has(block) || !holds(deletes, block.id) || !this.holderOf(block)) continue;
        there.add(this.textOf(work, this.knownRuns(work, block)).text);
      }
    }
    for (const owner of new Set(work.arrived.map((run) => run.owner!))) {
      if (work.newBlocks.has(keyOf(owner.id)) || (owner.idItem && holds(deletes, owner.idItem))) continue;
      const isNew = (run: Run) => work.isFresh(run) && run.live && !run.link && !(run.text && run.text.length > 1 && there.has(run.text));
      if (owner.kind === 'box') for (const run of runsOf(owner)) if (run.block && isNew(run)) this.planChild(work, run);
      const to = owner.kind === 'text' ? this.holderOf(owner) : null;
      if (to) this.planMoves(work, owner, to, isNew);
    }
  }

  // --- Replacements ---

  private newBlocks(work: Work): Map<string, Y.XmlElement | null> {
    const blocks = new Map<string, Y.XmlElement | null>();
    for (const { item: { id, content } } of work.frame.structs) {
      work.spend(1);
      if (!(content instanceof Y.ContentAny) || id.clock < work.frame.clocks.get(id.client)!) continue;
      const item = this.itemAt(id);
      const element: unknown = item && !item.deleted && item.parentSub === 'id' ? item.parent : null;
      const blockId: unknown = content.arr[0];
      if (!(element instanceof Y.XmlElement) || kindOf(element.nodeName) !== 'text' || !this.isLive(element) || typeof blockId !== 'string' || blockId === '') continue;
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

  /** What `type`, a text block or a text in one, holds. Without `work`, while writing, nothing is counted and all signs are one. */
  private contentOf(type: Y.XmlElement | Y.XmlText, work?: Work): Content {
    const texts: string[] = [];
    const content: Content = { text: '', parts: [] };
    let at = 0;
    const visit = (start: Y.Item | null) => {
      for (let item = start; item; item = item.right) {
        work?.spend(1);
        if (item.deleted || !item.countable) continue;
        if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText) {
          visit(item.content.type._start);
          continue;
        }
        const child = elementIn(item);
        // Nothing copied has the last sign.
        const text = item.content instanceof Y.ContentString ? item.content.str
          : child && work ? this.signOf(work, child.nodeName, Object.entries(child.getAttributes())) : '\uf8ff'.repeat(item.length);
        texts.push(text);
        content.parts.push({ at, len: text.length, id: item.id, first: item.rightOrigin === null });
        at += text.length;
      }
    };
    visit(type._start);
    content.text = texts.join('');
    return content;
  }

  /** What `runs` hold; `blind` when the text of one isn't known. */
  private textOf(work: Work | null, runs: Iterable<Run>): { text: string; parts: Array<Part & { run: Run }>; blind: boolean } {
    const texts: string[] = [];
    const parts: Array<Part & { run: Run }> = [];
    let [at, blind] = [0, false];
    for (const run of runs) {
      work?.spend(1);
      if (run.what === 'mark' || run.what === 'xtext') continue;
      if (!isContent(run)) {
        blind = true;
        continue;
      }
      parts.push({ at, len: run.len, run });
      texts.push(run.text ?? (work ? this.signOf(work, run.block!.name, run.block!.attrs) : '\uf8ff'));
      at += run.len;
    }
    return { text: texts.join(''), parts, blind };
  }

  /** Cuts the runs of `block` so that each is wholly deleted by the frame or wholly not; returns those that are. */
  private knownRuns(work: Work, block: Block): Run[] {
    const known: Run[] = [];
    for (let run = block.first; run; run = run.next) {
      work.spend(1);
      const [part] = overlap(work.frame.deletes, run.client, run.clock, run.len);
      if (!part) continue;
      if (part[0] > run.clock) {
        this.split(run, part[0] - run.clock);
        continue;
      }
      if (part[1] < run.clock + run.len) this.split(run, part[1] - run.clock);
      known.push(run);
    }
    return known;
  }

  /** `element` replaces `old`: plans to put into it what its sender didn't know. */
  private settle(work: Work, element: Y.XmlElement, old: Block): void {
    const { frame } = work;
    const by: Author = { user: frame.sender.user, client: element._item!.id.client };
    const known = this.knownRuns(work, old).filter((run) => run.live || !frame.sender.whole);
    for (const run of known) run.known = true;
    const version = frame.sender.whole ? null : this.versionBefore(frame, element, old, by);
    if (version && this.takeBack(work, version, old, element, by)) work.undone.add(old);
    else this.merge(work, known, old, element);
    [old.next, old.by] = [element._item!.id, by];
    work.settled.add(old);
  }

  /** Links `known`, what the sender of `element` had of `old`, to what it became there; the rest of `old` moves. */
  private merge(work: Work, known: Run[], old: Block, element: Y.XmlElement): void {
    const now = this.contentOf(element, work);
    const all = this.textOf(work, known);
    // What its sender went on to type in the same update came after the copy was made.
    const first = now.parts.filter((part) => part.first);
    const copied = all.blind ? null : all.text === now.text ? now.parts : all.text === first.map(({ at, len }) => now.text.slice(at, at + len)).join('') ? first : null;
    // Without a plain copy only what the sender surely had says where things are.
    const isTheirs = (run: Run) => run.live || work.isFresh(run);
    const had = copied ? all : this.textOf(work, known.filter(isTheirs));
    let end = 0;
    const same = copied ? copied.map(({ at, len }) => ({ at: (end += len) - len, len, to: at })) : align(had.text, now.text);
    for (const { at, len, run } of had.parts) {
      const id: Id = { client: run.client, clock: run.clock };
      const isDeleted = !isTheirs(run);
      for (const [match, from, to] of partsWithin(same, at, len)) {
        for (const [there, start, stop] of partsWithin(now.parts, match.to + from - match.at, to - from)) {
          const target = plus(there.id, start - there.at);
          if (isDeleted) this.planDelete(work, target, stop - start);
          else this.link(plus(id, start - match.to + match.at - at), stop - start, target);
        }
      }
    }
    this.planMoves(work, old, element, (run) => run.live && !run.known && !run.link);
  }

  private link(id: Id, len: number, to: Id): void {
    for (const run of this.cut(id.client, id.clock, id.clock + len)) {
      run.link = plus(to, run.clock - id.clock);
      run.known = true;
    }
  }

  /** Links `len` units from `id` to those of `content` from `at` on. */
  private linkTo(id: Id, content: Content, at: number, len: number): void {
    for (const [part, start, end] of partsWithin(content.parts, at, len)) this.link(plus(id, start - at), end - start, plus(part.id, start - part.at));
  }

  // --- Undo ---

  /**
   * The earlier version that `element` brings back in its old place, when `by` had replaced it by one of another kind or
   * in other containers, and `old` is what it became.
   */
  private versionBefore(frame: Frame, element: Y.XmlElement, old: Block, by: Author): Block | null {
    let root = element._item!;
    // With the containers that came with it.
    for (let up = parentItem(root); up && up.id.clock >= (frame.clocks.get(up.id.client) ?? Infinity); up = parentItem(up)) root = up;
    const place = root.rightOrigin && this.blocks.get(keyOf(root.rightOrigin));
    const version = place && [...blocksOf(place)].find((block) => block.kind === 'text' && block.blockId === old.blockId);
    if (!version || version.path !== pathOf(element) || version.path === old.path || !isSame(version.by, by)) return null;
    let now: Block | undefined = version;
    for (let hops = 0; now && now !== old && hops < 1_000; hops += 1) now = now.next ? this.blocks.get(keyOf(now.next)) : undefined;
    return now === old ? version : null;
  }

  /** Plans an undo that brings `version` back in `element`: what others typed since then stays, what they deleted goes. False when it is none. */
  private takeBack(work: Work, version: Block, old: Block, element: Y.XmlElement, by: Author): boolean {
    const had = this.textOf(work, [...runsOf(version)].filter((run) => run.known));
    const now = this.contentOf(element, work);
    if (had.blind || had.text !== now.text) return false;
    for (const { at, len, run } of had.parts) {
      for (const part of [...this.trace(run, len, old, work)]) {
        if (part.id) this.linkTo(part.id, now, at + part.at, part.len);
        else if (part.dead?.author && part.dead.author.user !== by.user) {
          for (const [there, start, end] of partsWithin(now.parts, at + part.at, part.len)) this.planDelete(work, plus(there.id, start - there.at), end - start);
        }
      }
    }
    this.planMoves(work, old, element, (run) => run.live && !run.link && (!run.known || (run.author !== null && !isSame(run.author, by))));
    return true;
  }

  // --- Joined blocks ---

  /** The only deleted block stood right behind `element`, which got exactly its text, as the sender knew it, at its end. */
  private join(work: Work, old: Block, element: Y.XmlElement): void {
    const { clocks, sender } = work.frame;
    if (sender.whole || !this.isLive(element)) return;
    const known = this.knownRuns(work, old);
    const had = this.textOf(work, known);
    const now = this.contentOf(element, work);
    const isNew = ({ id }: { id: Id }) => id.clock >= (clocks.get(id.client) ?? Infinity);
    const first = now.parts.findIndex(isNew);
    const from = now.parts[first]?.at ?? 0;
    if (had.blind || first < 0 || !now.parts.slice(first).every(isNew) || had.text !== now.text.slice(from)) return;
    for (const run of known) run.known = true;
    for (const { at, len, run } of had.parts) if (run.live) this.linkTo(run, now, from + at, len);
    this.planMoves(work, old, element, (run) => run.live && !run.known);
    old.next = element._item!.id;
    work.settled.add(old);
  }

  // --- New children of replaced lists, quotes and other containers ---

  /** Plans to keep the children of a replaced container that its sender didn't know, and after an undo those others added. */
  private keepChildren(work: Work, root: Block): void {
    const { deletes } = work.frame;
    const blocks = [...blocksOf(root)];
    const undone = blocks.find((block) => work.undone.has(block)) ?? null;
    for (const box of blocks) {
      if (box.kind !== 'box' || (box.parent && !holds(deletes, box.id))) continue;
      for (const run of runsOf(box)) {
        work.spend(1);
        if (!run.live || !run.block) continue;
        const isOthers = undone !== null && run.author !== null && !isSame(run.author, undone.by) && ![...blocksOf(run.block)].some((block) => work.settled.has(block));
        if (isOthers || !holds(deletes, run)) this.planChild(work, run);
      }
    }
  }

  private planChild(work: Work, run: Run): void {
    if (run.block!.kind === 'inline') return;
    work.children.push(run);
    if (!work.present) {
      work.present = new Set(work.made.keys());
      work.spend(this.blocks.size);
      for (const block of this.blocks.values()) {
        if (block.kind === 'text' && block.blockId !== null && block.next && this.holderOf(block)?.getAttribute('id') === block.blockId) work.present.add(block.blockId);
      }
    }
    let count = 0;
    for (const block of blocksOf(run.block!)) {
      work.bytes += STRUCT_BYTES * (2 + block.attrs.size) + JSON.stringify([...block.attrs]).length * 3;
      let marks: Marks = {};
      for (const one of runsOf(block)) {
        count += 1;
        if (one.what === 'mark') marks = { ...marks, [one.mark![0]]: one.mark![1] };
        if (one.live) work.bytes += this.bytesOf(one, marks);
      }
    }
    // Building it, and linking what was built.
    work.spend(count * 5);
    work.items += count;
    for (const sibling of runsOf(run.owner!)) work.spend(sibling.block ? 2 : 1);
    this.spendOn(work, this.fragment);
  }

  // --- Writing ---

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
    let size: { items: number; longest: number; bytes: number } | null = null;
    for (const run of runsOf(owner)) {
      work.spend(1);
      count += 1;
      if (run.what === 'xtext') marks = {};
      if (run.what === 'mark' && run.live) marks = withMark(marks, run.mark!);
      if (!isContent(run)) continue;
      if (!which(run)) {
        if (run.live) move = null;
        continue;
      }
      if (move && !run.block && !move.runs[0]!.block && move.runs[0]!.level === run.level && sameMarks(move.marks, marks)) move.runs.push(run);
      else work.moves.push(move = { runs: [run], marks: run.level ? marks : {}, to });
      work.bytes += this.bytesOf(run, move.runs.length > 1 ? {} : marks) + 40;
      if (move.runs.length > 1) continue;
      // Walking to its place takes a few items a step. A mention in the middle of a text reads that twice, and writes the end of it again.
      size ??= this.sizeOf(work, to);
      work.items += 2 + 2 * Object.keys(marks).length;
      work.spend(count + Math.ceil((size.items + work.items) / 2) + (run.block ? 2 * size.longest : 0));
      if (run.block) work.bytes += size.bytes;
    }
  }

  /** How many items are in `block`, and in its longest text, and what writing its texts again takes. */
  private sizeOf(work: Work, block: Y.XmlElement): { items: number; longest: number; bytes: number } {
    const size = { items: 0, longest: 0, bytes: 0 };
    const visit = (start: Y.Item | null) => {
      const before = size.items;
      for (let item = start; item; item = item.right) {
        work.spend(1);
        size.items += 1;
        if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText) size.longest = Math.max(size.longest, visit(item.content.type._start));
        else if (!item.deleted) size.bytes += STRUCT_BYTES + item.length * 3 + (item.content instanceof Y.ContentFormat ? JSON.stringify(item.content.value ?? null).length * 3 : 0);
      }
      return size.items - before;
    };
    visit(block._start);
    return size;
  }

  /** Adds first and deletes last, so that an error on the way leaves nothing out that the document had. */
  private write(work: Work): void {
    for (const move of work.moves) if (this.isLive(move.to)) this.move(work, move);
    for (const run of work.children) this.placeChild(work, run);
    const author = { user: work.frame.sender.user, client: 0 };
    // Where it is by now: a mention may have cut its text in two.
    for (const range of work.deletes) for (const { id, len } of [...this.trace(range, range.len, null)]) if (id) this.deleteLive(id, len, author);
  }

  private deleteLive(id: Id, len: number, author: Author): void {
    for (let clock = id.clock; clock < id.clock + len;) {
      const item = this.itemAt({ client: id.client, clock });
      if (!item) return;
      const offset = clock - item.id.clock;
      const count = Math.min(item.length - offset, id.clock + len - clock);
      const { parent } = item;
      if (!item.deleted && this.isLive(parent)) {
        if (item.content instanceof Y.ContentString) this.noteDeleted([new Run(null, id.client, clock, count, 0, 'text', false, item.content.str.slice(offset, offset + count), null, null, author)]);
        parent.delete(lengthBefore(item) + offset, count);
      }
      clock += count;
    }
  }

  /** The place in `block` next to the nearest unit before (or behind) `run` that is there. */
  private placeBeside(run: Run, block: Y.XmlElement, behind: boolean): Place | null {
    for (let one = behind ? run.prev : run.next; one; one = behind ? one.prev : one.next) {
      if (!one.link || !isContent(one)) continue;
      const parts = [...this.trace(plus(one, behind ? one.len - 1 : 0), 1, null)];
      const part = behind ? parts.at(-1)! : parts[0]!;
      const item = part.id && this.itemAt(part.id);
      if (!item) continue;
      const { parent } = item;
      const index = lengthBefore(item) + part.id!.clock - item.id.clock + (behind ? part.len : 0);
      if (parent === block) return { parent: block, index };
      if (parent instanceof Y.XmlText && parent.parent === block) return { text: parent, index };
    }
    return null;
  }

  /** Writes `runs` into `to`, next to what their neighbours became, or at the end, and links them. */
  private move(work: Work, { runs, marks, to }: Move): void {
    const [first] = runs as [Run];
    const place = this.placeBeside(first, to, true) ?? this.placeBeside(runs.at(-1)!, to, false) ?? { parent: to, index: to.length };
    const start = Y.getState(this.doc.store, this.doc.clientID);
    let id = first.block ? this.insertInline(work, place, to, first) : this.insertText(place, to, runs.map((run) => run.text).join(''), marks);
    if (!id) return;
    if (first.block) this.noteAuthor(this.doc.clientID, start, Y.getState(this.doc.store, this.doc.clientID) - start, first.author);
    for (const run of runs) {
      [run.link, run.moved] = [id, true];
      if (!run.block) this.noteAuthor(id.client, id.clock, run.len, run.author);
      id = plus(id, run.len);
      work.done.texts.push({ element: to, user: run.author?.user ?? null });
    }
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
    // Yjs may have joined it to what was written before it.
    return { client, clock: Math.max(clock, item.id.clock) };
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
      run.span = text.length;
      return this.insertText(place, block, text, {});
    }
    const element = elementOf(copied);
    if ('parent' in place) block.insert(place.index, [element]);
    else {
      const { text, index } = place;
      const at = lengthBefore(text._item!);
      const rest = index > 0 && index < text.length ? textFrom(text, index) : null;
      if (!rest) block.insert(index === 0 ? at : at + 1, [element]);
      else {
        // What is behind it goes into a Y.XmlText of its own, as the editor does it.
        const made = new Y.XmlText();
        made.applyDelta(rest);
        block.insert(at + 1, [element, made]);
        this.linkRest(text, index, made);
        text.delete(index, text.length - index);
      }
    }
    work.done.mentions.push({ from: copied.element, to: element, user: run.author?.user ?? null });
    return element._item!.id;
  }

  /** Remembers that what `text` holds from `index` on is in `made` now. */
  private linkRest(text: Y.XmlText, index: number, made: Y.XmlText): void {
    const { parts } = this.contentOf(made);
    const block = new Block({ client: -1, clock: this.frames }, 'paragraph', null, '');
    block.attrs.set('from', keyOf(made._item!.id));
    for (const [part, start, end] of partsWithin(this.contentOf(text).parts, index, text.length - index)) {
      for (const [there, from, to] of partsWithin(parts, start - index, end - start)) {
        const run = new Run(block, part.id.client, part.id.clock + from + index - part.at, to - from, 1, 'text', true);
        run.link = plus(there.id, from - there.at);
        insertRun(block, run, block.last);
        for (const { clock, len, author } of this.authorsWithin(run.client, run.clock, run.len)) this.noteAuthor(run.link.client, run.link.clock + clock - run.clock, len, author);
      }
    }
    this.remember([block]);
  }

  /** Whether the schema lets `parent` hold its children with `names` put in at `index`. */
  private fits(parent: Parent, index: number, names: string[]): boolean {
    const schema = getDocumentSchema();
    const type = parent instanceof Y.XmlElement ? schema.nodes[parent.nodeName] : schema.topNodeType;
    const children = parent.toArray().map((one) => (one instanceof Y.XmlElement ? one.nodeName : 'text'));
    children.splice(index, 0, ...names);
    let match: NonNullable<typeof type>['contentMatch'] | null = type?.contentMatch ?? null;
    for (const name of children) match = match && schema.nodes[name] ? match.matchType(schema.nodes[name]!) : null;
    return match?.validEnd ?? false;
  }

  /** Puts a copied child of a container next to what its neighbours became. */
  private placeChild(work: Work, run: Run): void {
    for (const behind of [true, false]) {
      for (let one = behind ? run.prev : run.next; one; one = behind ? one.prev : one.next) {
        const next = one.block && this.counterpart(one.block);
        if (next && this.insertChild(work, run, next, behind)) return;
      }
    }
  }

  /** The element that `block` of a container became, by itself or by the text blocks in it. */
  private counterpart(block: Block): Y.XmlElement | null {
    const own = this.holderOf(block);
    if (own) return own;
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
    const isElsewhere = (block: Block) => block.next !== null || (block.blockId !== null && work.present!.has(block.blockId));
    for (let beside: unknown = next; beside instanceof Y.XmlElement; beside = beside.parent) {
      const parent = beside.parent as Parent;
      const index = lengthBefore(beside._item!) + (behind ? 1 : 0);
      const { nodeName } = beside;
      const shapes: Array<() => Built[]> = [
        () => build(child, isElsewhere, ITEMS.has(child.name) && ITEMS.has(nodeName) ? nodeName : child.name),
        // Where its container isn't allowed, what is in it.
        () => (child.kind === 'box' ? [...runsOf(child)].flatMap((one) => (one.live && one.block ? build(one.block, isElsewhere) : [])) : []),
      ];
      for (const shape of shapes) {
        const made = shape();
        if (made.length === 0 || !this.fits(parent, index, made.map((one) => one.element.nodeName))) continue;
        const { clientID: client } = this.doc;
        const clock = Y.getState(this.doc.store, client);
        parent.insert(index, made.map((one) => one.element));
        this.noteAuthor(client, clock, Y.getState(this.doc.store, client) - clock, run.author);
        for (const one of made) this.linkBuilt(work, one, run.author?.user ?? null);
        child.next ??= made[0]!.element._item!.id;
        return true;
      }
    }
    return false;
  }

  /** Links a copied element, now in the document, to it, all the way down. */
  private linkBuilt(work: Work, { block, element, children }: Built, user: string | null): void {
    block.next = element._item!.id;
    if (block.kind === 'text') {
      const runs = [...runsOf(block)].filter((run) => run.live && isContent(run));
      const content = this.contentOf(element);
      for (const { at, len, run } of this.textOf(null, runs).parts) this.linkTo(run, content, at, len);
      const inline = element.toArray().filter((one): one is Y.XmlElement => one instanceof Y.XmlElement);
      for (const run of runs) if (run.block) work.done.mentions.push({ from: run.block.element, to: inline.shift()!, user: run.author?.user ?? user });
      work.done.texts.push({ element, user });
    }
    for (const child of children) this.linkBuilt(work, child, user);
  }
}

const sizeOf = (run: Run) => RUN_BYTES + (run.text?.length ?? 0) * 2 + (run.mark ? JSON.stringify(run.mark).length * 2 : 0) + (run.block?.kind === 'inline' ? BLOCK_BYTES + JSON.stringify([...run.block.attrs]).length * 2 : 0);
const sameMarks = (a: Marks, b: Marks) => a === b || JSON.stringify(a) === JSON.stringify(b);
const parentItem = (item: Y.Item): Y.Item | null => (item.parent as Y.AbstractType<unknown>)._item;

function withMark(marks: Marks, [key, value]: readonly [string, unknown]): Marks {
  const { [key]: _, ...others } = marks;
  return value === null ? others : { ...others, [key]: value };
}

function elementIn(item: Y.Item): Y.XmlElement | null {
  return item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement ? item.content.type : null;
}

function inlineOf(item: Y.Item): Y.XmlElement | null {
  const element = elementIn(item);
  return element && kindOf(element.nodeName) === 'inline' ? element : null;
}

/** The names of what `element` stands in, and its own. */
function pathOf(element: Y.XmlElement): string {
  const names: string[] = [];
  for (let up: unknown = element; up instanceof Y.XmlElement; up = up.parent) names.push(up.nodeName);
  return names.reverse().join('>');
}

/** Whether `element`, or a block in it, has one of `ids`. */
function hasId(element: Y.XmlElement, ids: ReadonlySet<unknown>): boolean {
  const kind = kindOf(element.nodeName);
  if (kind === 'text') return ids.has(element.getAttribute('id'));
  return kind === 'box' && element.toArray().some((child) => child instanceof Y.XmlElement && hasId(child, ids));
}

function copyInline(element: Y.XmlElement, id: Id, parent: Block | null): Block {
  const block = new Block(id, element.nodeName, parent, '', element);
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
      if (run.what === 'mark') marks = withMark(marks, run.mark!);
      else if (run.what === 'text' && run.text) delta.push({ insert: run.text, attributes: marks });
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

/** The parts that `a` and `b` begin and end with: `at` in `a` and `to` in `b`. */
function align(a: string, b: string): Array<Part & { to: number }> {
  let start = 0;
  let [endA, endB] = [a.length, b.length];
  while (start < endA && start < endB && a.charCodeAt(start) === b.charCodeAt(start)) start += 1;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA -= 1;
    endB -= 1;
  }
  return [{ at: 0, len: start, to: 0 }, { at: endA, len: a.length - endA, to: endB }].filter(({ len }) => len > 0);
}
