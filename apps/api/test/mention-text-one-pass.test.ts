/** Mentions are read in one pass over the text, with the same answers on ordinary text as before (169). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizePlainAgentMentions } from '../src/lib/agent-mention-normalization.js';
import { mentionChipIds } from '../src/lib/broadcast-text.js';
import { parseMentions } from '../src/lib/mentions.js';

const agents = [
  { userId: 'casey-agent', name: 'Casey', slug: 'casey' },
  { userId: 'rory-agent', name: 'Rory', slug: 'rory-helper' },
];
const normalize = (text: string) => normalizePlainAgentMentions(text, agents, ['rory']);

/** How mentions were read before: the reference for ordinary text. */
function earlierMentionIds(content: string): string[] {
  const ids = new Set<string>();
  for (const match of content.matchAll(/<@([^|>]+)\|[^>]+>/g)) ids.add(match[1]!);
  for (const match of content.matchAll(/<span\b[^>]*\bdata-mention-uuid=(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi)) {
    ids.add((match[1] ?? match[2] ?? match[3])!);
  }
  return [...ids].filter((id) => !['here', 'all', 'channel'].includes(id.toLowerCase()));
}
const EARLIER_ATOMS = /(<span\b[^>]*data-deft-ref-kind[^>]*>[\s\S]*?<\/span>|\[\[deft:(?:person|task|wiki_page):[^\]]+\]\])/gi;

/** The same numbers on every run. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}
function* texts(pieces: string[], count: number) {
  const next = random(169);
  for (let i = 0; i < count; i++) yield Array.from({ length: 1 + next(12) }, () => pieces[next(pieces.length)]!).join('');
}

const ORDINARY = [
  '<p>', '</p>', '<strong>', '</strong>', '<br>', '\n', ' ', 'See you at 5', 'a < b and c > d ', '1 | 2 ', '"quoted" ', "it's ", 'é 😀 ',
  '@Sam ', '@casey ', '@all ', 'ops@example.test ', '`code` ', '&gt; ', '[[deft:person:sam-1]] ', '[[deft:task:t-1]] ',
  '<@sam-1|Sam Lee> ', '<@jo-2|Jo> ', '<@all|all> ', '<@here|here>',
  '<span class="mention" data-mention-uuid="sam-1" data-mention-name="Sam Lee">@Sam Lee</span> ',
  '<span data-mention-name="Jo" data-mention-uuid="jo-2">@Jo</span>', "<span data-mention-uuid='kim-3'>@Kim</span> ", '<SPAN data-mention-uuid=lee-4>@Lee</SPAN> ',
  '<span data-mention-uuid="all">@all</span> ', '<span class="x">plain</span> ',
  '<span data-deft-ref-kind="person" data-deft-ref-id="sam-1">@Person</span> ',
];

function withNativeMentions(enabled: boolean, check: () => void) {
  const previous = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  try {
    process.env.DEFT_NATIVE_MENTIONS_ENABLED = String(enabled);
    check();
  } finally {
    if (previous === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = previous;
  }
}

test('ordinary text gives the same mentions as before', () => withNativeMentions(false, () => {
  let found = 0;
  for (const text of texts(ORDINARY, 2_000)) {
    const ids = earlierMentionIds(text);
    assert.deepEqual(parseMentions(text).userIds.sort(), ids.sort(), text);
    found += ids.length;
  }
  assert.ok(found > 500, 'the texts hold mentions');
}));

test('ordinary text includes native person references with mentions enabled', () => withNativeMentions(true, () => {
  let found = 0;
  for (const text of texts(ORDINARY, 2_000)) {
    const ids = new Set(earlierMentionIds(text));
    // ORDINARY includes two native person forms alongside the legacy markers and chips.
    if (text.includes('[[deft:person:sam-1]]') || text.includes('data-deft-ref-kind="person" data-deft-ref-id="sam-1"')) {
      ids.add('sam-1');
    }
    assert.deepEqual(parseMentions(text).userIds.sort(), [...ids].sort(), text);
    found += ids.size;
  }
  assert.ok(found > 500, 'the texts hold mentions');
}));

test('native person references join legacy mentions once, ignoring other resource kinds', () => withNativeMentions(true, () => {
  const text = '[[deft:person:sam-1]] [[deft:task:t-1]] <@sam-1|Sam> <@jo-2|Jo> '
    + '<span data-deft-ref-kind="person" data-deft-ref-id="kim-3">@Person</span>';
  assert.deepEqual(parseMentions(text).userIds.sort(), ['jo-2', 'kim-3', 'sam-1']);
  assert.deepEqual(parseMentions('[[deft:person:sam-1]]').userIds, ['sam-1']);
}));

test('any text gives the same agent names and the same untouched tags as before', () => {
  const pieces = [...ORDINARY, '<span ', '<span', '</span>', ' data-deft-ref-kind', '>', '"', '[[deft:person:', '[[deft:document:d-1]]', ']]', ']', '@rory ', '@rory-helper ', '<spanish>', '<span\n'];
  for (const text of texts(pieces, 2_000)) {
    // An atom is never rewritten and everything else is: so is the text between the earlier atoms.
    const expected = text.split(EARLIER_ATOMS).map((part, index) => (index % 2 === 1 ? part : normalize(part).content)).join('');
    assert.equal(normalize(text).content, expected, text);
  }
});

/**
 * Count positions searched, including the remaining suffix on a miss. Scope
 * the counters to one synchronous read so the test runner never uses them.
 * RegExp offsets cannot show internal backtracking, so also check below that
 * unfinished markup goes through the explicit delimiter and tag readers.
 */
function scanWork(read: (text: string) => unknown, text: string) {
  const { indexOf, charCodeAt } = String.prototype;
  const { exec } = RegExp.prototype;
  const work = { searches: 0, characters: 0, patterns: 0, delimiterMisses: 0 };
  try {
    String.prototype.indexOf = function (this: string, needle: string, from = 0) {
      const at = indexOf.call(this, needle, from);
      work.searches += 1 + Math.max(0, (at < 0 ? this.length : at) - from);
      if (at < 0 && this === text && (needle === '>' || needle === ']')) work.delimiterMisses++;
      return at;
    };
    String.prototype.charCodeAt = function (this: string, at: number) {
      work.characters++;
      return charCodeAt.call(this, at);
    };
    RegExp.prototype.exec = function (this: RegExp, input: string) {
      const from = this.global || this.sticky ? this.lastIndex : 0;
      const match = exec.call(this, input);
      const end = match ? match.index + match[0].length : this.sticky ? from : input.length;
      work.patterns += 1 + Math.max(0, end - from);
      return match;
    };
    read(text);
    return work;
  } finally {
    RegExp.prototype.exec = exec;
    String.prototype.charCodeAt = charCodeAt;
    String.prototype.indexOf = indexOf;
  }
}

test('four times the text takes at most eight times the scan work', () => withNativeMentions(false, () => {
  const pieces = ['Hello @Sam, see <@sam-1|Sam Lee> ', '<@sam-1|', '<@sam-1|>', '<@p|> count> 5 ', '<@q|>Wen (QA)> 2pm ',
    '<@', '<', '<span ', '<span "', '<span>', '<span data-mention-uuid="', "<span data-mention-uuid='a' ",
    '<span data-mention-uuid=x>', '<span data-deft-ref-kind ', '<span data-deft-ref-kind>', '</span>', '[[deft:person:', '[[deft:person:a]', '@casey ', '@'];
  for (const piece of pieces) {
    for (const read of [parseMentions, mentionChipIds, normalize]) {
      const sample = piece.repeat(16);
      const small = scanWork(read, sample);
      const large = scanWork(read, sample.repeat(4));
      const label = `${read.name} on ${JSON.stringify(piece)}`;
      assert.ok(small.patterns > 0, label);
      for (const key of ['patterns', 'searches', 'characters'] as const) {
        assert.ok(large[key] <= 8 * small[key], `${label}: ${key} grew from ${small[key]} to ${large[key]}`);
      }
      if (piece === '<span ' && read !== normalize) assert.ok(small.characters >= sample.length - 5, label);
      if ((piece === '<@sam-1|' && read === parseMentions)
        || ((piece === '<span ' || piece === '[[deft:person:') && read === normalize)) {
        assert.equal(small.delimiterMisses, 1, label);
        assert.equal(large.delimiterMisses, 1, label);
      }
    }
  }
}));

for (const enabled of [false, true]) {
  for (const [name, suffix] of [
    ['>Tala', ' 2pm'], ['>Tala', '👋'], ['>Wen (QA)', ' please review'], ['> Pat', ' 2pm'],
  ] as const) {
    test(`direct and typed mentions of ${name} before "${suffix}" (native mentions ${enabled})`, () => withNativeMentions(enabled, () => {
      const agent = { userId: 'q2', name, slug: 'reviewer' };
      const result = normalizePlainAgentMentions(`Ask @reviewer${suffix}`, [agent]);
      assert.deepEqual(result.resolvedUserIds, ['q2']);
      assert.equal(result.content, `Ask <@q2|${name}>${suffix}`);
      assert.deepEqual({
        direct: parseMentions(`Ask <@q2|${name}>${suffix}`).userIds,
        alias: parseMentions(result.content).userIds,
      }, { direct: ['q2'], alias: ['q2'] });
    }));
  }

  test(`an exact alias keeps its recipient even when the label looks like a comparison or tag (native mentions ${enabled})`, () => withNativeMentions(enabled, () => {
    for (const name of ['> count', '>Tala', '> A -', '>Lee <QA>']) {
      const agent = { userId: 'q2', name, slug: 'reviewer' };
      const result = normalizePlainAgentMentions('Ask @reviewer 5 questions', [agent]);
      assert.deepEqual(result.resolvedUserIds, ['q2']);
      assert.equal(result.content, 'Ask <@q2|reviewer> 5 questions', name);
      assert.deepEqual(parseMentions(result.content).userIds, ['q2'], name);
    }
  }));

  test(`leading ">" labels keep their recipients (native mentions ${enabled})`, () => withNativeMentions(enabled, () => {
    const rio = { userId: 'q2', name: '>Rio <3', slug: 'rio' };
    const { content } = normalizePlainAgentMentions('Could @rio review?', [rio]);
    assert.equal(content, 'Could <@q2|>Rio <3> review?');
    assert.deepEqual(parseMentions(content).userIds, ['q2']);
    assert.deepEqual(parseMentions('Hi <@p1|>Nia <3>!').userIds, ['p1']);
    const adjacent = '<@empty|><@p1|> Pat><@q2|>><@p1|> Pat> [[deft:person:q2]]';
    assert.deepEqual(parseMentions(adjacent).userIds.sort(), ['p1', 'q2']);
  }));

  test(`empty labels cannot use a ">" in nearby prose (native mentions ${enabled})`, () => withNativeMentions(enabled, () => {
    for (const text of [
      '<@p1|> total > 5 today', 'Hi <@p1|> A -> B', 'Hi <@p1|>\n> Please reply',
      '<@q1|> count > 5', '<@p1|> total>5', '<@p1|> count> 5', '<@p1|> A=>B', '<@p1|> <em>later</em>',
      '<@p1|>total>5', '<@p1|>count> 5', '<@p1|> A>B',
    ]) {
      assert.deepEqual(parseMentions(text).userIds, [], text);
      assert.deepEqual(parseMentions(text + '<@q2|>Rio <3>').userIds, ['q2'], text);
    }
  }));
}
