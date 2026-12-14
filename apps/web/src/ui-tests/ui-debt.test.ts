// The debt ratchet: no source file may gain raw colours, text under 11px, forced capitals,
// browser dialogs or sparkle icons beyond what lib/ui-debt-baseline.json records.
// A file that improves never fails. To record improvements:
//   UPDATE_UI_DEBT=1 pnpm --filter @deft/web exec tsx --test src/ui-tests/ui-debt.test.ts
// That refuses to write a higher number. Only when code moved or was split, never to accept
// new debt, add ALLOW_INCREASE=1 and check the printed files.
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  countUiDebt, debtOverBaseline, formatUiDebtBaseline, isUiDebtFile, refreshedBaseline, type UiDebt,
} from '@/lib/ui-debt';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const BASELINE = fileURLToPath(new URL('../lib/ui-debt-baseline.json', import.meta.url));
const UPDATE = 'UPDATE_UI_DEBT=1 pnpm --filter @deft/web exec tsx --test src/ui-tests/ui-debt.test.ts';

const NONE: UiDebt = { rawHex: 0, smallText: 0, uppercase: 0, nativeConfirm: 0, sparkles: 0 };
const debt = (part: Partial<UiDebt>): UiDebt => ({ ...NONE, ...part });
/** Each source line must count this many of one kind. */
function each(kind: keyof UiDebt, expected: number, sources: string[], file?: string) {
  for (const source of sources) assert.equal(countUiDebt(source, file)[kind], expected, `${kind} in ${source}`);
}

test('counts each kind of debt', () => {
  assert.deepEqual(
    countUiDebt(`<p className="text-[9px] uppercase" style={{color:'#6A59E0'}}/>; window.confirm('x'); <Sparkles/>`),
    { rawHex: 1, smallText: 1, uppercase: 1, nativeConfirm: 1, sparkles: 1 },
  );
  assert.equal(countUiDebt('<p className="text-[11px] text-[0.6875rem]" />').smallText, 0);
});

test('comments, prose and names are not counted', () => {
  assert.deepEqual(countUiDebt(`// see #769: window.confirm('#fff') uppercase
    const n = 1// #789
    /* text-[9px] <Sparkles/> */
    const uppercase = true; const fontSize = 9;
    const a = <div>{/* #fff */}Use uppercase letters, issue #123, Sparkles, #abc and text-[9px]</div>;
    const b = 'At least one uppercase letter';`), NONE);
  // a // inside a string starts no comment
  assert.deepEqual(
    countUiDebt(`const s = "a // b"; const el = <p className="text-[9px] uppercase" />; const i = <input accept="image/*" />;`),
    debt({ smallText: 1, uppercase: 1 }),
  );
});

test('every way of writing a raw colour counts', () => {
  each('rawHex', 1, [
    `c = '#fff'`, `c = '#0008'`, `c = '#EF4444'`, `c = 'bg-[#ef444420]'`, `c = '#000'`, `c = '1px solid #111'`,
    `c = '0 0 0 3px #888'`, `c = 'shadow-[0_0_4px_#6A59E0]'`, `c = 'rgba(106,89,224,.5)'`, `c = 'bg-[rgb(106,89,224)]'`,
    `c = 'hsl(250 60% 60%)'`, `c = 'oklch(0.7 0.1 250)'`, `c = 'text-red-500'`, `c = 'hover:bg-amber-100/50'`,
    `c = 'border-l-emerald-950'`, `c = \`0 0 0 2px #22c55e \${x}\``, `<i style={{ color: on ? '#fff' : undefined }} />`,
    `const m = { '#abc123': 1 }`,
  ]);
  each('rawHex', 2, [`c = 'bg-[linear-gradient(90deg,#fff_0%,#000_100%)]'`, `c = 'linear-gradient(90deg, #111, #222)'`]);
});

test('variables, mixes of variables, plain text, links and entities are not raw colours', () => {
  each('rawHex', 0, [
    `c = 'var(--accent)'`, `c = 'color-mix(in oklab, var(--a) 20%, transparent)'`, `c = 'rgb(var(--a) / 0.5)'`,
    `c = 'currentColor'`, `c = 'text-white bg-black/50'`, `c = 'text-[var(--on-surface)] bg-transparent'`,
    `toast('Closed by Task #1234')`, `toast('Issue #123')`, `<input placeholder="#123" />`, `<a href="#abc">x</a>`,
    `const l = { href: '#add' }`, `c = '&#9829;'`, `c = 'url(#fade)'`, `c = '#add-member'`, `c = 'abc#fff'`,
    `c = '#12345'`, `el.querySelector('#deadbeef0')`,
  ]);
});

test('text under 11px counts, as a class or as a size, in px and rem', () => {
  each('smallText', 1, [
    `c = 'text-[10.5px]'`, `c = 'md:text-[0.625rem]'`, `c = '!text-[8px]'`, `c = 'text-[length:9px]'`,
    `s = { fontSize: 9 }`, `s = { fontSize: 10.5 }`, `s = { fontSize: '0.6rem' }`, `s = { fontSize: '9px' }`,
    `s = { fontSize: small ? 9 : 12 }`, `<Avatar fontSize={9} />`, `<text fontSize="10">x</text>`,
    `css = \`.a { font-size: 9px; }\``, `node.attr('font-size', '9px')`, `s = { 'font-size': '10px' }`,
  ]);
  each('smallText', 0, [
    `c = 'text-[11.5px] text-[0.72rem] leading-[9px] max-w-[9px]'`, `s = { fontSize: 11 }`, `s = { fontSize: 0 }`,
    `s = { fontSize: '0.6875rem' }`, `s = { fontSize: size * 0.4 }`, `s = { fontSize: n > 5 ? 12 : 13 }`,
    `s = { lineHeight: 9, width: 10 }`, `css = \`.a { font-size: 12px; }\``,
  ]);
});

test('forced capitals count as a class or a text-transform, not as a word', () => {
  each('uppercase', 1, [
    `c = 'font-semibold uppercase'`, `c = 'md:uppercase'`, `c = '[&_th]:uppercase px-2'`, `c = on ? 'uppercase' : ''`,
    `<p className="truncate uppercase" />`, `s = { textTransform: 'uppercase' }`, `<text textTransform="uppercase" />`,
    `css = \`th { text-transform: uppercase; }\``, `c = 'px-2 [text-transform:uppercase]'`,
  ]);
  each('uppercase', 0, [
    `name.toUpperCase()`, `const uppercaseKey = 1`, `c = 'is-uppercase'`, `<p>Use uppercase letters</p>`,
    `error('At least one uppercase letter')`,
  ]);
});

test('browser dialogs count, a dialog the file declares or imports does not', () => {
  each('nativeConfirm', 1, [
    `if (!confirm('Delete?')) return;`, `window.confirm()`, `window?.confirm(message)`, `globalThis.confirm('x')`,
    `alert('x')`, `window.alert()`, `const v = prompt()`, `window.prompt('Name', '')`,
    `const confirm = useConfirm(); window.confirm('x'); confirm('y');`,
  ]);
  each('nativeConfirm', 0, [
    `const confirm = useConfirm(); await confirm('Delete?')`, `import { confirm } from './dialog'; confirm({ title })`,
    `const { confirm } = useDialog(); confirm()`, `function f({ confirm }: P) { confirm(1) }`,
    `async function confirm(){ } confirm()`, `const m = { confirm(x: string) {} }; m.confirm('x'); copy.prompt(1)`,
    `props.confirm(); model.current.confirm()`,
  ]);
});

test('a sparkle counts where it is used, by whatever name it was imported', () => {
  const source = `import {
    Loader2,
    Sparkles,
  } from 'lucide-react';
  const ICON: Record<string, typeof Sparkles> = { bundled: Sparkles };
  const a = <><Sparkles size={14}></Sparkles><Card icon={Sparkles} /></>;`;
  assert.equal(countUiDebt(source).sparkles, 3);
  each('sparkles', 1, [
    `import { Sparkles as Stars } from 'lucide-react'; <Stars />`, `import { WandSparkles } from 'lucide-react'; <WandSparkles />`,
    `const c = { iconName: 'Sparkles' }`,
  ]);
  each('sparkles', 0, [`<p title="Sparkles">Sparkles</p>`, `toast('Sparkles')`, `const Sparkles2 = 1`, `type T = typeof Sparkles`]);
});

test('a stylesheet is read by its declarations, with comments skipped', () => {
  const css = `/* #fff 9px uppercase */
    #abc:hover { content: "/*"; color: #fff; box-shadow: 0 0 0 1px rgba(0, 0, 0, .2) }
    .a { font-size: 9px; text-transform: uppercase; border-color: var(--line) } /* end */
    .b { @apply text-[10px] text-red-500; font-size: 0.75rem }`;
  assert.deepEqual(countUiDebt(css, 'app/a.module.css'), debt({ rawHex: 3, smallText: 2, uppercase: 1 }));
});

test('the pick lists people choose their own colours from are data, the rest of the file is not', () => {
  const source = `const PALETTE = ['#DC2626', '#F59E0B']; const button = { color: '#fff' };`;
  assert.equal(countUiDebt(source, 'components/label-picker.tsx').rawHex, 1);
  assert.equal(countUiDebt(source, 'components/other.tsx').rawHex, 3);
  assert.equal(countUiDebt(source.replace('PALETTE', 'PRESET_COLORS'), 'components/create-project-modal.tsx').rawHex, 1);
});

test('tests, the colour files and the brand drawings are not scanned', () => {
  for (const path of ['app/page.tsx', 'lib/api.ts', 'app/(app)/settings/settings.module.css', 'components/branding.tsx']) {
    assert.equal(isUiDebtFile(path), true, path);
  }
  for (const path of [
    'app/globals.css', 'lib/task-visuals.ts', 'components/brand/logo.tsx', 'lib/api.test.ts', 'lib/a.test.tsx',
    'lib/a.spec.tsx', 'lib/__tests__/a.tsx', 'ui-tests/helpers.ts', 'lib/ui-debt.ts', 'lib/ui-debt-baseline.json', 'app/page.css',
  ]) {
    assert.equal(isUiDebtFile(path), false, path);
  }
});

test('a file fails only when it has more than its baseline, and is named with both counts', () => {
  const baseline = { 'a.tsx': { rawHex: 2, uppercase: 1 }, 'gone.tsx': { rawHex: 9 } };
  assert.deepEqual(debtOverBaseline({ 'a.tsx': debt({ rawHex: 1 }) }, baseline), []);
  assert.deepEqual(debtOverBaseline({ 'a.tsx': debt({ rawHex: 2, uppercase: 1 }) }, baseline), []);
  assert.deepEqual(
    debtOverBaseline({ 'new.tsx': debt({ sparkles: 1 }), 'a.tsx': debt({ rawHex: 3, uppercase: 1 }) }, baseline),
    ['a.tsx: rawHex 3 (baseline 2)', 'new.tsx: sparkles 1 (baseline 0)'],
  );
});

test('the baseline is written sorted, one line per file with debt, naming only what it has', () => {
  assert.equal(
    formatUiDebtBaseline({ 'b.tsx': debt({ sparkles: 1, rawHex: 2 }), 'clean.tsx': NONE, 'a.tsx': debt({ smallText: 4 }) }),
    '{\n"a.tsx": {"smallText":4},\n"b.tsx": {"rawHex":2,"sparkles":1}\n}\n',
  );
});

test('a rewrite records improvements and refuses a higher number unless told to', () => {
  const old = { 'a.tsx': { rawHex: 2 }, 'b.tsx': { rawHex: 2 } };
  const better = { 'a.tsx': debt({ rawHex: 1 }), 'b.tsx': debt({ rawHex: 2 }) };
  assert.equal(refreshedBaseline(better, old, false), formatUiDebtBaseline(better));
  const mixed = { 'a.tsx': debt({}), 'b.tsx': debt({ rawHex: 3 }) };
  assert.throws(() => refreshedBaseline(mixed, old, false), /b\.tsx: rawHex 3 \(baseline 2\)[\s\S]*ALLOW_INCREASE=1/);
  assert.equal(refreshedBaseline(mixed, old, true), formatUiDebtBaseline(mixed));
  assert.equal(refreshedBaseline(mixed, null, false), formatUiDebtBaseline(mixed), 'the first baseline records what there is');
});

test('no file has more debt than its baseline', () => {
  const current: Record<string, UiDebt> = {};
  for (const entry of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    const path = entry.replaceAll('\\', '/');
    if (isUiDebtFile(path)) current[path] = countUiDebt(readFileSync(`${SRC}/${path}`, 'utf8'), path);
  }
  assert.ok(Object.keys(current).length > 300, 'the walk found the source tree');

  if (process.env.UPDATE_UI_DEBT === '1') {
    const old = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : null;
    writeFileSync(BASELINE, refreshedBaseline(current, old, process.env.ALLOW_INCREASE === '1'));
    if (old) console.log(['Went up and were recorded:', ...debtOverBaseline(current, old)].join('\n'));
  }
  assert.ok(existsSync(BASELINE), 'lib/ui-debt-baseline.json is missing; see the top of this file');

  const over = debtOverBaseline(current, JSON.parse(readFileSync(BASELINE, 'utf8')));
  assert.equal(over.length, 0, [
    'More UI debt than lib/ui-debt-baseline.json allows. Use the shared colours, sizes and dialogs instead:',
    ...over,
    'Only if the code already existed and was moved or split (not for new debt), rewrite the baseline with',
    `ALLOW_INCREASE=1 ${UPDATE}`,
  ].join('\n'));
});
