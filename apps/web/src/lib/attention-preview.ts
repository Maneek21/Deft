import { htmlToText } from './strip-html';

type Segment = {
  text: string;
  literal: boolean;
};

type DelimChar = '*' | '_' | '~';

type Token =
  | { kind: 'text'; text: string }
  | { kind: 'delim'; char: DelimChar; remaining: number };

const WORD_CHAR = /[\p{L}\p{N}]/u;
const SPACE_CHAR = /\s/;
const ASCII_ALNUM = /[A-Za-z0-9]/;
const DELIM_CHARS: readonly DelimChar[] = ['*', '_', '~'];
const CLOSING_BRACKETS = new Set([')', ']', '}']);
const PATH_SEPS = new Set(['/', '\\']);
const BAD_CLOSE_PREV = new Set(['/', '\\', '(', '[', '{', ',', ';', ':']);
const BAD_CLOSE_NEXT = new Set(['/', '\\', '(', '[', '{']);

function isSpace(ch: string): boolean {
  return ch === '' || SPACE_CHAR.test(ch);
}

function isWord(ch: string): boolean {
  return ch !== '' && WORD_CHAR.test(ch);
}

function isPunct(ch: string): boolean {
  return ch !== '' && !isSpace(ch) && !isWord(ch);
}

function stripBlockPrefixes(line: string): string {
  let pos = 0;
  let strippedList = false;

  while (pos < line.length) {
    let p = pos;
    while (p < line.length && (line[p] === ' ' || line[p] === '\t')) p += 1;
    if (p >= line.length) return '';

    const ch = line[p]!;
    if (ch === '>' && (line[p + 1] === ' ' || line[p + 1] === '\t')) {
      pos = p + 2;
      continue;
    }

    if (
      !strippedList &&
      (ch === '-' || ch === '*' || ch === '+') &&
      (line[p + 1] === ' ' || line[p + 1] === '\t')
    ) {
      strippedList = true;
      pos = p + 2;
      continue;
    }

    if (ch === '#') {
      let h = p;
      while (h < line.length && line[h] === '#' && h - p < 7) h += 1;
      if (h - p <= 6 && (line[h] === ' ' || line[h] === '\t')) {
        return line.slice(h + 1);
      }
    }

    break;
  }

  return line.slice(pos);
}

function matchOpenFence(line: string): { char: '`' | '~'; length: number } | null {
  let p = 0;
  while (p < line.length && p < 3 && line[p] === ' ') p += 1;
  const ch = line[p];
  if (ch !== '`' && ch !== '~') return null;

  let end = p;
  while (end < line.length && line[end] === ch) end += 1;
  const length = end - p;
  if (length < 3) return null;

  // Fence info strings cannot contain the fence character itself.
  for (let i = end; i < line.length; i += 1) {
    if (line[i] === ch) return null;
  }
  return { char: ch, length };
}

function isClosingFence(line: string, fence: { char: '`' | '~'; length: number }): boolean {
  let p = 0;
  while (p < line.length && p < 3 && line[p] === ' ') p += 1;
  let end = p;
  while (end < line.length && line[end] === fence.char) end += 1;
  if (end - p < fence.length) return false;
  for (let i = end; i < line.length; i += 1) {
    if (line[i] !== ' ' && line[i] !== '\t') return false;
  }
  return true;
}

type CodeSpan = {
  contentStart: number;
  contentEnd: number;
  end: number;
};

/** Pair inline backtick runs of matching length in O(n). */
function indexCodeSpans(line: string): Map<number, CodeSpan> {
  const runs: Array<{ start: number; end: number; next: number }> = [];
  for (let i = 0; i < line.length; ) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    const start = i;
    while (i < line.length && line[i] === '`') i += 1;
    runs.push({ start, end: i, next: -1 });
  }

  const nextByLength = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i]!;
    const len = run.end - run.start;
    const next = nextByLength.get(len);
    if (next !== undefined) run.next = next;
    nextByLength.set(len, i);
  }

  const spans = new Map<number, CodeSpan>();
  let covered = 0;
  for (const run of runs) {
    if (run.start < covered || run.next === -1) continue;
    const close = runs[run.next]!;
    spans.set(run.start, {
      contentStart: run.end,
      contentEnd: close.start,
      end: close.end,
    });
    covered = close.end;
  }
  return spans;
}

function unwrapCodeSpan(line: string, start: number, end: number): string {
  const inner = line.slice(start, end);
  if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && /[^ ]/.test(inner)) {
    return inner.slice(1, -1);
  }
  return inner;
}

/** Match balanced `(...)` outside code spans in O(n) so unclosed `](` never backtracks. */
function indexMatchingParens(line: string, codeSpans: Map<number, CodeSpan>): Map<number, number> {
  const stack: number[] = [];
  const matches = new Map<number, number>();
  for (let i = 0; i < line.length; ) {
    const span = codeSpans.get(i);
    if (span) {
      i = span.end;
      continue;
    }
    const ch = line[i]!;
    if (ch === '(') {
      stack.push(i);
    } else if (ch === ')' && stack.length > 0) {
      matches.set(stack.pop()!, i);
    }
    i += 1;
  }
  return matches;
}

/** Unwrap code spans, Markdown images and links in a single linear pass. */
function extractCodeAndLinks(line: string): Segment[] {
  const codeSpans = indexCodeSpans(line);
  const matchingParens = indexMatchingParens(line, codeSpans);
  const segments: Segment[] = [];
  const bracketStack: Array<{ isImage: boolean; segIndex: number }> = [];

  for (let i = 0; i < line.length; ) {
    const span = codeSpans.get(i);
    if (span) {
      segments.push({ text: unwrapCodeSpan(line, span.contentStart, span.contentEnd), literal: true });
      i = span.end;
      continue;
    }

    const ch = line[i]!;
    if (ch === '!' && line[i + 1] === '[') {
      bracketStack.push({ isImage: true, segIndex: segments.length });
      segments.push({ text: '![', literal: false });
      i += 2;
      continue;
    }
    if (ch === '[') {
      bracketStack.push({ isImage: false, segIndex: segments.length });
      segments.push({ text: '[', literal: false });
      i += 1;
      continue;
    }
    if (ch === ']' && bracketStack.length > 0) {
      const open = bracketStack.pop()!;
      const closeParen = line[i + 1] === '(' ? matchingParens.get(i + 1) : undefined;
      if (closeParen !== undefined && (open.isImage || segments.length > open.segIndex + 1)) {
        segments[open.segIndex] = { text: '', literal: true };
        i = closeParen + 1;
        continue;
      }
      segments.push({ text: ']', literal: false });
      i += 1;
      continue;
    }

    const start = i;
    i += 1;
    while (i < line.length) {
      const c = line[i]!;
      if (c === '`' || c === '[' || c === ']' || (c === '!' && line[i + 1] === '[')) break;
      i += 1;
    }
    segments.push({ text: line.slice(start, i), literal: false });
  }

  return segments.filter((seg) => seg.text.length > 0);
}

/**
 * Match a dunder identifier such as `__init__`, `__main__` or `__tests__` at a
 * non-word boundary so code symbols are kept verbatim instead of treated as bold.
 */
function matchDunderEnd(text: string, start: number, nextAfterSeg: string): number {
  let i = start + 2;
  if (i >= text.length || !ASCII_ALNUM.test(text[i]!)) return -1;

  while (i < text.length) {
    if (ASCII_ALNUM.test(text[i]!)) {
      i += 1;
      continue;
    }
    if (text[i] === '_' && i + 1 < text.length && ASCII_ALNUM.test(text[i + 1]!)) {
      i += 2;
      continue;
    }
    break;
  }

  if (text[i] !== '_' || text[i + 1] !== '_') return -1;
  const after = i + 2 < text.length ? text[i + 2]! : nextAfterSeg;
  if (after === '_' || isWord(after)) return -1;
  return i + 2;
}

function stripEmphasis(segments: Segment[]): string {
  const tokens: Token[] = [];
  const stacks: Record<DelimChar, number[]> = { '*': [], _: [], '~': [] };

  const prevChar = (segIdx: number, pos: number): string => {
    if (pos > 0) return segments[segIdx]!.text[pos - 1]!;
    if (segIdx > 0) {
      const prevSeg = segments[segIdx - 1]!.text;
      return prevSeg[prevSeg.length - 1]!;
    }
    return '';
  };

  const nextChar = (segIdx: number, pos: number): string => {
    const text = segments[segIdx]!.text;
    if (pos < text.length) return text[pos]!;
    if (segIdx + 1 < segments.length) return segments[segIdx + 1]!.text[0]!;
    return '';
  };

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const seg = segments[segIdx]!;
    if (seg.literal) {
      tokens.push({ kind: 'text', text: seg.text });
      continue;
    }

    const text = seg.text;
    const afterSeg = segIdx + 1 < segments.length ? segments[segIdx + 1]!.text[0]! : '';

    for (let i = 0; i < text.length; ) {
      const ch = text[i]!;
      if (ch !== '*' && ch !== '_' && ch !== '~') {
        const start = i;
        i += 1;
        while (i < text.length) {
          const c = text[i]!;
          if (c === '*' || c === '_' || c === '~') break;
          i += 1;
        }
        tokens.push({ kind: 'text', text: text.slice(start, i) });
        continue;
      }

      const start = i;
      while (i < text.length && text[i] === ch) i += 1;
      const len = i - start;
      const prev = prevChar(segIdx, start);

      if (ch === '_' && len === 2 && !isWord(prev) && prev !== '_') {
        const dunderEnd = matchDunderEnd(text, start, afterSeg);
        if (dunderEnd !== -1) {
          tokens.push({ kind: 'text', text: text.slice(start, dunderEnd) });
          i = dunderEnd;
          continue;
        }
      }

      const validLength = ch === '~' ? len === 2 : len >= 1 && len <= 3;
      if (!validLength) {
        tokens.push({ kind: 'text', text: text.slice(start, i) });
        continue;
      }

      const next = nextChar(segIdx, i);
      const canOpen =
        !isWord(prev) &&
        !isSpace(next) &&
        !(isPunct(prev) && (CLOSING_BRACKETS.has(prev) || (isPunct(next) && PATH_SEPS.has(prev))));
      const canClose =
        !isSpace(prev) &&
        !isWord(next) &&
        !(isPunct(prev) && isPunct(next) && (BAD_CLOSE_PREV.has(prev) || BAD_CLOSE_NEXT.has(next)));

      if (!canOpen && !canClose) {
        tokens.push({ kind: 'text', text: text.slice(start, i) });
        continue;
      }

      const tokIdx = tokens.length;
      const tok: Extract<Token, { kind: 'delim' }> = { kind: 'delim', char: ch, remaining: len };
      tokens.push(tok);

      const stack = stacks[ch];
      if (canClose && stack.length > 0) {
        while (tok.remaining > 0 && stack.length > 0) {
          const openIdx = stack[stack.length - 1]!;
          if (openIdx === tokIdx - 1) break;
          const openTok = tokens[openIdx] as Extract<Token, { kind: 'delim' }>;
          const used = Math.min(tok.remaining, openTok.remaining);
          tok.remaining -= used;
          openTok.remaining -= used;
          if (openTok.remaining === 0) stack.pop();

          for (const otherChar of DELIM_CHARS) {
            if (otherChar === ch) continue;
            const otherStack = stacks[otherChar];
            while (otherStack.length > 0 && otherStack[otherStack.length - 1]! > openIdx) {
              otherStack.pop();
            }
          }
        }
      }

      if (canOpen && tok.remaining > 0) {
        stack.push(tokIdx);
      }
    }
  }

  let out = '';
  for (const tok of tokens) {
    if (tok.kind === 'text') {
      out += tok.text;
    } else if (tok.remaining > 0) {
      out += tok.char.repeat(tok.remaining);
    }
  }
  return out;
}

function stripInlineMarkdown(line: string): string {
  if (!line) return '';
  return stripEmphasis(extractCodeAndLinks(line));
}

/**
 * One-line plain text for an Inbox preview: mention tokens (`<@id|Name>`)
 * read as @Name, HTML is dropped, and real Markdown formatting (headings,
 * lists, quotes, code fences/spans, links, images and paired emphasis) is
 * flattened while typed punctuation and code symbols stay intact.
 */
export function attentionPreview(value: string): string {
  if (!value) return '';

  const lines = htmlToText(value, { blockSeparator: '\n' }).split(/\r\n|\r|\n/);
  const parts: string[] = [];
  let fence: { char: '`' | '~'; length: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fence) {
      if (isClosingFence(line, fence)) {
        fence = null;
      } else {
        parts.push(line);
      }
      continue;
    }

    if (i < lines.length - 1) {
      const opened = matchOpenFence(line);
      if (opened) {
        fence = opened;
        continue;
      }
    }

    const stripped = stripInlineMarkdown(stripBlockPrefixes(line));
    if (stripped) parts.push(stripped);
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
