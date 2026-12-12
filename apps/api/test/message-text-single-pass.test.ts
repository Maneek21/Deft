import assert from 'node:assert/strict';
import test from 'node:test';
import { chatTextExamples, generatedChatText, longChatText, repeatedOpenings } from '../../../packages/shared/test/helpers/chat-text-fixtures.js';
import { normalizePlainAgentMentions } from '../src/lib/agent-mention-normalization.js';
import { hasCanonicalDeftyMention, removeLegacyMentionTokens } from '../src/lib/legacy-mention-tokens.js';
import { parseMentions } from '../src/lib/mentions.js';
import { toPlainText } from '../src/lib/plain-text.js';
import { mentionSafeEnd } from '../src/lib/preview-cut.js';
import { frozenNormalizePlainAgentMentions } from './helpers/frozen-agent-mention-normalization.js';
import {
  frozenHasCanonicalDeftyMention,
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

test('parseMentions treats a raw bracket before the person attribute as the end of the chip', () => {
  const input = '<span title="1 > 0" data-mention-uuid="casey">@Casey</span>';
  assert.deepEqual(parseMentions(input).userIds, []);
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

for (const [label, fn] of [
  ['toPlainText', toPlainText],
  ['parseMentions', parseMentions],
  ['normalizePlainAgentMentions', (input: string) => normalizePlainAgentMentions(input, agents, competing)],
  ['hasCanonicalDeftyMention', hasCanonicalDeftyMention],
  ['removeLegacyMentionTokens', removeLegacyMentionTokens],
  ['mentionSafeEnd', (input: string) => mentionSafeEnd(input, 200)],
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
