import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(new URL('../src/lib/mcp-tools/human/domains/docs.ts', import.meta.url), 'utf8');
const tools = readFileSync(new URL('../src/lib/mcp-tools/documents.ts', import.meta.url), 'utf8');

test('person creates use the transaction-owned document, spreadsheet, placement and image writers', () => {
  for (const part of ['createDocumentInTx(tx,', 'createTextInTx(tx,', 'linkToolImagesInTx(tx,',
    'buildInitialSpreadsheetFromToolParams(', 'visibleDocumentCondition(', 'visibleDocumentKindCondition()']) {
    assert.ok(source.includes(part), part);
  }
  assert.match(source, /createTextInTx\(tx, \{ orgId, userId, driveId,/);
  assert.ok(!source.includes('createDocumentFromParams('));
  assert.ok(!source.includes("compatibility: 'new'"));
});

test('required-key person calls never fall through into independent action or comment transactions', () => {
  const person = tools.slice(tools.indexOf('function documentActionTransaction'), tools.indexOf('const BLOCK_MARKER'));
  for (const fn of ['runMcpDocumentEditCall(', 'runMcpSheetEditCall(', 'commentAsPerson(']) {
    assert.ok(!person.includes(fn), fn);
  }
  assert.ok(!person.includes('withIdempotency('));
  const handlers = person.slice(person.indexOf('function unavailableDocumentWrite'));
  assert.match(handlers, /TOOL_UNAVAILABLE/);
  assert.doesNotMatch(handlers, /documentActionTransaction\(|afterCommit\(|db\.|humanEditInTx\(|commentAsPersonInTx\(/);
  assert.ok(person.includes('commentAsPersonInTx(tx,'));
  assert.ok(person.includes('humanEditInTx(tx,'));
  assert.ok(person.includes('syncApprovalToAttention(action)'));
  assert.ok(!person.includes("compatibility: 'new'"));
});

test('review is required before preparing a shared note and catalog copy discloses the holds', () => {
  const create = source.slice(source.indexOf('const visibility = parsed.data.visibility'), source.indexOf('project: authority.guard'));
  const refusal = create.indexOf("'PREVIEW_REQUIRED'");
  assert.ok(refusal > 0);
  for (const call of ['createTextInTx(', 'noteContentJson(', 'setFavorite(']) {
    assert.ok(create.indexOf(call) > refusal, call);
  }
  assert.match(source, /org and space require review in Deft/);
  assert.match(source, /Edit content and sharing in Deft/);
  assert.match(source, /This call cannot authorize deletion/);
});
