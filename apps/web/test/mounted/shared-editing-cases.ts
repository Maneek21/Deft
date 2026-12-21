// What happens when two people edit one paragraph, case by case (ui-tests/shared-paragraph-typing-mounted.test.ts
// runs them in the browser). `expect` is the saved text with both cursors in it: [A] is Ana's, [B] is Ben's.
// [B>…>B] is what Ben has selected, [B<…<B] the same made backwards. After each case Ben types again.
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type { JSONContent } from '@tiptap/core';
import { openShared, paragraph, replaceBlock, restoreContent, type Person, type SharedDocument } from './shared-editing';

type Case = { name: string; blocks: JSONContent[]; act(ana: Person, ben: Person, doc: SharedDocument): void; expect: string; next?: string };

const CALL = 'The call is on Thursday.';
const call = () => [paragraph('p1', CALL), paragraph('p2', 'Next line.')];

/** Both people type at the same time, a letter each in turn. */
function together(first: [Person, string], second: [Person, string]): void {
  for (let i = 0; i < Math.max(first[1].length, second[1].length); i += 1) {
    for (const [person, text] of [first, second]) if (i < text.length) person.type(text[i]!);
  }
}

/**
 * One line with Ben's cursor or selection marked in it, and the same line after `act`; ↵ is a line break, @ a mention.
 * Ana ends in the next line.
 */
function line(name: string, was: string, act: Case['act'], expect: string, next = '#'): Case {
  const ends: number[] = [];
  const text = was.replace(/\[B\]|\[B[<>]|[<>]B\]/g, (mark, at: number) => {
    ends.push(at - ends.length * 3);
    return '';
  });
  const content = text.split(/([↵@])/).map((part) => (part === '↵' ? { type: 'hardBreak' } : part === '@' ? { type: 'nativeMention', attrs: { kind: 'person', id: 'u-cy' } } : part));
  if (was.includes('[B<')) ends.reverse();
  return {
    name, next,
    blocks: [paragraph('p1', ...content), paragraph('p2', 'Next line.')],
    act(ana, ben, doc) { ben.at('p1', ends[0]!, ends[1]); act(ana, ben, doc); ana.at('p2', 0); },
    expect: `${expect}\n[A]Next line.`,
  };
}

/**
 * Words replaced with other words, in front of, behind and inside a cursor or a selection: typed letter by letter,
 * typed while offline, so that all of it arrives as one change, and written by an agent. `atOnce` is the result of the
 * last two where it differs: Ben's place inside the words is gone after the first letter. A held selection includes text
 * that takes the place of selected characters, even after the last character disappears.
 */
function replaced(where: string, was: string, words: string, text: string, expect: string, atOnce = expect): Case[] {
  const plain = was.replace(/\[B[\]<>]|[<>]B\]/g, '');
  return [
    line(`${where}, letter by letter`, was, (ana) => { ana.selectWords('p1', words).type(text); }, expect),
    line(`${where}, by someone who was offline`, was, (ana) => { ana.away().selectWords('p1', words).type(text).back(); }, atOnce),
    line(`${where}, by an agent`, was, (_ana, _ben, { server }) => { replaceBlock(server, paragraph('p1', plain.replace(words, text))); }, atOnce),
  ];
}

/** A single paste and a full block rewrite can both preserve the edges of a replaced word. */
function sameWord(prefix: string, old: string, replacement: string, suffix: string, next: string): Case[] {
  const was = `${prefix}[B>${old}>B]${suffix}`;
  const after = `${prefix}${replacement}`;
  const expect = `${prefix}[B>${replacement}>B]${suffix}`;
  const name = `replace selected ${old} with ${replacement}`;
  return [
    line(`${name}, typed`, was, (ana) => { ana.selectWords('p1', old).type(replacement); }, expect, next),
    line(`${name}, in one paste`, was, (ana) => {
      ana.selectWords('p1', old);
      ana.editor.view.dispatch(ana.editor.state.tr.insertText(replacement));
    }, expect, next),
    line(`${name}, by an agent`, was, (_ana, _ben, { server }) => {
      replaceBlock(server, paragraph('p1', after + suffix));
    }, expect, next),
  ];
}

function paste(person: Person, text: string): void {
  person.editor.view.dispatch(person.editor.state.tr.insertText(text));
}

const review = 'The quarterly review meeting with Sarah and David is scheduled for Thursday afternoon in Conference Room B to finalize the Q3 budget and timeline.';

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
    expect: 'two[B]one[A]\n',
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
    expect: 'Note: [A]The call is on [B>Thursday>B].\nNext line.',
  },
  {
    name: 'a selection made backwards over two paragraphs',
    blocks: call(),
    act(ana, ben) { ben.select(['p2', 4], ['p1', 4]); ana.at('p1', 0).type('So: '); ana.at('p2', 0).type('And: '); },
    expect: 'So: The [B<call is on Thursday.\nAnd: [A]Next<B] line.',
  },
  {
    name: 'a selection over two paragraphs',
    blocks: call(),
    act(ana, ben) { ben.select(['p1', 4], ['p2', 4]); ana.at('p1', 0).type('So: '); ana.at('p2', 0).type('And: '); },
    expect: 'So: The [B>call is on Thursday.\nAnd: [A]Next>B] line.',
  },
  {
    name: 'a selected picture',
    blocks: [...call(), { type: 'image', attrs: { id: 'i1', src: 'https://example.com/a.png' } }],
    act(ana, ben) { ben.selectNode('image'); ana.at('p1', 0).type('Note: '); ana.at('p2', 10).enter(); },
    expect: 'Note: The call is on Thursday.\nNext line.\n[A]\n[B>▣>B]\n',
  },
  {
    name: 'a selected mention',
    blocks: [paragraph('p1', 'Ask ', { type: 'nativeMention', attrs: { kind: 'person', id: 'u-cy' } }, ' about it.')],
    act(ana, ben) { ben.selectNode('nativeMention'); ana.at('p1', 0).type('Please: '); },
    expect: 'Please: [A]Ask [B>@>B] about it.',
  },
  // --- One character, one word and one sentence replaced ---
  ...replaced('a digit replaced in front of the cursor', 'Pay $50[B] today.', '0', '5', 'Pay $55[B] today.'),
  ...replaced('a digit replaced behind the cursor', 'Pay $[B]50 today.', '5', '7', 'Pay $[B]70 today.'),
  ...replaced('a digit replaced in front of a selection', 'Pay $50[B> today>B].', '0', '5', 'Pay $55[B> today>B].'),
  ...replaced('a digit replaced in front of a backwards selection', 'Pay $50[B< today<B].', '0', '5', 'Pay $55[B< today<B].'),
  ...replaced('a digit replaced behind a selection', 'Pay [B>$5>B]0 today.', '0', '5', 'Pay [B>$5>B]5 today.'),
  ...replaced('a digit replaced in the middle of a selection', 'Pay [B<$50 today<B].', '5', '7', 'Pay [B<$70 today<B].'),
  ...replaced('the first letter of a selection replaced', '[B>the call>B] is on Thursday.', 't', 'T', '[B>The call>B] is on Thursday.'),
  ...replaced('the last letter of a selection replaced', 'The [B>calk>B] is on Thursday.', 'k', 'l', 'The [B>call>B] is on Thursday.'),
  ...replaced('a word replaced in front of the cursor', 'The call[B] is on Thursday.', 'call', 'meeting', 'The meeting[B] is on Thursday.'),
  ...replaced('a word replaced behind the cursor', 'The [B]call is on Thursday.', 'call', 'meeting', 'The [B]meeting is on Thursday.'),
  ...replaced('a word replaced around the cursor', 'The ca[B]ll is on Thursday.', 'call', 'meeting', 'The [B]meeting is on Thursday.'),
  ...replaced('a word replaced in front of a selection', 'The call[B< is on Thursday<B].', 'call', 'meeting', 'The meeting[B< is on Thursday<B].'),
  ...replaced('a word replaced behind a selection', '[B>The >B]call is on Thursday.', 'call', 'meeting', '[B>The >B]meeting is on Thursday.'),
  ...replaced('a word replaced in the middle of a selection', '[B>The call is>B] on Thursday.', 'call', 'meeting', '[B>The meeting is>B] on Thursday.'),
  ...replaced('the selected word replaced', 'The [B>call>B] is on Thursday.', 'call', 'meeting', 'The [B>meeting>B] is on Thursday.'),
  ...replaced('the selected word replaced, selected backwards', 'The [B<call<B] is on Thursday.', 'call', 'meeting', 'The [B<meeting<B] is on Thursday.'),
  ...replaced('a word replaced that a selection starts in', 'The ca[B>ll is>B] on Thursday.', 'call', 'meeting', 'The meeting[B> is>B] on Thursday.'),
  ...replaced('a word replaced that a selection ends in', '[B>The ca>B]ll is on Thursday.', 'call', 'meeting', '[B>The >B]meeting is on Thursday.'),
  ...replaced('a word replaced around a selection', 'The c[B>al>B]l is on Thursday.', 'call', 'meeting', 'The meeting[B] is on Thursday.'),
  ...replaced('a sentence replaced in front of the cursor', 'It is late.[B] The call is on Thursday.', 'It is late.', 'We begin early.', 'We begin early.[B] The call is on Thursday.'),
  ...replaced('a sentence replaced behind the cursor', 'The call is on Thursday. [B]It is late.', 'It is late.', 'We begin early.', 'The call is on Thursday. [B]We begin early.'),
  ...replaced('a sentence replaced around the cursor', 'It is[B] late. The call is on Thursday.', 'It is late.', 'We begin early.', '[B]We begin early. The call is on Thursday.', 'We be[B]gin early. The call is on Thursday.'),
  ...replaced('a sentence replaced in front of a selection', 'It is late.[B> The call>B] is on Thursday.', 'It is late.', 'We begin early.', 'We begin early.[B> The call>B] is on Thursday.'),
  ...replaced('a sentence replaced behind a selection', 'The [B<call<B] is on Thursday. It is late.', 'It is late.', 'We begin early.', 'The [B<call<B] is on Thursday. We begin early.'),
  ...replaced('a sentence replaced in the middle of a selection', '[B>So. It is late. The call>B] is on Thursday.', 'It is late.', 'We begin early.', '[B>So. We begin early. The call>B] is on Thursday.'),
  ...replaced('the selected sentence replaced', '[B<It is late<B]. The call is on Thursday.', 'It is late', 'We begin early', '[B<We begin early<B]. The call is on Thursday.'),
  // The next key replaces the entire changed word, including a shared prefix or suffix.
  ...sameWord('Pay $', '100', '105', ' today.', '200'),
  ...sameWord('Call at 10:', '30', '35', ' today.', '45'),
  ...sameWord('Due ', '2026', '2027', '-12-21.', '2028'),
  ...sameWord('Pay $19.', '99', '95', ' today.', '75'),
  ...sameWord('Room B', '12', '15', ' is free.', '20'),
  ...sameWord('Pay ', '$50', '$99', ' today.', '€80'),
  ...sameWord('Due in ', '2025', '2026', '.', '2027'),
  ...sameWord('The ', 'boat', 'table', ' moved.', 'car'),
  ...sameWord('The ', 'call', 'ball', ' is on Thursday.', 'meeting'),
  ...sameWord('The ', 'cat', 'crocodile', ' sat.', 'dog'),
  ...sameWord('The ', 'cat', 'elephant', ' sat.', 'dog'),
  ...sameWord('Say ', '👋🏽', '👋🏻', ' hi', 'hello'),
  ...sameWord('Flag ', '🇮🇳', '🇮🇪', ' here', 'US'),
  ...sameWord('Family ', '👨‍👩‍👧‍👦', '👨‍👩‍👦', ' here', 'team'),
  ...sameWord('Face ', '😀', '😁', ' here', 'ok'),
  ...sameWord('The ', 'cafe\u0301', 'cafe\u0302', ' opens.', 'bar'),
  ...sameWord('', 'नमस्ते', 'नमस्कार', ' दुनिया', 'हैलो'),
  line('a paste next to a mention', '@ The [B>cat>B] sat.', (ana) => {
    ana.selectWords('p1', 'cat');
    ana.editor.view.dispatch(ana.editor.state.tr.insertText('crocodile'));
  }, '@ The [B>crocodile>B] sat.', 'dog'),
  line('a replacement typed offline with a shared ending', 'The [B<call<B] is on Thursday.', (ana) => {
    ana.away().selectWords('p1', 'call').backspace().type('ball').back();
  }, 'The [B<ball<B] is on Thursday.', 'meeting'),
  ...['We moved it is to Friday.', 'The meeting is on Friday.'].map((sentence) => line(
    `a selected sentence rewritten offline as "${sentence}"`, `[B>${CALL}>B]`, (ana) => {
      ana.away().selectWords('p1', CALL).backspace().type(sentence).back();
    }, `[B>${sentence}>B]`, 'Cancelled.',
  )),
  line('an emoji between two edits', 'Hello [B>😀>B] world', (_ana, _ben, { server }) => {
    replaceBlock(server, paragraph('p1', 'Hi 😀 earth'));
  }, 'Hi [B>😀>B] earth', '🎉'),
  line('an agent edits the first of two matching years', '202[B]5 2025.', (_ana, _ben, { server }) => {
    replaceBlock(server, paragraph('p1', '202all2025.'));
  }, '202[B]all2025.'),
  line('an agent leaves one copy of a repeated word', 'Note: the[B] the dog', (_ana, _ben, { server }) => {
    replaceBlock(server, paragraph('p1', 'Info: the dog'));
  }, 'Info: the[B] dog'),
  line('a selection stays on the original of a pasted word', 'Pay $50 [B>today>B].', (ana) => {
    ana.selectWords('p1', '$50 ').backspace().at('p1', 9);
    ana.editor.view.dispatch(ana.editor.state.tr.insertText(' or today'));
  }, 'Pay [B>today>B] or today.', 'now'),
  line('a cursor stays before the original of a pasted word', 'Note: [B]today.', (ana) => {
    ana.at('p1', 0, 6).backspace().at('p1', 5);
    ana.editor.view.dispatch(ana.editor.state.tr.insertText(' or today'));
  }, '[B]today or today.', 'Now: '),
  line('a word extended before an offline copy stays whole', 'foo [B>bar>B] baz', (ana) => {
    ana.away().at('p1', 0, 3).backspace().at('p1', 4);
    ana.editor.view.dispatch(ana.editor.state.tr.insertText('xyz bar'));
    ana.back();
  }, ' [B>barxyz>B] bar baz', 'NEW'),
  line('a repeated letter pasted after the cursor', 'Hello x[B]ba', (ana) => {
    ana.at('p1', 6, 7).backspace().at('p1', 7);
    ana.editor.view.dispatch(ana.editor.state.tr.insertText('zb'));
  }, 'Hello [B]bzba'),
  line('a failed cursor lookup still shows and saves the incoming text', 'Hello[B] world', (ana, ben) => {
    const { mapping } = ySyncPluginKey.getState(ben.editor.state)!.binding;
    const visit = mapping.forEach;
    let failed = false;
    mapping.forEach = () => {
      mapping.forEach = visit;
      failed = true;
      throw new Error('Failed cursor lookup');
    };
    ana.at('p1', 0);
    ana.editor.view.dispatch(ana.editor.state.tr.insertText('IMPORTANT REMOTE EDIT '));
    if (!failed) throw new Error('The cursor lookup did not run');
  }, 'IMPOR[B]TANT REMOTE EDIT Hello world', '!'),
  // --- Text added at the edge of a selection stays out of it ---
  line('words typed at both edges of a selection', 'The [B>call>B] is on Thursday.', (ana) => { ana.at('p1', 8).type(' to Cy'); ana.at('p1', 4).type('first '); }, 'The first [B>call>B] to Cy is on Thursday.'),
  line('words added at both edges of a selection by an agent', 'The [B<call<B] is on Thursday.', (_ana, _ben, { server }) => { replaceBlock(server, paragraph('p1', 'The first call to Cy is on Thursday.')); }, 'The first [B<call<B] to Cy is on Thursday.'),
  // --- Several changes at once ---
  line('an agent changes a word on each side of the cursor', 'The call[B] is on Thursday.', (_ana, _ben, { server }) => { replaceBlock(server, paragraph('p1', 'Our first call is on Friday.')); }, 'Our first call[B] is on Friday.'),
  line('an agent changes a word on each side of a selection', 'The [B>call>B] is on Thursday, not Friday.', (_ana, _ben, { server }) => { replaceBlock(server, paragraph('p1', 'So: the call is on Monday, not Sunday.')); }, 'So: the [B>call>B] is on Monday, not Sunday.'),
  line('several changes arrive together', 'The call[B] is on Thursday.', (ana) => {
    ana.away().selectWords('p1', 'Thursday').type('Friday');
    ana.at('p1', 0).type('So: ').selectWords('p1', 'The').type('Our');
    ana.at('p1', 0).mention('u-cy').back();
  }, '@So: Our call[B] is on Friday.'),
  line('several changes arrive together around a selection', 'The [B<call is<B] on Thursday.', (ana) => {
    ana.away().at('p1', 11).lineBreak().type('now ');
    ana.at('p1', 4).type('big ').at('p1', 0).lineBreak().back();
  }, '↵The big [B<call is<B]↵now  on Thursday.'),
  // --- A line break or a mention is moved ---
  line('a mention moved to in front of the cursor', 'Hello world[B] @.', (ana) => { ana.moveInline('p1', 5); }, 'Hello@ world[B] .'),
  line('a line break moved to in front of a selection', 'Hello [B>world>B] ↵there.', (ana) => { ana.moveInline('p1', 2); }, 'He↵llo [B>world>B] there.'),
  line('a line break moved inside a word', 'The c[B>al>B]↵l is on.', (ana) => { ana.moveInline('p1', 5); }, 'The c↵[B>al>B]l is on.'),
  line('a mention put into a selected word', 'The [B<call<B] is on.', (ana) => { ana.at('p1', 6).mention('u-cy'); }, 'The [B<ca@ll<B] is on.'),
  line('a mention moved to behind the cursor', '@ Hello[B] world.', (ana) => { ana.moveInline('p1', 12); }, ' Hello[B] world@.'),
  line('a second mention stays selected when the first one moves', 'pri[B<c@e late would of@<B].', (ana) => {
    ana.moveInline('p1', 13);
  }, 'pri[B<ce late wo@uld of@<B].'),
  line('a line break moves from the edge of a selection into it', 'To? [B<Thursday↵<B]?', (ana) => {
    ana.moveInline('p1', 5);
  }, 'To? [B<T↵hursday<B]?'),
  line('undo restores a longer word before a line break and a new copy', '[B>an↵>B]d?', (ana) => {
    ana.at('p1', 1, 5).backspace().away().undo().at('p1', 5).type('a').back();
  }, '[B>an>B]↵d?a'),
  line('a new line break after several edits leaves the replaced first letter out', 'a tw[B>o that.>B]', (ana) => {
    ana.away().selectWords('p1', 'that').type('planned').at('p1', 14).lineBreak()
      .selectWords('p1', 'planned').type('would').selectWords('p1', 'two').type('to').back();
  }, 'a to[B> would.>B]↵'),
  line('a mention cut and pasted by someone who was offline', 'Hello world[B] @.', (ana) => { ana.away().at('p1', 13).backspace().at('p1', 5).mention('u-cy').back(); }, 'Hello@ world[B] .'),
  // --- Taken back while offline ---
  ...([
    ['the cursor', 'The call[B] is on Thursday.', 'The [B] on Thursday.'],
    ['a selection', 'The [B>call>B] is on Thursday.', 'The [B] on Thursday.'],
    ['a backwards selection', 'The [B<call<B] is on Thursday.', 'The [B] on Thursday.'],
  ] as const).flatMap(([what, was, gone]) => [
    line(`words at ${what} deleted and brought back offline`, was, (ana) => { ana.away().selectWords('p1', 'call is').backspace().undo().back(); }, was),
    line(`words at ${what} deleted, brought back and deleted again offline`, was, (ana) => { ana.away().selectWords('p1', 'call is').backspace().undo().redo().back(); }, gone),
    line(`words at ${what} deleted and brought back offline, with a change on each side`, was, (ana) => {
      ana.away().selectWords('p1', 'call is').backspace().undo().at('p1', 0).type('So: ').selectWords('p1', 'Thursday').type('Friday').back();
    }, `So: ${was.replace('Thursday', 'Friday')}`),
  ]),
  line('words in a selection deleted and brought back offline, with more typed behind them', 'The [B>call>B] is on Thursday.', (ana) => { ana.away().selectWords('p1', 'call').backspace().undo().at('p1', 8).type('s and talks').back(); }, 'The [B>calls>B] and talks is on Thursday.'),
  // --- A whole word or character should never become a selected fragment ---
  ...sameWord('The ', 'cat', 'caterpillar', ' sat.', 'dog'),
  ...sameWord('The ', 'cat', 'tomcat', ' sat.', 'dog'),
  ...sameWord('Pay ', '$50', '$500', ' today.', '€80'),
  ...sameWord('Review ', 'budget', 'budgets', ' now.', 'costs'),
  ...([
    ['The [B>call >B]is on Thursday.', 'call', 'ball', 'The [B>ball >B]is on Thursday.', 'meeting '],
    ['The [B>cat >B]sat.', 'cat', 'elephant', 'The [B>elephant >B]sat.', 'dog '],
    ['Due in[B< 2025<B].', '2025', '2026', 'Due in[B< 2026<B].', ' 2027'],
    ['Pay [B>$19.99>B] today.', '$19.99', '$19.50', 'Pay [B>$19.50>B] today.', '$25'],
    ['Value [B>3.14>B].', '3.14', '3.25', 'Value [B>3.25>B].', '4.75'],
    ['Release [B>v1.2.3>B].', 'v1.2.3', 'v1.2.4', 'Release [B>v1.2.4>B].', 'v2.0.0'],
    ['Date [B>21.12.2025>B].', '21.12.2025', '21.12.1999', 'Date [B>21.12.1999>B].', '01.01.2030'],
    ['Due in [B>2025>B].', '2025', '2030', 'Due in [B>2030>B].', '2027'],
    ['The [B>call is>B] on Thursday.', 'call', 'ball', 'The [B>ball is>B] on Thursday.', 'meeting was'],
    ['Due [B<in 2025<B].', '2025', '2026', 'Due [B<in 2026<B].', 'tomorrow'],
    ['Meet [B>Monday at noon>B].', 'Monday', 'Friday', 'Meet [B>Friday at noon>B].', 'Tuesday'],
    ['See [B>the cat>B] sat.', 'cat', 'crocodile', 'See [B>the crocodile>B] sat.', 'a dog'],
    ['[B>Use 🇮🇳>B] today', '🇮🇳', '🇮🇪', '[B>Use 🇮🇪>B] today', 'US'],
    ['[B>Great work 🎉 on the launch!>B]', 'launch', 'release', '[B>Great work 🎉 on the release!>B]', 'Replaced.'],
  ] as const).map(([was, word, text, expect, next]) => line(
    `paste ${text} over ${word} in ${was}`, was, (ana) => { paste(ana.selectWords('p1', word), text); }, expect, next,
  )),
  line('an emoji inside a sentence stays selected during typing', '[B>Hello 😀 world.>B]', (ana) => {
    ana.at('p1', 9).type('big ');
  }, '[B>Hello 😀 big world.>B]', 'Bye.'),
  line('Backspace then a key inside a price without selecting the currency', 'Pay $[B<100<B] today.', (ana) => {
    ana.at('p1', 8).backspace().type('5');
  }, 'Pay $[B<105<B] today.', '200'),
  line('a prefix typed one letter at a time stays outside the selection', 'Pay [B>50>B] now.', (ana) => {
    ana.at('p1', 4).type('about ');
  }, 'Pay about [B>50>B] now.', '80'),
  line('the last word of a backwards selection is retyped', 'Send [B<the plan to Ana<B] today.', (ana) => {
    ana.at('p1', 20).backspace(3).type('Bob');
  }, 'Send [B<the plan to Bob<B] today.', 'it'),
  line('the first word of a selection is retyped', 'Send [B>the plan to Ana>B] today.', (ana) => {
    ana.at('p1', 8).backspace(3).type('our');
  }, 'Send [B>our plan to Ana>B] today.', 'it'),
  line('an empty selection follows the gap until it is filled', 'Meet [B<May<B] now.', (ana) => {
    ana.selectWords('p1', 'May').backspace().at('p1', 0).type('Hi: ').at('p1', 9).type('Bob');
  }, 'Hi: Meet [B<Bob<B] now.', 'Jo'),
  line('a local move cancels the empty selection', 'Meet [B>May>B] now.', (ana, ben) => {
    ana.selectWords('p1', 'May').backspace();
    ben.at('p1', 0).at('p1', 5);
    ana.at('p1', 5).type('Bob');
  }, 'Meet [B]Bob now.', 'Jo'),
  line('a word added after a replacement stays outside the selection', 'Pay [B>100>B] now.', (ana) => {
    ana.selectWords('p1', '100').type('250').type(' euros');
  }, 'Pay [B>250>B] euros now.', '200'),
  line('offline edits on both sides of a space stay separate', 'Pay $[B<100<B] now.', (ana) => {
    ana.away().selectWords('p1', '100').type('250').type(' euros').back();
  }, 'Pay $[B<250<B] euros now.', '200'),
  {
    name: 'both ends of a backwards selection across paragraphs are retyped',
    blocks: [paragraph('p1', 'Dear Ana,'), paragraph('p2', 'Today at noon.')],
    act(ana, ben) {
      ben.select(['p2', 5], ['p1', 5]);
      ana.selectWords('p1', 'Ana').type('Bob').selectWords('p2', 'Today').type('Tomorrow').at('p2', 12);
    },
    expect: 'Dear [B<Bob,\nTomorrow<B] at [A]noon.',
  },
  // --- A single update can contain both a replacement and more writing after it. ---
  line('offline writing after a price stays outside a backwards selection', 'Pay $[B<100<B].', (ana) => {
    ana.away().selectWords('p1', '100').type('250 by Friday').back();
  }, 'Pay $[B<250<B] by Friday.', '5'),
  line('new sentences after a price at the end of a paragraph stay out', 'Pay $[B>100>B]', (ana) => {
    ana.away().selectWords('p1', '100').type('250 for the team. Please confirm.').back();
  }, 'Pay $[B>250>B] for the team. Please confirm.', '5'),
  line('a price and more text pasted before a comma', 'Pay $[B>100>B], ok.', (ana) => {
    paste(ana.selectWords('p1', '100'), '250 euros');
  }, 'Pay $[B>250>B] euros, ok.', '5'),
  line('a corrected word ending followed by another word in one update', 'Send [B>today>B].', (ana) => {
    ana.away().at('p1', 10).backspace().type('8 list').back();
  }, 'Send [B>toda8>B] list.', 'it'),
  line('an agent replaces a number and adds a sentence', 'Pay $[B>100>B].', (_ana, _ben, { server }) => {
    replaceBlock(server, paragraph('p1', 'Pay $250 by Friday. Please confirm.'));
  }, 'Pay $[B>250>B] by Friday. Please confirm.', '5'),
  line('correcting a prefix with Backspace leaves it outside the selection', 'Pay [B>50>B] now.', (ana) => {
    ana.at('p1', 4).type('ax').backspace().type('bout ');
  }, 'Pay about [B>50>B] now.', '80'),
  line('a typed replacement phrase before a space stays selected', 'Send [B<the plan<B] today.', (ana) => {
    ana.selectWords('p1', 'the plan').type('our goal');
  }, 'Send [B<our goal<B] today.', 'it'),
  line('the end of a selected phrase is replaced with two words', 'Send [B>the plan to Ana>B] today.', (ana) => {
    ana.selectWords('p1', 'to Ana').type('at six');
  }, 'Send [B>the plan at six>B] today.', 'it'),
  line('Backspace through a space and retype a phrase', 'Send [B>the plan to Ana>B] today.', (ana) => {
    ana.at('p1', 20).backspace(6).type('at six');
  }, 'Send [B>the plan at six>B] today.', 'it'),
  line('a typed prefix starts with the first selected letter', 'The [B>plan>B] works.', (ana) => {
    ana.at('p1', 4).type('previous ');
  }, 'The previous [B>plan>B] works.', 'draft'),
  line('typing the next digit again in a partial selection', 'Room B[B<12<B] is free.', (ana) => {
    ana.at('p1', 7).backspace().type('2');
  }, 'Room B[B<22<B] is free.', '99'),
  line('an interior paste duplicates the start of a selected word', 'I have [B>an>B] idea.', (ana) => {
    paste(ana.at('p1', 8), ' a');
  }, 'I have [B>a an>B] idea.', 'one'),
  line('editing the first of two equal digits then deleting the other', 'Pay $[B>99>B] today.', (ana) => {
    ana.at('p1', 6).backspace().type('5').at('p1', 7).backspace();
  }, 'Pay $[B>5>B] today.', '80'),
  line('a year corrected with Backspace', 'Due in [B>2025>B].', (ana) => {
    ana.at('p1', 11).backspace().type('6');
  }, 'Due in [B>2026>B].', '2027'),
  line('a date corrected with Backspace', 'Due [B>2025-12-21>B].', (ana) => {
    ana.at('p1', 5).backspace().type('2');
  }, 'Due [B>2025-12-21>B].', 'tomorrow'),
  line('a price corrected with two Backspaces', 'Pay [B<$150<B] today.', (ana) => {
    ana.at('p1', 8).backspace(2).type('99');
  }, 'Pay [B<$199<B] today.', '€80'),
  line('cents corrected with two Backspaces and two keys', 'Pay [B>$19.99>B] today.', (ana) => {
    ana.at('p1', 10).backspace(2).type('50');
  }, 'Pay [B>$19.50>B] today.', '$25'),
  line('the first letter corrected with Backspace', 'The [B>call>B] is on Thursday.', (ana) => {
    ana.at('p1', 5).backspace().type('b');
  }, 'The [B>ball>B] is on Thursday.', 'meeting'),
  line('a shortened word stays selected', 'I have [B>an>B] idea.', (ana) => { ana.at('p1', 9).backspace(); }, 'I have [B>a>B] idea.', 'one'),
  line('a shortened number stays selected', 'Step [B>10>B].', (ana) => { ana.at('p1', 7).backspace(); }, 'Step [B>1>B].', '2'),
  // --- Text recreated in a whole-block rewrite ---
  ...(['executive', 'monthly'] as const).map((period) => {
    const changed = review.replace('quarterly', period).replace('timeline', period === 'monthly' ? 'roadmap' : 'schedule');
    const selected = (text: string) => text.replace('Thursday', '[B>Thursday>B]');
    return line(`an agent changes both ends of a long paragraph to a ${period} review`, selected(review), (_ana, _ben, { server }) => {
      replaceBlock(server, paragraph('p1', changed));
    }, selected(changed), 'Friday');
  }),
  line('the cursor between two distant edits', review.replace('Thursday', 'Thursday[B]'), (_ana, _ben, { server }) => {
    replaceBlock(server, paragraph('p1', review.replace('quarterly', 'monthly').replace('timeline', 'roadmap')));
  }, review.replace('quarterly', 'monthly').replace('timeline', 'roadmap').replace('Thursday', 'Thursday[B]'), ' (confirmed)'),
  line('a word outweighs a dash and space', '- [B>Budget>B] approved.', (_ana, _ben, { server }) => {
    replaceBlock(server, paragraph('p1', 'Budget - Q3 approved.'));
  }, '[B>Budget>B] - Q3 approved.', 'Plan'),
  line('a name outweighs parentheses', '(1) [B>Sarah>B] leads.', (_ana, _ben, { server }) => {
    replaceBlock(server, paragraph('p1', 'Sarah (2) leads.'));
  }, '[B>Sarah>B] (2) leads.', 'Maya'),
  line('a surviving letter before a comma', 'item a[B], idea, end', (ana) => {
    ana.away().at('p1', 5).type('new ').selectWords('p1', ', idea').backspace().back();
  }, 'item new a[B], end'),
  line('a partial selection stays on the first repeated letter', 'foo [B>a>B]xya bar', (ana) => {
    ana.away().at('p1', 4).type('Z').selectWords('p1', 'xya').backspace().back();
  }, 'foo Z[B>a>B] bar'),
  line('the last letter of an extended word is a copy', 'cat [B>a>B] dog', (ana) => {
    ana.away().selectWords('p1', 'cat ').backspace().type('fox ').at('p1', 5).type('la').back();
  }, 'fox [B>ala>B] dog'),
  line('a paste after a space stays behind the cursor', 'old[B] next', (ana) => {
    paste(ana.selectWords('p1', 'old').backspace().at('p1', 1), 'big ');
  }, '[B] big next'),
  line('a final mention stays selected when an earlier one moves', '@ Hello [B>@>B]', (ana) => {
    ana.moveInline('p1', 4);
  }, ' Hel@lo [B>@>B]'),
  line('an offline replacement after a mention', 'The @ [B>call is>B].', (ana) => {
    ana.away().selectWords('p1', 'call').backspace().type('ball').back();
  }, 'The @ [B>ball is>B].', 'meeting was'),
  // --- A local move ends tracking, even at a temporarily empty selection ---
  line('moving away and back ends cursor tracking', 'The [B>call>B] is.', (ana, ben) => {
    paste(ana.selectWords('p1', 'call'), 'meeting');
    ben.at('p1', 0).at('p1', 11);
    ana.at('p1', 11).type(' room');
  }, 'The meeting[B] room is.'),
  line('collapsing a selection locally ends cursor tracking', 'The [B>call>B] is.', (ana, ben) => {
    ana.selectWords('p1', 'The ').backspace();
    ben.at('p1', 0);
    ana.at('p1', 0).type('Our ');
  }, '[B]Our call is.'),
  {
    name: 'a held selection survives an edit in another paragraph',
    blocks: [paragraph('p1', 'First.'), paragraph('p2', 'The call is.')],
    act(ana, ben) {
      ben.selectWords('p2', 'call');
      paste(ana.selectWords('p2', 'call'), 'meeting');
      ana.at('p1', 6).type(' More text.').at('p2', 11).type(' tomorrow');
    },
    expect: 'First. More text.\nThe [B>meeting>B] tomorrow[A] is.',
  },
  // --- The paragraph becomes another kind of block ---
  ...([
    ['a heading', (ana) => { ana.editor.commands.toggleHeading({ level: 2 }); }],
    ['a list', (ana) => { ana.editor.commands.toggleBulletList(); }],
    ['a list with checkboxes', (ana) => { ana.editor.commands.toggleTaskList(); }],
    ['a quote', (ana) => { ana.editor.commands.toggleBlockquote(); }],
    ['a code block', (ana) => { ana.editor.commands.toggleCodeBlock(); }],
  ] as Array<[string, (ana: Person) => void]>).flatMap(([kind, toggle]) => [
    line(`the paragraph becomes ${kind}`, 'The call[B] is on Thursday.', (ana, ben) => { ana.at('p1', 2); toggle(ana); ben.type(' now'); }, 'The call now[B] is on Thursday.'),
    line(`the paragraph becomes ${kind}, with a selection in it`, 'The call is [B<on Thursday<B].', (ana) => { ana.at('p1', 2); toggle(ana); }, 'The call is [B<on Thursday<B].'),
    line(`${kind} becomes a paragraph again`, 'The call is on Thursday.[B]', (ana, ben) => { ana.at('p1', 2); toggle(ana); toggle(ana); ben.type(' Yes.'); }, 'The call is on Thursday. Yes.[B]'),
    line(`the paragraph becomes ${kind} and is changed, by someone who was offline`, 'The call[B] is on Thursday.', (ana) => {
      ana.away().at('p1', 0).type('So: ');
      toggle(ana);
      ana.selectWords('p1', 'Thursday').type('Friday').back();
    }, 'So: The call[B] is on Friday.'),
  ]),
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
    name: 'Enter at the start and a title above, with a word changed, by someone who was offline',
    blocks: call(),
    act(ana, ben) { ben.at('p1', 11, 4); ana.away().selectWords('p1', 'Thursday').type('Friday').at('p1', 0).enter().at('p1', 0).type('Title').back(); },
    expect: '\nTitle[A]The [B<call is<B] on Friday.\nNext line.',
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
    expect: 'So: The call is on [B>Thursday>B].\n[A]Next line.',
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

/** What is saved when Ben types at the end of a case. */
const typedOver = (expect: string, next: string) => expect.replace(/\[A[\]<>]|[<>]A\]/g, '').replace(/\[B\]|\[B([<>]).*?\1B\]/s, () => next);

/**
 * Runs one case in this page: the text with both cursors, whether each person sees the other's cursor in its place, and
 * what is saved when Ben types again.
 */
export async function run(name: string): Promise<{ text: string; anaSeesBen: boolean; benSeesAna: boolean; typed: string; typedExpect: string }> {
  const { blocks, act, expect, next = '#' } = cases.find((one) => one.name === name)!;
  const doc = openShared(blocks);
  // The editors finish setting up on the next task (a toggle opens then).
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  try {
    const [ana, ben] = doc.people as [Person, Person];
    act(ana, ben, doc);
    const seen = { text: doc.text(), anaSeesBen: doc.drawnCaret(ana, ben) === ben.ends().head, benSeesAna: doc.drawnCaret(ben, ana) === ana.ends().head };
    ben.type(next);
    return { ...seen, typed: doc.text().replace(/\[[AB][\]<>]|[<>][AB]\]/g, ''), typedExpect: typedOver(expect, next) };
  } finally {
    doc.close();
  }
}
