import assert from 'node:assert/strict';
import test from 'node:test';
import { documentAccessScopes, NO_DOCUMENT_ACCESS, toggleDocumentAccess } from './agent-document-access';

test('document access starts off and sends no scopes (VID-Q5: never widened by default)', () => {
  assert.deepEqual(NO_DOCUMENT_ACCESS, { read: false, write: false });
  assert.deepEqual(documentAccessScopes(NO_DOCUMENT_ACCESS), []);
});

test('edit implies read, both ways round', () => {
  const edit = toggleDocumentAccess(NO_DOCUMENT_ACCESS, 'write', true);
  assert.deepEqual(edit, { read: true, write: true }, 'ticking edit ticks read');
  assert.deepEqual(documentAccessScopes(edit), ['read:workspace', 'write:workspace']);
  assert.deepEqual(toggleDocumentAccess(edit, 'read', false), { read: false, write: false }, 'unticking read unticks edit');
  assert.deepEqual(toggleDocumentAccess(edit, 'write', false), { read: true, write: false }, 'unticking edit keeps read');
  const read = toggleDocumentAccess(NO_DOCUMENT_ACCESS, 'read', true);
  assert.deepEqual(documentAccessScopes(read), ['read:workspace']);
  assert.deepEqual(documentAccessScopes({ read: false, write: true }), ['read:workspace', 'write:workspace'], 'a stray edit-only choice still sends read');
});
