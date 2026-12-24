// Random work by two or three people who never change a block at the same time: every step has reached everybody before
// the next one, or one person is away and the others touch only other blocks. The API's repair of replaced blocks
// (apps/api/src/collab/replaced-blocks.ts) has nothing to do then, so the saved document has to be the one it is
// without it (ui-tests/shared-block-kinds-mounted.test.ts compares them). The words are few and short, so that they repeat.
// Undo is left out once somebody else has typed: there the repair keeps their text.
import type { JSONContent } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { openShared, paragraph, type Person } from './shared-editing';
import { repairSeed } from './random-int';
import { changeKind, KINDS, plain, random, repairing } from './shared-editing-kinds';

const WORDS = ['test', 't', 'Yes', 'draft', ' draft', 'Question: Yes', 'a', 'aa', 'x', ' ', 'The call is on Thursday.', 'call', '.', 'e', 'st'];

type Place = { start: number; size: number; top: number; id: string | null; text: string };

/** The text blocks a person sees, with the top-level block each is in. */
function places(person: Person): Place[] {
  const found: Place[] = [];
  const { doc } = person.editor.state;
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    found.push({ start: pos + 1, size: node.content.size, top: doc.resolve(pos).index(0), id: node.attrs.id ?? null, text: node.textContent });
    return false;
  });
  return found;
}

/** The saved document with each made-up id named by its place, since those differ from run to run. */
function named(json: JSONContent): string {
  const ids = new Map<string, number>();
  return JSON.stringify(json, (key, value: unknown) => {
    if (key !== 'id' || typeof value !== 'string' || value.length < 30) return value;
    if (!ids.has(value)) ids.set(value, ids.size);
    return ids.get(value);
  });
}

/** One trial: the saved document after each round. The same seed always does the same. */
export function quiet(seed: number, repaired: boolean, verbose = false): { saved: string[]; log: string } {
  const below = random(seed);
  const chance = (percent: number) => below(100) < percent;
  const some = <T>(list: readonly T[]): T => list[below(list.length)]!;
  const words = () => Array.from({ length: 1 + below(3) }, () => some(WORDS)).join('');
  let made = 0;
  const anyBlock = (): JSONContent => {
    const id = `b${made++}`;
    const content = chance(85) ? [{ type: 'text', text: words() }] : [];
    const what = below(8);
    const inner = () => paragraph(`b${made++}`, chance(80) ? words() : '');
    if (what === 0) return { type: 'heading', attrs: { id, level: 2 }, content };
    if (what === 1) return { type: 'codeBlock', attrs: { id }, content };
    if (what === 2) return { type: 'bulletList', attrs: { id }, content: [{ type: 'listItem', content: [inner()] }, { type: 'listItem', content: [inner()] }] };
    if (what === 3) return { type: 'blockquote', attrs: { id }, content: [inner(), inner()] };
    return { type: 'paragraph', attrs: { id }, content };
  };
  const rule: JSONContent = { type: 'horizontalRule', attrs: { id: 'rule' } };
  const names = ['Ana', 'Ben', 'Cy'].slice(0, 2 + below(2));
  repairSeed(1 + below(0xfffff));
  const doc = openShared([anyBlock(), anyBlock(), anyBlock(), rule, anyBlock(), anyBlock(), anyBlock()], names, {
    clientIds: names.map((_, i) => 0x1000000 + below(0x10000000) * 8 + i), repairing: repaired ? repairing : plain,
  });
  const log: string[] = [];
  const saved: string[] = [];
  /** Who can't undo any more, since somebody else typed. */
  const foreign = new Set<Person>();
  let clipboard = 'test';

  /** One step of `person`, in the blocks before or behind the rule, or in all of them. */
  const act = (person: Person, side: 'before' | 'behind' | 'all') => {
    const { editor } = person;
    let ruleAt = -1;
    editor.state.doc.forEach((node, _, i) => { if (node.attrs.id === 'rule') ruleAt = i; });
    const count = editor.state.doc.childCount;
    const [low, high] = side === 'all' || ruleAt < 0 ? [0, count] : side === 'before' ? [0, ruleAt] : [ruleAt + 1, count];
    const own = places(person).filter((one) => one.top >= low && one.top < high);
    if (own.length === 0 || (side !== 'all' && ruleAt < 0)) return;
    const target = some(own);
    const isFirst = target === own[0];
    const from = below(target.size + 1);
    const to = from + below(target.size - from + 1);
    const select = (a: number, b = a) => editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, target.start + a, target.start + b)));
    const typed = () => { for (const other of doc.people) if (other !== person) foreign.add(other); };
    const insert = (text: string) => { editor.view.dispatch(editor.state.tr.insertText(text)); typed(); };
    const kind = () => { if (target.id) changeKind(person, places(person).find((one) => one.id === target.id)!.id!, some(KINDS)); };
    if (chance(60)) yUndoPluginKey.getState(editor.state)!.undoManager.stopCapturing();
    const step = below(20);
    if (verbose) log.push(`${person.mark} ${side} step ${step} at ${target.id} ${JSON.stringify(target.text)} ${from}-${to}`);
    switch (step) {
      case 0: case 1: select(from); for (const letter of words()) insert(letter); break;
      case 2: select(from, to); person.backspace(); break;
      // The same words again, in one change or in two.
      case 3: select(from, to); if (to > from) { const text = editor.state.doc.textBetween(target.start + from, target.start + to); if (chance(50)) person.backspace(); insert(text || 'x'); } break;
      // Other text, much like it.
      case 4: select(0, target.size); if (chance(50) && target.size > 0) person.backspace(); insert(`${target.text.slice(0, below(target.text.length + 1))}${some(WORDS)}` || 't'); break;
      case 5: case 6: case 7: case 8: for (let times = 1 + below(3); times > 0; times -= 1) if (places(person).filter((one) => one.id === target.id).length === 1) kind(); break;
      case 9: select(from, to); if (to > from) { clipboard = editor.state.doc.textBetween(target.start + from, target.start + to) || clipboard; person.backspace(); } break;
      case 10: select(from); insert(clipboard); break;
      case 11: select(from); person.enter(); typed(); break;
      case 12: if (!isFirst) { select(0); person.backspace(); } break;
      // Another block of the same id, as some programs' copies are, or of a new one.
      case 13: case 14: {
        const node = editor.state.doc.child(target.top);
        const copy = node.type.create(step === 13 ? node.attrs : { ...node.attrs, id: null }, node.content, node.marks);
        const pos = editor.state.doc.resolve(target.start).after(1);
        editor.view.dispatch(editor.state.tr.insert(pos, copy));
        typed();
        break;
      }
      case 15: {
        const node = editor.state.doc.child(target.top);
        const at = editor.state.doc.resolve(target.start).before(1);
        const tr = editor.state.tr.delete(at, at + node.nodeSize);
        let pos = 0;
        const index = low + below(high - low);
        for (let i = 0; i < index; i += 1) pos += tr.doc.child(i).nodeSize;
        editor.view.dispatch(tr.insert(pos, node));
        break;
      }
      // Several things in one change.
      case 16: {
        select(from, to);
        const chain = editor.chain();
        // The editor's commands don't all go together; then nothing happens.
        try {
          for (let left = 1 + below(3); left > 0; left -= 1) {
            const what = below(6);
            if (what === 0) chain.toggleHeading({ level: 2 });
            else if (what === 1) chain.insertContent(some(WORDS));
            else if (what === 2) chain.splitBlock();
            else if (what === 3) chain.deleteSelection();
            else if (what === 4) chain.setParagraph();
            else chain.toggleBlockquote();
          }
          chain.run();
        } catch { /* Not dispatched. */ }
        typed();
        break;
      }
      // An empty block goes, and something else comes beside it.
      case 17: {
        const at = editor.state.doc.resolve(target.start).before(1);
        const { schema, tr } = editor.state;
        const cell = () => schema.nodes.tableCell!.create(null, schema.nodes.paragraph!.create());
        const other = chance(50) ? schema.nodes.table!.create(null, schema.nodes.tableRow!.create(null, [cell(), cell()])) : schema.nodes.codeBlock!.create(null, schema.text(some(WORDS)));
        const node = editor.state.doc.child(target.top);
        if (node.textContent === '') tr.delete(at, at + node.nodeSize);
        editor.view.dispatch(tr.insert(at, other));
        break;
      }
      case 18: select(from, to); editor.commands.toggleBold(); break;
      default:
        if (foreign.has(person)) {
          yUndoPluginKey.getState(editor.state)!.undoManager.clear();
          foreign.delete(person);
        } else if (chance(60)) person.undo(); else person.redo();
    }
  };

  try {
    for (let round = 2 + below(4); round > 0; round -= 1) {
      const away = chance(50) ? some(doc.people) : null;
      if (away) {
        const side = chance(50) ? 'before' : 'behind';
        const how = (['merged', 'queued', 'synced', 'reopened'] as const)[below(4)]!;
        if (verbose) log.push(`${away.mark} leaves, ${how}`);
        // What they take back from here on is in their own blocks.
        for (const person of doc.people) yUndoPluginKey.getState(person.editor.state)!.undoManager.clear();
        away.away();
        for (let left = 1 + below(5); left > 0; left -= 1) {
          if (chance(50)) act(away, side);
          else act(some(doc.people.filter((one) => one !== away)), side === 'before' ? 'behind' : 'before');
        }
        away.back(how);
      } else for (let left = 1 + below(6); left > 0; left -= 1) act(some(doc.people), 'all');
      saved.push(named(doc.saved()));
      if (verbose) log.push(`   ${saved.at(-1)}`);
    }
  } finally {
    doc.close();
  }
  return { saved, log: log.join('\n') };
}

/** The seeds from `from` whose saved document isn't the same with and without the repair, with the first round that differs. */
export function quietTrials(from: number, count: number): Array<{ seed: number; round: number; error?: string }> {
  const bad: Array<{ seed: number; round: number; error?: string }> = [];
  for (let seed = from; seed < from + count; seed += 1) {
    const run = (repaired: boolean) => { try { return quiet(seed, repaired).saved; } catch (error) { return [`${String(error)} ${(error as Error).stack ?? ''}`]; } };
    const [without, repaired] = [run(false), run(true)];
    const round = without.findIndex((one, i) => one !== repaired[i]);
    if (round >= 0) bad.push({ seed, round });
    if (without[0]?.includes('Error')) bad.push({ seed, round: -1, error: without[0].slice(0, 400) });
  }
  return bad;
}
