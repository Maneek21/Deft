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
    assert.match(screen, /'read:apps': '.*actions.*read:modules/i);
    assert.match(screen, /'invoke:apps': '.*read:modules.*propose batches for review.*cancel unsent work/i);
    assert.match(screen, /'read:app-runs': '.*batch/i);
    assert.match(screen, /appAccess\(/);
  }
  assert.match(authorize, /renew.*even without offline_access/i);
  assert.match(settings, /stays connected until you revoke it here/i);
  assert.match(settings, /stays connected until you revoke it under Your connections/i);
  const apps = settings.split("id: 'apps',")[1]!.split('scopes:')[0]!;
  assert.match(apps, /read.*update.*tasks.*bulk.*unlinked/i);
  assert.match(settings, /switching to this option.*read permissions/i);
  assert.match(authorize, /starts read-only/i);
  assert.match(settings, /'offline_access': '.*renew/i);
});

test('App reads and task changes describe only selected data', () => {
  for (const read of ['read:apps', 'read:app-runs']) {
    const summary = presets.accessSummary([read, 'write:tasks'], 'you');
    assert.match(summary, /read the selected data/);
    assert.doesNotMatch(summary, /workspace context/);
  }
});

test('record actions and action batches use independent permissions in every combination', () => {
  const names = ['read:modules', 'read:apps', 'invoke:apps', 'read:app-runs'];
  for (let mask = 0; mask < 16; mask++) for (const mixed of [false, true]) {
    const selected = names.filter((_, index) => mask & (1 << index));
    if (mixed) selected.push('write:tasks', 'offline_access');
    const modules = selected.includes('read:modules');
    const inspect = selected.includes('read:apps');
    const invoke = selected.includes('invoke:apps');
    const runs = selected.includes('read:app-runs');
    const original = [...selected];
    const access = presets.appAccess(selected);
    const reads = access.reads.join(' ');
    const writes = access.writes.join(' ');
    assert.equal(reads.includes('Inspect actions for App records'), modules && inspect);
    assert.equal(reads.includes('List and inspect available App actions'), inspect);
    assert.equal(reads.includes('status of your own action batches'), runs);
    assert.equal(access.canInvoke, modules && invoke);
    assert.equal(writes.includes('Run reviewed App actions'), modules && invoke);
    assert.equal(writes.includes('Propose batches'), inspect && invoke);
    assert.equal(writes.includes('Cancel unsent work'), runs && invoke);
    const inactive = invoke && !modules && !inspect && !runs;
    assert.equal(access.inactiveInvoke, inactive);
    assert.equal(Boolean(access.warning), inactive);
    assert.equal(access.effective.some(presets.isActionScope), mixed || (invoke && !inactive));
    assert.deepEqual(selected, original);
    assert.deepEqual(access.effective, original.filter(scope => !inactive || scope !== 'invoke:apps'));
  }
});

test('guest App permissions keep own batch rights and unrelated choices only', () => {
  const names = ['read:modules', 'write:modules', 'read:apps', 'read:app-private-resources', 'invoke:apps', 'read:app-runs'];
  for (let mask = 0; mask < 1 << names.length; mask++) {
    const selected = names.filter((_, index) => mask & (1 << index));
    selected.push('write:tasks', 'offline_access');
    const original = [...selected];
    const runs = selected.includes('read:app-runs');
    const invoke = selected.includes('invoke:apps');
    const guest = presets.appAccess(selected, true);
    assert.equal(guest.canInvoke, false);
    assert.equal(guest.inactiveInvoke, invoke && !runs);
    assert.equal(guest.reads.length, Number(runs));
    if (runs) assert.match(guest.reads.join(' '), /status of your own action batches/);
    assert.equal(guest.writes.length, Number(invoke && runs));
    if (invoke && runs) assert.match(guest.writes.join(' '), /Cancel unsent work/);
    assert.doesNotMatch(guest.warning, /invoke:apps alone|choose read:apps|choose read:modules/i);
    assert.deepEqual(guest.effective, original.filter(scope =>
      scope === 'write:tasks' || scope === 'offline_access' || scope === 'read:app-runs' || (scope === 'invoke:apps' && runs)));
    assert.deepEqual(selected, original);
  }
});

test('first setup and authorization explain requests and private data before connecting', () => {
  const first = settings.split('id="setup-heading"')[1]!.split('{error &&')[0]!;
  const empty = settings.split('Connect your first AI app')[1]!.split('</p>')[0]!;
  assert.match(empty, /ask for updates each time.*private Drive documents.*personal memory/i);
  for (const screen of [first, authorize]) {
    assert.match(screen, /ask for updates each time/i);
    assert.doesNotMatch(screen, /Private notes and memories/);
  }
  assert.match(first, /private Drive documents, your notes, the details of\s+calendar events you can see, and your personal memory/);
  assert.match(first, /guest && <p>As a guest you can’t create projects or use App records/);
  assert.match(authorize, /read:workspace[^\n]*private Drive documents/i);
  assert.match(authorize, /read:wiki[^\n]*personal memory/i);
  assert.match(authorize, /guests cannot create projects/i);
  assert.match(authorize, /owners and admins can pause/i);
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
  const actions = authorize.split('What this app can and cannot do')[1]!.split('</ul>')[0]!;
  assert.match(actions, /bulk updates/i);
  assert.match(actions, /Drive documents.*suggestions/i);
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
