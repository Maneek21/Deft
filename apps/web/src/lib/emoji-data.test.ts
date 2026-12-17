import test from 'node:test';
import assert from 'node:assert/strict';
import { EMOJI_DATA } from './emoji-data';

test('emoji picker data contains no replacement or mojibake characters', () => {
  const serialized = JSON.stringify(EMOJI_DATA);
  assert.equal(serialized.includes('�'), false);
  assert.equal(serialized.includes('ðŸ'), false);
  assert.equal(serialized.includes('ï¿½'), false);
});

test('emoji categories contain unique, selectable values', () => {
  for (const [name, category] of Object.entries(EMOJI_DATA)) {
    assert.ok(category.icon.length > 0, `${name} has an icon`);
    assert.equal(new Set(category.emoji).size, category.emoji.length, `${name} has no duplicate emoji`);
  }
});

test('searching lists each symbol once, even one that sits in two categories (Q07)', async () => {
  const { searchEmoji } = await import('./emoji-data');
  const inTwo = Object.values(EMOJI_DATA).filter((category) => category.emoji.includes('🚀')).length;
  assert.ok(inTwo > 1, 'the rocket is in more than one category');
  assert.deepEqual(searchEmoji('rocket'), ['🚀']);
  const all = searchEmoji('a', undefined, 500);
  assert.equal(new Set(all).size, all.length, 'no symbol twice');
});

test('the picker opens on a category that has emoji, never the empty Frequent one (Q07)', async () => {
  const { emojiCategories, firstFilledCategory } = await import('./emoji-data');
  assert.equal(firstFilledCategory(emojiCategories([])), 'Smileys');
  assert.equal(firstFilledCategory(emojiCategories(['🚀'])), 'Frequent');
  assert.equal(EMOJI_DATA.Frequent!.emoji.length, 0, 'building the list does not change the shared data');
});
