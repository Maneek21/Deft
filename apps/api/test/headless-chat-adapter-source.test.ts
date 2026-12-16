import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(new URL('../src/lib/mcp-tools/human/domains/chat.ts',import.meta.url),'utf8');

test('both chat writers use a single transactional publication path', () => {
  assert.equal(source.match(/\.insert\(messages\)/g)?.length,1);
  assert.equal(source.match(/await enqueueAgentEmployeeMessageJobs\(/g)?.length,1);
  assert.equal(source.match(/await enqueueNativeMentionPublication\(tx,/g)?.length,1);
  assert.equal(source.match(/await enqueueDeftyWake\(tx,/g)?.length,1);
  assert.equal(source.includes('dispatchAgentEmployeeMessage('),false);
});

test('receipt replay never assumes an empty legacy namespace or reuses old content', () => {
  assert.equal(source.includes('compatibility:'),true);
  assert.equal(/compatibility:\s*['"]new|serialized:\s*true|storedAs:|oauthAuditEvents/.test(source),false);
});
