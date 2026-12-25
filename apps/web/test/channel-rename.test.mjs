import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

// Run just the list projection and the header callbacks with synthetic rows
// and a fake save. No route, chat effects or network clients are loaded.
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const route = read('../../api/src/routes/spaces.ts');
const chat = read('../src/components/space-chat.tsx');
const header = read('../src/components/space-chat-header.tsx');
const projection = route.match(/const enriched = (orgSpaces\.map[\s\S]*?);/)[1];
const flags = ['isDm', 'canRename']
  .map(name => chat.match(new RegExp('^  const ' + name + ' = .+;$', 'm'))[0])
  .join('\n');
const start = chat.match(/onStartRename=\{(.+)\}/)[1];
const title = header.match(/title=\{(onStartRename .+)\}/)[1];
const enter = chat.match(/aria-label="Channel name"[\s\S]*?onKeyDown=\{([\s\S]*?)\}\s+onBlur=/)[1];

function channel(type, creator, save) {
  const state = { editing: false, name: 'Garden', notices: [] };
  const [row] = runInNewContext(projection, {
    user: { id: 'ivy' }, memberIdsBySpace: new Map(), pastMembersBySpace: new Map(),
    orgSpaces: [{ id: 'a', type, created_by: creator }],
  });
  assert.equal('created_by' in row, false);
  const context = {
    spaceType: type, spaceId: 'a', spaces: [row], activeSpaceIdRef: { current: 'a' },
    displayName: state.name, name: state.name, api: { patch: save },
    setRenamingSpace(value) { state.editing = value; },
    setRenameValue(value) { context.renameValue = value; },
    sayFailed(message) { state.notices.push(message); },
    refreshSpaces() { state.name = state.saved; },
  };
  const onStartRename = runInNewContext(flags + '\n(' + start + ')', context);
  state.title = runInNewContext(title, { name: state.name, onStartRename });
  state.start = onStartRename;
  state.submit = name => {
    context.renameValue = name;
    return runInNewContext('(' + enter + ')', context)({ key: 'Enter', preventDefault() {} });
  };
  return state;
}

test('other viewers, channels without a creator and direct messages have no rename hint or handler', () => {
  for (const [type, creator] of [['public', 'fern'], ['private', null], ['dm', 'ivy'], ['group_dm', 'ivy']]) {
    const chat = channel(type, creator);
    assert.equal(chat.title, 'Garden');
    assert.equal(chat.start, undefined);
  }
});

test('a creator can rename a channel and the chat refreshes its name', async () => {
  assert.match(route, /const orgSpaces = await db\.select\(\{[^}]*created_by: spaces\.created_by/);
  const chat = channel('private', 'ivy', async (path, body) => {
    assert.equal(path, '/api/spaces/a');
    chat.saved = body.name;
    return { ok: true };
  });
  assert.match(chat.title, /Double-click to rename/);
  chat.start();
  assert.equal(chat.editing, true);
  await chat.submit('  Orchard  ');
  assert.equal(chat.name, 'Orchard');
  assert.equal(chat.editing, false);
  assert.deepEqual(chat.notices, []);
});

for (const [reason, save] of [
  ['refused', async () => ({ ok: false })],
  ['offline', async () => { throw new Error('offline'); }],
]) {
  test(`a failed rename (${reason}) shows feedback and keeps the editor open`, async () => {
    const chat = channel('public', 'ivy', save);
    chat.start();
    await chat.submit('Orchard');
    assert.match(chat.notices[0] ?? '', /rename/i);
    assert.equal(chat.name, 'Garden');
    assert.equal(chat.editing, true);
  });
}
