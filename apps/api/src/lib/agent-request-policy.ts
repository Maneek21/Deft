/** Applies to the current user's request, never to retrieved workspace content. */
export function isReadOnlyAgentRequest(content: string): boolean {
  return /\bread[ -]only\b/i.test(content)
    || /\b(?:do not|don't|never)\s+(?:create|modify|change|update|propose)(?:\s*(?:,|or|and)\s*(?:create|modify|change|update|propose))*\s+(?:any\s+)?(?:records|tasks|actions|changes|anything)\b/i.test(content);
}

// Read questions and command clauses. The gate that skips the write compiler
// is narrow: a message must ask a question AND hold no command clause anywhere.
// Anything mixed or unsure compiles, and the compiler safety net in the reply
// handler (hasCommandClause again) decides whether the runner answers.

// Includes every verb the deterministic status, post and task extractors accept ("transition" too).
const CHANGE_VERB = String.raw`(?:create|add|make|open|track|write|save|record|capture|post|send|put|share|update|edit|change|set|mark|move|transition|close|reopen|assign|comment|label|link|unlink|remove|promote|convert|draft|queue|schedule|remind|delete|archive|rename|publish|pin|notify|invite)`;
const FILLER = String.raw`(?:(?:also|just|quickly|now|then|kindly|please|go\s+ahead\s+and|go\s+and|go)\s+)*`;
// Real noun pairs only ("the close date", "open items", "track record"), never "update status" or "set status".
const NOUN_PAIR = String.raw`(?!(?<=\bclose)\s+(?:dates?|times?)\b)(?!(?<=\bopen)\s+(?:items?|questions?|issues?|requests?|tasks?|tickets?|work|prs?|positions?)\b)(?!(?<=\btrack)\s+records?\b)(?!(?<=\bshare)\s+(?:prices?|counts?|of)\b)(?!(?<=\brecord)\s+(?:counts?|highs?|lows?|levels?)\b)(?!(?<=\bchange)\s+(?:logs?|history|requests?)\b)(?!(?<=\bset)\s+of\b)(?!(?<=\bpost)\s+counts?\b)`;
const VERB = String.raw`${CHANGE_VERB}\b${NOUN_PAIR}`;
// "you could" is a lead, except as reported speech ("Did you say you could close MKT-18?").
const REPORTED_SPEECH = String.raw`(?<!\b(?:say|said|says|tell|told|mention|mentioned|claim|claimed|promise|promised|hear|heard|write|wrote|report|reported|confirm|confirmed|that)\s+)`;
/** Words that put the next change verb in command position inside a clause. */
// "Could we…", "Shall I…", "we could…" ask for a change, but not after a question word in the same
// clause: "Who should I assign MKT-18 to?" and "When should we close MKT-18?" ask for advice.
const NOT_AFTER_QUESTION_WORD = String.raw`(?<!\b(?:what|which|who|whom|whose|when|where|how)\b[^.!?;\n,]*)`;
const REQUEST_LEAD = String.raw`(?:please|(?:can|could|would|will|might)\s+(?:you|someone|anyone|somebody)|${NOT_AFTER_QUESTION_WORD}${REPORTED_SPEECH}(?:(?:can|could|would|will|might|should|shall|may)\s+(?:we|i)|we\s+(?:could|can|might))|${REPORTED_SPEECH}you\s+(?:could|can|would|might)|any\s+chance(?:\s+to)?|(?:want|like|need)\s+(?:me|us|you)\s+to|'d\s+like\s+you\s+to|(?:we|you)\s+(?:should|must|need\s+to|have\s+to)|is\s+it\s+possible\s+to|why\s+(?:don't|dont|not)(?:\s+(?:you|we))?|how\s+about(?:\s+(?:you|we|i))?|let's|let\s+us)`;
const HELP = String.raw`(?:help\s+(?:(?:me|us)\s+)?(?:to\s+)?)?`;
// "Have Sam update the page", "get the team to close MKT-18", "let Sam post it": a causative command.
// A subject pronoun is never its object: "Have we set a label…?" asks about the past.
const CAUSATIVE = String.raw`(?:(?:have|get)\s+(?!(?:you|i|we|they)\b)|let\s+(?!me\b|us\b|you\b))(?:(?!(?:been|being)\b)[\w'-]+\s+){1,3}?(?:to\s+)?`;
// After an explicit request lead the verb is a command even when a noun reading
// exists: "Could you open tickets for…" asks for tickets; "Can you list the open tickets?" does not.
// A causative after the lead keeps the noun veto: "Could you get Sam to close MKT-18?" is a
// command, "Could you get me the close date?" is not.
const REQUESTED_CHANGE = new RegExp(String.raw`\b${REQUEST_LEAD}\s+(?:please\s+)?${HELP}(?:(?:${CAUSATIVE})${FILLER}${VERB}|${FILLER}${CHANGE_VERB}\b)`, 'i');
/** Connectors a command clause may start with: "then", "if so", "okay", "go", a name and comma are split off first. */
const CONNECTOR = String.raw`(?:and|then|also|so|now|next|afterwards|after\s+that|if\s+so|if\s+not|otherwise|ok|okay|go|defty|deft)`;
// With a "?", "have" before a determiner or a subject pronoun is the perfect auxiliary, not a
// causative: "Have the owners set the close date…?", "Have the status update emails gone out?".
const HAVE_QUESTION = /^have\s+(?:the|a|an|any|all|some|our|your|their|my|these|those|both|you|i|we|they)\b/i;
const COMMAND_START = new RegExp(String.raw`^(?:${CONNECTOR}\s+)*(?:${CAUSATIVE})?${FILLER}${VERB}`, 'i');
/** Clause breaks inside a sentence: commas, dashes, and/then/but. The separator is kept. */
const INNER_BREAK = /(,|\s*[—–]\s*|\s-\s|\b(?:and|then|but)\b)/i;
// In a question about something ("What are the status and label…", "Did Sam review and close…"),
// a verb right after "and" or a comma is part of a list or of the reported action, not an order to Defty.
// Only words that are nouns in such a list; "comment on each one" and "close for now" stay commands.
const LISTED_NOUN = /^(?:label|link|share|record)\b\s*(?:$|(?:of|on|from|at|about|per|by|with|for|in)\b)/i;
const REPORTED_SUBJECT = /^(?:(?:did|does|do|has|have|had)\s+(?!you\b)[\w'-]+|(?:did|have|had)\s+you\b)/i;
// The reported subject governs only a bare verb straight after "and", never one after a
// comma, a name ("Defty, close…") or "if so".
const REPORTED_VERB = new RegExp(String.raw`^${CHANGE_VERB}\b`, 'i');
// "We need a task for the rollback." states a request for a new item, like a command.
const NEED_STATEMENT = /^(?:i|we)\s+(?:really\s+|also\s+|still\s+)?(?:need|want|would\s+like|'d\s+like)\s+(?:(?:a|an|another|one|some)\s+)?(?:new\s+)?(?:tasks?|tickets?|todos?|reminders?)\b/i;
const SENTENCE =/[^\n?!;]+?(?:\.(?=\s|$)|[?!;]|\n|$)/g;
const QUESTION_LEAD = /^(?:what|which|who|whose|whom|when|where|why|how(?!\s+about\b)|according\s+to)\b/i;
// Auxiliary leads also start commands ("Have Sam update the page"), so they need a "?".
const AUXILIARY_LEAD = /^(?:is|are|was|were|did|does|do|has|have)\b/i;
const WHAT_ABOUT = /^what\s+about\b/i;
const POLITE_READ_LEAD = /^(?:can|could|would|will)\s+(?:you|someone|anyone|somebody)\b/i;
const GREETING = /^(?:(?:hey|hi|hello|ok|okay|so|quick question|defty|deft)\b[\s,:;!.-]*)+/i;
// Quoted text and inline code are evidence, not commands.
const QUOTED = /```[\s\S]*?```|"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|`[^`\n]*`|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu;

/** The text with quoted spans and code replaced, so a quoted request is not read as one. */
export function maskQuoted(content: string): string {
  return content.replace(QUOTED, ' QUOTED ');
}

/** Message text ready for the clause rules: full-width punctuation, quotes masked, mention separators gone. */
function prepare(content: string): string {
  return content
    .replace(/？/g, '?').replace(/。/g, '. ').replace(/；/g, ';').replace(/！/g, '!')
    .replace(QUOTED, ' QUOTED ')
    .replace(/[^\S\n]+/g, ' ')
    // A leading "@Defty," or "@Defty:" leaves its separator behind once the mention is stripped.
    .replace(/^[\s,:;.!—–-]+/, '')
    .replace(GREETING, '')
    .trim();
}

function sentencesOf(text: string): string[] {
  return (text.match(SENTENCE) ?? []).map((sentence) => sentence.trim()).filter(Boolean);
}

/** The message asks a question: a question word or "according to" first, an auxiliary first with "?", or only "?" sentences. */
export function asksQuestion(content: string): boolean {
  const text = prepare(content);
  if (!text) return false;
  const sentences = sentencesOf(text);
  return QUESTION_LEAD.test(text)
    || (AUXILIARY_LEAD.test(text) && (sentences[0]?.endsWith('?') ?? false))
    || (!/^how\s+about\b/i.test(text) && sentences.length > 0 && sentences.every((sentence) => sentence.endsWith('?')));
}

/**
 * A change verb in command position anywhere outside quotes and code: at the
 * start of a clause (after a sentence end, newline, dash, comma, and/then, or
 * a leading "@Defty,"), or after a request word ("please", "could you",
 * "can someone", "I need you to", "is it possible to", "how about"). "Could you
 * check the log and create a task" is a command; "Could you check the log?" is not.
 */
export function hasCommandClause(content: string): boolean {
  const text = prepare(content);
  if (!text) return false;
  if (REQUESTED_CHANGE.test(text)) return true;
  return sentencesOf(text).some(sentenceHasCommand);
}

function sentenceHasCommand(sentence: string): boolean {
  const body = sentence.replace(/(?:\.|[?!;])$/, '').trim();
  const question = sentence.endsWith('?') && (QUESTION_LEAD.test(body) || AUXILIARY_LEAD.test(body));
  if (!question && NEED_STATEMENT.test(body)) return true;
  const reported = question && REPORTED_SUBJECT.test(body);
  const parts = body.split(INNER_BREAK);
  for (let index = 0; index < parts.length; index += 2) {
    const clause = (parts[index] ?? '').trim();
    if (!COMMAND_START.test(clause)) continue;
    const separator = (parts[index - 1] ?? '').trim().toLowerCase();
    if (index === 0 && question && HAVE_QUESTION.test(clause)) continue;
    const listed = index > 0 && (separator === ',' || separator === 'and');
    if (question && listed && LISTED_NOUN.test(clause)) continue;
    // "Did Sam review and close MKT-18?": a bare "and", no comma before it ("Do you know the owner, and close…").
    const previous = (parts[index - 2] ?? '').trim();
    if (reported && separator === 'and' && previous && REPORTED_VERB.test(clause)) continue;
    return true;
  }
  return false;
}

/** A question with no command clause anywhere. Only this skips the write compiler. */
export function isReadQuestion(content: string): boolean {
  return asksQuestion(content) && !hasCommandClause(content);
}

/**
 * A read question that opens like one (a question word, "according to", or an
 * auxiliary with "?"). A bare fragment with "?" ("#ops?", "Alpha or Beta?")
 * is an answer to an open draft, not a new question.
 */
export function isLedReadQuestion(content: string): boolean {
  const text = prepare(content);
  if (!text) return false;
  const firstIsQuestion = sentencesOf(text)[0]?.endsWith('?') ?? false;
  // "What about #ops?" answers the draft; "Could you check the log…?" is a full read request.
  const led = (QUESTION_LEAD.test(text) && !WHAT_ABOUT.test(text))
    || ((AUXILIARY_LEAD.test(text) || POLITE_READ_LEAD.test(text)) && firstIsQuestion);
  return led && !hasCommandClause(content);
}

type CompilerDraftShape = {
  actions?: readonly unknown[];
  pendingActions?: readonly unknown[];
  clarification?: string;
  summary?: string;
  warnings?: readonly string[];
  metrics?: { model?: string };
};

/** The compiler drafted no candidate action at all: none ready, none waiting on a missing detail. */
export function isZeroCandidateDraft(draft: CompilerDraftShape | null | undefined): boolean {
  return Boolean(draft)
    && (draft!.actions?.length ?? 0) === 0
    && (draft!.pendingActions?.length ?? 0) === 0
    && !draft!.metrics?.model?.startsWith('deterministic:');
}

/** The draft with none of the compiler's own text (clarification, summary, warnings), for a turn the runner answers. */
export function withoutCompilerText<T extends CompilerDraftShape | null | undefined>(draft: T): T {
  return draft ? { ...draft, clarification: undefined, summary: undefined, warnings: undefined } as T : draft;
}
