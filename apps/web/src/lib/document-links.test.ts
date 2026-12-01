import assert from 'node:assert/strict';
import test from 'node:test';
import { documentIdsInText, withoutDocumentCardPreviews } from './document-links';

// Pasted document links in a message (plan Task U14; design 3.5): this
// workspace's `/d/<id>` URLs, absolute on the same origin or relative, in
// order, each once, at most `max`. Another origin's link is not ours.

const ORIGIN = 'https://deft.example';

test('a same-origin absolute link and a relative link both name their document', () => {
  assert.deepEqual(documentIdsInText(`Spec: ${ORIGIN}/d/doc-1`, ORIGIN), ['doc-1']);
  assert.deepEqual(documentIdsInText('Spec: /d/doc-2 for review', ORIGIN), ['doc-2']);
  assert.deepEqual(documentIdsInText(`<p>See <a href="${ORIGIN}/d/abc123">${ORIGIN}/d/abc123</a> and <a href="/d/xyz">this</a></p>`, ORIGIN),
    ['abc123', 'xyz']);
  assert.deepEqual(documentIdsInText(`[the spec](/d/md-link)`, ORIGIN), ['md-link']);
});

test('a link with a query or a hash names the document before it', () => {
  assert.deepEqual(documentIdsInText(`${ORIGIN}/d/doc-1?version=3`, ORIGIN), ['doc-1']);
  assert.deepEqual(documentIdsInText('/d/doc-2#heading-4', ORIGIN), ['doc-2']);
  assert.deepEqual(documentIdsInText(`${ORIGIN}/d/doc-3?a=1#b.`, ORIGIN), ['doc-3']);
});

test('another origin’s link is ignored', () => {
  assert.deepEqual(documentIdsInText('https://other.example/d/doc-1', ORIGIN), []);
  assert.deepEqual(documentIdsInText('http://deft.example/d/doc-1', ORIGIN), [], 'another scheme is another origin');
  assert.deepEqual(documentIdsInText('https://deft.example:8443/d/doc-1', ORIGIN), [], 'another port is another origin');
  assert.deepEqual(documentIdsInText('https://deft.example.evil.test/d/doc-1', ORIGIN), []);
  assert.deepEqual(documentIdsInText('https://evil.test/https://deft.example/d/doc-1', ORIGIN), []);
  assert.deepEqual(documentIdsInText('https://other.example/x/d/doc-1', ORIGIN), [], 'a path on another origin');
});

test('a document linked twice is named once, in the order first linked', () => {
  assert.deepEqual(documentIdsInText(`/d/b then ${ORIGIN}/d/a then /d/b and ${ORIGIN}/d/a#x`, ORIGIN), ['b', 'a']);
});

test('at most `max` ids, three by default', () => {
  const text = ['/d/one', '/d/two', '/d/three', '/d/four', '/d/five'].join(' ');
  assert.deepEqual(documentIdsInText(text, ORIGIN), ['one', 'two', 'three']);
  assert.deepEqual(documentIdsInText(text, ORIGIN, 1), ['one']);
  assert.deepEqual(documentIdsInText(text, ORIGIN, 5), ['one', 'two', 'three', 'four', 'five']);
  assert.deepEqual(documentIdsInText(text, ORIGIN, 0), []);
});

test('a drive link, or a path that only starts with /d, is not a document link', () => {
  assert.deepEqual(documentIdsInText('/drive/x', ORIGIN), []);
  assert.deepEqual(documentIdsInText(`${ORIGIN}/drive/x`, ORIGIN), []);
  assert.deepEqual(documentIdsInText('/dx', ORIGIN), []);
  assert.deepEqual(documentIdsInText('/d/', ORIGIN), []);
  assert.deepEqual(documentIdsInText('a/d/doc-1', ORIGIN), [], 'a path segment of something else');
  assert.deepEqual(documentIdsInText('', ORIGIN), []);
});

test('with no origin known, only relative links count', () => {
  assert.deepEqual(documentIdsInText(`${ORIGIN}/d/doc-1 and /d/doc-2`, ''), ['doc-2']);
});

test('final review I4: a link preview for a document shown as a card is dropped; every other preview stays, in order', () => {
  const previews = [
    { url: `${ORIGIN}/d/doc-1`, title: 'Deft' },
    { url: 'https://example.com/post', title: 'A post' },
    { url: `${ORIGIN.toUpperCase()}/d/doc-2?version=3`, title: 'Deft' },
    { url: 'https://other.example/d/doc-1', title: 'Another origin' },
    { url: `${ORIGIN}/d/not-a-card`, title: 'Deft' },
    { url: `${ORIGIN}/settings`, title: 'Deft settings' },
  ];
  assert.deepEqual(withoutDocumentCardPreviews(previews, ['doc-1', 'doc-2'], ORIGIN).map((p) => p.title),
    ['A post', 'Another origin', 'Deft', 'Deft settings']);
  assert.deepEqual(withoutDocumentCardPreviews(previews, ['doc-1', 'doc-2'], ORIGIN).map((p) => p.url).at(2), `${ORIGIN}/d/not-a-card`,
    'a document link with no card keeps its preview');
  // No cards, or no origin known: nothing is dropped.
  assert.equal(withoutDocumentCardPreviews(previews, [], ORIGIN).length, previews.length);
  assert.equal(withoutDocumentCardPreviews(previews, ['doc-1'], '').length, previews.length);
});
