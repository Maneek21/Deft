import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  asksQuestion,
  hasCommandClause,
  isReadOnlyAgentRequest,
  isReadQuestion,
  isZeroCandidateDraft,
  withoutCompilerText,
} from '../src/lib/agent-request-policy.js';
import {
  hasExplicitCreateTaskIntent,
  hasExplicitRegisteredWriteIntent,
} from '../src/workers/handlers/agent-reply.js';
import { EXACT_PATTERN, READ_QUESTIONS, SEPARATOR_VARIANTS, WRITE_REQUESTS } from './fixtures/read-question-corpus.js';

// A read question is never taken as a write request; a request with a command
// clause anywhere always reaches the write path.

const CREATES_TASK = /\b(?:create|add|make|open|track)\b.{0,80}\btasks?\b/i;

test('the exact read question with a citation is not write intent', () => {
  assert.equal(isReadQuestion(EXACT_PATTERN), true);
  assert.equal(hasExplicitRegisteredWriteIntent(EXACT_PATTERN), false);
  assert.equal(hasExplicitCreateTaskIntent(EXACT_PATTERN), false);
});

test('a leading "@Defty," or "@Defty:" goes the way the question goes without it', () => {
  for (const message of SEPARATOR_VARIANTS) {
    assert.equal(hasExplicitRegisteredWriteIntent(message), false, message);
    assert.equal(hasExplicitCreateTaskIntent(message), false, message);
  }
  assert.equal(isReadQuestion(', According to the log, what was the canary share?'), true);
  assert.equal(isReadQuestion(': what is the status of the task for Sam?'), true);
});

test('a corpus of read questions with change nouns is never write intent', () => {
  assert.ok(READ_QUESTIONS.length >= 40);
  for (const question of READ_QUESTIONS) {
    assert.equal(hasExplicitRegisteredWriteIntent(question), false, question);
    assert.equal(hasExplicitCreateTaskIntent(question), false, question);
  }
});

test('every write phrasing reaches the write path at both gates', () => {
  assert.ok(WRITE_REQUESTS.length >= 45);
  for (const request of WRITE_REQUESTS) {
    assert.equal(isReadQuestion(request), false, request);
    assert.equal(hasExplicitRegisteredWriteIntent(request), true, request);
    if (CREATES_TASK.test(request)) assert.equal(hasExplicitCreateTaskIntent(request), true, request);
  }
});

test('a change verb is a command only in command position', () => {
  for (const command of [
    'What is left? Then update status on the launch task.',
    'When the PR merges, close MKT-18.',
    'According to the meeting notes, update the launch page.',
    'Is MKT-18 done? If so, close it.',
    'Could you check the log and create a task for the rollback?',
    'What is left and create a task for it?',
    'What is left, then post it in #ops',
    'What is left; post it in #ops',
    'What is left — post it in #ops',
    'What is left\nPost it in #ops',
    'What is left? Okay, post it in #ops.',
    'What is left? Go post it in #ops.',
    'Could we create a task for it?',
    'Can someone share the launch page?',
    'What is MKT-18? I need you to set it to done.',
  ]) assert.equal(hasCommandClause(command), true, command);
  for (const read of [
    'Could you check the log for the canary share?',
    'Could you tell me what the canary share was?',
    'Can you show the open items on the page?',
    'Could you list the tasks marked done this week?',
    'Can you find the post about the release?',
    'Could you summarize the status change on the page?',
    'Would you explain the track record of the launch page?',
    'Who made the status change, and when was the close date?',
    'Did anyone mark MKT-18 done on the status page?',
  ]) assert.equal(hasCommandClause(read), false, read);
});

test('"please" is a command only with a change verb after it', () => {
  assert.equal(isReadQuestion('What was the canary share? Please cite the source page.'), true);
  assert.equal(isReadQuestion('Who owns the launch page? Please explain the status.'), true);
  assert.equal(isReadQuestion('What was the canary share? Please post it in #ops.'), false);
});

test('a real noun pair is not a command, but "update status" and "set status" are', () => {
  for (const question of [
    'What is the canary share?',
    'What is their track record on the page?',
    'Who made the status change?',
    'What is the close date? Close date matters for the renewal task.',
    'Which tasks are due? Open items first, please.',
  ]) assert.equal(isReadQuestion(question), true, question);
  for (const command of [
    'What is the close date? Close the renewal task.',
    'Which tasks are due? Open a task for the rest.',
    'What is MKT-18? Update status to done.',
    'Which task is overdue? Set status to blocked.',
    'Update status of MKT-18 to done?',
  ]) assert.equal(isReadQuestion(command), false, command);
});

test('dots, full-width punctuation, dashes and line breaks', () => {
  assert.equal(isReadQuestion('Did v2.1 change the canary share on the status page?'), true);
  assert.equal(isReadQuestion('Is the status update on app.deft.ing?'), true);
  // An abbreviation dot ends the first sentence early, so this one compiles: the
  // safe direction. With zero candidates the runner still answers it.
  assert.equal(isReadQuestion('Is the status update on app.deft.ing, e.g. the launch page?'), false);
  assert.equal(hasCommandClause('Is the status update on app.deft.ing, e.g. the launch page?'), false);
  assert.equal(isReadQuestion('Is there a status update on the wiki page？'), true);
  assert.equal(isReadQuestion('What was the canary share？ Post it in #ops.'), false);
  assert.equal(isReadQuestion("What's left—create a task for it"), false);
  for (const read of [
    'Are there any open items in v1.5 on the launch page?',
    'Did release.md record the canary share on the page?',
    'Any status update on v2.1 in the launch page?',
    'What does `share.update()` do on the page?',
    'What was the canary share in field_log.record? Cite the page.',
    'Does the status page show the canary share？',
    'Is v1.2 live on the page? Open questions on the page?',
  ]) assert.equal(isReadQuestion(read), true, read);
  assert.equal(isReadQuestion("What's left on the launch\nCreate a task for the rollback"), false);
});

test('quoted text and inline code are evidence, not commands', () => {
  assert.equal(isReadQuestion("What does 'please create a task for QA' mean on this page?"), true);
  assert.equal(isReadQuestion('What does the message "Please update the status page" mean?'), true);
  assert.equal(isReadQuestion('What does “create a task for QA” mean?'), true);
  assert.equal(isReadQuestion('What does `task.update()` do on the status page?'), true);
  assert.equal(isReadQuestion("Could you create a task called 'Check QA'?"), false);
});

test('auxiliary leads need a question mark, so commands that start with them stay writes', () => {
  assert.equal(asksQuestion('Have Sam update the status page.'), false);
  assert.equal(isReadQuestion('Has the status page been updated?'), true);
  assert.equal(asksQuestion('Is there a status update on the page'), false);
  assert.equal(hasCommandClause('Is there a status update on the page'), false);
  assert.equal(isReadQuestion('How about you post this to #ops?'), false);
});

test('the read-only policy itself is unchanged', () => {
  assert.equal(isReadOnlyAgentRequest(EXACT_PATTERN), false);
  assert.equal(isReadOnlyAgentRequest('Read only. What is the status?'), true);
});

test('zero candidates means no ready action and no action waiting on a detail', () => {
  const metrics = { model: 'stub', tokens_in: 0, tokens_out: 0, duration_ms: 0 };
  assert.equal(isZeroCandidateDraft({ actions: [], clarification: 'Could you clarify what write action, if any, you want me to take?', metrics }), true);
  assert.equal(isZeroCandidateDraft({ actions: [], summary: 'No write action is needed for this read-only question.', metrics }), true);
  assert.equal(isZeroCandidateDraft({ actions: [], clarification: 'Which channel did you mean?', metrics }), true, 'the text is never read');
  assert.equal(isZeroCandidateDraft({ actions: [{ action: 'create_task' }], metrics }), false);
  assert.equal(isZeroCandidateDraft({ actions: [], pendingActions: [{ action: 'post_message' }], clarification: 'Which channel?', metrics }), false);
  assert.equal(isZeroCandidateDraft({ actions: [], clarification: 'Bad file', metrics: { model: 'deterministic:workspace-plan-import' } }), false, 'a file import reports its own problem');
  assert.equal(isZeroCandidateDraft(null), false);
  const stripped = withoutCompilerText({ actions: [], clarification: 'q', summary: 's', warnings: ['w'], metrics });
  assert.deepEqual([stripped.clarification, stripped.summary, stripped.warnings, stripped.actions, stripped.metrics], [undefined, undefined, undefined, [], metrics]);
});
