import assert from 'node:assert/strict';
import test from 'node:test';

const storage = () => {
  const kept = new Map<string, string>();
  return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); } };
};
/** The page as it is after a reload, or as another tab has it. */
let pages = 0;
const page = async () => (await import(`./change-order?page=${pages += 1}`)) as typeof import('./change-order');

test('each change comes after the one before, in every tab, over a reload and with a clock that was set back', async (t) => {
  t.after(() => { delete (globalThis as { localStorage?: unknown }).localStorage; });
  (globalThis as { localStorage?: unknown }).localStorage = storage();
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const one = await page(), other = await page();
  assert.notEqual(one, other);
  const made = [one.changeOrder(), one.changeOrder(), other.changeOrder(), one.changeOrder()];
  t.mock.timers.setTime(5_000);
  made.push((await page()).changeOrder(), other.changeOrder());
  assert.deepEqual(made.map(({ at }) => at), [1_000_000, 1_000_001, 1_000_002, 1_000_003, 1_000_004, 1_000_005]);
  assert.equal(new Set(made.map(({ browser }) => browser)).size, 1);
});

test('without storage, or with something else in it, a page still counts by itself', async (t) => {
  t.after(() => { delete (globalThis as { localStorage?: unknown }).localStorage; });
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: () => { throw new Error('refused'); }, setItem: () => { throw new Error('refused'); } };
  const { changeOrder } = await page();
  const [first, second] = [changeOrder(), changeOrder()];
  assert.ok(second.at > first.at && second.browser === first.browser);
  const odd = storage();
  odd.setItem('deft-change-order', '{"browser":3,"at":"x"}');
  (globalThis as { localStorage?: unknown }).localStorage = odd;
  assert.ok(changeOrder().at > second.at);
});
