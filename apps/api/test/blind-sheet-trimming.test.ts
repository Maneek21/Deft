import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSheetEditOps, sheetEditOpsJsonSchema } from '../src/lib/sheet-edit.js';

test('all trimmed sheet fields advertise bounds without patterns and enforce bounds after trimming', () => {
  const schema = sheetEditOpsJsonSchema() as any;
  const branches = schema.items.anyOf ?? schema.items.oneOf;
  const operation = (name: string) => branches.find((s: any) => s.properties.op.const === name).properties;
  const fields = [operation('set_cells').cells.items.properties.cell,
    operation('insert_cols').after_col, operation('delete_cols').cols.items, operation('set_column').col,
    ...['id', 'label', 'color'].map(k => operation('set_column').options.items.properties[k])];
  for (const field of fields) {
    assert.equal(field.pattern, undefined);
    assert.ok(field.minLength >= 1);
    assert.ok(field.maxLength >= field.minLength);
  }
  const wrap = (value: string) => [
    { op: 'set_cells', cells: [{ cell: ' ' + value.trim() + '1 ', raw: 'Invented' }] },
    { op: 'insert_cols', after_col: value, columns: [{ name: 'Finch' }] },
    { op: 'delete_cols', cols: [value] },
    { op: 'set_column', col: value, options: [{ id: '  bird  ', label: '  Finch  ', color: '  blue  ' }] },
  ];
  assert.deepEqual(parseSheetEditOps(wrap(' A ')).map((o: any) => o.op), ['set_cells', 'insert_cols', 'delete_cols', 'set_column']);
  const parsed = parseSheetEditOps([{ op: 'set_column', col: '\t A \n', options: [{ id: '  bird  ', label: ' Finch ', color: ' blue ' }] }]) as any[];
  assert.equal(parsed[0].col, 'A');
  assert.deepEqual(parsed[0].options, [{ id: 'bird', label: 'Finch', color: 'blue' }]);
  for (const value of [' ', '\t\r\n', 'A'.repeat(17)]) {
    assert.throws(() => parseSheetEditOps([{ op: 'set_column', col: value }]), undefined, JSON.stringify(value));
  }
  for (const key of ['id', 'label', 'color']) {
    assert.throws(() => parseSheetEditOps([{ op: 'set_column', col: 'A', options: [{ id: 'bird', label: 'Finch', [key]: ' \t ' }] }]));
  }
});
