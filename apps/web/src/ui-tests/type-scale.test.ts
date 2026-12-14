import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appStyles } from '../../test/mounted/app-styles';
import { block, css } from './theme-tokens';

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
const phone = plain.slice(plain.indexOf('@media (max-width: 767px)'));

/** The declarations of every rule in `source` that names `selector` by itself. */
function rule(selector: string, source = plain): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [, selectors, body] of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors!.split(',').some((part) => part.trim() === selector)) continue;
    for (const [, name, value] of body!.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)) {
      // Sizes are written in rem, so they follow the reader's browser setting; compared here in px.
      found[name!] = value!.trim().replace(/([\d.]+)rem\b/g, (_, rem: string) => `${Number(rem) * 16}px`);
    }
  }
  return found;
}
const desktop = (selector: string) => rule(selector, plain.slice(0, plain.indexOf('@media (max-width: 767px)')));

test('titles are Literata 400 at their own sizes, smaller on a phone, with optical sizing', () => {
  for (const [selector, size, line, phoneSize, phoneLine] of [
    ['.deft-page-title', '29px', '36px', '24px', '30px'],
    ['.deft-place-title', '23px', '28px', '20px', '26px'],
    ['.deft-doc-title', '32px', '38px', '26px', '32px'],
  ] as const) {
    const wide = desktop(selector);
    assert.deepEqual([wide['font-family'], wide['font-size'], wide['line-height'], wide['font-weight'], wide['font-optical-sizing']], ['var(--font-display)', size, line, '400', 'auto'], selector);
    const narrow = rule(selector, phone);
    // The title of a document is a text field: without !important the 16px rule for fields on a phone wins.
    const important = selector === '.deft-doc-title' ? ' !important' : '';
    assert.deepEqual([narrow['font-size'], narrow['line-height']], [`${phoneSize}${important}`, phoneLine], `${selector} on a phone`);
  }
});

test('the serif is for those three titles only', () => {
  const users = [...plain.matchAll(/([^{}]+)\{([^{}]*var\(--font-display\)[^{}]*)\}/g)].map((m) => m[1]!.trim().split(/,\s*/)).flat().sort();
  assert.deepEqual(users, ['.deft-doc-title', '.deft-page-title', '.deft-place-title']);
  assert.equal(block(':root')['--font-heading'], 'var(--font-sans)');
});

test('labels and eyebrows are sentence case, and no smaller than 12px', () => {
  for (const selector of ['.eyebrow', '.deft-muted-label', '.deft-label']) {
    const label = desktop(selector);
    assert.deepEqual([label['font-size'], label['line-height'], label['font-weight'], label['text-transform'] ?? 'none', label['letter-spacing'] ?? 'normal'], ['12px', '16px', '500', 'none', 'normal'], selector);
  }
  assert.doesNotMatch(plain, /text-transform:\s*uppercase/);
  const section = desktop('.deft-section-title');
  assert.deepEqual([section['font-size'], section['line-height'], section['font-weight']], ['16px', '22px', '600']);
});

test('figures line up: counters, keys, tables, times and sheet cells use even digits', () => {
  for (const selector of ['.deft-num', '.deft-key', 'table', 'time', '[role="gridcell"]']) assert.equal(desktop(selector)['font-variant-numeric'], 'tabular-nums', selector);
  const key = desktop('.deft-key');
  assert.deepEqual([key['font-family'], key['font-size'], key['line-height']], ['var(--font-mono)', '11px', '14px']);
});

test('no size in globals.css is under 11px', () => {
  const sizes = [...plain.matchAll(/font-size:\s*([\d.]+)(px|rem)/g)].map((m) => Number(m[1]) * (m[2] === 'rem' ? 16 : 1));
  assert.ok(sizes.length > 20);
  assert.deepEqual(sizes.filter((size) => size < 11), []);
});

test('the fonts are in the app: every face the stack names is imported from a package, with no address outside', () => {
  const tokens = block(':root');
  assert.match(tokens['--font-sans']!, /^'Instrument Sans', 'Instrument Sans Fallback', 'Inter', /);
  assert.match(tokens['--font-display']!, /^'Literata Variable', Georgia, /);
  const layout = read('../app/layout.tsx');
  const require = createRequire(import.meta.url);
  const imported = [...layout.matchAll(/^import '(@fontsource[^']+\.css)';$/gm)].map((m) => m[1]!);
  for (const weight of [400, 500, 600, 700]) {
    assert.ok(imported.includes(`@fontsource/instrument-sans/${weight}.css`), `Instrument Sans ${weight}`);
    // Instrument Sans is Latin only: Inter stays for bold and plain text in every other script.
    assert.ok(imported.includes(`@fontsource/inter/${weight}.css`), `Inter ${weight}`);
  }
  assert.ok(imported.includes('@fontsource-variable/literata/opsz.css'));
  const families = new Set(imported.flatMap((file) => {
    const face = readFileSync(require.resolve(file), 'utf8');
    assert.doesNotMatch(face, /https?:/, file);
    return [...face.matchAll(/font-family:\s*'([^']+)'/g)].map((m) => m[1]!);
  }));
  assert.deepEqual([...families].sort(), ['Instrument Sans', 'Inter', 'JetBrains Mono', 'Literata Variable']);
  assert.doesNotMatch(css, /https?:\/\//);
  // The two weights a page shows first are asked for with the page, from the same package.
  const preloaded = [...layout.matchAll(/new URL\('(@fontsource[^']+\.woff2)', import\.meta\.url\)/g)].map((m) => m[1]!);
  assert.deepEqual(preloaded, ['@fontsource/instrument-sans/files/instrument-sans-latin-400-normal.woff2', '@fontsource/instrument-sans/files/instrument-sans-latin-500-normal.woff2']);
  for (const file of preloaded) require.resolve(file);
});

test('type-scale.mjs moves sizes onto the scale, leaves the rest, and changes a file only with --write', () => {
  const script = fileURLToPath(new URL('../../../../scripts/ui/type-scale.mjs', import.meta.url));
  const dir = mkdtempSync(path.join(tmpdir(), 'type-scale-'));
  const file = path.join(dir, 'probe.tsx');
  const before = [
    '<p className="text-[9px] md:text-[11.5px]" />',
    "<p style={{ fontSize: '12.5px', lineHeight: 1.4 }} />",
    '<p style={{ fontSize: 13.5 }} />',
    '<p style={{ fontSize: small ? 10 : 15 }} />',
    '<p className="text-[0.9375rem] text-[0.75rem] text-[1.5rem]" />',
    '.a { font-size: 17px; } .b { font-size: 10px; }',
    '<p style={{ fontSize: 10, width: 10 }} className="w-[10px] text-[14px]" />',
  ].join('\n');
  try {
    writeFileSync(file, before);
    const dry = execFileSync(process.execPath, [script, file], { encoding: 'utf8' });
    assert.equal(readFileSync(file, 'utf8'), before, 'a dry run changes nothing');
    const printed = execFileSync(process.execPath, [script, '--write', file], { encoding: 'utf8' });
    assert.equal(printed, dry, 'the same list either way');
    assert.equal(readFileSync(file, 'utf8'), [
      '<p className="text-[11px] md:text-[12px]" />',
      "<p style={{ fontSize: '13px', lineHeight: 1.4 }} />",
      '<p style={{ fontSize: 14 }} />',
      // A size chosen by a condition is left for a person.
      '<p style={{ fontSize: small ? 10 : 15 }} />',
      '<p className="text-[0.875rem] text-[0.75rem] text-[1.5rem]" />',
      '.a { font-size: 16px; } .b { font-size: 11px; }',
      '<p style={{ fontSize: 11, width: 10 }} className="w-[10px] text-[14px]" />',
    ].join('\n'));
    assert.equal(printed.trim().split('\n').length, 10, printed);
    assert.match(printed, /probe\.tsx:1 {2}text-\[9px\] → text-\[11px\]/);
    assert.match(printed, /probe\.tsx:4 {2}fontSize: small \? 10 : 15 .*for a person to decide/);
    assert.match(printed, /probe\.tsx:5 {2}text-\[1\.5rem\] {2}\(24px\) for a person to decide/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the dots of a password are drawn by Inter', () => {
  // Only once something is typed, so a hint beside it stays in the interface face.
  assert.match(rule('input[type="password"]:not(:placeholder-shown)')['font-family'] ?? '', /^'Inter', .*sans-serif$/);
});

test('every Tailwind shadow name draws one of the three shadows', async () => {
  const names = { '2xs': 'card', xs: 'card', sm: 'card', md: 'pop', lg: 'pop', xl: 'pop', '2xl': 'dialog' };
  const theme = /@theme \{([^}]*)\}/.exec(plain)?.[1] ?? '';
  const mapped = Object.fromEntries([...theme.matchAll(/--shadow(?:-([\w]+))?:\s*var\(--shadow-(\w+)\);/g)].map((m) => [m[1] ?? '', m[2]]));
  assert.deepEqual(mapped, { '': 'card', ...names });
  // What the build makes of it. The names stand here, so that no screen has to use them: 'shadow-xl' 'shadow-2xl'
  const built = await appStyles(['src/ui-tests/type-scale.test.ts']);
  for (const [name, shadow] of [['xl', 'pop'], ['2xl', 'dialog']]) assert.match(built, new RegExp(`\\.shadow-${name} \\{\\s*--tw-shadow: var\\(--shadow-${shadow}\\);`), name);
});
