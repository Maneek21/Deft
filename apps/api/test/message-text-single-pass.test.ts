import assert from 'node:assert/strict';
import test from 'node:test';
import { chatTextExamples, generatedChatText, longChatText, repeatedOpenings } from '../../../packages/shared/test/helpers/chat-text-fixtures.js';
import { normalizePlainAgentMentions } from '../src/lib/agent-mention-normalization.js';
import { conversationText, plainHandles } from '../src/lib/conversation-text.js';
import { keywordSearchText } from '../src/lib/keyword-text.js';
import { hasCanonicalDeftyMention, removeLegacyMentionTokens } from '../src/lib/legacy-mention-tokens.js';
import { parseMentions } from '../src/lib/mentions.js';
import { toPlainText } from '../src/lib/plain-text.js';
import { mentionSafeEnd } from '../src/lib/preview-cut.js';
import { frozenNormalizePlainAgentMentions } from './helpers/frozen-agent-mention-normalization.js';
import {
  frozenConversationText,
  frozenHasCanonicalDeftyMention,
  frozenKeywordSearchText,
  frozenMentionSafeEnd,
  frozenParseMentions,
  frozenRemoveLegacyMentionTokens,
  frozenToPlainText,
} from './helpers/frozen-message-text.js';

const agents = [
  { userId: 'casey-agent', name: 'Casey', slug: 'casey' },
  { userId: 'rory-agent', name: 'Rory', slug: 'rory' },
];
const competing = ['Casey'];

test('toPlainText matches the frozen reference on 10,000 generated chat inputs', () => {
  let sample = 0;
  for (const input of [null, undefined, ...chatTextExamples, ...generatedChatText(), longChatText(100_000)]) {
    assert.equal(toPlainText(input), frozenToPlainText(input), 'sample ' + sample);
    sample += 1;
  }
});

for (const nativeMentions of ['false', 'true']) {
  test('parseMentions matches the frozen reference on 10,000 inputs with native mentions ' + nativeMentions, (t) => {
    const name = 'DEFT_NATIVE_MENTIONS_ENABLED';
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = nativeMentions;
    let sample = 0;
    for (const input of [...chatTextExamples, ...generatedChatText(), longChatText(100_000)]) {
      assert.deepEqual(parseMentions(input), frozenParseMentions(input), 'sample ' + sample);
      sample += 1;
    }
  });
}

test('an existing mention keeps its recipient and label even when both match agent handles', () => {
  const markers = 'Hello <em>team</em>\r\n<@rory|Rory> <@casey|Ask @Rory>';
  assert.deepEqual(normalizePlainAgentMentions(markers, agents, competing), {
    content: markers, resolvedUserIds: [], ambiguousAliases: [],
  });
  assert.deepEqual(normalizePlainAgentMentions(markers + ' @Rory', agents, competing), {
    content: markers + ' <@rory-agent|Rory>', resolvedUserIds: ['rory-agent'], ambiguousAliases: [],
  });
});

test('a dash never turns an address, a malformed handle or an existing chip into a new recipient', () => {
  const people = ['one', 'two', 'rory', 'one-two', 'b'].map(name => ({ userId: 'u-' + name, name, slug: name }));
  const addresses = ['foo@a-@b', 'alice@localhost-@b', '<@id|A>-@b'];
  for (const content of addresses) {
    assert.deepEqual(plainHandles(content), []);
    assert.deepEqual(parseMentions(content).userIds, content.startsWith('<') ? ['id'] : []);
  }
  const unchanged = [
    ...addresses,
    'user@domain-@two check this', 'owner@example-@rory', 'a-b@domain-@two', 'foo-@one-@two', '@@one-@two',
    '[[deft:person:u-one]]-@two check this', '<@u-one|one>-@two check this',
    '<span data-deft-ref-kind="person" data-deft-ref-id="u-one">@one</span>-@two check this',
    '@one-<@u-two|two>', '@one-[[deft:person:u-two]]', '@one-[[deft:document:d1]]',
  ];
  for (const normalize of [normalizePlainAgentMentions, frozenNormalizePlainAgentMentions]) {
    for (const content of unchanged) {
      assert.deepEqual(normalize(content, people), { content, resolvedUserIds: [], ambiguousAliases: [] }, content);
    }
    assert.equal(normalize('@one-@two', people).content, '@one-<@u-two|two>');
    assert.equal(normalize('@one--@two', people).content, '@one--<@u-two|two>');
    assert.equal(normalize('@one-two', people).content, '<@u-one-two|one-two>');
  }
});

test('only the request outside quotes, examples and forwarded mail addresses the agent', () => {
  const ask = '@Rory';
  const marker = '<@rory-agent|Rory>';
  for (const [before, after] of [
    ['<BLOCKQUOTE cite="x">@Rory</BLOCKQUOTE> <q>@Rory</q> ', ' <pre>@Rory</pre>'],
    ['`@Rory` “@Rory” "@Rory" ', ' <code>@Rory'],
    ['```text\n@Rory\n``` ', ' ~~~\n@Rory'],
    ['  > @Rory\n &gt; @Rory\n', '\nBegin forwarded message:\n@Rory'],
    ['~~~\n@Rory\n~~~ ', '\n--- Forwarded message ---\n@Rory'],
    ['<span title="quote">Example</span> ', '\n-----Original Message-----\n@Rory'],
  ] as const) {
    const input = before + ask + after;
    const expected = { content: before + marker + after, resolvedUserIds: ['rory-agent'], ambiguousAliases: [] };
    for (const normalize of [normalizePlainAgentMentions, frozenNormalizePlainAgentMentions]) {
      assert.deepEqual(normalize(input, agents), expected, input);
    }
  }
});

test('agent-name normalization matches the frozen reference on 10,000 generated chat inputs', () => {
  let sample = 0;
  for (const input of [...chatTextExamples, ...generatedChatText(), longChatText(100_000)]) {
    const reason = 'sample ' + sample;
    assert.equal(hasCanonicalDeftyMention(input), frozenHasCanonicalDeftyMention(input), reason);
    assert.equal(removeLegacyMentionTokens(input), frozenRemoveLegacyMentionTokens(input), reason);
    assert.deepEqual(
      normalizePlainAgentMentions(input, agents, competing),
      frozenNormalizePlainAgentMentions(input, agents, competing),
      reason,
    );
    sample += 1;
  }
});

test('mentionSafeEnd and keywordSearchText match the frozen reference on ordinary chat inputs', () => {
  let sample = 0;
  for (const input of [...chatTextExamples, ...generatedChatText(), longChatText(100_000)]) {
    const reason = 'sample ' + sample;
    assert.equal(mentionSafeEnd(input, 200), frozenMentionSafeEnd(input, 200), reason);
    assert.equal(keywordSearchText(input), frozenKeywordSearchText(input), reason);
    sample += 1;
  }
});

for (const [label, fn] of [
  ['toPlainText', toPlainText],
  ['parseMentions', parseMentions],
  ['normalizePlainAgentMentions', (input: string) => normalizePlainAgentMentions(input, agents, competing)],
  ['hasCanonicalDeftyMention', hasCanonicalDeftyMention],
  ['removeLegacyMentionTokens', removeLegacyMentionTokens],
  ['mentionSafeEnd', (input: string) => mentionSafeEnd(input, 200)],
  ['keywordSearchText', keywordSearchText],
] as const) {
  test(label + ' processes 100,000 characters of formatted chat within two seconds', (t) => {
    if (label === 'parseMentions') {
      const name = 'DEFT_NATIVE_MENTIONS_ENABLED';
      const previous = process.env[name];
      t.after(() => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      });
      process.env[name] = 'false';
    }
    // Generous on purpose: a shared runner is slow, and text read again and
    // again took from 10 seconds to minutes.
    for (const input of [longChatText(100_000), ...repeatedOpenings(40_000)]) {
      const start = performance.now();
      fn(input);
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 2_000, label + ' took ' + elapsed.toFixed(2) + ' ms on ' + input.slice(0, 30));
    }
  });
}

test('toPlainText stays linear on repeated unfinished openings', () => {
  const { indexOf } = String.prototype;
  const measureIndexOfWork = (input: string) => {
    let scanned = 0;
    try {
      String.prototype.indexOf = function (this: string, needle: string, from = 0) {
        const at = indexOf.call(this, needle, from);
        scanned += 1 + Math.max(0, (at < 0 ? this.length : at) - from);
        return at;
      };
      toPlainText(input);
      return scanned;
    } finally {
      String.prototype.indexOf = indexOf;
    }
  };
  for (const piece of ['<@', '<@rory|']) {
    const small = measureIndexOfWork(piece.repeat(64));
    const large = measureIndexOfWork(piece.repeat(256));
    assert.ok(large <= 8 * small, `toPlainText ${JSON.stringify(piece)}: scan work grew from ${small} to ${large}`);
  }
});

test('mentionSafeEnd and keywordSearchText stay fast on 15,000 unfinished native tokens', () => {
  // Unbounded [[deft:...]] scans grow quadratically on repeated unfinished tokens;
  // with bounded kind/id lengths, 15,000 openings finish in a few milliseconds.
  const unfinishedTokens = '[[deft:person:'.repeat(15_000);
  for (const [label, fn] of [
    ['mentionSafeEnd', (s: string) => mentionSafeEnd(s, 200)],
    ['keywordSearchText', keywordSearchText],
  ] as const) {
    const start = performance.now();
    fn(unfinishedTokens);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 1_000, `${label} took ${elapsed.toFixed(2)} ms on 15,000 unfinished native tokens`);
  }
});

/** 10,000 short texts of the pieces that open and close a quote, a tag, code or a forwarded message. */
function* generatedQuotedText(): Generator<string> {
  const pieces = ['“', '“', '”', '"', '=', '="', '<q', '<q>', '</q>', '</q >', '<code class="a', '<Code>', '</code>', '<pre ', '</pre>', '<blockquote>', '</blockquote>', '>',
    '`', '```', '~~~', '\n', '\n', '\r\n', '&gt;', ' ', 'word', '@casey', '<@rory|Rory>', '\nforwarded message:', '-- original message -', 'é🙂', '<question>'];
  let state = 172;
  const random = (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % max;
  };
  for (let i = 0; i < 10_000; i += 1) yield Array.from({ length: 1 + random(24) }, () => pieces[random(pieces.length)]).join('');
}

test('conversationText matches the frozen reference on 20,000 generated texts', () => {
  let left = 0;
  for (const input of [...chatTextExamples, ...generatedChatText(), ...generatedQuotedText(), longChatText(5_000)]) {
    const text = conversationText(input);
    assert.equal(text, frozenConversationText(input), JSON.stringify(input));
    if (text !== input) left += 1;
  }
  assert.ok(left > 5_000, `only ${left} texts had anything to leave out`);
});

test('conversationText takes as long for one long text as for the same characters in forty', () => {
  for (const piece of ['“', '“a ', '<q ', '<code class="a ', '"', '`', '<q>', '<', '\n>']) {
    const short = piece.repeat(1_250);
    const long = piece.repeat(50_000);
    let growth = Infinity;
    // Read in full each time, a long text costs forty times as much. The best of a few tries leaves out what else the computer does.
    for (let tries = 0; tries < 6 && growth > 8; tries += 1) {
      const start = performance.now();
      for (let i = 0; i < 40; i += 1) conversationText(short);
      const between = performance.now();
      conversationText(long);
      growth = Math.min(growth, (performance.now() - between) / Math.max(between - start, 0.05));
    }
    assert.ok(growth <= 8, `${JSON.stringify(piece)}: forty times the text took ${growth.toFixed(1)} times as long as forty texts`);
  }
});
