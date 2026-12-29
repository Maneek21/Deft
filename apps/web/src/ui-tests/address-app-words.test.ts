import assert from 'node:assert/strict';
import test from 'node:test';
import { deftSays, heardFromApp, ownWindow } from '../lib/address-app-words';

// What an app at its own address may say to Deft: exactly these shapes, and a place in Deft only by its kind and id.
const says = (rest: Record<string, unknown>) => heardFromApp({ is: 'deft-app', v: 1, ...rest });
const opens = (what: unknown, ...id: unknown[]) => { const heard = says({ say: 'open', what, ...(id.length ? { id: id[0] } : {}) }); return heard?.say === 'open' ? heard.to : heard; };
const FILE = '0b9f6c1e-2f4a-4c1b-9a55-7f3f1f6f2d10';

test('the three short words, and nothing beside them', () => {
  for (const say of ['ready', 'own', 'gone']) assert.deepEqual(says({ say }), { say });
  for (const data of [null, undefined, 'ready', 7, [], ['ready'], {}, { say: 'ready' }, { is: 'deft-app', say: 'ready' }, { is: 'deft-app', v: 2, say: 'ready' }, { is: 'deft-app', v: '1', say: 'ready' },
    { is: 'deft', v: 1, say: 'ready' }, { is: 'deft-app', v: 1, say: 'ready', to: '/tasks' }, { is: 'deft-app', v: 1, say: 'now' }, { is: 'deft-app', v: 1, say: ['ready'] }, { is: 'deft-app', v: 1 }]) {
    assert.equal(heardFromApp(data), null, JSON.stringify(data));
  }
});

test('a place in Deft is made here from its kind and id', () => {
  assert.deepEqual(['task', 'page', 'event', 'file', 'drive'].map((what) => opens(what)), ['/tasks', '/knowledge', '/calendar', '/drive', '/drive']);
  assert.equal(opens('task', 'DEF-7'), '/tasks?task=DEF-7');
  assert.equal(opens('page', 'how we work'), '/knowledge?slug=how%20we%20work');
  assert.equal(opens('event', 'e-1'), '/calendar?event=e-1');
  assert.equal(opens('file', FILE), `/f/${FILE}`);
  assert.equal(opens('drive', 'anything'), '/drive', 'an id beside the drive says nothing');
  assert.equal(opens('task', 'x'.repeat(200)), `/tasks?task=${'x'.repeat(200)}`);
});

test('no other parameter, path or page gets in by an id', () => {
  assert.equal(opens('task', 'x&new=1'), '/tasks?task=x%26new%3D1');
  assert.equal(opens('task', '../settings'), '/tasks?task=..%2Fsettings');
  assert.equal(opens('page', 'a#b?c'), '/knowledge?slug=a%23b%3Fc');
  assert.equal(opens('event', '//evil.example'), '/calendar?event=%2F%2Fevil.example');
  for (const id of ['link', '../settings', `${FILE}/..`, `${FILE}?x=1`, ` ${FILE}`, 'x']) assert.equal(opens('file', id), null, id);
});

test('an unknown kind, and an id that is none, are dropped', () => {
  for (const what of ['settings', '', 'Task', 'constructor', '__proto__', 'toString', undefined, null, 1, ['task']]) assert.equal(opens(what), null, String(what));
  for (const id of ['', 'x'.repeat(201), 7, null, {}, ['DEF-7'], '\ud800', true]) for (const what of ['task', 'file']) assert.equal(opens(what, id), null, `${what} ${String(id)}`);
  assert.equal(opens('drive', 7), null);
  assert.equal(says({ say: 'open', what: 'task', id: 'DEF-7', to: 'https://evil.example' }), null);
});

test('what Deft says, and the way to the app’s own window', () => {
  assert.deepEqual(deftSays({ say: 'now', person: 'ada', workspace: 'ws', look: 'dark', shown: true }), { is: 'deft', v: 1, say: 'now', person: 'ada', workspace: 'ws', look: 'dark', shown: true });
  assert.deepEqual(deftSays({ say: 'out' }), { is: 'deft', v: 1, say: 'out' });
  assert.equal(ownWindow('https://email.team.example', 'ada', 'ws'), 'https://email.team.example/for#ada.ws');
});
