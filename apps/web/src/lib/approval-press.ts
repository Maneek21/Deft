// What the main button of an approval card does when it is pressed. One rule
// for every place a card is shown: nobody approves what they have not been
// shown.

import type { ApprovalReviewLevel } from './approval-action';

/**
 * How much of the action this card is showing.
 * `cut`: shortened or clamped, which only the compact card may be.
 * `part`: the server sent only a first part or a count; the card says how much.
 * `withheld`: a draft kept for the person who asked; the card says so.
 * `refused`: the server would not let this person read it, or it is gone.
 * `unseen`: this person may not see what the action holds.
 * `loading`, `failed`: the card reads part of it on its own and does not have it.
 */
export type ApprovalContentState = 'complete' | 'cut' | 'part' | 'withheld' | 'refused' | 'unseen' | 'loading' | 'failed';

/**
 * `approve`: it runs. `review`: the whole card opens. `confirm`: a box asks
 * once more. `wait`: nothing yet. `none`: this person gets no button.
 */
export type ApprovalPress = 'approve' | 'review' | 'confirm' | 'wait' | 'none';

const inTests = () => typeof process !== 'undefined'
  && (process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT));

/** The first line that fits decides. */
export function approvalPress({ view, content, level, unnamed }: {
  view: 'compact' | 'full';
  content: ApprovalContentState;
  level: ApprovalReviewLevel;
  /** Something is posted, sent or made, and the place cannot be named. */
  unnamed: boolean;
}): ApprovalPress {
  if (content === 'loading' || content === 'failed') return 'wait';
  if (content === 'refused') return 'none';
  if (view === 'compact') return content === 'complete' && level === 'card' && !unnamed ? 'approve' : 'review';
  if (content === 'cut') {
    if (inTests()) throw new Error('The full approval card may not leave anything out.');
    return 'confirm';
  }
  if (content === 'unseen') return 'none';
  if (content === 'withheld' || content === 'part' || level === 'confirm' || unnamed) return 'confirm';
  return 'approve';
}
