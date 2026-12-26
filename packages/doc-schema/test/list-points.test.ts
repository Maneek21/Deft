import assert from 'node:assert/strict';
import test from 'node:test';
import { blockOfChange, listPointChanges, listWithPoints } from '../src/list-points';

const point = (text: string, id = `p-${text}`) => ({ type: 'listItem', content: [{ type: 'paragraph', attrs: { id }, content: [{ type: 'text', text }] }] });
const list = (texts: string[], type = 'bulletList', side = '') => ({ type, attrs: { id: 'b1' }, content: texts.map((text) => point(text, `${side}${text}`)) });
const texts = (node: any): string[] => node.content.map((item: any) => item.content[0].content[0].text);
const changes = (before: string[], after: string[]) => listPointChanges('b1', list(before), list(after, 'bulletList', 'new-'))
  ?.map((change) => [change.id, change.before && change.before.content[0]!.content[0]!.text, change.after && change.after.content[0]!.content[0]!.text]) ?? null;

test('each changed point of a list is a change of its own; the points both lists have are none', () => {
  assert.deepEqual(changes(['One', 'Two', 'Three', 'Four'], ['One', 'Two!', 'Three!', 'Four', 'Five']),
    [['b1.p0', 'Two', 'Two!'], ['b1.p1', 'Three', 'Three!'], ['b1.p2', null, 'Five']]);
  assert.deepEqual(changes(['One', 'Two', 'Three'], ['Two', 'Three!']), [['b1.p0', 'One', null], ['b1.p1', 'Three', 'Three!']]);
  assert.equal(blockOfChange('b1.p12'), 'b1');
  assert.equal(blockOfChange('b1'), 'b1');
});

test('one change, another kind of list, another start or no list at all is not split', () => {
  assert.equal(changes(['One', 'Two'], ['One', 'Two!']), null);
  assert.equal(listPointChanges('b1', list(['A', 'B']), list(['C', 'D'], 'orderedList')), null);
  const numbered = (start: number, items: string[]) => ({ ...list(items, 'orderedList'), attrs: { id: 'b1', start } });
  assert.equal(listPointChanges('b1', numbered(1, ['A', 'B']), numbered(3, ['C', 'D'])), null);
  assert.equal(listPointChanges('b1', { type: 'paragraph', content: [] }, { type: 'paragraph', content: [] }), null);
  assert.equal(listPointChanges('b1', null, list(['A', 'B'])), null);
});

test('the list with some points: every choice keeps the others as they were, and all of them give the proposal', () => {
  const [before, after] = [list(['One', 'Two', 'Three', 'Four']), list(['Zero', 'One', 'Two!', 'Four!', 'Five'], 'bulletList', 'new-')];
  const ids = listPointChanges('b1', before, after)!.map((change) => change.id);
  for (let mask = 0; mask < 2 ** ids.length; mask += 1) {
    const chosen = new Set(ids.filter((_, at) => mask & (1 << at)));
    const mixed = listWithPoints('b1', before, after, chosen)!;
    assert.ok(mixed.content.length > 0, 'never an empty list');
    assert.equal(mixed.attrs.id, 'b1');
    if (mask === 0) assert.deepEqual(mixed, before);
    if (chosen.size === ids.length) assert.deepEqual(texts(mixed), texts(after));
  }
  assert.deepEqual(texts(listWithPoints('b1', list(['One', 'Two', 'Three']), list(['One', 'Two!', 'Three!']), new Set(['b1.p1']))), ['One', 'Two', 'Three!']);
});
