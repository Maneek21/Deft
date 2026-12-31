import assert from 'node:assert/strict';
import test from 'node:test';
import {
  changeMemberRole, documentTitleKeys, driveKeys, driveWrite, ensureMyDrive, HttpError, isNoAccess, pageAccess, removeMember, type DriveClient,
} from './drive-actions';
import type { DriveListItem } from './drive-tree';
import { withoutManagerKey } from '../components/documents/document-keys';

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const drive = (over: Partial<DriveListItem>): DriveListItem => ({
  id: 'd', name: 'D', icon: null, kind: 'private', system_key: null, role: 'full', default_role: null, frozen: false, pinned: false,
  admin_listed: false, is_member: true, is_mine: false, owner_name: null, ...over,
});

function client(handler: (method: string, path: string, body?: unknown) => Promise<Response>): DriveClient & { calls: string[] } {
  const calls: string[] = [];
  const run = (method: string) => (path: string, body?: unknown) => { calls.push(`${method} ${path}`); return handler(method, path, body); };
  return { post: run('POST'), patch: run('PATCH'), delete: run('DELETE'), calls };
}

test('a refused role change or removal reports the server message instead of succeeding silently', async () => {
  const refused = client(async () => reply(403, { error: 'You need full access to this drive', code: 'FORBIDDEN_ROLE' }));
  const patched = await changeMemberRole(refused, 'd1', 'm1', 'view');
  assert.deepEqual(patched, { ok: false, status: 403, message: 'You need full access to this drive' });
  const removed = await removeMember(refused, 'd1', 'm1');
  assert.deepEqual(removed, { ok: false, status: 403, message: 'You need full access to this drive' });
  assert.deepEqual(refused.calls, ['PATCH /api/drives/d1/members/m1', 'DELETE /api/drives/d1/members/m1']);
});

test('My drive refused because of a pause is told from every other refusal', async () => {
  const outcome = (status: number, body: unknown) => ensureMyDrive([], client(async () => reply(status, body)));
  assert.deepEqual(await outcome(503, { error: 'Paused.', code: 'PAUSED' }), { ok: false, status: 503, message: 'Paused.', paused: true });
  assert.deepEqual(await outcome(503, { error: 'Busy.', code: 'BUSY' }), { ok: false, status: 503, message: 'Busy.' });
});

test('a write with no readable error body falls back to a plain message, and a transport failure says so', async () => {
  const noBody = await driveWrite(async () => new Response('oops', { status: 500 }), 'Could not do that');
  assert.deepEqual(noBody, { ok: false, status: 500, message: 'Could not do that' });
  const down = await driveWrite(async () => { throw new TypeError('fetch failed'); }, 'Could not do that');
  assert.equal(down.ok, false);
  assert.equal(down.ok === false && down.status, null);
  assert.match(down.ok === false ? down.message : '', /connection/i);
  const fine = await driveWrite(async () => reply(200, { pinned: true }), 'x');
  assert.deepEqual(fine, { ok: true, body: { pinned: true } });
});

test('a member or access change revalidates the list, the drive, its tree, trash and members, and without-manager', () => {
  assert.deepEqual(driveKeys('d1', { role: 'owner', scope: null }).sort(), [
    '/api/drives', '/api/drives/d1', '/api/drives/d1/members', '/api/drives/d1/trash', '/api/drives/d1/tree', '/api/drives/without-manager',
  ]);
});

test('DOCS-UI polish (U11): an owner or admin also refreshes the session-scoped without-manager key; a member or guest refreshes neither', () => {
  const scope = 'org:viewer:session:1';
  for (const role of ['owner', 'admin'] as const) {
    const keys = driveKeys('d1', { role, scope });
    assert.ok(keys.includes('/api/drives/without-manager'), `${role}: the old unscoped key`);
    assert.ok(keys.includes(withoutManagerKey(scope)!), `${role}: Settings → Drives' scoped key`);
    // No scope yet (signed out or still loading): no scoped key, never a scope-less one.
    assert.deepEqual(driveKeys('d1', { role, scope: null }).filter((k) => k !== '/api/drives/without-manager' && k.includes('without-manager')), []);
  }
  for (const role of ['member', 'guest', null, undefined]) {
    const keys = driveKeys('d1', { role, scope });
    assert.deepEqual(keys.filter((k) => k.includes('without-manager')), [], `${role}: never the without-manager list, scoped or not`);
    assert.deepEqual([...keys].sort(), ['/api/drives', '/api/drives/d1', '/api/drives/d1/members', '/api/drives/d1/trash', '/api/drives/d1/tree']);
  }
});

test('a new title revalidates the tree of its drive, which the sidebar and the drive page list by title', () => {
  assert.deepEqual(documentTitleKeys('d1'), ['/api/drives/d1/tree']);
  // The same key the sidebar's tree and a member change use, so one refresh serves all three.
  assert.ok(driveKeys('d1', { role: 'member', scope: null }).includes(documentTitleKeys('d1')[0]!));
});

test('losing access (self-removal) shows no access; a self-downgrade drops the controls', () => {
  assert.equal(new HttpError(404, 'Drive not found').code, null);
  assert.equal(new HttpError(503, 'Paused', 'PAUSED').code, 'PAUSED');
  assert.equal(isNoAccess(new HttpError(404, 'Drive not found')), true);
  assert.equal(isNoAccess(new HttpError(403, 'no')), true);
  assert.equal(isNoAccess(new HttpError(500, 'no')), false);
  assert.equal(isNoAccess(new Error('boom')), false);
  assert.deepEqual(pageAccess('full'), { canEdit: true, canManage: true });
  assert.deepEqual(pageAccess('edit'), { canEdit: true, canManage: false });
  assert.deepEqual(pageAccess('view'), { canEdit: false, canManage: false });
  assert.deepEqual(pageAccess(null), { canEdit: false, canManage: false });
});

test('the sidebar creates My drive once when none of the listed drives is the caller’s own', async () => {
  const c = client(async () => reply(200, { drive: { id: 'mine' } }));
  const shared = drive({ id: 'sam', name: 'My drive', kind: 'personal', is_mine: false });
  assert.deepEqual(await ensureMyDrive([shared], c), { ok: true, body: { drive: { id: 'mine' } } });
  assert.deepEqual(c.calls, ['POST /api/drives/mine']);
  const c2 = client(async () => reply(200, {}));
  assert.equal(await ensureMyDrive([drive({ kind: 'personal', is_mine: true })], c2), null);
  assert.deepEqual(c2.calls, []);
});
