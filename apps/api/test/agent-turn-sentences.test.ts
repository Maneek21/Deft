import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideEmployeeThreadFollow, type ThreadPriorMessage } from '../src/lib/employee-thread-follow.js';
import { conversationText } from '../src/lib/conversation-text.js';
import { normalizePlainAgentMentions } from '../src/lib/agent-mention-normalization.js';
import { plainMentionIds } from '../src/lib/plain-mentions.js';
import { directReply, isDeftNotice, threadMentions } from '../src/lib/thread-turns.js';

const now = new Date('2026-12-21T10:03Z');
const day = 24 * 60 * 60_000;
const employee = (name: string) => ({
  id: name, name, userId: 'agent-' + name, isActive: true, isPostingOnly: false, isDeleted: false, hasSpaceAccess: true,
});
const ember = employee('Ember');
const robin = employee('Robin');
const finch = employee('Finch');
const dana = (content: string) => ({ userId: 'dana', content });
const kai = (content: string) => ({ userId: 'kai', content });
const ask = { ...dana('<@agent-Ember|Ember> what is left?'), asked: [ember] };
const answer = (agent = ember, age = 60_000) => ({
  userId: agent.userId, content: 'Tasks A, B, and C.', employee: agent, isAgentUser: true, createdAt: new Date(+now - age),
});
const root = kai('Let us plan Q2 launch');
const prior = [root, ask, answer()];
const away = [...prior, dana('Kai, can you take Task A?')];
const other = { userId: 'defty', isAgentUser: true, isDefty: true };
const sameName = [{ userId: 'human-robin', content: 'I am booking travel' }, answer(robin)];
const solo = [ask, answer(ember, 7 * day)];
const old = [root, ...solo];

type Sentence = [text: string, expected: 'Ember' | 'Robin' | 'Finch' | null,
  history?: ThreadPriorMessage[], names?: string[], author?: string];

const ben = ['Ben'];
const withBen = [{ userId: 'ben', content: 'Afternoon planning' }, ask, answer()];
const toBen = [...withBen, dana('Ben, take Task A?')];

const mixed = [...withBen, answer(robin)];
const sentences: Sentence[] = [
  ['Thanks!', null, withBen, ben],
  ['Thanks!', null, [...toBen, { userId: 'ben', content: 'Sure, on it.' }], ben],
  ['Thanks! Can you check again?', 'Ember', withBen, ben],
  ['Include Q3 too?', 'Ember', [ask], ['Dana'], 'ben'],
  ['And keep it short', 'Ember', [ask, { userId: 'ben', content: 'Include Q3 too?' }], ben],
  ['Still good?', 'Ember', solo, []],
  ['Still good?', null, old, ben],
  ['Ember, can you double check Robin’s numbers?', 'Ember', mixed, ben],
  ['Defty, can you check that?', null, [other, ...withBen], ben],
  ['Ember, can you verify that?', 'Ember', [...withBen, other], ben],
  ['And Friday?', 'Ember', [...mixed, dana('Ember, check this')], ben],
  ['And Friday?', null, [other, ...withBen, dana('Defty, check this')], ben],
  ['And Friday?', 'Ember', [...withBen, other, dana('Ember, check this')], ben],
  ['Which day?', 'Robin', mixed, ben],
  ['Robin, please check.', 'Robin', [ask, { ...dana('compare'), asked: [ember, robin] }]],
  ['Ben, can you check the numbers, please?', null, withBen, ben],
  ['Ben, look at this, thanks!', null, withBen, ben],
  ['Ben, let us meet at noon, ok?', null, withBen, ben],
  ['Ben, check Q1, Friday?', null, withBen, ben],
  ['Hey, Ben, can you check, please?', 'Ember', withBen, ben],
  ['Ember, can you check the numbers, please?', 'Ember', toBen, ben],
  ['Ember, look at this, thanks!', 'Ember', toBen, ben],
  ['Ben, can you check this, right?', null, withBen, ben],
  ['We told Ben, and he agreed.', 'Ember', withBen, ben],
  ['I asked Ben, he said yes.', 'Ember', withBen, ben],
  ['Unlike Ben, I prefer option B.', 'Ember', withBen, ben],
  ['Because of Ben, the deploy slipped.', 'Ember', withBen, ben],
  ['Last week Ben, Maya, and I met.', 'Ember', withBen, ben],
  ['I think Ben - we should wait.', 'Ember', withBen, ben],
  ['Ask Ben: did it pass?', 'Ember', withBen, ben],
  ['Ben: can you review the Q2 deck?\n\nSpecifically slides 4 and 5.', null, prior, ['Ben']],
  ['Ember: can you review the Q2 deck?\n\nSpecifically slides 4 and 5.', 'Ember', away],
  ['Kai, can you take Task A?', null],
  ["Sure, I'll take Task A.", null, away, ['Dana'], 'kai'],
  ['Thanks!', null, [...away, kai("Sure, I'll take Task A.")]],
  ['Yeah finance approved $12k last week.', null, [...prior, kai("Wait, didn't finance say $12k?")]],
  ['Can you expand on Task B?', 'Ember', prior, ['Dana'], 'kai'],
  ['On it.', null, [...prior, dana('@kai can you take Task A?')], ['Dana'], 'kai'],
  ['Can you expand point 2?', 'Ember', [ask, { ...dana('<@agent-Robin|Robin> Q2'), asked: [robin] }, answer()]],
  ['Any thoughts?', null, [{ ...dana('<@agent-Ember|Ember> <@agent-Robin|Robin> compare'), asked: [ember, robin] }]],
  ['And Tuesday?', 'Ember', [...prior, { ...other, isNotice: isDeftNotice({ kind: 'defty_reply_failed' }) }]],
  ['Make it short please.', 'Ember', [other, ask]],
  // The active agent wins a first-name tie, regardless of the subject.
  ['Robin, can you check Q2?', 'Robin', sameName, ['Robin']],
  ['Robin, did you book the flight?', 'Robin', sameName, ['Robin']],
  ['Robin, check Q2', 'Finch', [answer(finch)], []],
  ['Can you check this, Kai?', 'Ember'],
  ['Kai can you take Task A?', 'Ember'],
  ['Hey, Kai, can you check?', 'Ember'],
  ['Thanks, Kai, can you check?', 'Ember'],
  ['Kai — can you book it?', 'Ember'],
  ['I think Kai should review Task A.', 'Ember'],
  ["<blockquote><p>Kai: let's ship Friday</p></blockquote><p>Can you summarize this?</p>", 'Ember'],
  ['Kai: we should postpone the release\n\nCan you summarize his concerns?', null],
  ['> @kai: ship Friday\nCan you summarize what was decided?', 'Ember'],
  ['Please upgrade @types/node in package.json', 'Ember'],
  ['Did the build pass?', 'Ember', [...prior, dana('Please upgrade @types/node in package.json')]],
  ['Schedule the sync @3pm tomorrow', 'Ember'],
  ['Hallo Kai, kannst du das prüfen?', 'Ember'],
  ['@müller bitte prüfen', null],
  ['Hola Kai, ¿puedes revisar esto?', 'Ember'],
  ['@josé por favor revisa', null],
  ['नमस्ते Kai, क्या आप इसे देख सकते हैं?', 'Ember'],
  ['@राहुल यह देखो', null],
  ['राहुल, यह देखो', null, prior, ['राहुल']],
  ['kai, can you book the room?', null],
  ['no, i meant tuesday', 'Ember', prior, ['No']],
  ['👋 Kai, can you check?', 'Ember'],
  ['Kai 👋, can you check?', 'Ember'],
  ['👍', 'Ember'],
  ['Can [[deft:person:u-kai]] check?', null],
  ['Any update on this?', 'Ember', solo, []],
  ['By Friday please', null, [dana('@ember check Q1')], []],

  ['And next Tuesday?', null, away],
  ['Hey, Ember, can you help?', null, away],
  ['And why?', 'Ember', [...away, dana('Ember, come back')]],
  ['Another one?', 'Ember', [...away, answer()]],
  ['By Monday, Ember?', null, away],
  ['Can you check that?', null, old],
  ['Ember: is it done?', 'Ember', old],
  ['Still there?', 'Ember', [root, answer(ember, day)]],
  ['Still there after a day?', null, [root, answer(ember, day + 1)]],
  ['Good morning Kai: thoughts?', 'Ember'],
  ['Hi there Kai - please help', 'Ember'],
  ['Kai – any concerns?', 'Ember'],
  ['👋🏽 Kai: please check', 'Ember'],
  ['Tell me what Kai thinks.', 'Ember'],
  ['Mail me at kai@ember.com.', 'Ember'],
  ['Contact müller@kai.example', 'Ember'],
  ['`@kai` is in the sample', 'Ember'],
  ['```ts\n@kai\n```\nCan you explain?', 'Ember'],
  ['<pre><code>@kai</code></pre> Can you explain?', 'Ember'],
  ['<blockquote>[[deft:person:kai]]</blockquote>What changed?', 'Ember'],
  ['“Kai, please check” is a quote.', 'Ember'],
  ['What do you think?\n---------- Forwarded message ---------\n@kai', 'Ember'],
  ['Please ask @李 to look', null],
  ['@سارة هل يمكنك المساعدة؟', null],
  ['@design please check', null],
  ['Are we done?', null, [...prior, dana('@design please check')]],
  ['And this one?', 'Ember', [...prior, dana('> @design please check\nCan you explain?')]],
  ['And this one too?', 'Ember', [...prior, dana('Run `@deploy` please')]],
  ['Please check @types/node and @types/react', 'Ember'],
  ['Please ask @types.', null],
  ['Hallo Ember, geht das?', null, away],
  ['नमस्ते Ember, क्या आप इसे देख सकते हैं?', null, away],
  ['👋 Ember, any news?', null, away],
  ['I think Ember should review.', null, away],
  ['One more?', 'Ember', [...away, ask]],
];

test('self-replies and an opening name leave the choice to the thread', () => {
  for (const [user_id, content, expected] of [
    ['dana', 'And also check Q3?', null],
    [ember.userId, 'Ben, what do you think of this?', null],
    [ember.userId, 'And also check Q3?', ember.userId],
  ] as const) {
    assert.equal(directReply({ id: 'reply', user_id, metadata: null }, 'root', content, 'dana')?.userId ?? null, expected);
  }
});

test('handles and picked names in the first paragraph keep their recipients', () => {
  const agents = [ember, robin].map(({ userId, name }) => ({ userId, name, slug: name.toLowerCase() }));
  for (const [content, expected] of [
    ['Note: @ember please check the deploy\n\nLogs are attached below.', [ember.userId]],
    ['Question: <@agent-Ember|Ember> what did we decide?\n\nBen and I are reviewing.', [ember.userId]],
    ['Update: @ember @robin please review\n\nDetails in the doc.', [ember.userId, robin.userId]],
    ['FYI: @ember check Q2\n\nThanks!', [ember.userId]],
    ['<p>Hey @ember</p>', [ember.userId]],
  ] as const) {
    const normalized = normalizePlainAgentMentions(content, agents);
    assert.deepEqual(threadMentions(normalized.content).userIds, expected, content);
  }
  for (const content of ['Note: @ben check\n\nDetails', '@types/node @3pm @ben']) {
    assert.deepEqual(plainMentionIds(conversationText(content), [{ id: 'ben', name: 'Ben', email: null }]), ['ben']);
  }
});

test('who hears each follow-up, with native mentions disabled', () => {
  const flag = process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
  try {
    const wrong: string[] = [];
    for (const [content, expected, priorMessages = prior, participantFirstNames = ['Kai'], actorUserId = 'dana'] of sentences) {
      const result = decideEmployeeThreadFollow({
        spaceType: 'public', parentId: 'thread', actorIsAgent: false, actorUserId,
        content, priorMessages, participantFirstNames, now,
      });
      if (result.followEmployeeId !== expected) wrong.push(`${content} → ${result.followEmployeeId} (${result.reason}), wanted ${expected}`);
    }
    assert.deepEqual(wrong, []);
  } finally {
    if (flag === undefined) delete process.env.DEFT_NATIVE_MENTIONS_ENABLED;
    else process.env.DEFT_NATIVE_MENTIONS_ENABLED = flag;
  }
});
