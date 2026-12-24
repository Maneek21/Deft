// What a person asked Defty for, step by step, against what Defty proposed.
// A request can hold several changes ("set it to p1, move it to To do, then
// post a summary in #random"). Each change waits on its own card, so a step
// without one is named in the reply, in the words it was asked in.
//
// Only plain orders are read: a clause that starts with a verb that changes
// something. What a message or a task is to say is not an order. This reads
// and compares; it proposes nothing and runs nothing.
import { htmlToText } from '@deft/shared/rich-text';

export type ProposedStep = { action: string; params?: unknown };
type TaskName = { id?: string; identifier: string; title: string };
/** One thing a step changes. */
type Facet = 'priority' | 'status' | 'due' | 'assign' | 'label' | 'title' | 'description' | 'create' | 'comment' | 'message'
  | 'reminder' | 'writing' | 'link' | 'delete' | 'record' | 'other';
type Step = { text: string; facets: Facet[]; keys: string[]; words: string };

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

// ── What was asked ──

const VERBS = 'set|change|update|move|mark|raise|lower|bump|increase|decrease|put|make|edit|extend|postpone|delay|close|finish|complete|resolve|reopen|cancel|assign|reassign|unassign|label|tag|untag'
  + '|comment|add|leave|create|open|write|log|track|draft|prepare|delete|remove|archive|link|unlink|connect|block|unblock|rename|post|send|share|announce|message|dm|notify|tell|ping|publish'
  + '|remind|schedule|book|invite|save|record|capture|convert|promote|merge|duplicate|copy|import|upload';
const LEADS = String.raw`(?:(?:please|pls|also|then|and|next|now|finally|lastly|afterwards|after that|first|second|third|kindly|just|(?:can|could|would|will) you|(?:i|we) (?:want|need|would like) you to|i'd like you to)[\s,]+)*`;
/** A verb that is a noun here ("the priority and label of") starts no step. */
const ORDER = String.raw`(?:${VERBS})\b(?!\s*(?:$|[,.;:!?]|(?:of|and|or|is|are|was)\b))`;
const STARTS = new RegExp(`^${LEADS}(${ORDER})`, 'i');
const NO = String.raw`(?:do not|don't|dont|never|no need to|without)\b`;
const CUT = new RegExp(String.raw`(?:(?<=[.;!?])\s+)|(?:\s*[,:]\s*|\s+)(?:but\s+)?(?=${LEADS}(?:${ORDER}|${NO}))(?:(?<=[,:]\s*)|(?=(?:and|then|also|but|${NO})\b)|(?<=\bbut\s+))`, 'gi');
/** After the words of a message, a task or a reminder began, only these go on with the request. */
const GOES_ON = new RegExp(String.raw`(?:[.;!?,]\s*|\s+)(?=(?:(?:and\s+)?(?:then|also|finally|after that|afterwards)[\s,]+${LEADS}${ORDER}|(?:and\s+)?(?:assign|set|mark|move|label|tag)\s+(?:it|this|that|the (?:task|priority|due|status))\b|(?:and\s+)?(?:post|send|share|announce)\b[^.;!?\n]*(?:#\w|\b(?:channel|space|chat)\b)|(?:and\s+)?${ORDER}\s+[A-Z][A-Z0-9]{1,9}-\d))`, 'gi');
const LINE_GOES_ON = /^(?:and\s+)?(?:then|also|finally|after that|afterwards)\b/i;
const KEY = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;

const STATUS_WORDS = String.raw`(?:to[\s-]?do|todo|in[\s_-]progress|in[\s_-]review|review|done|completed?|finished|backlog|cancell?ed|closed)`;
const hidden = (words: string) => words.replace(/[^\s]/g, 'x');

/** Quoted words and the titles of known tasks say nothing about what to do. Same length, so a cut fits both. */
function masked(text: string, titles: string[]): string {
  const plain = new RegExp(String.raw`^(?:${STATUS_WORDS}|p[0-3]|#[\w-]+)$`, 'i');
  let out = text.replace(/"[^"\n]+"|“[^”\n]+”|(?<![\w])'[^'\n]+'(?!\w)/g, (quoted) => plain.test(quoted.slice(1, -1).trim()) ? quoted : hidden(quoted));
  for (const title of titles) {
    if (title.trim().length < 3) continue;
    out = out.replace(new RegExp(title.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), hidden);
  }
  return out;
}

/** Where the words of the thing being made begin, or -1. */
function contentStart(verb: string, clause: string, facets: Facet[]): number {
  if (facets.includes('message') || facets.includes('comment')) return clause.search(/:|\b(?:saying|that says|with (?:the )?text|to say|that)\b/i);
  if (facets.includes('create') || facets.includes('reminder')) {
    const at = clause.slice(verb.length).search(/:|\b(?:to|about|for|titled|called|named|that)\b/i);
    return at < 0 ? -1 : at + verb.length;
  }
  return facets.includes('writing') ? clause.search(/:/) : -1;
}

/** The parts of `text` between the cuts, as [start, end]. */
function parts(text: string, at: RegExp): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let start = 0;
  for (const match of text.matchAll(at)) {
    if (match.index > start) out.push([start, match.index]);
    start = match.index + match[0].length;
  }
  if (start < text.length) out.push([start, text.length]);
  return out;
}

function facetsOf(verb: string, clause: string): Facet[] {
  const has = (words: RegExp) => words.test(clause);
  const v = verb.toLowerCase();
  const is = (list: string) => list.split(' ').includes(v);
  const changed = (): Facet[] => [
    ...(has(/\bpriority\b|\bp[0-3]\b/i) ? ['priority' as const] : []),
    ...(has(/\bstatus\b/i) || has(new RegExp(String.raw`\b(?:to|as|into|in)\s+(?:the\s+)?["“']?${STATUS_WORDS}\b`, 'i')) || has(/\b(?:done|todo|in[\s_-]progress|in[\s_-]review)["”']?\s*$/i) ? ['status' as const] : []),
    ...(has(/\bdue\b|\bdeadline\b/i) ? ['due' as const] : []),
    ...(has(/\bassign(?:ee|ed)?\b|\bowner\b/i) ? ['assign' as const] : []),
    ...(has(/\b(?:label|tag)s?\b/i) ? ['label' as const] : []),
    ...(has(/\b(?:title|name)\b/i) ? ['title' as const] : []),
    ...(has(/\bdescription\b/i) ? ['description' as const] : []),
  ];
  const paper = /\b(?:wiki|knowledge|pages?|documents?|docs?|notes?|(?:spread)?sheets?|canvas)\b/i;
  if (is('remind') || has(/\breminders?\b/i)) return ['reminder'];
  if (is('comment') || (is('add leave write post put make') && has(/\bcomments?\b/i))) return ['comment'];
  if (is('message dm notify tell ping post send share announce')) {
    // "Tell me", "send us": that is the answer itself. "Share" alone names no place.
    if (/^\w+\s+(?:me|us)\b/i.test(clause) || has(/\bwith (?:me|us)\b/i)) return [];
    return is('share') && !has(/#|\b(?:in|to|with)\b/i) ? [] : ['message'];
  }
  if (is('assign reassign unassign')) return [...new Set<Facet>(['assign', ...changed()])];
  if (is('label tag untag')) return ['label'];
  if (is('close finish complete resolve reopen')) return ['status'];
  if (is('cancel')) return has(/\b(?:meeting|event|call)\b/i) ? ['other'] : ['status'];
  if (is('link unlink connect block unblock') || has(/\bdependenc(?:y|ies)\b/i)) return ['link'];
  if (is('rename')) return ['title'];
  if (is('delete remove archive')) {
    if (has(/\b(?:label|tag)s?\b/i)) return ['label'];
    if (has(/\b(?:assignee|owner)\b/i)) return ['assign'];
    return has(/\bdue\b|\bdeadline\b/i) ? ['due'] : ['delete'];
  }
  if (is('save record capture publish')) return ['writing'];
  if (is('schedule book invite convert promote merge duplicate copy import upload')) return ['other'];
  if (is('create add open make write log track draft prepare')) {
    if (is('add') && has(/\b(?:label|tag)s?\b/i)) return ['label'];
    // What is made stands before the first "for", "to" or "in": "a plan for this task" is a plan. "Add this to the wiki" names no thing.
    const [, thing = ''] = /^\w+\s+(.*?)(?=\s*(?:$|[:,]|\b(?:for|to|in|on|about|from|with|that|titled|called|named)\b))/i.exec(clause) ?? [];
    const made = /^(?:|it|this|that|these|those|them)$/i.test(thing) ? clause : thing;
    if (/\b(?:tasks?|todos?|tickets?|subtasks?|issues?)\b/i.test(made) && !/^(?:the|this|that|these|those)\b/i.test(made) && made !== clause) return ['create'];
    if (paper.test(made) || /\b(?:decisions?|facts?|resources?)\b/i.test(made)) return ['writing'];
    if (/\b(?:contacts?|deals?|records?|compan(?:y|ies)|leads?)\b/i.test(made)) return ['record'];
    // A message that is only written is the answer itself, or what a later step posts.
    if (/#\w/.test(clause) || (/\b(?:message|announcement|post)\b/i.test(made) && !is('write draft prepare'))) return ['message'];
    if (/\b(?:projects?|channels?|spaces?|events?|meetings?|folders?|forms?)\b/i.test(made)) return ['other'];
    const facets = changed();
    // "Create a plan", "write a summary", "make a checklist": that is the answer itself.
    return is('make') && facets.length ? facets : is('add') ? (facets.length ? facets : /\bto\b/i.test(clause) ? ['other'] : []) : [];
  }
  if (is('put') && (has(/#\w/) || has(/\b(?:message|announcement)\b/i))) return ['message'];
  if (paper.test(clause)) return ['writing'];
  if (has(/\b(?:contacts?|deals?|records?|compan(?:y|ies)|leads?|opportunit(?:y|ies)|stage)\b/i)) return ['record'];
  const facets = changed();
  if (facets.length) return facets;
  return is('extend postpone delay') ? ['due'] : ['other'];
}

const TASK_FACETS: ReadonlySet<Facet> = new Set(['priority', 'status', 'due', 'assign', 'label', 'title', 'description', 'delete']);

/** More than anyone asks for at once; a text pasted into a request can hold any number of orders. */
const MOST_STEPS = 40;
const MOST_TEXT = 6000;

function askedSteps(request: string, titles: string[]): Step[] {
  const steps: Step[] = [];
  let inside = false;
  const lines = htmlToText(request.replace(/<@[^>|]*>/g, ''), { blockSeparator: '\n', keepTypeArguments: true }).slice(0, MOST_TEXT)
    .replace(/(^|[^\p{L}\p{N}_])@(?:agent|defty|deft)\b[,:]?/giu, '$1').replace(/@(?=\p{L})/gu, '').replace(/’/g, "'").split('\n');
  for (const written of lines) {
    if (steps.length >= MOST_STEPS) break;
    const line = written.replace(/\s+/g, ' ').trim().replace(/^(?:[-*•]|\(?\d{1,2}[.)])\s+/, '');
    if (!line || (inside && !LINE_GOES_ON.test(line))) continue;
    inside = false;
    const mask = masked(line, titles);
    // A piece whose content began goes to the end of its line, or to where the request goes on.
    const queue: Array<[number, number]> = [[0, line.length]];
    while (queue.length && steps.length < MOST_STEPS) {
      const [from, to] = queue.shift()!;
      const pieces = parts(mask.slice(from, to), CUT);
      for (const [start, end] of pieces) {
        const piece = mask.slice(from + start, from + end);
        const found = STARTS.exec(piece);
        if (!found) continue;
        const skip = found[0].length - found[1]!.length;
        const clause = piece.slice(skip);
        const facets = facetsOf(found[1]!, clause);
        const begin = from + start + skip;
        const inner = contentStart(found[1]!, mask.slice(begin, to), facets);
        const own = inner >= 0 && inner <= clause.length;
        let stop = from + end;
        if (own) {
          const rest = parts(mask.slice(begin + inner, to), GOES_ON);
          stop = rest.length > 1 ? begin + inner + rest[0]![1] : to;
          if (rest.length > 1) queue.push([begin + inner + rest[1]![0], to]);
          else inside = /:\s*$/.test(mask);
        }
        if (facets.length) {
          const text = line.slice(begin, stop).replace(/[\s,;:.!?]+$/, '');
          const keyed = facets.some((facet) => TASK_FACETS.has(facet)) || facets.includes('comment');
          // The keys that stand together: "BCN-1, BCN-2 and BCN-3".
          const run = keyed ? new RegExp(String.raw`${KEY.source}(?:\s*(?:,|&|and|,\s*and)\s*${KEY.source})*`).exec(line.slice(begin, stop))?.[0] ?? '' : '';
          steps.push({ text, facets, keys: [...new Set(run.match(KEY) ?? [])], words: text.toLowerCase() });
        }
        if (own) break;
      }
    }
  }
  return steps;
}

// ── What was proposed ──

/** `facets`: how often each can still answer for a step. `any`: what it changes is not known here, or it is an App's own. */
type Offer = { facets: Map<Facet, number>; keys: string[] | null; titles: string[]; any?: 'record' | 'tool'; used?: true };

const BY_NAME: Record<string, Facet> = {
  update_task_status: 'status', close_task: 'status', reopen_task: 'status', set_priority: 'priority', assign_task: 'assign', set_due_date: 'due', add_label: 'label',
  comment_on_task: 'comment', add_task_comment: 'comment', comment_on_document: 'comment', create_task: 'create', task_create: 'create', workspace_plan_import: 'create', create_github_issue: 'create',
  add_dependency: 'link', remove_dependency: 'link', link_decision_to_tasks: 'link', module_record_task_link: 'link', module_record_task_unlink: 'link',
  post_message: 'message', message_post: 'message', send_message: 'message', post_thread_reply: 'message', document_send: 'message', create_reminder: 'reminder',
  add_knowledge: 'writing', wiki_write: 'writing', wiki_create: 'writing', wiki_update: 'writing', create_note: 'writing', note_to_wiki: 'writing', create_document: 'writing',
  edit_document: 'writing', write_sheet_cells: 'writing', mark_decision_implemented: 'writing',
};
const BY_FIELD: Array<[RegExp, Facet]> = [
  [/^(?:new_)?status$/, 'status'], [/^priority$/, 'priority'], [/^assignee/, 'assign'], [/^due_date$/, 'due'], [/label/, 'label'], [/^title$/, 'title'],
  [/^description$/, 'description'], [/^comment$/, 'comment'],
];

function offerOf({ action, params }: ProposedStep, tasks: TaskName[]): Offer {
  const given = isRecord(params) ? params : {};
  const refs = [given.resolved_task_id, given.task_identifier, given.task_id, ...(Array.isArray(given.task_identifiers) ? given.task_identifiers : [])]
    .filter((ref): ref is string => typeof ref === 'string' && ref !== '');
  const known = refs.map((ref) => tasks.find((task) => task.id === ref || task.identifier.toUpperCase() === ref.toUpperCase()));
  const keys = refs.map((ref, index) => known[index]?.identifier ?? (/^[A-Z][A-Z0-9]*-\d+$/i.test(ref) ? ref.toUpperCase() : null));
  const offer: Offer = {
    facets: new Map(), titles: known.flatMap((task) => task ? [task.title.toLowerCase()] : []),
    // A task known only by its id could be any of them.
    keys: keys.length === 0 || (keys.includes(null) && !keys.some(Boolean)) ? null : keys.filter((key): key is string => key !== null),
  };
  const own = BY_NAME[action];
  const times = Array.isArray(given.task_identifiers) ? Math.max(1, given.task_identifiers.length) : 1;
  if (own) offer.facets.set(own, times);
  // One change of a document holds everything asked for its text: "remove the old dates", "change the title".
  if (own === 'writing') for (const facet of ['delete', 'title', 'description', 'other'] as const) offer.facets.set(facet, Infinity);
  if (['create_task', 'task_create', 'task_update', 'update_task', 'bulk_update_tasks'].includes(action)) {
    const fields = { ...given, ...(isRecord(given.patch) ? given.patch : {}), ...(isRecord(given.updates) ? given.updates : {}) };
    for (const [field, value] of Object.entries(fields)) {
      const facet = value === undefined ? undefined : BY_FIELD.find(([name]) => name.test(field))?.[1];
      if (facet) offer.facets.set(facet, times);
    }
    if (Array.isArray(given.subtasks) && given.subtasks.some((task) => isRecord(task) && task.assignee_name)) offer.facets.set('assign', times);
  } else if (/^delete_|^remove_member$/.test(action)) offer.facets.set('delete', 1);
  else if (/^module_record_/.test(action) && !own) offer.any = 'record';
  else if (!own) offer.any = 'tool';
  return offer;
}

/** How well an offer answers for one thing a step asks: 0 is not at all. */
function fits(offer: Offer, step: Step, facet: Facet, key: string | null): number {
  if (offer.any === 'record') return ['message', 'comment', 'reminder', 'writing'].includes(facet) || step.keys.length || /\btasks?\b/.test(step.words) ? 0 : 1;
  if (offer.any === 'tool') return (offer.facets.get('other') ?? 1) > 0 ? 1 : 0;
  // What a step without a known kind means can only be told from an action nothing else speaks of.
  const left = facet === 'other' && offer.facets.get('other') !== Infinity ? (offer.used ? 0 : 1) : offer.facets.get(facet) ?? 0;
  if (left <= 0 || (left === Infinity && (key || /\btasks?\b/.test(step.words))) || (key && offer.keys && !offer.keys.includes(key))) return 0;
  return key && offer.keys?.includes(key) ? 4 : offer.titles.some((title) => step.words.includes(title)) ? 3 : 2;
}

function take(offer: Offer, facet: Facet) {
  offer.used = true;
  if (offer.any === 'record') return;
  const used = offer.any === 'tool' ? 'other' : facet;
  offer.facets.set(used, (offer.facets.get(used) ?? 1) - 1);
}

const FACET_NAMES: Partial<Record<Facet, string>> = { due: 'the due date', assign: 'the assignee' };
const said = (facet: Facet) => FACET_NAMES[facet] ?? `the ${facet}`;

/**
 * The steps of `request` that none of `proposed` answers for, in the words of
 * the request. `proposed` also holds what was done at once. `refused` names the
 * writes that were turned down before they could be proposed: one that no step
 * here speaks of is said by its own name.
 */
export function stepsLeftOut(request: string, proposed: ProposedStep[], tasks: TaskName[] = [], refused: string[] = []): string[] {
  const each = proposed.flatMap((step): ProposedStep[] => {
    const planned = step.action === 'create_plan' && isRecord(step.params) && Array.isArray(step.params.steps) ? step.params.steps : null;
    return planned ? planned.flatMap((one) => isRecord(one) && typeof one.tool === 'string' ? [{ action: one.tool, params: one.params }] : []) : step.action === 'create_plan' ? [] : [step];
  });
  const offers = each.map((step) => offerOf(step, tasks));
  const steps = askedSteps(request, tasks.map((task) => task.title));
  let wanted = steps.flatMap((step) => step.facets.flatMap((facet) =>
    (step.keys.length ? step.keys : [null]).map((key) => ({ step, facet, key }))));
  // The surest matches first, so a step does not take what belongs to another.
  while (wanted.length) {
    let best: { score: number; want: (typeof wanted)[number]; offer: Offer } | null = null;
    for (const want of wanted) for (const offer of offers) {
      const score = fits(offer, want.step, want.facet, want.key) - (want.facet === 'other' ? 1.5 : 0);
      if (score > 0 && (!best || score > best.score)) best = { score, want, offer };
    }
    if (!best) break;
    take(best.offer, best.want.facet);
    const done = best.want;
    wanted = wanted.filter((want) => want !== done);
  }
  const lines = steps.flatMap((step) => {
    const missing = wanted.filter((want) => want.step === step);
    if (!missing.length) return [];
    if (missing.length === step.facets.length * Math.max(1, step.keys.length)) return [step.text];
    const facets = [...new Set(missing.map((want) => want.facet))], keys = [...new Set(missing.flatMap((want) => want.key ?? []))];
    const only = [...(facets.length < step.facets.length ? facets.map(said) : []), ...(keys.length < step.keys.length ? keys : [])];
    return [only.length ? `${step.text} (only ${only.join(', ')})` : step.text];
  });
  const open = new Set(wanted.map((want) => want.facet));
  const names = new Set(each.map((step) => step.action));
  for (const action of new Set(refused)) {
    if (!names.has(action) && !open.has(BY_NAME[action] ?? 'other')) lines.push(action.replaceAll('_', ' '));
  }
  return [...new Set(lines)];
}

// ── What the reply says ──

const NOTE = /(?:^|\n\n)(?=(?:This step is|These steps are) not on a card yet:\n- )/;
const LINE = 160;
const LINES = 10;

/** The end of a reply that names the steps without a card, and how to go on. Empty when there are none. */
export function stepsNote(steps: string[]): string {
  if (!steps.length) return '';
  const lines = steps.slice(0, LINES).map((step) => `- ${(step.length > LINE ? `${step.slice(0, LINE - 1).trimEnd()}…` : step).replace(/[\\`*_[\]<>]/g, '\\$&')}`);
  if (steps.length > LINES) lines.push(`- and ${steps.length - LINES} more`);
  return steps.length === 1
    ? `This step is not on a card yet:\n${lines.join('\n')}\n\nAsk me for it again on its own.`
    : `These steps are not on a card yet:\n${lines.join('\n')}\n\nAsk me for them again, one at a time.`;
}

/** A reply, and the note at its end. What rewrites a reply leaves the note as it is. */
export function splitStepsNote(content: string): [body: string, note: string] {
  const at = NOTE.exec(content);
  return at ? [content.slice(0, at.index), content.slice(at.index + at[0].length)] : [content, ''];
}

export const withStepsNote = (body: string, note: string): string => note ? [body, note].filter(Boolean).join('\n\n') : body;
