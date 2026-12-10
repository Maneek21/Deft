import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TASK_VIEW_EVENT_DELAY_MS,
  TASK_VIEW_REFRESH_MS,
  createSingleFlightRefetch,
  rowsForScope,
  taskViewAssigneeLabel,
  taskViewRefreshesOn,
  type RefetchClock,
} from './task-view-refresh';

/** A clock the test moves by hand. */
function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: RefetchClock = {
    now: () => now,
    set: (run, ms) => { const id = nextId++; timers.set(id, { at: now + ms, run }); return id; },
    clear: (id) => { timers.delete(id as number); },
  };
  const advance = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      // Let finished fetches settle (and schedule) before looking for due timers.
      await new Promise((resolve) => setImmediate(resolve));
      const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].run();
      await new Promise((resolve) => setImmediate(resolve));
    }
    now = until;
  };
  return { clock, advance, pending: () => timers.size };
}

test('any task event the viewer receives refreshes the view, whatever the task', () => {
  for (const event of ['task:created', 'task:updated', 'task:bulk_updated', 'task:deleted']) {
    assert.equal(taskViewRefreshesOn(event), true, event);
  }
  for (const event of ['task:reaction_changed', 'message:new', 'document:updated', '']) {
    assert.equal(taskViewRefreshesOn(event), false, event);
  }
});

test('the view also refreshes on a bounded interval, about a minute', () => {
  assert.ok(TASK_VIEW_REFRESH_MS >= 30_000 && TASK_VIEW_REFRESH_MS <= 120_000);
  assert.ok(TASK_VIEW_EVENT_DELAY_MS >= 1_000 && TASK_VIEW_EVENT_DELAY_MS <= 2_000);
});

test('a burst of events makes one fetch after the window', async () => {
  const { clock, advance } = fakeClock();
  let calls = 0;
  const refetch = createSingleFlightRefetch(async () => { calls += 1; }, 1000, clock);
  for (let i = 0; i < 20; i++) { refetch.schedule(); await advance(50); }
  assert.equal(calls, 0, 'still inside the window');
  await advance(1000);
  assert.equal(calls, 1);
  await advance(10_000);
  assert.equal(calls, 1, 'nothing more without events');
});

test('a steady stream still fetches, at most once per window stretch', async () => {
  const { clock, advance } = fakeClock();
  let calls = 0;
  const refetch = createSingleFlightRefetch(async () => { calls += 1; }, 1000, clock);
  for (let i = 0; i < 100; i++) { refetch.schedule(); await advance(500); }
  // 50 s of events every 0.5 s: never a 1 s pause, so the cap (3 windows) decides.
  assert.ok(calls >= 10 && calls <= 20, `calls=${calls}`);
});

test('one fetch at a time: events during a fetch make exactly one more after it', async () => {
  const { clock, advance } = fakeClock();
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let finish: (() => void) | null = null;
  const refetch = createSingleFlightRefetch(() => {
    calls += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise<void>((resolve) => { finish = () => { inFlight -= 1; resolve(); }; });
  }, 1000, clock);
  refetch.schedule();
  await advance(1000);
  assert.equal(calls, 1);
  for (let i = 0; i < 5; i++) { refetch.schedule(); await advance(2000); }
  assert.equal(calls, 1, 'no second fetch while one is running');
  finish!();
  await advance(0);
  await advance(1000);
  assert.equal(calls, 2, 'one follow-up for the events it missed');
  finish!();
  await advance(10_000);
  assert.equal(calls, 2);
  assert.equal(maxInFlight, 1);
});

test('a failed fetch does not stop later refreshes, and cancel stops everything', async () => {
  const { clock, advance, pending } = fakeClock();
  let calls = 0;
  const refetch = createSingleFlightRefetch(async () => { calls += 1; throw new Error('offline'); }, 1000, clock);
  refetch.schedule();
  await advance(1000);
  refetch.schedule();
  await advance(1000);
  assert.equal(calls, 2);
  refetch.schedule();
  refetch.cancel();
  await advance(10_000);
  assert.equal(calls, 2);
  assert.equal(pending(), 0);
  refetch.schedule();
  await advance(10_000);
  assert.equal(calls, 2, 'a cancelled refetch stays cancelled');
});

test('rows show only under the scope that fetched them, and nothing without a scope', () => {
  const rows = [{ id: 't1' }];
  assert.deepEqual(rowsForScope({ scope: 'org1:alice:s1', rows }, 'org1:alice:s1'), rows);
  assert.equal(rowsForScope({ scope: 'org1:alice:s1', rows }, 'org1:bob:s2'), undefined);
  assert.equal(rowsForScope({ scope: 'org1:alice:s1', rows }, null), undefined);
  assert.equal(rowsForScope({ scope: 'org1:alice:s1', rows }, undefined), undefined);
  assert.equal(rowsForScope({ scope: '', rows }, ''), undefined);
  assert.equal(rowsForScope(undefined, 'org1:alice:s1'), undefined);
});

test('an assignee the viewer may not see reads as "Assigned", never as unassigned', () => {
  assert.equal(taskViewAssigneeLabel({ assignee: { id: 'u1', name: 'Asha' }, assignee_hidden: false }), 'Asha');
  assert.equal(taskViewAssigneeLabel({ assignee: null, assignee_hidden: true }), 'Assigned');
  assert.equal(taskViewAssigneeLabel({ assignee: null, assignee_hidden: false }), 'Unassigned');
});
