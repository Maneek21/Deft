/** Phones and Macs type ’ where a keyboard types '. Both mean the same to the rules that read "don't". */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCompiledToolCalls, validateCompiledIntentAlignment } from '../src/lib/agent-action-proposals.js';
import { isReadOnlyAgentRequest } from '../src/lib/agent-request-policy.js';
import { hasUnresolvedRecipient } from '../src/lib/agent-source-grounding.js';
import { explicitObservationIgnoreReason, hasNoKnowledgeDirective, hasNoTaskDirective } from '../src/lib/chat-observation.js';
import { straightApostrophes } from '../src/lib/plain-text.js';
import {
  extractExplicitCreateTaskAction,
  extractPostMessageAction,
  extractReferentialStatusUpdateRequest,
  extractStatusUpdateAction,
  hasExplicitCreateTaskIntent,
  hasExplicitRegisteredWriteIntent,
  isDiscussionTaskCommand,
} from '../src/workers/handlers/agent-reply.js';

const compileContext = { orgId: 'org-1', promptContent: 'test request', sourceMessageId: 'message-1' } as any;
const taskAction = normalizeCompiledToolCalls([{ name: 'create_task', input: { title: 'Check crates' } }], compileContext);

/** Each rule, a sentence it stops at, and its answer. */
const RULES: Array<[string, (text: string) => unknown, string, unknown]> = [
  ['no task', hasNoTaskDirective, "Don't create a task", true],
  ['not saved', hasNoKnowledgeDirective, "Please don't save this", true],
  ['not remembered', hasNoKnowledgeDirective, "Don't remember this", true],
  ['not captured', hasNoKnowledgeDirective, "Don't capture the numbers above", true],
  ['nothing to sort', explicitObservationIgnoreReason, "Don't save this link; I'm just testing the channel.", 'explicit_no_action'],
  ['no tasks from a discussion', isDiscussionTaskCommand, "Don't create tasks yet, just summarise this thread", false],
  ['no new task', hasExplicitCreateTaskIntent, "Don't create a task for the crates", false],
  ['no write', hasExplicitRegisteredWriteIntent, "Don't post messages about the launch", false],
  ['no write, words between', hasExplicitRegisteredWriteIntent, "Don't go and update the launch page", false],
  ['no status change', (text) => extractStatusUpdateAction(text, 'message-1'), "Don't mark BCN-17 as done", null],
  ['no status change of several', extractReferentialStatusUpdateRequest, "Don't mark the first two tasks as done", null],
  ['no post', (text) => extractPostMessageAction(text, 'message-1'), "Don't post a message to #launch saying we are live", null],
  ['read only', isReadOnlyAgentRequest, "Show the deal, but don't change anything", true],
  ['no action drafted', (text) => validateCompiledIntentAlignment(text, taskAction, compileContext).blocked, "Create a plan for the crates, but don't create any task", true],
  ['no draft asked for', (text) => hasUnresolvedRecipient('Dear [Name], hello.', text), "Read the deal. Don't draft a message.", false],
];

for (const [name, rule, sentence, expected] of RULES) {
  test(`${name}: the same answer with a curly apostrophe`, () => {
    assert.deepEqual(rule(sentence), expected, 'straight');
    assert.deepEqual(rule(sentence.replaceAll("'", '’')), expected, 'curly');
  });
}

test('every apostrophe a keyboard types counts', () => {
  assert.equal(straightApostrophes('‘ ’ ʼ ＇'), "' ' ' '");
  for (const mark of ['‘', '’', 'ʼ', '＇']) assert.equal(hasNoKnowledgeDirective(`Don${mark}t save this`), true, mark);
  assert.equal(hasNoKnowledgeDirective('<p>Don’t <strong>save</strong> this</p>'), true);
});

test('without a "don’t" the rules let the request through', () => {
  assert.equal(hasNoTaskDirective('Create a task for Lina’s crates'), false);
  assert.equal(hasExplicitCreateTaskIntent('Create a task for Lina’s crates'), true);
  assert.equal(isReadOnlyAgentRequest('Change the deal’s owner'), false);
});

test('a task title and a message keep the apostrophe that was typed', () => {
  assert.match(String(extractExplicitCreateTaskAction('Create a task called "Check Lina’s crates" in the Packing project', 'message-1')?.params.title), /Lina’s/);
  assert.equal(extractPostMessageAction('Post a message to #launch saying "Lina’s crates don’t fit"', 'message-1')?.params.content, 'Lina’s crates don’t fit');
});
