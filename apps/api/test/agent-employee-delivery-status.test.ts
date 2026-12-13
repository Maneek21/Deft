import test from 'node:test';
import assert from 'node:assert/strict';
import { describeAgentDelivery } from '../src/workers/handlers/agent-employee-message.js';

const NOW = Date.parse('2026-07-13T12:00:00Z');

test('reports sent for a live channel connection', () => {
  assert.deepEqual(describeAgentDelivery('Rita', {
    status: 'connected',
    last_seen_at: new Date('2026-07-13T11:59:00Z'),
  }, NOW), {
    state: 'sent',
    content: 'Sent to Rita. They will reply here when they pick it up.',
  });
});

test('reports sent for recent MCP contact without a live channel', () => {
  const recent = new Date(NOW - 60_000);
  for (const channel of [null, { status: 'connected', last_seen_at: new Date(NOW - 600_000) }]) {
    const result = describeAgentDelivery('Rita', channel, NOW, recent);
    assert.equal(result.state, 'sent');
    assert.match(result.content, /^Sent to Rita\./);
  }
});

test('MCP contact expires at five minutes and cannot override an explicit disconnect', () => {
  const stale = describeAgentDelivery('Rita', null, NOW, new Date(NOW - 5 * 60_000));
  assert.equal(stale.state, 'queued');
  assert.match(stale.content, /runtime is offline/);
  const disconnected = describeAgentDelivery('Rita', {
    status: 'disconnected',
    last_seen_at: new Date(NOW - 30_000),
  }, NOW, new Date(NOW - 60_000));
  assert.equal(disconnected.state, 'queued');
  assert.match(disconnected.content, /runtime is offline/);
});

test('reports queued when a known runtime is stale', () => {
  const result = describeAgentDelivery('Rita', {
    status: 'connected',
    last_seen_at: new Date('2026-07-13T11:50:00Z'),
  }, NOW);
  assert.equal(result.state, 'queued');
  assert.match(result.content, /runtime is offline/);
});

test('gives setup guidance when the runtime never connected', () => {
  assert.deepEqual(describeAgentDelivery('Rita', null, NOW), {
    state: 'queued',
    content: 'Queued for Rita. Connect their runtime to deliver it.',
  });
});
