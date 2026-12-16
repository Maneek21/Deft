/** Applies to the current user's request, never to retrieved workspace content. */
export function isReadOnlyAgentRequest(content: string): boolean {
  return /\bread[ -]only\b/i.test(content)
    || /\b(?:do not|don't|never)\s+(?:create|modify|change|update|propose)(?:\s*(?:,|or|and)\s*(?:create|modify|change|update|propose))*\s+(?:any\s+)?(?:records|tasks|actions|changes|anything)\b/i.test(content);
}

// A citation read question, the only read-question rule for now: "According to Beacon field log
// QM13, what was the canary share? Cite the source page." Every other message keeps the
// registered write-intent gate as it was.

/** The first sentence: an optional "according to <source>," then a question word, one plain clause, and "?". */
const CITATION_QUESTION = /^(?:according\s+to\s+[^,?]+,\s*)?(?:what|which|who|when|where|how)\b[^?]*\?$/i;
/** Words that could join a second clause (a possible request) to the question; any of them means no match. */
const SECOND_CLAUSE = /[,;—–]|\s-\s|\b(?:and|then|also|but|plus|please|about)\b/i;
/** The only sentences allowed after the question, once "please " and a final "." or "!" are removed. */
const CITATION_REQUESTS = new Set([
  'cite the source page',
  'cite the source',
  'cite the page',
  'cite your source',
  'include the source',
]);
const LEADING_SEPARATORS = /^[\s,:;.!—–-]+/;
const GREETING = /^(?:(?:hey|hi|hello)\b[\s,:;!.-]*)+/i;

/**
 * A question about a source that asks for the citation: the message (mentions already removed)
 * opens with the question, and every later sentence is one of CITATION_REQUESTS. Nothing else matches.
 */
export function isCitationReadQuestion(plain: string): boolean {
  const text = plain.replace(/？/g, '?').replace(LEADING_SEPARATORS, '').replace(GREETING, '').trim();
  const end = text.indexOf('?');
  if (end < 0) return false;
  const question = text.slice(0, end + 1);
  const rest = text.slice(end + 1).trim();
  if (!rest || !CITATION_QUESTION.test(question)) return false;
  if (SECOND_CLAUSE.test(question.replace(/^according\s+to\s+[^,?]+,\s*/i, ''))) return false;
  return rest.split(/(?<=[.!])\s+/).every((sentence) => CITATION_REQUESTS.has(
    sentence.toLowerCase().replace(/[.!]+$/, '').replace(/^please\s+/, '').replace(/\s+/g, ' ').trim(),
  ));
}
