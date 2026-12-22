import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { attentionPreview } from './attention-preview';

test('keeps characters people typed when they are not Markdown formatting', () => {
  assert.equal(attentionPreview('snake_case'), 'snake_case');
  assert.equal(attentionPreview('snake_case_name'), 'snake_case_name');
  assert.equal(attentionPreview('foo_bar_baz and _private_var'), 'foo_bar_baz and _private_var');
  assert.equal(attentionPreview('trailing_ and _leading'), 'trailing_ and _leading');
  assert.equal(attentionPreview('2**3**4 and C:\\tmp\\*.ts'), '2**3**4 and C:\\tmp\\*.ts');
  assert.equal(attentionPreview('__init__'), '__init__');
  assert.equal(attentionPreview('Check __init__ and __main__ in __init__.py'), 'Check __init__ and __main__ in __init__.py');
  assert.equal(attentionPreview('def __init__(self): see src/__tests__/a.ts'), 'def __init__(self): see src/__tests__/a.ts');
  assert.equal(attentionPreview('#general is quiet'), '#general is quiet');
  assert.equal(attentionPreview('#channel and #123'), '#channel and #123');
  assert.equal(attentionPreview('####### seven hashes'), '####### seven hashes');
  assert.equal(attentionPreview('-5 degrees'), '-5 degrees');
  assert.equal(attentionPreview('--verbose flag'), '--verbose flag');
  assert.equal(attentionPreview('-> next step'), '-> next step');
  assert.equal(attentionPreview('a -> b'), 'a -> b');
  assert.equal(attentionPreview('2 * 3'), '2 * 3');
  assert.equal(attentionPreview('2 * 3 * 4'), '2 * 3 * 4');
  assert.equal(attentionPreview('2*3*4 and a*b + c*d'), '2*3*4 and a*b + c*d');
  assert.equal(attentionPreview('(a+b)*(c+d)*(e+f)'), '(a+b)*(c+d)*(e+f)');
  assert.equal(attentionPreview('~10 people'), '~10 people');
  assert.equal(attentionPreview('~10 to ~20 people in ~/docs'), '~10 to ~20 people in ~/docs');
  assert.equal(attentionPreview('C++'), 'C++');
  assert.equal(attentionPreview('++count and +1'), '++count and +1');
  assert.equal(attentionPreview('a > b'), 'a > b');
  assert.equal(attentionPreview('>50% done'), '>50% done');
  assert.equal(attentionPreview('*.ts'), '*.ts');
  assert.equal(attentionPreview('Match *.ts and *.tsx'), 'Match *.ts and *.tsx');
  assert.equal(attentionPreview('src/*.ts and dist/*.js'), 'src/*.ts and dist/*.js');
  assert.equal(attentionPreview('src/**/*.ts and dist/**/*.js'), 'src/**/*.ts and dist/**/*.js');
  assert.equal(attentionPreview('*.ts,*.js'), '*.ts,*.js');
  assert.equal(attentionPreview("don`t break"), "don`t break");
  assert.equal(attentionPreview("use ` alone"), "use ` alone");
  assert.equal(attentionPreview('[WIP] fix arr[0]'), '[WIP] fix arr[0]');
});

test('removes paired emphasis, strikethrough and inline code markers', () => {
  assert.equal(attentionPreview('*italic* and **bold** and ***both***'), 'italic and bold and both');
  assert.equal(attentionPreview('_careful_ phrasing and __very important__'), 'careful phrasing and very important');
  assert.equal(attentionPreview('~~old plan~~ new plan'), 'old plan new plan');
  assert.equal(attentionPreview('(**bold!**) and **C++**, Rust'), '(bold!) and C++, Rust');
  assert.equal(attentionPreview('**bold _and italic_** and **bold *and italic* text** and *italic and **bold** text*'), 'bold and italic and bold and italic text and italic and bold text');
  assert.equal(attentionPreview('Match *.ts and *bold*'), 'Match *.ts and bold');
  assert.equal(attentionPreview('Run `npm test` now'), 'Run npm test now');
  assert.equal(attentionPreview('Use `snake_case` and `2 * 3` and `**raw**`'), 'Use snake_case and 2 * 3 and **raw**');
  assert.equal(attentionPreview('Use ``a `b` c`` here'), 'Use a `b` c here');
  assert.equal(attentionPreview('**`code`** and _`snake_case`_'), 'code and snake_case');
  assert.equal(attentionPreview('**__init__** stays readable'), '__init__ stays readable');
  assert.equal(attentionPreview('*_both_* and _**both**_ and ~~**struck bold**~~'), 'both and both and struck bold');
  assert.equal(attentionPreview('**hello _world** and _there_'), 'hello world and _there');
  assert.equal(attentionPreview('**@Teammate**'), '@Teammate');
});

test('removes line-start heading, list, quote and code-fence markers only when real Markdown', () => {
  assert.equal(attentionPreview('# Weekly update\n### Release notes'), 'Weekly update Release notes');
  assert.equal(attentionPreview('- First item\n- Second item\n  - Nested'), 'First item Second item Nested');
  assert.equal(attentionPreview('* Alpha\n+ Beta'), 'Alpha Beta');
  assert.equal(attentionPreview('> Quoted text\n> > Nested quote\n> - Quoted item\n> # Quoted heading'), 'Quoted text Nested quote Quoted item Quoted heading');
  assert.equal(attentionPreview('Temp dropped\n-5 degrees outside'), 'Temp dropped -5 degrees outside');
  assert.equal(attentionPreview('```ts\nconst snake_case = 2 * 3;\n# comment\n```'), 'const snake_case = 2 * 3; # comment');
});

test('keeps mention, HTML, link, image and whitespace behavior unchanged', () => {
  assert.equal(attentionPreview('Update for <@71ddeaf2-4077|Teammate> on **launch**'), 'Update for @Teammate on launch');
  assert.equal(attentionPreview('Hi <@u1|Jane_Doe>'), 'Hi @Jane_Doe');
  assert.equal(attentionPreview('[Plan](https://x.test) <@u1|Riya Shah>'), 'Plan @Riya Shah');
  assert.equal(attentionPreview('[**Bold** plan](https://x.test)'), 'Bold plan');
  assert.equal(attentionPreview('[`snake_case`](https://x.test)'), 'snake_case');
  assert.equal(attentionPreview('`[Plan](https://x.test)`'), '[Plan](https://x.test)');
  assert.equal(attentionPreview('[Docs](https://en.wikipedia.org/wiki/Foo_(bar))'), 'Docs');
  assert.equal(attentionPreview('[WIP check [Plan](https://x.test)'), '[WIP check Plan');
  assert.equal(attentionPreview('See ![arch diagram](https://x.test/a.png)'), 'See arch diagram');
  assert.equal(attentionPreview('[![linked img](https://x.test/a.png)](https://x.test)'), 'linked img');
  assert.equal(attentionPreview('![](https://x.test/a.png) Hello'), 'Hello');
  assert.equal(attentionPreview('keep []() empty'), 'keep []() empty');
  assert.equal(attentionPreview('<p><strong>Deploy:</strong> green</p><script>evil()</script>'), 'Deploy: green');
  assert.equal(attentionPreview('A &amp; B &lt; C'), 'A & B < C');
  assert.equal(attentionPreview('  hello   \n\n  world  '), 'hello world');
  assert.equal(attentionPreview(''), '');
});

test('reads a missing value as empty, as the Inbox rows pass one', () => {
  assert.equal(attentionPreview(null), '');
  assert.equal(attentionPreview(undefined), '');
});

test('stays fast on 20,000-character hostile strings of repeated markers', () => {
  const hostileInputs = [
    '*'.repeat(20_000),
    '*a '.repeat(7_000),
    '_a '.repeat(3_500) + 'b* '.repeat(3_500),
    '`'.repeat(20_000),
    '`a '.repeat(7_000),
    '~'.repeat(20_000),
    '_'.repeat(20_000),
    '[a]('.repeat(5_000),
    '# '.repeat(10_000),
    '> '.repeat(10_000),
    '<a '.repeat(7_000),
  ];

  const start = performance.now();
  for (const input of hostileInputs) {
    const result = attentionPreview(input);
    assert.equal(typeof result, 'string');
  }
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 500, `expected < 500ms on hostile 20k-char inputs, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(attentionPreview('*'.repeat(20_000)), '*'.repeat(2_000));
  assert.equal(attentionPreview('~'.repeat(20_000)), '~'.repeat(2_000));
  assert.equal(attentionPreview('`'.repeat(20_000)), '`'.repeat(2_000));
});

test('Inbox previews keep type arguments beside emphasis and code', () => {
  assert.equal(attentionPreview('**Check** Array<string> and `Map<number>` when 3 < 5'), 'Check Array<string> and Map<number> when 3 < 5');
});
