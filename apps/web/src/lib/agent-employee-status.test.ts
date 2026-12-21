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

test('Claude Code and Codex: connected is online, with nothing left to set up', () => {
  for (const runtime_kind of ['claude_code', 'codex']) {
    // What such an agent looks like for good: it never passes a check, and may lack the workspace skill.
    const own = { ...base, runtime_kind, certification_status: 'mcp_reachable', required_workspace_skill_installed: false };
    const running = { ...own, channel_status: 'connected', channel_last_seen_at: '2026-07-12T11:59:50Z' };
    assert.deepEqual(agentEmployeeLifecycle(running, NOW), { label: 'Online', detail: 'ready: mention it in a room, or say hello', tone: 'green' });
    const mine = { ...running, access_profile: { preset: 'private', owner_user_id: 'dana', allowed_user_ids: ['kofi'] } };
    assert.deepEqual(['dana', 'kofi', 'omar'].map((viewer) => agentEmployeeLifecycle(mine, NOW, viewer).detail),
      ['ready: mention it in a room, or say hello', 'ready: mention it in a room, or say hello', 'ready: answers only its owner']);
    assert.equal(agentEmployeeLifecycle({ ...running, pending_action_count: 1 }, NOW).label, 'Approval waiting');
    assert.equal(agentEmployeeLifecycle({ ...running, last_work_outcome_at: '2026-07-12T11:58:00Z' }, NOW).label, 'Working');
    // Its window was closed or its computer went to sleep, a moment after its last answer.
    assert.deepEqual(
      agentEmployeeLifecycle({ ...running, channel_status: 'disconnected', last_work_outcome_at: '2026-07-12T11:58:00Z' }, NOW),
      { label: 'Offline', detail: 'last seen just now', tone: 'gray' },
    );
    assert.deepEqual(
      agentEmployeeLifecycle({ ...running, channel_last_seen_at: '2026-07-12T11:50:00Z', last_work_outcome_at: '2026-07-12T11:50:00Z' }, NOW),
      { label: 'Offline', detail: 'last seen 10m ago', tone: 'gray' },
    );
    // Deft's own heartbeat clock says nothing about a program nobody started.
    assert.deepEqual(
      agentEmployeeLifecycle({ ...own, certification_status: 'token_issued', last_heartbeat_at: '2026-07-12T11:59:00Z' }, NOW),
      { label: 'Not started', detail: 'open it to see how to start it', tone: 'amber' },
    );
    assert.equal(agentEmployeeLifecycle({ ...running, is_active: false }, NOW).label, 'Paused');
    assert.equal(agentEmployeeLifecycle({ ...running, unhealthy: true, is_active: false }, NOW).label, 'Needs attention');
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
