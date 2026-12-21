import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { membersKey, spacesKey } from './document-keys';
import { PrincipalPicker } from './principal-picker';

// The people-and-chats picker (design 3.3 and 5; plan U8, review P7). The
// Share dialog passes excludeSelf (you can't share with yourself: SELF_SHARE);
// the drive Members tab passes false, so an owner or admin can add themselves
// to a private drive (spec 5.2). A system member is never offered, nor anyone
// already in `exclude`.

const SCOPE = 'org-1:user-me:session-a:0';
const MEMBERS = [
  { id: 'user-me', name: 'Mia Member', kind: 'human', avatar_url: null },
  { id: 'user-ana', name: 'Mia Ana', kind: 'human', avatar_url: null },
  { id: 'user-taken', name: 'Mia Taken', kind: 'human', avatar_url: null },
  { id: 'user-sys', name: 'Mia System', kind: 'system', avatar_url: null },
];
const SPACES = [
  { id: 'space-1', name: 'miami', type: 'channel' },
  { id: 'space-dm', name: 'mia-dm', type: 'dm' },
];

function markup(excludeSelf: boolean, exclude: string[] = []): string {
  const fallback = { [membersKey(SCOPE)!]: MEMBERS, [spacesKey(SCOPE)!]: SPACES };
  return renderToStaticMarkup(createElement(
    SWRConfig, { value: { fallback, provider: () => new Map() } },
    createElement(PrincipalPicker, {
      scope: SCOPE, selfId: 'user-me', excludeSelf, exclude: new Set(exclude), picked: null, onPick: () => {}, initialQuery: 'mia',
    }),
  ));
}

/** The options' visible names, in order. */
function options(html: string): string[] {
  return [...html.matchAll(/<li[^>]*role="option"[^>]*>([\s\S]*?)<\/li>/g)]
    .map((m) => m[1]!.match(/data-principal-name="true"[^>]*>([^<]*)</)?.[1] ?? '');
}

test('with excludeSelf the caller is not offered; the others and the chat are', () => {
  const html = markup(true);
  const names = options(html);
  assert.ok(!names.includes('Mia Member'), `the caller is not an option: ${names.join(', ')}`);
  assert.ok(names.includes('Mia Ana'));
  assert.ok(names.includes('#miami'));
  assert.match(html, /role="listbox"/);
  assert.match(html, />Person</);
  assert.match(html, />Chat</);
});

test('an agent is offered as an agent, not as a person', () => {
  const members = [{ id: 'user-bot', name: 'Miabot', kind: 'agent', avatar_url: null }, { id: 'user-ana', name: 'Mia Ana', kind: 'human', avatar_url: null }];
  const fallback = { [membersKey(SCOPE)!]: members, [spacesKey(SCOPE)!]: [] };
  const html = renderToStaticMarkup(createElement(
    SWRConfig, { value: { fallback, provider: () => new Map() } },
    createElement(PrincipalPicker, { scope: SCOPE, selfId: 'user-me', excludeSelf: true, exclude: new Set<string>(), picked: null, onPick: () => {}, initialQuery: 'mia' }),
  ));
  const kinds = [...html.matchAll(/data-principal-name="true"[^>]*>([^<]*)<\/span><span[^>]*>([^<]*)</g)].map((m) => `${m[1]}: ${m[2]}`);
  assert.deepEqual(kinds, ['Miabot: Agent', 'Mia Ana: Person']);
});

test('without excludeSelf the caller is offered (the drive Members tab adding yourself)', () => {
  const names = options(markup(false));
  assert.ok(names.includes('Mia Member'), `the caller is an option: ${names.join(', ')}`);
});

test('a system member, a DM and anyone already excluded are never offered', () => {
  for (const excludeSelf of [true, false]) {
    const names = options(markup(excludeSelf, ['user:user-taken']));
    assert.ok(!names.includes('Mia System'), `${excludeSelf}: no system member`);
    assert.ok(!names.includes('Mia Taken'), `${excludeSelf}: no one already excluded`);
    assert.ok(!names.includes('#mia-dm'), `${excludeSelf}: no DM`);
  }
});

test('a query nobody matches says "No one matches."', () => {
  const fallback = { [membersKey(SCOPE)!]: MEMBERS, [spacesKey(SCOPE)!]: SPACES };
  const html = renderToStaticMarkup(createElement(
    SWRConfig, { value: { fallback, provider: () => new Map() } },
    createElement(PrincipalPicker, { scope: SCOPE, selfId: 'user-me', excludeSelf: true, exclude: new Set<string>(), picked: null, onPick: () => {}, initialQuery: 'zzz' }),
  ));
  assert.match(html, /No one matches\./);
  assert.doesNotMatch(html, /role="option"/);
});
