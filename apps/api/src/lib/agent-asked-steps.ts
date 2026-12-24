// What a person asked Defty for ("set it to p1, then post a summary in #random"), step by step, against what Defty proposed.
// A write that was turned down is always named in the reply. A step that seems to have no card is named only when that is
// sure: few plain orders are read, any other is passed over, and any card that can be about a step answers for it.
import { htmlToText } from '@deft/shared/rich-text';

export type ProposedStep = { action: string; params?: unknown };
type TaskName = { id?: string; identifier: string; title: string };
type Kind = 'priority' | 'status' | 'due' | 'assign' | 'delete' | 'comment' | 'message' | 'create';
/** `keys`: the tasks it names, or the room it posts in. */
type Step = { text: string; kinds: Kind[]; keys: string[] };
type Want = { step: Step; kind: Kind; key: string | null };

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Where an order begins, and so where the one before it ends. */
const VERBS = 'set|change|update|move|mark|raise|lower|bump|increase|decrease|put|make|edit|extend|postpone|clear|reset|close|finish|complete|resolve|reopen|cancel|assign|reassign|unassign|label|tag|untag'
  + '|comment|add|leave|create|open|write|log|track|delete|remove|archive|link|unlink|rename|post|reply|send|share|announce|message|dm|notify|tell|ping|publish|remind|schedule|book|save|record|capture'
  + '|convert|promote|merge|duplicate|copy|draft|prepare|summari[sz]e|find|list|show|check|give|explain|compare|read|review';
const LEADS = String.raw`(?:(?:please|pls|also|then|and|next|now|finally|lastly|afterwards|after that|first|second|third|kindly|(?:can|could|would|will) you|(?:i|we) (?:want|need|would like) you to|i'd like you to)[\s,]+){0,4}`;
const ORDER = String.raw`(?:${VERBS})\b(?!\s*(?:$|[,.;:!?]|(?:of|and|or|is|are|was)\b))`; // "The priority and label of" starts no step.
const STARTS = new RegExp(`^${LEADS}(${ORDER})`, 'i');
/** With one of these the request holds a condition, a choice or something taken back, so nothing in it is sure. */
const DOUBT = /\b(?:not|never|no|without|except|instead|unless|if|when|whenever|once|until|till|before|after(?! that)|whether|or|only|just|actually|forget|skip|ignore|nothing)\b|n't\b|\bdont\b/i;
/** Where nothing is asked: above a list ("Please do this:"), or a courtesy. */
const NOTHING = /^(?:please\s+)?(?:do\s+)?(?:this|these|the following)?(?:\s+(?:steps|things|changes))?\s*:$|^(?:please|thanks|thank you|thx)(?: (?:a lot|so much|very much|defty))?[\s.!,]*$/i;
const BULLET = /^(?:[-*•]|\(?\d{1,2}[.)])\s+/;

const KEY = '(?<![A-Za-z0-9])(?=[0-9]*[A-Z])[A-Z0-9]+-[0-9]+(?![A-Za-z0-9])';
const IS_KEY = new RegExp(`^${KEY}$`);
const prefixOf = (key: string) => key.slice(0, key.lastIndexOf('-')).toUpperCase();
// What stands in a masked line for the title of a known task, and for quoted words.
const TITLE = '\uE000', QUOTED = '\uE001';
/** One task by its key or title, and several: "BCN-1, BCN-2 and BCN-3". */
const TASK = `(?:the )?(?:tasks? )?(?:${KEY}|["“']?${TITLE}+["”']?)`;
const TASKS = `${TASK}(?:(?:,? and |, ?| ?& ?)${TASK})*`;
/** The next order, or "BCN-18 to Done" after "Move BCN-17 to To do": there the verb goes for both. */
const CUT = new RegExp(String.raw`(?:\s*[,;]\s*|\s+(?=(?:and|then|also)\b))(?=${LEADS}${ORDER})|(?<=\sto\s.{1,60}?)(?<!-\d{1,9})(?:,?\s+and|,)\s+(?=${TASKS}\s+to\s)`, 'gi');

const STATUS = String.raw`to[\s-]?do|in[\s_-]progress|in[\s_-]review|done|completed?|finished|backlog|cancell?ed|closed`;
/** The name of a field stands first. A value can also stand after one of these words, and always ends its part of the order. */
const field = (name: string, value = name) => new RegExp(String.raw`^(?:the\s+)?(?:${name})\b|(?:^|\b(?:to|as|and)\s|,)\s*["“']?(?:${value})(?=["”']?\s*(?:$|[,.;!?]|(?:and|or|then)\b))`, 'i');
const FIELDS: Partial<Record<Kind, RegExp>> = { priority: field('priority', 'p[0-3]'), status: field('status', STATUS), due: field(String.raw`due(?! to\b)|deadline`, String.raw`(?:due|deadline)(?! to\b)(?: [\w-]+)?`), assign: field('assignee') };
const FIELD_ORDER = new RegExp(String.raw`^(?:set|change|update|move|mark|raise|lower|bump|increase|decrease|put|make|extend|postpone|clear|reset) (?:(${TASKS}|${QUOTED}+|it|them)(?:'s)?(?= )|its |(?=(?:the )?(?:priority|status|due date|deadline|assignee)(?:$| to\b| (?:of|for|on) (?:${TASKS}|.+ to\b))))`, 'i');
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
  const head = NO_TASK.test(clause) ? null : FIELD_ORDER.exec(clause), rest = head ? clause.slice(head[0].length).trim() : '';
  // With another task in the rest it is not sure whose field it is.
  if (head) return { kinds: (Object.keys(FIELDS) as Kind[]).filter((kind) => FIELDS[kind]!.test(rest) && !(head[1] && new RegExp(TASK, 'i').test(rest))), on: head[1] ?? new RegExp(`\\b(?:of|for|on) ${TASKS}`, 'i').exec(rest)?.[0] ?? '' };
  const [kind, words] = ORDERS.find(([, order]) => order.test(clause)) ?? [], found = words?.exec(clause);
  // With a second room it is not sure which one it posts in.
  return kind && found ? { kinds: [kind], on: kind === 'message' && /#.*#/.test(clause) ? '' : found[1] ?? found[0] } : { kinds: [], on: clause };
}

function askedSteps(request: string, tasks: TaskName[], prefixes: Set<string>): Step[] {
  // A quote or a block of code is somebody else's text: an order in it or after it is not sure.
  const lines = htmlToText(request.replace(/<@[^>|]*>/g, '').replace(/<(?=(?:blockquote|pre)\b)/gi, '<p>.</p><'), { blockSeparator: '\n', keepTypeArguments: true }).slice(0, 6000)
    .replace(/(^|[^\p{L}\p{N}._%+-])(?:(?:hi|hey|hello)\s+)?@(?:agent|defty|deft)\b[,:]?/giu, '$1').replace(/(?<![\p{L}\p{N}._%+-])@(?=\p{L})/gu, '').replace(/’/g, "'")
    .split('\n').map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const mask = (line: string) => masked(line, tasks.map((task) => task.title.replace(/\s+/g, ' ').trim()), prefixes);
  if (DOUBT.test(lines.map(mask).join('\n'))) return [];
  const steps: Step[] = [];
  let ended = false, onTask: boolean | undefined; // Whether "it" can be a task here: not known before the first order.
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
        if (open) { if (!BULLET.test(written) || hidden.endsWith(':')) return steps; continue lines; }
      }
    }
  }
  return steps;
}

/** `keys`: the tasks or rooms it is about, null when that is not clear. `many`: it can answer for more than one step. `vague`: it can change any field. `about` and `part`: what else says which one it is. */
type Card = { action: string; kinds: Kind[]; keys: string[] | null; about: string[]; part: string; many: boolean; vague: boolean; used: boolean };
/** The kind of a write by its name, and of a field that a write sets. */
const KINDS: Record<string, Kind> = {
  update_task_status: 'status', close_task: 'status', reopen_task: 'status', set_priority: 'priority', assign_task: 'assign', set_due_date: 'due', delete_task: 'delete',
  comment_on_task: 'comment', add_task_comment: 'comment', create_task: 'create', task_create: 'create', workspace_plan_import: 'create', create_github_issue: 'create',
  status: 'status', new_status: 'status', priority: 'priority', assignee_id: 'assign', assignee_name: 'assign', assignee_ids: 'assign', due_date: 'due', comment: 'comment',
};
const kindOf = (action: string): Kind | undefined => KINDS[action] ?? (/(?:^|_)(?:post|send)(?:_|$)/.test(action) ? 'message' : undefined);

function cardOf({ action, params }: ProposedStep, tasks: TaskName[]): Card {
  const given = isRecord(params) ? params : {}, kind = kindOf(action), changes = [given.patch, given.updates].filter(isRecord), changed = changes.flatMap((change) => Object.keys(change)), many = kind === 'create' || changes.length > 0;
  const text = (...values: unknown[]) => values.flat().filter((value): value is string => typeof value === 'string' && value !== '');
  const keysIn = (values: string[]) => values.map((value) => {
    const [found, other] = tasks.filter((task) => task.id === value || task.title.toLowerCase() === value.toLowerCase());
    return (found && !other ? found.identifier : value).toUpperCase();
  }).filter((key) => IS_KEY.test(key));
  const rooms = text(given.space_name, given.requested_space_name).map((name) => `#${name.replace(/^#/, '').toUpperCase()}`);
  const keys = [...new Set([...rooms, ...keysIn(text(...Object.values(given)))])], ids = text(given.task_id, given.task_ids, given.task_identifiers);
  return {
    action, many, used: false, kinds: [...(kind ? [kind] : []), ...(many ? Object.entries(Object.assign({}, given, ...changes) as object) : []).flatMap(([name, value]) => value === undefined ? [] : KINDS[name] ?? [])],
    // A new task is none of those that a step names. One of several that is known only by its id could be any.
    keys: kind === 'create' ? [] : keys.length && (!many || keysIn(ids).length === ids.length) ? keys : null,
    vague: !kind && (!keys.length || action.startsWith('mcp__')) && !(changed.length && changed.every((name) => KINDS[name])),
    // The first of these that it has. A connected tool can mean anything by a title, so there all of it counts.
    about: [...(action.startsWith('mcp__') ? [] : [text(given.document_id, given.record_id, given.space_id, given.parent_message_id, given.user_id, given.note_id, given.decision_id), text(given.slug, given.title), text(given.content)]), [JSON.stringify({ ...given, idempotency_key: undefined })]].find((words) => words.length)!,
    part: text(given.label_name, given.decision_id).join().toLowerCase(),
  };
}
/** Whether both are the same action on the same target. */
const same = (one: Card, other: Card): boolean => one.action === other.action && one.part === other.part
  && (one.keys?.length ? one.keys.every((key) => other.keys?.includes(key)) : one.about.some((words) => other.about.includes(words)));

/** `refused`: writes that were turned down, each in the words of its step or by its own name. `missed`: steps read in the request that no card answers for. */
export type StepsLeftOut = { refused: string[]; missed: string[] };
export function stepsLeftOut(request: string, proposed: ProposedStep[], tasks: TaskName[] = [], refused: ProposedStep[] = []): StepsLeftOut {
  const cards = proposed.flatMap((step): ProposedStep[] => step.action !== 'create_plan' ? [step] : !isRecord(step.params) || !Array.isArray(step.params.steps) ? []
    : step.params.steps.flatMap((one) => isRecord(one) && typeof one.tool === 'string' ? [{ action: one.tool, params: one.params }] : [])).map((step) => cardOf(step, tasks));
  const prefixes = new Set([...tasks.map((task) => task.identifier), ...cards.flatMap((card) => card.keys ?? [])].map(prefixOf));
  let open: Want[] = askedSteps(request, tasks, prefixes).flatMap((step) => step.kinds.flatMap((kind) => (step.keys.length ? step.keys : [null]).map((key) => ({ step, kind, key }))));

  // The surest first: the same task or room, then a step that names none, then a card that names none.
  // The room in the words of a post can be one that it only speaks of, so any post that is left answers for it.
  const passes: Array<(keys: string[] | null, key: string | null, kind: Kind) => boolean> = [(keys, key) => key !== null && Boolean(keys?.includes(key)),
    (keys, key) => key === null && keys !== null, (keys, key, kind) => key === null || keys === null || kind === 'message'];
  for (const fits of passes) for (const card of cards.filter((one) => one.many || !one.used)) {
    const taken = open.filter((want) => card.kinds.includes(want.kind) && fits(card.keys, want.key, want.kind)).slice(0, card.many ? undefined : 1);
    card.used ||= taken.length > 0;
    // What is said twice of one task, or in one room, can be on one card.
    open = open.filter((want) => !taken.some((one) => one === want || (one.kind === want.kind && one.key !== null && one.key === want.key)));
  }
  const said = (step: Step) => {
    const mine = open.filter((want) => want.step === step), kinds = step.kinds.filter((kind) => mine.some((want) => want.kind === kind)), keys = step.keys.filter((key) => mine.some((want) => want.key === key));
    const inText = keys.length < step.keys.length && keys.every((key) => new RegExp(`${key}(?!\\d)`, 'i').test(step.text));
    const only = [...(kinds.length < step.kinds.length ? kinds.map((kind) => `the ${{ due: 'due date', assign: 'assignee' }[kind as string] ?? kind}`) : []), ...(inText ? keys : [])];
    return only.length ? `${step.text} (only ${only.join(', ')})` : step.text;
  };
  // With a card for the same it was tried again and then proposed.
  const lost = refused.map((write) => cardOf(write, tasks)).filter((write, at, all) => !cards.some((card) => same(write, card)) && all.findIndex((one) => same(one, write)) === at);
  const claimed = new Set<Step>();
  const refusals = lost.map(({ action, kinds, keys }) => {
    const could = open.filter((want) => kinds.includes(want.kind)), exact = could.filter((want) => want.key !== null && keys?.includes(want.key));
    const fit = [...new Set((exact.length ? exact : could.filter((want) => want.key === null || !keys?.length)).map((want) => want.step))], own = fit.length === 1 && !claimed.has(fit[0]!);
    fit.forEach((step) => claimed.add(step));
    // Only a task or a room that the request itself holds is said with the name.
    const written = (keys ?? []).filter((key) => /^#?[\w-]+$/.test(key)).flatMap((key) => new RegExp(`(?<![\\w-])${key}(?![\\w-])`, 'i').exec(request)?.[0] ?? []).map((key) => key.startsWith('#') ? key : key.toUpperCase());
    return own ? said(fit[0]!) : `${action.split('__').pop()!.replaceAll('_', ' ')}${written.length ? ` (${written.join(', ')})` : ''}`;
  });
  // A new task can hold all that is said of a task without a key, and a card that is vague all about its fields.
  const made = cards.some((card) => card.kinds[0] === 'create'), holds = (want: Want) => cards.some((card) => card.vague && want.kind in FIELDS && (want.key === null || card.keys?.includes(want.key)));
  open = open.filter((want) => !claimed.has(want.step) && (want.kind === 'message' || !(made && want.key === null || holds(want))));
  // Any other card that is left and not clearly about something else answers for one step, but a comment on a document for none on a task.
  const spare = cards.filter((card) => !card.used && (!card.kinds.length || !card.keys));
  let documents = spare.filter((card) => card.action === 'comment_on_document').length, others = spare.length - documents;
  const missed = [...new Set(open.map((want) => want.step))].filter((step) => step.kinds[0] !== 'comment' && documents > 0 ? documents-- < 1 : others-- < 1);
  return { refused: [...new Set(refusals)], missed: [...new Set(missed.map(said))] };
}

const NOTE = /(?:^|\n\n)(?=(?:(?:This step is|These steps are) not on a card yet|I may have missed (?:this|these)):\n- )/;

/** The end of a reply that names the steps without a card, and how to go on. Empty when there are none. */
export function stepsNote({ refused, missed }: StepsLeftOut): string {
  const part = (steps: string[], one: [string, string], several: [string, string]) => {
    const lines = steps.slice(0, 10).map((step) => `- ${(step.length > 160 ? `${step.slice(0, 159).trimEnd()}…` : step).replace(/[\\`*_~[\]<>]/g, '\\$&')}`), [head, end] = steps.length > 1 ? several : one;
    return lines.length ? [`${head}:\n${[...lines, ...(steps.length > 10 ? [`- and ${steps.length - 10} more`] : [])].join('\n')}\n\n${end}`] : [];
  };
  return [...part(refused, ['This step is not on a card yet', 'Ask me for it again on its own.'], ['These steps are not on a card yet', 'Ask me for them again, one at a time.']),
    ...part(missed, ['I may have missed this', 'If there is no card for it, ask me for it again on its own.'], ['I may have missed these', 'If there is no card for one of them, ask me for it again on its own.'])].join('\n\n');
}

/** A reply, and the note at its end. What rewrites a reply leaves the note as it is. */
export function splitStepsNote(content: string): [body: string, note: string] {
  const at = NOTE.exec(content);
  return at ? [content.slice(0, at.index), content.slice(at.index + at[0].length)] : [content, ''];
}
export const withStepsNote = (body: string, note: string): string => note ? [body, note].filter(Boolean).join('\n\n') : body;
