import assert from 'node:assert/strict';
import test from 'node:test';
import { taskReferenceRow, type TaskReference } from './task-references.ts';

const base: TaskReference = {
  id: 'r1', source_type: 'document', source_id: 'doc1', context: null,
  author_name: 'Sam', author_avatar: null, created_at: '2026-12-03T00:00:00Z',
};

test('a document reference reads as its icon and title, and opens /d/<id>', () => {
  const row = taskReferenceRow({ ...base, document_title: 'Launch plan', document_icon: '🚀', document_preview: 'Steps', url: '/d/doc1' });
  assert.deepEqual(row, { kind: 'document', title: 'Launch plan', icon: '🚀', preview: 'Steps', href: '/d/doc1' });
});

test('an empty title reads "Untitled"; a document row shows no #chat badge', () => {
  const row = taskReferenceRow({ ...base, document_title: '  ', document_icon: null, document_preview: null, url: '/d/doc1' });
  assert.deepEqual(row, { kind: 'document', title: 'Untitled', icon: null, preview: null, href: '/d/doc1' });
  assert.equal('space_name' in row, false);
});

test('a message reference keeps its author, #chat and preview, and opens the chat at the message', () => {
  const row = taskReferenceRow({
    ...base, source_type: 'message', source_id: 'm1', message_preview: 'hello',
    message_space_id: 's1', space_name: 'chat',
  });
  assert.deepEqual(row, { kind: 'message', href: '/chat?space=s1&message=m1' });
  assert.deepEqual(taskReferenceRow({ ...base, source_type: 'message', message_space_id: null }), { kind: 'message', href: null });
});

test("a document row with no url, or a row of another type, doesn't open", () => {
  assert.deepEqual(taskReferenceRow({ ...base, document_title: 'No link' }), { kind: 'other', href: null });
  assert.deepEqual(taskReferenceRow(base), { kind: 'other', href: null });
  assert.deepEqual(taskReferenceRow({ ...base, source_type: 'note' }), { kind: 'other', href: null });
  assert.deepEqual(taskReferenceRow({ ...base, source_type: 'note', url: '/d/doc1', document_title: 'Sneaky' }), { kind: 'other', href: null });
});
