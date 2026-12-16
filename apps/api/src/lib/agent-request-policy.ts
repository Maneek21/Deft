/** Applies to the current user's request, never to retrieved workspace content. */
export function isReadOnlyAgentRequest(content: string): boolean {
  return /\bread[ -]only\b/i.test(content)
    || /\b(?:do not|don't|never)\s+(?:create|modify|change|update|propose)(?:\s*(?:,|or|and)\s*(?:create|modify|change|update|propose))*\s+(?:any\s+)?(?:records|tasks|actions|changes|anything)\b/i.test(content);
}

// A read question is not a write request. Change words often appear as
// nouns in questions ("the canary share", "track record", "status change",
// "close date", "open items"); only a clause that asks for a change counts.
const CHANGE_VERB = String.raw`(?:create|add|make|open|track|write|save|record|capture|post|send|put|share|update|edit|change|set|mark|move|close|reopen|assign|comment|label|link|unlink|remove|promote|convert|draft|queue|schedule|remind|delete|archive|rename|publish|pin|notify|invite)`;
const FILLER = String.raw`(?:(?:also|just|quickly|now|then|kindly|go\s+ahead\s+and)\s+)*`;
// The verb is a noun when the next word makes it one: "close date", "open items".
const NOT_A_NOUN = String.raw`(?!\s+(?:dates?|items?|records?|rates?|ratios?|status|states?|times?|counts?|history|prices?|values?|logs?)\b)`;
/** "can you / could you / would you / will you / please" (or an offer: "should I", "want me to", "let's") + a change verb. */
const ASKED_CHANGE = new RegExp(String.raw`\b(?:(?:can|could|would|will)\s+you|please|(?:should|shall|can|may)\s+(?:i|we)|(?:want|like|need)\s+(?:me|us)\s+to|let's|let\s+us)\s+${FILLER}${CHANGE_VERB}\b`, 'i');
/** A clause that starts with a change verb: "… ? Then post it in #ops", "what's left; create a task for it". */
const COMMAND_CLAUSE = new RegExp(String.raw`^(?:(?:and|then|also|so|now|next|afterwards|after\s+that)[\s,]+)*(?:please\s+)?${FILLER}${CHANGE_VERB}\b${NOT_A_NOUN}`, 'i');
const THEN_COMMAND = new RegExp(String.raw`(?:,|\band\b)\s*then\s+(?:please\s+)?${CHANGE_VERB}\b`, 'i');
const QUESTION_LEAD = /^(?:what|which|who|whose|whom|when|where|why|how(?!\s+about\b)|according\s+to)\b/i;
// Auxiliary leads also start commands ("Have Sam update the page"), so they need a "?".
const AUXILIARY_LEAD = /^(?:is|are|was|were|did|does|do|has|have)\b/i;
const GREETING = /^(?:(?:hey|hi|hello|ok|okay|so|quick question|defty|deft)\b[\s,:!.-]*)+/i;

/**
 * A question with no clause that asks for a change. "According to the log, what
 * was the canary share? Cite the source page." is a read; "Can you create a task
 * for it?" and "What's left? Then create a task for it" are not.
 */
export function isReadQuestion(content: string): boolean {
  const plain = content.replace(/\s+/g, ' ').trim().replace(GREETING, '');
  if (!plain) return false;
  const sentences = (plain.match(/[^.;!?\n]+[.;!?]*/g) ?? []).map((sentence) => sentence.trim()).filter(Boolean);
  const firstAsks = sentences[0]?.endsWith('?') ?? false;
  const asks = QUESTION_LEAD.test(plain)
    || (AUXILIARY_LEAD.test(plain) && firstAsks)
    || sentences.every((sentence) => sentence.endsWith('?'));
  if (!asks) return false;
  const clauses = sentences.flatMap((sentence) => sentence.split(/\s[—–-]\s/)).map((clause) => clause.trim());
  return !ASKED_CHANGE.test(plain)
    && !THEN_COMMAND.test(plain)
    && !clauses.some((clause) => COMMAND_CLAUSE.test(clause));
}

// The write compiler's "nothing to write" outcome, as opposed to a real target
// question ("Which task do you mean …?", "Which channel …?").
const NO_WRITE_TEXT = [
  /\bwhat\s+write\s+(?:actions?|changes?)\b/i,
  /\bwhat\s+(?:actions?|changes?)\b[^.?!]{0,60}\bif\s+any\b/i,
  /\bno\s+(?:write\s+)?(?:actions?|changes?|writes?)\b[^.?!]{0,30}\b(?:needed|required|necessary)\b/i,
  /\b(?:does\s+not|doesn't|do\s+not|don't)\s+(?:need|require)\s+(?:any\s+)?(?:write|writes|changes?|actions?)\b/i,
  /\bread[- ]only\s+(?:question|request|lookup)\b/i,
  /\bnothing\s+to\s+(?:write|change|update|queue)\b/i,
];

/**
 * The write compiler drafted nothing and asked no real target question: its
 * text ("No write action is needed…", "Could you clarify what write action, if
 * any, you want…") is never a reply. Defty answers on the normal path instead.
 */
export function isNoWriteCompilerOutcome(draft: {
  actions?: readonly unknown[];
  pendingActions?: readonly unknown[];
  clarification?: string;
  summary?: string;
} | null | undefined): boolean {
  if (!draft || (draft.actions?.length ?? 0) > 0 || (draft.pendingActions?.length ?? 0) > 0) return false;
  const text = [draft.clarification, draft.summary].filter(Boolean).join(' ');
  return Boolean(text) && NO_WRITE_TEXT.some((pattern) => pattern.test(text));
}

/** The draft without its no-write text, so that text never becomes the reply. */
export function withoutNoWriteCompilerText<T extends Parameters<typeof isNoWriteCompilerOutcome>[0]>(draft: T): T {
  return draft && isNoWriteCompilerOutcome(draft) ? { ...draft, clarification: undefined, summary: undefined } as T : draft;
}
