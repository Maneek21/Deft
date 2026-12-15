/**
 * The green dot (170): what was captured as Knowledge shows beside its
 * message (in the channel and in a thread) and by a document's title.
 *
 * - The dot is 8px in the "done" green token, full strength, in a 16px link
 *   that grows to 44px by touch without taking room; its words name the page.
 * - A message gets one when it is the source of a page the viewer can open
 *   (Save to Knowledge among them) or its capture receipt names a page.
 * - A document gets one only when the server lists a page made from it; an
 *   empty list (no page, or none the viewer can open) shows nothing.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DocumentKnowledgeDot, KNOWLEDGE_DOT_COLOR, KnowledgeDot } from '@/components/knowledge-dot';
import { documentKnowledgeMark, knowledgeDotLabel, knowledgeMarksByMessage, type KnowledgeReceipt, type KnowledgeSource } from '@/lib/knowledge-dot';

const source = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');
/** The words a reader sees. */
const words = (html: string) => [...html.matchAll(/>([^<]+)</g)].map((match) => match[1]).join('');
const attr = (html: string, name: string) => new RegExp(`${name}="([^"]*)"`).exec(html)?.[1];

const saved: KnowledgeSource = { message_id: 'm-saved', page_id: 'p-1', slug: 'ship-on-friday', title: 'Ship on Friday' };
const receipt = (over: Partial<KnowledgeReceipt> & { metadata?: Record<string, unknown> }): KnowledgeReceipt => ({
  id: 'wi-1', status: 'converted', title: 'Launch decision', source_message_id: 'm-captured', proposed_action: 'wiki_create', metadata: null, ...over,
});

test('the dot: 8px, the success token at full strength, in a 16px link that is 44px by touch', () => {
  const html = renderToStaticMarkup(createElement(KnowledgeDot, { mark: { slug: 'ship-on-friday', title: 'Ship on Friday', updated: false, more: 0 } }));
  assert.equal(KNOWLEDGE_DOT_COLOR, 'var(--success)');
  assert.match(html, /<span aria-hidden="true" class="block h-2 w-2 rounded-full" style="background:var\(--success\)"><\/span>/);
  const link = attr(html, 'class')!;
  assert.match(link, /\bh-4 w-4\b/);
  assert.match(link, /pointer-coarse:before:absolute pointer-coarse:before:-inset-3\.5/, '16 + 2 x 14 = 44px by touch');
  assert.doesNotMatch(html, /opacity/, 'no longer faded');
  assert.equal(words(html), '', 'no visible text: the label is its accessible name');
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

test('a message saved to Knowledge has a dot from its source alone, with no capture receipt', () => {
  const marks = knowledgeMarksByMessage([saved], []);
  assert.deepEqual(marks, { 'm-saved': { slug: 'ship-on-friday', title: 'Ship on Friday', updated: false, more: 0 } });
});

test('a captured message has a dot from its receipt; a receipt that made no page has none', () => {
  const marks = knowledgeMarksByMessage([], [
    receipt({ metadata: { converted_wiki_slug: 'launch', converted_wiki_page_id: 'p-2', converted_wiki_title: 'Launch on the 4th' } }),
    receipt({ id: 'wi-2', source_message_id: 'm-task', metadata: { converted_task_id: 't-1' } }),
    receipt({ id: 'wi-3', source_message_id: 'm-dismissed', status: 'dismissed', metadata: { converted_wiki_slug: 'x' } }),
  ]);
  assert.deepEqual(Object.keys(marks), ['m-captured']);
  assert.deepEqual(marks['m-captured'], { slug: 'launch', title: 'Launch on the 4th', updated: false, more: 0 });
});

test('the source and the receipt of one page make one page, which says it was updated when the receipt does', () => {
  const marks = knowledgeMarksByMessage(
    [{ message_id: 'm-captured', page_id: 'p-2', slug: 'launch', title: 'Launch on the 4th' }],
    [receipt({ proposed_action: 'wiki_update', metadata: { converted_wiki_slug: 'launch' } })],
  );
  assert.deepEqual(marks['m-captured'], { slug: 'launch', title: 'Launch on the 4th', updated: true, more: 0 });
  const two = knowledgeMarksByMessage([saved, { ...saved, page_id: 'p-9', slug: 'other', title: 'Other' }], []);
  assert.equal(two['m-saved']!.more, 1);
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
  const odd = [{}, null, 'x', { sources: [] }] as unknown as KnowledgeSource[][];
  for (const value of odd) {
    assert.deepEqual(knowledgeMarksByMessage(value, value as unknown as KnowledgeReceipt[]), {});
    assert.equal(documentKnowledgeMark(value as never), null);
  }
});

test('the channel and the thread draw the dot from the same reads, and a document by its title', () => {
  const chat = source('../components/space-chat.tsx');
  assert.match(chat, /useMessageKnowledge\(spaceId\)/);
  assert.equal([...chat.matchAll(/<KnowledgeDot mark=\{knowledgeMark\}/g)].length, 2, 'a first message and a following one');
  assert.match(chat, /if \(res\.ok\) \{\s*refreshKnowledgeSources\(\);/, 'Save to Knowledge reads the dots again at once');
  assert.doesNotMatch(chat, /WorkIntentReceiptChips/);
  const thread = source('../components/thread-panel.tsx');
  assert.match(thread, /useMessageKnowledge\(spaceId\)/);
  assert.match(thread, /<KnowledgeDot mark=\{msg\.is_deleted \? null : knowledgeMarks\[msg\.id\]\}/);
  const hook = source('../hooks/use-message-knowledge.ts');
  assert.match(hook, /socket\.on\('knowledge:created', onCreated\)/, 'a page saved by anyone in the chat shows without a reload');
  assert.match(hook, /\/api\/spaces\/\$\{encodeURIComponent\(spaceId\)\}\/knowledge\/sources/);
  const page = source('../components/documents/document-page.tsx');
  assert.equal([...page.matchAll(/<DocumentKnowledgeDot pages=\{knowledgePages\} \/>/g)].length, 2, 'a document and a spreadsheet');
});
