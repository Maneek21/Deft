import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeModuleRecordEdit, moduleRecordFormValues } from '../lib/module-record-conflict';
import type { ModuleCollection, ModuleRecord } from '../lib/modules';

const field = (key: string, type: string) => ({ key, label: key, type, required: false, description: null, options: [], multiple: true, targetCollection: null, targetModuleId: null, targetResourceType: null });
const collection = { key: 'loans', name: 'Loans', singularName: 'Loan', description: null, titleField: 'title', subtitleFields: [], views: [],
  fields: [field('title', 'text'), field('notes', 'long_text'), field('labels', 'tags'), field('at', 'datetime'), field('items', 'relation')] } as unknown as ModuleCollection;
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
