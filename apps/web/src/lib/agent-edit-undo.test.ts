import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { documentEditUndoRefs, undoDocumentEdit } from './agent-edit-undo';
import { AgentMessageBlocks } from '@/components/agent-message-blocks';

// Undo on Defty's edit replies (spec 5.7: "Defty's reply has one-click
// undo"; plan Task M9, carry-forward 4). A reply carries each edit that went
// straight in as a structured reference: `metadata.document_edits` (Defty's
// own reply, a failed run's and the audience-changed reply), or a tool
// result with `landing: 'direct'` and `undo.action_id`. The ids are never
// read out of the reply's text.

const direct = { action_id: 'act-1', document_id: 'doc-1', landing: 'direct' };

test('carry-forward 4: Undo comes from structured references only, never from the reply\'s text', () => {
  assert.deepEqual(documentEditUndoRefs({ document_edits: [direct] }), [{ actionId: 'act-1', documentId: 'doc-1' }]);
  // A tool result with landing direct and an undo id.
  const result = { type: 'tool_result', tool_use_id: 't1', content: JSON.stringify({ document_id: 'doc-2', landing: 'direct', reason: 'mode_direct', undo: { action_id: 'act-2' } }) };
  assert.deepEqual(documentEditUndoRefs({ agent_blocks: [result as never] }), [{ actionId: 'act-2', documentId: 'doc-2' }]);
  // Both at once, the same edit once.
  assert.deepEqual(documentEditUndoRefs({ document_edits: [direct, direct], agent_blocks: [{ ...result, content: JSON.stringify({ document_id: 'doc-1', landing: 'direct', undo: { action_id: 'act-1' } }) } as never] }),
    [{ actionId: 'act-1', documentId: 'doc-1' }]);
  // A suggestion, an error result and a malformed entry have no Undo.
  assert.deepEqual(documentEditUndoRefs({ document_edits: [{ ...direct, landing: 'suggest' }, { action_id: 7, document_id: 'd', landing: 'direct' }, null] as never }), []);
  assert.deepEqual(documentEditUndoRefs({ agent_blocks: [{ ...result, is_error: true } as never, { type: 'tool_result', tool_use_id: 't3', content: 'You can undo it (edit act-9).' } as never] }), []);
  // The O-F3 line in plain text, with no structured reference: no Undo.
  assert.deepEqual(documentEditUndoRefs({ agent_blocks: [{ type: 'text', text: 'Before this stopped, one document edit went straight in. You can undo it (edit act-9).' }] }), []);
  assert.deepEqual(documentEditUndoRefs(undefined), []);
});

const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('undo posts to the agent edit\'s undo and says what happened', async () => {
  const paths: string[] = [];
  const client = (answer: Response | Error) => ({ post: async (path: string) => { paths.push(path); if (answer instanceof Error) throw answer; return answer; } });
  assert.deepEqual(await undoDocumentEdit(client(respond(200, { restored_block_ids: ['a', 'b'], conflicted_block_ids: [] })), 'act/1'), { ok: true, message: 'Undone.' });
  assert.deepEqual(paths, ['/api/documents/agent-edits/act%2F1/undo']);
  assert.deepEqual(await undoDocumentEdit(client(respond(200, { restored_block_ids: ['a'], conflicted_block_ids: ['b'] })), 'a'),
    { ok: true, message: 'Undone, except 1 block someone has changed since.' });
  assert.deepEqual(await undoDocumentEdit(client(respond(200, { restored_block_ids: [], conflicted_block_ids: ['b', 'c'] })), 'a'),
    { ok: false, message: 'Not undone: someone has changed those 2 blocks since.' });
  assert.deepEqual(await undoDocumentEdit(client(respond(200, { restored_block_ids: [], conflicted_block_ids: [] })), 'a'), { ok: true, message: 'Already undone.' });
  assert.deepEqual(await undoDocumentEdit(client(respond(404, { error: 'Not found', code: 'NOT_FOUND' })), 'a'),
    { ok: false, message: 'This edit can\'t be undone: the document isn\'t available to you.' });
  assert.deepEqual(await undoDocumentEdit(client(respond(403, { error: 'x', code: 'FORBIDDEN_ROLE' })), 'a'), { ok: false, message: 'You need edit access to undo this edit.' });
  assert.deepEqual(await undoDocumentEdit(client(respond(403, { error: "Guests see only the current document, so they can't undo an edit", code: 'FORBIDDEN_ROLE' })), 'a'),
    { ok: false, message: 'Guests can\'t undo an edit: they see only the current document.' }, 'G2: a guest is told why');
  assert.deepEqual(await undoDocumentEdit(client(new Error('offline')), 'a'), { ok: false, message: 'Could not reach the server. Check your connection and try again.' });
});

test('the reply shows an Undo button for each edit that went straight in, and none for a reply without one', () => {
  const markup = renderToStaticMarkup(createElement(AgentMessageBlocks, { blocks: null, model: 'claude-sonnet', document_edits: [direct] }));
  assert.match(markup, /<button[^>]*>(?:<svg[\s\S]*?<\/svg>)?Undo edit<\/button>/);
  const none = renderToStaticMarkup(createElement(AgentMessageBlocks, {
    blocks: [{ type: 'text', text: 'You can undo it (edit act-9).' }], model: 'claude-sonnet',
  }));
  assert.doesNotMatch(none, /Undo/);
});
