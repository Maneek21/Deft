import { splitStepsNote } from './agent-refused-writes.js';

/** Where else a waiting approval is listed. Added to a reply that already points at its card. */
export const APPROVAL_ALSO_LISTED_COPY = 'It is also mirrored in Notifications under Needs you.';
/** What Defty writes under a reply that has an approval card. */
export const APPROVAL_CARD_COPY = `Use the approval card below this message to approve or dismiss it. ${APPROVAL_ALSO_LISTED_COPY}`;

/** What it writes instead to a guest, who gets no card. */
export const APPROVAL_BY_OTHERS_COPY = 'An owner or admin of this workspace has to approve it first.';

/** What it writes to a guest where no owner or admin reads the conversation: nobody could approve, so there is no request. */
export const APPROVAL_BY_NOBODY_COPY = "I can't do this here. You can ask somebody in the workspace to do it for you.";
/** The same beside something that does wait for the guest's own review. */
export const REST_BY_NOBODY_COPY = "I can't do the rest here. You can ask somebody in the workspace to do it for you.";

/** What it writes of a document change that is made, where its own words are gone. */
export const DOCUMENT_CHANGED_COPY = 'The document is changed.';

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
const ALSO_THERE = new RegExp(String.raw`(?<=^|[.!?]\s{1,9}|\n)(?:You can also (?:manage|find|see) (?:this|it)|(?:It|This) is also listed) in (?:your\s+)?${LISTED_IN}\.?`, 'gi');
/** The old name inside any other sentence. */
const OLD_NAME = /\bInbox,?\s+(?:under|in)\s+(?:the\s+)?["']?Approvals["']?(?:\s+tab)?/gi;

/** A sentence that sends the reader to a card or to their notifications. */
const POINTS_AT_CARD = /\b(?:(?:approval|action|proposal|review) cards?\b|approve\/reject|approve\s+(?:or|and)\s+(?:dismiss|reject)|below this message|here to finalize|cards? (?:below|above|under|beside|appears?|will appear|on this message)|(?:for|needs?|await\w*|pending) your approval|you (?:can|need to|have to|must|may) approve|once you approve|(?:Notifications|Inbox),?\s+(?:under|in))/i;

// Defty is told to say that an owner or admin approves (agent-runner.ts), so its own words for that give way too.
const OWNER_OR_ADMIN = String.raw`(?:an?|the)\s+(?:owner\s+or\s+(?:an?\s+)?admin|admin\s+or\s+(?:an?\s+)?owner)(?:\s+(?:of|in)\s+(?:this|the|your)\s+workspace)?`;
const PROPOSED = String.raw`(?:it|this|that|them|(?:the|this|these)\s+(?:tasks?|messages?|actions?|changes?|requests?|proposals?|drafts?|documents?|reminders?|events?|comments?))`;
const HAS_TO = String.raw`(?:has|have|needs?|will\s+(?:have|need))\s+to|must`;
const OTHERS_APPROVE = String.raw`(?:${OWNER_OR_ADMIN}\s+(?:${HAS_TO})\s+approve\s+${PROPOSED}|${PROPOSED}\s+(?:${HAS_TO})\s+be\s+approved\s+by\s+${OWNER_OR_ADMIN}|${PROPOSED}\s+(?:needs?|requires?)\s+(?:the\s+)?approval\s+(?:from|by|of)\s+${OWNER_OR_ADMIN})(?:\s+first)?(?:\s{1,9}before\s[^.!?\n]*)?`;
const OTHERS_APPROVE_SENTENCE = new RegExp(String.raw`^\s*${OTHERS_APPROVE}\s*[.!]?\s*$`, 'i');
const OTHERS_APPROVE_CLAUSE = new RegExp(String.raw`(?<!\s)(?:\s*[,;])?\s+(?:and|but|so)\s+${OTHERS_APPROVE}(?=\s{0,9}(?:[.!]|$))`, 'gi');

// Defty is told before it writes that nobody can approve here (agent-runner.ts). What follows takes out what it says of a
// proposal all the same: only Defty's own doings and the state of a proposal, never what somebody else did.
const ADVERBS = String.raw`(?:\s+(?:already|now|just|also|then|still|went\s+ahead\s+and|gone\s+ahead\s+and|[a-z]+ly))*`;
const HANDED_IN = String.raw`(?:drafted|queued|prepared|proposed|submitted|created|set\s+up|sent|forwarded|passed|handed|posted|requested|scheduled|assigned|logged|filed|raised|escalated|notified)`;
const MADE = String.raw`(?:added|put|made|written|wrote|opened|started|moved|marked|updated|shared|told|asked|informed|let)`;
const THING = String.raw`(?:tasks?|messages?|actions?|changes?|requests?|proposals?|drafts?|documents?|reminders?|events?|comments?|notes?|posts?|repl(?:y|ies))`;
const SUBJECT = String.raw`(?:it|this|that|they|these|everything|(?:the|this|that|these|your|an?)\s+(?:[\p{L}\d-]+\s+){0,2}?${THING})`;
const IS = String.raw`(?:['’]s(?:\s+been)?|\s+(?:is|are|was|were|has\s+been|have\s+been))`;
const APPROVER = String.raw`(?:owners?|admins?|administrators?|somebody|someone|they)`;
const I_DID = new RegExp(String.raw`(?<![\p{L}\d])(?:I|we)(?:(?:['’]ve|\s+have)?${ADVERBS}\s+(?:${HANDED_IN}(?![\p{L}])|${MADE}\s[^.!?\n]{0,160}(?<![\p{L}])(?:${THING}|it|this|that|${APPROVER}|queue)(?![\p{L}]))`
  + String.raw`|(?:['’]ll|\s+will|(?:['’]m|\s+am)\s+going\s+to)${ADVERBS}\s+(?:draft|queue|prepare|propose|submit|create|set\s+up|send|forward|pass|hand|post|request|schedule|ask|notify|inform|let|tell)(?![\p{L}])`
  + String.raw`|(?:['’]m|\s+am)${ADVERBS}\s+(?:drafting|queu(?:e)?ing|preparing|submitting|creating|setting\s+up|sending|forwarding|passing|posting|requesting|asking|notifying)(?![\p{L}]))`, 'iu');
const IT_WAS_DONE = new RegExp(String.raw`(?<![\p{L}\d])${SUBJECT}(?!(?:['’]s|\s+(?:is|are))${ADVERBS}\s+(?:scheduled|assigned)(?![\p{L}]))${IS}${ADVERBS}\s+(?:${HANDED_IN}|on\s+(?:its|their)\s+way|in\s+the\s+queue)(?![\p{L}])|^\s*(?:[-*]\s+)?${HANDED_IN}(?![\p{L}])`, 'iu');
const IS_READY = /(?<![\p{L}])(?:it|draft|message|request|proposal|reminder)(?:['’]s|\s+is)(?:\s+now)?\s+ready(?![\p{L}])/iu;
const ONLY_DONE = /^\s*(?:it['’]s\s+|all\s+)?(?:done|set|sent|posted|on\s+it|will\s+do)\s*[.!]*\s*$/i;
const IT_WAITS = new RegExp(String.raw`(?<![\p{L}\d])${SUBJECT}(?:['’]s|\s+(?:is|are|was|has|have))?${ADVERBS}\s+(?:waits?|waiting|pending|awaits?|awaiting|needs?|requires?|up|under|with|has|have|must|will|can|should)(?![\p{L}])[^.!?\n]{0,160}(?<![\p{L}])(?:approv\p{L}*|review(?:ed|s)?|sign(?:ed)?[- ]?off|confirm\p{L}*|decision|go-ahead|owners?|admins?)(?![\p{L}])`, 'iu');
const THEY_DECIDE = new RegExp(String.raw`(?<![\p{L}])${APPROVER}(?![\p{L}])[^.!?\n]{0,40}\s(?:will|can|has\s+to|have\s+to|needs?\s+to|must|should|may)${ADVERBS}\s+(?:approve|review|confirm|decide(?:\s+on)?|check|look\s+at|sign\s+off(?:\s+on)?|see)(?:\s+(?:it|this|that|them|your\s+[\p{L}\d-]+|the\s+${THING})(?![\p{L}])|\s+(?:soon|shortly|first|later)(?![\p{L}])|\s*[.!]?\s*$)`, 'iu');
const ONCE_APPROVED = new RegExp(String.raw`(?<![\p{L}])(?:once|after|when|as\s+soon\s+as|until|before)\s[^.!?\n]{0,80}(?:(?<![\p{L}])(?:${APPROVER}|you)\s[^.!?\n]{0,80}(?<![\p{L}])approv|(?<![\p{L}])(?:it|this|that)(?:['’]s|\s+(?:is|has\s+been|gets))\s+approved)|^\s*(?:the\s+|your\s+)?approval\s+is\s`, 'iu');
/** Somebody did it, or a day it was done on: a fact of the workspace. A day after "for" is one it is planned for. */
const DAY = String.raw`(?:(?:on|in|at|since|last|around)\s+(?:the\s+)?(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may|june|july|august|september|october|november|december|week|month|year|\d)|yesterday|earlier|[a-z\d]+\s+(?:minutes?|hours?|days?|weeks?|months?|years?)\s+ago)`;
const DONE_BY_OTHERS = new RegExp(String.raw`(?<![\p{L}])by\s+(?!(?:me|defty|an?|the|e-?mail|mail|now|then)(?![\p{L}]))[\p{L}@]|^(?:(?!\sfor\s).)*(?<![\p{L}\d])${DAY}(?![\p{L}])`, 'iu');
const NAMES_APPROVER = /(?<![\p{L}])(?:for|by|from|until)\s+(?!(?:Defty|Owner|Admin)(?![\p{L}]))\p{Lu}/u;
const OWNER_OR_ADMIN_WORD = /(?<![\p{L}])(?:owner|admin)/iu;

/** What stays true beside a document change: that it was suggested or made. */
const ABOUT_DOCUMENT = /(?<![\p{L}])(?:documents?|docs?|spreadsheets?|sheets?|paragraphs?|sections?|cells?|rows?|suggest\p{L}*|edits?|changes?)(?![\p{L}])/iu;
const ABOUT_OTHER = /(?<![\p{L}])(?:tasks?|messages?|requests?|reminders?|post(?:s|ed)?|notes?|wiki|events?|meetings?|comments?|owners?|admins?|and\s+(?:sent|created|queued|scheduled|assigned))(?![\p{L}])/iu;

/** A sentence as the patterns read it: one blank between words, none around it, so a long run of blanks costs nothing. */
const squeezed = (sentence: string): string => sentence.replace(/\s+/g, ' ').trim();

function claimsProposal(written: string): boolean {
  const sentence = squeezed(written);
  if (I_DID.test(sentence) || IS_READY.test(sentence) || ONLY_DONE.test(sentence) || THEY_DECIDE.test(sentence) || ONCE_APPROVED.test(sentence)) return true;
  if (IT_WAITS.test(sentence)) return OWNER_OR_ADMIN_WORD.test(sentence) || !(NAMES_APPROVER.test(sentence) || DONE_BY_OTHERS.test(sentence));
  return IT_WAS_DONE.test(sentence) && !DONE_BY_OTHERS.test(sentence);
}

/**
 * Defty's own words where nobody can approve: without any of an approval or a draft. With `documentChange` a change to a
 * document waits for the reader's own review or was made, and what is said of that stays.
 */
export function withoutProposalClaims(text: string, documentChange = false): string {
  const said = [APPROVAL_BY_NOBODY_COPY, REST_BY_NOBODY_COPY, ...APPROVAL_CARD_COPIES].reduce((rest, copy) => rest.replaceAll(copy, ''), text);
  return withoutApprovalWords(said).split(SENTENCES)
    .filter((sentence) => !claimsProposal(sentence) || (documentChange && ABOUT_DOCUMENT.test(sentence) && !ABOUT_OTHER.test(sentence)))
    .join('').replace(/\n{3,}/g, '\n\n').trim();
}

/** The same, and what the person can do. */
export function nobodyApprovesCopy(text: string): string {
  return [withoutProposalClaims(text), APPROVAL_BY_NOBODY_COPY].filter(Boolean).join('\n\n');
}

const SENTENCES = /(?<=[.!?])(?=\s)|(?=\n)/u;
/** A reply without the sentences that send its reader to a card, or that say who approves. */
const withoutApprovalWords = (text: string): string => text.replace(SENT_AWAY, '').replace(ALSO_THERE, '').replace(OTHERS_APPROVE_CLAUSE, '').split(SENTENCES)
  .filter((sentence) => !POINTS_AT_CARD.test(squeezed(sentence)) && !OTHERS_APPROVE_SENTENCE.test(squeezed(sentence))).join('').replace(/\n{3,}/g, '\n\n').trim();

/**
 * Defty's own words about where an approval waits give way to one wording: its card is under the message. With
 * `byOthers` the person who asked decides nothing and sees no card, so the reply says who does.
 */
export function normalizeApprovalSurfaceCopy(text: string, byOthers = false): string {
  if (byOthers) {
    const said = withoutApprovalWords(text);
    return [said, APPROVAL_BY_OTHERS_COPY].filter(Boolean).join('\n\n');
  }
  const normalized = text.replace(SENT_AWAY, APPROVAL_CARD_COPY).replace(ALSO_THERE, APPROVAL_ALSO_LISTED_COPY)
    .replace(OLD_NAME, 'Notifications, under Needs you');
  const mentionsInlineCard = /\b(?:approval card|approve\/reject (?:button|card)|approve or dismiss|below this message|here to finalize)\b/i.test(normalized);
  return mentionsInlineCard ? normalized : `${normalized.trim()}\n\n${APPROVAL_CARD_COPY}`;
}

/**
 * Whether a word of `then` comes after one of `first` in the same line. In two steps: as one pattern with a gap of any
 * length, every `first` would read the rest of a long line again.
 */
function followedBy(sentence: string, first: RegExp, then: RegExp): boolean {
  return sentence.split('\n').some((line) => {
    const found = first.exec(line);
    return !!found && then.test(line.slice(found.index + found[0].length));
  });
}
const APPROVAL = /\bapproval\b/iu, APPROVAL_OR_APPROVE = /\b(?:approval|approve)\b/iu;
const DECIDE = /\b(?:approve|dismiss|confirm)\b/iu, CARD = /\b(?:card|proposal|action)\b/iu;
/** Words that, one after the other, say that something waits for an approval. */
const NEEDS_APPROVAL: Array<[first: RegExp, then: RegExp]> = [
  [/\b(?:await(?:s|ing)?|pending|wait(?:s|ing)?|require(?:s|d)?|need(?:s|ed)?|queue(?:s|d)?)\b/iu, APPROVAL],
  [APPROVAL, /\b(?:pending|required|needed)\b/iu],
  [/\b(?:before|after|once|when|until)\b/iu, APPROVAL_OR_APPROVE],
  [APPROVAL_OR_APPROVE, /\b(?:before|to proceed)\b/iu],
  [DECIDE, CARD],
  [CARD, DECIDE],
];

const STATUS_WORDS = new Map<unknown, string>([
  ['backlog', 'backlog'], ['todo', 'to do'], ['in_progress', 'in progress'], ['in_review', 'in review'], ['done', 'done'], ['cancelled', 'cancelled'],
]);
/**
 * What a person reads when the change of status they approved is refused for the task as it is. It is kept with the
 * request, for everybody who reads that: the task's own status is read on the task.
 */
export const refusedMoveCopy = (asked: unknown) => (STATUS_WORDS.has(asked)
  ? `This task can’t go to “${STATUS_WORDS.get(asked)}” from the status it has now. Nothing was changed. Open the task to see its status.`
  : 'The status that was asked for does not exist. Nothing was changed.');

/**
 * A change of status refused for the task, or for one of several, as it is, or a plan whose new project cannot be made
 * because its name or prefix is in use: running it again gives the same answer.
 */
export const sameAnswerAgain = (actionName: string, error: string) =>
  (['update_task_status', 'close_task', 'reopen_task', 'bulk_update_tasks'].includes(actionName)
    && /^(?:Task not found|Invalid status\b|This task can’t go to |INVALID_STATUS_TRANSITION\b|TASK_NOT_FOUND\b)/.test(error))
  || (actionName === 'workspace_plan_import' && /^Project (?:name '.*'|prefix \S+) is no longer available\b/s.test(error));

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
      return !NEEDS_APPROVAL.some(([first, then]) => followedBy(sentence, first, then));
    })
    .join('')
    .replace(/\n{3,}/gu, '\n\n').trim();
  return [facts, note, outcome].filter(Boolean).join('\n\n');
}
