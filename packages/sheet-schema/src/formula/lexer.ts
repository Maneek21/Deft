// Formula tokenizer for Spreadsheets v1 (supports both A1 and canonical stable-ID tokens).
import { SHEET_LIMITS } from '../limits.js';
import { SHEET_ERROR_CODES, type SheetErrorCode } from '../types.js';

export type TokenKind =
  | 'number'
  | 'string'
  | 'boolean'
  | 'error'
  | 'stable_ref'
  | 'a1_ref'
  | 'ident'
  | 'op'
  | 'lparen'
  | 'rparen'
  | 'comma'
  | 'colon'
  | 'percent'
  | 'eof';

export type Token = {
  kind: TokenKind;
  text: string;
  start: number;
  end: number;
};

const ERROR_SET = new Set<string>(SHEET_ERROR_CODES);
const STABLE_REF_RE = /#\{(!?r[0-9A-Za-z]{1,12}):(!?c[0-9A-Za-z]{1,12})\}/y;
const A1_TOKEN_RE = /\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,5}(?![A-Za-z0-9_(])/y;
const IDENT_RE = /[A-Za-z_][A-Za-z0-9_.]*/y;
const NUMBER_RE = /(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/y;

export class FormulaSyntaxError extends Error {
  constructor(readonly code: '#PARSE!' | '#LIMIT!', message: string) {
    super(message);
    this.name = 'FormulaSyntaxError';
  }
}

/**
 * Tokenizes a formula body (with or without leading `=`).
 * Never uses dynamic RegExp or eval. Rejects formulas over `SHEET_LIMITS.maxFormulaChars`.
 */
export function tokenizeFormula(input: string): Token[] {
  if (input.length > SHEET_LIMITS.maxFormulaChars) {
    throw new FormulaSyntaxError('#LIMIT!', `Formula exceeds ${SHEET_LIMITS.maxFormulaChars} characters`);
  }
  const hasEq = input.charCodeAt(0) === 61; /* '=' */
  const src = hasEq ? input.slice(1) : input;
  const offset = hasEq ? 1 : 0;
  const len = src.length;
  const tokens: Token[] = [];
  let i = 0;

  while (i < len) {
    const code = src.charCodeAt(i);
    if (code === 32 || code === 9 || code === 13 || code === 10) {
      i += 1;
      continue;
    }

    // String literal with "" escape
    if (code === 34 /* '"' */) {
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        if (src.charCodeAt(i) === 34) {
          if (i + 1 < len && src.charCodeAt(i + 1) === 34) {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw new FormulaSyntaxError('#PARSE!', 'Unterminated string literal');
      tokens.push({ kind: 'string', text: src.slice(start, i), start: start + offset, end: i + offset });
      continue;
    }

    // Stable cell ref #{r...:c...} or error literal #DIV/0!, #REF!, etc.
    if (code === 35 /* '#' */) {
      STABLE_REF_RE.lastIndex = i;
      const stable = STABLE_REF_RE.exec(src);
      if (stable) {
        tokens.push({ kind: 'stable_ref', text: stable[0], start: i + offset, end: i + stable[0].length + offset });
        i += stable[0].length;
        continue;
      }
      let matchedErr: SheetErrorCode | null = null;
      for (const err of ERROR_SET) {
        if (i + err.length <= len && src.slice(i, i + err.length).toUpperCase() === err) {
          matchedErr = err as SheetErrorCode;
          break;
        }
      }
      if (matchedErr) {
        tokens.push({ kind: 'error', text: matchedErr, start: i + offset, end: i + matchedErr.length + offset });
        i += matchedErr.length;
        continue;
      }
      throw new FormulaSyntaxError('#PARSE!', `Unexpected '#' at position ${i + offset}`);
    }

    // Numbers
    if ((code >= 48 && code <= 57) || (code === 46 /* '.' */ && i + 1 < len && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57)) {
      NUMBER_RE.lastIndex = i;
      const m = NUMBER_RE.exec(src);
      if (!m) throw new FormulaSyntaxError('#PARSE!', `Invalid number at position ${i + offset}`);
      tokens.push({ kind: 'number', text: m[0], start: i + offset, end: i + m[0].length + offset });
      i += m[0].length;
      continue;
    }

    // Two-character comparison operators
    if ((code === 60 /* '<' */ || code === 62 /* '>' */) && i + 1 < len) {
      const next = src.charCodeAt(i + 1);
      if (next === 61 /* '=' */ || (code === 60 && next === 62 /* '>' */)) {
        tokens.push({ kind: 'op', text: src.slice(i, i + 2), start: i + offset, end: i + 2 + offset });
        i += 2;
        continue;
      }
    }

    // Single-character punctuation & operators
    if (code === 40 /* '(' */) { tokens.push({ kind: 'lparen', text: '(', start: i + offset, end: i + 1 + offset }); i += 1; continue; }
    if (code === 41 /* ')' */) { tokens.push({ kind: 'rparen', text: ')', start: i + offset, end: i + 1 + offset }); i += 1; continue; }
    if (code === 44 /* ',' */) { tokens.push({ kind: 'comma', text: ',', start: i + offset, end: i + 1 + offset }); i += 1; continue; }
    if (code === 58 /* ':' */) { tokens.push({ kind: 'colon', text: ':', start: i + offset, end: i + 1 + offset }); i += 1; continue; }
    if (code === 37 /* '%' */) { tokens.push({ kind: 'percent', text: '%', start: i + offset, end: i + 1 + offset }); i += 1; continue; }
    if (
      code === 43 /* '+' */ || code === 45 /* '-' */ || code === 42 /* '*' */
      || code === 47 /* '/' */ || code === 94 /* '^' */ || code === 38 /* '&' */
      || code === 61 /* '=' */ || code === 60 /* '<' */ || code === 62 /* '>' */
    ) {
      tokens.push({ kind: 'op', text: src[i]!, start: i + offset, end: i + 1 + offset });
      i += 1;
      continue;
    }

    // A1 reference (must come before ident; excludes function calls followed by `(`)
    if (code === 36 /* '$' */ || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      A1_TOKEN_RE.lastIndex = i;
      const a1 = A1_TOKEN_RE.exec(src);
      if (a1) {
        tokens.push({ kind: 'a1_ref', text: a1[0], start: i + offset, end: i + a1[0].length + offset });
        i += a1[0].length;
        continue;
      }
      if (code === 36) throw new FormulaSyntaxError('#PARSE!', `Invalid '$' reference at position ${i + offset}`);
    }

    // Identifier or boolean literal
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 /* '_' */) {
      IDENT_RE.lastIndex = i;
      const m = IDENT_RE.exec(src);
      if (!m) throw new FormulaSyntaxError('#PARSE!', `Invalid identifier at position ${i + offset}`);
      const upper = m[0].toUpperCase();
      if ((upper === 'TRUE' || upper === 'FALSE') && src.charCodeAt(i + m[0].length) !== 40 /* '(' */) {
        tokens.push({ kind: 'boolean', text: upper, start: i + offset, end: i + m[0].length + offset });
      } else {
        tokens.push({ kind: 'ident', text: upper, start: i + offset, end: i + m[0].length + offset });
      }
      i += m[0].length;
      continue;
    }

    throw new FormulaSyntaxError('#PARSE!', `Unexpected character '${src[i]!}' at position ${i + offset}`);
  }

  tokens.push({ kind: 'eof', text: '', start: input.length, end: input.length });
  return tokens;
}

export function decodeStringToken(tokenText: string): string {
  return tokenText.slice(1, -1).replace(/""/g, '"');
}
