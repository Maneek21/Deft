import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
const read = path=>readFileSync(new URL('../../../../'+path,import.meta.url),'utf8');
const workflow=read('.github/workflows/headless-mcp.yml');
const shell=read('scripts/headless-bench/compare.sh');

test('only a complete quick matrix releases controlled measurements',()=>{
  assert.match(workflow,/smoke:[\s\S]*mode: \[quick\][\s\S]*role: \[member, guest, admin\]/);
  assert.match(workflow,/inventory\.mjs --smoke/);
  assert.match(workflow,/measure:\s+needs: \[calculations, smoke-proof\]/);
  assert.match(workflow,/ref: \$\{\{ github\.sha \}\}/);
  assert.match(workflow,/git -C event-source show/);
  assert.match(workflow,/merge-base --is-ancestor/);
  assert.match(workflow,/group: mcp-response-.*github.ref/);
  assert.doesNotMatch(workflow,/continue-on-error/);
});
test('untrusted builds and requests cannot write to comparison inputs',()=>{
  assert.doesNotMatch(workflow,/cd (head|"\$dir") && (node|pnpm)/);
  assert.match(shell,/docker run/);
  assert.match(shell,/headless-bench:\/work\/apps\/api\/test\/headless-bench:ro/);
  assert.match(shell,/headless-bench:\/work\/scripts\/headless-bench:ro/);
  assert.doesNotMatch(shell,/^\s+(pnpm|node --import tsx)/m);
  assert.doesNotMatch(shell,/cat "\$private/);
});
