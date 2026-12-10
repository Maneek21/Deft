import assert from 'node:assert/strict';
import test from 'node:test';
import { generalAccess, type GeneralAccess } from './share-access';

// The Share dialog's "General access" row (design 3.3; plan U8). It is drawn
// only from what the viewer already has: the redacted `document.drive` from
// GET /api/documents/:id and the viewer's own row in GET /api/drives. The
// members disclosure and the Manage link are only for someone with full
// access on the drive (rule C4: GET /api/drives/:id/members answers only them).

type Listed = NonNullable<Parameters<typeof generalAccess>[0]['listed']>;
const ORG = 'Acme';
const OPEN = { id: 'd-eng', name: 'Engineering', kind: 'open' };
const PRIVATE = { id: 'd-design', name: 'Design', kind: 'private' };
const PERSONAL = { id: 'd-me', name: 'My drive', kind: 'personal' };
const HIDDEN = { id: 'd-hidden', name: null, kind: null };

const row = (over: Partial<Listed> = {}): Listed => ({
  kind: 'open', default_role: 'edit', role: 'edit', is_mine: false, owner_name: null, ...over,
});

/** Every string the row can show. */
const strings = (access: GeneralAccess) => [access.line1, access.line2, access.roleText, access.manageHref].filter((s): s is string => s !== null);

test('an open drive: everyone in the workspace, through the drive, guests not included, with the default role', () => {
  const access = generalAccess({ orgName: ORG, drive: OPEN, listed: row({ kind: 'open', default_role: 'edit', role: 'edit' }) });
  assert.equal(access.icon, 'building');
  assert.equal(access.line1, 'Everyone in Acme');
  assert.equal(access.line2, 'Through the Engineering drive · guests aren\'t included');
  assert.equal(access.roleText, 'Can edit');
  assert.equal(access.listMembers, false);
  assert.equal(access.manageHref, null);
  assert.equal(generalAccess({ orgName: ORG, drive: OPEN, listed: row({ kind: 'open', default_role: 'view' }) }).roleText, 'Can view');
  assert.equal(generalAccess({ orgName: ORG, drive: OPEN, listed: row({ kind: 'open', default_role: 'comment' }) }).roleText, 'Can comment');
});

test('a private drive: members of the drive, through the drive', () => {
  const access = generalAccess({ orgName: ORG, drive: PRIVATE, listed: row({ kind: 'private', default_role: null, role: 'edit' }) });
  assert.equal(access.icon, 'lock');
  assert.equal(access.line1, 'Members of Design');
  assert.equal(access.line2, 'Through the drive');
  assert.equal(access.roleText, null);
});

test('the viewer\'s own personal drive: only you, your drive', () => {
  const access = generalAccess({ orgName: ORG, drive: PERSONAL, listed: row({ kind: 'personal', default_role: null, role: 'full', is_mine: true }) });
  assert.equal(access.icon, 'user');
  assert.equal(access.line1, 'Only you');
  assert.equal(access.line2, 'Your drive');
  assert.equal(access.roleText, null);
});

test('someone else\'s personal drive: their name, or "A personal drive" when the owner is hidden', () => {
  const named = generalAccess({ orgName: ORG, drive: { ...PERSONAL, id: 'd-sam' }, listed: row({ kind: 'personal', default_role: null, role: 'edit', owner_name: 'Sam Lee' }) });
  assert.equal(named.icon, 'user');
  assert.equal(named.line1, 'Sam Lee\'s drive');
  assert.equal(named.line2, null);
  const hidden = generalAccess({ orgName: ORG, drive: { ...PERSONAL, id: 'd-x' }, listed: row({ kind: 'personal', default_role: null, role: 'edit', owner_name: null }) });
  assert.equal(hidden.line1, 'A personal drive');
  assert.equal(hidden.line2, null);
  assert.doesNotMatch(strings(hidden).join(' '), /My drive/, 'the stored name of someone else\'s drive is never shown');
});

test('a drive the viewer can\'t see: people with access to its drive, no names, no members, no link', () => {
  for (const listed of [null, row({ kind: 'private', role: 'full' })]) {
    const access = generalAccess({ orgName: ORG, drive: HIDDEN, listed });
    assert.equal(access.icon, 'lock');
    assert.equal(access.line1, 'People with access to its drive');
    assert.equal(access.line2, null);
    assert.equal(access.roleText, null);
    assert.equal(access.listMembers, false);
    assert.equal(access.manageHref, null);
    const text = strings(access).join(' ');
    for (const name of ['Engineering', 'Design', 'My drive', 'd-hidden']) assert.doesNotMatch(text, new RegExp(name), `no "${name}" in ${text}`);
  }
});

test('the members disclosure and the Manage link only for full access on the drive', () => {
  const full = generalAccess({ orgName: ORG, drive: PRIVATE, listed: row({ kind: 'private', default_role: null, role: 'full' }) });
  assert.equal(full.listMembers, true);
  assert.equal(full.manageHref, '/drive/d-design?tab=members');
  for (const role of ['edit', 'comment', 'view', null] as const) {
    const access = generalAccess({ orgName: ORG, drive: PRIVATE, listed: row({ kind: 'private', default_role: null, role }) });
    assert.equal(access.listMembers, false, `${role}: no members`);
    assert.equal(access.manageHref, null, `${role}: no Manage link`);
  }
  // Without the viewer's own row there is no role to go on.
  const unlisted = generalAccess({ orgName: ORG, drive: PRIVATE, listed: null });
  assert.equal(unlisted.line1, 'Members of Design');
  assert.equal(unlisted.listMembers, false);
  assert.equal(unlisted.manageHref, null);
  // Neither for any role other than full on any other kind of drive.
  for (const [drive, kind] of [[OPEN, 'open'], [PERSONAL, 'personal']] as const) {
    for (const role of ['edit', 'comment', 'view', null] as const) {
      const access = generalAccess({ orgName: ORG, drive, listed: row({ kind, role, is_mine: kind === 'personal' }) });
      assert.equal(access.listMembers, false, `${kind} ${role}`);
      assert.equal(access.manageHref, null, `${kind} ${role}`);
    }
  }
});
