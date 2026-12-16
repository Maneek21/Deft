/** Applies to the current user's request, never to retrieved workspace content. */
export function isReadOnlyAgentRequest(content: string): boolean {
  return /\bread[ -]only\b/i.test(content)
    || /\b(?:do not|don't|never)\s+(?:create|modify|change|update|propose)(?:\s*(?:,|or|and)\s*(?:create|modify|change|update|propose))*\s+(?:any\s+)?(?:records|tasks|actions|changes|anything)\b/i.test(content);
}

// Read questions and command clauses. The gate that skips the write compiler
// is narrow: a message must ask a question AND hold no command clause anywhere.
// Anything mixed or unsure compiles, and the compiler safety net in the reply
// handler (hasCommandClause again) decides whether the runner answers.

const CHANGE_VERB = String.raw`(?:create|add|make|open|track|write|save|record|capture|post|send|put|share|update|edit|change|set|mark|move|close|reopen|assign|comment|label|link|unlink|remove|promote|convert|draft|queue|schedule|remind|delete|archive|rename|publish|pin|notify|invite)`;
const FILLER = String.raw`(?:(?:also|just|quickly|now|then|kindly|please|go\s+ahead\s+and|go\s+and|go)\s+)*`;
// Real noun pairs only ("the close date", "open items", "track record"), never "update status" or "set status".
const NOUN_PAIR = String.raw`(?!(?<=\bclose)\s+(?:dates?|times?)\b)(?!(?<=\bopen)\s+(?:items?|questions?|issues?|requests?|tasks?|tickets?|work|prs?|positions?)\b)(?!(?<=\btrack)\s+records?\b)(?!(?<=\bshare)\s+(?:prices?|counts?|of)\b)(?!(?<=\brecord)\s+(?:counts?|highs?|lows?|levels?)\b)(?!(?<=\bchange)\s+(?:logs?|history|requests?)\b)(?!(?<=\bset)\s+of\b)(?!(?<=\bpost)\s+counts?\b)`;
const VERB = String.raw`${CHANGE_VERB}\b${NOUN_PAIR}`;
/** Words that put the next change verb in command position inside a clause. */
const REQUEST_LEAD = String.raw`(?:please|(?:can|could|would|will|might)\s+(?:you|we|i|someone|anyone|somebody)|(?:should|shall|may)\s+(?:i|we)|(?:want|like|need)\s+(?:me|us|you)\s+to|'d\s+like\s+you\s+to|(?:we|you)\s+(?:should|must|need\s+to|have\s+to)|is\s+it\s+possible\s+to|why\s+(?:don't|dont|not)(?:\s+(?:you|we))?|how\s+about(?:\s+(?:you|we|i))?|let's|let\s+us)`;
const HELP = String.raw`(?:help\s+(?:(?:me|us)\s+)?(?:to\s+)?)?`;
const REQUESTED_CHANGE = new RegExp(String.raw`\b${REQUEST_LEAD}\s+(?:please\s+)?${HELP}${FILLER}${VERB}`, 'i');
/** Connectors a command clause may start with: "then", "if so", "okay", "go", a name and comma are split off first. */
const CONNECTOR = String.raw`(?:and|then|also|so|now|next|afterwards|after\s+that|if\s+so|if\s+not|otherwise|ok|okay|go|defty|deft)`;
const COMMAND_START = new RegExp(String.raw`^(?:${CONNECTOR}\s+)*${FILLER}${VERB}`, 'i');
/** Clause breaks: sentence ends ("." only before a space or the end), newlines, dashes, commas, and/then/but. */
const CLAUSE_BREAK = /\.(?=\s|$)|[?!;\n,]|\s*[—–]\s*|\s-\s|\b(?:and|then|but)\b/i;
const SENTENCE = /[^\n?!;]+?(?:\.(?=\s|$)|[?!;]|\n|$)/g;
const QUESTION_LEAD = /^(?:what|which|who|whose|whom|when|where|why|how(?!\s+about\b)|according\s+to)\b/i;
// Auxiliary leads also start commands ("Have Sam update the page"), so they need a "?".
const AUXILIARY_LEAD = /^(?:is|are|was|were|did|does|do|has|have)\b/i;
const GREETING = /^(?:(?:hey|hi|hello|ok|okay|so|quick question|defty|deft)\b[\s,:;!.-]*)+/i;
// Quoted text and inline code are evidence, not commands.
const QUOTED = /"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|`[^`\n]*`|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu;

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
  return text.split(CLAUSE_BREAK).some((clause) => COMMAND_START.test((clause ?? '').trim()));
}

/** A question with no command clause anywhere. Only this skips the write compiler. */
export function isReadQuestion(content: string): boolean {
  return asksQuestion(content) && !hasCommandClause(content);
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
