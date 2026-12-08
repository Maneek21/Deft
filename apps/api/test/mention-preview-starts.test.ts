/**
 * Lane SECFIX: the start of a text as a preview of a set length (the
 * dashboard's Unread card shows 80 characters of a chat's last message).
 *
 * The card used to cut the stored text at 80 characters and print it, so a
 * mention showed as `[[deft:person:…]]`, often cut in half. mentionPreviewStarts
 * names the mentions first, for the reader, and then keeps the first `limit`
 * characters of what is shown: a stored token is never cut, and a name is
 * whole or left out.
 *
 * No database: the names come from a resolver given here. The route is
 * covered in dashboard-unread-mention-names-http-db.test.ts.
 *
 * Run: pnpm --filter @deft/api exec tsx --test test/mention-preview-starts.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeMentionKey, type NativeMentionRef } from '@deft/shared';
import { mentionPreviewStarts, type MentionLabelResolver } from '../src/lib/mention-preview-text.js';

const reader = { orgId: 'org-1', userId: 'reader-1' };
const person = (id: string) => `[[deft:person:${id}]]`;
const NAMES: Record<string, string> = { ada: 'Ada Lovelace', grace: 'Grace Hopper', al: 'Al' };

function namesFor() {
  const asked: string[][] = [];
  const resolve: MentionLabelResolver = async (_reader, refs) => {
    asked.push(refs.map(nativeMentionKey));
    return refs.map((ref: NativeMentionRef) => NAMES[ref.resource_id]
      ? { ref, state: 'available' as const, label: NAMES[ref.resource_id] }
      : { ref, state: 'unavailable' as const });
  };
  return { asked, resolve };
}

test('a preview names its mentions, then keeps the first 80 characters', async () => {
  const { resolve } = namesFor();
  const [named, unknown, plain, long, none] = await mentionPreviewStarts(reader, [
    `Ping ${person('ada')} and @${person('grace')} before Friday`,
    `Ask ${person('gone')} about it`,
    'No mention here',
    'y'.repeat(200),
    null,
  ], 80, resolve);
  assert.equal(named, 'Ping @Ada Lovelace and @Grace Hopper before Friday');
  // Someone the reader may not be told, or who is not there, is the kind, as in the Inbox.
  assert.equal(unknown, 'Ask @Person about it');
  assert.equal(plain, 'No mention here');
  assert.equal(long, 'y'.repeat(80));
  assert.equal(none, null);
});

test('a stored token that crosses character 80 is named whole or left out, and is never shown as stored', async () => {
  const { resolve } = namesFor();
  const crossing = (lead: number) => `${'x'.repeat(lead)} ${person('ada')} and more`;
  const leads = [62, 66, 67, 72];
  for (const lead of leads) {
    const old = crossing(lead).slice(0, 80);
    assert.ok(old.includes('[[deft:') && !old.includes(']]'), `lead ${lead}: the old cut ended inside the token`);
  }
  const [whole, exact, out, late] = await mentionPreviewStarts(reader, leads.map(crossing), 80, resolve);
  // The name fits within 80 shown characters: it is whole, and the text after it is cut.
  assert.equal(whole, `${'x'.repeat(62)} @Ada Lovelace and`);
  assert.equal(exact, `${'x'.repeat(66)} @Ada Lovelace`);
  // It does not fit: it is left out, with the space before it.
  assert.equal(out, 'x'.repeat(67));
  assert.equal(late, 'x'.repeat(72));
  for (const shown of [whole, exact, out, late]) {
    assert.ok(shown!.length <= 80);
    assert.equal(shown!.includes('[['), false);
  }
});

test('only the start of a long message is read: one lookup for all the texts, and none for what is far past the limit', async () => {
  const { asked, resolve } = namesFor();
  const far = `${person('ada')} ${'z'.repeat(1000)} ${person('grace')}`;
  const [first, second] = await mentionPreviewStarts(reader, [far, `Hi ${person('ada')}`], 80, resolve);
  assert.equal(first, `@Ada Lovelace ${'z'.repeat(66)}`);
  assert.equal(second, 'Hi @Ada Lovelace');
  assert.deepEqual(asked, [['person:ada']]);

  // Nothing to name: nobody is asked.
  asked.length = 0;
  assert.deepEqual(await mentionPreviewStarts(reader, ['plain', null], 80, resolve), ['plain', null]);
  assert.deepEqual(asked, []);
});

test('a message that opens with many mentions shows the names that fit, and nothing of a token the read stopped in', async () => {
  const { resolve } = namesFor();
  // Each stored token is 19 characters and each name 13: the read stops inside a token long before 80 names are needed.
  const many = Array.from({ length: 40 }, () => person('ada')).join('');
  const [shown] = await mentionPreviewStarts(reader, [many], 80, resolve);
  assert.equal(shown, '@Ada Lovelace'.repeat(6));
  assert.equal(shown!.includes('[['), false);

  // Short names, so everything read fits in 80 characters. The read stops between the two brackets that open the
  // next token, with and without an "@" typed before it: neither a bracket nor that "@" is left at the end.
  const bare = `Hi ${Array.from({ length: 40 }, () => person('al')).join('')}`;
  assert.equal(bare.slice(399, 401), '[[', 'character 400 is the second bracket of a token');
  const typed = `${'x'.repeat(17)} ${Array.from({ length: 40 }, () => `@${person('al')}`).join('')}`;
  assert.equal(typed.slice(398, 401), '@[[', 'character 400 is the second bracket of a token typed with an "@"');
  const [afterBare, afterTyped] = await mentionPreviewStarts(reader, [bare, typed], 80, resolve);
  assert.equal(afterBare, `Hi ${'@Al'.repeat(22)}`);
  assert.equal(afterTyped, `${'x'.repeat(17)} ${'@Al'.repeat(20)}`);
});

test('the read stopping between the brackets of an escaped token keeps its literal bracket', async () => {
  const { resolve } = namesFor();
  // A token escaped with a backslash is literal text, so its first bracket is text too: the read keeps it. Short
  // names, so everything read fits in 80 characters: 22 tokens and "pp" are 398 stored characters, then the
  // backslash, and the escaped token's two brackets are characters 400 and 401.
  const text = `${Array.from({ length: 22 }, () => person('al')).join('')}pp\\${person('ada')} ${'q'.repeat(200)}`;
  assert.equal(text.slice(398, 401), '\\[[', 'characters 399 to 401 are the backslash and the two brackets');
  const [shown] = await mentionPreviewStarts(reader, [text], 80, resolve);
  assert.equal(shown, `${'@Al'.repeat(22)}pp\\[`);
});

test('the read never stops inside an emoji', async () => {
  const { resolve } = namesFor();
  // Short names, so everything read fits in 80 characters: 22 tokens and "xxx" are 399 stored characters, and the
  // emoji that follows takes characters 400 and 401. The read stops before it, not between its two halves.
  const party = '🎉';
  const text = `${Array.from({ length: 22 }, () => person('al')).join('')}xxx${party} and more`;
  assert.equal(text.indexOf(party), 399, 'the emoji starts at character 400');
  const [shown] = await mentionPreviewStarts(reader, [text], 80, resolve);
  assert.equal(shown, `${'@Al'.repeat(22)}xxx`);
});

test('a lookup that fails shows kinds, never the stored text', async () => {
  const failing: MentionLabelResolver = async () => { throw new Error('database unavailable'); };
  assert.deepEqual(await mentionPreviewStarts(reader, [`Ping ${person('ada')} now`], 80, failing), ['Ping @Person now']);
});
