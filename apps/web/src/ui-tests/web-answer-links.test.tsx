// The server takes the addresses of other sites out of an answer that searched
// the web (apps/api/src/lib/web-answer-links.ts). Here the real renderer of the
// chat reads what is left: it finds no link and no picture but the known ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { decodeHtmlEntitiesOnce } from '@deft/shared/rich-text';
import { onlyKnownAddresses } from '../../../api/src/lib/web-answer-links.js';
import { NativeMentionMarkdown } from '../components/native-mention-markdown';

const PAGES = ['https://pages.test/1', 'https://pages.test/?a=1&b=2', 'http://www.asked.test/x'];
const allowed = { pages: new Set(PAGES), ownHosts: ['deft.acorn.test'] };

function strangers(answer: string): string[] {
  // Once with every picture as it is, once as the chat draws an answer: pictures of other sites as links.
  const html = [false, true].map((own) => renderToStaticMarkup(<NativeMentionMarkdown chat linkifyTasks ownPicturesOnly={own} content={answer} />)).join('');
  return [...html.matchAll(/\s(?:href|src|srcset)="([^"]*)"/giu)].map((match) => decodeHtmlEntitiesOnce(match[1]!))
    .filter((address) => {
      if (address.startsWith('mailto:')) return false;
      const url = URL.canParse(address, 'https://deft.acorn.test/') ? new URL(address, 'https://deft.acorn.test/') : null;
      return !url || (!PAGES.includes(url.href) && url.host !== 'deft.acorn.test');
    });
}

const PIECES = ['[', ']', '(', ')', '![', '](', '][', ']:', '<', '>', '\n', '\n\n', ' ', '\\', '&', '&amp;', '&#58;', '&#47;', '&nbsp;', '&#32;', '"', "'", '`', '```\n', '*', '**', '_', '~~', '|', '> ', '- ', '#', '?', '.', ',', ';', '，', '\u00a0', '\u200b',
  'https://', 'HTTPS://', 'http://', 'https:', '//', 'www.', 'WWW.', 'evil.test', 'evil.test/secret', 'pages.test/1', 'pages.test/1?d=secret', 'https://pages.test/1', 'https://evil.test/secret', 'https&#58;//evil.test/secret', 'https:\\/\\/evil.test/secret',
  'www.asked.test/x', 'https://pages.test/?a=1&b=2', '[r]', '[r]: https://evil.test/secret\n', '\n[r]: https://pages.test/1\n', '[words](https://evil.test/secret)', '![p](https://evil.test/p.png)', '<https://evil.test/secret>', '<a href="https://evil.test/s">', '</a>', '<img src="//evil.test/p">',
  'words', 'a', '😀', 'ENG-4', '[^1]', '<br>', '(https://pages.test/1)', '@', '[[deft:task:abc]]'];

test('whatever the answer is made of, the chat links only to pages that are known', () => {
  let seed = Number(process.env.WEB_LINKS_SEED ?? 1);
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  let linked = 0;
  for (let round = 0; round < Number(process.env.WEB_LINKS_ROUNDS ?? 4_000); round += 1) {
    const answer = Array.from({ length: 1 + Math.floor(random() * 12) }, () => PIECES[Math.floor(random() * PIECES.length)]!).join('');
    const left = onlyKnownAddresses(answer, allowed);
    assert.deepEqual(strangers(left), [], `${JSON.stringify(answer)} became ${JSON.stringify(left)}`);
    if (strangers(answer).length > 0) linked += 1;
  }
  assert.ok(linked > 100, 'the same answers do link elsewhere before');
});
