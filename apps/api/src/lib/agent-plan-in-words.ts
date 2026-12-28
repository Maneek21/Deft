/**
 * Defty writes a plan in its answer (no page shows a saved one). The steps say what people will do, and some of them read
 * like a claim that something waits for a yes: "Get the poster ready for approval". Which of them are claims is not
 * guessed here: the steps stay as they are written, and what is true about approvals stands above them.
 */
import { toPlainText } from './plain-text.js';

/** Said of a card in passing. What follows it decides whether that is a claim. */
function hasApprovalQueuedClaim(text: string): boolean {
  return /\b(?:queued|ready|prepared|drafted|set up).{0,80}\b(?:approval|approve|card)\b/i.test(toPlainText(text));
}

/** Above a plan without a card, where its words could be read as if there were one. */
export const PLAN_ALONE_COPY = 'This is the plan in words. No approval card comes with it.';
/** Below cards that took the place of the plan that was asked for with them. */
export const PLAN_APART_COPY = 'Ask me for the plan on its own, and I write it here.';

/** Defty says of itself that it did that: "I have drafted the tasks for your approval." */
const I_PREPARED = /(?<![\p{L}\d'\u2019])I(?:['\u2019]ve|\s+have)?(?:\s+(?:now|just|also|already))?\s+(?:queued|prepared|drafted|set\s+up)\b/u;

const PLAN = String.raw`(?:plans?|checklists?|roadmaps?|outlines?|agendas?|steps)\b(?!\s+(?:p[0-4]|urgent|high|low|tasks?|tickets?|issues?|emails?|records?|items?|cards?|pages?|notes?|documents?|docs?|projects?|channels?|spaces?|rooms?)\b)`;
/** "Make us a launch plan", not "Create the tasks from the plan" and not "Write a message about the plan". */
const ASKS_TO_WRITE = new RegExp(String.raw`\b(?:make|create|write|draft|give|prepare|propose|suggest|build|develop|sketch|list|show|get|need|want|(?:would|['\u2019]d)\s+like|put\s+together|come\s+up\s+with)\s+`
  + String.raw`(?:(?!(?:from|in|into|on|for|of|to|with|and|about|tasks?|messages?|notes?|pages?|documents?|docs?|events?|reminders?|meetings?)\b)\S+\s+){0,4}${PLAN}`, 'i');
/** "Plan the launch" and "I want to plan the launch", also after a greeting, not "Create a task to plan the launch". */
const ASKS_TO_PLAN = new RegExp(String.raw`(?:^[\s,;:.!-]*(?:(?:[\p{L}'\u2019]+\s+){0,2}[\p{L}'\u2019]+\s*[,!.]\s*)?|[.!?]\s+|\b(?:please|(?<!\b(?:did|do)\s)you|me|us|let['\u2019]s|(?:want|need|like|help)(?:\s+(?:me|us|you))?\s+to)\s+)`
  + String.raw`(?:plan|outline)\s+(?:the|our|my|a|an|out|this|that|next|how|for)\b`, 'iu');
/** A line of a list, a table or a schedule. */
const PLAN_LINE = /^[ \t]*(?:[-*+\u2022][ \t]+\S|\d{1,3}[.)][ \t]+\S|#{1,6}[ \t]+\S|\||\*\*\S|(?:week|day|step|phase|stage)[ \t]+\d)/i;
const planLines = (text: string): string[] => text.split('\n').filter((line) => PLAN_LINE.test(line)).map((line) => line.trim());

/** Whether the reply writes down the plan that was asked for. `request` comes without the syntax of its mentions. */
export function writesPlan(request: string, reply: string): boolean {
  return (ASKS_TO_WRITE.test(request) || ASKS_TO_PLAN.test(request)) && planLines(reply).length > 1;
}

/** Whether the reply says that something waits for a yes. Not asked of a plan: `withPlanNote` says there what is true. */
export function claimsDraft(request: string, reply: string): boolean {
  return hasApprovalQueuedClaim(reply) && !writesPlan(request, reply);
}

/**
 * What a person who asked for a plan has to know beside `reply`: that no card comes with it, or that `cards` took its place.
 * `written` is the answer Defty wrote. A reply that is something else without cards asks a question, and stays as it is.
 */
export function withPlanNote(request: string, written: string, reply: string, cards: boolean): string {
  if ((!cards && reply !== written) || !writesPlan(request, written)) return reply;
  if (cards) {
    // A reply that was made from the answer holds the plan already.
    const lines = planLines(written), held = new Set(planLines(reply));
    return lines.filter((line) => held.has(line)).length * 2 >= lines.length ? reply : `${reply}\n\n${PLAN_APART_COPY}`;
  }
  if (!hasApprovalQueuedClaim(written)) return reply;
  // A sentence around the steps where Defty says the opposite of itself goes. One that is missed stands below the truth.
  const plan = written.split('\n').map((line) => (PLAN_LINE.test(line) || !hasApprovalQueuedClaim(line) ? line
    : line.split(/(?<=[.!?])(?=\s)/).filter((sentence) => !hasApprovalQueuedClaim(sentence) || !I_PREPARED.test(sentence) || /\bplan\b/i.test(sentence)).join('').trim()))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return `${PLAN_ALONE_COPY}\n\n${plan}`;
}
