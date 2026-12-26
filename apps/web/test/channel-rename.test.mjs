import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

// Run just the list projection and the header callbacks with synthetic rows
// and a fake save. No route, chat effects or network clients are loaded.
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const route = read('../../api/src/routes/spaces.ts');
const chat = read('../src/components/space-chat.tsx');
const composing = read('../src/lib/composing-key.ts').match(/export (function isComposingKey\()event: .+(\): )boolean( \{[\s\S]*?\n\})/);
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
    sayFailed(message, once) { state.notices.push(message); state.noticeName = once; },
    withdrawToast(once) { if (once === state.noticeName) state.notices = []; },
    refreshSpaces() { state.name = state.saved; },
    isComposingKey: runInNewContext('(' + composing[1] + 'event)' + composing[3] + ')'),
  };
  const onStartRename = runInNewContext(flags + '\n(' + start + ')', context);
  state.title = runInNewContext(title, { name: state.name, onStartRename });
  state.start = onStartRename;
  state.press = (key, nativeEvent = { isComposing: false, keyCode: key === 'Enter' ? 13 : 27 }) =>
    runInNewContext('(' + enter + ')', context)({ key, nativeEvent, preventDefault() {} });
  state.type = name => { context.renameValue = name; };
  state.typed = () => context.renameValue;
  state.submit = name => { state.type(name); return state.press('Enter'); };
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

test('the Enter and the Escape of an input method keep the editor open with what was typed', async () => {
  const chat = channel('public', 'ivy', async () => { throw new Error('nothing is saved yet'); });
  chat.start();
  chat.type('果樹園');
  for (const nativeEvent of [{ isComposing: true, keyCode: 229 }, { isComposing: false, keyCode: 229 }]) {
    await chat.press('Enter', nativeEvent);
    await chat.press('Escape', nativeEvent);
    assert.deepEqual([chat.editing, chat.typed(), chat.notices.length], [true, '果樹園', 0]);
  }
  await chat.press('Escape');
  assert.deepEqual([chat.editing, chat.typed()], [false, 'Garden']);
});

for (const [reason, failing] of [
  ['refused', async () => ({ ok: false })],
  ['offline', async () => { throw new Error('offline'); }],
]) {
  test(`a failed rename (${reason}) shows feedback and keeps the editor open`, async () => {
    let save = failing;
    const chat = channel('public', 'ivy', (...sent) => save(...sent));
    chat.start();
    await chat.submit('Orchard');
    assert.match(chat.notices[0] ?? '', /rename/i);
    assert.equal(chat.name, 'Garden');
    assert.equal(chat.editing, true);
    // The message goes once the same rename worked.
    save = async (path, body) => { chat.saved = body.name; return { ok: true }; };
    await chat.submit('Orchard');
    assert.deepEqual([chat.name, chat.notices], ['Orchard', []]);
  });
}
