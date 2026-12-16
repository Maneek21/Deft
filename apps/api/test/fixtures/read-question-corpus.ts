// Corpus: read questions that use change words as nouns, and write requests that must stay writes.

export const EXACT_PATTERN = 'According to Beacon field log QM13, what was the canary share? Cite the source page.';

// Read questions that use change words as nouns next to a workspace object.
export const READ_QUESTIONS = [
  EXACT_PATTERN,
  '<@u_owner> According to Beacon field log QM13, what was the canary share? Cite the source page.',
  "What's the status of the record update on the page?",
  'What was the canary share in the rollout page?',
  'Which page records the track record for the launch?',
  'Who made the last status change on the launch task?',
  'When is the close date for the renewal task?',
  'How many open items are left on the launch page?',
  'Where is the post about the release in the channel?',
  'Why did the status change on the launch task?',
  'What is the share of tasks marked done this week?',
  'Which label is set on the onboarding task?',
  'What link is on the pricing page?',
  'Is there a status update on the wiki page for the migration?',
  'Did the post in #ops mention the close date?',
  'Has the track record page been reviewed?',
  'Are there open items in the decision record?',
  'Was the label change on the task approved?',
  'Does the status page show the canary share?',
  'According to the release notes page, what changed in the status field?',
  'Any status update on the record page?',
  'Hey Defty, what is the close date on the renewal task? Cite the page.',
  'What was the canary share? Please cite the source page.',
  'How did the share of open tasks move this sprint?',
  'Who owns the task for the launch, and what is its status?',
  "What's the status of the task for Sam?",
];

export const WRITE_REQUESTS = [
  'share the launch page in #general',
  'record a decision that we ship on Friday',
  'post a message to #ops',
  'can you create a task for the rollback script?',
  "what's left? Then create a task for it",
  "what's left; create a task for it",
  'please update the status of MKT-18 to done',
  'could you link these two tasks?',
  'Which tasks are overdue? Mark them done.',
  'What did we decide? Please post it in #ops.',
  'What is the status of MKT-18, and then set it to done',
  'Should I create a task for the rollback script?',
  'Do you want me to add a note to the launch page?',
  "Let's update the launch page with the new date.",
  'Have Sam update the status page.',
];
