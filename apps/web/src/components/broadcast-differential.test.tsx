// The API's broadcast reader (apps/api/src/lib/broadcast-text.ts) against the web's own markdown
// reader, on generated messages. The API reads markdown by hand; this test keeps the two in step.
// A message where they differ fails the test, unless its shortest form is one of the known
// differences from the web's reader listed in broadcast-differential-known.json, or of a kind
// one of them covers (a pattern that ties a broadcast word to the construct, and which reader
// shows more).
//
// The work is fixed: a set number of messages from a fixed seed, and a set number of cuts per
// difference, so every run reads the same messages and takes about the same time.
//
// The web side is NativeMentionMarkdown without the chat highlight (the highlight cuts text into
// pieces of its own), read with the API reader's own rule: a broadcast word counts where it shows
// as a word of its own, outside code, with no formatting inside it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { NativeMentionMarkdown } from './native-mention-markdown';
import { isRichText, parseBroadcast } from '../../../api/src/lib/broadcast-text';

type Broadcast = { here: boolean; all: boolean };
/**
 * A known difference: a short input, what the API reads there, and why. `covers`, when present, is
 * a pattern for the shortest forms of the same kind, where `{H}` stands for a broadcast word
 * (written plainly or as a reference); `api` says which reader shows more there: "louder" when
 * only the API counts a word, "quieter" when only the web shows one. A generated difference counts
 * as this one only when its shortest form matches the pattern and the readers differ that way.
 */
type Known = { input: string; mirror: Broadcast; reason: string; covers?: string; api?: 'louder' | 'quieter' };

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '../..');

// ---------------------------------------------------------------------------------------------
// Pins: the web's markdown packages, exactly. A version bump changes what the web shows, so it
// must come with a fresh run of this test and a look at the known differences.

const PINS: [string, string, string][] = [
  // [package, resolved from (a package listed earlier, or 'web'), exact version]
  ['react-markdown', 'web', '10.1.0'],
  ['remark-gfm', 'web', '4.0.1'],
  ['rehype-sanitize', 'web', '6.0.0'],
  ['remark-parse', 'react-markdown', '11.0.0'],
  ['remark-rehype', 'react-markdown', '11.1.2'],
  ['mdast-util-from-markdown', 'remark-parse', '2.0.3'],
  ['micromark', 'mdast-util-from-markdown', '4.0.2'],
  ['micromark-core-commonmark', 'micromark', '2.0.3'],
  ['mdast-util-to-hast', 'remark-rehype', '13.2.1'],
  ['hast-util-sanitize', 'rehype-sanitize', '5.0.2'],
  ['micromark-extension-gfm', 'remark-gfm', '3.0.0'],
  ['mdast-util-gfm', 'remark-gfm', '3.1.0'],
  ['micromark-extension-gfm-autolink-literal', 'micromark-extension-gfm', '2.1.0'],
  ['micromark-extension-gfm-footnote', 'micromark-extension-gfm', '2.1.0'],
  ['micromark-extension-gfm-strikethrough', 'micromark-extension-gfm', '2.1.0'],
  ['micromark-extension-gfm-table', 'micromark-extension-gfm', '2.1.1'],
  ['micromark-extension-gfm-tagfilter', 'micromark-extension-gfm', '2.0.0'],
  ['micromark-extension-gfm-task-list-item', 'micromark-extension-gfm', '2.1.0'],
  ['mdast-util-gfm-autolink-literal', 'mdast-util-gfm', '2.0.1'],
  ['mdast-util-gfm-footnote', 'mdast-util-gfm', '2.1.0'],
  ['mdast-util-gfm-strikethrough', 'mdast-util-gfm', '2.0.0'],
  ['mdast-util-gfm-table', 'mdast-util-gfm', '2.0.0'],
  ['mdast-util-gfm-task-list-item', 'mdast-util-gfm', '2.0.0'],
];

/** The folder and version of `name` as Node resolves it from the package in `fromDir`. */
function resolvePackage(fromDir: string, name: string): { dir: string; version: string } {
  const entry = createRequire(path.join(fromDir, 'package.json')).resolve(name);
  for (let dir = path.dirname(entry); ; ) {
    const file = path.join(dir, 'package.json');
    if (existsSync(file)) {
      const json = JSON.parse(readFileSync(file, 'utf8')) as { name?: string; version?: string };
      if (json.name === name) return { dir, version: String(json.version) };
    }
    const up = path.dirname(dir);
    assert.notEqual(up, dir, `no package.json for ${name} above ${entry}`);
    dir = up;
  }
}

test('the web reads markdown with exactly the pinned package versions', () => {
  const dirs = new Map([['web', webRoot]]);
  const drift: string[] = [];
  for (const [name, from, pinned] of PINS) {
    const fromDir = dirs.get(from);
    assert.ok(fromDir, `pin list order: ${from} must come before ${name}`);
    const found = resolvePackage(fromDir, name);
    dirs.set(name, found.dir);
    if (found.version !== pinned) drift.push(`${name}: pinned ${pinned}, found ${found.version}`);
  }
  assert.deepEqual(drift, [], 'The web\'s markdown packages moved. Re-run this differential against the new '
    + 'versions, review broadcast-differential-known.json, then update the pins.\n' + drift.join('\n'));
});

// ---------------------------------------------------------------------------------------------
// What the web shows.

const BROADCAST_WORD = /(?<![\p{L}\p{M}\p{N}_@.+-])@(here|all|channel)(?![\p{L}\p{M}\p{N}_@-]|\.[\p{L}\p{M}\p{N}])/giu;
// A web address the reader sees (a scheme and "//", or "www.", up to the next space, never through code) shows as
// one link: a handle inside it is part of the address, not a word.
const WEB_ADDRESS = /(?<![\p{L}\p{M}\p{N}])(?:[a-z][a-z\d+.-]{0,31}:\/\/|www\.)[^\s<>]*/giu;

// React escapes < > & " ' in text and attribute values: in its output a raw '<' always opens a
// tag, the first raw '>' after it closes that tag, and every '&' starts one of these escapes.
const reactEscapes = new Map([['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'], ['&quot;', '"'], ['&#x27;', "'"]]);

/**
 * The text the web shows, read once from left to right: where each tag stands (a run of text
 * ends there), and which characters are code.
 */
function shownText(html: string): { text: string; tags: number[]; code: boolean[] } {
  let text = '';
  const tags: number[] = [];
  const code: boolean[] = [];
  let depth = 0;
  let i = 0;
  while (i < html.length) {
    const char = html[i]!;
    if (char === '<') {
      const close = html.indexOf('>', i + 1);
      assert.ok(close >= 0, `a tag never closes at ${i} in ${html}`);
      const tag = html.slice(i + 1, close);
      if (/^code(?:[\s/]|$)/.test(tag)) depth++;
      else if (tag === '/code') depth--;
      tags.push(text.length);
      i = close + 1;
    } else if (char === '&') {
      const end = html.indexOf(';', i + 1);
      const decoded = end < 0 ? undefined : reactEscapes.get(html.slice(i, end + 1));
      assert.ok(decoded !== undefined, `not one of React's escapes at ${i} in ${html}`);
      text += decoded;
      code.push(depth > 0);
      i = end + 1;
    } else {
      text += char;
      code.push(depth > 0);
      i++;
    }
  }
  return { text, tags, code };
}

/**
 * What the web shows, or null when the web's reader cannot render the message. A broadcast word
 * is read in the shown text, so the letters around it count even across formatting ("**x**@all"
 * shows "x@all"); it counts when no tag falls inside it and it is not code.
 */
function webBroadcast(input: string): Broadcast | null {
  let html: string;
  try {
    html = renderToStaticMarkup(<NativeMentionMarkdown content={input} />);
  } catch {
    return null;
  }
  const { text, tags, code } = shownText(html);
  const out = { here: false, all: false };
  const plain = Array.from({ length: text.length }, (_, at) => (code[at] ? ' ' : text[at])).join('');
  const addresses = [...plain.matchAll(WEB_ADDRESS)].map(found => [found.index!, found.index! + found[0].length]);
  for (const match of text.matchAll(BROADCAST_WORD)) {
    const start = match.index!, end = start + match[0].length;
    if (code[start] || tags.some(at => at > start && at < end)) continue;
    if (addresses.some(([from, to]) => from <= start && start < to)) continue;
    if (match[1]!.toLowerCase() === 'here') out.here = true;
    else out.all = true;
  }
  return out;
}

/** The web's markup for a message, for failure messages. */
const webMarkup = (input: string) => {
  try {
    return renderToStaticMarkup(<NativeMentionMarkdown content={input} />);
  } catch {
    return '(not rendered)';
  }
};

const same = (a: Broadcast, b: Broadcast) => a.here === b.here && a.all === b.all;
const show = (b: Broadcast | null) => (b ? `here=${b.here} all=${b.all}` : 'not rendered');

/** Messages this differential reads: markdown only, without the web's own reference tokens. */
const markdownOnly = (input: string) => !isRichText(input) && !input.includes('<@') && !input.includes('[[deft:');

// ---------------------------------------------------------------------------------------------
// Known differences.

const known: Known[] = JSON.parse(readFileSync(path.join(here, 'broadcast-differential-known.json'), 'utf8'));
const knownByInput = new Map(known.map(entry => [entry.input, entry]));
const HANDLE = '(?:@|&#0*64;|&#x0*40;|&commat;)(?:here|all|channel)';
const kindPattern = (covers: string) => new RegExp(covers.replaceAll('{H}', HANDLE), 'iu');
const knownKinds = known.flatMap(entry => (entry.covers ? [{ entry, pattern: kindPattern(entry.covers) }] : []));

/** Which way the API's reading differs from the web's: louder, quieter, or both (two words). */
function direction(api: Broadcast, web: Broadcast): 'louder' | 'quieter' | 'mixed' {
  const louder = (api.here && !web.here) || (api.all && !web.all);
  const quieter = (web.here && !api.here) || (web.all && !api.all);
  return louder && quieter ? 'mixed' : louder ? 'louder' : 'quieter';
}

/** The known difference a shortest form belongs to, if any. */
function knownFor(short: string, api: Broadcast, web: Broadcast): Known | undefined {
  const entry = knownByInput.get(short);
  if (entry && same(api, entry.mirror)) return entry;
  const way = direction(api, web);
  return knownKinds.find(kind => kind.entry.api === way && kind.pattern.test(short))?.entry;
}

test('the known differences list is well formed', () => {
  assert.equal(knownByInput.size, known.length, 'an input is listed twice');
  for (const entry of known) {
    assert.equal(typeof entry.input, 'string');
    assert.ok(entry.input.length > 0 && entry.input.length <= 80, `keep known inputs short: ${JSON.stringify(entry.input)}`);
    assert.ok(markdownOnly(entry.input), `not a markdown message: ${JSON.stringify(entry.input)}`);
    assert.equal(typeof entry.mirror?.here, 'boolean');
    assert.equal(typeof entry.mirror?.all, 'boolean');
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim() && !entry.reason.includes('\n'),
      `one line of reason for ${JSON.stringify(entry.input)}`);
    if (entry.covers !== undefined) {
      assert.ok(kindPattern(entry.covers).test(entry.input), `the pattern must cover its own input: ${JSON.stringify(entry.input)}`);
    }
    assert.ok(entry.api === undefined || entry.api === 'louder' || entry.api === 'quieter', `api is louder or quieter: ${JSON.stringify(entry.input)}`);
    assert.ok(entry.covers === undefined || entry.api !== undefined, `an entry that covers a kind says which reader shows more: ${JSON.stringify(entry.input)}`);
  }
});

test('the web and API agree on broadcasts beside type arguments and HTML elements', () => {
  for (const input of ['Array<Object>@all', '@here<Code>now', 'List<Header>@here', 'Pair<Array<A>, V>@all',
    'Array<Map<K, V>>@here', 'Map<A, B>@all', 'word<object>@here', '@here<STRONG>now',
    'word<Section>@all', '@here<Section>now', 'word<Section>@all</Section>', '@here<Section>now</Section>']) {
    assert.deepEqual(parseBroadcast(input), webBroadcast(input), input);
  }
});

test('the web and API keep formatting marks and references inside bare addresses literal', () => {
  for (const input of [
    'http://l``>@all``', '_@all http://b/_@', 'https://docs.example/team&nbsp;@here',
    'https://docs.example/notes`text @here`', 'https://docs.example](` @here`', '_https://docs.example>_@all',
    "_@all'https://docs.example*_@", 'https://docs.example>_@here_', 'www.` @here`',
  ]) {
    assert.deepEqual(parseBroadcast(input), webBroadcast(input), input);
  }
});

test('the web and API agree on code and emphasis around underscores in bare hosts', () => {
  for (const input of [
    'http://a_b` @here`', 'http://l_]_| @all_', '_@all www.a_@', '_@all www._@', 'www._` @here`',
    'a@.http://a]_| @all_', 'a@all.https://a.b/notes` @here`', 'a@docs.1https://a.b` @here`',
    'www.a` @here`', 'www.a.b` @here`', 'www.a_b.example` @here`', 'https://a_b.example` @here`',
    'http://a.b_c/path` @here`', 'http://a_b.docs.example` @here`', 'https://docs.example/a_b` @here`',
  ]) {
    assert.deepEqual(parseBroadcast(input), webBroadcast(input), input);
  }
});

test('the web and API use the visible edges of autolinks and line breaks beside a broadcast', () => {
  for (const input of ['<https://docs.example>@all', '@here<https://docs.example>', '@all<pre><br>next']) {
    assert.deepEqual(parseBroadcast(input), webBroadcast(input), input);
  }
});

for (const entry of known) {
  test(`known difference ${JSON.stringify(entry.input)}: the API reads ${show(entry.mirror)}, the web does not`, () => {
    assert.deepEqual(parseBroadcast(entry.input), entry.mirror, 'the API reader changed for a known difference');
    const web = webBroadcast(entry.input);
    assert.ok(web, 'the web no longer renders this input');
    assert.ok(!same(web, entry.mirror), 'the web now agrees with the API here: remove this entry');
    if (entry.api) assert.equal(direction(entry.mirror, web), entry.api, 'the readers now differ the other way here');
  });
}

// ---------------------------------------------------------------------------------------------
// Generated messages.

/** A small seeded generator (mulberry32), so every run reads the same messages. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ['@all', '@here', '@channel', '@ALL', '@Here', '@all.', '@here,', 'x@all', '@alls', '@@all', '_@all', '@all_'];
const PIECES = [
  ' ', ' ', ' ', '  ', '   ', '    ', '\t', '\n', '\n', '\n', '\n\n', 'a', 'x', 'word', 'Harbor Lane', '1',
  '> ', '>', '- ', '* ', '+ ', '1. ', '2) ', '- [ ] ', '# ', '## ', '---', '***', '===', '-', '=', '|', '| ', '|-|', '|:-:|',
  '`', '``', '```', '~~~', '~', '~~', '*', '**', '_', '__', '[', ']', '(', ')', '[a]', '[a]: /u', '](/u)', '](/u "t")',
  '![', '!', '<', '>', '<span>', '</span>', '<div>', '</div>', '<!--', '-->', '<?', '?>', '<![CDATA[', ']]>', '<pre>', '</pre>',
  '<br>', '<b', '"', "'", '&amp;', '&commat;', '&#64;', '&#x40;', '&nbsp;', '&', ';', '\\', '\\@', 'www.a.b', 'a@b.co',
  'https://a.b/@all', '<https://a.b>', '[^1]', '[^1]: ', '@', '.', ',', ':', 'é', ' ',
];

function generate(next: () => number): string {
  const roll = next();
  const cap = roll < 0.7 ? 8 + Math.floor(next() * 112) : roll < 0.95 ? 120 + Math.floor(next() * 480) : 600 + Math.floor(next() * 1400);
  let text = '';
  while (text.length < cap) {
    const pick = next();
    if (pick < 0.12) text += WORDS[Math.floor(next() * WORDS.length)];
    else if (pick < 0.2 && text) {
      // Repeat a recent stretch, so line and container shapes recur.
      const from = Math.max(0, text.length - 1 - Math.floor(next() * 24));
      text += text.slice(from, from + 1 + Math.floor(next() * 24));
    } else text += PIECES[Math.floor(next() * PIECES.length)];
  }
  return text.slice(0, 2000);
}

/**
 * The shortest form of a message where the readers differ, found by cutting pieces away. Each cut
 * tried takes one from `budget`, which the whole run shares.
 */
function shrink(input: string, budget: { left: number }): string {
  const differs = (text: string) => {
    if (!text || !markdownOnly(text)) return false;
    const web = webBroadcast(text);
    return web !== null && !same(web, parseBroadcast(text));
  };
  let best = input;
  let tries = 0;
  const cap = Math.min(SHRINK_TRIES, budget.left);
  for (let size = Math.max(1, best.length >> 1); size >= 1; size = size === 1 ? 0 : Math.max(1, size >> 1)) {
    let cut = true;
    while (cut && tries < cap) {
      cut = false;
      for (let at = 0; at + size <= best.length && tries < cap; at++) {
        tries++;
        const candidate = best.slice(0, at) + best.slice(at + size);
        if (differs(candidate)) {
          best = candidate;
          cut = true;
          at--;
        }
      }
    }
  }
  budget.left -= tries;
  return best;
}

// A different seed can be tried locally with BROADCAST_DIFFERENTIAL_SEED; CI always reads the fixed one.
const SEED = Number(process.env.BROADCAST_DIFFERENTIAL_SEED ?? 0x5eed776);
const CASES = 2000;
// Cuts tried per difference: enough for the shortest form of a message of up to 2,000 characters.
const SHRINK_TRIES = 2000;
// Cuts tried in the whole run. When they run out, the run ends there, so the work is counted, not
// timed, and every run reads the same messages.
const SHRINK_TOTAL = 60_000;
// The test's own ceiling: a run that takes longer fails. The loop yields between messages so the
// limit can fire. The clock is otherwise only printed.
const TIMEOUT_MS = 120_000;

test('the API reads generated markdown messages as the web shows them', { timeout: TIMEOUT_MS }, async (t) => {
  const next = random(SEED);
  const started = performance.now();
  const failures: string[] = [];
  const seen = new Set<string>();
  const covered = new Map<string, number>();
  let read = 0;
  let unrendered = 0;
  const budget = { left: SHRINK_TOTAL };
  // React's development warnings (an image with an empty address, say) would flood the log here.
  const warn = console.error;
  console.error = () => {};
  try {
    for (let n = 0; n < CASES && budget.left >= SHRINK_TRIES; n++) {
      await new Promise(resolve => setImmediate(resolve));
      t.signal.throwIfAborted(); // past the timeout: stop here, so nothing runs on after the failure
      const input = generate(next);
      if (!markdownOnly(input)) continue;
      read++;
      const web = webBroadcast(input);
      if (!web) {
        unrendered++;
        continue;
      }
      const mirror = parseBroadcast(input);
      if (same(web, mirror)) continue;
      const short = shrink(input, budget);
      if (seen.has(short)) continue;
      seen.add(short);
      const shortApi = parseBroadcast(short);
      const shortWeb = webBroadcast(short) ?? web;
      const entry = knownFor(short, shortApi, shortWeb);
      if (entry) {
        covered.set(entry.input, (covered.get(entry.input) ?? 0) + 1);
        // Set BROADCAST_DIFFERENTIAL_LIST locally to see each shortest form a known entry takes.
        if (process.env.BROADCAST_DIFFERENTIAL_LIST) {
          warn(`KNOWN ${JSON.stringify(entry.input)} <= ${JSON.stringify(short)} API ${show(shortApi)} web ${show(shortWeb)}`);
        }
        continue;
      }
      failures.push(`case ${n}: the API reads ${show(mirror)}, the web shows ${show(web)}\n`
        + `  shortest form ${JSON.stringify(short)}: API ${show(shortApi)}, web ${show(shortWeb)}\n`
        + `  web markup ${JSON.stringify(webMarkup(short))}\n`
        + `  message ${JSON.stringify(input.length > 400 ? input.slice(0, 400) + '…' : input)}`);
      if (failures.length >= 20) break;
    }
  } finally {
    console.error = warn;
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  console.log(`broadcast differential: ${read} messages read (${unrendered} not rendered by the web), `
    + `${SHRINK_TOTAL - budget.left} cuts tried, in ${seconds} s; `
    + `known differences met: ${JSON.stringify(Object.fromEntries(covered))}`);
  assert.deepEqual(failures, [], 'The API and the web read these messages differently. Fix the API reader, or, '
    + 'for a deliberate difference, add the shortest form to broadcast-differential-known.json with a reason.\n'
    + failures.join('\n'));
});
