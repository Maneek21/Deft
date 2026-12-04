import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DocumentCard } from './document-card';
import { NoAccessState } from './no-access-state';
import { RequestAccessButton, requestAccessStateAfter, RequestAccessView, type RequestAccessState } from './request-access-button';

// Request access (Connected Docs B3): on the locked card in chat and on the
// no-access page. Someone who can't open a document never sees its title, and
// neither surface names who owns or shared it (rule C4).

/** The text a reader sees: tags dropped, entities decoded. */
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();

const view = (state: RequestAccessState, role: 'view' | 'edit' = 'view', message: string | null = null) => renderToStaticMarkup(
  createElement(RequestAccessView, { documentId: 'doc-1', state, role, message, onRole: () => {}, onSend: () => {} }),
);

test('Request access offers a role menu of Can view (the default) and Can edit', () => {
  const html = renderToStaticMarkup(createElement(RequestAccessButton, { documentId: 'doc-1' }));
  assert.match(html, /<button[^>]*>Request access<\/button>/);
  const trigger = /<button[^>]*aria-label="Access to ask for: Can view"[^>]*>/.exec(html);
  assert.ok(trigger, 'the role menu starts at Can view');
  assert.match(trigger[0], /aria-haspopup="menu"/);
  assert.doesNotMatch(html, /Full access|Can comment/);
});

test('after Request access the button reads "Request sent", disabled; ALREADY_HAS_ACCESS shows Open', () => {
  assert.equal(requestAccessStateAfter({ ok: true }), 'sent');
  assert.equal(requestAccessStateAfter({ ok: false, code: 'ALREADY_HAS_ACCESS', message: 'x' }), 'has_access');
  assert.equal(requestAccessStateAfter({ ok: false, code: 'CANNOT_HOLD_ACCESS', message: 'x' }), 'error');

  const sent = view('sent');
  assert.match(sent, /<button[^>]*disabled=""[^>]*>Request sent<\/button>/);
  assert.doesNotMatch(text(sent), /Request access/);
  assert.doesNotMatch(sent, /aria-haspopup="menu"/, 'no role menu once sent');

  const has = view('has_access');
  assert.match(has, /<a[^>]*href="\/d\/doc-1"[^>]*>Open<\/a>/);
  assert.doesNotMatch(text(has), /Request/);

  const sending = view('sending', 'edit');
  assert.match(sending, /<button[^>]*disabled=""[^>]*>Sending…<\/button>/);

  const failed = view('error', 'view', 'That didn’t go through. Try again.');
  assert.match(failed, /role="alert"[^>]*>That didn’t go through\. Try again\.</);
  assert.match(failed, /<button[^>]*>Request access<\/button>/, 'it can be tried again');
});

test('a person who can\'t open a document never sees its title: the locked card shows only "You can\'t open this document.", Request access and the DM link', () => {
  const locked = renderToStaticMarkup(createElement(DocumentCard, { card: null, documentId: 'doc-1' }));
  const words = text(locked);
  assert.match(words, /^You can't open this document\. Request access Can view Ask whoever posted it to share it with you\.$/);
  assert.ok(locked.indexOf('Request access') < locked.indexOf('Ask whoever posted it'), 'Request access first, the next step second');
  assert.doesNotMatch(locked, /href=/, 'no link to the document');

  const withAuthor = text(renderToStaticMarkup(createElement(DocumentCard, {
    card: null, documentId: 'doc-1', author: { id: 'user-sam', name: 'Sam Lee', kind: 'human' }, selfId: 'user-a',
  })));
  assert.match(withAuthor, /Request access.*Ask Sam Lee for access/);
});

test('the no-access page shows Request access and Go to Drives, and names no one', () => {
  const html = renderToStaticMarkup(createElement(NoAccessState, { documentId: 'doc-1' }));
  const words = text(html);
  assert.match(html, /role="alert"/);
  assert.match(words, /You don't have access to this document/);
  assert.match(words, /Ask for access, or go back to your drives\./);
  assert.match(html, /<button[^>]*>Request access<\/button>/);
  assert.match(html, /<a[^>]*href="\/drive"[^>]*>Go to Drives<\/a>/);
  assert.doesNotMatch(words, /shared it|posted it|Ask [A-Z][a-z]+ /, 'nobody is named');
  assert.ok(html.indexOf('Request access') < html.indexOf('Go to Drives'));
});
