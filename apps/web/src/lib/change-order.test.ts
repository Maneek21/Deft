import assert from 'node:assert/strict';
import test from 'node:test';
import { countChanges } from './change-order';

const storage = () => {
  const kept = new Map<string, string>();
  return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); } };
};
/** The count as a page has it after a reload, or as another tab has it. */
const page = countChanges;

test('each change comes after the one before, in every tab, over a reload and with a clock that was set back', (t) => {
  t.after(() => { delete (globalThis as { localStorage?: unknown }).localStorage; });
  (globalThis as { localStorage?: unknown }).localStorage = storage();
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const one = page(), other = page();
  const made = [one(), one(), other(), one()];
  t.mock.timers.setTime(5_000);
  made.push(page()(), other());
  assert.deepEqual(made.map(({ at }) => at), [1_000_000, 1_000_001, 1_000_002, 1_000_003, 1_000_004, 1_000_005]);
  assert.equal(new Set(made.map(({ browser }) => browser)).size, 1);
});

test('without storage, or with something else in it, a page still counts by itself', (t) => {
  t.after(() => { delete (globalThis as { localStorage?: unknown }).localStorage; });
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: () => { throw new Error('refused'); }, setItem: () => { throw new Error('refused'); } };
  const changeOrder = page();
  const [first, second] = [changeOrder(), changeOrder()];
  assert.ok(second.at > first.at && second.browser === first.browser);
  const odd = storage();
  odd.setItem('deft-change-order', '{"browser":3,"at":"x"}');
  (globalThis as { localStorage?: unknown }).localStorage = odd;
  assert.ok(changeOrder().at > second.at);
});
