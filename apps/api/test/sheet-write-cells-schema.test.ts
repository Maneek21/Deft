/**
 * The MCP tool `sheet_write_cells` tells an outside assistant what each spreadsheet operation holds.
 *
 * The served `ops` schema used to name the six operations and nothing else, so an assistant had to guess that a
 * `set_cells` holds `cells: [{ cell, raw }]`. The parser that accepts or refuses the call is
 * `sheetEditOpSchema` (lib/sheet-edit.ts). These tests hold the served schema to that parser:
 * - every operation the parser accepts is described, field for field, with the same required fields, down
 *   through nested objects and lists, and the schema describes no operation the parser refuses;
 * - the schema's own worked example, and the one written into the description, pass the parser;
 * - a person's tool list (MCP for a signed-in person) serves the same `ops` schema as an employee's.
 *
 * Run: pnpm --filter @deft/api test test/sheet-write-cells-schema.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { SHEET_LIMITS } from '@deft/sheet-schema';
import { documentToolSchemas } from '../src/lib/mcp-tools/documents.js';
import { buildHumanToolSchemas } from '../src/lib/mcp-tools/human.js';
import { parseSheetEditOps, sheetEditOpSchema } from '../src/lib/sheet-edit.js';

type Json = Record<string, any>;

const CALLER_SLUG = { caller_slug: { type: 'string', description: 'The calling employee' } };

/** The `sheet_write_cells` tool as an employee's MCP client is served it. */
function employeeTool(): Json {
  const tool = documentToolSchemas(CALLER_SLUG).find((entry) => entry.name === 'sheet_write_cells');
  assert.ok(tool, 'sheet_write_cells is served');
  return tool;
}

/** The same tool as a signed-in person's MCP client is served it. */
function personTool(): Json {
  const tool = buildHumanToolSchemas(documentToolSchemas(CALLER_SLUG)).find((entry) => entry.name === 'sheet_write_cells');
  assert.ok(tool, 'sheet_write_cells is served to a person');
  return tool;
}

const opsOf = (tool: Json): Json => tool.inputSchema.properties.ops;
/** The alternatives of a served union, whichever keyword carries them. */
const alternatives = (node: Json): Json[] => node.anyOf ?? node.oneOf ?? [];

/** The parser's operations: name -> its zod object. */
const PARSER_OPS = new Map(sheetEditOpSchema.options.map((option) => [String((option.shape.op as z.ZodLiteral<string>).value), option]));

/**
 * Walks the parser's schema and the served JSON Schema together and fails where the served one doesn't describe
 * what the parser accepts: an object's fields and required fields, a list's items, and that every leaf says what
 * it is. Returns how many fields it compared.
 */
function describes(parser: z.ZodType, served: Json, where: string): number {
  if (parser instanceof z.ZodOptional) return describes(parser.unwrap() as z.ZodType, served, where);
  assert.ok(served && typeof served === 'object', `${where}: is described`);
  if (parser instanceof z.ZodObject) {
    const shape = parser.shape as Record<string, z.ZodType>;
    assert.equal(served.type, 'object', `${where}: an object`);
    assert.deepEqual(Object.keys(served.properties ?? {}).sort(), Object.keys(shape).sort(), `${where}: the fields the parser accepts`);
    const required = Object.keys(shape).filter((key) => !shape[key]!.safeParse(undefined).success);
    assert.deepEqual([...(served.required ?? [])].sort(), required.sort(), `${where}: the fields the parser requires`);
    assert.equal(served.additionalProperties, false, `${where}: no other field, as the parser refuses one`);
    return Object.keys(shape).reduce((count, key) => count + describes(shape[key]!, served.properties[key], `${where}.${key}`), 0);
  }
  if (parser instanceof z.ZodArray) {
    assert.equal(served.type, 'array', `${where}: a list`);
    assert.ok(Number.isInteger(served.maxItems), `${where}: says how many items it may hold`);
    return describes(parser.element as z.ZodType, served.items, `${where}[]`);
  }
  // A leaf says the kind of value the parser takes there, not just that there is one.
  if (parser instanceof z.ZodString) assert.equal(served.type, 'string', `${where}: a string`);
  else if (parser instanceof z.ZodNumber) assert.ok(served.type === 'number' || served.type === 'integer', `${where}: a number`);
  else if (parser instanceof z.ZodBoolean) assert.equal(served.type, 'boolean', `${where}: a boolean`);
  else if (parser instanceof z.ZodLiteral) assert.equal(served.const, parser.value, `${where}: the one value the parser takes`);
  else if (parser instanceof z.ZodEnum) assert.deepEqual([...served.enum].sort(), [...parser.options].sort(), `${where}: the values the parser takes`);
  else if (parser instanceof z.ZodUnion) assert.equal(alternatives(served).length, parser.options.length, `${where}: as many alternatives as the parser takes`);
  else assert.fail(`${where}: a kind of field this test does not know (${parser.constructor.name}); teach it before serving it`);
  return 1;
}

/** Whether the parser accepts these operations. */
function accepted(ops: unknown): boolean {
  try {
    parseSheetEditOps(ops);
    return true;
  } catch {
    return false;
  }
}

test('sheet_write_cells describes every operation the parser accepts, field for field, and no other', () => {
  const ops = opsOf(employeeTool());
  assert.equal(ops.type, 'array');
  assert.deepEqual([ops.minItems, ops.maxItems], [1, 50], 'the same bounds as the parser: 1 to 50 operations');
  const served = new Map(alternatives(ops.items).map((entry) => [String(entry.properties?.op?.const), entry]));
  assert.deepEqual([...served.keys()].sort(), [...PARSER_OPS.keys()].sort(), 'the same operations, each named by a constant `op`');
  assert.equal(PARSER_OPS.size, 6);
  let fields = 0;
  for (const [name, parser] of PARSER_OPS) fields += describes(parser, served.get(name)!, name);
  assert.ok(fields >= 30, `every field of every operation was compared (${fields})`);
  // What an assistant had to guess before: a set_cells holds cells, each a cell and a raw value.
  const cells = served.get('set_cells')!.properties.cells;
  assert.deepEqual(Object.keys(cells.items.properties).sort(), ['cell', 'raw']);
  assert.equal(cells.maxItems, SHEET_LIMITS.maxAgentWriteCells, 'and how many cells one call may write');
});

test('the worked example in the schema, and the one in its description, pass the parser', () => {
  const ops = opsOf(employeeTool());
  assert.ok(Array.isArray(ops.examples) && ops.examples.length >= 1, 'the schema carries an example');
  for (const example of ops.examples) {
    const parsed = parseSheetEditOps(example);
    assert.deepEqual(parsed, example, 'the parser accepts it as written');
  }
  assert.ok(ops.examples[0].some((op: Json) => op.op === 'set_cells'), 'the example shows a set_cells, the operation every edit starts from');
  const written = String(ops.description).split('Example: ')[1];
  assert.ok(written, 'the description ends with "Example: " and the example');
  assert.deepEqual(JSON.parse(written), ops.examples[0], 'the description shows the same example');
  // The tool's own description points at it, so a client that shows only tool descriptions still says where to look.
  for (const tool of [employeeTool(), personTool()]) assert.match(String(tool.description), /`ops` schema gives the fields of each operation and a worked example/);
});

test('an example that leaves the shape is refused by the parser, so the example is a real check', () => {
  const [first] = (opsOf(employeeTool()).examples ?? []) as Json[][];
  assert.ok(first, 'the schema carries an example');
  const withExtraField = first!.map((op, index) => (index === 0 ? { ...op, note: 'not a field' } : op));
  assert.throws(() => parseSheetEditOps(withExtraField), /invalid/i);
  assert.throws(() => parseSheetEditOps([{ op: 'set_cells' }]), /invalid/i);
  assert.throws(() => parseSheetEditOps([{ op: 'rename_sheet', name: 'x' }]), /invalid/i);
});

test('a string the parser trims is served with its length bounds and no pattern, and the two agree on unpadded values', () => {
  const served = new Map(alternatives(opsOf(employeeTool()).items).map((entry) => [String(entry.properties.op.const), entry]));
  const column = served.get('insert_cols')!.properties.columns.items;
  const option = column.properties.options.items;
  const label = SHEET_LIMITS.maxLabelChars;
  // Each trimmed string of the parser: where it is served, its bounds, and a call that holds one value of it.
  const fields: Array<{ where: string; node: Json; min: number; max: number; hold: (value: string) => unknown }> = [
    { where: 'set_cells.cells[].cell', node: served.get('set_cells')!.properties.cells.items.properties.cell, min: 2, max: 16, hold: (value) => [{ op: 'set_cells', cells: [{ cell: value, raw: 1 }] }] },
    { where: 'insert_cols.after_col', node: served.get('insert_cols')!.properties.after_col, min: 1, max: 16, hold: (value) => [{ op: 'insert_cols', after_col: value, columns: [{}] }] },
    { where: 'delete_cols.cols[]', node: served.get('delete_cols')!.properties.cols.items, min: 1, max: 16, hold: (value) => [{ op: 'delete_cols', cols: [value] }] },
    { where: 'set_column.col', node: served.get('set_column')!.properties.col, min: 1, max: 16, hold: (value) => [{ op: 'set_column', col: value }] },
    { where: 'options[].id', node: option.properties.id, min: 1, max: 32, hold: (value) => [{ op: 'set_column', col: 'A', options: [{ id: value, label: 'x' }] }] },
    { where: 'options[].label', node: option.properties.label, min: 1, max: label, hold: (value) => [{ op: 'set_column', col: 'A', options: [{ id: 'x', label: value }] }] },
    { where: 'options[].color', node: option.properties.color, min: 1, max: 32, hold: (value) => [{ op: 'set_column', col: 'A', options: [{ id: 'x', label: 'x', color: value }] }] },
  ];
  const tab = String.fromCharCode(9);
  const emoji = String.fromCodePoint(0x1f600);
  const halfEmoji = String.fromCharCode(0xd83d);
  /** A JSON Schema length counts code points, as the parser does: an emoji is one, half an emoji on its own is one. */
  const schemaAccepts = (node: Json, value: string) => [...value].length >= node.minLength && [...value].length <= node.maxLength;
  let compared = 0;
  for (const { where, node, min, max, hold } of fields) {
    assert.equal(node.type, 'string', `${where}: a string`);
    assert.equal(node.pattern, undefined, `${where}: no pattern (a client may refuse the tool list over one it can't compile)`);
    assert.deepEqual([node.minLength, node.maxLength], [min, max], `${where}: the parser's bounds`);
    assert.match(String(node.description), /spaces around it are ignored/);
    // With nothing around it to trim, the schema's length and the parser's agree, whatever the characters.
    const unpadded = [
      'x'.repeat(min), 'x'.repeat(Math.max(1, min - 1)), 'x'.repeat(max), 'x'.repeat(max + 1),
      `x${' '.repeat(Math.max(0, max - 2))}x`, `x${' '.repeat(max - 1)}x`,
      emoji.repeat(Math.max(1, min - 1)), emoji.repeat(min), emoji.repeat(max), emoji.repeat(max + 1),
      halfEmoji.repeat(min), halfEmoji.repeat(max + 1),
    ];
    for (const value of unpadded) {
      const shown = [...value].map((character) => character.codePointAt(0)!.toString(16)).join(' ');
      assert.equal(schemaAccepts(node, value), accepted(hold(value)), `${where}: the schema and the parser agree on [${shown}]`);
      compared += 1;
    }
    // Spaces around a value are the parser's to trim: it accepts a padded value whose trimmed length fits and
    // refuses a blank one, whatever the schema's plain length says.
    assert.equal(accepted(hold(`  ${'x'.repeat(max)}${tab}`)), true, `${where}: the parser trims a padded value`);
    assert.equal(accepted(hold(' '.repeat(Math.max(1, min)))), false, `${where}: the parser refuses a blank value`);
  }
  assert.equal(compared, 7 * 12);
  // A string the parser does not trim keeps its plain length.
  assert.equal(column.properties.name.maxLength, label);
});

test('a person\'s tool list serves the same ops schema as an employee\'s, and each call gets its own copy', () => {
  assert.deepEqual(opsOf(personTool()), opsOf(employeeTool()));
  const first = opsOf(employeeTool());
  first.items = null;
  assert.notEqual(opsOf(employeeTool()).items, null, 'changing one served copy does not change the next');
});

test('an operation with U+0000 in any text is refused, and says why', () => {
  for (const op of [
    { op: 'set_cells', cells: [{ cell: 'A1', raw: 'North\0wind' }] },
    { op: 'set_column', col: 'A', name: 'Na\0me' },
    { op: 'insert_cols', columns: [{ type: 'select', options: [{ id: 'a', label: 'Op\0en' }] }] },
  ]) {
    assert.throws(() => parseSheetEditOps([op]), (error: { code?: string; message?: string }) => error.code === 'INVALID_OPS' && /U\+0000/.test(error.message ?? ''));
  }
  assert.equal(parseSheetEditOps([{ op: 'set_cells', cells: [{ cell: 'A1', raw: 'a\\u0000b' }] }]).length, 1);
});
