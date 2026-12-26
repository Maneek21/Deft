// Random work on one document in which people change the kind of blocks that others are typing in
// (ui-tests/shared-block-kinds-mounted.test.ts runs it). Every letter is used once in a trial, so the letters
// themselves say what was lost, doubled or put in the wrong place; spaces and full stops aren't followed. The server side is the API's own repair
// (apps/api/src/collab/replaced-blocks.ts), or none, to compare.
import type { JSONContent } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { ReplacedBlocks } from '../../../api/src/collab/replaced-blocks';
import { yDocToJson } from '../../../../packages/doc-schema/src/convert';
import { repairSeed } from './random-int';
import { openShared, paragraph, type Person, type Repairing } from './shared-editing';

/** The API's server with the repair turned off. */
export const plain = (): Repairing => ({ receive: (_update, _user, apply) => apply() });

/** Runs `work`, in which the write number `at` fails. */
function withError<T>(at: number, work: () => T): T {
  const methods = [[Y.XmlText, 'insert'], [Y.XmlText, 'applyDelta'], [Y.XmlText, 'delete'], [Y.XmlFragment, 'insert'], [Y.XmlFragment, 'delete']] as const;
  const kept = methods.map(([type, name]) => [type.prototype as unknown as Record<string, unknown>, name, (type.prototype as unknown as Record<string, unknown>)[name]] as const);
  let count = 0;
  for (const [prototype, name, method] of kept) {
    prototype[name] = function (this: unknown, ...args: unknown[]) {
      count += 1;
      if (count === at) throw new Error('This write fails.');
      return (method as (...all: unknown[]) => unknown).apply(this, args);
    };
  }
  try { return work(); } finally { for (const [prototype, name, method] of kept) prototype[name] = method; }
}

/** What says which write of a repair fails, and hears the text of the document before and after it. */
export type Failing = { at(): number; repaired(before: string, after: string, failed: boolean): void };

/** The API's repair around each update, as apps/api/src/collab/server.ts runs it. */
export function repairing(server: Y.Doc, failing: Failing | null = null): Repairing & { restart(): void; stop(): void } {
  let blocks = new ReplacedBlocks(server, server.getXmlFragment('default'));
  let isOff = false;
  return {
    /** From here on nothing is repaired. */
    stop() { isOff = true; },
    /** The server forgets everything but the document. */
    restart() { blocks = new ReplacedBlocks(server, server.getXmlFragment('default')); },
    receive(update, user, apply, whole) {
      if (isOff) {
        apply();
        return;
      }
      const frame = blocks.before(Y.decodeUpdate(update), { user, whole });
      apply();
      if (failing) {
        const before = JSON.stringify(yDocToJson(server));
        const done = withError(failing.at(), () => blocks.after(frame, 'repair'));
        failing.repaired(before, JSON.stringify(yDocToJson(server)), Boolean(done?.error));
        return;
      }
      const error = blocks.after(frame, 'repair')?.error;
      if (error) throw error;
    },
  };
}

/** `inline`: with mentions and line breaks anywhere in a text, where the editor writes what stands behind them anew. `keys`: kinds changed by what is typed at the start of a block. */
export type Group = 'two' | 'three' | 'undo' | 'everyone' | 'formatted' | 'restart' | 'inline' | 'keys';
export const GROUPS: readonly Group[] = ['two', 'three', 'undo', 'everyone', 'formatted', 'restart', 'inline', 'keys'];

/** `tag`: a mention is missing. In the middle of a text the repair leaves it out, as the document does without it. */
type Problem = 'dropped' | 'lost' | 'tag' | 'doubled' | 'returned' | 'order' | 'place' | 'format' | 'twice' | 'apart' | 'broken';
type Problems = Partial<Record<Problem, number>>;
export type Outcome = {
  seed: number; problems: Problems; log?: string;
  /** What people did in each round, and what was wrong when everybody was back. */
  rounds: Array<{ actions: string; problems: Problems }>;
};

/** Numbers below `below`; the same seed always gives the same ones. */
export function random(seed: number) {
  let state = (seed * 2654435761) >>> 0;
  return (below: number) => {
    state = (Math.imul(state ^ (state >>> 15), 2246822519) + 1013904223) >>> 0;
    return Math.floor(((state ^ (state >>> 13)) >>> 0) / 2 ** 32 * below);
  };
}

const item = (type: 'listItem' | 'taskItem', id: string, text: string, ...more: JSONContent[]): JSONContent => ({ type, content: [paragraph(id, text), ...more] });

type Letter = {
  by: string; block: string; word: number; marks: string;
  /** `gone`: somebody deleted it. `either`: an undo or redo of its own typist or deleter decides. */
  fate: 'stays' | 'gone' | 'either';
  /** The letters in its block when it was typed. */
  beside: string[];
  deletedBy: Set<string>;
  /** Who split its block before it. That copies it to a new block, whatever others do to it meanwhile. */
  splitBy: Set<string>;
  joinedBy: Set<string>;
};

export const KINDS = ['heading', 'paragraph', 'bulletList', 'orderedList', 'taskList', 'blockquote', 'codeBlock', 'indent', 'outdent'] as const;
export type KindChange = typeof KINDS[number];

/** Changes the kind of the block `id` as the toolbar, the shortcuts and the slash menu do. */
export function changeKind(person: Person, id: string, kind: KindChange): void {
  person.at(id, 0);
  const { commands, state } = person.editor;
  const inItem = state.selection.$from.node(-1).type.name === 'taskItem' ? 'taskItem' : 'listItem';
  switch (kind) {
    case 'heading': commands.toggleHeading({ level: 2 }); break;
    case 'paragraph': commands.setParagraph(); break;
    case 'bulletList': commands.toggleBulletList(); break;
    case 'orderedList': commands.toggleOrderedList(); break;
    case 'taskList': commands.toggleTaskList(); break;
    case 'blockquote': commands.toggleBlockquote(); break;
    case 'codeBlock': commands.toggleCodeBlock(); break;
    case 'indent': commands.sinkListItem(inItem); break;
    case 'outdent': commands.liftListItem(inItem); break;
  }
}

/** What the editor makes of these when they are typed at the start of a block. */
const KEYS: Partial<Record<KindChange, string>> = { heading: '## ', bulletList: '- ', orderedList: '1. ', taskList: '[ ] ', blockquote: '> ', codeBlock: '``` ' };
function typeKeys(person: Person, id: string, keys: string): void {
  person.at(id, 0);
  for (const key of keys) {
    const { view, state: { selection: { from, to } } } = person.editor;
    if (!view.someProp('handleTextInput', (handle) => handle(view, from, to, key, () => view.state.tr.insertText(key, from, to)))) person.type(key);
  }
}

/** The text blocks of `doc`: their id, and each letter with its marks. */
function textBlocks(doc: Node): Array<{ id: string; kind: string; letters: Array<[string, string]> }> {
  const blocks: Array<{ id: string; kind: string; letters: Array<[string, string]> }> = [];
  doc.descendants((node) => {
    if (!node.isTextblock) return true;
    const letters: Array<[string, string]> = [];
    node.forEach((child) => {
      const marks = child.marks.map((mark) => mark.type.name).sort().join(' ');
      if (child.isText) { for (const letter of child.text!) if (letter !== '\n') letters.push([letter, marks]); }
      // A mention's person is a letter too.
      else if (child.type.name === 'nativeMention') letters.push([String(child.attrs.id), '']);
    });
    blocks.push({ id: String(node.attrs.id), kind: node.type.name, letters });
    return false;
  });
  return blocks;
}

/** From which round on nothing is repaired, and from which on nobody changes a kind or moves a block. */
export type Until = { off?: number; still?: number };

/** One trial. The same seed always does the same. */
export function trial(seed: number, group: Group, repaired: boolean, verbose = false, failing: { count: number } | null = null, { off = Infinity, still = Infinity }: Until = {}): Outcome {
  const below = random(seed);
  const chance = (percent: number) => below(100) < percent;
  let next = 0x4e00;
  let word = 0;
  const letters = new Map<string, Letter>();
  const letterOf = (one: Partial<Letter>): Letter => ({ by: '', block: '', word, marks: '', fate: 'stays', beside: [], deletedBy: new Set(), splitBy: new Set(), joinedBy: new Set(), ...one });
  const fresh = (count: number) => Array.from({ length: count }, () => String.fromCharCode(next++)).join('');
  // Half the trials also use spaces and full stops, which blocks have in common as real text does.
  const common = chance(50);
  const start = () => {
    const text = fresh(3 + below(6));
    word += 1;
    for (const letter of text) letters.set(letter, letterOf({}));
    return common ? `${text.slice(0, 2)} ${text.slice(2)}.` : text;
  };
  const tagged = (): Array<string | JSONContent> => {
    const text = start();
    if (group !== 'inline' || chance(50)) return [text];
    if (chance(40)) return [text.slice(0, 2), { type: 'hardBreak' }, text.slice(2)];
    const id = `u-${next++}`;
    letters.set(id, letterOf({ word: word += 1 }));
    return [text.slice(0, 2), { type: 'nativeMention', attrs: { kind: 'person', id } }, text.slice(2)];
  };
  const content: JSONContent[] = [
    paragraph('a', ...tagged()),
    chance(50) ? { type: 'heading', attrs: { id: 'b', level: 1 }, content: [{ type: 'text', text: start() }] } : paragraph('b', start()),
    chance(60)
      ? { type: chance(50) ? 'bulletList' : 'orderedList', attrs: { id: 'list' }, content: ['c', 'd', 'e'].map((id) => item('listItem', id, start())) }
      : { type: 'taskList', attrs: { id: 'list' }, content: ['c', 'd', 'e'].map((id) => item('taskItem', id, start())) },
    chance(50) ? { type: 'blockquote', attrs: { id: 'quote' }, content: [paragraph('f', start()), paragraph('g', start())] } : { type: 'codeBlock', attrs: { id: 'f' }, content: [{ type: 'text', text: start() }] },
    paragraph('z', start()),
  ];
  const names = ['Ana', 'Ben', 'Cy'].slice(0, group === 'three' || (group !== 'two' && chance(30)) ? 3 : 2);
  repairSeed(1 + below(0xfffff));
  let api: ReturnType<typeof repairing> | null = null;
  const breaks = random(seed + 1);
  /** Letters that nobody deleted and that a repair took out of the document. */
  let dropped = 0;
  const doc = openShared(content, names, {
    clientIds: names.map((_, i) => 0x1000000 + below(0x10000000) * 8 + i),
    ...(repaired ? { repairing: (server: Y.Doc) => (api = repairing(server, failing && {
      at: () => 1 + breaks(6),
      repaired(before, after, failed) {
        if (failed) failing.count += 1;
        for (const [letter, one] of letters) if (one.fate === 'stays' && before.includes(letter) && !after.includes(letter)) dropped += 1;
      },
    })) } : {}),
  });
  const log: string[] = [];
  let problems: Problems = {};
  const rounds: Outcome['rounds'] = [];
  const report = (problem: Problem, what: string) => {
    problems[problem] = (problems[problem] ?? 0) + 1;
    log.push(`!! ${problem}: ${what}`);
  };
  /** Joining and splitting move text to another block, code drops marks and mentions. */
  let moves = false;
  let code = false;
  /** Blocks somebody deleted, not only moved or joined. */
  const deleted = new Set<string>();

  const shown = (person: Person) => new Set(textBlocks(person.editor.state.doc).flatMap((block) => block.letters.map(([letter]) => letter)));
  const act = (person: Person, changer: boolean) => {
    const blocks = textBlocks(person.editor.state.doc).filter((block) => block.id !== 'null');
    const pick = () => blocks[below(blocks.length)]!;
    // Mostly the same few blocks, so that people meet.
    const target = blocks.find((block) => block.id === (['a', 'b', 'c', 'd', 'f', 'z'])[below(chance(50) ? 2 : 6)]) ?? pick();
    let deletes = false;
    const before = shown(person);
    if (below(3) !== 0) yUndoPluginKey.getState(person.editor.state)!.undoManager.stopCapturing();
    const dice = below(100);
    if (group === 'undo' && dice < 30 && changer) {
      const back = chance(65);
      log.push(`${person.mark} ${back ? 'undoes' : 'redoes'}`);
      if (back) person.undo(); else person.redo();
      const after = shown(person);
      for (const [letter, one] of letters) {
        if (before.has(letter) && !after.has(letter) && (one.by === person.mark || one.deletedBy.has(person.mark))) one.fate = 'either';
        if (!before.has(letter) && after.has(letter) && one.fate === 'gone') one.fate = 'either';
      }
    } else if (changer && dice < 60) {
      const what = below(12);
      if (what < 9) {
        const kind = KINDS[group === 'formatted' && what === 6 ? 0 : what]!;
        if (kind === 'codeBlock') code = true;
        log.push(`${person.mark} ${kind} ${target.id}`);
        const keys = group === 'keys' && target.kind === 'paragraph' ? KEYS[kind] : undefined;
        if (rounds.length < still && keys) typeKeys(person, target.id, keys);
        else if (rounds.length < still) changeKind(person, target.id, kind);
      } else if (what === 9) {
        log.push(`${person.mark} joins ${target.id}`);
        moves = true;
        for (const [letter] of target.letters) letters.get(letter)?.joinedBy.add(person.mark);
        person.at(target.id, 0).backspace();
        // Backspace in an empty block, or right behind one, deletes that.
        const left = new Set(textBlocks(person.editor.state.doc).map((block) => block.id));
        for (const block of blocks) if (block.letters.length === 0 && !left.has(block.id)) deleted.add(block.id);
      } else {
        const to = below(person.editor.state.doc.childCount);
        log.push(`${person.mark} moves ${target.id} to ${to}`);
        if (rounds.length < still) person.moveBlock(target.id, to);
      }
    } else if (dice < 72) {
      const at = below(target.letters.length + 1);
      const count = Math.min(at, 1 + below(3));
      let sign = -1;
      if (group === 'inline' && chance(50)) {
        person.at(target.id, 0);
        person.editor.state.selection.$from.parent.forEach((child, offset) => { if (sign < 0 && !child.isText) sign = offset; });
      }
      if (sign >= 0) {
        log.push(`${person.mark} deletes the sign at ${sign} in ${target.id}`);
        deletes = true;
        person.at(target.id, sign, sign + 1).backspace();
      } else if (count > 0) {
        log.push(`${person.mark} deletes ${count} before ${at} in ${target.id}`);
        deletes = true;
        person.at(target.id, at - count, at).backspace();
      }
    } else if (dice < 76) {
      const at = below(target.letters.length + 1);
      log.push(`${person.mark} Enter at ${at} in ${target.id}`);
      moves = true;
      for (const [letter] of target.letters.slice(at)) letters.get(letter)?.splitBy.add(person.mark);
      person.at(target.id, at).enter();
    } else {
      const at = below(target.letters.length + 1);
      const typed = fresh(1 + below(6));
      const text = common ? `${chance(50) ? ' ' : ''}${typed}${chance(30) ? '.' : ''}` : typed;
      word += 1;
      const beside = target.letters.map(([letter]) => letter).filter((letter) => letters.has(letter));
      person.at(target.id, at);
      const marks = group === 'formatted' ? (['', 'bold', 'italic', 'link'])[below(4)]! : '';
      if (group === 'formatted' && target.kind !== 'codeBlock') {
        person.editor.commands.unsetAllMarks();
        if (marks === 'link') person.editor.commands.insertContent({ type: 'text', text, marks: [{ type: 'link', attrs: { href: 'https://example.com/' } }] });
        else if (marks) person.editor.commands.setMark(marks);
      }
      if (marks !== 'link' || target.kind === 'codeBlock') person.type(text);
      log.push(`${person.mark} types ${text} at ${at} in ${target.id} ${marks}`);
      const now = new Map(textBlocks(person.editor.state.doc).flatMap((block) => block.letters));
      const own = { by: person.mark, block: target.id, beside };
      for (const letter of typed) letters.set(letter, letterOf({ ...own, marks: now.get(letter)! }));
      const sign = group === 'inline' && target.kind !== 'codeBlock' ? below(10) : 9;
      if (sign < 4) {
        // "@" and the start of a name, then the person chosen from the list (lib/editor/native-mention-extension.tsx).
        const [name, id] = [fresh(2), `u-${next++}`];
        log.push(`${person.mark} types @${name} and chooses ${id}`);
        person.type(`@${name}`);
        const to = person.ends().head;
        person.editor.commands.insertContentAt({ from: to - 3, to }, [{ type: 'nativeMention', attrs: { kind: 'person', id } }, { type: 'text', text: ' ' }]);
        for (const letter of name) letters.set(letter, letterOf({ ...own, fate: 'gone', deletedBy: new Set([person.mark]) }));
        letters.set(id, letterOf(own));
      } else if (sign < 7) {
        const more = fresh(1 + below(4));
        log.push(`${person.mark} types a line break and ${more}`);
        person.lineBreak().type(more);
        for (const letter of more) letters.set(letter, letterOf(own));
      }
      // At the end of the block: the group `inline` has them anywhere.
      if (group === 'formatted' && target.kind !== 'codeBlock' && at === target.letters.length) {
        const id = `u-${next++}`;
        log.push(`${person.mark} mentions ${id}`);
        person.mention(id);
        letters.set(id, letterOf(own));
      }
    }
    const after = shown(person);
    if (deletes) {
      for (const letter of before) {
        const one = letters.get(letter);
        if (!one || after.has(letter)) continue;
        one.fate = one.fate === 'either' ? 'either' : 'gone';
        one.deletedBy.add(person.mark);
      }
    }
    if (verbose) log.push(`   ${textBlocks(person.editor.state.doc).map((block) => `${block.id}:${block.kind}=${block.letters.map(([letter]) => letter).join('')}`).join(' | ')}`);
  };

  /** Looks at the document and at everybody's editor. */
  const judge = () => {
    problems = {};
    // Everybody has the same document. The editors may add the last empty paragraph, each with an id of its own, before it is saved.
    const saved = JSON.stringify(doc.saved());
    const isEmpty = (block?: JSONContent) => block?.type === 'paragraph' && !block.content;
    const content = ({ content: blocks }: JSONContent) => JSON.stringify(isEmpty(blocks!.at(-1)) ? blocks!.slice(0, -1) : blocks, (key, value: unknown) => (key === 'id' && typeof value === 'string' && value.length > 30 ? null : value));
    for (const person of doc.people) {
      if (JSON.stringify(yDocToJson(person.ydoc)) !== saved || content(person.editor.getJSON()) !== content(doc.saved())) report('apart', `${person.mark} has ${JSON.stringify(person.editor.getJSON())}, saved is ${saved}`);
    }
    const blocks = textBlocks(doc.people[0]!.editor.schema.nodeFromJSON(doc.saved()));
    const found = new Map<string, Array<{ block: string; at: number; marks: string; kind: string }>>();
    let at = 0;
    for (const block of blocks) for (const [letter, marks] of block.letters) found.set(letter, [...(found.get(letter) ?? []), { block: block.id, at: at++, marks, kind: block.kind }]);
    const words = new Map<number, number>();
    for (const [letter, one] of letters) {
      const places = found.get(letter) ?? [];
      const mention = letter.length > 1;
      // Two people who each move a letter to another block by Enter, or by Enter and a join, or take back a deletion, double it without any repair.
      const copied = one.splitBy.size > 0 && one.splitBy.size + one.joinedBy.size > (group === 'undo' ? 0 : 1);
      if (places.length > 1 && !copied && one.fate !== 'either') report('doubled', letter);
      if (places.length === 0 && one.fate === 'stays' && !(mention && code) && !deleted.has(one.block)) report(mention ? 'tag' : 'lost', letter);
      if (places.length > 0 && one.fate === 'gone' && one.splitBy.size === 0) report('returned', letter);
      const place = places[0];
      if (places.length !== 1 || !place) continue;
      // A split and what else happens to its two halves may well turn them around.
      if (one.splitBy.size > 0) continue;
      if ((words.get(one.word) ?? -1) > place.at) report('order', letter);
      words.set(one.word, place.at);
      if (!moves && one.beside.some((other) => found.has(other)) && !one.beside.some((other) => found.get(other)?.[0]!.block === place.block)) report('place', letter);
      if (!code && place.kind !== 'codeBlock' && one.fate !== 'either' && one.marks !== place.marks) report('format', `${letter} was "${one.marks}", is "${place.marks}"`);
    }
    const ids = blocks.map((block) => block.id);
    for (const id of new Set(ids)) if (ids.filter((one) => one === id).length > 1) report('twice', id);
  };

  try {
    for (let round = 1 + below(3); round > 0; round -= 1) {
      const from = log.length;
      if (rounds.length >= off) (api as ReturnType<typeof repairing> | null)?.stop();
      const away = doc.people.filter(() => chance(75));
      for (const person of away) person.away();
      const turns = doc.people.flatMap((person, i) => Array.from({ length: 1 + below(4) }, () => ({ person, changer: i === 0 || group === 'everyone' || (group === 'undo' && i === 1 && chance(30)) })));
      for (let left = turns.length; left > 0; left -= 1) {
        const [turn] = turns.splice(below(turns.length), 1);
        act(turn!.person, turn!.changer);
      }
      while (away.length > 0) {
        const [person] = away.splice(below(away.length), 1);
        // A restart closes every connection, and what waited to be sent is only found by comparing.
        const how = group === 'restart' ? 'reopened' : (['merged', 'queued', 'synced', 'reopened'] as const)[below(4)]!;
        if (group === 'restart' && chance(40)) {
          log.push('the server restarts');
          (api as ReturnType<typeof repairing> | null)?.restart();
        }
        log.push(`${person!.mark} is back, ${how}`);
        person!.back(how);
        if (verbose) log.push(`   server ${textBlocks(person!.editor.schema.nodeFromJSON(doc.saved())).map((block) => `${block.id}:${block.kind}=${block.letters.map(([letter]) => letter).join('')}`).join(' | ')}`);
      }
      const actions = log.slice(from).filter((line) => !line.startsWith(' ')).join('\n').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '~');
      judge();
      rounds.push({ actions, problems });
    }
  } catch (error) {
    report('broken', error instanceof Error ? String(error.stack) : String(error));
  } finally {
    doc.close();
  }
  if (dropped > 0) problems.dropped = dropped;
  return { seed, problems, rounds, ...(verbose || problems.broken ? { log: log.join('\n') } : {}) };
}

const total = (problems: Problems) => Object.values(problems).reduce((sum, count) => sum + count, 0);

/** `round`: the first one in which more went wrong with the repair, with what went wrong then and what without it. */
type Worse = { round: number; now: Problems; before: Problems };
export type Compared = { seed: number; without: Problems; repaired: Problems; worse: Worse | null };

/**
 * `count` trials from `from`, each without and with the repair. `worse` looks at each round by itself: from the same
 * document people do the same, once with and once without the repair in that round, and no more may be lost or go wrong
 * with it. Two people who write the same words anew, around mentions and line breaks, leave them twice, in another place, or
 * with what somebody else deleted, also when nobody changes a kind in that round; that doesn't count.
 */
export function compare(from: number, count: number, group: Group): Compared[] {
  return Array.from({ length: count }, (_, i) => {
    const seed = from + i;
    const [without, repaired] = [trial(seed, group, false), trial(seed, group, true)];
    let worse: Worse | null = repaired.problems.broken ? { round: -1, now: repaired.problems, before: without.problems } : null;
    for (let round = 0; round < repaired.rounds.length && !worse; round += 1) {
      const upTo = (until: Until) => trial(seed, group, true, false, null, until).rounds[round];
      const { actions, problems: now } = repaired.rounds[round]!;
      if (total(now) === 0) continue;
      const other = upTo({ off: round });
      if (!other || other.actions !== actions) continue;
      const before = other.problems;
      if (total(now) <= total(before) && (now.lost ?? 0) <= (before.lost ?? 0)) continue;
      const anyway = group === 'inline' ? upTo({ off: round, still: round })?.problems ?? {} : {};
      const excused = (['doubled', 'returned', 'order', 'place'] as const).reduce((sum, one) => sum + Math.min(now[one] ?? 0, anyway[one] ?? 0), 0);
      if ((now.lost ?? 0) > (before.lost ?? 0) || total(now) - excused > total(before)) worse = { round, now, before };
    }
    return { seed, without: without.problems, repaired: repaired.problems, worse };
  });
}

/** The seeds from `from` in which a repair with a write that fails takes something out of the document, and how many failed. */
export function failingTrials(from: number, count: number): { bad: Array<{ seed: number; problems: Problems }>; failed: number } {
  const failing = { count: 0 };
  const bad = Array.from({ length: count }, (_, i) => trial(from + i, GROUPS[(from + i) % GROUPS.length]!, true, false, failing)).filter(({ problems }) => problems.dropped || problems.broken || problems.apart);
  return { bad: bad.map(({ seed, problems }) => ({ seed, problems })), failed: failing.count };
}

/** What a document shows: each text block's kind, id and text, with the marks of formatted text and what stands around it. */
export function shown(json: JSONContent): string {
  const lines: string[] = [];
  const visit = (node: JSONContent, around: string[]) => {
    const inline = (node.content ?? []).map((child) => {
      if (child.type === 'text') return (child.marks ?? []).reduce((text, mark) => `${mark.type}(${text})`, child.text!);
      return child.type === 'hardBreak' ? '↵' : child.type === 'nativeMention' ? `@${child.attrs!.id}` : null;
    });
    if (['paragraph', 'heading', 'codeBlock'].includes(node.type!)) lines.push(`${[...around, node.type].join('>')} ${inline.join('')}`.trim());
    else for (const child of node.content ?? []) visit(child, node.type === 'doc' || node.type!.endsWith('Item') ? around : [...around, node.type!]);
  };
  visit(json, []);
  return lines.join('\n');
}

const CALL = 'The call is on Thursday.';
type Case = { name: string; blocks: JSONContent[]; act(ana: Person, ben: Person, restart: () => void): void; expect: string};
const call = (...more: JSONContent[]) => [paragraph('p1', CALL), ...(more.length > 0 ? more : [paragraph('p2', 'Next line.')])];
const three = (): JSONContent => ({ type: 'bulletList', attrs: { id: 'l' }, content: ['One', 'Two', 'Three'].map((text, i) => item('listItem', `i${i + 1}`, text)) });
const NOTE = ' Bring the price list.';

/** Ben's sentence and Ana's change of the block `id` meet, the way `how` says. */
function meet(ana: Person, ben: Person, how: 'online' | 'typist away' | 'other away', id: string, change: () => void, text = NOTE): void {
  const at = ben.editor.state.doc.textContent.includes(CALL) && id === 'p1' ? CALL.length : 3;
  if (how === 'online') {
    // Each has not heard of the other's last change.
    ben.away().at(id, at).type(text);
    change();
    ben.back('queued');
  } else if (how === 'typist away') {
    ben.away().at(id, at).type(text);
    change();
    ben.back('synced');
  } else {
    ana.away();
    change();
    ben.at(id, at).type(text);
    ana.back('synced');
  }
}

/** Puts a copy of the block `id` behind it, with the same id. */
function copySameId(person: Person, id: string): void {
  person.at(id, 0);
  const { tr, selection: { $from } } = person.editor.state;
  person.editor.view.dispatch(tr.insert($from.after(1), $from.node(1)));
}

/** Puts a table where the empty block `id` was. */
function tableFor(person: Person, id: string): void {
  person.at(id, 0);
  const { tr, schema, selection: { $from } } = person.editor.state;
  const cell = schema.nodes.tableCell!.create(null, schema.nodes.paragraph!.create({ id: 'cell' }));
  person.editor.view.dispatch(tr.delete($from.before(1), $from.after(1)).insert($from.before(1), schema.nodes.table!.create({ id: 'table' }, schema.nodes.tableRow!.create(null, cell))));
}

const KINDS_SHOWN: Record<Exclude<KindChange, 'indent' | 'outdent' | 'paragraph'>, string> = {
  heading: 'heading', bulletList: 'bulletList>paragraph', orderedList: 'orderedList>paragraph', taskList: 'taskList>paragraph', blockquote: 'blockquote>paragraph', codeBlock: 'codeBlock',
};

export const cases: Case[] = [
  ...(['online', 'typist away', 'other away'] as const).flatMap((how): Case[] => [
    ...Object.entries(KINDS_SHOWN).map(([kind, expect]): Case => ({
      name: `a paragraph becomes ${kind} while somebody types, ${how}`, blocks: call(),
      act: (ana, ben) => meet(ana, ben, how, 'p1', () => changeKind(ana, 'p1', kind as KindChange)),
      expect: `${expect} ${CALL}${NOTE}\nparagraph Next line.`,
    })),
    ...Object.entries(KEYS).flatMap(([kind, keys]): Case[] => [
      {
        name: `a paragraph becomes ${kind} by "${keys}" while somebody types, ${how}`, blocks: call(),
        act: (ana, ben) => meet(ana, ben, how, 'p1', () => typeKeys(ana, 'p1', keys)),
        expect: `${KINDS_SHOWN[kind as keyof typeof KINDS_SHOWN]} ${CALL}${NOTE}\nparagraph Next line.`,
      },
      {
        name: `a paragraph becomes ${kind} by "${keys}" and what somebody deleted in it stays deleted, ${how}`, blocks: call(),
        act(ana, ben) {
          const away = how === 'other away' ? ana : ben;
          away.away();
          if (how === 'typist away') typeKeys(ana, 'p1', keys);
          ben.at('p1', 11).backspace(3);
          if (how !== 'typist away') typeKeys(ana, 'p1', keys);
          away.back(how === 'online' ? 'queued' : 'synced');
        },
        expect: `${KINDS_SHOWN[kind as keyof typeof KINDS_SHOWN]} The call on Thursday.\nparagraph Next line.`,
      },
    ]),
    {
      name: `a heading becomes a paragraph while somebody types, ${how}`, blocks: [{ type: 'heading', attrs: { id: 'p1', level: 2 }, content: [{ type: 'text', text: CALL }] }, paragraph('p2', 'Next line.')],
      act: (ana, ben) => meet(ana, ben, how, 'p1', () => changeKind(ana, 'p1', 'heading')),
      expect: `paragraph ${CALL}${NOTE}\nparagraph Next line.`,
    },
    {
      name: `the last block becomes a heading, and what somebody types meanwhile is in the paragraph behind it, ${how}`, blocks: [paragraph('p0', 'First.'), paragraph('p1', CALL)],
      act: (ana, ben) => meet(ana, ben, how, 'p1', () => changeKind(ana, 'p1', 'heading')),
      expect: `paragraph First.\nheading ${CALL}\nparagraph ${NOTE}`,
    },
    {
      name: `an item is indented while somebody types, ${how}`, blocks: [three(), paragraph('p2', 'End.')],
      act: (ana, ben) => meet(ana, ben, how, 'i2', () => changeKind(ana, 'i2', 'indent'), ' more'),
      expect: 'bulletList>paragraph One\nbulletList>bulletList>paragraph Two more\nbulletList>paragraph Three\nparagraph End.',
    },
    {
      name: `an item is outdented while somebody types, ${how}`, blocks: [three(), paragraph('p2', 'End.')],
      act: (ana, ben) => meet(ana, ben, how, 'i3', () => changeKind(ana, 'i3', 'outdent'), 'xx'),
      expect: 'bulletList>paragraph One\nbulletList>paragraph Two\nparagraph Thrxxee\nparagraph End.',
    },
    {
      name: `a block is joined to the one before while somebody types, ${how}`, blocks: [paragraph('p0', 'First. '), ...call()],
      act: (ana, ben) => meet(ana, ben, how, 'p1', () => { ana.at('p1', 0).backspace(); }),
      expect: `paragraph First. ${CALL}${NOTE}\nparagraph Next line.`,
    },
    {
      name: `a block is moved while somebody types, ${how}`, blocks: call(paragraph('p2', 'Next line.'), paragraph('p3', 'One more.')),
      act: (ana, ben) => meet(ana, ben, how, 'p3', () => { ana.moveBlock('p3', 0); }, 'xx'),
      expect: `paragraph Onexx more.\nparagraph ${CALL}\nparagraph Next line.`,
    },
  ]),
  {
    name: 'an item is split, with text others typed', blocks: [three(), paragraph('p2', 'End.')],
    act(ana, ben) { ben.at('i1', 3).type(' more'); ana.at('i1', 1).enter(); },
    expect: 'bulletList>paragraph O\nbulletList>paragraph ne more\nbulletList>paragraph Two\nbulletList>paragraph Three\nparagraph End.',
  },
  {
    name: 'somebody splits what they just typed in an item', blocks: [three(), paragraph('p2', 'End.')],
    act(ana) { ana.at('i1', 3).type(' and then some more'); ana.at('i1', 1).enter(); },
    expect: 'bulletList>paragraph O\nbulletList>paragraph ne and then some more\nbulletList>paragraph Two\nbulletList>paragraph Three\nparagraph End.',
  },
  {
    name: 'a block is moved twice before its page heard back', blocks: [paragraph('p1', CALL), paragraph('p2', 'Next line.'), paragraph('p3', 'One more.')],
    act(ana, ben) { ana.away(); ana.moveBlock('p1', 1).moveBlock('p1', 2); ben.at('p1', CALL.length).type(NOTE); ana.back('queued'); },
    expect: `paragraph Next line.\nparagraph One more.\nparagraph ${CALL}${NOTE}`,
  },
  {
    name: 'one joins a block while the other changes its kind, queued', blocks: [paragraph('p0', 'First. '), ...call()],
    act(ana, ben) { ben.away(); changeKind(ben, 'p1', 'heading'); ben.at('p1', CALL.length).type(NOTE); ana.at('p1', 0).backspace(); ben.back('queued'); },
    expect: `paragraph First. ${CALL}\nheading ${CALL}${NOTE}\nparagraph Next line.`,
  },
  {
    name: 'one joins a block while the other changes its kind, synced', blocks: [paragraph('p0', 'First. '), ...call()],
    act(ana, ben) { ben.away(); changeKind(ben, 'p1', 'heading'); ben.at('p1', CALL.length).type(NOTE); ana.at('p1', 0).backspace(); ben.back('synced'); },
    expect: `paragraph First. ${CALL}\nheading ${CALL}${NOTE}\nparagraph Next line.`,
  },
  {
    name: 'an item is indented and back, and words that somebody typed again in between stay', blocks: [{ type: 'bulletList', attrs: { id: 'l' }, content: [item('listItem', 'i1', 'One'), item('listItem', 'i2', 'Hello world')] }, paragraph('p2', 'End.')],
    act(ana, ben) { changeKind(ana, 'i2', 'indent'); ben.at('i2', 11); for (let i = 0; i < 6; i += 1) ben.backspace(); ana.at('i2', 5).type(' world'); changeKind(ana, 'i2', 'outdent'); },
    expect: 'bulletList>paragraph One\nbulletList>paragraph Hello world\nparagraph End.',
  },
  {
    name: 'taking back a kind change also takes back what others typed since', blocks: call(),
    act(ana, ben) { changeKind(ana, 'p1', 'heading'); ben.at('p1', CALL.length).type(NOTE); ana.undo(); },
    expect: `paragraph ${CALL}\nparagraph Next line.`,
  },
  {
    name: 'what somebody types after a kind change was taken back stays when it is made again', blocks: call(),
    act(ana, ben) { changeKind(ana, 'p1', 'codeBlock'); ana.undo(); ben.at('p1', CALL.length).type(NOTE); ana.redo(); },
    expect: `codeBlock ${CALL}\nparagraph ${NOTE}\nparagraph Next line.`,
  },
  {
    name: 'taking back a list also takes back an item others added', blocks: [paragraph('p0', 'First.'), ...call()],
    act(ana, ben) { changeKind(ana, 'p1', 'bulletList'); ben.at('p1', CALL.length).enter().type('Second item.'); ana.undo(); },
    expect: `paragraph First.\nparagraph ${CALL}\nparagraph Next line.`,
  },
  {
    name: 'two people change one block at once, and both blocks stay', blocks: call(),
    act(ana, ben) { ana.away(); ben.away(); changeKind(ana, 'p1', 'heading'); ana.at('p1', 0).type('Ana: '); changeKind(ben, 'p1', 'blockquote'); ben.at('p1', CALL.length).type(NOTE); ana.back('queued'); ben.back('queued'); },
    expect: `heading Ana: ${CALL}\nblockquote>paragraph ${CALL}${NOTE}\nparagraph Next line.`,
  },
  {
    name: 'two people make the same list at once, and both lists stay', blocks: [paragraph('p1', 'One'), paragraph('p2', 'Two'), paragraph('p3', 'End.')],
    act(ana, ben) { ana.away(); ben.away(); for (const person of [ana, ben]) { person.select(['p1', 0], ['p2', 3]); person.editor.commands.toggleBulletList(); } ana.at('p1', 3).type(' A'); ben.at('p2', 3).type(' B'); ana.back('synced'); ben.back('synced'); },
    expect: 'bulletList>paragraph One A\nbulletList>paragraph Two\nbulletList>paragraph One\nbulletList>paragraph Two B\nparagraph End.',
  },
  {
    name: 'formatted text, a line break and a mention move along', blocks: call(),
    act(ana, ben) {
      ben.away().at('p1', CALL.length).type(' ');
      ben.editor.commands.toggleBold();
      ben.type('Bring');
      ben.editor.commands.toggleBold();
      ben.lineBreak().type('it ').mention('u-cy').type('!');
      changeKind(ana, 'p1', 'heading');
      ben.back('synced');
    },
    expect: `heading ${CALL} bold(Bring)↵it @u-cy!\nparagraph Next line.`,
  },
  {
    name: 'a new item in a list that became another kind of list', blocks: [three(), paragraph('p2', 'End.')],
    act(ana, ben) { ben.away().at('i2', 3).enter().type('Two and a half'); changeKind(ana, 'i1', 'orderedList'); ben.back('queued'); },
    expect: 'orderedList>paragraph One\norderedList>paragraph Two\norderedList>paragraph Two and a half\norderedList>paragraph Three\nparagraph End.',
  },
  {
    name: 'a deleted block stays deleted, whatever was typed in it', blocks: call(),
    act(ana, ben) { ben.away().at('p1', CALL.length).type(NOTE); ana.editor.commands.deleteRange({ from: 0, to: CALL.length + 2 }); ben.back('queued'); },
    expect: 'paragraph Next line.',
  },
  {
    name: 'a new block with other words is not the replacement of a deleted one, queued', blocks: call(),
    act(ana, ben) {
      ana.away();
      ana.editor.commands.deleteRange({ from: 0, to: CALL.length + 2 });
      ana.at('p2', 10).enter().type('We will meet the whole team in the next week.');
      changeKind(ana, String(ana.editor.state.selection.$from.parent.attrs.id), 'heading');
      ben.at('p1', CALL.length).type(NOTE);
      ana.back('queued');
    },
    expect: 'paragraph Next line.\nheading We will meet the whole team in the next week.\nparagraph',
  },
  {
    name: 'a new block with other words is not the replacement of a deleted one, synced', blocks: call(),
    act(ana, ben) {
      ana.away();
      ana.editor.commands.deleteRange({ from: 0, to: CALL.length + 2 });
      ana.at('p2', 10).enter().type('We will meet the whole team in the next week.');
      changeKind(ana, String(ana.editor.state.selection.$from.parent.attrs.id), 'heading');
      ben.at('p1', CALL.length).type(NOTE);
      ana.back('synced');
    },
    expect: 'paragraph Next line.\nheading We will meet the whole team in the next week.\nparagraph',
  },
  {
    name: 'a copy of a block is not its replacement', blocks: call(),
    act(ana, ben) { changeKind(ana, 'p1', 'heading'); ana.copyBlock('p1', 2); ben.at('p1', CALL.length).type(NOTE); },
    expect: `heading ${CALL}${NOTE}\nparagraph Next line.\nheading ${CALL}\nparagraph`,
  },
  ...(['merged', 'queued', 'synced'] as const).flatMap((how): Case[] => [
    ...['Something else.', 'T'].map((text): Case => ({
      name: `a block emptied, written anew as "${text}" and changed holds just that, ${how}`, blocks: call(),
      act(ana, ben) {
        changeKind(ana, 'p1', 'heading');
        ben.at('p1', CALL.length).type(NOTE);
        ana.away().at('p1', 0, CALL.length + NOTE.length).backspace().type(text);
        changeKind(ana, 'p1', 'heading');
        ana.back(how);
      },
      expect: `paragraph ${text}\nparagraph Next line.`,
    })),
    ...[' draft', 't'].map((text): Case => ({
      name: `"${text}" typed again after somebody deleted it stays, ${how}`, blocks: [paragraph('p1', `My${text}`), paragraph('p2', 'Next line.')],
      act(ana, ben) {
        ben.at('p1', 2, 2 + text.length).backspace();
        ana.away();
        changeKind(ana, 'p1', 'heading');
        ana.at('p1', 2).type(text);
        ana.back(how);
      },
      expect: `heading My${text}\nparagraph Next line.`,
    })),
    ...[' is on', 'Thursday.', 'price'].map((text): Case => ({
      name: `"${text}" of a deleted block, typed in another one, brings nothing else along, ${how}`, blocks: call(),
      act(ana, ben) {
        ben.at('p1', CALL.length).type(' price').backspace(6);
        ana.away();
        ben.at('p1', CALL.length).type(NOTE);
        ana.editor.commands.deleteRange({ from: 0, to: CALL.length + 2 });
        ana.at('p2', 10).type(text).back(how);
      },
      expect: `paragraph Next line.${text}`,
    })),
    {
      name: `text typed in front of the last block, which becomes a heading, is in the paragraph behind it, ${how}`, blocks: [paragraph('p0', 'First.'), paragraph('p1', 'test')],
      act(ana, ben) { ana.away(); ben.at('p1', 0).type('t'); changeKind(ana, 'p1', 'heading'); ana.back(how); },
      expect: 'paragraph First.\nheading test\nparagraph t',
    },
    ...[false, true].map((again): Case => ({
      name: `a new block that holds the end of the one before stays${again ? ' when the server started again' : ''}, ${how}`, blocks: [paragraph('p1', 'Question: Yes'), paragraph('p2', 'End.')],
      act(ana, ben, restart) {
        ana.away();
        changeKind(ana, 'p1', 'heading');
        ben.at('p1', 13).enter().type('Yes');
        if (again) restart();
        ana.back(how);
      },
      expect: 'heading Question: Yes\nparagraph Yes\nparagraph End.',
    })),
    {
      name: `what is typed in an empty block doesn't go into the table that somebody puts in its place, ${how}`, blocks: [paragraph('p1', 'First.'), paragraph('p2'), paragraph('p3', 'End.')],
      act(ana, ben) { ana.away(); ben.at('p2', 0).type('Mine'); tableFor(ana, 'p2'); ana.back(how); },
      expect: 'paragraph First.\ntable>tableRow>tableCell>paragraph\nparagraph End.',
    },
  ]),
  {
    name: 'an item cut in two before the server started again stays when the whole list changes', blocks: [three(), paragraph('p2', 'End.')],
    act(ana, ben, restart) { ana.away(); ben.at('i2', 1).enter(); restart(); changeKind(ana, 'i1', 'orderedList'); ana.back('queued'); },
    expect: 'orderedList>paragraph One\norderedList>paragraph Two\norderedList>paragraph wo\norderedList>paragraph Three\nparagraph End.',
  },
  {
    name: 'an item cut in two stays cut when the whole list changes', blocks: [three(), paragraph('p2', 'End.')],
    act(ana, ben) { ana.away(); ben.at('i2', 1).enter(); changeKind(ana, 'i1', 'orderedList'); ana.back('queued'); },
    expect: 'orderedList>paragraph One\norderedList>paragraph T\norderedList>paragraph wo\norderedList>paragraph Three\nparagraph End.',
  },
  {
    name: 'a letter that a deleted block ended with, typed in another one, brings nothing along', blocks: [paragraph('p1', 'Alpha'), paragraph('p2', 'Bet')],
    act(ana, ben) { ben.at('p1', 5).type('!'); ana.editor.commands.deleteRange({ from: 0, to: 8 }); ana.at('p2', 3).type('a'); ben.at('p2', 4).type('!'); },
    expect: 'paragraph Beta!',
  },
  {
    name: 'a copy with the same id beside a block that changed three times stays', blocks: call(),
    act(ana) { changeKind(ana, 'p1', 'heading'); changeKind(ana, 'p1', 'heading'); copySameId(ana, 'p1'); },
    expect: `paragraph ${CALL}\nparagraph ${CALL}\nparagraph Next line.`,
  },
];

/** Runs one case: what is saved, what everybody's editor shows, and where Ben's next letter lands. */
export async function run(name: string, repaired = true): Promise<{ saved: string; editors: string[]; next: string }> {
  const { blocks, act } = cases.find((one) => one.name === name)!;
  let api: ReturnType<typeof repairing> | null = null;
  const doc = openShared(blocks, ['Ana', 'Ben'], { clientIds: [0x1000001, 0x1000002], ...(repaired ? { repairing: (server: Y.Doc) => (api = repairing(server)) } : {}) });
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  try {
    const [ana, ben] = doc.people as [Person, Person];
    act(ana, ben, () => { (api as ReturnType<typeof repairing> | null)?.restart(); });
    const seen = { saved: shown(doc.saved()), editors: doc.people.map((person) => shown(person.editor.getJSON())) };
    ben.type('#');
    return { ...seen, next: shown(doc.saved()) };
  } finally {
    doc.close();
  }
}
