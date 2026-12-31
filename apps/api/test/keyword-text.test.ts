import assert from 'node:assert/strict';
import test from 'node:test';
import { keywordSearchText, matchedKeyword, notificationKeywordsSchema } from '../src/lib/keyword-text.js';

const match = (content: string) => matchedKeyword(keywordSearchText(content), ['launch']);

test('code does not trigger keyword alerts, but surrounding prose still can', () => {
  const examples = ['`launch`', '```\nlaunch\n```', '<code>launch</code>', '<pre>launch</pre>'];
  assert.deepEqual(examples.map(match), [null, null, null, null]);
  assert.equal(match('Use `draft` before launch'), 'launch');
});

test('underscore emphasis counts as styling without splitting identifiers', () => {
  assert.equal(match('The _launch_ is today'), 'launch');
  assert.equal(match('__LAUNCH__'), 'launch');
  assert.equal(match('pre_launch_check'), null);
});

test('keyword settings reject tags that message matching excludes', () => {
  assert.equal(notificationKeywordsSchema.safeParse([' @launch ']).success, false);
  assert.equal(notificationKeywordsSchema.safeParse(['launch', 'team@example.test']).success, true);
});

test('ordinary whole words match, longer words and handles do not', () => {
  assert.equal(match('Ready for LAUNCH!'), 'launch');
  assert.equal(match('relaunch'), null);
  assert.equal(match('@launch'), null);
});

test('voice clip markers never trigger keyword alerts', () => {
  const keywords = ['clip', 'uploading', 'ready', 'failed', 'abc'];
  for (const marker of ['[[clip:abc-123:uploading]]', '[[clip:abc-123:ready]]', '[[clip:abc-123:failed]]', '[[clip:abc-123]]']) {
    assert.equal(matchedKeyword(keywordSearchText(marker), keywords), null, marker);
  }
  assert.equal(match('[[clip:abc-123:ready]] launch'), 'launch');
});
