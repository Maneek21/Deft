import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getSettingsNavGroups, isSettingsItemActive } from './settings-navigation';

test('OAuth consent names the settings page where members can revoke access', () => {
  const destination = getSettingsNavGroups('member').flatMap((group) => group.items)
    .find((item) => item.href === '/settings/mcp-access');
  assert.ok(destination);
  const consent = readFileSync(new URL('../app/oauth/authorize/page.tsx', import.meta.url), 'utf8');
  assert.ok(consent.includes(`Settings → ${destination.name}`), `Expected Settings → ${destination.name}`);
});

test('members and guests see personal settings without admin destinations; members also see Download your data, Task templates and Project recovery', () => {
  for (const [role, more] of [['member', ['/settings/your-data', '/settings/library', '/settings/projects']], ['guest', []]] as const) {
    const items = getSettingsNavGroups(role).flatMap((group) => group.items);
    assert.deepEqual(items.map((item) => item.href), ['/settings', '/settings/profile', '/settings/documents', '/settings/appearance', '/settings/mcp-access', '/settings/calendar', ...more, '/license']);
  }
});

test('administrators get distinct personal, workspace and service connection destinations', () => {
  for (const role of ['owner', 'admin'] as const) {
    const groups = getSettingsNavGroups(role);
    const groupFor = (href: string) => groups.find((group) => group.items.some((item) => item.href === href));
    assert.equal(groupFor('/settings/mcp-access')?.label, 'Your account');
    assert.equal(groupFor('/settings/integrations')?.label, 'Agents & AI');
    assert.equal(groupFor('/settings/api-access')?.advanced, true);
    assert.equal(groupFor('/settings/apps')?.label, 'Workspace');
    assert.equal(groupFor('/settings/modules'), undefined, 'Settings → Modules is now part of Apps');
    assert.equal(groupFor('/settings/workflows')?.label, 'Work management');
    const hrefs = groups.flatMap((group) => group.items.map((item) => item.href));
    assert.equal(new Set(hrefs).size, hrefs.length);
  }
});

test('Documents is in Your account after Profile for every role; Drives is in Workspace after People for owners and admins only (U11)', () => {
  for (const role of ['member', 'guest', 'admin', 'owner'] as const) {
    const groups = getSettingsNavGroups(role);
    const account = groups.find((group) => group.label === 'Your account');
    const hrefs = account?.items.map((item) => item.href) ?? [];
    assert.equal(hrefs[hrefs.indexOf('/settings/profile') + 1], '/settings/documents', `${role}: Documents after Profile`);
    const documents = account?.items.find((item) => item.href === '/settings/documents');
    assert.deepEqual(documents && { name: documents.name, description: documents.description },
      { name: 'Documents', description: 'How agents edit documents you ask about.' });
    const drives = groups.flatMap((group) => group.items.map((item) => ({ group: group.label, item }))).filter(({ item }) => item.href === '/settings/drives');
    if (role === 'member' || role === 'guest') {
      assert.deepEqual(drives, [], `${role}: no Drives`);
    } else {
      assert.equal(drives.length, 1, `${role}: Drives once`);
      assert.equal(drives[0].group, 'Workspace');
      assert.deepEqual({ name: drives[0].item.name, description: drives[0].item.description }, { name: 'Drives', description: 'Private drives that need a manager.' });
      const workspace = groups.find((group) => group.label === 'Workspace')!.items.map((item) => item.href);
      assert.equal(workspace[workspace.indexOf('/settings/members') + 1], '/settings/drives', `${role}: Drives after People`);
    }
  }
});

test('Links outside says what its links give, a file or a copy of a doc', () => {
  const item = getSettingsNavGroups('owner').flatMap((group) => group.items).find(({ href }) => href === '/settings/links')!;
  assert.equal(item.description, 'Links that let people without an account download a file or read a copy of a doc.');
});

test('Appearance is in Your account after Documents, for every role, guests included', () => {
  for (const role of ['member', 'guest', 'admin', 'owner'] as const) {
    const account = getSettingsNavGroups(role).find((group) => group.label === 'Your account')!;
    const hrefs = account.items.map((item) => item.href);
    assert.equal(hrefs[hrefs.indexOf('/settings/documents') + 1], '/settings/appearance', role);
    assert.equal(account.items.find((item) => item.href === '/settings/appearance')?.name, 'Appearance');
  }
});

test('looking for claude, codex or agent finds the page they are set up on, for those who may open it', () => {
  const found = (role: 'owner' | 'admin' | 'member' | 'guest', word: string) => getSettingsNavGroups(role).flatMap((group) => group.items)
    .some((item) => item.href === '/settings/agent-employees' && `${item.name} ${item.description}`.toLowerCase().includes(word));
  for (const word of ['claude', 'codex', 'agent']) {
    assert.deepEqual([found('owner', word), found('admin', word), found('member', word), found('guest', word)], [true, true, false, false], word);
  }
});

test('nested settings routes keep their parent navigation item active', () => {
  assert.equal(isSettingsItemActive('/settings/agent-employees/create', '/settings/agent-employees'), true);
  assert.equal(isSettingsItemActive('/settings/profile', '/settings'), false);
  assert.equal(isSettingsItemActive('/settings/agent-employees', '/settings/agent'), false);
});
