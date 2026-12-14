/**
 * Counts what a source file still does the old way, for ui-tests/ui-debt.test.ts.
 * lib/ui-debt-baseline.json records each file's numbers; they may fall, never rise.
 * Scripts are read with the TypeScript parser, so comments, prose and variable names are not mistaken for code.
 */
import ts from 'typescript';

export type UiDebt = { rawHex: number; smallText: number; uppercase: number; nativeConfirm: number; sparkles: number };
export type UiDebtBaseline = Record<string, Partial<UiDebt>>;

const KINDS = ['rawHex', 'smallText', 'uppercase', 'nativeConfirm', 'sparkles'] as const;

/** The lists people choose their own tag, project and avatar colours from: their data, not interface. */
const USER_PALETTES: Record<string, string> = {
  'components/label-picker.tsx': 'PALETTE',
  'app/(app)/settings/tags/page.tsx': 'TAG_COLORS',
  'components/create-project-modal.tsx': 'PRESET_COLORS',
  'components/project-settings-modal.tsx': 'PRESET_COLORS',
  'app/(app)/settings/agent-employees/create/page.tsx': 'AVATAR_COLORS',
};

// rawHex counts every raw colour: hex, colour functions with numbers in them, and Tailwind's palette.
const HEX = /(?<![&a-zA-Z0-9]|url\(['"]?)#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![a-zA-Z0-9-])/g;
/** "#123" in a sentence is a number. As a colour it stands alone or follows a separator, a length or a line style. */
const BEFORE_A_VALUE = /(^|[[(_,:=]|\b(solid|dashed|dotted|inset)|\d(px|r?em|%)?)\s*$/;
const COLOUR_FUNCTION = /(?<![a-zA-Z])(?:rgba?|hsla?|hwb|oklab|oklch|lab|lch)\(\s*-?[\d.]/g;
const PALETTE_CLASS = /(?<![a-zA-Z0-9])(?:text|bg|border(?:-[trblxyse])?|ring(?:-offset)?|outline|fill|stroke|from|via|to|shadow|decoration|accent|caret|divide|placeholder)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)(?![a-zA-Z0-9])/g;
/** Attributes and keys that hold links and words. */
const NOT_A_COLOUR = /^(href|url|hash|placeholder|title|alt|aria-[\w-]+)$/;

const SIZE_CLASS = /text-\[(?:length:)?(\d*\.?\d+)(px|rem)\]/g;
const SIZE_DECLARATION = /font-size\s*:\s*(\d*\.?\d+)(px|rem)/g;
const SIZE_VALUE = /^\s*(\d*\.?\d+)(px|rem)?\s*(?:!important\s*)?$/;
/** Small text is under 11px, 0.6875rem at the default root size. A size of 0 hides text rather than shrinking it. */
const isSmall = (size: string, unit = 'px') => Number(size) > 0 && Number(size) < (unit === 'rem' ? 0.6875 : 11);

const DIALOGS = /^(confirm|alert|prompt)$/;
const SPARKLE_ICON = /Sparkles?(Icon)?$/;

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
const small = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].filter((m) => isSmall(m[1], m[2])).length;

/** One string or style value; `name` is the attribute, key or CSS property it is written for. */
function read(debt: UiDebt, text: string, name: string) {
  if (!NOT_A_COLOUR.test(name)) {
    debt.rawHex += [...text.matchAll(HEX)].filter((m) => !/^#\d{3,4}$/.test(m[0]) || BEFORE_A_VALUE.test(text.slice(0, m.index))).length
      + count(text, COLOUR_FUNCTION) + count(text, PALETTE_CLASS);
  }
  debt.smallText += small(text, SIZE_CLASS) + small(text, SIZE_DECLARATION);
  const size = /^font-?size$/i.test(name) ? SIZE_VALUE.exec(text) : null;
  if (size && isSmall(size[1], size[2])) debt.smallText += 1;

  if (/^text-?transform$/i.test(name)) {
    debt.uppercase += text.trim() === 'uppercase' ? 1 : 0;
    return;
  }
  debt.uppercase += count(text, /text-transform\s*:\s*uppercase/g);
  // "uppercase" is a class in a class list, not in a sentence: a list is a class attribute or has other utilities.
  const words = text.split(/\s+/).filter(Boolean);
  if (/class/i.test(name) || words.length === 1 || words.some((word) => /[-:[]/.test(word))) {
    debt.uppercase += words.filter((word) => /(^|:)!?uppercase!?$/.test(word) && !word.includes('text-transform')).length;
  }
}

/** The attribute or key a value is written for, looking out through braces, ternaries, `||` and templates. */
function nameFor(node: ts.Node): string {
  let parent = node.parent;
  while (parent && (ts.isJsxExpression(parent) || ts.isConditionalExpression(parent) || ts.isParenthesizedExpression(parent)
    || ts.isTemplateExpression(parent) || ts.isTemplateSpan(parent)
    || (ts.isBinaryExpression(parent) && /^(\|\||&&|\?\?|\+)$/.test(parent.operatorToken.getText())))) {
    parent = parent.parent;
  }
  return parent && (ts.isPropertyAssignment(parent) || ts.isJsxAttribute(parent)) ? parent.name.getText().replace(/['"]/g, '') : '';
}

function readScript(debt: UiDebt, source: string, file: string) {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.TSX;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const icons = new Set(['Sparkles']);
  const declared = new Set<string>();
  const collect = (node: ts.Node) => {
    if (ts.isImportSpecifier(node) && SPARKLE_ICON.test((node.propertyName ?? node.name).text)) icons.add(node.name.text);
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) || ts.isFunctionDeclaration(node)
      || ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node))
      && node.name && ts.isIdentifier(node.name)) declared.add(node.name.text);
    ts.forEachChild(node, collect);
  };
  collect(tree);

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node) || ts.isJsxClosingElement(node)) return;
    if (ts.isVariableDeclaration(node) && node.name.getText() === USER_PALETTES[file]) return;

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const name = nameFor(node);
      read(debt, node.text, name);
      if (/icon/i.test(name) && SPARKLE_ICON.test(node.text)) debt.sparkles += 1;
    } else if (ts.isNumericLiteral(node)) {
      if (/^font-?size$/i.test(nameFor(node)) && isSmall(node.text)) debt.smallText += 1;
    } else if (ts.isCallExpression(node)) {
      const called = node.expression;
      // The browser's own dialog: by way of window, or a bare name this file does not declare or import.
      if (ts.isIdentifier(called) && DIALOGS.test(called.text) && !declared.has(called.text)) debt.nativeConfirm += 1;
      if (ts.isPropertyAccessExpression(called) && /^(window|globalThis)$/.test(called.expression.getText())
        && DIALOGS.test(called.name.text)) debt.nativeConfirm += 1;
      // d3 writes sizes as .attr('font-size', '9px').
      const [property, value] = node.arguments;
      if (property && value && ts.isStringLiteral(property) && property.text === 'font-size' && ts.isStringLiteral(value)) {
        read(debt, value.text, 'font-size');
      }
    } else if (ts.isIdentifier(node) && icons.has(node.text)) {
      const parent = node.parent;
      const isKey = (ts.isPropertyAssignment(parent) || ts.isJsxAttribute(parent) || ts.isPropertyAccessExpression(parent))
        && parent.name === node;
      if (!isKey) debt.sparkles += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
}

function readStylesheet(debt: UiDebt, source: string) {
  // Comments go; strings are kept, so that "/*" inside one opens nothing.
  const css = source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\//g, (_, text) => text ?? ' ');
  for (const [, property, value] of css.matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g)) read(debt, value, property);
  for (const [, classes] of css.matchAll(/@apply\s+([^;}]+)/g)) read(debt, classes, 'className');
}

export function countUiDebt(source: string, file = 'source.tsx'): UiDebt {
  const debt: UiDebt = { rawHex: 0, smallText: 0, uppercase: 0, nativeConfirm: 0, sparkles: 0 };
  if (file.endsWith('.css')) readStylesheet(debt, source);
  else readScript(debt, source, file);
  return debt;
}

/** Whether a path under apps/web/src, with forward slashes, is counted. The colour files and brand drawings are not. */
export function isUiDebtFile(path: string): boolean {
  if (!/\.tsx?$|\.module\.css$/.test(path) || /\.(test|spec)\.|(^|\/)(ui-tests|__tests__)\//.test(path)) return false;
  if (path.startsWith('components/brand/')) return false;
  return path !== 'lib/task-visuals.ts' && path !== 'lib/ui-debt.ts';
}

/** One sentence for each count that is above the file's baseline; a file with no entry is allowed none. */
export function debtOverBaseline(current: Record<string, UiDebt>, baseline: UiDebtBaseline): string[] {
  return Object.keys(current).sort().flatMap((path) =>
    KINDS.filter((kind) => current[path][kind] > (baseline[path]?.[kind] ?? 0)).map(
      (kind) => `${path}: ${kind} ${current[path][kind]} (baseline ${baseline[path]?.[kind] ?? 0})`,
    ),
  );
}

/** Sorted, one line per file, so that two branches touching different files rarely collide. */
export function formatUiDebtBaseline(current: Record<string, UiDebt>): string {
  const lines = Object.keys(current).sort().flatMap((path) => {
    const found = KINDS.filter((kind) => current[path][kind] > 0).map((kind) => `"${kind}":${current[path][kind]}`);
    return found.length ? [`${JSON.stringify(path)}: {${found.join(',')}}`] : [];
  });
  return `{\n${lines.join(',\n')}\n}\n`;
}

/** The baseline to write over `old` (null the first time). A higher number is refused unless asked for. */
export function refreshedBaseline(current: Record<string, UiDebt>, old: UiDebtBaseline | null, allowIncrease: boolean): string {
  const up = old ? debtOverBaseline(current, old) : [];
  if (up.length && !allowIncrease) {
    throw new Error(`Baseline not written: these went up.\n${up.join('\n')}\nOnly for moved or split code, add ALLOW_INCREASE=1.`);
  }
  return formatUiDebtBaseline(current);
}
