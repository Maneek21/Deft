import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_RUNTIMES, getRuntimeById } from './agent-runtime-catalog';

test('Hermes onboarding defaults to the native adapter and keeps the bridge rollback-only', () => {
  const runtime = getRuntimeById('hermes');

  assert.equal(runtime.defaultWakeMode, 'external_chat');
  assert.deepEqual(runtime.transports, ['Native Deft platform adapter', 'MCP streamable HTTP']);
  assert.ok(runtime.setupNotes.some((note) => note.includes('native deft-platform')));
  assert.ok(runtime.setupNotes.some((note) => note.includes('directly as an HTTP MCP server')));
  assert.ok(runtime.caveats.some((note) => note.includes('rollback-only')));
  assert.equal(runtime.transports.some((transport) => /stdio bridge/i.test(transport)), false);
  assert.equal(runtime.advanced, true);
});

test('Connected Agents runtime catalog orders Claude, Codex, and Custom first, demotes OpenClaw & Hermes, and omits retired entries', () => {
  const ids = AGENT_RUNTIMES.map((runtime) => runtime.id);
  assert.deepEqual(ids, ['claude_code', 'codex', 'custom_mcp', 'openclaw', 'hermes']);
  assert.equal(ids.includes('claude_desktop' as never), false);
  assert.equal(ids.includes('deft_managed_later' as never), false);

  const claude = getRuntimeById('claude_code');
  assert.equal(claude.defaultName, 'Claude');
  assert.equal(claude.defaultRole, 'custom');
  assert.equal(claude.defaultJobTitle, 'Claude Runtime Agent');
  assert.equal(claude.defaultWakeMode, 'polling');
  assert.deepEqual(claude.transports, ['@deft/agent-bridge (Agent Channel v2)', 'MCP streamable HTTP']);
  assert.ok(claude.setupNotes.some((note) => /Node\.js 20 or newer where Claude Code is signed in/.test(note)));
  assert.ok(claude.setupNotes.some((note) => /run one command on that computer and paste the setup code/.test(note)));
  assert.equal(claude.caveats.some((note) => /Agent SDK plan/i.test(note)), false);
  assert.ok(claude.caveats.some((note) => /owner-only/i.test(note)));
  assert.equal(claude.advanced, undefined);

  const codex = getRuntimeById('codex');
  assert.equal(codex.defaultName, 'ChatGPT');
  assert.equal(codex.defaultRole, 'custom');
  assert.equal(codex.defaultJobTitle, 'Codex Runtime Agent');
  assert.equal(codex.defaultWakeMode, 'polling');
  assert.deepEqual(codex.transports, ['@deft/agent-bridge (Agent Channel v2)', 'MCP streamable HTTP']);
  assert.ok(codex.setupNotes.some((note) => /Node\.js 20 or newer where Codex is signed in/.test(note)));
  assert.ok(codex.caveats.some((note) => /owner-only/i.test(note)));
  assert.equal(codex.advanced, undefined);

  assert.equal(getRuntimeById('custom_mcp').advanced, undefined);
  assert.equal(getRuntimeById('openclaw').advanced, true);
  assert.equal(getRuntimeById('hermes').advanced, true);

  // Unknown or legacy runtime IDs fall back safely to the first primary runtime.
  assert.equal(getRuntimeById('claude_desktop').id, 'claude_code');
  assert.equal(getRuntimeById('deft_managed_later').id, 'claude_code');
});
