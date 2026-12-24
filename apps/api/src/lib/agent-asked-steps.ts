// What a person asked Defty for, step by step, against what Defty proposed.
// A request can hold several changes ("set it to p1, move it to To do, then
// post a summary in #random"). Each change waits on its own card, so a step
// that seems to have none is named in the reply, in the words it was asked in.
//
// Reading a request like this is never complete, and a wrong line is worse
// than none. Only plain orders in a few known shapes are read; anything else,
// and any doubt, gives no step. This reads and compares; it runs nothing.
import { htmlToText } from '@deft/shared/rich-text';

export type ProposedStep = { action: string; params?: unknown };
type TaskName = { id?: string; identifier: string; title: string };
/** One thing a step changes. */
type Facet = 'priority' | 'status' | 'due' | 'assign' | 'label' | 'title' | 'description' | 'create' | 'comment' | 'message'
  | 'reminder' | 'writing' | 'link' | 'delete' | 'record' | 'other';
/** `keys`: the tasks it names, of projects that are known here. `written`: every task key in it, as it was written. */
type Step = { text: string; facets: Facet[]; keys: string[]; written: string[] };

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── What was asked ──

/** Verbs that change something, and verbs whose result is the answer itself. */
const VERBS = 'set|change|update|move|mark|raise|lower|bump|increase|decrease|put|make|edit|extend|postpone|clear|reset|close|finish|complete|resolve|reopen|cancel|assign|reassign|unassign|label|tag|untag'
  + '|comment|add|leave|create|open|write|log|track|delete|remove|archive|link|unlink|rename|post|reply|send|share|announce|message|dm|notify|tell|ping|publish|remind|schedule|book|save|record|capture'
  + '|convert|promote|merge|duplicate|copy|draft|prepare|summari[sz]e|find|list|show|check|give|explain|compare|read|review';
const LEADS = String.raw`(?:(?:please|pls|also|then|and|next|now|finally|lastly|afterwards|after that|first|second|third|kindly|(?:can|could|would|will) you|(?:i|we) (?:want|need|would like) you to|i'd like you to)[\s,]+)*`;
/** A verb that is a noun here ("the priority and label of") starts no step. */
const ORDER = String.raw`(?:${VERBS})\b(?!\s*(?:$|[,.;:!?]|(?:of|and|or|is|are|was)\b))`;
const STARTS = new RegExp(`^${LEADS}(${ORDER})`, 'i');
const CUT = new RegExp(String.raw`(?:\s*[,;]\s*|\s+(?=(?:and|then|also)\b))(?=${LEADS}${ORDER})`, 'gi');
/** With one of these the request holds a condition, a choice or something taken back, so nothing in it is sure. */
const DOUBT = /\b(?:not|never|no|without|except|instead|unless|if|when|whenever|once|until|till|before|after(?! that)|whether|or|only|just|actually|forget|skip|ignore|nothing)\b|n't\b|\bdont\b/i;
/** The greeting, the headers or the end of a text that somebody else wrote. */
const LETTER = /^(?:hi|hello|hey|dear|best|regards|(?:kind|best|warm) (?:regards|wishes)|cheers|sincerely|yours|from:|sent:|subject:|to:|on .+ wrote:)(?!\w)|^(?:thanks|thank you)\b[^\n]*\n\s*\S/im;
const INTRO = /^(?:please\s+)?(?:do\s+)?(?:this|these|the following)?(?:\s+(?:steps|things|changes))?\s*:$/i;
const COURTESY = /^(?:please|thanks|thank you|thx)(?: (?:a lot|so much|very much|defty))?[\s.!,]*$/i;
const BULLET = /^(?:[-*•]|\(?\d{1,2}[.)])\s+/;

const KEY = /(?<![A-Za-z0-9])(?=[0-9]*[A-Z])[A-Z0-9]+-\d+(?![A-Za-z0-9])/gi;
const RUN = new RegExp(String.raw`${KEY.source}(?:\s*(?:,\s*and\b|,|&|and\b)\s*${KEY.source})*`, 'i');
const prefixOf = (key: string) => key.slice(0, key.lastIndexOf('-'));

const STATUS = String.raw`(?:to[\s-]?do|in[\s_-]progress|in[\s_-]review|done|completed?|finished|backlog|cancell?ed|closed)`;
const TO_STATUS = new RegExp(String.raw`(?:\b(?:to|as|and)|,)\s+(?:the\s+)?["“']?${STATUS}\b`, 'i');
/** "Mark it done", "put BCN-17 in progress". */
const HAS_STATUS = new RegExp(String.raw`^(?:mark|put|set|make|move)\s+\S+\s+${STATUS}\b`, 'i');
// What stands in a masked line for the title of a known task, and for quoted words.
const TITLE = '\uE000', QUOTED = '\uE001';
const IT = /\b(?:it|its|this|that|them|these|those)\b/i;
/** The task that was just spoken of. "This summary" is something else. */
const THE_TASK = /\b(?:it|this|that|them|these|those)(?=\s*(?:$|[,.;:!?]|(?:to|as|done|urgent|p[0-3])\b))|\bthe task\b/i;
const WIKI = /\b(?:wiki|knowledge)\b/i;
const PAPER = /\b(?:wiki|knowledge|pages?|documents?|docs?|notes?|(?:spread)?sheets?|canvas)\b/i;
const RECORD = /\b(?:contacts?|deals?|records?|compan(?:y|ies)|leads?|opportunit(?:y|ies)|stage)\b/i;
const PLACE = /#\w|\b(?:in|to|on) the [\w -]{0,40}\b(?:channel|space|chat)\b/i;
const AFTER_PLACE = /(?<=\b(?:in|to|on) (?:#[\w-]+|the [\w -]{0,40}\b(?:channel|space|chat))\s+)(?!(?:and|then|also|please|now|today|tomorrow)\b)\w/i;

/** Quoted words, and the titles of known tasks, say nothing about what to do. Same length, so a cut fits both. */
function masked(text: string, titles: string[], prefixes: Set<string>): string {
  const plain = new RegExp(String.raw`^(?:${STATUS}|p[0-3]|#[\w-]+)$`, 'i');
  let out = text;
  // A title that is itself a word of an order ("Update") would hide the order.
  for (const title of [...titles].sort((a, b) => b.length - a.length)) {
    if (title.length < 3 || plain.test(title) || new RegExp(`^(?:${VERBS})$`, 'i').test(title)) continue;
    out = out.replace(new RegExp(String.raw`(?<![\p{L}\p{N}])${escaped(title)}(?![\p{L}\p{N}])`, 'giu'), (found) => TITLE.repeat(found.length));
  }
  out = out.replace(/"[^"\n]+"|“[^”\n]+”|(?<!\w)'[^'\n]+'(?!\w)/g, (quoted) =>
    plain.test(quoted.slice(1, -1).trim()) || new RegExp(`^.${TITLE}+.$`).test(quoted) ? quoted : QUOTED.repeat(quoted.length));
  // In small letters only the key of a known project is one: "covid-19" is not.
  return out.replace(KEY, (key) => key === key.toUpperCase() || prefixes.has(prefixOf(key).toUpperCase()) ? key.toUpperCase() : key.replace('-', '_'));
}

const FIELDS: Array<[Facet, RegExp]> = [
  ['priority', /\bpriority\b|\bp[0-3]\b/i], ['status', /\bstatus\b/i], ['due', /\bdue\b|\bdeadline\b/i], ['assign', /\bassignee\b/i],
  ['label', /\b(?:label|tag)s?\b/i], ['title', /\b(?:title|name)\b/i], ['description', /\bdescription\b/i],
];

/** What one order changes, and where the words begin that it is to write down, or -1. Null when its shape is not a known one. */
function read(verb: string, clause: string): { facets: Facet[]; content: number } | null {
  const is = (list: string) => list.split(' ').includes(verb.toLowerCase());
  const upTo = (words: RegExp) => { const at = clause.slice(verb.length).search(words); return at < 0 ? -1 : at + verb.length; };
  const said = upTo(/:|\b(?:saying|that|to say|with (?:the )?text)\b/i);
  const step = (facet: Facet | Facet[] | null, content = -1) => ({ facets: facet === null ? [] : [facet].flat(), content });
  const task = clause.includes(TITLE) || clause.search(KEY) >= 0;
  const on = task || THE_TASK.test(clause);

  if (is('remind') && !/^\w+ (?:me|us)\b/i.test(clause)) return step(null, verb.length);
  if (is('remind') || /^(?:set|create|add|make) (?:a |the )?reminder\b/i.test(clause)) return step('reminder', verb.length);
  if (is('comment') || (is('add leave write post put make') && /^\w+ (?:a |the |this )?(?:short |quick )?comment\b/i.test(clause))) return step('comment', said);
  if (is('tell message dm notify ping')) return step(task || /^\w+ (?:me|us)\b/i.test(clause) ? null : 'message', verb.length);
  if (is('post send share announce publish reply put')) {
    if (PLACE.test(clause) && !/\bwith (?:me|us)\b/i.test(clause)) return step('message', said >= 0 ? said : upTo(AFTER_PLACE));
    if (!is('put publish')) return null;
  }
  // A note in a channel can be a message or a document, so the step is not sure, and its words are no steps.
  if (/^\w+ (?:an? |the |this )?(?:\w+ )?(?:note|message)s?\b/i.test(clause) && PLACE.test(clause)) return step(null, said >= 0 ? said : upTo(AFTER_PLACE));
  if (is('assign reassign unassign')) return on && !new RegExp(String.raw`\bto (?:${VERBS})\b`, 'i').test(clause) ? step('assign') : null;
  if (is('label tag untag')) return on ? step('label') : null;
  if (is('close finish complete resolve reopen cancel')) return task || (on && is('close reopen')) ? step('status') : null;
  if (is('link unlink')) return task ? step('link') : null;
  if (is('rename')) return on ? step('title', upTo(/\bto\b/i)) : null;
  if (is('duplicate copy merge convert promote')) return task ? step('other') : null;
  if (is('create add open make log track schedule book') && !(is('add make') && /^\w+ (?:an? |the )?(?:(?:[\w-]+ )?(?:label|tag)|due date|deadline|priority|description)\b/i.test(clause))) {
    // What is made stands before the first "for", "to" or "in": "a plan for this task" is a plan. "Add this to the wiki" names no thing.
    const [, thing = ''] = /^\w+\s+(.*?)(?=\s*(?:$|[:,]|\b(?:for|to|in|on|about|from|with|that|titled|called|named)\b))/i.exec(clause) ?? [];
    const words = upTo(/:|\b(?:to|about|for|titled|called|named|that)\b/i);
    if (/\b(?:tasks?|todos?|tickets?|subtasks?|issues?)\b/i.test(thing) && !thing.includes(TITLE) && thing.search(KEY) < 0 && !/^(?:the|this|that|these|those)\b/i.test(thing)) return step('create', words);
    if (PAPER.test(/^(?:it|this|that|these|those|them)$/i.test(thing) ? clause : thing)) return step('writing', upTo(/:|\b(?:about|titled|called|named|that|saying)\b/i));
    if (RECORD.test(thing)) return step('record', words);
    if (/\b(?:projects?|channels?|spaces?|events?|meetings?|folders?|forms?)\b/i.test(thing)) return step('other', words);
    if (is('schedule book')) return null;
    if (!is('add make')) return step(null, words);
  }
  if (is('save record capture publish')) return PAPER.test(clause) || /\bdecisions?\b/i.test(clause) ? step('writing', said) : null;
  if (is('write draft prepare summarise summarize find list show check give explain compare read review')) return step(null, upTo(/:|\b(?:how|what|which|who|where|why|to|that|about|saying)\b/i));

  // A change of a field. A new title or description goes on to the end; what stands in it is no field.
  const words = /\b(?:title|name|description)\b/i.test(clause) ? upTo(/:|\b(?:to|with|saying)\b/i) : -1;
  // The words of a label are no fields either: "add label p1", "add a due-soon label".
  const head = (words < 0 ? clause : clause.slice(0, words)).replace(/(?:\b(?!and\b)[\w-]{1,40} ){0,4}\b(labels?|tags?)\b(?!\s*(?:,|and\b)).*/i, '$1');
  const facets = FIELDS.filter(([facet, field]) => field.test(head) || (facet === 'status' && on && (TO_STATUS.test(head) || HAS_STATUS.test(head)))).map(([facet]) => facet);
  if (RECORD.test(head) && !task) return facets.length ? null : step('record');
  if (facets.length) return PAPER.test(head) && !task ? null : step(facets, words);
  if (is('delete remove archive')) return task ? step('delete') : null;
  return PAPER.test(head) && !task ? step('writing') : null;
}

/** More than anyone asks for at once; a text pasted into a request can hold any number of orders. */
const MOST_STEPS = 40;
const MOST_TEXT = 6000;

function askedSteps(request: string, tasks: TaskName[], prefixes: Set<string>): Step[] {
  // A quote or a block of code is somebody else's text: an order in it or after it is not sure.
  const lines = htmlToText(request.replace(/<@[^>|]*>/g, '').replace(/<(?=(?:blockquote|pre)\b)/gi, '<p>.</p><'), { blockSeparator: '\n', keepTypeArguments: true }).slice(0, MOST_TEXT)
    .replace(/(^|[^\p{L}\p{N}._%+-])(?:(?:hi|hey|hello)\s+)?@(?:agent|defty|deft)\b[,:]?/giu, '$1').replace(/(?<![\p{L}\p{N}._%+-])@(?=\p{L})/gu, '').replace(/’/g, "'")
    .split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const mask = (line: string) => masked(line, tasks.map((task) => task.title.replace(/\s+/g, ' ').trim()), prefixes);
  const whole = lines.map(mask).join('\n');
  if (DOUBT.test(whole) || LETTER.test(whole)) return [];

  const steps: Step[] = [];
  let ended = false;
  let last: Facet | null = null;
  lines: for (const [index, written] of lines.entries()) {
    const line = written.replace(BULLET, ''), hidden = mask(line);
    if (COURTESY.test(hidden) || (index === 0 && INTRO.test(hidden))) continue;
    for (const sentence of hidden.matchAll(/\S(?:.*?[.;!?](?=\s)|.*$)/g)) {
      if (COURTESY.test(sentence[0])) continue;
      if (!STARTS.test(sentence[0])) { ended = true; continue; }
      // An order after other text: that text, or the order, can be somebody else's.
      if (ended) return [];
      const cuts = [0, ...[...sentence[0].matchAll(CUT)].map((cut) => cut.index), sentence[0].length];
      let verb = '';
      for (let at = 0; at + 1 < cuts.length; at++) {
        const piece = sentence[0].slice(cuts[at], cuts[at + 1]).replace(/^[\s,;]+/, '');
        const found = STARTS.exec(piece);
        if (!found) break;
        verb = found[1]!;
        const begin = sentence.index + cuts[at + 1]! - piece.length + found[0].length - verb.length;
        const clause = hidden.slice(begin, sentence.index + cuts[at + 1]!);
        const what = read(verb, clause);
        if (!what) { last = 'other'; continue; }
        // Words that are not in quotes have no sure end, so the rest of the request can belong to them.
        const open = what.content >= 0 && !new RegExp(String.raw`^[\s:]*(?:\w+\s+)?${QUOTED}`).test(clause.slice(what.content));
        const more = open && at + 2 < cuts.length;
        const about = last;
        last = what.facets[0] ?? last;
        // "BCN-17 to To do and BCN-18 to Done": the verb goes for both.
        const pairs = open ? [clause] : clause.split(new RegExp(String.raw`(?<=\sto\s.{1,60}?)(?<!-\d{1,9})(?:,?\s+and|,)\s+(?=${RUN.source}\s+to\s)`, 'i'));
        for (const pair of pairs) {
          const from = begin + clause.indexOf(pair), first = pair === pairs[0];
          const text = line.slice(from, from + pair.length).replace(/[\s,;:.!?]+$/, '');
          const facets = pairs.length === 1 ? what.facets : read(verb, first ? pair : `${verb} ${pair}`)?.facets ?? [];
          // The keys that stand together: "BCN-1, BCN-2 and BCN-3".
          const written = (facets.includes('link') ? pair : RUN.exec(pair)?.[0])?.match(KEY) ?? [];
          const titled = pair.includes(TITLE) ? tasks.filter((task) => text.toLowerCase().includes(task.title.toLowerCase())) : [];
          const keys = written.length ? written.filter((key) => prefixes.has(prefixOf(key))) : titled.length === 1 ? [titled[0]!.identifier.toUpperCase()] : [];
          // After a record or a page, "it" and "the title" are no longer a task's.
          const lost = about === 'record' || (about === 'writing' && (IT.test(pair) || facets.some((facet) => ['title', 'description', 'label'].includes(facet))));
          // "Close it and mark it as done" is one step. "Update the canvas and add this to the wiki" is not.
          const again = facets.length === 1 && facets[0] === about && (about === 'writing' && WIKI.test(pair) && !WIKI.test(steps.at(-1)?.text ?? '') ? /\b(?:it|them|that)\b/i : IT).test(pair);
          if (!facets.length || again || (lost && !written.length && !titled.length && FIELDS.some(([facet]) => facets.includes(facet)))) continue;
          steps.push({ text: `${first ? '' : `${verb} `}${text}${more ? '…' : ''}`, facets, keys: [...new Set(keys)], written });
          if (steps.length >= MOST_STEPS) return steps;
        }
        // Only the next item of a list is surely not a part of them.
        if (open) {
          if (!BULLET.test(written) || /:\s*$/.test(hidden)) return steps;
          continue lines;
        }
      }
    }
  }
  return steps;
}

// ── What was proposed ──

/** `facets`: how often each can still answer for a step. `any`: what it changes is not known here, or it is an App's own. */
type Offer = { facets: Map<Facet, number>; keys: string[] | null; any?: 'record' | 'tool'; paper?: RegExp; values: unknown[]; used: boolean };

const BY_NAME: Record<string, Facet> = {
  update_task_status: 'status', close_task: 'status', reopen_task: 'status', set_priority: 'priority', assign_task: 'assign', set_due_date: 'due', add_label: 'label',
  comment_on_task: 'comment', add_task_comment: 'comment', comment_on_document: 'comment', create_task: 'create', task_create: 'create', workspace_plan_import: 'create', create_github_issue: 'create',
  add_dependency: 'link', remove_dependency: 'link', link_decision_to_tasks: 'link', module_record_task_link: 'link', module_record_task_unlink: 'link',
  post_message: 'message', message_post: 'message', send_message: 'message', post_thread_reply: 'message', document_send: 'message', create_reminder: 'reminder',
  add_knowledge: 'writing', wiki_write: 'writing', wiki_create: 'writing', wiki_update: 'writing', memory_update: 'writing', create_note: 'writing', note_to_wiki: 'writing', create_document: 'writing',
  edit_document: 'writing', write_sheet_cells: 'writing', write_canvas: 'writing', mark_decision_implemented: 'writing',
};
/** How a step speaks of the text that a card writes. */
const BY_PAPER: Array<[action: RegExp, words: RegExp]> = [
  [/^edit_document$/, /^(?!create\b(?!.*\b(?:in|to|on)\b)).*(?:\b(?:documents?|docs?|notes?|canvas)\b|(?<!\b(?:wiki|knowledge) )\bpages?\b)/i],
  [/^write_canvas$/, /\bcanvas\b|\b(?:the|this|that) (?:page|doc|document)\b/i], [/^write_sheet_cells$/, /\b(?:spread)?sheets?\b|\b(?:the|this|that) (?:page|doc|document)\b/i],
  [/^create_note$/, /^(?!update|change|edit).*\bnotes?\b/i], [/^create_document$/, /^(?!update|change|edit).*\b(?:documents?|docs?|pages?)\b/i],
  [/wiki|knowledge|^memory_update$/, WIKI],
];
const BY_FIELD: Array<[RegExp, Facet]> = [
  [/^(?:new_)?status$/, 'status'], [/^priority$/, 'priority'], [/^assignee/, 'assign'], [/^due_date$/, 'due'], [/label/, 'label'], [/^title$/, 'title'],
  [/^description$/, 'description'], [/^comment$/, 'comment'],
];

function offerOf({ action, params }: ProposedStep, tasks: TaskName[]): Offer {
  const given = isRecord(params) ? params : {};
  const several = [given.task_identifiers, given.task_ids].find(Array.isArray) ?? [];
  const keysOf = (refs: unknown[]) => refs.filter((ref): ref is string => typeof ref === 'string' && ref !== '')
    .map((ref) => tasks.find((task) => task.id === ref || task.identifier.toUpperCase() === ref.toUpperCase())?.identifier.toUpperCase()
      ?? (ref.match(KEY)?.[0] === ref ? ref.toUpperCase() : null));
  const one = keysOf([given.resolved_task_id, given.task_identifier, given.task_id, ...(/_task$/.test(action) ? [given.id] : [])]);
  const each = keysOf([given.source_task_identifier, given.target_task_identifier, ...several]);
  const keys = [...one, ...each].filter((key): key is string => key !== null);
  const offer: Offer = {
    facets: new Map(), values: Object.values(given), used: false, paper: BY_PAPER.find(([name]) => name.test(action))?.[1],
    // A task known only by its id could be any of them.
    keys: keys.length === 0 || each.includes(null) ? null : keys,
  };
  const own = BY_NAME[action];
  const times = Math.max(1, several.length);
  // One change of a document can hold everything that is asked for its text.
  if (own) offer.facets.set(own, ['edit_document', 'write_sheet_cells', 'write_canvas'].includes(action) ? Infinity : times);
  if (['create_task', 'task_create', 'task_update', 'update_task', 'bulk_update_tasks'].includes(action)) {
    const fields = { ...given, ...(isRecord(given.patch) ? given.patch : {}), ...(isRecord(given.updates) ? given.updates : {}) };
    for (const [field, value] of Object.entries(fields)) {
      const facet = value === undefined ? undefined : BY_FIELD.find(([name]) => name.test(field))?.[1];
      if (facet) offer.facets.set(facet, times);
    }
    if (Array.isArray(given.subtasks) && given.subtasks.some((task) => isRecord(task) && task.assignee_name)) offer.facets.set('assign', times);
  } else if (/^delete_|^remove_member$/.test(action)) offer.facets.set('delete', 1);
  else if (!own) offer.any = /^module_record_/.test(action) ? 'record' : 'tool';
  return offer;
}

/** How well an offer answers for one thing a step asks: 0 is not at all. */
function fits(offer: Offer, step: Step, facet: Facet, key: string | null): number {
  if (offer.any === 'record') return !offer.used && facet === 'record' ? 4 : 0;
  // A Deft task is changed by Deft's own tools. Another service can have keys of the same kind.
  if (offer.any) return !offer.used && !step.keys.length && step.written.every((one) => offer.values.includes(one)) ? 1 : 0;
  if (key && offer.keys && !offer.keys.includes(key)) return 0;
  // What a step without a known kind means can be any action that answers for nothing else.
  if (facet === 'other' || facet === 'record') return offer.used ? 0 : 0.5;
  if ((offer.facets.get(facet) ?? 0) <= 0) return 0;
  // A link is one step for all the tasks it names, and its card can name one of them.
  if (facet === 'link' && offer.keys && step.keys.length) return step.keys.filter((one) => offer.keys!.includes(one)).length;
  // What a new task is given is no change of a task that is there. A card for one text answers for all that is said of that text, or else for one step.
  if (facet !== 'create' && offer.facets.has('create') && step.written.length + step.keys.length) return 0;
  if (facet === 'writing' && offer.paper) return offer.paper.test(step.text) ? 3 : offer.used ? 0 : 1;
  return key ? (offer.keys ? 4 : 3) : 2;
}

function take(offer: Offer, facet: Facet) {
  // The fields of a new task are not the making of it.
  if (!offer.facets.has('create') || facet === 'create' || facet === 'other' || facet === 'record') offer.used = true;
  if (facet === 'other' || facet === 'record') offer.facets.clear();
  else offer.facets.set(facet, (offer.facets.get(facet) ?? 1) - 1);
}

const FACET_NAMES: Partial<Record<Facet, string>> = { due: 'the due date', assign: 'the assignee' };
const said = (facet: Facet) => FACET_NAMES[facet] ?? `the ${facet}`;

/** `refused`: writes that were turned down, so they surely have no card. `missed`: steps that were only read in the request. */
export type StepsLeftOut = { refused: string[]; missed: string[] };

/**
 * The steps of `request` that none of `proposed` answers for, in the words of
 * the request. `proposed` also holds what was done at once. `refused` names the
 * writes that were turned down before they could be proposed: one that no step
 * here speaks of is said by its own name.
 */
export function stepsLeftOut(request: string, proposed: ProposedStep[], tasks: TaskName[] = [], refused: string[] = []): StepsLeftOut {
  const each = proposed.flatMap((step): ProposedStep[] => {
    if (step.action !== 'create_plan') return [step];
    const planned = isRecord(step.params) && Array.isArray(step.params.steps) ? step.params.steps : [];
    return planned.flatMap((one) => isRecord(one) && typeof one.tool === 'string' ? [{ action: one.tool, params: one.params }] : []);
  });
  const offers = each.map((step) => offerOf(step, tasks));
  const covered = new Set(offers.flatMap((offer) => [...offer.facets.keys()]));
  const prefixes = new Set([...tasks.map((task) => task.identifier.toUpperCase()), ...offers.flatMap((offer) => offer.keys ?? [])].map(prefixOf));
  const steps = askedSteps(request, tasks, prefixes);
  let wanted = steps.flatMap((step) => step.facets.flatMap((facet) =>
    (step.keys.length && facet !== 'link' ? step.keys : [null]).map((key) => ({ step, facet, key }))));
  // The surest matches first, so a step does not take what belongs to another.
  while (wanted.length) {
    let best: { score: number; want: (typeof wanted)[number]; offer: Offer } | null = null;
    for (const want of wanted) for (const offer of offers) {
      const fit = fits(offer, want.step, want.facet, want.key);
      // Of two steps of a kind, a card belongs to the one that says its title or its channel.
      const score = fit && fit + (offer.values.some((value) => typeof value === 'string' && value.length > 2 && want.step.text.toLowerCase().includes(value.toLowerCase())) ? 0.25 : 0);
      if (score > (best?.score ?? 0)) best = { score, want, offer };
    }
    if (!best) break;
    take(best.offer, best.want.facet);
    const done = best.want;
    wanted = wanted.filter((want) => want !== done);
  }
  const open = steps.flatMap((step) => {
    const missing = wanted.filter((want) => want.step === step);
    if (!missing.length) return [];
    const facets = [...new Set(missing.map((want) => want.facet))], keys = [...new Set(missing.flatMap((want) => want.key ?? []))];
    const only = missing.length === step.facets.length * Math.max(1, step.keys.length) ? []
      : [...(facets.length < step.facets.length ? facets.map(said) : []), ...(keys.length < step.keys.length ? keys : [])];
    return [{ facets, text: only.length ? `${step.text} (only ${only.join(', ')})` : step.text }];
  });
  const names = new Set(each.map((step) => step.action));
  const sure = [...new Set(refused)].flatMap((action) => {
    const facet = BY_NAME[action], asked = open.filter((step) => facet && step.facets.includes(facet));
    // Tried again and then proposed, or one of several steps that are named below.
    if (asked.length === 1) return [asked[0]!.text];
    return asked.length || names.has(action) || (facet && covered.has(facet)) ? [] : [action.split('__').pop()!.replaceAll('_', ' ')];
  });
  const missed = open.map((step) => step.text).filter((text) => !sure.includes(text));
  return { refused: [...new Set(sure)], missed: [...new Set(missed)] };
}

// ── What the reply says ──

const NOTE = /(?:^|\n\n)(?=(?:(?:This step is|These steps are) not on a card yet|I may have missed (?:this|these)):\n- )/;
const LINE = 160;
const LINES = 10;

function listed(steps: string[]): string {
  const lines = steps.slice(0, LINES).map((step) => `- ${(step.length > LINE ? `${step.slice(0, LINE - 1).trimEnd()}…` : step).replace(/[\\`*_~[\]<>]/g, '\\$&')}`);
  if (steps.length > LINES) lines.push(`- and ${steps.length - LINES} more`);
  return lines.join('\n');
}

/** The end of a reply that names the steps without a card, and how to go on. Empty when there are none. */
export function stepsNote({ refused, missed }: StepsLeftOut): string {
  return [
    refused.length === 1 ? `This step is not on a card yet:\n${listed(refused)}\n\nAsk me for it again on its own.` : '',
    refused.length > 1 ? `These steps are not on a card yet:\n${listed(refused)}\n\nAsk me for them again, one at a time.` : '',
    missed.length === 1 ? `I may have missed this:\n${listed(missed)}\n\nIf there is no card for it, ask me for it again on its own.` : '',
    missed.length > 1 ? `I may have missed these:\n${listed(missed)}\n\nIf there is no card for one of them, ask me for it again on its own.` : '',
  ].filter(Boolean).join('\n\n');
}

/** A reply, and the note at its end. What rewrites a reply leaves the note as it is. */
export function splitStepsNote(content: string): [body: string, note: string] {
  const at = NOTE.exec(content);
  return at ? [content.slice(0, at.index), content.slice(at.index + at[0].length)] : [content, ''];
}

export const withStepsNote = (body: string, note: string): string => note ? [body, note].filter(Boolean).join('\n\n') : body;
