import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { parseTaskRefs, taskBranchName, TASK_BRANCH_SLUG_MAX } from '../src/task-refs.js';

// Blind hostile tests of "Copy branch name" (PREFIX-N-slug), judged against the spec only.

const MAX = 40;

/** The slug part of a name for (prefix, number), or '' when the name is the key alone. */
function slugOf(name: string, prefix: string, number: number): string {
  const head = `${prefix}-${number}`;
  assert.ok(name === head || name.startsWith(`${head}-`), `${name} starts with ${head}`);
  return name === head ? '' : name.slice(head.length + 1);
}

/** Git's own rules for a branch name (git check-ref-format --branch), as plain checks. */
function gitSafe(name: string): string | null {
  if (!name) return 'empty';
  if (name.startsWith('-')) return 'starts with -';
  if (name.includes('..')) return 'has ..';
  if (name.includes('@{')) return 'has @{';
  if (name === '@') return 'is @';
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return 'forbidden character';
  if (name.endsWith('.') || name.endsWith('/')) return 'bad ending';
  if (name.endsWith('.lock')) return '.lock ending';
  if (name.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock') || part === '')) return 'bad component';
  return null;
}

function assertGood(prefix: string, number: number, title: string): string {
  const name = taskBranchName(prefix, number, title);
  const label = `${prefix} ${number} ${JSON.stringify(title.length > 80 ? title.slice(0, 80) + '…' : title)} gave ${name}`;
  assert.equal(typeof name, 'string', label);
  const slug = slugOf(name!, prefix, number);
  assert.ok(slug.length <= MAX, `${label}: slug ${slug.length} > ${MAX}`);
  if (slug) assert.match(slug, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${label}: slug shape`);
  assert.equal(gitSafe(name!), null, `${label}: ${gitSafe(name!)}`);
  assert.deepEqual(parseTaskRefs(name), [{ prefix, number }], `${label}: reads back as exactly this task`);
  for (const wrapped of [`feature/${name}`, `osheen/${name}`, `${name}`]) {
    assert.deepEqual(parseTaskRefs(wrapped), [{ prefix, number }], `${label}: ${wrapped}`);
  }
  return name!;
}

test('blind: the documented shape, PREFIX-N-slug, prefix exactly as stored', () => {
  assert.equal(TASK_BRANCH_SLUG_MAX, MAX);
  assert.equal(taskBranchName('REF', 12, 'Repaint the hull'), 'REF-12-repaint-the-hull');
  assert.equal(taskBranchName('DEFT', 1, 'X'), 'DEFT-1-x');
  assert.equal(taskBranchName('Z', 7, 'Hello, World!'), 'Z-7-hello-world');
  assert.equal(taskBranchName('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 3, 'ok'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ-3-ok');
});

test('blind: titles that name other tasks never read as a second task', () => {
  const titles = [
    'REF-99 fix', 'ABC-1', 'REF-12', 'REF-13', 'Merge REF-99 into OPS-1', 'a-b-c', 'A-1 B-2 C-3', 'X-1',
    'DEFT-42DEFT-43', 'ref-99', 'ＲＥＦ-９９', 'ＡＢＣ-１', 'Ｒ Ｅ Ｆ', '𝐑𝐄𝐅-99 bold math', 'ℝ𝔼𝔽-1',
    'İSTANBUL-1', 'ﬁ-1', 'Ⅻ-12 roman', '①-② circled', '\u212A-1 kelvin sign', '\u212B-5 angstrom',
  ];
  for (const title of titles) assertGood('REF', 12, title);
  for (const prefix of ['A', 'AB', 'OPS', 'REF', 'X']) {
    for (const title of titles) assertGood(prefix, 5, title);
  }
});

test('blind: accents, compatibility forms and special letters become plain letters', () => {
  const cases: Array<[string, string]> = [
    ['İstanbul', 'istanbul'],
    ['ﬁle ﬂow', 'file-flow'],
    ['ＡＢＣ ｄｅｆ', 'abc-def'],
    ['été', 'ete'], // combining acute, decomposed form
    ['été', 'ete'], // precomposed
    ['Crème brûlée', 'creme-brulee'],
    ['Smørrebrød', 'smorrebrod'],
    ['Straße', 'strasse'],
    ['ÆØÅ', 'aeoa'],
    ['Łódź', 'lodz'],
    ['Ñandú', 'nandu'],
    ['Đorđe', 'dorde'],
    ['Þór', 'thor'],
    ['ıi', 'ii'],
    ['Ǆ ǅ ǆ', 'dz-dz-dz'],
    ['x²', 'x2'],
    ['ｱ', ''], // halfwidth katakana: not a Latin letter, nothing left
  ];
  for (const [title, slug] of cases) {
    const name = taskBranchName('REF', 1, title);
    assert.equal(name, slug ? `REF-1-${slug}` : 'REF-1', JSON.stringify(title));
  }
});

test('blind: every other run outside a-z/0-9 is exactly one hyphen', () => {
  const cases: Array<[string, string]> = [
    ['a​b', 'a-b'], // zero-width space
    ['a‍b', 'a-b'], // zero-width joiner
    ['a﻿b', 'a-b'], // BOM
    ['a b', 'a-b'], // nbsp
    ['a b', 'a-b'], // line separator
    ['a!!!???b', 'a-b'],
    ['a - b', 'a-b'],
    ['a__b', 'a-b'],
    ['---a---', 'a'],
    ['a\t\n\r b', 'a-b'],
    ['שלום world', 'world'], // RTL text
    ['‮evil‬', 'evil'], // RTL override
    ['👩‍👩‍👧 family 🏳️‍🌈', 'family'],
    ['a😀b', 'a-b'],
    ['x.lock', 'x-lock'],
    ['..', ''],
    ['@{', ''],
    ['@{1}', '1'],
    ['refs/heads/main', 'refs-heads-main'],
    ['~^:?*[\\', ''],
    ['\u0000\u0001\u007f', ''],
    ['\uD800 lone surrogate \uDC00', 'lone-surrogate'],
  ];
  for (const [title, slug] of cases) {
    const name = taskBranchName('REF', 2, title);
    assert.equal(name, slug ? `REF-2-${slug}` : 'REF-2', JSON.stringify(title));
    assertGood('REF', 2, title);
  }
});

test('blind: a title with nothing left gives PREFIX-N alone', () => {
  for (const title of ['', ' ', '​', '🚀', '日本語', 'Ελληνικά', 'Русский', 'עברית', '..', '@{', '/', '-', '.lock'.slice(0, 1)]) {
    assert.equal(taskBranchName('REF', 9, title), 'REF-9', JSON.stringify(title));
  }
});

test('blind: the 40-character cut happens at a word boundary; one long word is cut at 40', () => {
  const w40 = 'a'.repeat(40);
  assert.equal(taskBranchName('REF', 1, w40), `REF-1-${w40}`, 'exactly 40 stays whole');
  assert.equal(taskBranchName('REF', 1, w40 + 'b'), `REF-1-${w40}`, '41-letter word cut at 40');
  assert.equal(taskBranchName('REF', 1, `${w40} next`), `REF-1-${w40}`, 'a 40-letter word, then a word that does not fit');
  assert.equal(taskBranchName('REF', 1, `x ${'b'.repeat(60)}`), 'REF-1-x', 'a short word then a long one: cut at the boundary');
  // 39 characters + hyphen + one letter = 41: the last word drops.
  const t39 = `${'c'.repeat(37)} dd`; // "ccc...c-dd" = 40
  assert.equal(taskBranchName('REF', 1, t39), `REF-1-${'c'.repeat(37)}-dd`);
  assert.equal(taskBranchName('REF', 1, `${t39} e`), `REF-1-${'c'.repeat(37)}-dd`);
  // Multi-character expansions count after expansion.
  const sharp = 'ß'.repeat(25); // 50 characters as "ss"
  assert.equal(taskBranchName('REF', 1, sharp), `REF-1-${'s'.repeat(40)}`);
  // A 10,000-character title.
  const huge = Array.from({ length: 2000 }, (_, i) => `w${i}`).join(' ');
  const name = assertGood('REF', 1, huge);
  assert.equal(slugOf(name, 'REF', 1), 'w0-w1-w2-w3-w4-w5-w6-w7-w8-w9-w10-w11');
  assertGood('REF', 1, 'x'.repeat(10_000));
  assertGood('REF', 1, '-'.repeat(10_000));
  assertGood('REF', 1, 'é'.repeat(10_000));
});

test('blind: the slug is always a whole-word prefix of the title words (or the first word cut at 40)', () => {
  let seed = 1234567;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pool = ['a', 'b', 'Z', '9', ' ', '-', '_', '.', '/', 'é', 'ß', 'Æ', 'ł', 'İ', 'ﬁ', 'Ａ', '🚀', '​', '́', 'REF-', '12', '@{', '..', '日', '\t'];
  for (let i = 0; i < 3000; i++) {
    const len = Math.floor(rand() * 90);
    let title = '';
    for (let j = 0; j < len; j++) title += pool[Math.floor(rand() * pool.length)];
    const name = assertGood('REF', 1 + (i % 50), title);
    const slug = slugOf(name, 'REF', 1 + (i % 50));
    // Reference words, computed independently from the spec text.
    const words = title
      .replace(/ß/g, 'ss').replace(/Æ/g, 'ae').replace(/ł/g, 'l')
      .normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
      .split(/[^a-z0-9]+/).filter(Boolean);
    if (!slug) { assert.equal(words.length, 0, JSON.stringify(title)); continue; }
    const parts = slug.split('-');
    const whole = words.slice(0, parts.length).join('-');
    if (whole === slug) {
      // Maximal: the next word would not fit.
      if (words.length > parts.length) assert.ok(`${slug}-${words[parts.length]}`.length > MAX, JSON.stringify(title));
    } else {
      assert.equal(parts.length, 1, `${JSON.stringify(title)} -> ${slug}`);
      assert.equal(slug, words[0]!.slice(0, MAX));
      assert.ok(words[0]!.length > MAX);
    }
  }
});

test('blind: a key the sync cannot read back exactly gives no name', () => {
  const bad = [
    'A1', 'R&D', 'ref', 'Ref', 'rEF', 'ÄB', 'É', '', ' ', 'ＲＥＦ', 'REF ', ' REF', 'RE F', 'RE-F', 'RE_F', 'RE.F',
    'RE​F', '​REF', 'REF​', 'İ', '\u212A', '\u212AB', '1', '-', 'REF-1', 'REF\n', '\nREF', 'ŔEF', 'Ⅻ', 'Ω', 'ΑΒ',
    'REF/', 'feature/REF',
  ];
  for (const prefix of bad) {
    assert.equal(taskBranchName(prefix, 8, 'Bench test'), null, JSON.stringify(prefix));
    assert.equal(taskBranchName(prefix, 8, ''), null, JSON.stringify(prefix));
  }
});

test('blind: a task number that is not a positive whole number gives no name', () => {
  const bad = [0, -0, -3, 2.5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e21,
    Number.MAX_SAFE_INTEGER + 1, Number.MAX_VALUE, Number.MIN_VALUE, -Number.MAX_SAFE_INTEGER];
  for (const number of bad) {
    assert.equal(taskBranchName('REF', number, 'Bench test'), null, String(number));
  }
  // Values that are not numbers at all, as a loose caller might pass them.
  for (const loose of ['12', null, undefined, {}, [12], true, 12n] as unknown[]) {
    let out: unknown;
    try { out = taskBranchName('REF', loose as number, 'Bench test'); } catch { out = null; }
    assert.equal(out, null, String(loose));
  }
});

test('blind: large and boundary task numbers that are positive whole numbers still read back', () => {
  for (const number of [1, 2, 9, 10, 99, 100, 2 ** 31 - 1, 2 ** 31, 2 ** 53 - 1, Number.MAX_SAFE_INTEGER]) {
    const name = assertGood('REF', number, 'Ship it');
    assert.equal(name, `REF-${number}-ship-it`);
  }
  // 1e3 is the whole number 1000, written differently.
  assert.equal(taskBranchName('REF', 1e3, 'x'), 'REF-1000-x');
});

test('blind: titles that start with digits or look like numbers do not change the task number', () => {
  for (const title of ['2024 plan', '0', '00012', '-5', '1e21', '12', '3.14', '١٢٣ arabic digits', '½']) {
    assertGood('REF', 12, title);
  }
  assert.equal(taskBranchName('REF', 12, '2024 plan'), 'REF-12-2024-plan');
  assert.equal(taskBranchName('REF', 12, '½'), 'REF-12-1-2');
});

test('blind: git itself accepts every name (git check-ref-format --branch)', (t) => {
  let gitOk = true;
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { gitOk = false; }
  if (!gitOk) return t.skip('git not found');
  const samples: Array<[string, number, string]> = [
    ['REF', 12, 'Repaint the hull'], ['REF', 12, '..'], ['REF', 12, '@{'], ['REF', 12, 'x.lock'],
    ['REF', 12, '.lock'], ['REF', 12, 'REF-99 fix'], ['REF', 12, '🚀'], ['REF', 12, 'a​b'],
    ['REF', 12, 'İ ﬁ ＡＢＣ'], ['REF', 12, 'ß'.repeat(30)], ['A', 1, ''], ['HEAD', 1, 'head'],
    ['REF', Number.MAX_SAFE_INTEGER, '~^:?*[\\ end.'],
  ];
  for (const [prefix, number, title] of samples) {
    const name = taskBranchName(prefix, number, title)!;
    assert.ok(name, `${prefix} ${number} ${JSON.stringify(title)}`);
    for (const candidate of [name, `feature/${name}`]) {
      execFileSync('git', ['check-ref-format', '--branch', candidate], { stdio: 'ignore' });
    }
  }
});

test('blind: the function is pure: same input, same name; input strings untouched', () => {
  const title = 'Café ß REF-99';
  const a = taskBranchName('REF', 4, title);
  const b = taskBranchName('REF', 4, title);
  assert.equal(a, b);
  assert.equal(title, 'Café ß REF-99');
  // Global regex state (TASK_REF_REGEX is /g) must not leak between calls.
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(parseTaskRefs('REF-1'), [{ prefix: 'REF', number: 1 }]);
    assert.equal(taskBranchName('REF', 1, 'x'), 'REF-1-x');
  }
});
