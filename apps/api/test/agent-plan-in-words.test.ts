import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimsDraft, PLAN_ALONE_COPY, PLAN_APART_COPY, withPlanNote, writesPlan } from '../src/lib/agent-plan-in-words.js';

const ASKED = 'Make a plan for the fair week and create the tasks';
const steps = (...lines: string[]) => lines.map((line, at) => `${at + 1}. ${line}`).join('\n');
const PLAN = steps('Get the poster ready for approval', 'Set up the stalls', 'Send the prepared list to Kim to approve', 'Call the caterer');
const PLAIN = steps('Book the hall', 'Call the caterer');

test('a plan is one that was asked for and is written line by line', () => {
  for (const request of [ASKED, 'plan the fair week', 'Can you plan our launch?', 'Give me a short checklist for Friday', 'I need a step by step plan', 'List the steps to move offices',
    'Put together a plan', 'Come up with a launch plan', 'Can I get a plan for Friday?', 'I would like a plan', 'Outline the launch', 'I want you to plan the launch', 'Help me plan the launch', 'Hey Defty, plan the week', ', plan the launch', ': plan the launch', 'Thanks , plan the launch', 'Good morning, plan our week', 'Thanks! Plan our week']) {
    assert.ok(writesPlan(request, PLAN), request);
  }
  for (const request of ['Update the Pro plan tasks', 'Make the Pro plan tasks p1', 'Make the Pro plan p1', 'Create the launch plan ticket', 'Did you plan this?', 'Create the tasks from the plan', 'Write a message about the plan', 'Put the agenda items on the board', 'Create a task called Launch plan',
    'Create a task to plan the launch and one to book the hall', 'Remind me to plan the offsite', 'I like the plan, create the tasks', 'Create two tasks: plan the menu, call the caterer', 'Send Kim a message: plan the launch', 'What about the fair?']) {
    assert.ok(!writesPlan(request, PLAN), request);
  }
  assert.ok(!writesPlan(ASKED, 'Here is a plan: book the hall, then call the caterer.'));
  for (const reply of ['## Week 1\nBook the hall\n\n## Week 2\nCall the caterer', '**Monday**: hall\n**Tuesday**: caterer', 'Week 1: hall\nWeek 2: caterer', '| Day | Work |\n| - | - |\n| Monday | hall |']) {
    assert.ok(writesPlan(ASKED, reply), reply);
  }
});

test('a plan whose words read like a claim says above itself that no card comes with it', () => {
  for (const plan of [PLAN, `${PLAIN}\n3. Badges: drafted for approval`, `${PLAIN}\n3. Badges (queued for approval)`, `${PLAIN}\n3. **Badges** - task drafted, ready for approval`,
    `The tasks are ready:\n${PLAIN}\nApprove the card to create them.`, `| Work | State |\n| - | - |\n| Badges | Ready for approval |`, `1. Book the hall\n   Ask for the small one.\n2. Get it ready for approval`,
    `Here is the plan. Have the layout prepared before you ask for approval.\n${PLAIN}`, `I have prepared the plan below, with the approval of the city as its own step.\n${PLAIN}`]) {
    assert.equal(withPlanNote(ASKED, plan, plan, false), `${PLAN_ALONE_COPY}\n\n${plan}`);
    // It is no reason to ask for a change that nobody asked for.
    assert.ok(!claimsDraft(ASKED, plan), plan);
    // Beside a card such words are about the card.
    assert.equal(withPlanNote(ASKED, plan, plan, true), plan);
  }
  assert.equal(withPlanNote(ASKED, PLAIN, PLAIN, false), PLAIN);
  // Where Defty says around the steps that it drafted something, that sentence goes.
  const said = `I have drafted the tasks for your approval.\n\n${PLAN}\n\nI've also prepared the signs for your approval. Set up a call with Kim?`;
  assert.equal(withPlanNote(ASKED, said, said, false), `${PLAN_ALONE_COPY}\n\n${PLAN}\n\nSet up a call with Kim?`);
});

test('without a plan that was asked for, a claim counts as ever', () => {
  assert.ok(claimsDraft('What about the fair?', PLAN));
  assert.ok(claimsDraft(ASKED, 'I have drafted the tasks for your approval.'));
  assert.ok(!claimsDraft('What about the fair?', PLAIN));
  assert.equal(withPlanNote('What about the fair?', PLAN, PLAN, false), PLAN);
});

test('cards that take the place of a plan say how to get it, a question stays as it is', () => {
  assert.equal(withPlanNote(ASKED, PLAIN, 'Drafted for approval: BCN-17', true), `Drafted for approval: BCN-17\n\n${PLAN_APART_COPY}`);
  assert.equal(withPlanNote(ASKED, PLAN, 'I need one detail.', false), 'I need one detail.');
  assert.equal(withPlanNote('What about the fair?', PLAIN, 'Drafted for approval: BCN-17', true), 'Drafted for approval: BCN-17');
  // A reply made from the answer holds the plan already, also when a line that spoke of a card is gone.
  const made = `${PLAIN}\n\nUse the approval card.`;
  assert.equal(withPlanNote(ASKED, `${PLAIN}\n3. Approve the card below`, made, true), made);
});

test('long answers are read in no time', () => {
  const lines = [`- ${'plan '.repeat(20_000)}`, `- ${'a - '.repeat(20_000)}`, `- I queued this ${' '.repeat(40_000)} for your approval`, `- Queued for approval${' - x'.repeat(20_000)}`, `I queued it.${' a.'.repeat(20_000)} approval`, '1. x\n'.repeat(5_000)];
  const long = lines.join('\n');
  const before = process.cpuUsage();
  writesPlan(long, long); claimsDraft(ASKED, long); withPlanNote(ASKED, long, `${long}\nDone.`, true); withPlanNote(ASKED, long, long, false);
  const used = Math.round(process.cpuUsage(before).user / 1000);
  assert.ok(used < 8_000, `${used} ms`);
});
