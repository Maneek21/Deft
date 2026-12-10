/**
 * The bundled deft-mcp-client skill tells a runtime which MCP tools to call.
 * Every tool it names must be one /api/mcp/v1 actually serves, by the name
 * tools/list gives it (for example `platform_context`, not
 * `deft_platform_context`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUNDLED_SKILLS } from '../src/lib/bundled-skills.js';
import { ALL_TOOLS } from '../src/lib/mcp-tools/index.js';

// Backticked identifiers in the text that are argument or field names, not tools.
const FIELD_NAMES = new Set(['source_message_id', 'space_id', 'thread_id', 'user_id', 'agent_actions', 'idempotency_key']);

function promptOf(slug: string): string {
  const skill = BUNDLED_SKILLS.find((candidate) => candidate.slug === slug);
  assert.ok(skill, `${slug} is bundled`);
  const prompt = (skill.agent_config as { system_prompt_addition?: unknown }).system_prompt_addition;
  assert.equal(typeof prompt, 'string');
  return prompt as string;
}

test('deft-mcp-client names only tools the MCP endpoint serves', () => {
  const prompt = promptOf('deft-mcp-client');
  const identifiers = [...prompt.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]!);
  assert.ok(identifiers.includes('platform_context'), 'it starts each turn with platform_context');
  assert.ok(identifiers.includes('fetch_unread'), 'it then reads unread work with fetch_unread');
  const unknown = identifiers.filter((name) => !FIELD_NAMES.has(name) && !Object.hasOwn(ALL_TOOLS, name));
  assert.deepEqual([...new Set(unknown)], [], 'every named tool exists on /api/mcp/v1');
});

test('deft-mcp-client: document edits come before the final reply, then the work item is closed with work_item_close (M8 consult O-F1)', () => {
  const prompt = promptOf('deft-mcp-client');
  assert.ok(prompt.includes('`work_item_close`'), 'it names work_item_close');
  assert.match(prompt, /before your final reply/i, 'edits before the final reply');
  assert.equal(typeof ALL_TOOLS.work_item_close, 'function', 'a tool the endpoint serves');
});
