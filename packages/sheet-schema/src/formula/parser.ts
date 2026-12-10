// Recursive-descent formula parser with strict depth cap (spec §2.3).
import { parseA1Ref } from '../ids.js';
import { SHEET_LIMITS } from '../limits.js';
import type { SheetErrorCode } from '../types.js';
import { decodeStringToken, FormulaSyntaxError, tokenizeFormula, type Token } from './lexer.js';

export type A1RefNode = {
  type: 'a1_ref';
  rowIndex: number;
  colIndex: number;
  absRow: boolean;
  absCol: boolean;
};

export type StableRefNode = {
  type: 'stable_ref';
  rowId: string;
  colId: string;
  absRow: boolean;
  absCol: boolean;
};

export type CellRefNode = A1RefNode | StableRefNode;

export type FormulaAst =
  | { type: 'number'; value: number }
  | { type: 'string'; value: string }
  | { type: 'boolean'; value: boolean }
  | { type: 'error'; code: SheetErrorCode }
  | A1RefNode
  | StableRefNode
  | { type: 'range'; start: CellRefNode; end: CellRefNode }
  | { type: 'unary'; op: '+' | '-' | '%'; operand: FormulaAst }
  | {
      type: 'binary';
      op: '+' | '-' | '*' | '/' | '^' | '&' | '=' | '<>' | '<' | '<=' | '>' | '>=';
      left: FormulaAst;
      right: FormulaAst;
    }
  | { type: 'call'; name: string; args: FormulaAst[] };

const STABLE_PARTS_RE = /^#\{(!?)(r[0-9A-Za-z]{1,12}):(!?)(c[0-9A-Za-z]{1,12})\}$/;

export function parseStableRefToken(text: string): StableRefNode | null {
  const m = STABLE_PARTS_RE.exec(text);
  if (!m) return null;
  return {
    type: 'stable_ref',
    absRow: m[1] === '!',
    rowId: m[2]!,
    absCol: m[3] === '!',
    colId: m[4]!,
  };
}

class Parser {
  private pos = 0;
  private depth = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos]!;
  }

  private next(): Token {
    const t = this.tokens[this.pos]!;
    if (this.pos < this.tokens.length - 1) this.pos += 1;
    return t;
  }

  private enter(): void {
    this.depth += 1;
    if (this.depth > SHEET_LIMITS.maxFormulaDepth) {
      throw new FormulaSyntaxError('#LIMIT!', `Formula nesting exceeds depth ${SHEET_LIMITS.maxFormulaDepth}`);
    }
  }

  private leave(): void {
    this.depth -= 1;
  }

  parse(): FormulaAst {
    const expr = this.parseComparison();
    if (this.peek().kind !== 'eof') {
      throw new FormulaSyntaxError('#PARSE!', `Unexpected token '${this.peek().text}'`);
    }
    assertAstDepth(expr, SHEET_LIMITS.maxFormulaDepth);
    return expr;
  }

  private parseComparison(): FormulaAst {
    let left = this.parseConcat();
    while (this.peek().kind === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes(this.peek().text)) {
      const op = this.next().text as '=' | '<>' | '<' | '<=' | '>' | '>=';
      const right = this.parseConcat();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  private parseConcat(): FormulaAst {
    let left = this.parseAddSub();
    while (this.peek().kind === 'op' && this.peek().text === '&') {
      this.next();
      const right = this.parseAddSub();
      left = { type: 'binary', op: '&', left, right };
    }
    return left;
  }

  private parseAddSub(): FormulaAst {
    let left = this.parseMulDiv();
    while (this.peek().kind === 'op' && (this.peek().text === '+' || this.peek().text === '-')) {
      const op = this.next().text as '+' | '-';
      const right = this.parseMulDiv();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  private parseMulDiv(): FormulaAst {
    let left = this.parsePower();
    while (this.peek().kind === 'op' && (this.peek().text === '*' || this.peek().text === '/')) {
      const op = this.next().text as '*' | '/';
      const right = this.parsePower();
      left = { type: 'binary', op, left, right };
    }
    return left;
  }

  private parsePower(): FormulaAst {
    let left = this.parseUnary();
    while (this.peek().kind === 'op' && this.peek().text === '^') {
      this.next();
      const right = this.parseUnary();
      left = { type: 'binary', op: '^', left, right };
    }
    return left;
  }

  private parseUnary(): FormulaAst {
    if (this.peek().kind === 'op' && (this.peek().text === '+' || this.peek().text === '-')) {
      this.enter();
      try {
        const op = this.next().text as '+' | '-';
        const operand = this.parseUnary();
        return { type: 'unary', op, operand };
      } finally {
        this.leave();
      }
    }
    let expr = this.parseRangeOrPrimary();
    while (this.peek().kind === 'percent') {
      this.next();
      expr = { type: 'unary', op: '%', operand: expr };
    }
    return expr;
  }

  private parseRangeOrPrimary(): FormulaAst {
    const node = this.parsePrimary();
    if (this.peek().kind === 'colon') {
      if (node.type !== 'a1_ref' && node.type !== 'stable_ref') {
        throw new FormulaSyntaxError('#PARSE!', 'Range operator ":" requires a cell reference on the left');
      }
      this.next();
      const right = this.parsePrimary();
      if (right.type !== 'a1_ref' && right.type !== 'stable_ref') {
        throw new FormulaSyntaxError('#PARSE!', 'Range operator ":" requires a cell reference on the right');
      }
      return { type: 'range', start: node, end: right };
    }
    return node;
  }

  private parsePrimary(): FormulaAst {
    const t = this.peek();

    if (t.kind === 'number') {
      this.next();
      const value = Number(t.text);
      if (!Number.isFinite(value)) return { type: 'error', code: '#NUM!' };
      return { type: 'number', value };
    }

    if (t.kind === 'string') {
      this.next();
      return { type: 'string', value: decodeStringToken(t.text) };
    }

    if (t.kind === 'boolean') {
      this.next();
      return { type: 'boolean', value: t.text === 'TRUE' };
    }

    if (t.kind === 'error') {
      this.next();
      return { type: 'error', code: t.text as SheetErrorCode };
    }

    if (t.kind === 'stable_ref') {
      this.next();
      const ref = parseStableRefToken(t.text);
      if (!ref) throw new FormulaSyntaxError('#PARSE!', `Invalid cell token ${t.text}`);
      return ref;
    }

    if (t.kind === 'a1_ref') {
      this.next();
      const parsed = parseA1Ref(t.text);
      if (!parsed) return { type: 'error', code: '#REF!' };
      return { type: 'a1_ref', ...parsed };
    }

    if (t.kind === 'ident') {
      this.next();
      if (this.peek().kind === 'lparen') {
        this.enter();
        try {
          this.next(); // consume '('
          const args: FormulaAst[] = [];
          if (this.peek().kind !== 'rparen') {
            for (;;) {
              if (this.peek().kind === 'comma' || this.peek().kind === 'rparen') {
                // Omitted optional argument, e.g. XLOOKUP(k, a, b, , 0)
                args.push({ type: 'string', value: '' });
              } else {
                args.push(this.parseComparison());
              }
              if (this.peek().kind === 'comma') {
                this.next();
                continue;
              }
              break;
            }
          }
          if (this.peek().kind !== 'rparen') {
            throw new FormulaSyntaxError('#PARSE!', `Expected ')' in call to ${t.text}`);
          }
          this.next();
          return { type: 'call', name: t.text, args };
        } finally {
          this.leave();
        }
      }
      // Bare unknown identifier -> #NAME?
      return { type: 'error', code: '#NAME?' };
    }

    if (t.kind === 'lparen') {
      this.enter();
      try {
        this.next();
        const inner = this.parseComparison();
        if (this.peek().kind !== 'rparen') {
          throw new FormulaSyntaxError('#PARSE!', "Expected ')'");
        }
        this.next();
        return inner;
      } finally {
        this.leave();
      }
    }

    throw new FormulaSyntaxError('#PARSE!', `Unexpected token '${t.text || 'EOF'}'`);
  }
}

/** Iteratively enforces the AST depth cap across ALL node kinds (including
 * left-associative binary operator chains and repeated postfix `%`). */
function assertAstDepth(root: FormulaAst, maxDepth: number): void {
  const stack: Array<{ node: FormulaAst; depth: number }> = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > maxDepth) {
      throw new FormulaSyntaxError('#LIMIT!', `Formula AST depth exceeds ${maxDepth}`);
    }
    if (node.type === 'unary') {
      stack.push({ node: node.operand, depth: depth + 1 });
    } else if (node.type === 'binary') {
      stack.push({ node: node.left, depth: depth + 1 });
      stack.push({ node: node.right, depth: depth + 1 });
    } else if (node.type === 'call') {
      for (const arg of node.args) {
        stack.push({ node: arg, depth: depth + 1 });
      }
    }
  }
}

/** Parses a formula string (leading `=` optional) into a validated AST. */
export function parseFormula(input: string): FormulaAst {
  const tokens = tokenizeFormula(input);
  return new Parser(tokens).parse();
}
