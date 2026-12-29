import assert from 'node:assert/strict';
import test from 'node:test';
import { changedBoxes, documentAccessFromScopes, documentAccessScopes, NO_DOCUMENT_ACCESS, toggleDocumentAccess } from './agent-document-access';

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

test('the scopes a new token came back with read as they are: an edit-only token is not widened to read', () => {
  assert.deepEqual(documentAccessFromScopes(['read:modules']), NO_DOCUMENT_ACCESS);
  assert.deepEqual(documentAccessFromScopes(['read:modules', 'read:workspace']), { read: true, write: false });
  assert.deepEqual(documentAccessFromScopes(['write:workspace']), { read: false, write: true });
});

test('only a box that the person touched and that differs from what is saved is sent', () => {
  const saved = { read: true, write: false, change_app_records: false };
  assert.deepEqual(changedBoxes({}, saved), {});
  assert.deepEqual(changedBoxes({ change_app_records: true }, saved), { change_app_records: true });
  assert.deepEqual(changedBoxes({ read: true, write: false }, saved), {}, 'changed and changed back');
  // The page read the rights again while a box was ticked: the documents taken away meanwhile are not asked for.
  assert.deepEqual(changedBoxes({ change_app_records: true }, { ...saved, read: false }), { change_app_records: true });
});
