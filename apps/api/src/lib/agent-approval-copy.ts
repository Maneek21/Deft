import { splitStepsNote } from './agent-refused-writes.js';

/** Where else a waiting approval is listed. Added to a reply that already points at its card. */
export const APPROVAL_ALSO_LISTED_COPY = 'It is also mirrored in Notifications under Needs you.';
/** What Defty writes under a reply that has an approval card. */
export const APPROVAL_CARD_COPY = `Use the approval card below this message to approve or dismiss it. ${APPROVAL_ALSO_LISTED_COPY}`;

/** What it writes instead to a guest, who gets no card. */
export const APPROVAL_BY_OTHERS_COPY = 'An owner or admin of this workspace has to approve it first.';

/**
 * Every wording Defty has written about its approval card, matched exactly and removed once the approval is settled.
 * Replies already stored keep their old words, so a wording that changes stays in this list. The longer ones come first.
 */
export const APPROVAL_CARD_COPIES: readonly string[] = [
  APPROVAL_BY_OTHERS_COPY,
  APPROVAL_CARD_COPY,
  'Use the approval card below this message to approve or dismiss it. It is also mirrored in Inbox under Needs you.',
  APPROVAL_ALSO_LISTED_COPY,
  'It is also mirrored in Inbox under Needs you.',
];

// Where Defty says an approval waits: the words of today's instructions (agent-runner.ts), and those of replies written
// from the older ones.
const LISTED_IN = String.raw`(?:Inbox|Notifications),?\s+(?:under|in)\s+(?:the\s+)?["']?(?:Approvals|Needs you)["']?(?:\s+(?:tab|list))?`;
const SENT_AWAY = new RegExp(String.raw`(?:Please\s+)?(?:check|open|go to)\s+(?:your\s+)?${LISTED_IN}\s+to\s+approve\s+or\s+reject[^.\n]*(?:\.|$)`, 'gi');
const ALSO_THERE = new RegExp(String.raw`(?<=^|[.!?]\s+|\n)(?:You can also (?:manage|find|see) (?:this|it)|(?:It|This) is also listed) in (?:your\s+)?${LISTED_IN}\.?`, 'gi');
/** The old name inside any other sentence. */
const OLD_NAME = /\bInbox,?\s+(?:under|in)\s+(?:the\s+)?["']?Approvals["']?(?:\s+tab)?/gi;

/** A sentence that sends the reader to a card or to their notifications. */
const POINTS_AT_CARD = /\b(?:(?:approval|action|proposal|review) cards?\b|approve\/reject|approve\s+(?:or|and)\s+(?:dismiss|reject)|below this message|here to finalize|cards? (?:below|above|under|beside|appears?|will appear|on this message)|(?:for|needs?|await\w*|pending) your approval|you (?:can|need to|have to|must|may) approve|once you approve|(?:Notifications|Inbox),?\s+(?:under|in))/i;

/**
 * Defty's own words about where an approval waits give way to one wording: its card is under the message. With
 * `byOthers` the person who asked decides nothing and sees no card, so the reply says who does.
 */
export function normalizeApprovalSurfaceCopy(text: string, byOthers = false): string {
  if (byOthers) {
    const said = text.replace(SENT_AWAY, '').replace(ALSO_THERE, '').split(/(?<=[.!?])(?=\s)|(?=\n)/u)
      .filter((sentence) => !POINTS_AT_CARD.test(sentence)).join('').replace(/\n{3,}/g, '\n\n').trim();
    return [said, APPROVAL_BY_OTHERS_COPY].filter(Boolean).join('\n\n');
  }
  const normalized = text.replace(SENT_AWAY, APPROVAL_CARD_COPY).replace(ALSO_THERE, APPROVAL_ALSO_LISTED_COPY)
    .replace(OLD_NAME, 'Notifications, under Needs you');
  const mentionsInlineCard = /\b(?:approval card|approve\/reject (?:button|card)|approve or dismiss|below this message|here to finalize)\b/i.test(normalized);
  return mentionsInlineCard ? normalized : `${normalized.trim()}\n\n${APPROVAL_CARD_COPY}`;
}

/** Reconcile presentation only; execution status must come from persisted actions. */
export function reconcileApprovalReplyText(reply: string, outcome: string): string {
  // The steps that have no card stay as they are: this decision was not about them.
  const [proposal, note] = splitStepsNote(reply);
  // Generated prose varies. Remove sentences that describe an approval
  // dependency, keeping the surrounding task details and grounding intact.
  // The caller preserves the original proposal in message metadata for audit.
  const facts = APPROVAL_CARD_COPIES.reduce((text, copy) => text.replaceAll(copy, ''), proposal)
    .split(/(?<=[.!?])(?=\s)|(?=\n)/u)
    .filter((sentence) => {
      // Standing authorization rules remain true after this proposal resolves.
      const standingRule = /\b(?:policy|policies|rule|rules)\s+(?:is|are|requires?|needs?)\b|\bapproval\s+(?:for|on)\s+(?:every|all)\b|\b(?:every|all)\s+\w+\s+(?:requires?|needs?)\s+approval\b/iu;
      if (standingRule.test(sentence)) return true;
      const approvalDependency = /\b(?:await(?:s|ing)?|pending|wait(?:s|ing)?|require(?:s|d)?|need(?:s|ed)?|queue(?:s|d)?)\b[^\n]*\bapproval\b|\bapproval\b[^\n]*\b(?:pending|required|needed)\b/iu;
      const approvalCondition = /\b(?:before|after|once|when|until)\b[^\n]*\b(?:approval|approve)\b|\b(?:approval|approve)\b[^\n]*\b(?:before|to proceed)\b/iu;
      const approvalPrompt = /\b(?:approve|dismiss|confirm)\b[^\n]*\b(?:card|proposal|action)\b|\b(?:card|proposal|action)\b[^\n]*\b(?:approve|dismiss|confirm)\b/iu;
      return !approvalDependency.test(sentence) && !approvalCondition.test(sentence) && !approvalPrompt.test(sentence);
    })
    .join('')
    .replace(/\n{3,}/gu, '\n\n').trim();
  return [facts, note, outcome].filter(Boolean).join('\n\n');
}
