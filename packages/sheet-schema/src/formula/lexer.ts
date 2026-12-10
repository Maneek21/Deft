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
const STABLE_REF_RE = /^#\{(!?r[0-9A-Za-z]{1,12}):(!?c[0-9A-Za-z]{1,12})\}/;
const A1_TOKEN_RE = /^\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,5}(?![A-Za-z0-9_(])/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_.]*/;
const NUMBER_RE = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/;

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
  const src = input.startsWith('=') ? input.slice(1) : input;
  const offset = input.startsWith('=') ? 1 : 0;
  const tokens: Token[] = [];
  let i = 0;

  while (i < src.length) {
    const ch = src[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }

    // String literal with "" escape
    if (ch === '"') {
      const start = i;
      i += 1;
      let closed = false;
      while (i < src.length) {
        if (src[i] === '"') {
          if (src[i + 1] === '"') {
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
    if (ch === '#') {
      const rest = src.slice(i);
      const stable = STABLE_REF_RE.exec(rest);
      if (stable) {
        tokens.push({ kind: 'stable_ref', text: stable[0], start: i + offset, end: i + stable[0].length + offset });
        i += stable[0].length;
        continue;
      }
      let matchedErr: SheetErrorCode | null = null;
      for (const err of ERROR_SET) {
        if (rest.toUpperCase().startsWith(err)) {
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
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < src.length && src[i + 1]! >= '0' && src[i + 1]! <= '9')) {
      const m = NUMBER_RE.exec(src.slice(i));
      if (!m) throw new FormulaSyntaxError('#PARSE!', `Invalid number at position ${i + offset}`);
      tokens.push({ kind: 'number', text: m[0], start: i + offset, end: i + m[0].length + offset });
      i += m[0].length;
      continue;
    }

    // Two-character comparison operators
    const two = src.slice(i, i + 2);
    if (two === '<>' || two === '<=' || two === '>=') {
      tokens.push({ kind: 'op', text: two, start: i + offset, end: i + 2 + offset });
      i += 2;
      continue;
    }

    // Single-character punctuation & operators
    if (ch === '(') { tokens.push({ kind: 'lparen', text: ch, start: i + offset, end: i + 1 + offset }); i += 1; continue; }
    if (ch === ')') { tokens.push({ kind: 'rparen', text: ch, start: i + offset, end: i + 1 + offset }); i += 1; continue; }
    if (ch === ',') { tokens.push({ kind: 'comma', text: ch, start: i + offset, end: i + 1 + offset }); i += 1; continue; }
    if (ch === ':') { tokens.push({ kind: 'colon', text: ch, start: i + offset, end: i + 1 + offset }); i += 1; continue; }
    if (ch === '%') { tokens.push({ kind: 'percent', text: ch, start: i + offset, end: i + 1 + offset }); i += 1; continue; }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '^' || ch === '&' || ch === '=' || ch === '<' || ch === '>') {
      tokens.push({ kind: 'op', text: ch, start: i + offset, end: i + 1 + offset });
      i += 1;
      continue;
    }

    // A1 reference (must come before ident; excludes function calls followed by `(`)
    if (ch === '$' || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) {
      const rest = src.slice(i);
      const a1 = A1_TOKEN_RE.exec(rest);
      if (a1) {
        tokens.push({ kind: 'a1_ref', text: a1[0], start: i + offset, end: i + a1[0].length + offset });
        i += a1[0].length;
        continue;
      }
      if (ch === '$') throw new FormulaSyntaxError('#PARSE!', `Invalid '$' reference at position ${i + offset}`);
    }

    // Identifier or boolean literal
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      const m = IDENT_RE.exec(src.slice(i));
      if (!m) throw new FormulaSyntaxError('#PARSE!', `Invalid identifier at position ${i + offset}`);
      const upper = m[0].toUpperCase();
      if ((upper === 'TRUE' || upper === 'FALSE') && src[i + m[0].length] !== '(') {
        tokens.push({ kind: 'boolean', text: upper, start: i + offset, end: i + m[0].length + offset });
      } else {
        tokens.push({ kind: 'ident', text: upper, start: i + offset, end: i + m[0].length + offset });
      }
      i += m[0].length;
      continue;
    }

    throw new FormulaSyntaxError('#PARSE!', `Unexpected character '${ch}' at position ${i + offset}`);
  }

  tokens.push({ kind: 'eof', text: '', start: input.length, end: input.length });
  return tokens;
}

export function decodeStringToken(tokenText: string): string {
  return tokenText.slice(1, -1).replace(/""/g, '"');
}
