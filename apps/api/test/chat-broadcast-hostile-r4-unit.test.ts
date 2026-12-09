import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBroadcast, parseMentions } from '../src/lib/mentions.js';

const cases: Array<[string, string, boolean, boolean]> = [
  ['legacy label quoted greater-than', '<@person-nemi|<b title="x>y">@all</b>>', false, false],
  ['legacy label quoted greater-than plus outside ping', '<@person-nemi|<b title="x>y">@here</b>> @all', false, true],
  // #776 r7: the web renders this as nothing at all (an HTML block takes the whole line), checked with react-markdown + gfm + sanitize.
  ['comment backtick must not pair with later prose', '<!-- ` --> @all `tail`', false, false],
  ['code backtick must not pair with later prose', '<code>`</code> @all `tail`', false, true],
  ['person label backtick must not pair with later prose', '<span data-mention-uuid="person-nemi">`</span> @all `tail`', false, true],
  ['attribute backtick must not pair with later prose', '<b title="`">Nemi</b> @all `tail`', false, true],
  ['fence within HTML pre cannot swallow outside prose', '<pre>\n```\n</pre>\n@all', false, true],
  ['fence within comment cannot swallow outside prose', '<!--\n~~~\n-->\n@all', false, true],
  // #776 r7: the web renders this as nothing at all (an HTML block runs to a blank line), checked with react-markdown + gfm + sanitize.
  ['fence within person label cannot swallow outside prose', '<span data-mention-uuid="person-nemi">\n```\n</span>\n@all', false, false],
  ['code delimiter inside quoted attribute', '<b title="`@all`">Nemi</b> @here', true, false],
  ['fake person identity in quoted attribute', '<span title=" data-mention-uuid=\'all\'">Nemi</span>', false, false],
  ['fake reference identity in quoted attribute', '<span title=" data-deft-ref-kind=person">Nemi</span> @all', false, true],
  ['attribute backtick before unmatched prose tick', '<b title="`"> @all `', false, true],
  ['plain punctuation preserves a broadcast', 'Ready: (@all)!', false, true],
  ['Unicode astral letter on left', '\u{10400}@here', false, false],
  ['Unicode combining mark on right', '@all\u{1d165}', false, false],
  ['dot plus combining mark suffix', '@channel.\u0301', false, false],
  ['nested containers with CRLF and outside ping', '> 2) ~~~text\r\n>    @here\r\n>    ~~~\r\n@all', false, true],
  ['four-tick span containing short runs', '```` one ` @here `` @channel ``` ```` @all', false, true],
  ['empty tag then real broadcast', '<b></b>@all', false, true],
  // #776 r7: the web renders this as the text '<span title="x>y @all' (a markdown message), checked with react-markdown + gfm + sanitize.
  ['unfinished quote hides tail', '<span title="x>y @all', false, true],
  ['native nested chip then real broadcast', '<span data-deft-ref-kind="person" data-deft-ref-id="person-nemi"><span>@here</span> @all</span> @all', false, true],
];
for (const [label, input, here, all] of cases) {
  test(label, () => {
    const expected = { here, all };
    const observed = parseBroadcast(input);
    console.log(JSON.stringify({ label, input, expected, observed, result: JSON.stringify(expected) === JSON.stringify(observed) ? 'PASS' : 'FAIL' }));
    assert.deepEqual(observed, expected);
  });
}
test('person identity survives complex legacy label', () => {
  const input = '<@person-nemi|<b title="x>y">@all</b>>';
  const expected = { userIds: ['person-nemi'], here: false, all: false };
  const observed = parseMentions(input);
  console.log(JSON.stringify({ label: 'parseMentions legacy identity', input, expected, observed, result: JSON.stringify(expected) === JSON.stringify(observed) ? 'PASS' : 'FAIL' }));
  assert.deepEqual(observed, expected);
});

const fragments = [
  '<', '<a ', '<span ', '<!--', '`a``b```c````d ',
  '> - ```text\r\n> @all\r\n> ```\r\n', '<@x|',
  '<span data-mention-uuid="person-nemi"><span title="x>y">@all</span></span> ',
  '<span title="\'x>y\'">Nemi</span> ',
  '<code><pre>',
];
for (const fragment of fragments) {
  test(`linear time ${JSON.stringify(fragment)}`, () => {
    // Warm the paths before measuring; take the median to reduce GC noise.
    parseBroadcast(fragment.repeat(100));
    const times: number[] = [];
    for (const size of [100_000, 1_000_000]) {
      const input = fragment.repeat(Math.ceil(size / fragment.length)).slice(0, size);
      const samples: number[] = [];
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        parseBroadcast(input);
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      times.push(samples[1]!);
    }
    const ratio = times[1]! / times[0]!;
    const pass = times[1]! < 1500 && times[1]! <= 15 * times[0]! + 30;
    console.log(JSON.stringify({ fragment, sizes: [100_000, 1_000_000], medianMs: times.map(n => +n.toFixed(2)), ratio: +ratio.toFixed(2), expected: '1M <1500ms; approximately linear', observed: pass, result: pass ? 'PASS' : 'FAIL' }));
    assert.ok(pass, `${JSON.stringify(fragment)}: ${times.join(', ')} ms`);
  });
}

