import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  asksQuestion,
  hasCommandClause,
  isLedReadQuestion,
  isReadOnlyAgentRequest,
  isReadQuestion,
  isZeroCandidateDraft,
  withoutCompilerText,
} from '../src/lib/agent-request-policy.js';
import {
  extractStatusUpdateAction,
  hasExplicitCreateTaskIntent,
  hasExplicitRegisteredWriteIntent,
} from '../src/workers/handlers/agent-reply.js';
import { EXACT_PATTERN, READ_QUESTIONS, SEPARATOR_VARIANTS, WRITE_REQUESTS } from './fixtures/read-question-corpus.js';
import { CITED_PHRASES } from './fixtures/read-question-convergence.js';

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
    // A status command the registered gate never saw ("transition") still gets the status fallback, as at base.
    assert.ok(hasExplicitRegisteredWriteIntent(request) || extractStatusUpdateAction(request, 'm') !== null, request);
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

test('after a request lead the change verb is a command even with a noun reading', () => {
  assert.equal(hasCommandClause('Could you open tickets for each failed rollout?'), true);
  assert.equal(isReadQuestion('Could you open tickets for each failed rollout?'), false);
  assert.equal(isReadQuestion('Can you list the open tickets?'), true);
});

test('a change word in a noun list or under a reported subject is not a command', () => {
  for (const read of [
    'What are the status and label of this task?',
    'What are the status, label, and link on the launch page?',
    'What is the share and record on the rollout page?',
    'Did Sam review and close MKT-18?',
    'Has Sam reviewed and closed MKT-18?',
  ]) {
    assert.equal(hasCommandClause(read), false, read);
    assert.equal(isReadQuestion(read), true, read);
  }
  for (const command of [
    'Could you check the log and create a task for the rollback?',
    "What's left and create a task for it?",
    'Did you check the log? Then close MKT-18.',
    'Is MKT-18 done? If so, close it.',
    'Do you know the owner, and close MKT-18?',
  ]) assert.equal(hasCommandClause(command), true, command);
});

test('"transition" is a change verb, and the status fallback still reads it', () => {
  assert.equal(hasCommandClause('Can you transition MKT-18 to done?'), true);
  assert.equal(isReadQuestion('Can you transition MKT-18 to done?'), false);
  assert.equal(extractStatusUpdateAction('Can you transition MKT-18 to done?', 'm')?.params.new_status, 'done');
});

test('causative commands are commands', () => {
  for (const command of ['Have Sam update the status page.', 'Get the team to close MKT-18.', 'Let Sam post the notes in #ops.', 'Have Sam update the status page?'])
    assert.equal(hasCommandClause(command), true, command);
  for (const read of ['Have you set the status to done?', 'Have any tasks been set to done this week?'])
    assert.equal(hasCommandClause(read), false, read);
});

test('polite leads with "you could" are requests', () => {
  for (const request of [
    'Any chance you could close MKT-18?',
    'Do you think you could close MKT-18?',
    'Is there any way you could post this in #ops?',
    'Hey, you could close MKT-18?',
  ]) {
    assert.equal(isReadQuestion(request), false, request);
    assert.equal(hasExplicitRegisteredWriteIntent(request), true, request);
  }
});

test('a short fragment with "?" is an answer on an open draft, not a led read question', () => {
  for (const fragment of ['#ops?', 'the Marketing project?', 'tomorrow at 9?', 'Alpha?', 'Alpha or Beta?']) {
    assert.equal(isLedReadQuestion(fragment), false, fragment);
  }
  assert.equal(isLedReadQuestion('According to Beacon field log QM13, what was the canary share? Cite the source page.'), true);
  assert.equal(isLedReadQuestion('What was the canary share in the rollout page?'), true);
  assert.equal(isLedReadQuestion('Is the canary share on the rollout page?'), true);
});

test('fenced code blocks are evidence, and HTML paragraphs are line breaks', () => {
  assert.equal(isReadQuestion('What does ```\nplease create a task for QA\n``` mean on the status page?'), true);
  assert.equal(isReadQuestion('What does this do?\n```\nupdate status to done\n```'), true);
  const html = "<p>What's left</p><p>Create a task for the rollback</p>";
  assert.equal(hasExplicitRegisteredWriteIntent(html), true);
  assert.equal(hasExplicitCreateTaskIntent(html), true);
});

// ---- Round 4 ----

const isWritePath = (request: string) => !isReadQuestion(request)
  && (hasExplicitRegisteredWriteIntent(request) || extractStatusUpdateAction(request, 'm') !== null);

test('R4.1: a causative after a polite lead is a command; noun readings stay reads', () => {
  for (const request of ['Could you get Sam to close MKT-18?', 'Would you get the team to close MKT-18?',
    'Could you have Sam update the launch page?', 'Can we have Sam update the status page?', 'Can you let Sam post it in #ops?']) {
    assert.equal(hasCommandClause(request), true, request);
    assert.equal(isWritePath(request), true, request);
  }
  for (const read of ['Could you get me the open tickets?', 'Can you get the status of MKT-18?',
    'Could you get me the close date for MKT-18?', 'Could you let Sam know the close date?', 'Can you get the share price?']) {
    assert.equal(isReadQuestion(read), true, read);
  }
});

test('R4.2: "have" with a subject pronoun or a noun phrase and "?" asks about the past', () => {
  for (const read of ['Have we set a label on the onboarding task?', 'Have they put the release post in #ops?',
    'Have they put the canary share on the rollout page?', 'Have the owners set the close date on the renewal task?',
    'Have I set the status on MKT-18?', 'Have the status update emails gone out?', 'Have the PMs set due dates on the launch tasks?',
    "What's left, and have we set a label on it?"]) {
    assert.equal(isReadQuestion(read), true, read);
    assert.equal(hasExplicitRegisteredWriteIntent(read), false, read);
  }
  for (const command of ['Have Sam update the status page?', 'Have Sam set the status to done.'])
    assert.equal(hasCommandClause(command), true, command);
});

test('R4.3: the list and reported-action rules never drop an addressed, conditional or object-taking command', () => {
  for (const command of ['Which tasks are overdue, and comment on each one with a reminder?',
    'Did Sam approve the release, and if so, Defty, close MKT-18?', 'Do you know the owner, and close MKT-18?',
    "What's the status of MKT-18, and comment on it?"]) {
    assert.equal(hasCommandClause(command), true, command);
    assert.equal(isWritePath(command), true, command);
  }
  for (const read of ['What are the status and label of this task?', 'Did Sam review and close MKT-18?',
    'What are the status, label, and link on the launch page?', 'What is the share and record on the rollout page?', 'Did you review and close MKT-18?'])
    assert.equal(isReadQuestion(read), true, read);
});

test('R4.4: reported speech is a read; the polite leads stay requests', () => {
  for (const read of ['Did you say you could close MKT-18?', 'Did you say that you could close MKT-18?', 'Did Sam say we could close MKT-18?']) {
    assert.equal(isReadQuestion(read), true, read);
    assert.equal(hasExplicitRegisteredWriteIntent(read), false, read);
  }
  for (const request of ['Any chance you could close MKT-18?', 'Do you think you could close MKT-18?',
    'Is there any way you could post this in #ops?', 'Hey, you could close MKT-18?', 'Any chance we could close MKT-18?',
    'Do you think we could create a task for the rollback?'])
    assert.equal(isWritePath(request), true, request);
});

test('R4.5: a polite read request is a led read on an open draft; "What about …?" is an answer', () => {
  assert.equal(isLedReadQuestion('Could you check the log for the canary share on the status page?'), true);
  for (const answer of ['What about #ops?', 'What about the Marketing project?', 'What about tomorrow at 9?', 'Alpha?'])
    assert.equal(isLedReadQuestion(answer), false, answer);
});

test('R4: base outcomes kept: advice questions, need statements, key-shaped names', () => {
  for (const read of ['Who should I assign MKT-18 to?', 'When should we close MKT-18?', 'Make a comparison of GPT-4 and GPT-5.'])
    assert.equal(hasExplicitRegisteredWriteIntent(read), false, read);
  for (const command of ["What's the plan? We need a task for the rollback.", 'I need a task to track the rollback script.',
    'We need a new task to track the rollback.', 'Shall I open a ticket for the rollback?', 'Could we create a task for the rollback script?'])
    assert.equal(hasCommandClause(command), true, command);
});

test('R4: every phrase a reviewer cited in rounds 1-3 gets its expected outcome', () => {
  const strip = (s: string) => s.replace(/(^|[^\p{L}\p{M}\p{N}_])@(agent|defty|deft)\b/giu, '$1').trim();
  assert.ok(CITED_PHRASES.length >= 140);
  for (const { text, expect } of CITED_PHRASES) {
    const plain = strip(text);
    const gateRead = isReadQuestion(plain);
    const compiles = !gateRead && hasExplicitRegisteredWriteIntent(text);
    const write = (compiles && hasCommandClause(plain))
      || (!gateRead && !compiles && (extractStatusUpdateAction(text, 'm') !== null || hasExplicitCreateTaskIntent(text)));
    if (expect === 'write') assert.equal(write, true, `write: ${text}`);
    else if (expect === 'read') assert.equal(write, false, `read: ${text}`);
    else assert.equal(isLedReadQuestion(plain), false, `draft answer: ${text}`);
  }
});
