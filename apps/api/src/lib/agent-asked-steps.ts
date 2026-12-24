// What a person asked Defty for ("set it to p1, then post a summary in #random"), step by step,
// against what Defty proposed. Each change waits on its own card, so a step that seems to have none
// is named in the reply, in the words it was asked in. A wrong line is worse than none: only a few
// plain orders are read, any other is passed over, and any card that is not surely about something
// else answers for a step. This runs nothing.
import { htmlToText } from '@deft/shared/rich-text';

export type ProposedStep = { action: string; params?: unknown };
type TaskName = { id?: string; identifier: string; title: string };
type Kind = 'priority' | 'status' | 'due' | 'assign' | 'delete' | 'comment' | 'message' | 'create';
/** `keys`: the tasks it names, or the room it posts in. */
type Step = { text: string; kinds: Kind[]; keys: string[] };

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Where an order begins, and so where the one before it ends. */
const VERBS = 'set|change|update|move|mark|raise|lower|bump|increase|decrease|put|make|edit|extend|postpone|clear|reset|close|finish|complete|resolve|reopen|cancel|assign|reassign|unassign|label|tag|untag'
  + '|comment|add|leave|create|open|write|log|track|delete|remove|archive|link|unlink|rename|post|reply|send|share|announce|message|dm|notify|tell|ping|publish|remind|schedule|book|save|record|capture'
  + '|convert|promote|merge|duplicate|copy|draft|prepare|summari[sz]e|find|list|show|check|give|explain|compare|read|review';
const LEADS = String.raw`(?:(?:please|pls|also|then|and|next|now|finally|lastly|afterwards|after that|first|second|third|kindly|(?:can|could|would|will) you|(?:i|we) (?:want|need|would like) you to|i'd like you to)[\s,]+)*`;
/** A verb that is a noun here ("the priority and label of") starts no step. */
const ORDER = String.raw`(?:${VERBS})\b(?!\s*(?:$|[,.;:!?]|(?:of|and|or|is|are|was)\b))`;
const STARTS = new RegExp(`^${LEADS}(${ORDER})`, 'i');
/** With one of these the request holds a condition, a choice or something taken back, so nothing in it is sure. */
const DOUBT = /\b(?:not|never|no|without|except|instead|unless|if|when|whenever|once|until|till|before|after(?! that)|whether|or|only|just|actually|forget|skip|ignore|nothing)\b|n't\b|\bdont\b/i;
/** Where nothing is asked: above a list ("Please do this:"), or a courtesy. */
const NOTHING = /^(?:please\s+)?(?:do\s+)?(?:this|these|the following)?(?:\s+(?:steps|things|changes))?\s*:$|^(?:please|thanks|thank you|thx)(?: (?:a lot|so much|very much|defty))?[\s.!,]*$/i;
const BULLET = /^(?:[-*•]|\(?\d{1,2}[.)])\s+/;

const KEY = '(?<![A-Za-z0-9])(?=[0-9]*[A-Z])[A-Z0-9]+-[0-9]+(?![A-Za-z0-9])';
const prefixOf = (key: string) => key.slice(0, key.lastIndexOf('-')).toUpperCase();
// What stands in a masked line for the title of a known task, and for quoted words.
const TITLE = '\uE000', QUOTED = '\uE001';
/** One task by its key or title, and several: "BCN-1, BCN-2 and BCN-3". */
const TASK = `(?:the )?(?:tasks? )?(?:${KEY}|["“']?${TITLE}+["”']?)`;
const TASKS = `${TASK}(?:(?:,? and |, ?| ?& ?)${TASK})*`;
/** The next order, or "BCN-18 to Done" after "Move BCN-17 to To do": there the verb goes for both. */
const CUT = new RegExp(String.raw`(?:\s*[,;]\s*|\s+(?=(?:and|then|also)\b))(?=${LEADS}${ORDER})|(?<=\sto\s.{1,60}?)(?<!-\d{1,9})(?:,?\s+and|,)\s+(?=${TASKS}\s+to\s)`, 'gi');

const STATUS = String.raw`to[\s-]?do|in[\s_-]progress|in[\s_-]review|done|completed?|finished|backlog|cancell?ed|closed`;
/** A field or its value stands first, or after one of these words. */
const field = (words: string) => new RegExp(String.raw`(?:^|\b(?:to|as|and)\s|,)\s*(?:the\s+)?["“']?(?:${words})\b`, 'i');
const FIELDS: Partial<Record<Kind, RegExp>> = { priority: field('priority|p[0-3]'), status: field(`status|${STATUS}`), due: field('due|deadline'), assign: field('assignee') };
const FIELD_ORDER = new RegExp(String.raw`^(?:set|change|update|move|mark|raise|lower|bump|increase|decrease|put|make|extend|postpone|clear|reset) (?:(${TASKS}|${QUOTED}+|it|them)(?:'s)?(?= )|its |(?=(?:the )?(?:priority|status|due date|deadline|assignee)\b))`, 'i');
// With one of these the order is about more than a task's fields.
const NO_TASK = /#|\b(?:labels?|tags?|titles?|names?|description|docs?|documents?|pages?|notes?|(?:spread)?sheets?|canvas|wiki|contacts?|deals?|records?|compan(?:y|ies)|leads?|stage|projects?|meetings?|events?)\b/i;
/** The other orders. What they are about is the first group, or else in the words that match. */
const ORDERS: Array<[Kind, RegExp]> = [
  ['assign', new RegExp(String.raw`^(?:re|un)?assign (?!.* to (?:${VERBS})\b)(?:(${TASKS}|it)(?= |$)|[\w ]{1,40} to (?:${TASKS}|it)$)`, 'i')],
  ['delete', new RegExp(`^delete ${TASKS}$`, 'i')],
  ['status', new RegExp(`^(?:close|finish|complete|resolve|reopen|cancel) ${TASKS}$`, 'i')],
  ['comment', new RegExp(String.raw`^(?:comment|(?:add|leave|write|post|put|make) an? (?:\w+ )?comment) (?:on|to) (?:${TASK}|it\b)`, 'i')],
  ['message', /^(?:post|send|share|announce|publish|reply)\b.*? (?:in|to) (#[a-z][\w-]*)/i],
  ['create', /^(?:create|add|make|open|log) (?:an?|another|one|new) (?:(?!(?:for|of|to|in|on|about|from|with)\b)[\w-]+ ){0,3}(?:task|ticket|todo)(?=$|[:,"'“]| (?:to|for|called|named|titled|about|in|that|on|with|due|and)\b)/i],
];
/** Words to write down, which have no sure end, so the rest of the request can belong to them. */
const CONTENT = new RegExp(String.raw`(?::|\b(?:that|saying|asking|about)\b)(?!\s*${QUOTED})|\bto\b(?! (?:["“']?[${TITLE}${QUOTED}]|#|${KEY}))`, 'i');
/** An order that ends in what it is about holds no such words. */
const ENDS = new RegExp(String.raw`(?:[${TITLE}${QUOTED}]["”']?|#[\w-]+|-\d+|\b(?:it|them|channel|space|chat|docs?|documents?|pages?|notes?|sheets?|canvas|tasks?|threads?|deals?))$`, 'i');

/** Quoted words, and the titles of known tasks, say nothing about what to do. Same length, so a cut fits both. */
function masked(text: string, titles: string[], prefixes: Set<string>): string {
  // A title that is itself a word of an order ("Update") would hide the order.
  const plain = new RegExp(String.raw`^(?:${STATUS}|p[0-3]|#[\w-]+|${VERBS})$`, 'i');
  const known = titles.filter((title) => title.length > 2 && !plain.test(title)).sort((a, b) => b.length - a.length).map((title) => title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  let out = known.length ? text.replace(new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${known.join('|')})(?![\p{L}\p{N}])`, 'giu'), (found) => TITLE.repeat(found.length)) : text;
  out = out.replace(/"[^"\n]+"|“[^”\n]+”|(?<!\w)'[^'\n]+'(?!\w)/g, (quoted) =>
    plain.test(quoted.slice(1, -1).trim()) || new RegExp(`^.${TITLE}+.$`).test(quoted) ? quoted : QUOTED.repeat(quoted.length));
  // In small letters only the key of a known project is one: "covid-19" is not.
  return out.replace(new RegExp(KEY, 'gi'), (key) => key === key.toUpperCase() || prefixes.has(prefixOf(key)) ? key.toUpperCase() : key.replace('-', '_'));
}

/** What a plain order changes, and the words for what it is about. No kinds when it is not one of those that are read. */
function read(clause: string): { kinds: Kind[]; on: string } {
  const head = NO_TASK.test(clause) ? null : FIELD_ORDER.exec(clause);
  const rest = head ? clause.slice(head[0].length).trim() : '';
  if (head) return { kinds: (Object.keys(FIELDS) as Kind[]).filter((kind) => FIELDS[kind]!.test(rest)), on: head[1] ?? new RegExp(`\\b(?:of|for|on) ${TASKS}`, 'i').exec(rest)?.[0] ?? '' };
  const [kind, words] = ORDERS.find(([, order]) => order.test(clause)) ?? [], found = words?.exec(clause);
  return kind && found ? { kinds: [kind], on: found[1] ?? found[0] } : { kinds: [], on: clause };
}

function askedSteps(request: string, tasks: TaskName[], prefixes: Set<string>): Step[] {
  // A quote or a block of code is somebody else's text: an order in it or after it is not sure.
  const lines = htmlToText(request.replace(/<@[^>|]*>/g, '').replace(/<(?=(?:blockquote|pre)\b)/gi, '<p>.</p><'), { blockSeparator: '\n', keepTypeArguments: true }).slice(0, 6000)
    .replace(/(^|[^\p{L}\p{N}._%+-])(?:(?:hi|hey|hello)\s+)?@(?:agent|defty|deft)\b[,:]?/giu, '$1').replace(/(?<![\p{L}\p{N}._%+-])@(?=\p{L})/gu, '').replace(/’/g, "'")
    .split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const mask = (line: string) => masked(line, tasks.map((task) => task.title.replace(/\s+/g, ' ').trim()), prefixes);
  if (DOUBT.test(lines.map(mask).join('\n'))) return [];
  const steps: Step[] = [];
  // `onTask`: whether "it" can be a task here. Not known before the first order.
  let ended = false, onTask: boolean | undefined;
  lines: for (const written of lines) {
    const line = written.replace(BULLET, ''), hidden = mask(line);
    for (const sentence of hidden.matchAll(/\S(?:.*?[.;!?](?=\s)|.*$)/g)) {
      if (NOTHING.test(sentence[0])) continue;
      if (!STARTS.test(sentence[0])) { ended = true; continue; }
      // An order after other text: that text, or the order, can be somebody else's.
      if (ended) return [];
      const cuts = [0, ...[...sentence[0].matchAll(CUT)].map((cut) => cut.index), sentence[0].length];
      for (let at = 0, verb = ''; at + 1 < cuts.length; at++) {
        const piece = sentence[0].slice(cuts[at], cuts[at + 1]).replace(/^[\s,;]+/, ''), found = STARTS.exec(piece);
        const own = found ? piece.slice(found[0].length - found[1]!.length) : piece.replace(/^and /i, ''), from = sentence.index + cuts[at + 1]! - own.length;
        const said = (words: string) => `${found ? '' : `${verb} `}${words}`.replace(/[\s,;:.!?]+$/, '');
        const text = said(line.slice(from, from + own.length)), clause = said(own), { kinds, on } = read(clause), [kind] = kinds, named = new RegExp(TASK, 'i').test(on);
        const keys: string[] = on.match(new RegExp(`^#.+|${KEY}`, 'g')) ?? [];
        const titled = tasks.filter((task) => text.toLowerCase().includes(task.title.toLowerCase()));
        // A title that two tasks have, or that is part of another one, names neither.
        if (titled.length === (on.match(new RegExp(`${TITLE}+`, 'g')) ?? []).length) keys.push(...titled.map((task) => task.identifier));
        // After an order on a page or a record, "it" and "the status" are no longer a task's.
        const certain: boolean = named || kind === 'message' || kind === 'create' || (kind === 'comment' ? onTask === true : onTask !== false);
        // "Close it and mark it as done" is one step.
        const field = kind !== undefined && kind in FIELDS, again = field && !named && kinds.length === 1 && steps.at(-1)?.kinds.includes(kind) && /\b(?:it|its|them)\b/i.test(clause);
        const open = !field && (CONTENT.test(own) || !ENDS.test(clause));
        if (kind && certain && !again) steps.push({ text: `${text}${open && at + 2 < cuts.length ? '…' : ''}`, kinds, keys: [...new Set(keys.map((key) => key.toUpperCase()))] });
        verb = found?.[1] ?? verb;
        if (kind !== 'message') onTask = named || (kind !== undefined && certain);
        // Only the next item of a list is surely not a part of those words.
        if (open && (!BULLET.test(written) || hidden.endsWith(':'))) return steps;
        if (open) continue lines;
      }
    }
  }
  return steps;
}

/** `keys`: the tasks or the room it is about, null when that is not clear. `many`: it can answer for more than one step. */
type Card = { action: string; kinds: Kind[]; keys: string[] | null; many: boolean; used: boolean };
/** The kind of a write by its name, and of a field that a write sets. */
const KINDS: Record<string, Kind> = {
  update_task_status: 'status', close_task: 'status', reopen_task: 'status', set_priority: 'priority', assign_task: 'assign', set_due_date: 'due', delete_task: 'delete',
  comment_on_task: 'comment', add_task_comment: 'comment', create_task: 'create', task_create: 'create', workspace_plan_import: 'create', create_github_issue: 'create',
  status: 'status', new_status: 'status', priority: 'priority', assignee_id: 'assign', assignee_name: 'assign', assignee_ids: 'assign', due_date: 'due', comment: 'comment',
};
const kindOf = (action: string): Kind | undefined => KINDS[action] ?? (/(?:^|_)(?:post|send)(?:_|$)/.test(action) ? 'message' : undefined);

function cardOf({ action, params }: ProposedStep, tasks: TaskName[]): Card {
  const given = isRecord(params) ? params : {}, kind = kindOf(action);
  const many = kind === 'create' || ['task_update', 'update_task', 'bulk_update_tasks'].includes(action);
  const fields = many ? Object.entries({ ...given, ...(given.patch as object), ...(given.updates as object) }) : [];
  const refs = [given.resolved_task_id, given.task_identifier, given.task_id, action === 'delete_task' && given.id, given.task_identifiers, given.task_ids].flat().filter((ref) => typeof ref === 'string');
  const known = refs.map((ref) => (tasks.find((task) => task.id === ref)?.identifier ?? ref).toUpperCase()).filter((ref) => new RegExp(`^${KEY}$`).test(ref));
  const room = typeof given.space_name === 'string' && /^#?([a-z][\w-]*)$/i.exec(given.space_name);
  return {
    action, many, used: false, kinds: [...(kind ? [kind] : []), ...fields.flatMap(([name, value]) => value === undefined ? [] : KINDS[name] ?? [])],
    // A new task is none of those that a step names. One of several that is known only by its id could be any.
    keys: kind === 'create' ? [] : room ? [`#${room[1]!.toUpperCase()}`] : known.length && (!many || known.length === refs.length) ? known : null,
  };
}

/** `refused`: writes that were turned down, so they surely have no card. `missed`: steps that were only read in the request. */
export type StepsLeftOut = { refused: string[]; missed: string[] };

/**
 * The steps of `request` that none of `proposed` (or done at once) answers for, in its own words. `refused` names
 * the writes that were turned down: one that no single step here speaks of is said by its own name.
 */
export function stepsLeftOut(request: string, proposed: ProposedStep[], tasks: TaskName[] = [], refused: string[] = []): StepsLeftOut {
  const planned = (params: unknown): unknown[] => isRecord(params) && Array.isArray(params.steps) ? params.steps : [];
  const cards = proposed.flatMap((step) => step.action !== 'create_plan' ? [step]
    : planned(step.params).flatMap((one) => isRecord(one) && typeof one.tool === 'string' ? [{ action: one.tool, params: one.params }] : [])).map((step) => cardOf(step, tasks));
  const prefixes = new Set([...tasks.map((task) => task.identifier), ...cards.flatMap((card) => card.keys ?? [])].map(prefixOf));
  let open = askedSteps(request, tasks, prefixes).flatMap((step) => step.kinds.flatMap((kind) => (step.keys.length ? step.keys : [null]).map((key) => ({ step, kind, key }))));

  // The surest first: the same task or room, then a step that names none, then a card that names none.
  const passes: Array<(keys: string[] | null, key: string | null) => boolean> = [
    (keys, key) => key !== null && Boolean(keys?.includes(key)), (keys, key) => key === null && keys !== null, (keys, key) => key === null || keys === null,
  ];
  for (const fits of passes) for (const card of cards.filter((one) => one.many || !one.used)) {
    const taken = open.filter((want) => card.kinds.includes(want.kind) && fits(card.keys, want.key)).slice(0, card.many ? undefined : 1);
    card.used ||= taken.length > 0;
    open = open.filter((want) => !taken.includes(want));
  }

  const said = (step: Step) => {
    const mine = open.filter((want) => want.step === step);
    const kinds = step.kinds.filter((kind) => mine.some((want) => want.kind === kind)), keys = step.keys.filter((key) => mine.some((want) => want.key === key));
    const only = [...(kinds.length < step.kinds.length ? kinds.map((kind) => `the ${{ due: 'due date', assign: 'assignee' }[kind as string] ?? kind}`) : []), ...(keys.length < step.keys.length ? keys : [])];
    return only.length ? `${step.text} (only ${only.join(', ')})` : step.text;
  };
  const sure = [...new Set(refused)].flatMap((action): Array<Step | string> => {
    const kind = kindOf(action), asked = new Set(open.filter((want) => want.kind === kind).map((want) => want.step));
    if (asked.size === 1) return [...asked];
    // With a card of its kind it was tried again and then proposed.
    return cards.some((card) => card.action === action || (kind && card.kinds.includes(kind))) ? [] : [action.split('__').pop()!.replaceAll('_', ' ')];
  });
  const refusals = sure.map((one) => typeof one === 'string' ? one : said(one));
  open = open.filter((want) => !sure.includes(want.step));
  // A new task can hold all that is said of a task without a key.
  if (cards.some((card) => card.kinds[0] === 'create')) open = open.filter((want) => want.key !== null || want.kind === 'message');
  // Any other card that is left and not clearly about something else answers for one step, but a comment on a document for none on a task.
  const spare = cards.filter((card) => !card.used && (!card.kinds.length || !card.keys));
  let documents = spare.filter((card) => card.action === 'comment_on_document').length, others = spare.length - documents;
  const missed = [...new Set(open.map((want) => want.step))].filter((step) => step.kinds[0] !== 'comment' && documents > 0 ? documents-- < 1 : others-- < 1);
  return { refused: [...new Set(refusals)], missed: [...new Set(missed.map(said))] };
}

const NOTE = /(?:^|\n\n)(?=(?:(?:This step is|These steps are) not on a card yet|I may have missed (?:this|these)):\n- )/;

function listed(steps: string[]): string {
  const lines = steps.slice(0, 10).map((step) => `- ${(step.length > 160 ? `${step.slice(0, 159).trimEnd()}…` : step).replace(/[\\`*_~[\]<>]/g, '\\$&')}`);
  return [...lines, ...(steps.length > 10 ? [`- and ${steps.length - 10} more`] : [])].join('\n');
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
