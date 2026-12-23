/** The words a web search sends, and what an answer that searched the web may still do and show. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTION_TOOLS, AGENT_TOOLS, CALENDAR_READ_TOOLS } from '../src/lib/agent-tools.js';
import { asksForTheWeb } from '../src/lib/agent-source-grounding.js';
import { PERSONAL_TOOLS } from '../src/lib/mcp-tools/personal-access.js';
import { picturesAsLinks, READS_AFTER_WEB_SEARCH, searchWords, webAddress } from '../src/lib/web-search.js';

const about = { askerName: 'Priya Sharma', hosts: ['deft.acorn.test', 'localhost:3000'], taskPrefixes: ['ENG'] };
const words = (raw: string) => searchWords(raw, about);

test('general words go out as they are, on one line of at most 200 characters', () => {
  assert.equal(words('  best time\nto post\ton social media '), 'best time to post on social media');
  assert.equal(words('café opening hours GPT-5 ISO-9001'), 'café opening hours GPT-5 ISO-9001');
  const long = words('word '.repeat(100))!;
  assert.ok(long.length <= 200 && long.startsWith('word word'), String(long.length));
  assert.ok(words('🎈'.repeat(150) + ' a')! === null || words('a ' + '🎈'.repeat(150))!.isWellFormed());
});

test('links into the workspace, ids, email addresses and the asker’s name stay here', () => {
  assert.equal(words('summary of https://deft.acorn.test/chat?space=1 pricing'), 'summary of pricing');
  assert.equal(words('deft.acorn.test/tasks?task=ENG-4 pricing http://localhost:3000/d/1'), 'pricing');
  assert.equal(words('/chat?space=abc pricing'), 'pricing');
  assert.equal(words('pricing at https://user:secret@shop.example.com/list?token=abc#x'), 'pricing at shop.example.com');
  assert.equal(words('ENG-12 eng-7 #ENG-3 login error'), 'login error');
  assert.equal(words('8b0b1c0a-0b1c-4d5e-8f90-123456789abc error tz4a98xxat96iws9zmbrgj3a'), 'error');
  assert.equal(words('mail priya@acorn.test about tax'), 'mail about tax');
  assert.equal(words('<@u1|Rui> [[deft:task:1]] tax rules'), 'tax rules');
  assert.equal(words('Priya Sharma holiday rules, PRIYA’s visa, sharma'), 'holiday rules, visa,');
  for (const nothing of ['', '   ', 'Priya', 'ENG-12', 'https://deft.acorn.test/tasks', '…?!']) assert.equal(words(nothing), null, nothing);
});

test('a source is an http or https address without a name or password', () => {
  assert.equal(webAddress('https://example.com/a b'), 'https://example.com/a%20b');
  assert.equal(webAddress('http://example.com'), 'http://example.com/');
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'ftp://example.com', '//example.com', 'https://a:b@example.com', `https://example.com/${'a'.repeat(2_100)}`, 7, null]) {
    assert.equal(webAddress(bad), null, String(bad).slice(0, 40));
  }
});

test('pictures in an answer that read web pages become links', () => {
  assert.equal(picturesAsLinks('![a](https://x.test/?d=1) and !![b][c] <img src=x> < IMG src=y>'), '[a](https://x.test/?d=1) and [b][c] &lt;img src=x> &lt; IMG src=y>');
  assert.equal(picturesAsLinks('Done! [a](https://x.test) 1 < 2'), 'Done! [a](https://x.test) 1 < 2');
});

test('web_search is in no shared tool list, and only lookups may run by themselves after it', () => {
  const everywhere = [...AGENT_TOOLS, ...CALENDAR_READ_TOOLS].map((tool) => tool.name);
  assert.ok(!everywhere.includes('web_search'), 'MCP and plans are built from these');
  assert.ok(!ACTION_TOOLS.has('web_search'));
  assert.equal(PERSONAL_TOOLS.web_search, undefined, 'a tool not listed is refused');
  // Neither a proposal nor a lookup: each of these writes, so it is refused after a web search. Decide for a new one.
  assert.deepEqual(everywhere.filter((name) => !ACTION_TOOLS.has(name) && !READS_AFTER_WEB_SEARCH.has(name)).sort(), [
    'app_action_batch_cancel', 'app_action_batch_propose', 'app_binding_invoke', 'app_runtime_action_request', 'create_plan',
    'mention_attention_acknowledge', 'remember', 'wiki_suggest_update',
  ]);
  for (const name of READS_AFTER_WEB_SEARCH) assert.ok(!ACTION_TOOLS.has(name), name);
});

test('only a request that names the web is answered without a workspace record', () => {
  assert.ok(asksForTheWeb('Search the web for the company Acme'));
  assert.ok(!asksForTheWeb('Find the company Acme'));
});
