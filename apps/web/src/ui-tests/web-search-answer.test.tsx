import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentMessageBlocks, webSearchLine } from '../components/agent-message-blocks';
import { normalizeAgentCitations, resolveAgentCitationLink } from '../lib/agent-citations';

const web = (id: string, url: string, title = 'A page') => ({ type: 'web', id, title, url });

test('web sources are http and https pages only, each once, with their host', () => {
  const sources = normalizeAgentCitations([
    web('1', 'https://www.pages.test/a?b=1', 'Tax rules'), web('2', 'https://www.pages.test/a?b=1'), web('3', 'http://plain.test/'),
    web('4', 'javascript:alert(1)'), web('5', 'https://a:b@pages.test/'), web('6', '/tasks?task=1'), web('7', '//pages.test/x'),
    { type: 'wiki', id: '8', title: 'Not a web page', url: 'https://pages.test/' },
  ]);
  assert.deepEqual(sources, [
    { id: '1', title: 'Tax rules', href: 'https://www.pages.test/a?b=1', host: 'pages.test' },
    { id: '3', title: 'A page', href: 'http://plain.test/', host: 'plain.test' },
    { id: '8', title: 'Not a web page', href: null },
  ]);
});

test('a link in the answer to a page that was found stays, also when its path looks like one of Deft', () => {
  const found = [web('1', 'https://pages.test/tasks/tax')];
  assert.equal(resolveAgentCitationLink('https://pages.test/tasks/tax', found), 'https://pages.test/tasks/tax');
  assert.equal(resolveAgentCitationLink('https://pages.test/tasks/other', found), null);
  // Without the sources, in an answer whose addresses the server has checked.
  assert.equal(resolveAgentCitationLink('https://pages.test/tasks/tax', undefined, true), 'https://pages.test/tasks/tax');
  assert.equal(resolveAgentCitationLink('https://pages.test/tasks/tax', undefined), null);
  assert.equal(resolveAgentCitationLink('/tasks?task=1', undefined, true), null, 'a record of Deft still needs its source');
});

test('the words, the failure, or only that the web was used', () => {
  assert.equal(webSearchLine({ queries: ['tax rules', 'vat'] }), 'Searched the web for: “tax rules”, “vat”');
  assert.equal(webSearchLine({ queries: ['tax'], failed: true }), 'Searched the web for: “tax”. The search didn’t work.');
  assert.equal(webSearchLine({ queries: ['tax', 'vat'], failed: true }), 'Searched the web for: “tax”, “vat”. The searches didn’t work.');
  assert.equal(webSearchLine({ queries: ['tax', 'vat'], some_failed: true }), 'Searched the web for: “tax”, “vat”. Not every search worked.');
  assert.equal(webSearchLine({ some_failed: true }), 'This answer used a web search. Not every search worked.');
  assert.equal(webSearchLine({ queries: [], failed: true }), 'The web could not be searched.');
  assert.equal(webSearchLine({}), 'This answer used a web search.');
  for (const none of [undefined, null, 'x', [], 1]) assert.equal(webSearchLine(none), null);
});

test('under the answer: the words as text, and links that open in a new tab without a referrer', () => {
  const html = renderToStaticMarkup(<AgentMessageBlocks web_search={{ queries: ['<b>tax</b>'] }} citations={[web('1', 'https://pages.test/a', 'Tax <i>rules</i>')]} />);
  assert.match(html, /Searched the web for: “&lt;b&gt;tax&lt;\/b&gt;”/);
  assert.match(html, /href="https:\/\/pages\.test\/a" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"/i);
  assert.match(html, /aria-label="Tax &lt;i&gt;rules&lt;\/i&gt;, pages\.test, opens in a new tab"/);
  assert.equal(renderToStaticMarkup(<AgentMessageBlocks />), '');
});
