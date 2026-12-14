import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskReferenceItem } from './task-reference-item';
import type { TaskReference } from '../lib/task-references';

const base: TaskReference = {
  id: 'r1', source_type: 'document', source_id: 'doc1', context: null,
  author_name: 'Sam', author_avatar: null, created_at: '2026-12-03T00:00:00Z',
};
const noop = () => {};
const render = (reference: TaskReference) => renderToStaticMarkup(<TaskReferenceItem reference={reference} onOpen={noop} />);

test('a document row is a link to /d/<id> with its emoji icon, title and preview, and no #chat badge', () => {
  const html = render({ ...base, document_title: 'Launch plan', document_icon: '🚀', document_preview: 'First steps', url: '/d/doc1', space_name: 'chat' });
  assert.match(html, /^<a [^>]*href="\/d\/doc1"/);
  assert.match(html, /🚀/);
  assert.match(html, />Launch plan</);
  assert.match(html, />First steps</);
  assert.doesNotMatch(html, /#/);
  assert.doesNotMatch(html, /<svg/);
});

test('a document row with no icon shows the file icon; an empty title reads Untitled', () => {
  const html = render({ ...base, document_title: '', document_icon: null, document_preview: null, url: '/d/doc1' });
  assert.match(html, /<svg/);
  assert.match(html, />Untitled</);
  assert.doesNotMatch(html, /<p /);
});

test('a message row keeps its author, #chat badge and preview, and opens the chat at the message', () => {
  const reference = { ...base, source_type: 'message', source_id: 'm1', message_space_id: 's1', space_name: 'chat', message_preview: 'ship it' };
  const html = render(reference);
  assert.match(html, />Sam</);
  assert.match(html, /#(<!-- -->)?chat/);
  assert.match(html, />ship it</);
  assert.doesNotMatch(html, /href=/);
  const opened: string[] = [];
  const element = TaskReferenceItem({ reference, onOpen: (href) => opened.push(href) });
  (element.props as { onClick: () => void }).onClick();
  assert.deepEqual(opened, ['/chat?space=s1&message=m1']);
});

test('a message row is a button, with the writer drawn as what they are; nobody is drawn for a name withheld', () => {
  const message = { ...base, source_type: 'message', source_id: 'm1', message_space_id: 's1', message_preview: 'ship it' };
  assert.match(render(message), /^<button type="button"/);
  assert.match(render(message), /rounded-full/);
  assert.match(render({ ...message, author_name: 'Build helper', author_kind: 'agent' }), /rounded-\[6px\]/);
  const withheld = render({ ...message, author_name: null, author_kind: null });
  assert.match(withheld, />Unknown</);
  assert.doesNotMatch(withheld, /rounded-full|rounded-\[6px\]/);
  assert.match(render({ ...message, message_space_id: null }), /^<div/, 'a chat this person cannot open is not a button');
});

test('an other row, or an unknown type carrying a document url, has no link', () => {
  for (const reference of [{ ...base, source_type: 'note' }, { ...base, source_type: 'note', url: '/d/doc1', document_title: 'Sneaky' }]) {
    const html = render(reference);
    assert.doesNotMatch(html, /href=|<a /);
    assert.doesNotMatch(html, /Sneaky/);
  }
});
