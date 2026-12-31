import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ENGINEERING_STATUSES,
  ENGINEERING_TRANSITIONS,
  ENGINEERING_PRIORITY_VOCAB,
  ENGINEERING_DEFAULTS,
  allowedNextStatuses,
  isValidTransition,
} from '../src/lib/task-status-machine.js';

const EXPECTED_TRANSITIONS: Record<string, string[]> = {
  backlog: ['todo', 'in_progress', 'done', 'cancelled'],
  todo: ['in_progress', 'done', 'backlog', 'cancelled'],
  in_progress: ['in_review', 'done', 'backlog', 'cancelled', 'todo'],
  in_review: ['in_progress', 'done', 'cancelled', 'todo'],
  done: ['in_progress', 'backlog', 'todo'],
  cancelled: ['backlog', 'todo', 'in_progress'],
};

test('ENGINEERING_STATUSES has the 6 expected ids in order', () => {
  const ids = ENGINEERING_STATUSES.map((s) => s.id);
  assert.deepEqual(ids, ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled']);
});

test('ENGINEERING_PRIORITY_VOCAB is p0..p3 numbered', () => {
  assert.equal(ENGINEERING_PRIORITY_VOCAB.kind, 'numbered');
  assert.deepEqual(ENGINEERING_PRIORITY_VOCAB.labels, ['p0', 'p1', 'p2', 'p3']);
});

test('isValidTransition pins all 36 status pairs and unknown statuses', () => {
  const statuses = ENGINEERING_STATUSES.map((s) => s.id);
  assert.equal(statuses.length, 6);
  for (const from of statuses) {
    const allowed = EXPECTED_TRANSITIONS[from]!;
    for (const to of statuses) {
      const expected = from === to || allowed.includes(to);
      assert.equal(isValidTransition(from, to, ENGINEERING_DEFAULTS), expected, `${from} -> ${to}`);
    }
  }
  assert.equal(isValidTransition('unknown', 'todo', ENGINEERING_DEFAULTS), false);
  assert.equal(isValidTransition('todo', 'unknown', ENGINEERING_DEFAULTS), false);
  assert.equal(isValidTransition('unknown', 'unknown', ENGINEERING_DEFAULTS), false);
});

test('every open status leads straight to done, a cancelled task does not', () => {
  for (const open of ['backlog', 'todo', 'in_progress', 'in_review']) {
    assert.equal(isValidTransition(open, 'done', ENGINEERING_DEFAULTS), true, open);
  }
  assert.equal(isValidTransition('cancelled', 'done', ENGINEERING_DEFAULTS), false);
});

test('isValidTransition allows returning to todo and resuming cancelled work while keeping illegal moves blocked', () => {
  for (const [from, to] of [
    ['in_progress', 'todo'],
    ['in_review', 'todo'],
    ['done', 'todo'],
    ['cancelled', 'todo'],
    ['cancelled', 'in_progress'],
  ] as const) {
    assert.equal(isValidTransition(from, to, ENGINEERING_DEFAULTS), true, `${from} -> ${to}`);
  }
  for (const [from, to] of [
    ['backlog', 'in_review'],
    ['todo', 'in_review'],
    ['in_review', 'backlog'],
    ['done', 'in_review'],
    ['done', 'cancelled'],
    ['cancelled', 'in_review'],
    ['cancelled', 'done'],
  ] as const) {
    assert.equal(isValidTransition(from, to, ENGINEERING_DEFAULTS), false, `${from} -> ${to}`);
  }
});

test('allowedNextStatuses exposes the exact ordered transition contract for every status and unknown', () => {
  assert.deepEqual(ENGINEERING_TRANSITIONS, EXPECTED_TRANSITIONS);
  for (const [from, expected] of Object.entries(EXPECTED_TRANSITIONS)) {
    assert.deepEqual(allowedNextStatuses(from, ENGINEERING_DEFAULTS), expected, from);
  }
  assert.deepEqual(allowedNextStatuses('unknown', ENGINEERING_DEFAULTS), []);
});
