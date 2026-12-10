import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSheetEditOps, sheetEditOpsJsonSchema } from '../src/lib/sheet-edit.js';
test('trimmed option ids accept exactly the served maximum of astral characters', () => {
  const schema = sheetEditOpsJsonSchema() as any;
  const op = schema.items.anyOf.find((n: any) => n.properties.op.const === 'set_column');
  const id = op.properties.options.items.properties.id;
  assert.equal(id.pattern, undefined);
  const value = String.fromCodePoint(0x1f600).repeat(id.maxLength);
  assert.equal([...value].length, id.maxLength);
  const [parsed] = parseSheetEditOps([{ op: 'set_column', col: 'A', options: [{ id: ` ${value} `, label: 'Invented' }] }]);
  assert.equal((parsed as any).options[0].id, value);
  assert.throws(() => parseSheetEditOps([{ op: 'set_column', col: 'A', options: [{ id: value + String.fromCodePoint(0x1f600), label: 'Invented' }] }]));
});
