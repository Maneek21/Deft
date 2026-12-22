/**
 * What the line under a question to a connected agent says, and when its
 * program counts as running: by how often that kind of program is heard.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryLine, programState } from '../src/lib/agent-delivery-line.js';

const SECOND = 1000, MINUTE = 60 * SECOND;
const heard = (values: Partial<Parameters<typeof programState>[0]>) =>
  programState({ busy: false, channel: null, channelMsAgo: null, callMsAgo: null, ...values });

test('a program that asks for work every second is running, and off soon after it goes silent', () => {
  assert.equal(heard({ channel: 'connected', channelMsAgo: SECOND }), 'running');
  assert.equal(heard({ channel: 'connected', channelMsAgo: 31 * SECOND }), 'running', 'it asks every 30 seconds while it cannot reach Deft');
  assert.equal(heard({ channel: 'degraded', channelMsAgo: SECOND }), 'running', 'a failed answer does not stop it');
  assert.equal(heard({ channel: 'connected', channelMsAgo: MINUTE }), 'off');
  assert.equal(heard({ channel: 'connected', channelMsAgo: MINUTE, callMsAgo: MINUTE }), 'off', 'what it did before it stopped is no sign of life');
  assert.equal(heard({ channel: 'disconnected', channelMsAgo: SECOND }), 'off');
  assert.equal(heard({}), 'off', 'it was never connected');
});

test('a program busy with another question is running, however long that takes', () => {
  assert.equal(heard({ busy: true, channel: 'connected', channelMsAgo: 10 * MINUTE }), 'running');
});

test('a client that only checks for messages now and then is not called off', () => {
  assert.equal(heard({ callMsAgo: 10 * MINUTE }), 'checks_in');
  assert.equal(heard({ channel: 'connected', channelMsAgo: 24 * 60 * MINUTE, callMsAgo: 10 * MINUTE }), 'checks_in', 'it used to run a program');
  assert.equal(heard({ callMsAgo: 2 * 60 * MINUTE }), 'off');
});

test('the line says where the answer comes, and never promises one from a program that is off', () => {
  assert.equal(deliveryLine('Rita', 'waiting', 'here'), 'Sent to Rita.');
  assert.equal(deliveryLine('Rita', 'waiting', 'thread'), 'Sent to Rita. The answer comes in this thread.');
  assert.equal(deliveryLine('Rita', 'waiting', 'room'), 'Sent to Rita. The answer comes in a thread under the question.');
  assert.equal(deliveryLine('Rita', 'checks_in', 'room'), 'Sent to Rita. It answers the next time it checks for messages.');
  assert.equal(deliveryLine('Rita', 'working', 'thread'), 'Rita is working on it.');
  assert.equal(deliveryLine('Rita', 'off', 'thread'), "Rita isn't running right now. It will answer when it's back.");
});
