import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as presets from '../lib/oauth-access-preset';
import { serverScopes } from './server-scopes';

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const settings = source('../app/(app)/settings/mcp-access/page.tsx');
const authorize = source('../app/oauth/authorize/page.tsx');

test('setup discloses visible event details, task breadth and renewable sessions', () => {
  for (const screen of [settings, authorize]) {
    assert.match(screen, /'read:workspace': '[^'\n]*visible calendar event details/i);
    for (const name of ['read:apps', 'invoke:apps']) {
      assert.ok(screen.split("'" + name + "': '")[1]!.split("'")[0]!.includes('read:modules'));
    }
    assert.match(screen, /renew.*even without offline_access/i);
    assert.match(screen, /appAccess\(/);
  }
  const apps = settings.split("id: 'apps',")[1]!.split('scopes:')[0]!;
  assert.match(apps, /read.*update.*tasks.*bulk.*unlinked/i);
  assert.match(settings, /switching to this option.*read permissions/i);
  assert.match(authorize, /starts read-only/i);
});

test('App capability inspection and execution each require record access', () => {
  for (const modules of [false, true]) for (const inspect of [false, true]) for (const invoke of [false, true]) {
    const selected = [
      ...(modules ? ['read:modules'] : []), ...(inspect ? ['read:apps'] : []),
      ...(invoke ? ['invoke:apps'] : []), 'read:app-runs',
    ];
    const original = [...selected];
    const access = presets.appAccess(selected);
    assert.equal(access.canInspect, modules && inspect);
    assert.equal(access.canInvoke, modules && invoke);
    assert.equal(access.missingRecords, !modules && (inspect || invoke));
    assert.deepEqual(selected, original);
    assert.ok(access.effective.includes('read:app-runs'));
    assert.equal(access.effective.includes('read:apps'), modules && inspect);
    assert.equal(access.effective.includes('invoke:apps'), modules && invoke);
  }
});

test('first setup and authorization explain requests and private data before connecting', () => {
  const first = settings.split('id="setup-heading"')[1]!.split('{error &&')[0]!;
  const empty = settings.split('Connect your first AI app')[1]!.split('</p>')[0]!;
  assert.match(empty, /ask for updates each time.*read:workspace.*private Drive documents.*read:wiki.*personal memory/i);
  for (const screen of [first, authorize]) {
    assert.match(screen, /ask for updates each time/i);
    assert.match(screen, /read:workspace[^\n]*private Drive documents/i);
    assert.match(screen, /read:wiki[^\n]*personal memory/i);
    assert.match(screen, /guests cannot create projects/i);
    assert.match(screen, /owners and admins can pause/i);
    assert.doesNotMatch(screen, /Private notes and memories/);
  }
});

test('private App context is a separate choice for personal tokens', () => {
  assert.doesNotMatch(authorize, /read:app-private-resources/);
  assert.doesNotMatch(settings.match(/const APP_SCOPES = .+/)![0], /read:app-private-resources/);
  assert.match(settings, /AVAILABLE_SCOPES = .*'read:app-private-resources'/);
  assert.doesNotMatch(settings, /remote\?\.scopes \?\? AVAILABLE_SCOPES/);
  const reset = settings.split('function resetSetup()')[1]!.split('return (')[0]!;
  assert.match(reset, /setCustomScopes\(READ_SCOPES\)/);
  assert.match(reset, /setAccessPreset\(selectedClientOption.defaultPreset\)/);
  assert.match(reset, /setTokenName\(selectedClientOption.tokenName\)/);
});

test('the authorization action list discloses bulk effects and guest limits', () => {
  const actions = authorize.split('What this app can do')[1]!.split('</ul>')[0]!;
  assert.match(actions, /bulk updates/i);
  assert.match(actions, /guests cannot save workspace memory/i);
  assert.match(actions, /bulk record creation needs approval in Deft/i);
  assert.match(actions, /<Cannot>Use App records as a guest<\/Cannot>/);
});

test('every active resource permission belongs to just one area and narrowing preserves order', () => {
  const all = serverScopes('REMOTE_MCP_AUTHORIZATION_SCOPES');
  const choices = presets.narrowerChoices(all);
  assert.deepEqual(choices.flatMap(({ scopes }) => scopes.filter(s => s !== 'offline_access')).sort(),
    all.filter(s => s !== 'offline_access').sort());
  for (const { scopes } of choices) {
    assert.deepEqual(scopes, all.filter(s => scopes.includes(s)));
    assert.ok(scopes.includes('offline_access'));
    assert.deepEqual(presets.narrowerChoices(scopes), []);
  }
});

test('a narrower choice only keeps previously checked permissions and session preference', () => {
  const selected = ['read:tasks', 'write:messages', 'read:wiki', 'offline_access'];
  assert.deepEqual(presets.limitAccess(selected, 'Tasks'), ['read:tasks', 'offline_access']);
  assert.deepEqual(presets.limitAccess(selected, 'Chat'), ['write:messages', 'offline_access']);
  assert.deepEqual(presets.limitAccess(selected, 'Calendar'), []);
  assert.deepEqual(presets.limitAccess(['read:modules'], 'Apps'), ['read:modules']);
  assert.deepEqual(presets.limitAccess(['read:workspace', 'read:wiki'], 'Wiki'), ['read:wiki']);
  assert.deepEqual(presets.limitAccess(['read:workspace'], 'Workspace'), ['read:workspace']);
  assert.deepEqual(presets.limitAccess(['read:defty-history', 'write:bulk'], 'Workspace'), []);
});
