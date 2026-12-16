import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(new URL('../src/lib/mcp-tools/human/domains/docs.ts', import.meta.url), 'utf8');
const tools = readFileSync(new URL('../src/lib/mcp-tools/documents.ts', import.meta.url), 'utf8');

test('person creates use the transaction-owned document, spreadsheet, placement and image writers', () => {
  for (const part of ['createDocumentInTx(tx,', 'createNoteDocumentInTx(tx,', 'linkToolImagesInTx(tx,',
    'buildInitialSpreadsheetFromToolParams(', 'visibleDocumentCondition(', 'visibleDocumentKindCondition()']) {
    assert.ok(source.includes(part), part);
  }
  assert.ok(!source.includes('createDocumentFromParams('));
  assert.ok(!source.includes("compatibility: 'new'"));
});

test('required-key person calls never fall through into independent action or comment transactions', () => {
  const person = tools.slice(tools.indexOf('function documentActionTransaction'), tools.indexOf('const BLOCK_MARKER'));
  for (const fn of ['runMcpDocumentEditCall(', 'runMcpSheetEditCall(', 'commentAsPerson(']) {
    assert.ok(!person.includes(fn), fn);
  }
  assert.ok(person.includes('withIdempotency('));
  assert.ok(person.includes('commentAsPersonInTx(tx,'));
  assert.ok(person.includes('humanEditInTx(tx,'));
  assert.ok(person.includes('syncApprovalToAttention(action, { deliver: false })'));
  assert.ok(!person.includes("compatibility: 'new'"));
});
