/**
 * The green dot (170): what was captured as Knowledge shows beside its
 * message (in the channel and in a thread) and by a document's title.
 *
 * - The dot is 8px in the "done" green token, full strength, in a 16px link
 *   that grows to 44px by touch without taking room; its words name the page.
 *   In a chat, on a phone, it is a badge on the message's "…" (whose corner is
 *   the same with or without it), the "…" names it and the first action opens
 *   the page; by touch on a wider screen it takes a 44px line under the words.
 * - A message gets one only when the server lists it as the source of a page
 *   the viewer can open; the server checks capture receipts and sends the
 *   page's current title. The web never reads a receipt's own copy.
 * - The chat reads the sources for the messages it shows, 100 at a time, and
 *   reads again only for a notice about this chat; a removed page's dot goes
 *   at once.
 * - A document gets one only when the server lists a page made from it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DocumentKnowledgeDot, KNOWLEDGE_DOT_COLOR, KnowledgeBadge, KnowledgeDot, KnowledgeDotLine } from '@/components/knowledge-dot';
import {
  KNOWLEDGE_IDS_PER_READ,
  documentKnowledgeMark,
  knowledgeActionsLabel,
  knowledgeDotLabel,
  knowledgeIdBatches,
  knowledgeOpenLabel,
  knowledgeMarksByMessage,
  knowledgeSourcesUrl,
  noticeConcernsChat,
  withoutKnowledgePage,
  type KnowledgeSource,
} from '@/lib/knowledge-dot';
import { knowledgeSaveLabel, knowledgeSaveRequest, knowledgeSavedNotice } from '@/lib/save-to-knowledge';

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');
/** The words a reader sees. */
const words = (html: string) => [...html.matchAll(/>([^<]+)</g)].map((match) => match[1]).join('');
const attr = (html: string, name: string) => new RegExp(`${name}="([^"]*)"`).exec(html)?.[1];

const saved: KnowledgeSource = { message_id: 'm-saved', page_id: 'p-1', slug: 'ship-on-friday', title: 'Ship on Friday' };
const mark = { slug: 'ship-on-friday', title: 'Ship on Friday', updated: false, more: 0 };

test('the dot: 8px, the success token at full strength, in a 16px link that is 44px by touch', () => {
  const html = renderToStaticMarkup(createElement(KnowledgeDot, { mark }));
  assert.equal(KNOWLEDGE_DOT_COLOR, 'var(--success)');
  assert.match(html, /<span aria-hidden="true" class="block h-2 w-2 rounded-full" style="background:var\(--success\)"><\/span>/);
  const link = attr(html, 'class')!;
  assert.match(link, /\bh-4 w-4\b/);
  assert.match(link, /pointer-coarse:before:absolute pointer-coarse:before:-inset-3\.5/, '16 + 2 x 14 = 44px by touch');
  assert.doesNotMatch(html, /opacity/, 'no longer faded');
  assert.equal(words(html), '', 'no visible text: the label is its accessible name');
});

test('on a phone the dot is a badge on the "…", which names it; the first action opens the page', () => {
  const badge = renderToStaticMarkup(createElement(KnowledgeBadge, { mark }));
  assert.equal(attr(badge, 'aria-hidden'), 'true', 'a mark only: the button says it');
  assert.match(attr(badge, 'class')!, /pointer-events-none absolute h-2 w-2 rounded-full/, 'on the button; the caller places it');
  assert.match(badge, /background:var\(--success\)/);
  assert.equal(renderToStaticMarkup(createElement(KnowledgeBadge, { mark: null })), '');
  assert.equal(knowledgeActionsLabel('Open message actions', mark), 'Open message actions, Captured in Knowledge');
  assert.equal(knowledgeActionsLabel('Open message actions', { ...mark, updated: true }), 'Open message actions, Knowledge updated');
  assert.equal(knowledgeActionsLabel('Open message actions', undefined), 'Open message actions');
  assert.equal(knowledgeOpenLabel(mark), 'Open in Knowledge: Ship on Friday');
});

test('by touch on a wider screen the dot takes a 44px line of its own, and is hidden otherwise', () => {
  const html = renderToStaticMarkup(createElement(KnowledgeDotLine, { mark }));
  const link = attr(html, 'class')!;
  assert.match(link, /\bh-11 w-11\b/, '44px');
  assert.match(link, /^hidden /);
  assert.match(link, /md:pointer-coarse:flex/);
  assert.match(html, /class="block h-2 w-2 rounded-full" style="background:var\(--success\)"/);
  assert.equal(attr(html, 'aria-label'), 'Captured in Knowledge: Ship on Friday');
  assert.equal(attr(html, 'href'), '/knowledge?slug=ship-on-friday');
  assert.equal(renderToStaticMarkup(createElement(KnowledgeDotLine, { mark: null })), '');
});

test('its words name the page, and it opens the page', () => {
  const html = renderToStaticMarkup(createElement(KnowledgeDot, { mark: { slug: 'ship on/friday', title: 'Ship on Friday', updated: false, more: 0 } }));
  assert.equal(attr(html, 'aria-label'), 'Captured in Knowledge: Ship on Friday');
  assert.equal(attr(html, 'title'), 'Captured in Knowledge: Ship on Friday');
  assert.equal(attr(html, 'href'), '/knowledge?slug=ship%20on%2Ffriday');
  assert.equal(knowledgeDotLabel({ slug: 's', title: 'Pricing', updated: true, more: 2 }), 'Knowledge updated: Pricing, plus 2 more pages');
  assert.equal(knowledgeDotLabel({ slug: 's', title: 'Pricing', updated: false, more: 1 }), 'Captured in Knowledge: Pricing, plus 1 more page');
  assert.equal(renderToStaticMarkup(createElement(KnowledgeDot, { mark: null })), '');
});

test('a message has a dot only from the sources the server lists, with the page it names', () => {
  assert.deepEqual(knowledgeMarksByMessage([saved]), { 'm-saved': mark });
  assert.deepEqual(knowledgeMarksByMessage([]), {});
});

test('"updated" comes only from the server, for the page it checked', () => {
  const marks = knowledgeMarksByMessage([
    { message_id: 'm-captured', page_id: 'p-2', slug: 'launch', title: 'Launch on the 4th', updated: true },
    { message_id: 'm-captured', page_id: 'p-2', slug: 'launch', title: 'Launch on the 4th', updated: false },
  ]);
  assert.deepEqual(marks['m-captured'], { slug: 'launch', title: 'Launch on the 4th', updated: true, more: 0 }, 'one page, listed twice');
  const two = knowledgeMarksByMessage([saved, { ...saved, page_id: 'p-9', slug: 'other', title: 'Other' }]);
  assert.deepEqual(two['m-saved'], { ...mark, more: 1 }, 'the first page listed, plus one more');
});

test('a removed page\'s dot goes at once, leaving the message\'s other pages', () => {
  const left = withoutKnowledgePage([saved, { ...saved, page_id: 'p-9', slug: 'other', title: 'Other' }], 'p-1');
  assert.deepEqual(knowledgeMarksByMessage(left), { 'm-saved': { slug: 'other', title: 'Other', updated: false, more: 0 } });
  assert.deepEqual(knowledgeMarksByMessage(withoutKnowledgePage([saved], 'p-1')), {});
  assert.deepEqual(withoutKnowledgePage(undefined, 'p-1'), []);
});

test('the chat asks about the messages it shows, each once, 100 to a read', () => {
  assert.equal(KNOWLEDGE_IDS_PER_READ, 100);
  const ids = Array.from({ length: 250 }, (_, i) => `m-${i}`);
  const batches = knowledgeIdBatches([...ids, 'm-0', '']);
  assert.deepEqual(batches.map((batch) => batch.length), [100, 100, 50]);
  assert.deepEqual(batches.flat(), ids);
  assert.deepEqual(knowledgeIdBatches([]), []);
  assert.equal(knowledgeSourcesUrl('s 1', ['a', 'b/c']), '/api/spaces/s%201/knowledge/sources?ids=a,b%2Fc');
});

test('a notice about another chat reads nothing again; one about this chat, or a message shown here, does', () => {
  assert.equal(noticeConcernsChat({ id: 'p', space_id: 's1', source_message_id: null }, 's1'), true);
  assert.equal(noticeConcernsChat({ id: 'p', space_id: 's2', source_message_id: 'm-elsewhere' }, 's1', new Set(['m-1'])), false);
  assert.equal(noticeConcernsChat({ id: 'p', space_id: 's2', source_message_id: 'm-1' }, 's1', new Set(['m-1'])), true);
  for (const odd of [null, undefined, 'x', {}, { id: 'p' }]) assert.equal(noticeConcernsChat(odd, 's1'), false);
});

test('a document has a dot only when the server lists a page made from it', () => {
  assert.equal(documentKnowledgeMark(undefined), null);
  assert.equal(documentKnowledgeMark([]), null);
  assert.equal(renderToStaticMarkup(createElement(DocumentKnowledgeDot, { pages: [] })), '', 'no page the viewer can open: no dot, no title');
  const html = renderToStaticMarkup(createElement(DocumentKnowledgeDot, { pages: [{ id: 'p-1', slug: 'launch-plan', title: 'Launch plan' }] }));
  assert.equal(attr(html, 'href'), '/knowledge?slug=launch-plan');
  assert.equal(attr(html, 'aria-label'), 'Captured in Knowledge: Launch plan');
  assert.match(html, /background:var\(--success\)/);
});

test('an answer that is not a list (a stand-in, an old cache entry) gives no dot and does not break the chat', () => {
  const odd = [{}, null, 'x', { sources: [] }, [null]] as unknown as KnowledgeSource[][];
  for (const value of odd) {
    assert.deepEqual(knowledgeMarksByMessage(value), {});
    assert.equal(documentKnowledgeMark(value as never), null);
  }
});

test('Save to Knowledge sends the same request from the channel and a thread', () => {
  assert.deepEqual(knowledgeSaveRequest({ id: 'm-1', content: '<p>We ship on Friday. Tell the team.</p>' }), {
    type: 'decision', title: 'We ship on Friday', content: 'We ship on Friday. Tell the team.', source_message_id: 'm-1',
  });
  assert.equal(knowledgeSaveRequest({ id: 'm-2', content: '' }).title, 'Decision');
  assert.equal(knowledgeSaveLabel(false), 'Save to Knowledge');
  assert.equal(knowledgeSaveLabel(true), 'Save message text to Knowledge');
  assert.equal(knowledgeSavedNotice(true), 'Saved message text; attachments were not included');
});

test('the channel and the thread draw the dot from the same read, and a document by its title', () => {
  const chat = source('../components/space-chat.tsx');
  assert.match(chat, /useMessageKnowledge\(spaceId, knowledgeMessageIds\)/);
  assert.match(chat, /const knowledgeMark = msg\.is_deleted \? undefined : knowledgeMarks\[msg\.id\]/, 'a deleted message keeps no dot');
  assert.equal([...chat.matchAll(/<MessageEndDot mark=\{knowledgeMark\} words=\{`\$\{msg\.edited_at \?\? ''\}:\$\{words\}`\} \/>/g)].length, 2, 'with a mouse the dot follows the last word of the words drawn, in both message kinds');
  assert.match(chat, /<MessageRow[^]*?\swords=\{displayContentForMessage\(msg\)\}/, 'the words drawn are the message as it reads now');
  assert.equal([...chat.matchAll(/data-knowledge-row=""/g)].length, 2);
  assert.equal([...chat.matchAll(/data-knowledge-words=""/g)].length, 2);
  assert.equal([...chat.matchAll(/<span data-knowledge-time="" className="[^"]*empty:hidden max-md:hidden pointer-coarse:hidden" \/>/g)].length, 2, 'beside the time (or the hover time) when the end takes no dot');
  assert.doesNotMatch(chat, /<KnowledgeDot /, 'never a dot of its own under the words');
  assert.equal([...chat.matchAll(/<KnowledgeDotLine mark=\{knowledgeMark\} \/>/g)].length, 4, 'by touch on a wider screen, a line under the words or the clip, in both message kinds');
  assert.match(chat, /aria-label=\{knowledgeActionsLabel\('Open message actions', knowledgeMark\)\}/);
  assert.match(chat, /<KnowledgeBadge mark=\{knowledgeMark\} className="right-2\.5 top-2\.5" \/>/, 'the 44px phone "…"');
  assert.equal([...chat.matchAll(/<ClipCard[^]*?\/>\s*<MessageEndDot mark=\{knowledgeMark\} words=\{msg\.content\} inline=\{false\} \/>\s*<KnowledgeDotLine mark=\{knowledgeMark\} \/>/g)].length, 2, 'a saved clip has its dot (beside the time with a mouse), in both message kinds');
  assert.equal([...chat.matchAll(/data-phone-room="" className="float-right h-10 w-8 md:hidden"/g)].length, 2, 'the phone corner is the same with a dot');
  assert.doesNotMatch(chat, /KnowledgeDotSlot|data-knowledge-room/);
  assert.match(chat, /label=\{knowledgeOpenLabel\(mark\)\}\s*href=\{knowledgeHref\(mark\.slug\)\}/, 'the sheet opens the page first');
  assert.match(chat, /if \(res\.ok\) \{\s*refreshKnowledgeDots\(\);/, 'Save to Knowledge reads the dots again at once');
  assert.doesNotMatch(chat, /work-intents|refreshKnowledgeReceipts/);
  const thread = source('../components/thread-panel.tsx');
  assert.match(thread, /useMessageKnowledge\(spaceId, knowledgeMessageIds\)/);
  assert.match(thread, /const knowledgeMark = msg\.is_deleted \? null : knowledgeMarks\[msg\.id\]/);
  assert.match(thread, /aria-label=\{knowledgeActionsLabel\('More message actions', knowledgeMark\)\}/);
  assert.match(thread, /data-thread-room="" className="float-right h-8 w-8 pointer-coarse:h-11 pointer-coarse:w-11"/, 'the corner is the same with a dot');
  assert.match(thread, /<KnowledgeBadge mark=\{knowledgeMark\} className="right-1 top-1 hidden max-md:block pointer-coarse:block" \/>/, '4px from the corner: clear of the icon in a 32px button');
  assert.match(thread, /\{knowledgeOpenLabel\(knowledgeMark\)\}/, 'the menu opens the page first');
  assert.doesNotMatch(thread, /KnowledgeDotSlot|<KnowledgeDot /);
  assert.match(thread, /<MessageEndDot mark=\{knowledgeMark\} words=\{`\$\{msg\.edited_at \?\? ''\}:\$\{displayContent\}`\} \/>/, 'with a mouse the reply\'s dot follows its last word');
  assert.match(thread, /data-knowledge-row=""[^]*data-knowledge-time=""[^]*data-knowledge-words=""/);
  const dot = source('../components/knowledge-dot.tsx');
  assert.match(dot, /const ENDABLE = 'p, h1, h2, h3, h4, h5, h6';/, 'only a paragraph or a heading takes the dot after its last word');
  assert.match(dot, /const NOT_INLINE = 'li, blockquote, pre, code, table';/, 'a list, a quote, code or a table sends it beside the time');
  assert.match(dot, /const END_SLOT = 'max-md:hidden pointer-coarse:hidden';/);
  assert.match(dot, /slot\.className = END_SLOT;/, 'on a phone or by touch the space before the dot is not in the words');
  // Any later change in the words (a link drawn again after the slot) puts the slot back; never after a trailing break.
  assert.match(dot, /new MutationObserver\(settle\)/);
  assert.match(dot, /observe\(wordsEl, \{ childList: true, subtree: true, characterData: true \}\)/);
  assert.match(dot, /block\.insertBefore\(slot, before\)/);
  assert.doesNotMatch(dot, /appendChild\(slot\)/);
  // The grouped gutter's dot has a place of its own, so the hover time never moves it.
  assert.match(chat, /<span data-knowledge-time="" className="absolute left-2 top-3 inline-flex empty:hidden max-md:hidden pointer-coarse:hidden" \/>/);
  const markdown = source('../components/native-mention-markdown.tsx');
  assert.match(markdown, /const components = useMemo<Components>\(\(\) => \(\{[^]*\}\), \[chat, resolveHref\]\);/, 'links are not drawn again on every render');
  assert.match(markdown, /components=\{components\}/);
  assert.match(thread, /knowledgeSaveRequest\(msg\)/);
  assert.match(thread, /if \(res\.ok\) \{\s*refreshKnowledgeDots\(\);/, 'a reply saved from the thread shows its dot at once');
  const hook = source('../hooks/use-message-knowledge.ts');
  assert.doesNotMatch(hook, /work-intents/, 'a capture receipt never draws a dot by itself');
  for (const event of ['knowledge:created', 'knowledge:updated', 'knowledge:deleted']) assert.match(hook, new RegExp(`socket\\.on\\('${event}'`));
  assert.match(hook, /noticeConcernsChat\(notice, spaceId, shown\.current\)/, 'only notices about this chat');
  const panel = source('../components/knowledge-panel.tsx');
  assert.match(panel, /noticeConcernsChat\(notice, spaceId\)/, 'the panel reads again for its own chat; it never inserts what the room sent');
  assert.doesNotMatch(panel, /setEntries\(prev => \[entry/);
  assert.equal([...panel.matchAll(/setEntries\(prev => prev\.filter\(e => e\.id !== id\)\);[^]*?void loadRef\.current\(\);/g)].length, 2,
    'a delete, heard or made here, reads the list again so an older read cannot bring the page back');
  const page = source('../components/documents/document-page.tsx');
  assert.equal([...page.matchAll(/<DocumentKnowledgeDot pages=\{knowledgePages\} \/>/g)].length, 2, 'a document and a spreadsheet');
  assert.match(page, /refreshInterval: DOCUMENT_KNOWLEDGE_REFRESH_MS/);
  assert.match(page, /socket\.on\('knowledge:deleted', onKnowledge\)/);
});
