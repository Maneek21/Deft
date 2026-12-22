export type HtmlToTextOptions = {
  /**
   * Separator emitted for <br>, <hr>, and closing block tags.
   * Plain previews normally use a space; line-oriented views use "\n".
   */
  blockSeparator?: string;
  /**
   * Separator emitted for inline tags.
   * Inline formatting must not split words, so the default is "".
   */
  inlineSeparator?: string;
  /** Plain previews can contain unescaped type arguments, e.g. Array<string>. */
  keepTypeArguments?: boolean;
};

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

const OMIT_CONTENT_TAGS = new Set(['noscript', 'script', 'style', 'template']);

const DESCRIPTION_BLOCKS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'blockquote', 'pre', 'table', 'hr', 'details', 'div', 'figure', 'img',
  'dl', 'article', 'section', 'aside', 'header', 'footer', 'main', 'address',
]);
const DESCRIPTION_TAGS = new Set([
  ...DESCRIPTION_BLOCKS, 'li', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'colgroup', 'col', 'caption',
  'a', 'b', 'br', 'code', 'del', 'em', 'figcaption', 'i', 'input', 'kbd', 'label', 'mark', 's', 'span', 'strike',
  'strong', 'sub', 'summary', 'sup', 'u', 'abbr', 'small', 'time', 'dt', 'dd', 'q', 'cite', 'samp', 'ins',
]);
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'col']);

// Previews can also contain pasted HTML, including legacy elements the editor never emits.
const HTML_ELEMENTS = new Set([
  ...BLOCK_TAGS, ...DESCRIPTION_TAGS, ...OMIT_CONTENT_TAGS,
  'abbr', 'area', 'audio', 'base', 'bdi', 'bdo', 'body', 'button', 'canvas', 'cite', 'data', 'datalist',
  'dfn', 'dialog', 'embed', 'fieldset', 'head', 'hgroup', 'html', 'iframe', 'ins', 'legend', 'link', 'map',
  'math', 'menu', 'meta', 'meter', 'object', 'optgroup', 'option', 'output', 'picture', 'progress', 'q', 'rp',
  'rt', 'ruby', 'samp', 'search', 'select', 'selectedcontent', 'slot', 'small', 'source', 'svg', 'textarea',
  'time', 'title', 'track', 'var', 'video', 'wbr',
  'acronym', 'applet', 'basefont', 'bgsound', 'big', 'blink', 'center', 'dir', 'font', 'frame', 'frameset',
  'isindex', 'keygen', 'listing', 'marquee', 'menuitem', 'multicol', 'nextid', 'nobr', 'noembed', 'noframes',
  'param', 'plaintext', 'rb', 'rtc', 'spacer', 'tt', 'xmp',
]);

const NAMED_ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
};

const ENTITY_PATTERN = /&(?:nbsp|amp|lt|gt|quot|apos|#39|#[0-9]+|#x[0-9a-fA-F]+);/g;

type ParsedTag = {
  end: number;
  name: string | null;
  closing: boolean;
};

/**
 * Decode exactly one HTML-entity layer.
 *
 * String#replace scans the original input once, so a replacement such as
 * "&amp;lt;" becomes "&lt;" and is not decoded again into "<".
 */
export function decodeHtmlEntitiesOnce(value: string): string {
  return value.replace(ENTITY_PATTERN, (entity) => {
    const named = NAMED_ENTITIES[entity];
    if (named !== undefined) return named;

    const isHex = entity.startsWith('&#x');
    const digits = entity.slice(isHex ? 3 : 2, -1);
    const codePoint = Number.parseInt(digits, isHex ? 16 : 10);
    if (
      !Number.isInteger(codePoint) ||
      codePoint < 0 ||
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return entity;
    }
    return String.fromCodePoint(codePoint);
  });
}

function createTagEndFinder(value: string): (start: number) => number {
  let suffixEnds: Int32Array | undefined;
  return (start) => {
    if (suffixEnds) return suffixEnds[start]!;

    let quote = '';
    for (let i = start + 1; i < value.length; i += 1) {
      const char = value[i]!;
      if (quote) {
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        return i;
      }
    }

    // Complete tags consume their scan. After an incomplete tag, index the
    // suffix once so later candidates can start there with a fresh quote state.
    suffixEnds = new Int32Array(value.length);
    let unquoted = -1;
    let singleQuoted = -1;
    let doubleQuoted = -1;
    for (let i = value.length - 1; i >= start; i -= 1) {
      const char = value[i];
      if (char === '"') [unquoted, doubleQuoted] = [doubleQuoted, unquoted];
      else if (char === "'") [unquoted, singleQuoted] = [singleQuoted, unquoted];
      else if (char === '>') unquoted = i;
      else if (char === '<') suffixEnds[i] = unquoted;
    }
    return -1;
  };
}

function parseTag(value: string, start: number, findTagEnd: (start: number) => number): ParsedTag | null {
  if (value[start] !== '<' || start + 1 >= value.length) return null;

  if (value.startsWith('<!--', start)) {
    const commentEnd = value.indexOf('-->', start + 4);
    return {
      end: commentEnd === -1 ? value.length : commentEnd + 3,
      name: null,
      closing: false,
    };
  }

  const first = value[start + 1]!;
  const second = value[start + 2] ?? '';
  const looksLikeTag =
    /[A-Za-z!?]/.test(first) ||
    (first === '/' && /[A-Za-z]/.test(second));
  if (!looksLikeTag) return null;

  const end = findTagEnd(start);
  if (end === -1) return null;

  const raw = value.slice(start + 1, end).trim();
  const closing = raw.startsWith('/');
  const withoutSlash = closing ? raw.slice(1).trimStart() : raw;
  const nameMatch = /^([A-Za-z][A-Za-z0-9:-]*)/.exec(withoutSlash);
  return {
    end: end + 1,
    name: nameMatch?.[1]?.toLowerCase() ?? null,
    closing,
  };
}

function findClosingTag(
  value: string,
  tagName: string,
  start: number,
  findTagEnd: (start: number) => number,
): number {
  const prefix = `</${tagName}`;
  // Check names at the original offsets, including inside other tag-shaped text.
  for (let i = value.indexOf('</', start); i !== -1; i = value.indexOf('</', i + 2)) {
    const nameEnd = i + prefix.length;
    if (value.slice(i, nameEnd).toLowerCase() !== prefix) continue;
    if (/[A-Za-z0-9:-]/.test(value[nameEnd] ?? '')) continue;
    const end = findTagEnd(i);
    if (end !== -1) return end + 1;
  }
  return value.length;
}

// Each argument starts a list or follows a comma. Space-separated HTML attributes cannot match.
const TYPE_ARGUMENT = /(?:<|, *)([A-Za-z]\w*)/y;

/** Read a whole list, including nested lists such as Pair<Set<K>, V>. The
 * HTML scanner stops at the first '>', which need not close the outer list. */
function typeArgumentEnd(value: string, start: number, previous: string | undefined, failed?: Set<number>): number {
  if (!previous || !/\w/.test(previous) || value[start] !== '<' || failed?.has(start)) return -1;
  const opened: number[] = [];
  let i = start;
  while (i < value.length) {
    TYPE_ARGUMENT.lastIndex = i;
    const name = TYPE_ARGUMENT.exec(value)?.[1];
    if (!name) break;
    const first = i === start;
    if (value[i] === '<') opened.push(i);
    i = TYPE_ARGUMENT.lastIndex;
    if (value[i] === '<') continue;
    while (value[i] === ' ') i++;
    // Only a single name can be a tag. A comma or another '<' rules that
    // out, even for names like A and Map that also name HTML elements.
    if (first && value[i] === '>') {
      const tag = name.toLowerCase();
      if (HTML_ELEMENTS.has(tag)) {
        if (!/^[A-Z][a-z]/.test(name) || tag === 'br' || OMIT_CONTENT_TAGS.has(tag)) return -1;
        // Keep paired formatting such as word<Section>text</Section> as markup.
        const next = value.indexOf('<', i + 1);
        if (next >= 0 && value.slice(next, next + tag.length + 3).toLowerCase() === `</${tag}>`) return -1;
      }
    }
    while (value[i] === '>') {
      opened.pop();
      i++;
      if (!opened.length) return i;
      while (value[i] === ' ') i++;
    }
    if (value[i] !== ',') break;
  }
  // After an unfinished list, do not scan the same suffix again at each nested opening.
  if (failed && opened.length > 1) for (const at of opened) failed.add(at);
  return -1;
}

export function isTypeArgument(previous: string | undefined, fragment: string): boolean {
  return typeArgumentEnd(fragment, 0, previous) === fragment.length;
}

/** Markdown may parse only the inner <A> in Pair<Array<A>, V> as HTML.
 * Mark the openings in complete lists so both Markdown readers see the outer context. */
export function markdownTypeArguments(value: string): Set<number> {
  const starts = new Set<number>();
  const failed = new Set<number>();
  let end = -1;
  for (let at = value.indexOf('<'); at !== -1; at = value.indexOf('<', at + 1)) {
    if (at >= end) end = typeArgumentEnd(value, at, value[at - 1], failed);
    if (at < end) starts.add(at);
  }
  return starts;
}

/**
 * Convert HTML-ish rich text to text without using a tag-deletion regex.
 *
 * The scanner respects quoted ">" characters in attributes, removes comments,
 * and omits script/style/template/noscript bodies. Entity decoding happens once
 * after structural extraction.
 */
export function htmlToText(value: string, options: HtmlToTextOptions = {}): string {
  const blockSeparator = options.blockSeparator ?? ' ';
  const inlineSeparator = options.inlineSeparator ?? '';
  const output: string[] = [];
  const findTagEnd = createTagEndFinder(value);
  const failedTypes = options.keepTypeArguments ? new Set<number>() : null;
  let mentionEnd = -1;
  let mentionSeparator = -1;

  const appendSeparator = (separator: string) => {
    if (!separator || output.length === 0) return;
    if (output[output.length - 1]!.endsWith(separator)) return;
    output.push(separator);
  };

  let index = 0;
  while (index < value.length) {
    if (value[index] !== '<') {
      output.push(value[index]!);
      index += 1;
      continue;
    }

    if (value.startsWith('<@', index)) {
      const idStart = index + 2;
      if (mentionEnd < idStart) {
        const end = value.indexOf('>', idStart);
        mentionEnd = end === -1 ? value.length : end;
      }
      if (mentionSeparator < idStart && mentionEnd < value.length) {
        const separator = value.indexOf('|', idStart);
        mentionSeparator = separator === -1 ? value.length : separator;
      }
      if (mentionEnd < value.length && idStart < mentionSeparator && mentionSeparator + 1 < mentionEnd) {
        output.push(`@${value.slice(mentionSeparator + 1, mentionEnd)}`);
        index = mentionEnd + 1;
        continue;
      }
    }

    const tag = parseTag(value, index, findTagEnd);
    if (!tag) {
      output.push('<');
      index += 1;
      continue;
    }

    const tagName = tag.name;
    if (tagName && !tag.closing && OMIT_CONTENT_TAGS.has(tagName)) {
      index = findClosingTag(value, tagName, tag.end, findTagEnd);
      appendSeparator(blockSeparator);
      continue;
    }

    const isBlockBoundary = tagName === 'br' || tagName === 'hr' || Boolean(tagName && BLOCK_TAGS.has(tagName));
    if (failedTypes && !tag.closing && tagName) {
      const end = typeArgumentEnd(value, index, value[index - 1], failedTypes);
      if (end !== -1) {
        output.push(value.slice(index, end));
        index = end;
        continue;
      }
    }
    appendSeparator(isBlockBoundary ? blockSeparator : inlineSeparator);
    index = tag.end;
  }

  return decodeHtmlEntitiesOnce(output.join(''));
}

// Recognize editor and imported blocks before checking for editor support. A type parameter,
// a comparison and an unmatched inline tag are words, even inside a paragraph.
const EDITOR_TAG = /<(\/?)([a-z][a-z0-9]*)((?:\s+(?:[a-z][a-z0-9-]*=(?:"[^"]*"|'[^']*')|checked|open|disabled|data-callout))*)\s*(\/?)>/g;
const EDITOR_ATTRIBUTE = /\s([a-z][a-z0-9-]*)(?:=(?:"([^"]*)"|'([^']*)'))?/g;
const TAG_ATTRIBUTES: Record<string, string[]> = {
  a: ['href', 'target', 'rel', 'referrerpolicy', 'hreflang'],
  img: ['src', 'alt', 'width', 'height', 'loading', 'decoding', 'srcset', 'sizes', 'referrerpolicy', 'crossorigin', 'fetchpriority'],
  div: ['data-callout'], blockquote: ['cite'], q: ['cite'], time: ['datetime'],
  ol: ['start', 'type'], li: ['value'], input: ['type', 'checked', 'disabled'], details: ['open', 'name'],
  td: ['rowspan', 'colspan', 'colwidth', 'headers'], th: ['rowspan', 'colspan', 'colwidth', 'headers', 'scope', 'abbr'], col: ['width', 'span'],
};
function editorAttributes(name: string, raw: string): boolean {
  let hasImageSource = false;
  let isCheckbox = false;
  for (const match of raw.matchAll(EDITOR_ATTRIBUTE)) {
    const key = match[1]!;
    const value = match[2] ?? match[3] ?? '';
    if (match[2] === undefined && match[3] === undefined && !TAG_ATTRIBUTES[name]?.includes(key)) return false;
    // Recognition is separate from rendering. Preserve the original declaration
    // for comparison and merging. Task previews strip styles before display.
    if (!key.startsWith('data-') && !key.startsWith('aria-')
        && !['class', 'id', 'style', 'contenteditable', 'title', 'role', 'dir', 'lang'].includes(key)
        && !TAG_ATTRIBUTES[name]?.includes(key)) return false;
    if (key === 'href' && !/^(?:https?:|mailto:|tel:|\/|#)/i.test(value)) return false;
    if (key === 'src' && !/^(?:https?:|\/|data:image\/(?:png|gif|jpeg|webp);base64,)/i.test(value)) return false;
    if (key === 'src' && value) hasImageSource = true;
    if (key === 'type' && name === 'input') {
      if (value !== 'checkbox') return false;
      isCheckbox = true;
    }
  }
  return (name !== 'input' || isCheckbox) && (name !== 'img' || hasImageSource);
}

type EditorTag = { name: string; start: number; end: number; closing: boolean; paired: boolean };

function descriptionTags(value: string): EditorTag[] | null {
  if (!value.startsWith('<') || !value.endsWith('>')) return null;
  const tags: EditorTag[] = [];
  const opened: EditorTag[] = [];
  const counts = new Map<string, number>();
  for (const match of value.matchAll(EDITOR_TAG)) {
    const [source, slash, name, attrs, selfClosing] = match;
    if (!name || !DESCRIPTION_TAGS.has(name) || !editorAttributes(name, attrs!)) continue;
    const single = VOID_TAGS.has(name);
    if ((selfClosing && !single) || (slash && (single || attrs))) continue;
    const tag = { name, start: match.index!, end: match.index! + source.length, closing: !!slash, paired: single };
    if (slash) {
      if (!counts.get(name)) continue;
      // Unmatched openings are text. Each is visited at most once.
      while (opened.length) {
        const start = opened.pop()!;
        counts.set(start.name, counts.get(start.name)! - 1);
        if (start.name !== name) continue;
        start.paired = tag.paired = true;
        break;
      }
    } else if (!single) {
      if (name === 'p' && counts.get(name)) continue;
      opened.push(tag);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    tags.push(tag);
  }
  const first = tags[0], last = tags[tags.length - 1];
  return first?.start === 0 && first.paired && DESCRIPTION_BLOCKS.has(first.name)
    && last?.end === value.length && last.paired ? tags : null;
}

export function isRichText(value: string): boolean {
  return descriptionTags(value.trim()) !== null;
}

/** Plain text as HTML that reads the same: an empty line starts a paragraph and every other line break stays one. */
export function plainTextToHtml(value: string): string {
  return plainTextBlocks(value).join('');
}

function plainTextBlocks(value: string): string[] {
  const escaped = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').trim();
  if (!escaped) return [];
  return escaped
    .split(/\r?\n(?:[^\S\n]*\n)+/)
    .map((paragraph) => `<p>${paragraph.replace(/\r?\n/g, '<br>')}</p>`);
}

function richDescriptionBlocks(trimmed: string): string[] | null {
  const tags = descriptionTags(trimmed);
  if (!tags) return null;
  const blocks: string[] = [];
  let copied = 0;
  let depth = 0;
  let block = '';
  for (const tag of tags) {
    if (!tag.paired) continue;
    const between = trimmed.slice(copied, tag.start);
    if (depth || between.trim() || !DESCRIPTION_BLOCKS.has(tag.name)) block += between.replace(/</g, '&lt;');
    block += trimmed.slice(tag.start, tag.end);
    copied = tag.end;
    if (!VOID_TAGS.has(tag.name)) depth += tag.closing ? -1 : 1;
    if (!depth) { blocks.push(block); block = ''; }
  }
  return blocks;
}

/** Whole editor blocks for conflict resolution. Never parse unwrapped text as HTML. */
export function taskDescriptionBlocks(value: string): string[] {
  const trimmed = value.trim();
  return trimmed ? richDescriptionBlocks(trimmed) ?? plainTextBlocks(trimmed) : [];
}

/** Still untrusted: show the result through the editor or a sanitizer. */
export function taskDescriptionHtml(value: string | null | undefined): string {
  return value ? taskDescriptionBlocks(value).join('') : '';
}

/** For calendars and text previews. Plain input (including entity-shaped text) is already text. */
export function taskDescriptionText(value: string | null | undefined): string {
  if (!value) return '';
  const blocks = richDescriptionBlocks(value.trim());
  return blocks ? htmlToText(blocks.join(''), { blockSeparator: '\n' }).trim() : value;
}

/** A picture can be the entire description, even though it has no plain text. */
export function hasTaskDescription(value: string | null | undefined): boolean {
  if (!value) return false;
  return Boolean(taskDescriptionText(value).trim() || descriptionTags(value.trim())?.some(tag => tag.name === 'img'));
}
