// Random changes to a paragraph that somebody else has their cursor or a selection in
// (ui-tests/shared-paragraph-typing-mounted.test.ts runs them). No letter is used twice in a trial, so the letters
// themselves say what is still there and where it belongs. Spaces are not judged: one is like the other.
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { openShared, paragraph, replaceBlock } from './shared-editing';

/** Numbers below `below`; the same seed always gives the same ones. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

const letters = (text: string) => [...text].filter((letter) => letter !== ' ');

/** What is wrong with a selection that was `was` and is `now`, each as [text before it, text in it, text behind it]. */
function wrong(was: string[], now: string[]): string | null {
  const [before, inside, behind] = was.map((text) => letters(text).filter((letter) => now.join('').includes(letter)));
  if (before!.some((letter) => !now[0]!.includes(letter)) || behind!.some((letter) => !now[2]!.includes(letter))) return 'it moved over text that is still there';
  const whole = (!was[0] || was[0].endsWith(' ')) && (!was[2] || was[2].startsWith(' '));
  const lost = inside!.filter((letter) => !now[1]!.includes(letter));
  if (lost.length) {
    // A word at either edge can join new letters. Only that word may leave a whole-word selection.
    const words = now.join('').split(' ');
    const joined = words.filter((word) => letters(word).some((letter) => !was[1]!.includes(letter)));
    if (!whole || lost.some((letter) => !joined.some((word) => word.includes(letter)))) return 'it lost text that is still there';
  }
  if (whole && now[1] && [now[0]!.at(-1), now[2]![0]].some((letter, i) =>
    letter && letter !== ' ' && now[1]!.at(i === 0 ? 0 : -1) !== ' ')) return 'it selected part of a word';
  const ends = letters(now[1]!.slice(0, 1) + now[1]!.slice(-1));
  return ends.every((letter) => was[1]!.includes(letter)) ? null : 'it took in what somebody else wrote';
}

/** Does `count` trials: Ana's changes reach Ben up to six at a time, then he types. Returns what went wrong. */
export function trials(count: number): string[] {
  const failures: string[] = [];
  const doc = openShared([paragraph('p1'), paragraph('p2', '.')]);
  const [ana, ben] = doc.people as [typeof doc.people[0], typeof doc.people[0]];
  const history = yUndoPluginKey.getState(ana.editor.state)!.undoManager;
  for (let trial = 1; trial <= count; trial += 1) {
    const below = random(trial);
    let next = 0x100;
    const words = (most: number) => Array.from({ length: 1 + below(most) }, () => Array.from({ length: 1 + below(5) }, () => String.fromCharCode(next++)).join('')).join(' ');
    const line = () => ana.editor.state.doc.firstChild!.textContent;
    /** Where a word starts and ends, or two places anywhere. */
    const stretch = (): [number, number] => {
      const all = [...line().matchAll(/[^ ]+/g)];
      const word = all[below(all.length)];
      return word && below(2) ? [word.index, word.index + word[0].length] : [below(line().length + 1), below(line().length + 1)];
    };
    const changes = [
      () => ana.at('p1', below(line().length + 1)).type([words(1), ` ${words(1)}`, `${words(1)} `][below(3)]!),
      () => ana.at('p1', ...stretch()).type(words(2)),
      () => ana.at('p1', ...stretch()).backspace(),
      () => ana.at('p1', 0, line().length).type(words(4)),
    ];
    const see = () => {
      const { anchor, head } = ben.ends();
      const text = ben.editor.state.doc.firstChild!.textContent;
      return [text.slice(0, Math.min(anchor, head) - 1), text.slice(Math.min(anchor, head) - 1, Math.max(anchor, head) - 1), text.slice(Math.max(anchor, head) - 1)];
    };
    replaceBlock(doc.server, paragraph('p1', words(8)));
    history.clear();
    const from = below(line().length + 1);
    ben.at('p1', from, below(3) === 0 ? from : below(line().length + 1));
    const isBackwards = ben.ends().anchor > ben.ends().head;
    const steps = [see()];
    let problem: string | null = null;
    for (let batches = 1 + below(3); batches > 0 && problem === null; batches -= 1) {
      ana.away();
      const done = history.undoStack.length;
      for (let left = 1 + below(6); left > 0; left -= 1) { history.stopCapturing(); changes[below(changes.length)]!(); }
      // Sometimes she takes it all back, so the text is what it was.
      if (below(4) === 0) while (history.undoStack.length > done) ana.undo();
      ana.back();
      steps.push(see());
      problem = wrong(steps[steps.length - 2]!, steps[steps.length - 1]!);
      if (steps[steps.length - 1]![1] !== '' && ben.ends().anchor > ben.ends().head !== isBackwards) problem = 'it was turned around';
    }
    ana.at('p1', 0);
    ben.type('#');
    const [before, , behind] = steps[steps.length - 1]!;
    if (problem === null && doc.text().replace(/\[[AB]\]/g, '') !== `${before}#${behind}\n.`) problem = 'what he typed was saved somewhere else';
    if (problem !== null) failures.push(`trial ${trial}, ${problem}: ${steps.map(([a, b, c]) => `${a}[${b}]${c}`).join(' → ')}`);
  }
  doc.close();
  return failures;
}
