// What happens when two people edit one paragraph, case by case (ui-tests/shared-paragraph-typing-mounted.test.ts
// runs them in the browser). `expect` is the saved text with both cursors in it: [A] is Ana's, [B] is Ben's,
// [B> … <B] what Ben has selected.
import type { JSONContent } from '@tiptap/core';
import { openShared, paragraph, replaceBlock, restoreContent, type Person, type SharedDocument } from './shared-editing';

type Case = { name: string; blocks: JSONContent[]; act(ana: Person, ben: Person, doc: SharedDocument): void; expect: string };

const CALL = 'The call is on Thursday.';
const call = () => [paragraph('p1', CALL), paragraph('p2', 'Next line.')];

/** Both people type at the same time, a letter each in turn. */
function together(first: [Person, string], second: [Person, string]): void {
  for (let i = 0; i < Math.max(first[1].length, second[1].length); i += 1) {
    for (const [person, text] of [first, second]) if (i < text.length) person.type(text[i]!);
  }
}

export const cases: Case[] = [
  // --- Typing ---
  {
    name: 'both typing: one at the start, one at the end',
    blocks: call(),
    act(ana, ben) { ana.at('p1', 0); ben.at('p1', CALL.length); together([ana, 'Please note: '], [ben, ' Bring the price list.']); },
    expect: 'Please note: [A]The call is on Thursday. Bring the price list.[B]\nNext line.',
  },
  {
    name: 'both typing: the other person types after the cursor',
    blocks: call(),
    act(ana, ben) { ana.at('p1', CALL.length); ben.at('p1', 3); together([ana, ' See you there.'], [ben, ' launch']); },
    expect: 'The launch[B] call is on Thursday. See you there.[A]\nNext line.',
  },
  {
    name: 'both typing at the same place keeps each person\'s words whole',
    blocks: call(),
    act(ana, ben) { ana.at('p1', CALL.length); ben.at('p1', CALL.length); together([ana, ' Ana agrees.'], [ben, '(Ben too)']); },
    expect: 'The call is on Thursday.(Ben too)[B] Ana agrees.[A]\nNext line.',
  },
  {
    name: 'both typing at the start of the first line',
    blocks: call(),
    act(ana, ben) { ana.at('p1', 0); ben.at('p1', 0); together([ana, 'One. '], [ben, 'Two. ']); },
    expect: 'Two. [B]One. [A]The call is on Thursday.\nNext line.',
  },
  {
    name: 'both typing in one empty paragraph',
    blocks: [paragraph('p1'), paragraph('p2')],
    act(ana, ben) { ana.at('p1', 0); ben.at('p1', 0); together([ana, 'one'], [ben, 'two']); },
    expect: 'one[A]two[B]\n',
  },
  {
    name: 'taking turns: the second person goes on where they left off',
    blocks: [paragraph('p1', 'Turns: ')],
    act(ana, ben) {
      ana.at('p1', 7).type('Ana books the room.');
      ben.at('p1', 26).type(' Ben orders');
      ana.at('p1', 0).type('Today: ');
      ben.type(' lunch.');
      ana.type('For six people. ');
      ben.type(' Done.');
    },
    expect: 'Today: For six people. [A]Turns: Ana books the room. Ben orders lunch. Done.[B]',
  },
  {
    name: 'the same words in another paragraph never take the cursor',
    blocks: [paragraph('p1', 'To do'), paragraph('p2', 'To do'), paragraph('p3', 'To do')],
    act(ana, ben) { ana.at('p2', 0); ben.at('p2', 5); together([ana, 'Now: '], [ben, ' today']); },
    expect: 'To do\nNow: [A]To do today[B]\nTo do',
  },
  {
    name: 'typing in different paragraphs',
    blocks: call(),
    act(ana, ben) { ana.at('p1', 0); ben.at('p2', 10); together([ana, 'Hello. '], [ben, ' Bye.']); },
    expect: 'Hello. [A]The call is on Thursday.\nNext line. Bye.[B]',
  },
  // --- Deleting ---
  {
    name: 'Backspace before the other person\'s cursor',
    blocks: call(),
    act(ana, ben) { ana.at('p1', 9); ben.at('p1', CALL.length); for (const letter of ' Yes.') { ana.backspace(); ben.type(letter); } },
    expect: 'The [A]is on Thursday. Yes.[B]\nNext line.',
  },
  {
    name: 'Delete before the other person\'s cursor, who presses Backspace',
    blocks: call(),
    act(ana, ben) { ana.at('p1', 0); ben.at('p1', CALL.length); for (let i = 0; i < 4; i += 1) { ana.del(); ben.backspace(); } },
    expect: '[A]call is on Thurs[B]\nNext line.',
  },
  {
    name: 'Backspace takes the letters the person sees before their cursor',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 11); ana.at('p1', 0).type('Note: '); ben.backspace(3).type(' was'); },
    expect: 'Note: [A]The call was[B] on Thursday.\nNext line.',
  },
  {
    name: 'deleting from the very start of the document up to the other person\'s cursor',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 4); ana.at('p1', 0, 4).backspace(); ben.type('A '); },
    expect: '[A]A [B]call is on Thursday.\nNext line.',
  },
  {
    name: 'deleting text the other person\'s cursor is in',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 7); ana.at('p1', 4, 12).backspace(); ben.type('lunch is '); },
    expect: 'The [A]lunch is [B]on Thursday.\nNext line.',
  },
  // --- A selection ---
  {
    name: 'a selection stays on its words, and typing replaces those words',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 15, 23); ana.at('p1', 0).type('Note: '); ben.type('Friday'); ana.type('all, '); },
    expect: 'Note: all, [A]The call is on Friday[B].\nNext line.',
  },
  {
    name: 'a selection keeps its words while the other person types before it',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 15, 23); ana.at('p1', 0).type('Note: '); },
    expect: 'Note: [A]The call is on [B>Thursday<B].\nNext line.',
  },
  {
    name: 'a selection made backwards over two paragraphs',
    blocks: call(),
    act(ana, ben) {
      ben.at('p2', 4);
      const end = ben.ends().head;
      ben.at('p1', 4);
      ben.editor.commands.setTextSelection({ from: ben.ends().head, to: end });
      ana.at('p1', 0).type('So: ');
      ana.at('p2', 0).type('And: ');
    },
    expect: 'So: The [B>call is on Thursday.\nAnd: [A]Next<B] line.',
  },
  // --- Splitting and joining ---
  {
    name: 'Enter after the other person\'s cursor',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 8); ana.at('p1', 12).enter(); ben.type(' now'); ana.type('Also '); },
    expect: 'The call now[B] is \nAlso [A]on Thursday.\nNext line.',
  },
  {
    name: 'Enter at the start of the paragraph the other person is in',
    blocks: call(),
    act(ana, ben) { ben.at('p1', CALL.length); ana.at('p1', 0).enter(); ben.type(' Yes.'); },
    expect: '\n[A]The call is on Thursday. Yes.[B]\nNext line.',
  },
  {
    name: 'joining the next paragraph onto the one the other person is in',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 8); ana.at('p2', 0).backspace(); ben.type(' now'); },
    expect: 'The call now[B] is on Thursday.[A]Next line.',
  },
  {
    // The rest of the paragraph is a new one; the cursor stays in the paragraph it was in, at the place of the split.
    name: 'Enter in the middle of the paragraph, before the other person\'s cursor',
    blocks: call(),
    act(ana, ben) { ben.at('p1', CALL.length); ana.at('p1', 9).enter(); ben.type('Soon. '); },
    expect: 'The call Soon. [B]\n[A]is on Thursday.\nNext line.',
  },
  {
    // Their paragraph is gone, so the cursor goes to the end of what it became; what they type stays in one piece.
    name: 'joining the paragraph the other person is in onto the one before',
    blocks: call(),
    act(ana, ben) { ben.at('p2', 4); ana.at('p2', 0).backspace(); ben.type(' Yes.'); },
    expect: 'The call is on Thursday.[A]Next line. Yes.[B]',
  },
  {
    name: 'joining with Delete from the end of the paragraph before',
    blocks: call(),
    act(ana, ben) { ben.at('p2', 4); ana.at('p1', CALL.length).del(); ben.type(' Yes.'); },
    expect: 'The call is on Thursday.[A]Next line. Yes.[B]',
  },
  // --- Something that is not text goes in or out before the cursor ---
  {
    name: 'a line break inside the paragraph, before the other person\'s cursor',
    blocks: call(),
    act(ana, ben) { ben.at('p1', CALL.length); ana.at('p1', 9).lineBreak(); ben.type(' Yes.'); ana.type('it '); },
    expect: 'The call ↵it [A]is on Thursday. Yes.[B]\nNext line.',
  },
  {
    name: 'a line break inside the paragraph, after the other person\'s cursor',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 3); ana.at('p1', 9).lineBreak(); ben.type(' big'); },
    expect: 'The big[B] call ↵[A]is on Thursday.\nNext line.',
  },
  {
    name: 'a line break taken out before the other person\'s cursor',
    blocks: [paragraph('p1', 'The call', { type: 'hardBreak' }, ' is on Thursday.')],
    act(ana, ben) { ben.at('p1', CALL.length + 1); ana.at('p1', 9).backspace(); ben.type(' Yes.'); },
    expect: 'The call[A] is on Thursday. Yes.[B]',
  },
  {
    name: 'a mention put in before the other person\'s cursor',
    blocks: call(),
    act(ana, ben) { ben.at('p1', CALL.length); ana.at('p1', 0).mention('u-cy').type(' '); ben.type(' Yes.'); },
    expect: '@ [A]The call is on Thursday. Yes.[B]\nNext line.',
  },
  {
    name: 'a mention put in where both cursors are, at the start',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 0); ana.at('p1', 0).mention('u-cy').type(' '); ben.type('Yes. '); },
    expect: 'Yes. [B]@ [A]The call is on Thursday.\nNext line.',
  },
  {
    name: 'typing before a mention, the other person after it',
    blocks: [paragraph('p1', 'Ask ', { type: 'nativeMention', attrs: { kind: 'person', id: 'u-cy' } }, ' about it.')],
    act(ana, ben) { ana.at('p1', 0); ben.at('p1', 15); together([ana, 'Please: '], [ben, ' Today.']); },
    expect: 'Please: [A]Ask @ about it. Today.[B]',
  },
  {
    name: 'words made bold before and around the other person\'s cursor',
    blocks: call(),
    act(ana, ben) {
      ben.at('p1', 6);
      ana.at('p1', 0, 3).editor.commands.toggleBold();
      ben.type('X');
      ana.at('p1', 4, 9).editor.commands.toggleBold();
      ben.type('Y');
      ana.at('p1', 0);
    },
    expect: '[A]The caXY[B]ll is on Thursday.\nNext line.',
  },
  // --- An agent or the server changes the paragraph (apps/api: document-edit.ts swaps the block; a restore rewrites the document) ---
  {
    name: 'an agent adds words before the cursor',
    blocks: call(),
    act(ana, ben, { server }) { ben.at('p1', CALL.length); ana.at('p2', 0); replaceBlock(server, paragraph('p1', `Please note: ${CALL}`)); ben.type(' Yes.'); },
    expect: 'Please note: The call is on Thursday. Yes.[B]\n[A]Next line.',
  },
  {
    name: 'an agent changes words after the cursor',
    blocks: call(),
    act(ana, ben, { server }) { ben.at('p1', 8); ana.at('p2', 0); replaceBlock(server, paragraph('p1', 'The call is on Friday.')); ben.type(' now'); },
    expect: 'The call now[B] is on Friday.\n[A]Next line.',
  },
  {
    name: 'an agent adds words before a selection',
    blocks: call(),
    act(ana, ben, { server }) { ben.at('p1', 15, 23); ana.at('p2', 0); replaceBlock(server, paragraph('p1', `So: ${CALL}`)); },
    expect: 'So: The call is on [B>Thursday<B].\n[A]Next line.',
  },
  {
    name: 'an agent changes one of two paragraphs with the same words',
    blocks: [paragraph('p1', 'To do'), paragraph('p2', 'To do')],
    act(ana, ben, { server }) { ben.at('p1', 5); ana.at('p2', 0); replaceBlock(server, paragraph('p1', 'Now: To do')); ben.type('!'); },
    expect: 'Now: To do![B]\n[A]To do',
  },
  {
    name: 'an older version is restored while someone types',
    blocks: call(),
    act(ana, ben, { server }) {
      ben.at('p1', CALL.length);
      ana.at('p2', 0);
      restoreContent(server, [paragraph('p1', `So: ${CALL}`), paragraph('p2', 'Next line.')]);
      ben.type(' Yes.');
    },
    expect: 'So: The call is on Thursday. Yes.[B]\n[A]Next line.',
  },
  {
    name: 'an agent edits another paragraph',
    blocks: call(),
    act(ana, ben, { server }) { ben.at('p2', 10); ana.at('p2', 0); replaceBlock(server, paragraph('p1', 'Changed.')); ben.type(' Yes.'); },
    expect: 'Changed.\n[A]Next line. Yes.[B]',
  },
  // --- A block that was really moved, copied or duplicated ---
  {
    name: 'the paragraph someone is typing in is moved down',
    blocks: [...call(), paragraph('p3', 'Last line.')],
    act(ana, ben) { ben.at('p1', 8); ana.moveBlock('p1', 2); ben.type(' now'); ana.at('p2', 0); },
    expect: '[A]Next line.\nLast line.\nThe call now[B] is on Thursday.',
  },
  {
    name: 'the paragraph someone is typing in is moved up',
    blocks: [...call(), paragraph('p3', 'Last line.')],
    act(ana, ben) { ben.at('p3', 4); ana.moveBlock('p3', 0); ben.type(' new'); ana.at('p2', 0); },
    expect: 'Last new[B] line.\nThe call is on Thursday.\n[A]Next line.',
  },
  {
    name: 'another paragraph is moved past the one someone is typing in',
    blocks: [...call(), paragraph('p3', 'Last line.')],
    act(ana, ben) { ben.at('p2', 10); ana.moveBlock('p1', 2); ben.type(' Yes.'); ana.at('p3', 0); },
    expect: 'Next line. Yes.[B]\n[A]Last line.\nThe call is on Thursday.',
  },
  {
    name: 'two headings change places',
    blocks: [
      { type: 'heading', attrs: { id: 'h1', level: 2 }, content: [{ type: 'text', text: 'Costs' }] },
      { type: 'heading', attrs: { id: 'h2', level: 3 }, content: [{ type: 'text', text: 'Dates' }] },
      paragraph('p1', 'End.'),
    ],
    act(ana, ben) { ben.at('h1', 5); ana.moveBlock('h1', 1); ben.type(' 2027'); ana.at('h2', 0); },
    expect: '[A]Dates\nCosts 2027[B]\nEnd.',
  },
  {
    name: 'the paragraph someone is typing in is copied below',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 8); ana.copyBlock('p1', 1); ben.type(' now'); ana.at('p2', 0); },
    expect: 'The call now[B] is on Thursday.\nThe call is on Thursday.\n[A]Next line.',
  },
  {
    name: 'the paragraph someone is typing in is copied above',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 8); ana.copyBlock('p1', 0); ben.type(' now'); ana.at('p2', 0); },
    expect: 'The call is on Thursday.\nThe call now[B] is on Thursday.\n[A]Next line.',
  },
  {
    name: 'a paragraph is moved and typed in at once, from a laptop that was offline',
    blocks: [...call(), paragraph('p3', 'Last line.')],
    act(ana, ben) { ben.at('p1', CALL.length); ana.away().moveBlock('p1', 2).at('p1', 0).type('So: ').back(); ben.type(' Yes.'); },
    expect: 'Next line.\nLast line.\nSo: [A]The call is on Thursday. Yes.[B]',
  },
  {
    name: 'a new paragraph above',
    blocks: call(),
    act(ana, ben) { ben.at('p1', CALL.length); ana.at('p1', 0).enter(); ana.editor.commands.setTextSelection(1); ana.type('Title'); ben.type(' Yes.'); },
    expect: 'Title[A]\nThe call is on Thursday. Yes.[B]\nNext line.',
  },
  // --- Undo ---
  {
    name: 'undo takes back a person\'s own words, and leaves both cursors with their text',
    blocks: call(),
    act(ana, ben) { ben.at('p1', CALL.length); ana.at('p1', 0).type('Note: '); ben.type(' Yes.'); ana.undo(); ben.type(' No.'); },
    expect: '[A]The call is on Thursday. Yes. No.[B]\nNext line.',
  },
  {
    name: 'undo and redo by the person whose cursor is further on',
    blocks: call(),
    act(ana, ben) { ben.at('p1', CALL.length).type(' Yes.'); ana.at('p1', 0).type('Note: '); ben.undo(); ana.type('all, '); ben.redo(); ben.type(' Go.'); },
    expect: 'Note: all, [A]The call is on Thursday. Yes. Go.[B]\nNext line.',
  },
  // --- Offline ---
  {
    name: 'both typing while one is offline, then both going on',
    blocks: call(),
    act(ana, ben) {
      ana.at('p1', 0);
      ben.at('p1', CALL.length).away();
      ana.type('Note: ');
      ben.type(' Yes.');
      ben.back();
      together([ana, 'all, '], [ben, ' Go.']);
    },
    expect: 'Note: all, [A]The call is on Thursday. Yes. Go.[B]\nNext line.',
  },
  // --- Other blocks ---
  ...([
    ['a heading', { type: 'heading', attrs: { id: 'p1', level: 2 }, content: [{ type: 'text', text: CALL }] }],
    ['a list item', { type: 'bulletList', content: [
      { type: 'listItem', content: [paragraph('x', 'First')] }, { type: 'listItem', content: [paragraph('p1', CALL)] },
    ] }],
    ['the only item of a list', { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph('p1', CALL)] }] }],
    ['a checkbox item', { type: 'taskList', content: [
      { type: 'taskItem', attrs: { checked: false }, content: [paragraph('p1', CALL)] }, { type: 'taskItem', attrs: { checked: false }, content: [paragraph('x', 'First')] },
    ] }],
    ['a table cell', { type: 'table', content: [
      { type: 'tableRow', content: [{ type: 'tableCell', content: [paragraph('x', 'First')] }, { type: 'tableCell', content: [paragraph('p1', CALL)] }] },
    ] }],
    ['a quote', { type: 'blockquote', content: [paragraph('x', 'First'), paragraph('p1', CALL)] }],
    ['a toggle\'s title', { type: 'details', attrs: { open: true }, content: [
      { type: 'detailsSummary', content: [{ type: 'text', text: CALL }] }, { type: 'detailsContent', content: [paragraph('x', 'First')] },
    ] }],
    ['a toggle\'s text', { type: 'details', attrs: { open: true }, content: [
      { type: 'detailsSummary', content: [{ type: 'text', text: 'First' }] }, { type: 'detailsContent', content: [paragraph('p1', CALL)] },
    ] }],
    ['a code block', { type: 'codeBlock', attrs: { id: 'p1' }, content: [{ type: 'text', text: CALL }] }],
  ] as Array<[string, JSONContent]>).map(([what, block]): Case => ({
    name: `both typing in ${what}`,
    blocks: [block, paragraph('p2', 'End.')],
    act(ana, ben) { const where = what === 'a toggle\'s title' ? 'summary' : 'p1'; ana.at(where, 0); ben.at(where, CALL.length); together([ana, 'Please note: '], [ben, ' Bring the price list.']); },
    expect: `${['a list item', 'a table cell', 'a quote', 'a toggle\'s text'].includes(what) ? 'First\n' : ''}Please note: [A]The call is on Thursday. Bring the price list.[B]${['a checkbox item', 'a toggle\'s title'].includes(what) ? '\nFirst' : ''}\nEnd.`,
  })),
];

/** Runs one case in this page: the text with both cursors, and whether each person sees the other's cursor in its place. */
export async function run(name: string): Promise<{ text: string; anaSeesBen: boolean; benSeesAna: boolean }> {
  const { blocks, act } = cases.find((one) => one.name === name)!;
  const doc = openShared(blocks);
  // The editors finish setting up on the next task (a toggle opens then).
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  try {
    const [ana, ben] = doc.people as [Person, Person];
    act(ana, ben, doc);
    return { text: doc.text(), anaSeesBen: doc.drawnCaret(ana, ben) === ben.ends().head, benSeesAna: doc.drawnCaret(ben, ana) === ana.ends().head };
  } finally {
    doc.close();
  }
}
