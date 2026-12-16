import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCitationReadQuestion } from '../src/lib/agent-request-policy.js';
import {
  extractPostMessageAction,
  extractStatusUpdateAction,
  hasExplicitCreateTaskIntent,
  hasExplicitRegisteredWriteIntent,
  isDiscussionTaskCommand,
} from '../src/workers/handlers/agent-reply.js';
import { BASE_OUTCOMES } from './fixtures/read-question-base-outcomes.js';
import { BASE_PINNED, CITATION_VARIANTS } from './fixtures/read-question-base-pinned.js';
import { EXACT_PATTERN } from './fixtures/read-question-corpus.js';

// Round 5: the only read-question rule is the citation question. Every other phrase keeps
// base 85688a3d3's gate outcomes, recorded in read-question-base-outcomes.ts by running base's own code.

const strip = (content: string) => content
  .replace(/<@[a-zA-Z0-9_-]+(?:\|[^>]+)?>/g, '')
  .replace(/(^|[^\p{L}\p{M}\p{N}_])@(agent|defty|deft)\b/giu, '$1')
  .replace(/\s+/g, ' ')
  .trim();
const outcomes = (text: string) => ({
  registered: hasExplicitRegisteredWriteIntent(text),
  createTask: hasExplicitCreateTaskIntent(text),
  status: extractStatusUpdateAction(text, 'm') !== null,
  post: extractPostMessageAction(text, 'm') !== null,
  discussion: isDiscussionTaskCommand(text),
});
const citationTexts = new Set(CITATION_VARIANTS.map((variant) => variant.text));

test('the exact QM13 question is a citation read question and not write intent', () => {
  assert.equal(EXACT_PATTERN, 'According to Beacon field log QM13, what was the canary share? Cite the source page.');
  assert.equal(isCitationReadQuestion(EXACT_PATTERN), true);
  assert.equal(hasExplicitRegisteredWriteIntent(EXACT_PATTERN), false);
  assert.equal(hasExplicitCreateTaskIntent(EXACT_PATTERN), false);
});

test('every listed citation variant is a read, tied to a corpus phrase', () => {
  assert.ok(CITATION_VARIANTS.length >= 8);
  for (const { text, from } of CITATION_VARIANTS) {
    assert.ok(from, text);
    assert.equal(isCitationReadQuestion(strip(text)), true, text);
    assert.equal(hasExplicitRegisteredWriteIntent(text), false, text);
  }
});

test('only listed variants are citation questions; every other phrase keeps base outcomes exactly', () => {
  assert.ok(BASE_OUTCOMES.length >= 200);
  let differ = 0;
  for (const { text, ...base } of BASE_OUTCOMES) {
    const head = outcomes(text);
    if (citationTexts.has(text)) {
      assert.equal(head.registered, false, text);
      assert.deepEqual({ ...head, registered: base.registered }, base, `only the registered gate changes: ${text}`);
      continue;
    }
    assert.equal(isCitationReadQuestion(strip(text)), false, `not a listed variant: ${text}`);
    assert.deepEqual(head, base, `base outcome: ${text}`);
    if (JSON.stringify(head) !== JSON.stringify(base)) differ += 1;
  }
  assert.equal(differ, 0);
});

test('the confirm round 4 phrases are pinned at base outcomes', () => {
  const recorded = new Map(BASE_OUTCOMES.map(({ text, ...base }) => [text, base]));
  for (const text of BASE_PINNED) {
    assert.ok(recorded.has(text), `recorded: ${text}`);
    assert.deepEqual(outcomes(text), recorded.get(text), text);
  }
});

test('the citation rule is anchored and closed', () => {
  for (const text of [
    'Not sure what broke but can we create a task for it? Cite the source.',
    'Could you create a task for the rollback? Cite the source.',
    "What's left and create a task for it? Cite the source.",
    'What was the canary share? Cite the source page. Then post it in #ops.',
    'What was the canary share? Cite the source page and post it in #ops.',
    'What was the canary share?',
    'Which page should I update, Sam? Cite the source.',
    'Please tell me what the canary share was? Cite the source page.',
  ]) assert.equal(isCitationReadQuestion(strip(text)), false, text);
});
