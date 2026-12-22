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
    assert.deepEqual(
      [describeAgentRuntimeRecovery({ ...agent, isActive: false, unhealthy: true }).state, describeAgentRuntimeRecovery({ ...agent, unhealthy: true }).title],
      ['stopped', 'Casey is stopped'],
    );
    const both = describeAgentRuntimeRecovery({ ...agent, isActive: false, unhealthy: true });
    assert.match(both.title + ' ' + both.detail, /stopped.*paused.*restart.*resume/i);
  }
});

test('Claude Code and Codex: connected means it works, with what to do next', () => {
  for (const runtimeKind of ['claude_code', 'codex']) {
    const agent = { ...base, runtimeKind, name: 'Casey Rivera', slug: 'casey', certificationStatus: 'mcp_reachable' };
    assert.deepEqual(describeAgentRuntimeRecovery(agent), {
      state: 'ready',
      title: 'Casey Rivera is connected',
      detail: 'Mention @casey in a room it is in, or say hello in a direct message.',
      action: 'none',
    });
    assert.equal(describeAgentRuntimeRecovery({ ...agent, viewerNote: 'It answers only Dana.' }).detail, 'It answers only Dana.');
    assert.equal(describeAgentRuntimeRecovery({ ...agent, failedDeliveries: 1 }).state, 'ready', 'one failed answer is not a broken connection');
    assert.equal(describeAgentRuntimeRecovery({ ...agent, pendingDeliveries: 6 }).title, '6 questions are waiting for Casey Rivera');

    const never = describeAgentRuntimeRecovery({ ...agent, connectionStatus: null, lastSeenAt: null });
    assert.deepEqual([never.state, never.title], ['setup_required', 'Casey Rivera is not connected']);
    // Its keys were taken away: starting it again would not help, and the steps make a setup code with both keys.
    const without = describeAgentRuntimeRecovery({ ...agent, hasChannelToken: false });
    assert.deepEqual([without.state, without.action], ['setup_required', 'none']);

    const silent = describeAgentRuntimeRecovery({ ...agent, lastSeenAt: new Date(now.getTime() - 180_000) });
    assert.deepEqual([silent.state, silent.title], ['offline', 'Casey Rivera is not running']);
    assert.equal(describeAgentRuntimeRecovery({ ...agent, connectionStatus: 'disconnected' }).title, 'Casey Rivera is not running');

    for (const state of [agent, { ...agent, connectionStatus: null, lastSeenAt: null }, { ...agent, connectionStatus: 'disconnected' }]) {
      const { title, detail } = describeAgentRuntimeRecovery(state);
      assert.doesNotMatch(`${title} ${detail}`, /employee check|hermes|probe|runtime|certif|token|deliver/i);
    }
  }
});

const own = { ...base, runtimeKind: 'codex', name: 'Casey', slug: 'casey' };

test('a program must check in within 45 seconds unless it still holds work', () => {
  const heard = (age: number, busy = false) => describeAgentRuntimeRecovery({
    ...own, lastSeenAt: new Date(now.getTime() - age), busy,
  }).state;
  assert.deepEqual([heard(44_999), heard(45_000), heard(90_000, true)], ['ready', 'offline', 'working']);
});

test('the first reason a question would go unanswered wins', () => {
  const reasons = [
    ['removed', { isDeleted: true }],
    ['stopped', { unhealthy: true }],
    ['paused', { isActive: false }],
    ['posting_only', { postingOnly: true }],
    ['daily_limit', { dailyLimitReached: true }],
    ['over_budget', { overBudget: true }],
    ['signed_out', { programState: 'signed_out' }],
    ['offline', { connectionStatus: 'disconnected' }],
    ['backlogged', { pendingDeliveries: 1 }],
  ] as const;
  assert.deepEqual(reasons.map((_, i) => describeAgentRuntimeRecovery({
    ...own, ...Object.assign({}, ...reasons.slice(i).map(([, facts]) => facts)),
  }).state), reasons.map(([state]) => state));
  const post = describeAgentRuntimeRecovery({ ...own, postingOnly: true });
  assert.equal(`${post.title} ${post.detail}`, 'Casey only posts messages. It does not answer questions.');
  assert.match(describeAgentRuntimeRecovery({ ...own, dailyLimitReached: true }).detail, /reset|tomorrow/i);
  assert.match(describeAgentRuntimeRecovery({ ...own, dailyLimitReached: true, nextReset: new Date('2026-07-14T01:30:00Z') }).detail, /01:30 UTC/);
  assert.equal(describeAgentRuntimeRecovery({ ...own, pendingDeliveries: 1 }).title, '1 question is waiting for Casey');
});

test('sign-in and installation come before offline, and missing program state still works', () => {
  for (const runtimeKind of ['claude_code', 'codex']) {
    for (const programState of ['signed_out', 'not_installed']) {
      const recovery = describeAgentRuntimeRecovery({ ...own, runtimeKind, connectionStatus: 'disconnected', programState });
      assert.equal(recovery.state, programState);
      assert.match(recovery.title, runtimeKind === 'codex' ? /Codex/ : /Claude Code/);
    }
    assert.equal(describeAgentRuntimeRecovery({ ...own, runtimeKind }).state, 'ready');
  }
  assert.equal(describeAgentRuntimeRecovery({ ...own, viewerNote: 'It answers only Dana.' }).state, 'restricted');
});

test('a private answer hides activity and spending from someone who cannot ask', () => {
  for (const facts of [
    { pendingDeliveries: 2 }, { busy: true }, { unhealthy: true },
    { dailyLimitReached: true }, { overBudget: true }, { connectionStatus: 'disconnected' },
  ]) {
    const status = describeAgentRuntimeRecovery({ ...own, ...facts, viewerNote: 'It answers only Dana.' });
    assert.equal(status.state, 'restricted');
    assert.equal(status.detail, 'It answers only Dana.');
    assert.equal(status.title, 'Access to Casey');
  }
  const paused = { ...own, isActive: false, viewerNote: 'It answers only Dana.' };
  const pausedStatus = describeAgentRuntimeRecovery(paused);
  assert.equal(pausedStatus.state, 'paused');
  assert.deepEqual(describeAgentRuntimeRecovery({ ...paused, unhealthy: true }), pausedStatus);
});

test('a new key comes before old sign-in details, and a silent program needs starting again', () => {
  const signedOut = { ...own, runtimeKind: 'claude_code', programState: 'signed_out' };
  for (const programState of ['signed_out', 'not_installed']) {
    assert.equal(describeAgentRuntimeRecovery({ ...signedOut, programState, hasChannelToken: false }).state, 'setup_required');
  }
  for (const facts of [{ lastSeenAt: new Date(now.getTime() - 45_000) }, { connectionStatus: 'disconnected' }]) {
    assert.equal(describeAgentRuntimeRecovery({ ...signedOut, ...facts }).detail,
      'Sign in to Claude Code on the computer that runs Casey, then start Casey again.');
  }
  assert.doesNotMatch(describeAgentRuntimeRecovery(signedOut).detail, /start Casey again/);
});

test('runtime recovery does not report an uncertified transport as healthy', () => {
  assert.equal(describeAgentRuntimeRecovery({ ...base, certificationStatus: 'challenge_issued' }).state, 'certifying');
});

test('runtime recovery distinguishes incompatible and degraded from offline and ready', () => {
  assert.equal(describeAgentRuntimeRecovery({ ...base, connectionStatus: 'incompatible' }).state, 'incompatible');
  assert.equal(describeAgentRuntimeRecovery({ ...base, connectionStatus: 'degraded' }).state, 'degraded');
  assert.equal(describeAgentRuntimeRecovery(base).state, 'ready');
});
