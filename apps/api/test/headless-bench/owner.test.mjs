import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('workflow selects a stacked owner without requiring benchmark files in the subject',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'mcp-proof-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const file='.github/workflows/headless-mcp.yml';
  const workflow=readFileSync(new URL('../../../../'+file,import.meta.url),'utf8');
  const env={...process.env,GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.test',
    GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.test',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'};
  for(const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE']) delete env[key];
  const git=(...args)=>execFileSync('git',args,{cwd,env,encoding:'utf8'}).trim();
  git('init','-q');
  const commit=msg=>{git('commit','--allow-empty','-qm',msg);return git('rev-parse','HEAD')};
  const target=commit('target'),base=commit('platform'),subject=commit('tasks');
  assert.equal(git('ls-tree','--name-only',subject),'');
  mkdirSync(join(cwd,'.github/workflows'),{recursive:true});
  writeFileSync(join(cwd,file),workflow);
  mkdirSync(join(cwd,'scripts/headless-bench'),{recursive:true});
  const script='scripts/headless-bench/selection.mjs';
  writeFileSync(join(cwd,script),readFileSync(new URL('../../../../'+script,import.meta.url)));
  git('add','.');
  const runner=commit('runner');
  git('clone','-q','--local','.','event-source');
  const pin=(ref,sha)=>git('-C','event-source','update-ref','refs/remotes/origin/'+ref,sha);
  pin('measure/170-ready-27-29',target);
  pin('headless-base/tasks',base);
  pin('headless/tasks',subject);
  pin('headless/bench',runner);
  const block=marker=>workflow.split(marker)[1].split('run: |')[1].split(/\n      - |\n  smoke:/)[0].trim();
  const shell=process.platform==='win32'?'C:/Program Files/Git/bin/bash.exe':'/bin/bash';
  function run(b=base,h=subject,combined=false){
    writeFileSync(join(cwd,'output'),'');
    const result=spawnSync(shell,['-eo','pipefail','-c',block('Check the executing workflow')+'\n'+block('- id: select')],{
      cwd,encoding:'utf8',env:{...env,GITHUB_EVENT_NAME:'push',GITHUB_SHA:runner,GITHUB_OUTPUT:'output',
        SOURCE:runner,BASE:combined?b:target,SUBJECT:runner,ACCEPTED:'',BRANCH:combined?'measure/headless-42':'measure/headless-proof-tasks-'+b+'-'+h}});
    return {status:result.status,output:readFileSync(join(cwd,'output'),'utf8'),error:result.stderr};
  }
  assert.equal(run(target,runner,true).status,0);
  assert.notEqual(run('a'.repeat(40),runner,true).status,0);
  const good=run();
  assert.equal(good.status,0,good.error);
  for(const pair of ['gates='+runner,'base='+base,'subject='+subject,'owner=tasks']) assert.ok(good.output.includes(pair));
  assert.notEqual(run(target).status,0);
  assert.notEqual(run(base,runner).status,0);
  pin('headless/bench',target);
  assert.notEqual(run().status,0);
  pin('headless/bench',runner);
  pin('headless-base/tasks',runner);
  assert.notEqual(run(runner).status,0);
  writeFileSync(join(cwd,'event-source',file),'different');
  assert.notEqual(run().status,0);
});
