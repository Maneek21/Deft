import assert from 'node:assert/strict';
import test from 'node:test';
import { accessRequestRow, ACCESS_REQUEST_ROLE_OPTIONS, decideAccessRequest, sendAccessRequest } from './access-requests';

// Requests for access to a document (Connected Docs B3): the calls the
// buttons make, and how an Inbox row reads a request. A requester the reader
// can't see is "A collaborator" (rule C4).

type Sent = { path: string; body: unknown };

function fakeApi(status: number, body: unknown) {
  const sent: Sent[] = [];
  return {
    sent,
    api: {
      async post(path: string, payload?: unknown) {
        sent.push({ path, body: payload });
        return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      },
    },
  };
}

const item = (metadata: Record<string, unknown>, title = stored) => ({ title, metadata });
// As the API stores it (ruling 19): no name. The row composes the name for its reader.
const stored = 'Request to open Board deck';
const names = new Map([['user-sam', 'Sam Lee'], ['user-gia', 'Gia Park']]);

test('the role menus offer Can view and Can edit only, never Can comment or Full access', () => {
  assert.deepEqual(ACCESS_REQUEST_ROLE_OPTIONS.map((option) => [option.value, option.label]), [['view', 'Can view'], ['edit', 'Can edit']]);
  for (const option of ACCESS_REQUEST_ROLE_OPTIONS) assert.ok(option.description, `${option.value} is described`);
});

test('after Request access is sent, the request is posted with its role; ALREADY_HAS_ACCESS keeps its code', async () => {
  const sent = fakeApi(202, { status: 'requested' });
  assert.deepEqual(await sendAccessRequest(sent.api as never, 'doc 1', 'edit'), { ok: true });
  assert.deepEqual(sent.sent, [{ path: '/api/documents/doc%201/access-requests', body: { role: 'edit' } }]);

  const has = await sendAccessRequest(fakeApi(409, { error: 'You can already open this document', code: 'ALREADY_HAS_ACCESS' }).api as never, 'doc-1', 'view');
  assert.equal(has.ok, false);
  assert.equal(!has.ok && has.code, 'ALREADY_HAS_ACCESS');

  const refused = await sendAccessRequest(fakeApi(403, { error: 'No', code: 'CANNOT_HOLD_ACCESS' }).api as never, 'doc-1', 'view');
  assert.equal(!refused.ok && refused.code, 'CANNOT_HOLD_ACCESS');
  assert.ok(!refused.ok && refused.message.length > 0);

  const down = await sendAccessRequest({ post: async () => { throw new Error('offline'); } } as never, 'doc-1', 'view');
  assert.equal(down.ok, false);
  assert.equal(!down.ok && down.code, null);
});

test('Grant and Decline post to the request\'s own routes; ALREADY_DECIDED reads "Someone already answered this request."', async () => {
  const granted = fakeApi(200, { status: 'granted' });
  assert.deepEqual(await decideAccessRequest(granted.api as never, 'doc-1', 'req-1', { grant: 'edit' }), { ok: true });
  assert.deepEqual(granted.sent, [{ path: '/api/documents/doc-1/access-requests/req-1/grant', body: { role: 'edit' } }]);

  const declined = fakeApi(200, { status: 'declined' });
  assert.deepEqual(await decideAccessRequest(declined.api as never, 'doc-1', 'req-1', 'decline'), { ok: true });
  assert.equal(declined.sent[0]!.path, '/api/documents/doc-1/access-requests/req-1/decline');

  const decided = await decideAccessRequest(fakeApi(409, { error: 'Already decided', code: 'ALREADY_DECIDED' }).api as never, 'doc-1', 'req-1', 'decline');
  assert.deepEqual(decided, { ok: false, code: 'ALREADY_DECIDED', message: 'Someone already answered this request.' });

  const gone = await decideAccessRequest(fakeApi(409, { error: 'They left', code: 'REQUESTER_GONE' }).api as never, 'doc-1', 'req-1', { grant: 'view' });
  assert.equal(!gone.ok && gone.code, 'REQUESTER_GONE');
  assert.ok(!gone.ok && gone.message.length > 0);
});

test('the Inbox row reads "<name> asked to open <title>" and "Wants to edit"; a hidden requester reads "A collaborator"; a guest gets "(guest)"', () => {
  const metadata = { subtype: 'access_request', document_id: 'doc-1', document_title: 'Board deck', access_request_id: 'req-1',
    requester_user_id: 'user-sam', role_requested: 'edit', requester_is_guest: false };
  assert.deepEqual(accessRequestRow(item(metadata), names), { title: 'Sam Lee asked to open Board deck', body: 'Wants to edit' });
  assert.deepEqual(accessRequestRow(item({ ...metadata, role_requested: 'view' }), names).body, 'Wants to view');
  assert.equal(accessRequestRow(item({ ...metadata, requester_is_guest: true }), names).title, 'Sam Lee (guest) asked to open Board deck');
  // Someone the reader's members list doesn't hold is never named, even where an older stored title names them.
  assert.equal(accessRequestRow(item(metadata, 'Sam Lee asked to open Board deck'), new Map()).title, 'A collaborator asked to open Board deck');
  const hidden = accessRequestRow(item({ ...metadata, requester_user_id: 'user-hidden', requester_is_guest: true }), names);
  assert.equal(hidden.title, 'A collaborator asked to open Board deck');
  assert.ok(!hidden.title.includes('Sam'));
  // Owner review (c): the API leaves out requester_user_id and requester_is_guest for a reader who can't see the requester.
  const { requester_user_id: _id, requester_is_guest: _guest, ...stripped } = metadata;
  assert.equal(accessRequestRow(item(stripped), names).title, 'A collaborator asked to open Board deck');
  assert.equal(accessRequestRow(item(stripped), names).body, 'Wants to edit');
  // An untitled document, and a role the row doesn't know.
  assert.equal(accessRequestRow(item({ ...metadata, document_title: '   ' }), names).title, 'Sam Lee asked to open Untitled');
  assert.equal(accessRequestRow(item({ ...metadata, role_requested: 'full' }), names).body, 'Wants to view');
});
