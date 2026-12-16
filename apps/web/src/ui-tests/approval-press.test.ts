// What pressing the main button of an approval card does, for every
// combination of what the card shows and how carefully it must be read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalPress, type ApprovalContentState, type ApprovalPress } from '../lib/approval-press';

const VIEWS = ['compact', 'full'] as const;
const CONTENT: ApprovalContentState[] = ['complete', 'cut', 'part', 'withheld', 'refused', 'unseen', 'loading', 'failed'];
const LEVELS = ['card', 'open', 'confirm'] as const;

// The rule as the plan's table writes it, by [content][level], for a place that is named.
const COMPACT: Record<ApprovalContentState, Record<(typeof LEVELS)[number], ApprovalPress>> = {
  complete: { card: 'approve', open: 'review', confirm: 'review' },
  cut: { card: 'review', open: 'review', confirm: 'review' },
  part: { card: 'review', open: 'review', confirm: 'review' },
  withheld: { card: 'review', open: 'review', confirm: 'review' },
  refused: { card: 'none', open: 'none', confirm: 'none' },
  unseen: { card: 'review', open: 'review', confirm: 'review' },
  loading: { card: 'wait', open: 'wait', confirm: 'wait' },
  failed: { card: 'wait', open: 'wait', confirm: 'wait' },
};
const FULL: Record<ApprovalContentState, Record<(typeof LEVELS)[number], ApprovalPress | 'bug'>> = {
  complete: { card: 'approve', open: 'approve', confirm: 'confirm' },
  cut: { card: 'bug', open: 'bug', confirm: 'bug' },
  part: { card: 'confirm', open: 'confirm', confirm: 'confirm' },
  withheld: { card: 'confirm', open: 'confirm', confirm: 'confirm' },
  refused: { card: 'none', open: 'none', confirm: 'none' },
  unseen: { card: 'none', open: 'none', confirm: 'none' },
  loading: { card: 'wait', open: 'wait', confirm: 'wait' },
  failed: { card: 'wait', open: 'wait', confirm: 'wait' },
};
// A place nobody can name is never one press, and always the box.
const UNNAMED: Partial<Record<ApprovalPress | 'bug', { compact: ApprovalPress; full: ApprovalPress }>> = {
  approve: { compact: 'review', full: 'confirm' },
};

test('every combination gets the press the table gives it', () => {
  let walked = 0;
  for (const view of VIEWS) for (const content of CONTENT) for (const level of LEVELS) for (const unnamed of [false, true]) {
    const named = (view === 'compact' ? COMPACT : FULL)[content][level];
    const expected = unnamed ? UNNAMED[named]?.[view] ?? named : named;
    const name = JSON.stringify({ view, content, level, unnamed });
    if (expected === 'bug') assert.throws(() => approvalPress({ view, content, level, unnamed }), /may not leave anything out/, name);
    else assert.equal(approvalPress({ view, content, level, unnamed }), expected, name);
    walked += 1;
  }
  assert.equal(walked, 96);
});

test('in the app, a full card that was cut short asks once more instead of failing', () => {
  const env = process.env as Record<string, string | undefined>;
  const kept = { NODE_ENV: env.NODE_ENV, NODE_TEST_CONTEXT: env.NODE_TEST_CONTEXT };
  env.NODE_ENV = 'production';
  delete env.NODE_TEST_CONTEXT;
  try {
    assert.equal(approvalPress({ view: 'full', content: 'cut', level: 'card', unnamed: false }), 'confirm');
  } finally {
    for (const [key, value] of Object.entries(kept)) if (value === undefined) delete env[key]; else env[key] = value;
  }
});
