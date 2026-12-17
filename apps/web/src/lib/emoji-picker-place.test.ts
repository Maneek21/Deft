import assert from 'node:assert/strict';
import test from 'node:test';
import { pickerHeight, placePicker } from './emoji-picker-place';

const view = { width: 1000, height: 900 };

test('the picker has one height that depends only on the window', () => {
  assert.equal(pickerHeight(900), 400);
  assert.equal(pickerHeight(300), 284);
});

test('it opens above its button when there is room, below when there is not', () => {
  const above = placePicker({ top: 600, bottom: 630, left: 100 }, view);
  assert.equal(above.above, true);
  assert.equal(above.top, 600 - 400 - 8);
  const below = placePicker({ top: 100, bottom: 130, left: 100 }, view);
  assert.equal(below.above, false);
  assert.equal(below.top, 138);
});

test('it stays inside a short window and inside the right edge', () => {
  const short = placePicker({ top: 200, bottom: 230, left: 950 }, { width: 1000, height: 500 });
  assert.ok(short.top >= 8 && short.top + pickerHeight(500) <= 492);
  assert.equal(short.left, 1000 - 300 - 8);
});

test('on a phone it sits in the middle', () => {
  const phone = placePicker({ top: 600, bottom: 630, left: 10 }, { width: 390, height: 800 });
  assert.equal(phone.top, 200);
  assert.equal(phone.above, false);
});
