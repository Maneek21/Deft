import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  EMOJI_DATA,
  EMOJI_INDEX_URL,
  LEGACY_REACTION_ALIASES,
  displayEmoji,
  emojiCategories,
  firstFilledCategory,
  getLoadedEmojiSearchIndex,
  isValidEmojiSearchIndex,
  loadEmojiSearchIndex,
  normalizeEmojiQuery,
  resetEmojiSearchIndex,
  searchEmoji,
  type EmojiSearchIndex,
} from './emoji-data';

const CLDR_INDEX_PATH = fileURLToPath(new URL('../../public/emoji/cldr-en-v1.json', import.meta.url));
const CLDR_INDEX = JSON.parse(readFileSync(CLDR_INDEX_PATH, 'utf8')) as EmojiSearchIndex;

test('emoji picker data contains no replacement or mojibake characters', () => {
  const serialized = JSON.stringify(EMOJI_DATA);
  assert.equal(serialized.includes('\uFFFD'), false);
  assert.equal(serialized.includes('ðŸ'), false);
  assert.equal(serialized.includes('ï¿½'), false);
});

test('emoji categories contain unique, selectable values', () => {
  for (const [name, category] of Object.entries(EMOJI_DATA)) {
    assert.ok(category.icon.length > 0, `${name} has an icon`);
    assert.equal(new Set(category.emoji).size, category.emoji.length, `${name} has no duplicate emoji`);
  }
});

test('searching lists each symbol once, even one that sits in two categories (Q07)', () => {
  const inTwo = Object.values(EMOJI_DATA).filter((category) => category.emoji.includes('🚀')).length;
  assert.ok(inTwo > 1, 'the rocket is in more than one category');
  assert.deepEqual(searchEmoji('rocket', EMOJI_DATA, 50, null), ['🚀']);
  const all = searchEmoji('a', undefined, 500, null);
  assert.equal(new Set(all).size, all.length, 'no symbol twice');
});

test('the picker opens on a category that has emoji, never the empty Frequent one (Q07)', () => {
  assert.equal(firstFilledCategory(emojiCategories([])), 'Smileys');
  assert.equal(firstFilledCategory(emojiCategories(['🚀'])), 'Frequent');
  assert.equal(EMOJI_DATA.Frequent!.emoji.length, 0, 'building the list does not change the shared data');
});

test('normalizeEmojiQuery normalizes case, colons, whitespace, hyphens, and underscores while retaining +1 and -1', () => {
  assert.equal(normalizeEmojiQuery(':THUMBSUP:'), 'thumbsup');
  assert.equal(normalizeEmojiQuery('  :fox:  '), 'fox');
  assert.equal(normalizeEmojiQuery(':fox'), 'fox');
  assert.equal(normalizeEmojiQuery('fox:'), 'fox');
  assert.equal(normalizeEmojiQuery('thumbs_up'), 'thumbs up');
  assert.equal(normalizeEmojiQuery('thumbs-up'), 'thumbs up');
  assert.equal(normalizeEmojiQuery('thumbs   up'), 'thumbs up');
  assert.equal(normalizeEmojiQuery(':white_check_mark:'), 'white check mark');
  assert.equal(normalizeEmojiQuery('T-Rex'), 't rex');
  assert.equal(normalizeEmojiQuery('+1'), '+1');
  assert.equal(normalizeEmojiQuery(':+1:'), '+1');
  assert.equal(normalizeEmojiQuery(' +1 '), '+1');
  assert.equal(normalizeEmojiQuery('-1'), '-1');
  assert.equal(normalizeEmojiQuery(':-1:'), '-1');
  assert.equal(normalizeEmojiQuery(' -1 '), '-1');
  assert.equal(normalizeEmojiQuery('   '), '');
  assert.equal(normalizeEmojiQuery(':::'), '');
});

test('CLDR index resolves :thumbsup:, :fox:, +1, -1, normalized phrases, and lists :rocket: once', () => {
  assert.equal(searchEmoji(':thumbsup:', EMOJI_DATA, 50, CLDR_INDEX)[0], '👍');
  assert.equal(searchEmoji(':fox:', EMOJI_DATA, 50, CLDR_INDEX)[0], '🦊');
  assert.equal(searchEmoji('+1', EMOJI_DATA, 50, CLDR_INDEX)[0], '👍');
  assert.equal(searchEmoji(':+1:', EMOJI_DATA, 50, CLDR_INDEX)[0], '👍');
  assert.equal(searchEmoji('-1', EMOJI_DATA, 50, CLDR_INDEX)[0], '👎');
  assert.equal(searchEmoji(':-1:', EMOJI_DATA, 50, CLDR_INDEX)[0], '👎');
  assert.equal(searchEmoji('thumbs_up', EMOJI_DATA, 50, CLDR_INDEX)[0], '👍');
  assert.equal(searchEmoji('thumbs-down', EMOJI_DATA, 50, CLDR_INDEX)[0], '👎');
  assert.equal(searchEmoji('t-rex', EMOJI_DATA, 50, CLDR_INDEX)[0], '🦖');

  const rockets = searchEmoji(':rocket:', EMOJI_DATA, 50, CLDR_INDEX);
  assert.equal(rockets[0], '🚀');
  assert.equal(rockets.filter((emoji) => emoji === '🚀').length, 1, 'rocket is deduplicated across Travel and Objects');
  assert.equal(new Set(rockets).size, rockets.length, 'no duplicate results');
});

test('search ranks literal glyph -> exact alias -> exact name -> prefix -> keyword and preserves variation selectors', () => {
  const categories = {
    Sample: { emoji: ['✨', '🤩', '⭐', '🌟', '❤️'] },
  };
  const synthetic: EmojiSearchIndex = {
    schemaVersion: 1,
    locale: 'en',
    source: CLDR_INDEX.source,
    entries: [
      { emoji: '✨', name: 'sparkles', aliases: [], keywords: ['star'] },
      { emoji: '🤩', name: 'star struck', aliases: [], keywords: ['face'] },
      { emoji: '⭐', name: 'star', aliases: [], keywords: ['sky'] },
      { emoji: '🌟', name: 'glowing symbol', aliases: ['star'], keywords: ['bright'] },
      { emoji: '❤️', name: 'red heart', aliases: ['heart'], keywords: ['love'] },
    ],
  };

  assert.deepEqual(searchEmoji('star', categories, 50, synthetic), ['🌟', '⭐', '🤩', '✨']);
  assert.equal(searchEmoji('✨', categories, 50, synthetic)[0], '✨');

  // Variation selector U+FE0F is preserved whether the query includes or omits it.
  const heartFromStripped = searchEmoji('❤', EMOJI_DATA, 50, CLDR_INDEX);
  assert.equal(heartFromStripped[0], '❤️');
  assert.equal(heartFromStripped[0]!.includes('\uFE0F'), true);
  assert.equal(searchEmoji('❤️', EMOJI_DATA, 50, CLDR_INDEX)[0], '❤️');
  assert.equal(searchEmoji(':heart:', EMOJI_DATA, 50, CLDR_INDEX)[0], '❤️');
  assert.equal(searchEmoji('✌', EMOJI_DATA, 50, CLDR_INDEX)[0], '✌️');
});

test('search caps results at 50 by default without duplicates', () => {
  const results = searchEmoji('a', EMOJI_DATA, undefined, CLDR_INDEX);
  assert.equal(results.length, 50);
  assert.equal(new Set(results).size, 50);
  assert.equal(searchEmoji('a', EMOJI_DATA, 12, CLDR_INDEX).length, 12);
  assert.deepEqual(searchEmoji('a', EMOJI_DATA, 0, CLDR_INDEX), []);
});

test('loadEmojiSearchIndex caches valid data and falls back cleanly on error, bad JSON, or abort', async (t) => {
  t.after(() => resetEmojiSearchIndex());

  // Network error falls back to built-in keywords.
  resetEmojiSearchIndex();
  const failed = await loadEmojiSearchIndex({
    fetcher: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(failed, null);
  assert.equal(getLoadedEmojiSearchIndex(), null);
  assert.deepEqual(searchEmoji('coffee'), ['☕']);
  assert.deepEqual(searchEmoji(':fox:'), []);

  // Non-OK HTTP status.
  const badStatus = await loadEmojiSearchIndex({
    fetcher: async () => new Response('error', { status: 500 }),
  });
  assert.equal(badStatus, null);

  // Malformed JSON.
  const badJson = await loadEmojiSearchIndex({
    fetcher: async () => new Response('{broken', { status: 200 }),
  });
  assert.equal(badJson, null);

  // Wrong schema (including missing licenseNotice).
  const badSchema = await loadEmojiSearchIndex({
    fetcher: async () => Response.json({ schemaVersion: 2, entries: [] }),
  });
  assert.equal(badSchema, null);
  assert.equal(isValidEmojiSearchIndex({ schemaVersion: 2, entries: [] }), false);
  const missingNotice = {
    ...CLDR_INDEX,
    source: { ...CLDR_INDEX.source, licenseNotice: '' },
  };
  assert.equal(isValidEmojiSearchIndex(missingNotice), false);
  assert.equal(
    await loadEmojiSearchIndex({ fetcher: async () => Response.json(missingNotice) }),
    null,
  );

  // Aborted before fetch starts.
  const preAborted = new AbortController();
  preAborted.abort();
  let calledOnPreAbort = 0;
  const abortedBefore = await loadEmojiSearchIndex({
    signal: preAborted.signal,
    fetcher: async () => {
      calledOnPreAbort += 1;
      return Response.json(CLDR_INDEX);
    },
  });
  assert.equal(abortedBefore, null);
  assert.equal(calledOnPreAbort, 0);

  // Aborted mid-flight does not populate the cache.
  const midAbort = new AbortController();
  const midFlightPromise = loadEmojiSearchIndex({
    signal: midAbort.signal,
    fetcher: (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }),
  });
  midAbort.abort();
  assert.equal(await midFlightPromise, null);
  assert.equal(getLoadedEmojiSearchIndex(), null);

  // Successful load caches the index so subsequent loads make zero requests.
  let fetchCount = 0;
  const requestedUrls: string[] = [];
  const loaded = await loadEmojiSearchIndex({
    fetcher: async (input) => {
      fetchCount += 1;
      requestedUrls.push(String(input));
      return Response.json(CLDR_INDEX);
    },
  });
  assert.ok(loaded);
  assert.equal(fetchCount, 1);
  assert.deepEqual(requestedUrls, [EMOJI_INDEX_URL]);
  assert.equal(searchEmoji(':fox:')[0], '🦊');

  const cached = await loadEmojiSearchIndex({
    fetcher: async () => {
      fetchCount += 1;
      return Response.json(CLDR_INDEX);
    },
  });
  assert.equal(cached, loaded);
  assert.equal(fetchCount, 1);
});

test('loadEmojiSearchIndex recovers from synchronous fetcher throws and permits retry', async (t) => {
  t.after(() => resetEmojiSearchIndex());
  resetEmojiSearchIndex();

  const syncFailed = await loadEmojiSearchIndex({
    fetcher: () => {
      throw new Error('sync boom');
    },
  });
  assert.equal(syncFailed, null);
  assert.equal(getLoadedEmojiSearchIndex(), null);

  let retryCalls = 0;
  const retried = await loadEmojiSearchIndex({
    fetcher: async () => {
      retryCalls += 1;
      return Response.json(CLDR_INDEX);
    },
  });
  assert.ok(retried);
  assert.equal(retryCalls, 1);
  assert.equal(getLoadedEmojiSearchIndex(), retried);

  const cached = await loadEmojiSearchIndex({
    fetcher: async () => {
      retryCalls += 1;
      return Response.json(CLDR_INDEX);
    },
  });
  assert.equal(cached, retried);
  assert.equal(retryCalls, 1);
});

test('displayEmoji shares legacy reaction alias resolution and keeps Unicode and unknown tokens literal', () => {
  for (const [alias, expected] of Object.entries(LEGACY_REACTION_ALIASES)) {
    assert.equal(displayEmoji(alias), expected, alias);
    assert.equal(displayEmoji(`:${alias}:`), expected, `:${alias}:`);
    assert.equal(displayEmoji(alias.toUpperCase()), expected, alias.toUpperCase());
  }
  assert.equal(displayEmoji('👍'), '👍');
  assert.equal(displayEmoji('❤️'), '❤️');
  assert.equal(displayEmoji('custom:12345'), 'custom:12345');
  assert.equal(displayEmoji('unknown_shortcode'), 'unknown_shortcode');
  assert.equal(displayEmoji('constructor'), 'constructor');
  assert.equal(displayEmoji('toString'), 'toString');
});
