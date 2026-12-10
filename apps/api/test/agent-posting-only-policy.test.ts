/**
 * 167 HOOKS H2: the "Post messages only" rule in the one tools-list helper.
 * With the marker, only Deft's own send_message, message_post and ping_alive
 * pass, by exact name. Connector, App and private tools, provider-qualified
 * names, aliases and tools added later are all refused.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAgentToolDisabled } from '../src/lib/agent-tool-policy.js';
import {
  POST_MESSAGES_ONLY_MARKER,
  isPostMessagesOnly,
  postingOnlyListedTool,
} from '../src/lib/agent-posting-only.js';

const MARKER = POST_MESSAGES_ONLY_MARKER;

test('the marker string is the one the design names', () => {
  assert.equal(MARKER, 'deft:post-messages-only');
  assert.equal(isPostMessagesOnly([MARKER]), true);
  assert.equal(isPostMessagesOnly(['member_list', MARKER]), true);
  assert.equal(isPostMessagesOnly(['member_list']), false);
  assert.equal(isPostMessagesOnly(null), false);
  assert.equal(isPostMessagesOnly(undefined), false);
});

test('with the marker only the three native posting tools pass', () => {
  for (const allowed of ['send_message', 'message_post', 'ping_alive']) {
    assert.equal(isAgentToolDisabled([MARKER], allowed), false, allowed);
  }
  for (const refused of ['member_list', 'messages_search', 'fetch_unread', 'task_create', 'module_record_create',
    'wiki_search', 'memory_recall', 'close_task', 'future_tool', '']) {
    assert.equal(isAgentToolDisabled([MARKER], refused), true, refused);
  }
});

test('with the marker a provider-qualified or deft_-prefixed name is refused even when it normalises to send_message', () => {
  for (const name of ['mcp__github__send_message', 'mcp__deft__send_message', 'deft_send_message', 'deft_post_message', 'Send_Message', 'send_message ']) {
    assert.equal(isAgentToolDisabled([MARKER], name), true, name);
  }
});

test('with the marker an external source (connector, App, private, legacy) is refused whatever its name', () => {
  for (const name of ['send_message', 'ping_alive', 'message_post', 'app_tool']) {
    assert.equal(isAgentToolDisabled([MARKER], name, undefined, { source: 'external' }), true, name);
  }
  // Positive control: without the marker an external tool follows today's rule.
  assert.equal(isAgentToolDisabled(['other'], 'send_message', undefined, { source: 'external' }), false);
  assert.equal(isAgentToolDisabled(['send_message'], 'send_message', undefined, { source: 'external' }), true);
});

test('without the marker the per-tool list behaves as today', () => {
  assert.equal(isAgentToolDisabled(['member_list'], 'member_list'), true);
  assert.equal(isAgentToolDisabled(['member_list'], 'mcp__deft__member_list'), true);
  assert.equal(isAgentToolDisabled(['member_list'], 'send_message'), false);
  assert.equal(isAgentToolDisabled(['wiki_search'], 'memory_recall'), true);
  assert.equal(isAgentToolDisabled([], 'anything'), false);
  assert.equal(isAgentToolDisabled(null, 'anything'), false);
});

test('the listed tools are send_message and ping_alive; message_post is callable but not listed', () => {
  assert.equal(postingOnlyListedTool('send_message'), true);
  assert.equal(postingOnlyListedTool('ping_alive'), true);
  assert.equal(postingOnlyListedTool('message_post'), false);
  assert.equal(postingOnlyListedTool('member_list'), false);
});
