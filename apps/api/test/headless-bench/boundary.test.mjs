import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { scanBoundary } from '../../../../scripts/check-app-boundary.mjs';

test('the benchmark fixtures and runners use literal import specifiers', t => {
  const root = mkdtempSync(join(tmpdir(),'mcp-boundary-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for (const directory of ['apps/api/test/headless-bench','scripts/headless-bench']) {
    cpSync(new URL('../../../../'+directory,import.meta.url),join(root,directory),{recursive:true});
  }
  // This small copy contains only the benchmark. CI checks the complete import graph.
  const computed = scanBoundary(root).filter(f=>f.rule==='computed-import');
  assert.deepEqual(computed.map(({path,line,rule})=>({path,line,rule})),[]);
});

test('the container reports which preparation step failed without command output',()=>{
  const shell = process.platform==='win32' ? join(execFileSync('git',['--exec-path'],{encoding:'utf8'}).trim(),'../../../bin/bash.exe') : '/bin/sh';
  // Only shell functions run here. Do not install packages or build the product.
  const script = `
    stub() { if [ "$1" = "$FAIL" ]; then echo private-output >&2; return 1; fi; return 0; }
    mkdir() { stub directories; }
    pnpm() { stub "$1"; }
    node() { stub boundary; }
    . ./scripts/headless-bench/build.sh
  `;
  for (const [step,status] of [['directories',41],['install',42],['--filter',43],['boundary',44],['none',0]]) {
    const result = spawnSync(shell,['-c',script],{cwd:new URL('../../../../',import.meta.url),
      env:{...process.env,FAIL:step},encoding:'utf8'});
    assert.equal(result.status,status,step);
    assert.equal(result.stdout+result.stderr,'');
  }
});
