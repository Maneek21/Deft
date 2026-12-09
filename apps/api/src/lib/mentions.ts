// Parse @mentions from message content
// Content format: "Hey <@userId|userName> check this out"
// Returns array of mentioned user IDs
// Also handle @here and @all
import { extractNativeMentions, NativeMentionLimitError } from '@deft/shared';
import { toPlainText } from './plain-text.js';

export function parseMentions(content: string): { userIds: string[]; here: boolean; all: boolean } {
  const userIds = new Set<string>();
  try {
    for (const ref of process.env.DEFT_NATIVE_MENTIONS_ENABLED === 'true' ? extractNativeMentions(content) : []) {
      if (ref.resource_type === 'person') userIds.add(ref.resource_id);
    }
  } catch (error) { if (!(error instanceof NativeMentionLimitError)) throw error; }
  let here = false;
  let all = false;

  const mentionRegex = /<@([^|>]+)\|[^>]+>/g;
  let match;
  while ((match = mentionRegex.exec(content)) !== null) {
    userIds.add(match[1]!);
  }

  // TipTap thread composers can submit the mention node before the web
  // serializer converts it to the canonical <@id|name> marker.
  const htmlMentionRegex = /<span\b[^>]*\bdata-mention-uuid=(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi;
  while ((match = htmlMentionRegex.exec(content)) !== null) {
    const userId = match[1] ?? match[2] ?? match[3];
    if (userId) userIds.add(userId);
  }

  for (const id of userIds) if (BROADCAST_HANDLES.includes(id.toLowerCase())) userIds.delete(id);
  ({ here, all } = parseBroadcast(content));

  return { userIds: Array.from(userIds), here, all };
}

/** Handles that always mean a broadcast: never a person, an agent alias or a group. */
export const BROADCAST_HANDLES = ['here', 'all', 'channel'];

const isBroadcastHandle = (id: string) => BROADCAST_HANDLES.includes(id.toLowerCase());
// Quote markers and list markers at the start of a line; what follows them is
// read as its own line, so a fence or indented code inside a quote or a list
// item is still code.
const LINE_CONTAINERS = /^(?:[ \t]{0,3}(?:>[ \t]?|(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)))+/;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const INDENTED_CODE = /^(?: {4}|\t)/;
const LEGACY_TOKEN = /<@([^|<>]+)\|[^>]*>/y;
const MENTION_UUID = /(?:^|[\s"'/])data-mention-uuid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const NATIVE_REF = /(?:^|[\s"'/])data-deft-ref-kind\s*=/i;
// Letters, digits and combining marks on either side make it part of a longer word.
const BROADCAST_WORD = /(?<![\p{L}\p{M}\p{N}_@.+-])@(here|all|channel)(?![\p{L}\p{M}\p{N}_@-]|\.[\p{L}\p{M}\p{N}])/giu;

/**
 * @here / @all from either composer: the legacy token (<@here|here>) or plain
 * text. Plain text counts only as a word of its own, as the message reads:
 * never inside code (backtick spans of any length, ``` or ~~~ fences, indented
 * lines, <code>, <pre>), never in an HTML comment or an unfinished tag, and
 * never inside an address such as ops@here.com. A person's token or chip
 * (legacy or native) is that person, whatever its label says. @channel is an
 * alias of @all.
 *
 * Every pass reads the message once, so a long or deeply nested message costs
 * time in proportion to its length.
 */
export function parseBroadcast(content: string): { here: boolean; all: boolean } {
  const masked = maskHtml(maskInlineCode(maskCodeLines(content)));
  const found = new Set(Array.from(toPlainText(masked).matchAll(BROADCAST_WORD), (match) => match[1]!.toLowerCase()));
  return { here: found.has('here'), all: found.has('all') || found.has('channel') };
}

/** Drops fenced and indented code lines, reading inside quotes and list items. */
function maskCodeLines(content: string): string {
  let fence: string | null = null;
  return content.replace(/\r\n?/g, '\n').split('\n').map((raw) => {
    const line = raw.replace(LINE_CONTAINERS, '');
    const found = FENCE_LINE.exec(line);
    // A backtick fence carries no backticks after it; such a line is inline code.
    const marks = found && !(found[1]![0] === '`' && found[2]!.includes('`')) ? found : null;
    if (fence) {
      if (marks && marks[1]![0] === fence[0] && marks[1]!.length >= fence.length && !marks[2]!.trim()) fence = null;
      return '';
    }
    if (marks) { fence = marks[1]!; return ''; }
    return INDENTED_CODE.test(line) ? '' : line;
  }).join('\n');
}

/** Drops backtick code spans: a run of backticks closes only at the next run of the same length. */
function maskInlineCode(text: string): string {
  const runs = Array.from(text.matchAll(/`+/g), (match) => ({ start: match.index!, end: match.index! + match[0].length }));
  const byLength = new Map<number, number[]>();
  runs.forEach((run, index) => {
    const length = run.end - run.start;
    const list = byLength.get(length);
    if (list) list.push(index); else byLength.set(length, [index]);
  });
  // Runs are visited in order, so each length's next candidate only moves forward.
  const next = new Map<number, number>();
  const out: string[] = [];
  let cursor = 0;
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index]!;
    if (run.start < cursor) continue;
    const length = run.end - run.start;
    const list = byLength.get(length)!;
    let candidate = next.get(length) ?? 0;
    while (candidate < list.length && list[candidate]! <= index) candidate++;
    next.set(length, candidate);
    if (candidate === list.length) continue;
    out.push(text.slice(cursor, run.start), ' ');
    cursor = runs[list[candidate]!]!.end;
  }
  out.push(text.slice(cursor));
  return out.join('');
}

type Tag = { end: number; name: string; closing: boolean; comment: boolean; complete: boolean; attributes: string };

/** One tag, comment or declaration at `start`; an unfinished one runs to the end. */
function readTag(text: string, start: number): Tag | null {
  if (text.startsWith('<!--', start)) {
    const close = text.indexOf('-->', start + 4);
    return { end: close < 0 ? text.length : close + 3, name: '', closing: false, comment: true, complete: close >= 0, attributes: '' };
  }
  let i = start + 1;
  const closing = text[i] === '/';
  if (closing) i++;
  const declaration = !closing && (text[i] === '!' || text[i] === '?');
  if (!declaration && !/[A-Za-z]/.test(text[i] ?? '')) return null;
  const nameStart = i;
  if (declaration) i++;
  else while (/[A-Za-z0-9:-]/.test(text[i] ?? '')) i++;
  const name = declaration ? '' : text.slice(nameStart, i).toLowerCase();
  const attributesStart = i;
  let quote = '';
  for (; i < text.length; i++) {
    const char = text[i]!;
    if (quote) { if (char === quote) quote = ''; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === '>') return { end: i + 1, name, closing, comment: declaration, complete: true, attributes: text.slice(attributesStart, i) };
  }
  return { end: text.length, name, closing, comment: declaration, complete: false, attributes: '' };
}

/**
 * Drops <pre>/<code> content (closing an element closes what opened inside
 * it; an unclosed one runs to the end), comments, unfinished tags and every
 * person's token or chip. A broadcast token or chip becomes its plain word.
 * Any other "<" that starts no tag is kept as text.
 */
function maskHtml(text: string): string {
  const out: string[] = [];
  const codeStack: string[] = [];
  const openCount = new Map<string, number>();
  let chipDepth = 0;
  let cursor = 0;
  const visible = () => codeStack.length === 0 && chipDepth === 0;
  const keep = (end: number) => { if (visible()) out.push(text.slice(cursor, end)); };
  // A ">" anywhere after `start` is what lets a legacy token close there.
  const lastClose = text.lastIndexOf('>');
  for (let start = text.indexOf('<'); start >= 0; start = text.indexOf('<', cursor)) {
    keep(start);
    cursor = start;
    if (start < lastClose) {
      LEGACY_TOKEN.lastIndex = start;
      const token = LEGACY_TOKEN.exec(text);
      if (token) {
        if (visible()) out.push(isBroadcastHandle(token[1]!) ? ` @${token[1]} ` : ' ');
        cursor = start + token[0].length;
        continue;
      }
    }
    const tag = readTag(text, start);
    if (!tag) {
      // A lone "<" goes on as an entity, so the plain-text pass never reads it as a tag again.
      if (visible()) out.push('&lt;');
      cursor = start + 1;
      continue;
    }
    cursor = tag.end;
    if (!tag.complete) break; // unfinished: the rest of the message is inside it
    if (tag.comment) { if (visible()) out.push(' '); continue; }
    if (chipDepth) {
      if (tag.name === 'span') chipDepth += tag.closing ? -1 : 1;
      continue;
    }
    if (tag.name === 'pre' || tag.name === 'code') {
      if (!tag.closing) {
        codeStack.push(tag.name);
        openCount.set(tag.name, (openCount.get(tag.name) ?? 0) + 1);
      } else if (openCount.get(tag.name)) {
        // Closing an element closes everything opened inside it.
        for (let popped = ''; popped !== tag.name;) {
          popped = codeStack.pop()!;
          openCount.set(popped, openCount.get(popped)! - 1);
        }
      }
      out.push(' ');
      continue;
    }
    if (codeStack.length) continue;
    if (tag.name === 'span' && !tag.closing) {
      const uuid = MENTION_UUID.exec(tag.attributes);
      if (uuid || NATIVE_REF.test(tag.attributes)) {
        const id = uuid ? (uuid[1] ?? uuid[2] ?? uuid[3] ?? '') : '';
        out.push(isBroadcastHandle(id) ? ` @${id} ` : ' ');
        chipDepth = 1;
        continue;
      }
    }
    out.push(text.slice(start, tag.end));
  }
  keep(text.length);
  return out.join('');
}
