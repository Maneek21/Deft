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

test('ordinary text gives the same mentions as before', () => {
  let found = 0;
  for (const text of texts(ORDINARY, 2_000)) {
    const ids = new Set(earlierMentionIds(text));
    // ORDINARY includes two native person forms alongside the legacy markers and chips.
    if (process.env.DEFT_NATIVE_MENTIONS_ENABLED === 'true'
      && (text.includes('[[deft:person:sam-1]]') || text.includes('data-deft-ref-kind="person" data-deft-ref-id="sam-1"'))) {
      ids.add('sam-1');
    }
    assert.deepEqual(parseMentions(text).userIds.sort(), [...ids].sort(), text);
    found += ids.size;
  }
  assert.ok(found > 500, 'the texts hold mentions');
});

test('any text gives the same agent names and the same untouched tags as before', () => {
  const pieces = [...ORDINARY, '<span ', '<span', '</span>', ' data-deft-ref-kind', '>', '"', '[[deft:person:', '[[deft:document:d-1]]', ']]', ']', '@rory ', '@rory-helper ', '<spanish>', '<span\n'];
  for (const text of texts(pieces, 2_000)) {
    // An atom is never rewritten and everything else is: so is the text between the earlier atoms.
    const expected = text.split(EARLIER_ATOMS).map((part, index) => (index % 2 === 1 ? part : normalize(part).content)).join('');
    assert.equal(normalize(text).content, expected, text);
  }
});

function timeOf(read: (text: string) => unknown, piece: string, size: number): number {
  const text = piece.repeat(Math.ceil(size / piece.length));
  const started = performance.now();
  read(text);
  return performance.now() - started;
}

/**
 * Four times the text takes about four times as long, where reading it again and again would take sixteen times or
 * more. The size is doubled until it takes long enough to compare, so the check says nothing about how fast the
 * machine is; a busy moment is measured again.
 */
function assertGrowsWithTheText(name: string, read: (text: string) => unknown, piece: string) {
  for (let size = 1_000; size <= 256_000; size *= 2) {
    const least = () => Math.min(...Array.from({ length: 3 }, () => timeOf(read, piece, size)));
    if (least() < 5) continue;
    let growth = Infinity;
    for (let attempt = 0; attempt < 8 && growth > 8; attempt++) {
      growth = Math.min(growth, timeOf(read, piece, size * 4) / least());
      if (growth > 40) break;
    }
    assert.ok(growth <= 8, `${name} on ${JSON.stringify(piece)}: four times ${size} characters took ${growth.toFixed(1)} times as long`);
    return;
  }
}

test('reading time grows with the length of the text', () => {
  const pieces = ['Hello @Sam, see <@sam-1|Sam Lee> ', '<@sam-1|', '<@', '<', '<span ', '<span "', '<span>', '<span data-mention-uuid="', "<span data-mention-uuid='a' ",
    '<span data-mention-uuid=x>', '<span data-deft-ref-kind ', '<span data-deft-ref-kind>', '</span>', '[[deft:person:', '[[deft:person:a]', '@casey ', '@'];
  for (const piece of pieces) {
    assertGrowsWithTheText('parseMentions', parseMentions, piece);
    assertGrowsWithTheText('mentionChipIds', mentionChipIds, piece);
    assertGrowsWithTheText('normalizePlainAgentMentions', normalize, piece);
  }
});
