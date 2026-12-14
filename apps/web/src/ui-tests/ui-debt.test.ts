// The debt ratchet: no source file may gain raw colours, text under 11px, forced capitals,
// browser confirm boxes or sparkle icons beyond what lib/ui-debt-baseline.json records.
// A file that improves never fails. To rewrite the baseline from the files as they are:
//   UPDATE_UI_DEBT=1 pnpm --filter @deft/web exec tsx --test src/ui-tests/ui-debt.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { countUiDebt, debtOverBaseline, formatUiDebtBaseline, isUiDebtFile, type UiDebt } from '@/lib/ui-debt';

const SRC = fileURLToPath(new URL('..', import.meta.url));
const BASELINE = fileURLToPath(new URL('../lib/ui-debt-baseline.json', import.meta.url));

const NONE: UiDebt = { rawHex: 0, smallText: 0, uppercase: 0, nativeConfirm: 0, sparkles: 0 };
const debt = (part: Partial<UiDebt>): UiDebt => ({ ...NONE, ...part });

test('counts each kind of debt', () => {
  assert.deepEqual(
    countUiDebt(`<p className="text-[9px] uppercase" style={{color:'#6A59E0'}}/>; window.confirm('x'); <Sparkles/>`),
    { rawHex: 1, smallText: 1, uppercase: 1, nativeConfirm: 1, sparkles: 1 },
  );
  assert.equal(countUiDebt('text-[11px] text-[0.6875rem]').smallText, 0);
});

test('small text starts just under 11px, in px and rem, behind variants too', () => {
  assert.equal(countUiDebt('text-[10.5px] md:text-[0.625rem] !text-[8px]').smallText, 3);
  assert.equal(countUiDebt('text-[11.5px] text-[12px] text-[0.72rem] leading-[9px] max-w-[9px]').smallText, 0);
});

test('a raw colour is 3, 4, 6 or 8 hex digits, not an entity, a fragment or a longer word', () => {
  assert.equal(countUiDebt(`'#fff' '#0008' "#EF4444" bg-[#ef444420] fill: #888;`).rawHex, 5);
  assert.equal(countUiDebt(`&#9829; href="#add-member" '#12345' '#deadbeef0' fill="url(#fade)" abc#fff`).rawHex, 0);
});

test('comments are not counted, and a slash-star inside a string opens no comment', () => {
  const comments = `// see #769: window.confirm, uppercase
  /* text-[9px] #fff <Sparkles/> */
  const a = 1; // #000
  return <div>{/* uppercase #959 */}</div>;`;
  assert.deepEqual(countUiDebt(comments), NONE);
  const strings = `<input accept="image/*" /> <p className="uppercase" />
  fetch('https://example.test/*'); const c = '#fff'; /* end */`;
  assert.deepEqual(countUiDebt(strings), debt({ uppercase: 1, rawHex: 1 }));
});

test('forced capitals count as a class or a style, not as part of another word', () => {
  assert.equal(countUiDebt(`className="md:uppercase" style={{ textTransform: 'uppercase' }} text-transform: uppercase;`).uppercase, 3);
  assert.equal(countUiDebt(`name.toUpperCase(); const uppercaseKey = 1; 'is-uppercase'`).uppercase, 0);
});

test('only the browser confirm box counts, not methods that happen to be called confirm', () => {
  assert.equal(countUiDebt(`if (!confirm('Delete?')) return; globalThis.confirm(message); window.confirm(\`x\`)`).nativeConfirm, 3);
  const own = `model.current.confirm(); copy.confirm(n); async function confirm(){ } const m = { async confirm(x = false) {} };
  function confirm(a) {} onClick={() => void confirm()} useConfirm('x')`;
  assert.equal(countUiDebt(own).nativeConfirm, 0);
});

test('a sparkle counts where it is used, not where it is imported', () => {
  const source = `import {
    Loader2,
    Sparkles,
  } from 'lucide-react';
  import './x.css';
  const ICON: Record<string, typeof Sparkles> = { bundled: Sparkles };
  const a = <><Sparkles size={14}></Sparkles><Card icon={Sparkles} /></>;`;
  assert.equal(countUiDebt(source).sparkles, 3);
});

test('tests, the colour files and the brand drawings are not scanned', () => {
  for (const path of ['app/page.tsx', 'lib/api.ts', 'app/(app)/settings/settings.module.css', 'components/branding.tsx']) {
    assert.equal(isUiDebtFile(path), true, path);
  }
  for (const path of [
    'app/globals.css', 'lib/task-visuals.ts', 'components/brand/logo.tsx', 'lib/api.test.ts', 'lib/a.test.tsx',
    'ui-tests/helpers.ts', 'lib/ui-debt.ts', 'lib/ui-debt-baseline.json', 'app/page.css',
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

test('no file has more debt than its baseline', () => {
  const current: Record<string, UiDebt> = {};
  for (const entry of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    const path = entry.replaceAll('\\', '/');
    if (isUiDebtFile(path)) current[path] = countUiDebt(readFileSync(`${SRC}/${path}`, 'utf8'));
  }
  assert.ok(Object.keys(current).length > 300, 'the walk found the source tree');

  if (process.env.UPDATE_UI_DEBT === '1') writeFileSync(BASELINE, formatUiDebtBaseline(current));
  assert.ok(existsSync(BASELINE), 'lib/ui-debt-baseline.json is missing; see the top of this file');

  const over = debtOverBaseline(current, JSON.parse(readFileSync(BASELINE, 'utf8')));
  assert.equal(
    over.length,
    0,
    `More UI debt than lib/ui-debt-baseline.json allows. Use the shared colours, sizes and dialogs instead:\n${over.join('\n')}`,
  );
});
