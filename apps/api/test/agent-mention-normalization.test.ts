import assert from 'node:assert/strict';
import { test } from 'node:test';

import { normalizePlainAgentMentions } from '../src/lib/agent-mention-normalization.js';
import { plainHandles } from '../src/lib/conversation-text.js';
import { parseMentions } from '../src/lib/mentions.js';
test('native dispatch respects the rollout gate while legacy mentions remain callable', () => {
  const previous = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  const body = '[[deft:person:native-user]] <@legacy-user|Legacy>';
  try {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'false';
    assert.deepEqual(parseMentions(body).userIds, ['legacy-user']);
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = 'true';
    assert.deepEqual(parseMentions(body).userIds, ['native-user', 'legacy-user']);
  } finally {
    if (previous === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = previous;
  }
});
test('native identity placeholders never become fuzzy agent handles', () => {
  const content = '<p><span data-deft-ref-kind="person" data-deft-ref-id="sam">@Person</span></p>';
  const result = normalizePlainAgentMentions(content, [{ userId: 'wrong-agent', name: 'Person', slug: 'person' }]);
  assert.equal(result.content, content);
  assert.deepEqual(result.resolvedUserIds, []);
});

test('resolves exact typed agent names and slugs into structured mentions', () => {
  const agents = [{ userId: 'rita-user', name: 'Rita', slug: 'research-agent' }];

  assert.deepEqual(normalizePlainAgentMentions('@Rita review this', agents), {
    content: '<@rita-user|Rita> review this',
    resolvedUserIds: ['rita-user'],
    ambiguousAliases: [],
  });
  assert.equal(
    normalizePlainAgentMentions('<p>Ask @research-agent today.</p>', agents).content,
    '<p>Ask <@rita-user|Rita> today.</p>',
  );
});

test('a dash separates two mentions only when a second handle starts', () => {
  const agents = ['one', 'two', 'one-two', 'three-four'].map(slug => ({ userId: slug, name: slug, slug }));
  for (const [text, ids] of [
    ['@one-@two', ['one', 'two']],
    ['@one-two-@three-four-@one', ['one-two', 'three-four', 'one']],
    ['@one-two', ['one-two']],
    ['@one-unknown', []],
    ['owner-@two', []],
  ] as const) {
    const result = normalizePlainAgentMentions(text, agents);
    assert.deepEqual(result.resolvedUserIds, ids, text);
    assert.deepEqual(parseMentions(result.content).userIds, ids, text);
  }
  assert.deepEqual(plainHandles('@one-@two'), ['one', 'two']);
  for (const picked of ['<@two|two>', '[[deft:person:two]]', '<span data-deft-ref-kind="person" data-deft-ref-id="two">@Person</span>']) {
    assert.ok(plainHandles('@one-' + picked).includes('one'));
    assert.equal(normalizePlainAgentMentions('@one-' + picked, agents).content, '<@one|one>-' + picked);
  }
  assert.equal(normalizePlainAgentMentions('<p>@one-@two</p>', agents).content, '<p><@one|one>-<@two|two></p>');
});

test('does not resolve email fragments or fuzzy names', () => {
  const agents = [{ userId: 'rita-user', name: 'Rita', slug: 'rita' }];
  const content = 'Email owner@rita.com or ask @Rit later.';
  assert.equal(normalizePlainAgentMentions(content, agents).content, content);
});

test('a handle can use any alphabet and leaves quoted examples and package names intact', () => {
  const aliases = ['müller', 'josé', 'राहुल', '凯', 'types', '3pm'];
  const agents = aliases.map(name => ({ userId: name, name, slug: name }));
  for (const name of aliases.slice(0, 4)) {
    assert.deepEqual(normalizePlainAgentMentions(`please @${name} check`, agents).resolvedUserIds, [name]);
  }
  const content = 'Please upgrade @types/node @3pm, me@müller.com\n> @josé\n`@凯` <blockquote>@राहुल</blockquote>';
  assert.equal(normalizePlainAgentMentions(content, agents).content, content);
  assert.equal(normalizePlainAgentMentions('> @josé\n@josé please check', agents).content, '> @josé\n<@josé|josé> please check');
});

test('flags ambiguous aliases instead of choosing an employee', () => {
  const result = normalizePlainAgentMentions('@Rita take this', [
    { userId: 'rita-one', name: 'Rita', slug: 'rita-ops' },
    { userId: 'rita-two', name: 'Rita', slug: 'rita-sales' },
  ]);

  assert.equal(result.content, '@Rita take this');
  assert.deepEqual(result.resolvedUserIds, []);
  assert.deepEqual(result.ambiguousAliases, ['rita']);
});
