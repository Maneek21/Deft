import { z } from 'zod';
import { ResourceOpaqueIdSchema, TaskResourceRefV1Schema } from './resources';
import { DocumentResourceRefV2Schema, PersonResourceRefV2Schema, WikiPageResourceRefV2Schema } from './resources-v2';

export const NativeMentionRefSchema = z.union([
  PersonResourceRefV2Schema, TaskResourceRefV1Schema, WikiPageResourceRefV2Schema, DocumentResourceRefV2Schema,
]);
export type NativeMentionRef = z.infer<typeof NativeMentionRefSchema>;
export const NativeMentionKindSchema = z.enum(['person', 'task', 'wiki_page', 'document']);
export type NativeMentionKind = z.infer<typeof NativeMentionKindSchema>;
export const NativeMentionSourceSchema = z.strictObject({
  // A document's body is a source (drives S3). `document_comment` is accepted
  // but never recorded or visible: comment mentions are told by
  // lib/document-comments.ts, and every check fails closed for it.
  kind: z.enum(['message', 'task', 'task_comment', 'wiki_page', 'document', 'document_comment']),
  id: ResourceOpaqueIdSchema,
});
export type NativeMentionSource = z.infer<typeof NativeMentionSourceSchema>;
export const NATIVE_MENTION_LIMIT = 100;
export class NativeMentionLimitError extends Error {
  constructor() { super('Too many native references (maximum 100)'); }
}
export const NativeMentionRefsSchema = z.array(NativeMentionRefSchema).max(NATIVE_MENTION_LIMIT);

export function nativeMentionRef(kind: NativeMentionKind, id: string): NativeMentionRef {
  return NativeMentionRefSchema.parse({
    schema_version: kind === 'task' ? 'deft.resource_ref.v1' : 'deft.resource_ref.v2',
    provider: { kind: 'core', provider_instance_id:
      kind === 'person' ? 'people' : kind === 'task' ? 'tasks' : kind === 'document' ? 'documents' : 'wiki_pages' },
    resource_type: kind, resource_id: id,
  });
}

export function nativeMentionKey(ref: NativeMentionRef): string {
  return `${ref.resource_type}:${ref.resource_id}`;
}

/** Why a mention group cannot take this handle, or null: @here and @all are everyone in a channel already. */
export function groupHandleRefusal(handle: string): string | null {
  return handle === 'here' || handle === 'all' ? '@here and @all already tell everyone in a channel. Choose another handle.' : null;
}

/** Markdown stores only identity; labels are live, authorized projections. */
export function nativeMentionToken(ref: NativeMentionRef): string {
  NativeMentionRefSchema.parse(ref);
  return `[[deft:${nativeMentionKey(ref)}]]`;
}

export function nativeMentionPlaceholder(kind: NativeMentionKind): string {
  return kind === 'person' ? '@Person' : kind === 'task' ? '@Task' : kind === 'document' ? '@Document' : '@Wiki';
}

type ContentRange = { start: number; end: number };
type HtmlPart = ContentRange & { name: string; closing: boolean; comment: boolean; complete: boolean; bodyStart: number };
const NATIVE_TOKEN_PATTERN = /\[\[deft:(person|task|wiki_page|document):([A-Za-z0-9][A-Za-z0-9._:-]{0,255})\]\]/g;
const LITERAL_TAGS = new Set(['pre', 'code', 'blockquote', 'script', 'style', 'textarea']);

function applyContentRanges(content: string, ranges: ContentRange[], mask: boolean): string {
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const chunks: string[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.end <= cursor) continue;
    const start = Math.max(cursor, range.start);
    chunks.push(content.slice(cursor, start));
    if (mask) chunks.push(content.slice(start, range.end).replace(/[^\n]/g, ' '));
    cursor = range.end;
  }
  chunks.push(content.slice(cursor));
  return chunks.join('');
}

/** Consume each HTML tag once, respecting quotes and incomplete editor input. */
function* htmlParts(content: string): Generator<HtmlPart> {
  let cursor = 0;
  while (cursor < content.length) {
    const start = content.indexOf('<', cursor);
    if (start < 0) return;
    if (content.startsWith('<!--', start)) {
      const close = content.indexOf('-->', start + 4);
      const end = close < 0 ? content.length : close + 3;
      yield { start, end, name: '', closing: false, comment: true, complete: close >= 0, bodyStart: start + 4 };
      cursor = end; continue;
    }
    let i = start + 1;
    const closing = content[i] === '/';
    if (closing) i++;
    const declaration = content[i] === '!' || content[i] === '?';
    if (!declaration && !/[A-Za-z]/.test(content[i] ?? '')) { cursor = i; continue; }
    const nameStart = i;
    if (declaration) i++;
    else while (/[A-Za-z0-9:-]/.test(content[i] ?? '')) i++;
    const name = declaration ? '' : content.slice(nameStart, i).toLowerCase();
    const bodyStart = i;
    let quote = '', complete = false;
    while (i < content.length) {
      const char = content[i]!;
      if (quote) { if (char === quote) quote = ''; }
      else if (char === '"' || char === "'") quote = char;
      else if (char === '>') { i++; complete = true; break; }
      i++;
    }
    yield { start, end: i, name, closing, comment: declaration, complete, bodyStart };
    cursor = i;
  }
}

function identityAttributes(content: string, part: HtmlPart): Map<string, string> {
  const attrs = new Map<string, string>();
  const end = part.end - 1;
  const space = (char: string | undefined) => /[\t\n\f\r ]/.test(char ?? '');
  let i = part.bodyStart;
  while (i < end) {
    while (i < end && (space(content[i]) || content[i] === '/')) i++;
    const start = i;
    while (i < end && !space(content[i]) && !['=', '/', '>'].includes(content[i]!)) i++;
    if (i === start) { i++; continue; }
    const name = content.slice(start, i).toLowerCase();
    while (i < end && space(content[i])) i++;
    if (content[i] !== '=') continue;
    i++;
    while (i < end && space(content[i])) i++;
    const quote = content[i] === '"' || content[i] === "'" ? content[i++]! : '';
    const valueStart = i;
    if (quote) while (i < end && content[i] !== quote) i++;
    else while (i < end && !space(content[i]) && content[i] !== '>') i++;
    const value = content.slice(valueStart, i);
    if (quote) i++;
    if (name !== 'data-deft-ref-kind' && name !== 'data-deft-ref-id') continue;
    // Only canonical quoted attributes can carry identity; duplicates fail closed.
    if (!quote || attrs.has(name)) return new Map();
    attrs.set(name, value);
  }
  return attrs;
}

/** Pair backtick runs by length without searching every possible delimiter again. */
function markdownLiteralRanges(content: string): ContentRange[] {
  const ranges: ContentRange[] = [];
  const runs: Array<ContentRange & { next?: number }> = [];
  for (let i = 0; i < content.length;) {
    if (content.charCodeAt(i) !== 96) { i++; continue; }
    const start = i;
    while (i < content.length && content.charCodeAt(i) === 96) i++;
    runs.push({ start, end: i });
  }
  const nextByLength = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!, length = run.end - run.start;
    run.next = nextByLength.get(length);
    nextByLength.set(length, i);
  }
  let covered = 0;
  for (const run of runs) {
    if (run.start < covered) continue;
    const newline = run.next === undefined ? content.indexOf('\n', run.start) : -1;
    covered = run.next === undefined ? (newline < 0 ? content.length : newline) : runs[run.next]!.end;
    ranges.push({ start: run.start, end: covered });
  }
  // Link labels/destinations are literal contexts, including unfinished links.
  const brackets: number[] = [];
  let linkStart: number | null = null, depth = 0;
  for (let i = 0; i < content.length; i++) {
    const char = content[i]!;
    if (char === '\n') {
      if (linkStart !== null) ranges.push({ start: linkStart, end: i });
      linkStart = null; depth = 0; brackets.length = 0; continue;
    }
    if (linkStart !== null) {
      if (char === '(') depth++;
      else if (char === ')' && --depth === 0) {
        ranges.push({ start: linkStart, end: i + 1 }); linkStart = null;
      }
      continue;
    }
    if (char === '[') brackets.push(i);
    else if (char === ']') {
      const start = brackets.pop();
      if (start !== undefined && content[i + 1] === '(') {
        linkStart = content[start - 1] === '!' ? start - 1 : start;
        depth = 1; i++;
      }
    }
  }
  if (linkStart !== null) ranges.push({ start: linkStart, end: content.length });
  for (const match of content.matchAll(NATIVE_TOKEN_PATTERN)) {
    if (content[match.index - 1] === '\\') ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  return ranges;
}

/** Ignore literal/quoted contexts, including incomplete code while an editor saves. */
function visibleNativeContent(content: string): string {
  const mask = (value: string) => value.replace(/[^\n]/g, ' ');
  let fence: { char: string; length: number } | null = null;
  const markdown = content.split('\n').map(line => {
    const delimiter = line.match(/^ {0,3}(\x60{3,}|~{3,})/);
    if (delimiter) {
      if (!fence) fence = { char: delimiter[1]![0]!, length: delimiter[1]!.length };
      else if (delimiter[1]![0] === fence.char && delimiter[1]!.length >= fence.length) fence = null;
      return mask(line);
    }
    if (fence || /^\s*>/.test(line) || /^(?: {4}|\t)/.test(line)) return mask(line);
    return line;
  }).join('\n');
  const literals = applyContentRanges(markdown, markdownLiteralRanges(markdown), true);
  const ranges: ContentRange[] = [];
  const depths = new Map<string, number>();
  let blocked = 0, cursor = 0;
  for (const part of htmlParts(literals)) {
    if (blocked) ranges.push({ start: cursor, end: part.start });
    if (part.comment || blocked || LITERAL_TAGS.has(part.name)) ranges.push(part);
    if (!part.comment && LITERAL_TAGS.has(part.name)) {
      const count = depths.get(part.name) ?? 0;
      if (part.closing) { if (count) { depths.set(part.name, count - 1); blocked--; } }
      else { depths.set(part.name, count + 1); blocked++; }
    }
    cursor = part.end;
  }
  if (blocked) ranges.push({ start: cursor, end: literals.length });
  return applyContentRanges(literals, ranges, true);
}

/** Each identity-bearing atom in `content`, as written: never resolves names or client-supplied URLs. */
function* nativeMentionAtoms(content: string): Generator<[kind: unknown, id: unknown]> {
  const visible = visibleNativeContent(content);
  const parts = [...htmlParts(visible)];
  const text = applyContentRanges(visible, parts, true);
  for (const match of text.matchAll(NATIVE_TOKEN_PATTERN)) yield [match[1], match[2]];
  for (const part of parts) {
    if (part.name !== 'span' || part.closing || !part.complete) continue;
    const attrs = identityAttributes(visible, part);
    yield [attrs.get('data-deft-ref-kind'), attrs.get('data-deft-ref-id')];
  }
}

function parsedAtom(kind: unknown, id: unknown): NativeMentionRef | null {
  const parsedKind = NativeMentionKindSchema.safeParse(kind);
  const parsedId = ResourceOpaqueIdSchema.safeParse(id);
  return parsedKind.success && parsedId.success ? nativeMentionRef(parsedKind.data, parsedId.data) : null;
}

/** The references in `content`, each once. Throws NativeMentionLimitError past the limit. */
export function extractNativeMentions(content: string): NativeMentionRef[] {
  const refs = new Map<string, NativeMentionRef>();
  for (const [kind, id] of nativeMentionAtoms(content)) {
    const ref = parsedAtom(kind, id);
    if (!ref) continue;
    refs.set(nativeMentionKey(ref), ref);
    if (refs.size > NATIVE_MENTION_LIMIT) throw new NativeMentionLimitError();
  }
  return [...refs.values()];
}

/**
 * The references in `content`, each once and never more than the limit, for a long page that is saved all the same:
 * when there are more, the people come first, so someone tagged on a page full of links is still told.
 */
export function leadingNativeMentions(content: string): NativeMentionRef[] {
  const people = new Map<string, NativeMentionRef>();
  const others = new Map<string, NativeMentionRef>();
  const seen = new Set<string>();
  for (const [kind, id] of nativeMentionAtoms(content)) {
    const kept = kind === 'person' ? people : others;
    const key = `${String(kind)}:${String(id)}`;
    if (kept.size >= NATIVE_MENTION_LIMIT || seen.has(key)) continue;
    seen.add(key);
    const ref = parsedAtom(kind, id);
    if (ref) kept.set(key, ref);
  }
  return [...people.values(), ...others.values()].slice(0, NATIVE_MENTION_LIMIT);
}

/** Keep even malformed identity atoms out of legacy fuzzy name matching. */
export function stripNativeMentionAtoms(content: string): string {
  const ranges: ContentRange[] = [];
  const spans: Array<{ start: number; native: boolean }> = [];
  let nativeDepth = 0, nativeStart = 0;
  for (const part of htmlParts(content)) {
    if (part.comment || part.name !== 'span') continue;
    if (!part.closing) {
      const native = content.slice(part.bodyStart, part.end).toLowerCase().includes('data-deft-ref-kind');
      spans.push({ start: part.start, native });
      if (native && nativeDepth++ === 0) nativeStart = part.start;
    } else {
      const span = spans.pop();
      if (span?.native && --nativeDepth === 0) ranges.push({ start: nativeStart, end: part.end });
    }
  }
  if (nativeDepth) ranges.push({ start: nativeStart, end: content.length });
  let tokenStart: number | null = null;
  for (let i = 0; i < content.length; i++) {
    if (tokenStart === null && ['person', 'task', 'wiki_page', 'document'].some(kind => content.startsWith('[[deft:' + kind + ':', i))) {
      tokenStart = i;
    } else if (tokenStart !== null && content.startsWith(']]', i)) {
      ranges.push({ start: tokenStart, end: i + 2 }); tokenStart = null; i++;
    }
  }
  if (tokenStart !== null) ranges.push({ start: tokenStart, end: content.length });
  return applyContentRanges(content, ranges, false);
}

/** Replace tokens before Markdown rendering; caller must sanitize the result. */
export function nativeMentionTokensToHtml(content: string): string {
  const literals = visibleNativeContent(content);
  const visible = applyContentRanges(literals, [...htmlParts(literals)], true);
  // Models and pasted Markdown may add @ before the canonical token. The
  // rendered chip owns that prefix; identity extraction remains unchanged.
  const renderPattern = new RegExp('@?' + NATIVE_TOKEN_PATTERN.source, 'g');
  return content.replace(renderPattern, (token, kind, id, offset) => {
    const prefixed = token.startsWith('@');
    const atom = prefixed ? token.slice(1) : token;
    if (visible.slice(offset + (prefixed ? 1 : 0), offset + token.length) !== atom) return token;
    const literalPrefix = prefixed && (visible[offset] !== '@' || content[offset - 1] === '\\') ? '@' : '';
    return literalPrefix + '<span data-deft-ref-kind="' + kind + '" data-deft-ref-id="' + id + '">'
      + nativeMentionPlaceholder(kind) + '</span>';
  });
}

/**
 * `content` with each chip the chat composer stores for a mention
 * (`<span data-deft-ref-kind="person" data-deft-ref-id="...">@Person</span>`)
 * written as its token, so a preview names it as it names a token
 * (nativeMentionTokensToText) and never shows the chip's markup or its
 * placeholder text. A chip with no valid identity is left as it is. A chip
 * never closed is a mention all the same (extractNativeMentions counts it):
 * its tag and the text after it, up to the next tag, become its token.
 */
export function nativeMentionChipsToTokens(content: string): string {
  const chunks: string[] = [];
  let cursor = 0;
  let open: { start: number; tagEnd: number; token: string; depth: number } | null = null;
  for (const part of htmlParts(content)) {
    if (part.comment || part.name !== 'span') continue;
    if (open) {
      if (!part.closing) open.depth++;
      else if (--open.depth === 0) {
        chunks.push(content.slice(cursor, open.start), open.token);
        cursor = part.end;
        open = null;
      }
      continue;
    }
    if (part.closing || !part.complete) continue;
    const attrs = identityAttributes(content, part);
    const kind = NativeMentionKindSchema.safeParse(attrs.get('data-deft-ref-kind'));
    const id = ResourceOpaqueIdSchema.safeParse(attrs.get('data-deft-ref-id'));
    if (kind.success && id.success) open = { start: part.start, tagEnd: part.end, token: nativeMentionToken(nativeMentionRef(kind.data, id.data)), depth: 1 };
  }
  if (open) {
    const next = content.indexOf('<', open.tagEnd);
    chunks.push(content.slice(cursor, open.start), open.token);
    cursor = next < 0 ? content.length : next;
  }
  chunks.push(content.slice(cursor));
  return chunks.join('');
}

// A preview (an Inbox row, a notification line) is plain text with no chips,
// so its tokens are named in the text itself. One "@" typed before a token is
// the name's own, as it is for a chip.
const PREVIEW_TOKEN_PATTERN = new RegExp('@?' + NATIVE_TOKEN_PATTERN.source, 'g');
const TOKEN_HEAD = '[[deft:';
const CUT_OFF_ID_PATTERN = /^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,255}\]?)?$/;

/**
 * Where a token cut off by a preview's length limit starts, else the content's
 * length. Only the very end counts, and only text that could still become a
 * token: `[[`, `[[deft:pers`, `[[deft:person:abc]`. A lone `[` stays.
 */
/**
 * Whether cutting `text` at `at` would fall between the two halves of one
 * character (an emoji, say, which takes two places in a string's length).
 */
export function cutsCharacterInHalf(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

const graphemes = typeof Intl !== 'undefined' && 'Segmenter' in Intl
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/** `text` as HTML text: what it reads, read as HTML once, is `text` itself. */
export function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const HTML_ENTITY = /^&(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});/i;

/**
 * The places in HTML text that a cut may fall on, each with how many
 * characters it shows: a tag shows none, an entity one, anything else itself.
 */
function* htmlPieces(text: string): Generator<{ start: number; end: number; shown: number }> {
  let at = 0;
  while (at < text.length) {
    if (text[at] === '<') {
      const close = text.indexOf('>', at);
      const end = close < 0 ? text.length : close + 1;
      yield { start: at, end, shown: 0 };
      at = end;
      continue;
    }
    if (text[at] === '&') {
      const entity = HTML_ENTITY.exec(text.slice(at, at + 40));
      if (entity) {
        yield { start: at, end: at + entity[0].length, shown: 1 };
        at += entity[0].length;
        continue;
      }
    }
    yield { start: at, end: at + 1, shown: 1 };
    at += 1;
  }
}

function htmlShownLength(text: string): number {
  let shown = 0;
  for (const piece of htmlPieces(text)) shown += piece.shown;
  return shown;
}

/** Where to cut HTML text to show at most `keep` characters: never inside a tag, an entity or a character. */
function htmlCutEnd(text: string, keep: number): number {
  let shown = 0;
  let end = text.length;
  const starts: number[] = [];
  for (const piece of htmlPieces(text)) {
    if (shown + piece.shown > keep) {
      end = piece.start;
      break;
    }
    starts.push(piece.start);
    shown += piece.shown;
  }
  // A character that joins the one before it (an accent after an entity, say)
  // can move the cut back: back to where a piece starts, then.
  const whole = wholeCharacterEnd(text, end);
  if (whole === end) return end;
  let at = 0;
  for (const start of starts) {
    if (start > whole) break;
    at = start;
  }
  return at;
}

/**
 * The last place at or before `at` where `text` can be cut without splitting
 * a character as a person sees it: an emoji's two halves, a flag, a joined
 * emoji (family, skin tone), a letter and its accent.
 */
export function wholeCharacterEnd(text: string, at: number): number {
  if (at <= 0) return 0;
  if (at >= text.length) return text.length;
  if (!graphemes) return cutsCharacterInHalf(text, at) ? at - 1 : at;
  let end = 0;
  for (const { index } of graphemes.segment(text)) {
    if (index > at) break;
    end = index;
  }
  return end;
}

function cutOffTokenStart(content: string): number {
  const start = content.lastIndexOf('[[');
  if (start < 0 || content[start - 1] === '\\') return content.length;
  const tail = content.slice(start);
  let cut: boolean;
  if (tail.length <= TOKEN_HEAD.length) cut = TOKEN_HEAD.startsWith(tail);
  else if (!tail.startsWith(TOKEN_HEAD)) cut = false;
  else {
    const rest = tail.slice(TOKEN_HEAD.length);
    const colon = rest.indexOf(':');
    cut = colon < 0
      ? NativeMentionKindSchema.options.some(kind => kind.startsWith(rest))
      : NativeMentionKindSchema.safeParse(rest.slice(0, colon)).success && CUT_OFF_ID_PATTERN.test(rest.slice(colon + 1));
  }
  if (!cut) return content.length;
  return content[start - 1] === '@' ? start - 1 : start;
}

/** Each token a preview replaces: its place, and its reference (null when the id is not one). */
function* previewTokens(content: string): Generator<{ start: number; end: number; kind: NativeMentionKind; ref: NativeMentionRef | null }> {
  const refs = new Map<string, NativeMentionRef | null>();
  for (const match of content.matchAll(PREVIEW_TOKEN_PATTERN)) {
    // A token escaped with a backslash is literal text, as it is in the message.
    if (!match[0].startsWith('@') && content[match.index - 1] === '\\') continue;
    const kind = match[1] as NativeMentionKind;
    const key = `${kind}:${match[2]}`;
    let ref = refs.get(key);
    if (ref === undefined) {
      ref = ResourceOpaqueIdSchema.safeParse(match[2]).success ? nativeMentionRef(kind, match[2]!) : null;
      refs.set(key, ref);
    }
    yield { start: match.index, end: match.index + match[0].length, kind, ref };
  }
}

/**
 * A name as a preview shows it: on one line, and never able to read as a
 * token. A name is somebody's text, and a preview may be read again by
 * something that knows tokens. A token starts with `[[`, so a name's doubled
 * brackets are shown single (`[[WIP]] Plan` reads `[WIP] Plan`), and a `[` at
 * its end is dropped so the message's next characters cannot finish one. The
 * `@` put before every name keeps the text before it from starting one.
 */
function previewName(name: string): string {
  const line = name.replace(/\s+/g, ' ').replace(/\[{2,}/g, '[').replace(/\]{2,}/g, ']');
  let end = line.length;
  while (end > 0 && (line[end - 1] === '[' || line[end - 1] === ' ')) end--;
  return line.slice(0, end).trimStart();
}

/**
 * The ids of `kind`'s references in `content` that `among` holds, once each, in the order they appear. No limit
 * applies before the filter, so a page full of other references never hides one that is asked for; `among` bounds it.
 */
export function nativeMentionIdsAmong(content: string, kind: NativeMentionKind, among: ReadonlySet<string>): string[] {
  const ids = new Set<string>();
  for (const [atomKind, atomId] of nativeMentionAtoms(content)) {
    if (atomKind !== kind || typeof atomId !== 'string' || !among.has(atomId)) continue;
    const ref = parsedAtom(atomKind, atomId);
    if (ref) ids.add(atomId);
  }
  return [...ids];
}

/** The references `nativeMentionTokensToText` asks its `label` for: once each, in the order they appear. */
export function nativeMentionTextRefs(content: string): NativeMentionRef[] {
  const refs = new Map<string, NativeMentionRef>();
  for (const token of previewTokens(content.slice(0, cutOffTokenStart(content)))) {
    if (token.ref && !refs.has(nativeMentionKey(token.ref))) refs.set(nativeMentionKey(token.ref), token.ref);
  }
  return [...refs.values()];
}

/**
 * Plain text for a preview: each token becomes `@` and the label the caller
 * gives for it, or its kind (`@Person`, `@Task`, ...) when there is none. The
 * caller decides what its reader may be told; this never looks a name up. A
 * token cut off at the end of the preview is dropped rather than shown raw.
 *
 * With a `limit`, the text is at most that many characters, counted as shown:
 * a stored token is never cut, and a name (or kind) that would cross the
 * limit is left out whole. Text is cut where the limit falls (before an
 * emoji the limit would split), and a label past the limit is not asked for.
 *
 * With `html`, `content` is HTML text (a notification's body): each name is
 * written escaped, so the text reads as the name when read as HTML once, and
 * the limit counts characters as shown (an entity is one, a tag none) and
 * never cuts inside an entity or a tag.
 */
export function nativeMentionTokensToText(
  content: string, label: (ref: NativeMentionRef) => string | null | undefined, limit?: number,
  options: { html?: boolean } = {},
): string {
  const html = options.html === true;
  const shownLength = html ? htmlShownLength : (text: string) => text.length;
  const end = cutOffTokenStart(content);
  const body = end < content.length ? content.slice(0, end) : content;
  const room = limit === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(limit));
  const labels = new Map<string, string>();
  const chunks: string[] = [];
  let cursor = 0;
  let length = 0;
  /** The limit was reached with more to show. */
  let full = false;
  const addText = (text: string) => {
    const shown = shownLength(text);
    if (length + shown > room) {
      const keep = room - length;
      chunks.push(text.slice(0, html ? htmlCutEnd(text, keep) : wholeCharacterEnd(text, keep)));
      length = room;
      full = true;
    } else {
      chunks.push(text);
      length += shown;
    }
  };
  for (const token of previewTokens(body)) {
    addText(body.slice(cursor, token.start));
    if (full) break;
    const key = token.ref ? nativeMentionKey(token.ref) : '';
    let shown = token.ref ? labels.get(key) : undefined;
    if (shown === undefined) {
      const name = token.ref ? previewName(label(token.ref) ?? '') : '';
      shown = name ? '@' + name : nativeMentionPlaceholder(token.kind);
      if (token.ref) labels.set(key, shown);
    }
    if (length + shown.length > room) {
      full = true;
      break;
    }
    chunks.push(html ? escapeHtmlText(shown) : shown);
    length += shown.length;
    cursor = token.end;
  }
  if (!full) addText(body.slice(cursor));
  const text = chunks.join('');
  return full || end < content.length ? text.trimEnd() : text;
}
