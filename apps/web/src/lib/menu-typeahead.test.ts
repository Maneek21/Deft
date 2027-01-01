import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EMPTY_TYPEAHEAD_STATE,
  isEditableElement,
  nextMenuTypeaheadMatch,
  normalizeMenuLabel,
  type MenuTypeaheadEntry,
  type MenuTypeaheadState,
} from './menu-typeahead';

function typeSequence(
  entries: readonly MenuTypeaheadEntry[],
  startIndex: number,
  strokes: ReadonlyArray<{ ch: string; at: number }>,
) {
  let index = startIndex;
  let state: MenuTypeaheadState = EMPTY_TYPEAHEAD_STATE;
  const visited: Array<number | null> = [];
  const handled: boolean[] = [];
  for (const stroke of strokes) {
    const result = nextMenuTypeaheadMatch(entries, index, stroke.ch, state, stroke.at);
    state = result.state;
    visited.push(result.index);
    handled.push(result.handled);
    if (result.index !== null) index = result.index;
  }
  return { index, state, visited, handled };
}

test('letters within half a second build a prefix; after a pause a new word starts', () => {
  const entries: MenuTypeaheadEntry[] = [
    { label: 'Alpha' },
    { label: 'Mail' },
    { label: 'Marketing' },
    { label: 'Media' },
  ];
  const run = typeSequence(entries, 0, [
    { ch: 'm', at: 100 },
    { ch: 'a', at: 220 },
    { ch: 'r', at: 340 },
  ]);
  assert.deepEqual(run.visited, [1, 1, 2]);
  assert.deepEqual(run.handled, [true, true, true]);

  // After a pause longer than half a second, "a" starts a new search from the current entry.
  const afterPause = nextMenuTypeaheadMatch(entries, run.index, 'a', run.state, 1000);
  assert.equal(afterPause.index, 0);
  assert.equal(afterPause.handled, true);
});

test('repeating the same single letter cycles through matching entries and wraps around', () => {
  const entries: MenuTypeaheadEntry[] = [
    { label: 'Alpha' },
    { label: 'Marketing' },
    { label: 'Media' },
    { label: 'Music' },
  ];
  // Rapid repeats within 500 ms.
  const rapid = typeSequence(entries, 0, [
    { ch: 'm', at: 0 },
    { ch: 'm', at: 120 },
    { ch: 'm', at: 240 },
    { ch: 'm', at: 360 },
  ]);
  assert.deepEqual(rapid.visited, [1, 2, 3, 1]);

  // Slow repeats after 500 ms also advance and wrap.
  const slow = typeSequence(entries, 0, [
    { ch: 'm', at: 0 },
    { ch: 'm', at: 700 },
    { ch: 'm', at: 1400 },
    { ch: 'm', at: 2100 },
  ]);
  assert.deepEqual(slow.visited, [1, 2, 3, 1]);

  // An entry that starts with the doubled letter takes its turn like the others.
  const withDoubled: MenuTypeaheadEntry[] = [
    { label: 'Alpha' },
    { label: 'Marketing' },
    { label: 'Mma' },
    { label: 'Music' },
  ];
  const doubled = typeSequence(withDoubled, 0, [
    { ch: 'm', at: 0 },
    { ch: 'm', at: 100 },
    { ch: 'm', at: 200 },
  ]);
  assert.deepEqual(doubled.visited, [1, 2, 3]);

  const names: MenuTypeaheadEntry[] = [{ label: 'Aaron' }, { label: 'Abby' }, { label: 'Amy' }, { label: 'Ben' }];
  const press = (word: string) => typeSequence(names, 3, [...word].map((ch, i) => ({ ch, at: i * 100 }))).visited;
  assert.deepEqual(press('aaaa'), [0, 1, 2, 0], 'every entry with that letter is reached');
  assert.deepEqual(press('aar'), [0, 1, 0], 'a word that starts with the letter twice is still found');
});

test('a sign that finds nothing keeps its meaning elsewhere on the page; a letter stays with the menu', () => {
  const entries: MenuTypeaheadEntry[] = [{ label: 'Alpha' }, { label: '#general' }];
  const press = (ch: string) => nextMenuTypeaheadMatch(entries, 0, ch, EMPTY_TYPEAHEAD_STATE, 0);
  assert.deepEqual([press('?').handled, press('?').index], [false, null]);
  assert.deepEqual([press('#').handled, press('#').index], [true, 1]);
  assert.deepEqual([press('z').handled, press('z').index], [true, null]);
  assert.deepEqual(typeSequence(entries, 0, [{ ch: 'a', at: 0 }, { ch: '?', at: 100 }]).handled, [true, false], 'also right after a letter');
});

test('case, accents and non-Latin scripts match cleanly', () => {
  const entries: MenuTypeaheadEntry[] = [
    { label: 'Alpha' },
    { label: 'Éclair' },
    { label: 'Email' },
    { label: 'Équipe' },
    { label: 'Über' },
    { label: 'आपकी स्वीकृति' },
  ];
  assert.equal(typeSequence(entries, 0, [{ ch: 'e', at: 0 }, { ch: 'q', at: 100 }]).index, 3);
  assert.equal(typeSequence(entries, 0, [{ ch: 'É', at: 0 }, { ch: 'Q', at: 100 }]).index, 3);
  assert.equal(typeSequence(entries, 0, [{ ch: 'u', at: 0 }, { ch: 'b', at: 100 }]).index, 4);
  assert.equal(typeSequence(entries, 0, [{ ch: 'आ', at: 0 }, { ch: 'प', at: 100 }]).index, 5);
  // Repeated letter cycling ignores case and accents.
  const cycled = typeSequence(entries, 0, [
    { ch: 'e', at: 0 },
    { ch: 'E', at: 100 },
    { ch: 'é', at: 200 },
    { ch: 'e', at: 300 },
  ]);
  assert.deepEqual(cycled.visited, [1, 2, 3, 1]);
});

test('leading spaces, hash and emoji do not block typing, while paths match from the visible start', () => {
  assert.equal(normalizeMenuLabel('   Marketing'), 'marketing');
  assert.equal(normalizeMenuLabel('#general'), 'general');
  assert.equal(normalizeMenuLabel('🔒 Security'), 'security');
  assert.equal(normalizeMenuLabel('🇺🇸 English'), 'english');
  assert.equal(normalizeMenuLabel('Engineering / Backend'), 'engineering / backend');

  const entries: MenuTypeaheadEntry[] = [
    { label: 'Top of the drive' },
    { label: '  Indented' },
    { label: '#general' },
    { label: '📁 Reports' },
    { label: 'Engineering / Backend' },
    { label: 'Engineering / Frontend' },
  ];
  assert.equal(typeSequence(entries, 0, [{ ch: 'i', at: 0 }, { ch: 'n', at: 100 }]).index, 1);
  assert.equal(typeSequence(entries, 0, [{ ch: 'g', at: 0 }, { ch: 'e', at: 100 }]).index, 2);
  assert.equal(typeSequence(entries, 0, [{ ch: '#', at: 0 }, { ch: 'g', at: 100 }]).index, 2);
  assert.equal(typeSequence(entries, 0, [{ ch: 'r', at: 0 }, { ch: 'e', at: 100 }]).index, 3);
  assert.equal(
    typeSequence(entries, 0, [...'engineering / f'].map((ch, i) => ({ ch, at: i * 50 }))).index,
    5,
  );
});

test('disabled entries are skipped just like arrow navigation', () => {
  const entries: MenuTypeaheadEntry[] = [
    { label: 'Alpha' },
    { label: 'Marketing', disabled: true },
    { label: 'Media' },
    { label: 'Music', disabled: true },
    { label: 'Metrics' },
    { label: 'OnlyDisabled', disabled: true },
  ];
  const cycled = typeSequence(entries, 0, [
    { ch: 'm', at: 0 },
    { ch: 'm', at: 100 },
    { ch: 'm', at: 200 },
  ]);
  assert.deepEqual(cycled.visited, [2, 4, 2]);
  assert.equal(typeSequence(entries, 0, [{ ch: 'm', at: 0 }, { ch: 'a', at: 100 }]).visited[1], null);
  assert.equal(nextMenuTypeaheadMatch(entries, 0, 'o', EMPTY_TYPEAHEAD_STATE, 0).index, null);
});

test('space inside a running word belongs to the word; space alone is left untouched', () => {
  const entries: MenuTypeaheadEntry[] = [
    { label: 'Alpha' },
    { label: 'Mar A' },
    { label: 'Mar K' },
    { label: 'Marketing' },
  ];
  // Space without an active word is not handled so the button selects as before.
  const idle = nextMenuTypeaheadMatch(entries, 1, ' ', EMPTY_TYPEAHEAD_STATE, 100);
  assert.equal(idle.handled, false);
  assert.equal(idle.index, null);

  // Space inside a running word extends the query and finds "Mar K".
  const spaced = typeSequence(entries, 0, [
    { ch: 'm', at: 100 },
    { ch: 'a', at: 180 },
    { ch: 'r', at: 260 },
    { ch: ' ', at: 340 },
    { ch: 'k', at: 420 },
  ]);
  assert.deepEqual(spaced.visited, [1, 1, 1, 1, 2]);
  assert.deepEqual(spaced.handled, [true, true, true, true, true]);

  // Once the pause expires, Space is again left untouched.
  const expired = nextMenuTypeaheadMatch(entries, spaced.index, ' ', spaced.state, 1100);
  assert.equal(expired.handled, false);
  assert.equal(expired.index, null);
});

test('focus on the menu container starts from the first entry, and editable elements are recognized', () => {
  const entries: MenuTypeaheadEntry[] = [
    { label: 'Marketing' },
    { label: 'Media' },
  ];
  const fromContainer = nextMenuTypeaheadMatch(entries, -1, 'm', EMPTY_TYPEAHEAD_STATE, 0);
  assert.equal(fromContainer.index, 0);

  const makeEl = (tag: string, contentEditable = false, matchSelector = false) => ({
    tagName: tag,
    isContentEditable: contentEditable,
    closest: () => (matchSelector ? {} : null),
  });
  assert.equal(isEditableElement(makeEl('INPUT', false, true) as unknown as EventTarget), true);
  assert.equal(isEditableElement(makeEl('TEXTAREA', false, true) as unknown as EventTarget), true);
  assert.equal(isEditableElement(makeEl('DIV', true, false) as unknown as EventTarget), true);
  assert.equal(isEditableElement(makeEl('BUTTON', false, false) as unknown as EventTarget), false);
  assert.equal(isEditableElement(null), false);
});
