import test from 'node:test';
import assert from 'node:assert/strict';
import { agentConnectionStatus, agentEmployeeLifecycle } from './agent-employee-status';

const NOW = Date.parse('2026-07-12T12:00:00Z');
const base = {
  is_active: true,
  unhealthy: false,
  required_workspace_skill_installed: true,
};

test('verified without runtime contact is not working', () => {
  assert.deepEqual(
    agentEmployeeLifecycle({ ...base, certification_status: 'verified' }, NOW),
    { label: 'Ready to connect', detail: 'certified, but no runtime contact yet', tone: 'purple' },
  );
});

test('working requires recent work, not merely configuration', () => {
  const status = agentEmployeeLifecycle({
    ...base,
    certification_status: 'verified',
    last_mcp_call_at: '2026-07-12T11:59:00Z',
    last_turn_at: '2026-07-12T11:50:00Z',
  }, NOW);
  assert.equal(status.label, 'Working');
});

test('connected runtime without recent work is online', () => {
  const status = agentEmployeeLifecycle({
    ...base,
    certification_status: 'verified',
    channel_last_seen_at: '2026-07-12T11:58:00Z',
  }, NOW);
  assert.equal(status.label, 'Online');
});

test('transport contact cannot make an uncertified employee look ready', () => {
  const status = agentEmployeeLifecycle({
    ...base,
    certification_status: 'challenge_issued',
    channel_status: 'connected',
    channel_last_seen_at: '2026-07-12T11:59:00Z',
    last_mcp_call_at: '2026-07-12T11:59:00Z',
  }, NOW);
  assert.equal(status.label, 'Certifying');
  assert.match(status.detail, /end-to-end/i);
});

test('missing required workspace skill blocks readiness', () => {
  const status = agentEmployeeLifecycle({
    ...base,
    required_workspace_skill_installed: false,
    certification_status: 'verified',
    last_mcp_call_at: '2026-07-12T11:59:00Z',
  }, NOW);
  assert.equal(status.label, 'Setup incomplete');
});

test('latest channel contact drives connection status', () => {
  const status = agentConnectionStatus({
    ...base,
    last_mcp_call_at: '2026-07-10T12:00:00Z',
    channel_last_seen_at: '2026-07-12T11:59:00Z',
  }, NOW);
  assert.equal(status.label, 'Connected');
});

test('partial sidebar records are not mistaken for paused employees', () => {
  const status = agentEmployeeLifecycle({
    certification_status: 'verified',
    required_workspace_skill_installed: true,
  }, NOW);
  assert.equal(status.label, 'Ready to connect');
});

test('Claude Code and Codex use the status Deft read for this viewer, even with recent MCP or heartbeat contact', () => {
  for (const runtime_kind of ['claude_code', 'codex']) {
    const own = { ...base, runtime_kind, last_mcp_call_at: new Date(NOW).toISOString(), last_heartbeat_at: new Date(NOW).toISOString() };
    for (const [state, label] of [
      ['setup_required', 'Not started'], ['offline', 'Offline'], ['paused', 'Paused'], ['stopped', 'Stopped'],
      ['posting_only', 'Post messages only'], ['daily_limit', 'Daily limit reached'],
      ['signed_out', 'Signed out'], ['not_installed', 'Not installed'], ['backlogged', 'Waiting'],
      ['restricted', 'Private'], ['working', 'Working'], ['ready', 'Online'],
    ] as const) {
      const emp = { ...own, program_status: { state, title: 'Casey', detail: 'From the server' } };
      const status = agentEmployeeLifecycle(emp, NOW);
      assert.equal(status.label, label);
      assert.equal(agentConnectionStatus(emp, NOW).label, label);
      assert.equal(status.tone === 'green', state === 'ready');
      assert.match(status.detail, /From the server/);
    }
    const spent = { ...own, program_status: { state: 'over_budget', title: 'Casey', detail: 'It used its budget' } };
    assert.doesNotMatch(JSON.stringify([agentEmployeeLifecycle(spent, NOW), agentConnectionStatus(spent, NOW)]), /budget|green/);
    assert.notEqual(agentEmployeeLifecycle(own, NOW).tone, 'green', 'a partial record cannot prove the program is running');
  }
});

test('chat and the sidebar use the same label as the list when several reasons apply', async () => {
  const { agentStatesByUser } = await import('./agent-state');
  for (const [state, expected] of [['stopped', 'Stopped'], ['posting_only', 'Post messages only'], ['daily_limit', 'Daily limit reached'], ['restricted', 'Team']] as const) {
    const employee = {
      user_id: 'agent', runtime_kind: 'codex', is_active: state !== 'stopped', unhealthy: state === 'stopped',
      daily_budget_cents: 1, daily_cost_cents: 1, program_access: 'team' as const,
      program_status: { state, title: 'Casey', detail: 'From the server' },
    };
    assert.equal(agentStatesByUser([employee]).get('agent'), expected);
    assert.equal(agentConnectionStatus(employee).label, expected);
    assert.equal(agentEmployeeLifecycle(employee).label, expected);
  }
});

test('explicit disconnect overrides a recent contact timestamp', () => {
  const employee = {
    ...base,
    certification_status: 'verified',
    channel_status: 'disconnected',
    channel_last_seen_at: '2026-07-12T11:59:00Z',
  };

  assert.equal(agentEmployeeLifecycle(employee, NOW).label, 'Offline');
  assert.equal(agentConnectionStatus(employee, NOW).label, 'Disconnected - last seen 1m ago');
});

test('an agent that only posts messages says so instead of an unfinished setup, whatever its program', () => {
  const poster = { ...base, runtime_kind: 'custom_mcp', disabled_tools: ['deft:post-messages-only'], certification_status: 'token_issued' };
  for (const extra of [{}, { required_workspace_skill_installed: false }, { channel_status: 'disconnected' }, { certification_status: 'verified', last_mcp_call_at: '2026-07-12T11:59:00Z' }]) {
    assert.deepEqual(agentEmployeeLifecycle({ ...poster, ...extra }, NOW), { label: 'Post messages only', detail: 'It does not answer questions.', tone: 'gray' });
  }
  for (const extra of [{}, { channel_status: 'disconnected' }, { last_mcp_call_at: '2026-07-12T11:59:00Z' }]) {
    assert.deepEqual(agentConnectionStatus({ ...poster, ...extra }, NOW), { label: 'Post messages only', tone: 'gray' });
  }
  assert.equal(agentEmployeeLifecycle({ ...poster, unhealthy: true }, NOW).label, 'Needs attention');
  assert.equal(agentEmployeeLifecycle({ ...poster, is_active: false }, NOW).label, 'Paused');
  assert.equal(agentEmployeeLifecycle({ ...poster, pending_action_count: 1 }, NOW).label, 'Approval waiting');
  assert.equal(agentEmployeeLifecycle({ ...poster, disabled_tools: ['task_create'] }, NOW).label, 'Setup incomplete');
});

test('an agent without a key that works says that it needs a new one, not that MCP works', () => {
  const needs = { label: 'Needs a new key', detail: 'none of its keys works any more, so make a new one on its Developer page', tone: 'amber' };
  for (const certification_status of ['token_issued', 'mcp_reachable', 'challenge_issued', 'verified']) {
    const agent = { ...base, runtime_kind: 'custom_mcp', certification_status, last_mcp_call_at: '2026-07-12T11:59:00Z' };
    assert.deepEqual(agentEmployeeLifecycle({ ...agent, has_key: false }, NOW), needs);
    for (const has_key of [true, undefined]) assert.notEqual(agentEmployeeLifecycle({ ...agent, has_key }, NOW).label, needs.label);
  }
  assert.match(agentEmployeeLifecycle({ ...base, certification_status: 'mcp_reachable', has_key: true }, NOW).detail, /^MCP works/);
  assert.deepEqual(agentEmployeeLifecycle({ ...base, certification_status: 'verified', has_key: false, disabled_tools: ['deft:post-messages-only'] }, NOW), needs);
  assert.equal(agentEmployeeLifecycle({ ...base, certification_status: 'verified', has_key: false, is_active: false }, NOW).label, 'Paused');
  assert.equal(agentEmployeeLifecycle({ ...base, certification_status: 'draft', has_key: false }, NOW).label, 'Draft', 'it never had one');
});
