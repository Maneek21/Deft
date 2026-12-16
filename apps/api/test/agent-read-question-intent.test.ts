import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isNoWriteCompilerOutcome,
  isReadOnlyAgentRequest,
  isReadQuestion,
  withoutNoWriteCompilerText,
} from '../src/lib/agent-request-policy.js';
import {
  hasExplicitCreateTaskIntent,
  hasExplicitRegisteredWriteIntent,
} from '../src/workers/handlers/agent-reply.js';
import { EXACT_PATTERN, READ_QUESTIONS, WRITE_REQUESTS } from './fixtures/read-question-corpus.js';

// A read question is never taken as a write request.

test('the exact read question with a citation is not write intent', () => {
  assert.equal(isReadQuestion(EXACT_PATTERN), true);
  assert.equal(hasExplicitRegisteredWriteIntent(EXACT_PATTERN), false);
  assert.equal(hasExplicitCreateTaskIntent(EXACT_PATTERN), false);
});

test('a corpus of read questions with change nouns is never write intent', () => {
  assert.ok(READ_QUESTIONS.length >= 20);
  for (const question of READ_QUESTIONS) {
    assert.equal(hasExplicitRegisteredWriteIntent(question), false, question);
    assert.equal(hasExplicitCreateTaskIntent(question), false, question);
  }
});

test('every write phrasing still reaches the write path', () => {
  for (const request of WRITE_REQUESTS) {
    assert.equal(isReadQuestion(request), false, request);
    assert.equal(hasExplicitRegisteredWriteIntent(request), true, request);
  }
  for (const request of [
    'can you create a task for the rollback script?',
    "what's left? Then create a task for it",
    'Should I create a task for the rollback script?',
  ]) assert.equal(hasExplicitCreateTaskIntent(request), true, request);
});

test('"please" is a clause only with a change verb after it', () => {
  assert.equal(isReadQuestion('What was the canary share? Please cite the source page.'), true);
  assert.equal(isReadQuestion('Who owns the launch page? Please explain the status.'), true);
  assert.equal(isReadQuestion('What was the canary share? Please post it in #ops.'), false);
});

test('a change word used as a noun is not a clause', () => {
  for (const question of [
    'What is the canary share?',
    'What is their track record on the page?',
    'Who made the status change?',
    'What is the close date? Close date matters for the renewal task.',
    'Which tasks are due? Open items first, please.',
  ]) assert.equal(isReadQuestion(question), true, question);
  // The same words as commands are clauses.
  assert.equal(isReadQuestion('What is the close date? Close the renewal task.'), false);
  assert.equal(isReadQuestion('Which tasks are due? Open a task for the rest.'), false);
});

test('auxiliary leads need a question mark, so commands that start with them stay writes', () => {
  assert.equal(isReadQuestion('Have Sam update the status page.'), false);
  assert.equal(isReadQuestion('Has the status page been updated?'), true);
  assert.equal(isReadQuestion('How about you post this to #ops'), false);
});

test('the read-only policy itself is unchanged', () => {
  assert.equal(isReadOnlyAgentRequest(EXACT_PATTERN), false);
  assert.equal(isReadOnlyAgentRequest('Read only. What is the status?'), true);
});

test('the compiler no-write outcome is recognised; real target questions are kept', () => {
  const metrics = { model: 'stub', tokens_in: 0, tokens_out: 0, duration_ms: 0 };
  for (const text of [
    'Could you clarify what write action, if any, you want me to take?',
    'No write action is needed for this read-only question.',
    'This read-only question does not need any write.',
    'There is nothing to write here.',
  ]) {
    assert.equal(isNoWriteCompilerOutcome({ actions: [], clarification: text }), true, text);
    assert.equal(isNoWriteCompilerOutcome({ actions: [], summary: text }), true, text);
    const stripped = withoutNoWriteCompilerText({ actions: [], clarification: text, summary: text, metrics });
    assert.equal(stripped.clarification, undefined);
    assert.equal(stripped.summary, undefined);
    assert.deepEqual(stripped.metrics, metrics);
  }
  for (const text of [
    'Which task do you mean: MKT-1 "Launch" or MKT-2 "Rollback"?',
    'Which channel did you mean: #ops or #ops-alerts?',
    'Which page should I update?',
    'Which project should this task belong to?',
    'What should this task accomplish? Give me a title or a concrete outcome.',
  ]) {
    assert.equal(isNoWriteCompilerOutcome({ actions: [], clarification: text }), false, text);
    const kept = { actions: [], clarification: text, metrics };
    assert.equal(withoutNoWriteCompilerText(kept), kept);
  }
  // Drafted actions are never stripped, whatever the text says.
  const drafted = { actions: [{ action: 'create_task' }], summary: 'No write action is needed.' };
  assert.equal(isNoWriteCompilerOutcome(drafted), false);
  assert.equal(isNoWriteCompilerOutcome({ actions: [], pendingActions: [{ action: 'post_message' }], clarification: 'What write action, if any?' }), false);
  assert.equal(withoutNoWriteCompilerText(null), null);
});
