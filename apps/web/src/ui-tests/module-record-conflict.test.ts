import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeModuleRecordEdit, moduleRecordFormValues } from '../lib/module-record-conflict';
import type { ModuleCollection, ModuleRecord } from '../lib/modules';

const field = (key: string, type: string) => ({ key, label: key, type, required: false, description: null, options: [], multiple: true, targetCollection: null, targetModuleId: null, targetResourceType: null });
const collection = { key: 'loans', name: 'Loans', singularName: 'Loan', description: null, titleField: 'title', subtitleFields: [], views: [],
  fields: [field('title', 'text'), field('notes', 'long_text'), field('labels', 'tags'), field('at', 'datetime'), field('kinds', 'multi_select'), field('people', 'member'), field('items', 'relation')] } as unknown as ModuleCollection;
const record = (revision: number, data: Record<string, unknown>, items: string[] = []): ModuleRecord => ({ id: 'r1', resourceId: 'module_record:r1', collectionKey: 'loans', data, revision, createdAt: null, updatedAt: null, members: [],
  relations: [{ fieldKey: 'items', records: items.map((id) => ({ id, collectionKey: 'items', label: id })) }] });
const merge = (base: ModuleRecord, latest: ModuleRecord, typed: Record<string, unknown>) =>
  mergeModuleRecordEdit(collection, base, latest, { ...moduleRecordFormValues(collection, base), ...typed }, new Set(Object.keys(typed)));

test('a field only the other person changed takes the new value, a field only I changed keeps mine', () => {
  const merged = merge(record(1, { title: 'A', notes: 'old' }, ['i1']), record(2, { title: 'A', notes: 'new' }, ['i2']), { title: 'B' });
  assert.equal(merged.values.title, 'B');
  assert.equal(merged.values.notes, 'new');
  assert.deepEqual(merged.values.items, ['i2']);
  assert.deepEqual([...merged.changed], ['title']);
  assert.deepEqual(merged.updated, ['notes', 'items']);
  assert.deepEqual(merged.conflicts, []);
});

test('a field both changed is left as typed and waits for a choice, also when one of them emptied it', () => {
  const merged = merge(record(1, { title: 'A', notes: 'old' }, ['i1']), record(2, { title: 'C' }, ['i2']), { title: 'B', notes: 'mine', items: [] });
  assert.equal(merged.values.title, 'B');
  assert.deepEqual(merged.conflicts, [
    { key: 'title', mine: 'B', theirs: 'C', choice: null },
    { key: 'notes', mine: 'mine', theirs: '', choice: null },
    { key: 'items', mine: [], theirs: ['i2'], choice: null },
  ]);
});

test('the same change twice, a change taken back, and two spellings of one value are no conflict', () => {
  const at = '2026-12-27T10:00:00Z';
  const merged = merge(record(1, { title: 'A', notes: 'old', labels: ['x'], at }), record(2, { title: 'Same', notes: 'theirs', labels: ['x', 'y'], at }), { title: 'Same', notes: 'old', labels: 'x, y' });
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual([...merged.changed], []);
  assert.equal(merged.values.notes, 'theirs');
  assert.deepEqual(merged.updated, ['notes']);
});

test('the seconds of a time count: somebody else’s change of them alone is seen, and an untouched time is never one’s own change', () => {
  const [first, later] = ['2026-12-27T10:00:10Z', '2026-12-27T10:00:45Z'];
  const seen = merge(record(1, { title: 'A', at: first }), record(2, { title: 'A', at: later }), { title: 'B' });
  assert.deepEqual(seen.updated, ['at']);
  assert.deepEqual(seen.conflicts, []);
  const shown = moduleRecordFormValues(collection, record(1, { at: first })).at;
  const untouched = merge(record(1, { title: 'A', at: first }), record(2, { title: 'A', at: later }), { at: shown });
  assert.deepEqual([...untouched.changed], []);
  assert.deepEqual(untouched.updated, ['at']);
  const mine = merge(record(1, { at: '2026-12-27T09:00:00Z' }), record(2, { at: later }), { at: shown });
  assert.deepEqual(mine.conflicts.map((conflict) => conflict.key), ['at']);
});

test('the same options or people in another order are the same value; the order of links is one', () => {
  const merged = merge(record(1, { kinds: ['a'], people: ['p'] }), record(2, { kinds: ['b', 'a', 'c'], people: ['q', 'p'] }), { kinds: ['a', 'b', 'c'], people: ['p', 'q'] });
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual([...merged.changed], []);
  const reordered = merge(record(1, { title: 'A', kinds: ['a', 'b'] }), record(2, { title: 'A', kinds: ['b', 'a'] }), { kinds: ['a', 'c'] });
  assert.deepEqual(reordered.conflicts, [], 'they only put it in another order');
  assert.deepEqual([...reordered.changed], ['kinds']);
  assert.deepEqual(merge(record(1, {}, ['i1', 'i2']), record(2, {}, ['i2', 'i1']), { title: 'B' }).updated, ['items']);
});

test('a field for which Yours was chosen stays mine when a third save of another field comes in between, also when the form shows one text for both', () => {
  const [mine, theirs] = ['2026-12-27T10:00:00Z', '2026-12-27T10:00:45Z'];
  const typed = moduleRecordFormValues(collection, record(1, { at: mine })).at;
  const second = record(2, { title: 'A', at: theirs });
  const asked = merge(record(1, { title: 'A', at: '2026-12-27T09:00:00Z' }), second, { at: typed });
  assert.deepEqual(asked.conflicts.map(({ key, choice }) => [key, choice]), [['at', null]]);
  const next = (latest: ModuleRecord, yours: string[]) => mergeModuleRecordEdit(collection, second, latest, asked.values, asked.changed, new Set(yours));
  const again = next(record(3, { title: 'Third', at: theirs }), ['at']);
  assert.deepEqual(again.conflicts.map(({ key, choice }) => [key, choice]), [['at', 'mine']]);
  assert.deepEqual([...again.changed], ['at']);
  assert.equal(again.values.at, typed);
  assert.deepEqual(again.updated, ['title']);
  // They changed the field once more: that is a new question.
  assert.deepEqual(next(record(3, { title: 'A', at: '2026-12-27T11:00:00Z' }), ['at']).conflicts.map(({ choice }) => choice), [null]);
});
