const QM13 = 'According to Beacon field log QM13, what was the canary share?';

/**
 * The citation read questions, the only messages that leave base behaviour; each is tied to a corpus phrase.
 * `keptReply` marks the two whose text also trips base's post-message or create-task check: the compiler is
 * skipped, and base's own clarification still answers, as at base (moving that is 171's work).
 */
export const CITATION_VARIANTS: ReadonlyArray<{ text: string; from: string; keptReply?: string }> = [
  { text: `${QM13} Cite the source page.`, from: 'EXACT_PATTERN (QM13, the root cause)' },
  { text: `@Defty, ${QM13} Cite the source page.`, from: 'SEPARATOR_VARIANTS[0]' },
  { text: `@Defty: ${QM13} Cite the source page.`, from: 'SEPARATOR_VARIANTS[1]' },
  { text: `<@u_owner> ${QM13} Cite the source page.`, from: 'READ_QUESTIONS[1] (a structured mention)' },
  { text: "@Defty: what's the status of the task for Sam? Cite the source.", from: 'SEPARATOR_VARIANTS[2]',
    keptReply: 'I need one detail before I can create the approval card.\nPlease include the target project and a clear task title or outcome.' },
  { text: 'What was the canary share in field_log.record? Cite the page.', from: 'cited by r1-neon',
    keptReply: 'I need one detail before I can create the approval card.\nPlease include the exact destination channel and the full message text.' },
  { text: 'What was the canary share? Please cite the source page.', from: 'READ_QUESTIONS (corpus)' },
  { text: 'According to Beacon field log QM13, what was the canary share？ Cite the source page.', from: 'QM13 with a full-width "?" (r1-astra)' },
  { text: `Hey, ${QM13} Cite the source page.`, from: 'QM13 after a greeting' },
  { text: `${QM13} Please cite your source.`, from: 'QM13 with the brief\'s "Please cite your source."' },
  { text: `${QM13} Include the source.`, from: 'QM13 with the brief\'s "Include the source."' },
];

// Write requests and answers that must keep base 85688a3d3's outcome exactly: the confirm round 4
// findings (Opus N1-N4, Neon N1-N2 and its after-170 note, Astra N1-N5) and the round-5 brief.
export const BASE_PINNED = [
  // Opus N1 / Astra N1: discussion synthesis
  'Could you turn this thread into tasks?',
  'Can you summarize this discussion into tasks?',
  'Can you turn the above into tickets?',
  'Can you summarize the conversation above into tasks for the launch team?',
  // Opus N2 / Neon N2: a question word earlier in the sentence
  'Not sure what broke but can we create a task for it?',
  "Here's what's left — can we create a task for it?",
  'Given what happened can we create a task for it?',
  'After what happened yesterday could we close MKT-18?',
  'When you get a chance could we close MKT-18?',
  'When you get a chance can we create a task for the rollback?',
  "When you're free could we post the notes in #ops?",
  "What's left on the launch page and could we create a task for it?",
  // Opus N3 / Neon N1 / Astra N4: "have" + noun phrase + bare verb
  'Have the team close MKT-18?',
  'Have the team close MKT-18 before Friday?',
  'Have the team update the status page?',
  'Have our designer update the launch page?',
  'Have a reviewer close MKT-18?',
  'Have the team create a task for the rollback?',
  'Have the PMs create tasks for the launch review?',
  'Have the team post the notes in #ops?',
  // Opus N4 / Astra N5: status fallbacks
  'Close out MKT-18',
  'Mark both MKT-18 and MKT-19 done',
  'Please mark #MKT-18 done.',
  // Astra N2: a lookup
  'Could you get me the link to MKT-18?',
  // Astra N3: a draft answer
  'Could you use the Marketing project?',
  // Writes followed by a citation sentence: not a citation question
  'Could you create a task for the rollback? Cite the source.',
  "What's left and create a task for it? Cite the source.",
  // Neon after-170
  "I'd like a ticket to track the rollback.",
];
