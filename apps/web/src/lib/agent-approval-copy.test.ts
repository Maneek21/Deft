import test from 'node:test';
import assert from 'node:assert/strict';
import { inlineApprovalDisplayContent } from './agent-approval-copy';

const AGENT_TEXT = 'I can create the task "Ship the beta". Please check your Inbox under the Approvals tab to approve or reject this task creation.';
const pending = { 'agent-msg': [{ id: 'action-1' }] };

test('E09: a human message is never rewritten, even when another message has a pending approval', () => {
  const human = { id: 'human-msg', metadata: null };
  const text = 'Can you approve or reject the vendor contract by Friday?';
  assert.equal(inlineApprovalDisplayContent(human, text, pending), text);
});

test('E09: a human message with approval-like words is kept even if it is the action anchor', () => {
  const human = { id: 'agent-msg', metadata: {} };
  const text = 'Please approve or reject the task by noon.';
  assert.equal(inlineApprovalDisplayContent(human, text, pending), text);
});

test('E09: an agent reply without its own pending approval keeps its text', () => {
  const otherAgentReply = { id: 'older-agent-msg', metadata: { is_agent_reply: true } };
  assert.equal(inlineApprovalDisplayContent(otherAgentReply, AGENT_TEXT, pending), AGENT_TEXT);
});

test('E09: an agent reply with its own inline approval points at the card', () => {
  const agentReply = { id: 'agent-msg', metadata: { is_agent_reply: true } };
  assert.equal(
    inlineApprovalDisplayContent(agentReply, AGENT_TEXT, pending),
    'I drafted the task. Review the approval card below.',
  );
});

test('E09: no pending approvals means no rewrite', () => {
  const agentReply = { id: 'agent-msg', metadata: { is_agent_reply: true } };
  assert.equal(inlineApprovalDisplayContent(agentReply, AGENT_TEXT, {}), AGENT_TEXT);
  assert.equal(inlineApprovalDisplayContent(agentReply, AGENT_TEXT, undefined), AGENT_TEXT);
});

test('the steps without a card stay in the answer above the card', () => {
  const agentReply = { id: 'agent-msg', metadata: { is_agent_reply: true } };
  const note = 'These steps are not on a card yet:\n- move the task to To do\n- post a summary in #random\n\nAsk me for them again, one at a time.';
  const update = 'Use the approval card below this message to approve or dismiss it.';
  assert.equal(inlineApprovalDisplayContent(agentReply, `${update}\n\n${note}`, pending), `I drafted the update. Review the approval card below.\n\n${note}`);
  assert.equal(inlineApprovalDisplayContent(agentReply, update, pending), 'I drafted the update. Review the approval card below.');
});

test('only the sentence about the card is replaced: the reason of a refusal and what was left out stay', () => {
  const agentReply = { id: 'agent-msg', metadata: { is_agent_reply: true } };
  const show = (text: string) => inlineApprovalDisplayContent(agentReply, text, pending);
  const card = 'Use the approval card below this message to approve or dismiss it. It is also mirrored in Notifications under Needs you.';
  const refused = 'Channel "nowhere" was not found. Which channel should I use?';
  const leftOut = 'Some items were left out because not everyone here can see them.';
  const missed = 'I may have missed this:\n- post a summary in #random\n\nIf there is no card for it, ask me for it again on its own.';
  assert.equal(show(`I set that up. ${card}\n\n${refused}\n\n${leftOut}\n\n${missed}`),
    `I set that up.\n\nReview the approval card below.\n\n${refused}\n\n${leftOut}\n\n${missed}`);
  assert.equal(show(`I drafted 2 updates:\n- BCN-1 → done\n- BCN-2 → done\n\n${card}`), 'I drafted 2 updates:\n- BCN-1 → done\n- BCN-2 → done\n\nReview the approval card below.');
  assert.equal(show(`I set that up. ${card}\n\n${missed}`), `I drafted the update. Review the approval card below.\n\n${missed}`);
  assert.equal(show(card), 'I drafted the update. Review the approval card below.');
});
