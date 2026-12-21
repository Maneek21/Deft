import assert from 'node:assert/strict';
import test from 'node:test';
import { describeAgentRuntimeRecovery } from '../src/lib/agent-runtime-recovery.js';

const now = new Date('2026-07-13T12:00:00Z');
const base = {
  hasChannelToken: true,
  connectionStatus: 'connected',
  lastSeenAt: now,
  failedDeliveries: 0,
  pendingDeliveries: 0,
  certificationStatus: 'verified',
  now,
};

test('runtime recovery prioritizes setup, failures, offline state, and backlog', () => {
  assert.equal(describeAgentRuntimeRecovery({ ...base, hasChannelToken: false }).action, 'regenerate_channel_token');
  assert.equal(describeAgentRuntimeRecovery({ ...base, failedDeliveries: 2 }).action, 'inspect_queue');
  assert.equal(describeAgentRuntimeRecovery({ ...base, lastSeenAt: new Date(now.getTime() - 180_000) }).state, 'offline');
  assert.equal(describeAgentRuntimeRecovery({ ...base, pendingDeliveries: 6 }).state, 'backlogged');
  assert.equal(describeAgentRuntimeRecovery(base).state, 'ready');
});

test('it counts one delivery and several as people write them', () => {
  assert.equal(describeAgentRuntimeRecovery({ ...base, failedDeliveries: 1 }).title, '1 delivery needs attention');
  assert.equal(describeAgentRuntimeRecovery({ ...base, failedDeliveries: 2 }).title, '2 deliveries need attention');
});

test('a paused or stopped agent is shown as such, whatever its runtime does', () => {
  for (const runtimeKind of ['hermes', 'claude_code']) {
    const agent = { ...base, runtimeKind, name: 'Casey' };
    assert.deepEqual(
      [describeAgentRuntimeRecovery({ ...agent, isActive: false }).state, describeAgentRuntimeRecovery({ ...agent, isActive: false }).title],
      ['paused', 'Casey is paused'],
    );
    // Resuming a stopped agent does not start it, so stopped comes first.
    assert.deepEqual(
      [describeAgentRuntimeRecovery({ ...agent, isActive: false, unhealthy: true }).state, describeAgentRuntimeRecovery({ ...agent, unhealthy: true }).title],
      ['stopped', 'Casey is stopped'],
    );
  }
});

test('Claude Code and Codex: connected means it works, with what to do next', () => {
  for (const runtimeKind of ['claude_code', 'codex']) {
    const agent = { ...base, runtimeKind, name: 'Casey', certificationStatus: 'mcp_reachable' };
    assert.deepEqual(describeAgentRuntimeRecovery(agent), {
      state: 'ready',
      title: 'Casey is connected',
      detail: 'Mention @Casey in a room it is in, or say hello in a direct message.',
      action: 'none',
    });
    assert.equal(describeAgentRuntimeRecovery({ ...agent, viewerNote: 'It answers only Dana.' }).detail, 'It answers only Dana.');
    assert.equal(describeAgentRuntimeRecovery({ ...agent, failedDeliveries: 1 }).state, 'ready', 'one failed answer is not a broken connection');
    assert.equal(describeAgentRuntimeRecovery({ ...agent, pendingDeliveries: 6 }).title, '6 questions are waiting for Casey');

    const never = describeAgentRuntimeRecovery({ ...agent, connectionStatus: null, lastSeenAt: null });
    assert.deepEqual([never.state, never.title], ['setup_required', 'Casey is not connected']);
    // Its keys were taken away: starting it again would not help, and the steps make a setup code with both keys.
    const without = describeAgentRuntimeRecovery({ ...agent, hasChannelToken: false });
    assert.deepEqual([without.state, without.action], ['setup_required', 'none']);

    const silent = describeAgentRuntimeRecovery({ ...agent, lastSeenAt: new Date(now.getTime() - 180_000) });
    assert.deepEqual([silent.state, silent.title], ['offline', 'Casey is not running']);
    assert.equal(describeAgentRuntimeRecovery({ ...agent, connectionStatus: 'disconnected' }).title, 'Casey is not running');

    for (const state of [agent, { ...agent, connectionStatus: null, lastSeenAt: null }, { ...agent, connectionStatus: 'disconnected' }]) {
      const { title, detail } = describeAgentRuntimeRecovery(state);
      assert.doesNotMatch(`${title} ${detail}`, /employee check|hermes|probe|runtime|certif|token|deliver/i);
    }
  }
});

test('runtime recovery does not report an uncertified transport as healthy', () => {
  assert.equal(describeAgentRuntimeRecovery({ ...base, certificationStatus: 'challenge_issued' }).state, 'certifying');
});

test('runtime recovery distinguishes incompatible and degraded from offline and ready', () => {
  assert.equal(describeAgentRuntimeRecovery({ ...base, connectionStatus: 'incompatible' }).state, 'incompatible');
  assert.equal(describeAgentRuntimeRecovery({ ...base, connectionStatus: 'degraded' }).state, 'degraded');
  assert.equal(describeAgentRuntimeRecovery(base).state, 'ready');
});
