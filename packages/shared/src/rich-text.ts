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
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const OPTIONAL_END_TAGS = new Set([
  'html', 'head', 'body', 'li', 'dt', 'dd', 'p', 'rt', 'rp', 'optgroup', 'option',
  'colgroup', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
]);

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

// Descriptions can also be plain text containing comparisons, type arguments or
// example tags. Recognise complete fragments without interpreting their attributes
// as an editor schema. Keep offsets into the original, never reserialize a merge.
const DESCRIPTION_TAG = /<!--|<(\/?)([a-z][\w:.-]*)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
const ATTRIBUTE = /\s([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g;
const EMPHASIS = new Set(['b', 'strong', 'i', 'em', 's']);
const INLINE_FORMATTING = new Set([...EMPHASIS, 'a', 'span', 'code']);
// Metadata and elements the task reader removes with their contents can
// accompany an import, but on their own they would leave a blank description.
const NON_CONTENT_ROOTS = new Set([
  ...OMIT_CONTENT_TAGS, 'head', 'title', 'audio', 'video', 'iframe', 'math', 'svg',
  'noembed', 'noframes', 'plaintext', 'selectedcontent', 'xmp',
  'area', 'base', 'br', 'col', 'embed', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

type DescriptionTag = { name: string; start: number; end: number; closing: boolean; single: boolean; paired: boolean };

// Preserve literal code examples such as a script, an event handler, or an empty
// image tag. This is not a sanitizer. The reader still sanitizes every fragment.
function literalExample(name: string, raw: string) {
  if (name === 'script' || name === 'iframe') return true;
  let image = false, checkbox = false;
  for (const item of raw.matchAll(ATTRIBUTE)) {
    const key = item[1]!.toLowerCase();
    const value = item[2] ?? item[3] ?? item[4] ?? '';
    if (key.startsWith('on') || ((key === 'href' || key === 'src') && /^\s*javascript:/i.test(value))) return true;
    if (EMPHASIS.has(name) && key.includes('-') && !/^(?:aria|data)-/.test(key)) return true;
    if ((key === 'src' || key === 'srcset') && value) image = true;
    if (key === 'type' && value.toLowerCase() === 'checkbox') checkbox = true;
  }
  return (name === 'img' && !image) || (name === 'input' && !checkbox);
}

function descriptionTags(value: string): DescriptionTag[] | null {
  if (!value.startsWith('<') || !value.endsWith('>')) return null;
  const tags: DescriptionTag[] = [];
  const opened: DescriptionTag[] = [];
  const counts = new Map<string, number>();
  const pattern = new RegExp(DESCRIPTION_TAG);
  let hasContentRoot = false;
  for (let match; (match = pattern.exec(value));) {
    const start = match.index;
    if (match[0] === '<!--') {
      const end = value.indexOf('-->', pattern.lastIndex);
      if (end < 0) break;
      pattern.lastIndex = end + 3;
      tags.push({ name: '#comment', start, end: pattern.lastIndex, closing: false, single: true, paired: true });
      continue;
    }
    const name = match[2]!.toLowerCase();
    const closing = !!match[1];
    const attrs = match[3]!;
    // In HTML the slash in href=guide/ belongs to the URL. Only foreign
    // elements (for example SVG paths) use XML self-closing syntax.
    const foreign = counts.get('svg') || counts.get('math') || name === 'svg' || name === 'math' || name.includes(':');
    const single = VOID_TAGS.has(name) || (Boolean(foreign) && attrs.endsWith('/'));
    if (closing && (single || attrs.trim())) continue;
    // Deft also stores plain words inside bare paragraphs. In a structured
    // import, leave even unsupported elements intact for the protected reader.
    const plain = !opened.length || (opened.length === 1 && value.startsWith('<p>', opened[0]!.start));
    if (!closing && plain && literalExample(name, attrs)) continue;
    // A bare type argument can also spell an element with no closing tag,
    // e.g. List<Link>. Real line breaks can directly follow a word.
    if (plain && !closing && !attrs && /\w/.test(value[start - 1] ?? '')
      && (single || OPTIONAL_END_TAGS.has(name)) && !['br', 'wbr', 'hr'].includes(name)) continue;
    const tag = { name, start, end: pattern.lastIndex, closing, single, paired: single };
    // Only a top-level HTML element identifies an import. A component such as
    // <Button> or an XML wrapper can itself contain familiar HTML tags.
    if (!opened.length && !closing && HTML_ELEMENTS.has(name) && !NON_CONTENT_ROOTS.has(name)
      && !/^[A-Z][a-z]/.test(match[2]!)) hasContentRoot = true;
    if (closing) {
      if (!counts.get(name)) continue;
      // Unmatched openings are text. Each is visited at most once.
      while (opened.length) {
        const open = opened.pop()!;
        counts.set(open.name, counts.get(open.name)! - 1);
        if (open.name !== name) {
          // HTML permits e.g. <td>One<td>Two without explicit closing tags.
          // These belong to the enclosing block and add no depth of their own.
          if (OPTIONAL_END_TAGS.has(open.name)) open.paired = open.single = true;
          continue;
        }
        open.paired = tag.paired = true;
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
  if (!hasContentRoot || !first?.paired || first.start !== 0 || !last?.paired || last.end !== value.length) return null;
  // A stand-alone formatting example or a line break is still plain text.
  // Clipboard wrappers can carry metadata or contain a complete block.
  if (first.name === 'br') return null;
  if (INLINE_FORMATTING.has(first.name)) {
    const attrs = value.slice(0, first.end);
    const metadata = [...attrs.matchAll(ATTRIBUTE)].some(item => !/^(?:href|style)$/i.test(item[1]!));
    const end = tags.find(tag => tag.closing && tag.name === first.name)?.start ?? 0;
    if (!metadata && !tags.some(tag => tag.paired && tag.start < end && BLOCK_TAGS.has(tag.name))) return null;
  }
  return tags;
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
    // Paragraph separators in plain and rich versions must compare equally.
    // Keep whitespace around clipboard comments, metadata and other imports.
    const separator = !depth && blocks.at(-1)?.endsWith('</p>') && trimmed.startsWith('<p>', tag.start);
    if (!separator || between.trim()) block += between.replace(/</g, '&lt;');
    block += trimmed.slice(tag.start, tag.end);
    copied = tag.end;
    if (!tag.single) depth += tag.closing ? -1 : 1;
    if (!depth) { blocks.push(block); block = ''; }
  }
  return blocks;
}

/** Whole editor blocks for conflict resolution. Never parse unwrapped text as HTML. */
export function taskDescriptionBlocks(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const blocks = richDescriptionBlocks(trimmed);
  if (!blocks) return plainTextBlocks(trimmed);
  // Recognise a fragment without its surrounding whitespace. Keep those bytes
  // attached to the original blocks when both versions are saved together.
  if (value !== trimmed) {
    const offset = value.indexOf(trimmed);
    const last = blocks.length - 1;
    blocks[0] = value.slice(0, offset) + blocks[0]!;
    blocks[last] = blocks[last]! + value.slice(offset + trimmed.length);
  }
  return blocks;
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

/**
 * A description as plain text that keeps its shape: a gap between paragraphs and a dash before each list item. Its
 * formatting, links and pictures are left out. plainTextToHtml(result) reads the same again.
 */
export function descriptionToPlainText(value: string | null | undefined): string {
  if (!value) return '';
  const blocks = richDescriptionBlocks(value.trim());
  if (!blocks) return value;
  const marked = blocks.join('')
    .replace(/<\/p>\s*<p(?:\s[^>]*)?>/gi, '</p>\uE000<p>')
    .replace(/<li(?:\s(?:"[^"]*"|'[^']*'|[^>"'])*)?>/gi, '$&\uE001');
  return htmlToText(marked, { blockSeparator: '\n' })
    .replace(/\s*\uE000\s*/g, '\n\n')
    .replace(/\uE001\s*/g, '- ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A picture can be the entire description, even though it has no plain text. */
export function hasTaskDescription(value: string | null | undefined): boolean {
  if (!value) return false;
  return Boolean(taskDescriptionText(value).trim() || descriptionTags(value.trim())?.some(tag => tag.name === 'img'));
}

/** Whether a message or note written as HTML shows nothing: no words, and nothing that stands for itself. */
export function isBlankHtml(html: string): boolean {
  if (/<(?:img|hr|video|audio|iframe)\b/i.test(html)) return false;
  return htmlToText(html, { keepTypeArguments: true }).replace(/[\s\u200b-\u200d\u2060\ufeff]/g, '') === '';
}
