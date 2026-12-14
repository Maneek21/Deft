/**
 * Counts what a source file still does the old way, for ui-tests/ui-debt.test.ts.
 * lib/ui-debt-baseline.json records each file's numbers; they may fall, never rise.
 */
export type UiDebt = { rawHex: number; smallText: number; uppercase: number; nativeConfirm: number; sparkles: number };
export type UiDebtBaseline = Record<string, Partial<UiDebt>>;

const KINDS = ['rawHex', 'smallText', 'uppercase', 'nativeConfirm', 'sparkles'] as const;

// Whichever comment opens first wins. It must follow a space or punctuation, so "image/*" and "https://" open none.
const COMMENT = /(^|[\s{}(;,=])(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*)/gm;
const IMPORT = /^\s*import\s+[\w$*{}\s,]+?\sfrom\s*['"][^'"\n]*['"]/gm;
const RAW_HEX = /(?<![&\w]|url\(['"]?)#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g;
const TEXT_SIZE = /text-\[(\d*\.?\d+)(px|rem)\]/g;
const UPPERCASE = /(?<![\w-])uppercase(?![\w-])/g;
// The browser's own box: confirm(…) with a message, not a method or function of our own with that name.
const NATIVE_CONFIRM = /(?<![\w$.])(?:(?:window|globalThis)\.confirm|(?<!\bfunction\s)(?<!\basync\s)confirm)\s*\((?!\s*\))/g;
const SPARKLES = /(?<!<\/|\btypeof\s)\bSparkles?(?:Icon)?\b/g;

/** Small text is under 11px: 0.6875rem at the default root size. */
const SMALLEST = { px: 11, rem: 0.6875 };

export function countUiDebt(source: string): UiDebt {
  const code = source.replace(COMMENT, '$1');
  const count = (pattern: RegExp, text = code) => text.match(pattern)?.length ?? 0;
  return {
    rawHex: count(RAW_HEX),
    smallText: [...code.matchAll(TEXT_SIZE)].filter(([, size, unit]) => Number(size) < SMALLEST[unit as 'px' | 'rem']).length,
    uppercase: count(UPPERCASE),
    nativeConfirm: count(NATIVE_CONFIRM),
    sparkles: count(SPARKLES, code.replace(IMPORT, '')),
  };
}

/** Whether a path under apps/web/src, with forward slashes, is counted. The colour files and brand drawings are not. */
export function isUiDebtFile(path: string): boolean {
  if (!/\.tsx?$|\.module\.css$/.test(path) || /\.test\.|(^|\/)ui-tests\//.test(path)) return false;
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
