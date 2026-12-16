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

    const isBlockTag = Boolean(tagName && BLOCK_TAGS.has(tagName));
    const isBlockBoundary =
      tagName === 'br' ||
      tagName === 'hr' ||
      isBlockTag;
    appendSeparator(isBlockBoundary ? blockSeparator : inlineSeparator);
    index = tag.end;
  }

  return decodeHtmlEntitiesOnce(output.join(''));
}
