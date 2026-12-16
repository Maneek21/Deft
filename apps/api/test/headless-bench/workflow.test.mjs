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


test('the source process has no writable evidence mount or shared database',()=>{
  assert.doesNotMatch(shell,/--network host|postgres:postgres|\$private:\/samples/);
  assert.match(shell,/--network none/);
  assert.match(shell,/--network "container:\$database"/);
  assert.match(shell,/bench_\$\{side\}_app/);
  assert.match(shell,/NOSUPERUSER/);
  assert.match(shell,/seed:\/seed:ro/);
  assert.match(shell,/driver\.mjs/);
  assert.doesNotMatch(read('apps/api/test/headless-bench/run.mjs'),/samples\.ndjson/);
});
test('aggregate checks run after failed prerequisites and require current receipts',()=>{
  for (const name of ['smoke-proof','inventory']) {
    const job=workflow.split('\n  '+name+':')[1].split(/\n  [a-z-]+:/)[0];
    assert.match(job,/!cancelled\(\)/);
    assert.match(job,/github.run_attempt/);
    assert.match(job,/env: \*sources/);
    assert.match(job,/inventory\.mjs/);
  }
});

test('package manager archive must match a pinned sha512 before installation',()=>{
  assert.doesNotMatch(workflow,/pnpm\/action-setup/);
  assert.match(workflow,/sha512sum -c/);
  assert.match(workflow,/[a-f0-9]{128}/);
});
