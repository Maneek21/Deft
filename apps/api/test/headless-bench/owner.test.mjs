import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('workflow selects a stacked owner without requiring benchmark files in the subject',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'mcp-proof-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const file='.github/workflows/headless-mcp.yml';
  const workflow=readFileSync(new URL('../../../../'+file,import.meta.url),'utf8');
  const env={...process.env,GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.test',
    GIT_AUTHOR_DATE:'2026-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-01-01T00:00:00Z',GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.test',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'};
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
  const shell=process.platform==='win32'?join(execFileSync('git',['--exec-path'],{encoding:'utf8'}).trim(),'../../../bin/bash.exe'):'/bin/bash';
  function run(b=base,h=subject,combined=false,pinned=''){
    writeFileSync(join(cwd,'output'),'');
    const result=spawnSync(shell,['-eo','pipefail','-c',block('Check the executing workflow')+'\n'+block('- id: select')],{
      cwd,encoding:'utf8',env:{...env,GITHUB_EVENT_NAME:'push',GITHUB_SHA:runner,GITHUB_OUTPUT:'output',
        SOURCE:runner,BASE:combined?b:target,SUBJECT:runner,ACCEPTED:pinned,BRANCH:combined?'measure/headless-42':'measure/headless-proof-tasks-'+b+'-'+h}});
    return {status:result.status,output:readFileSync(join(cwd,'output'),'utf8'),error:result.stderr};
  }
  assert.equal(run(target,runner,true).status,0);
  assert.notEqual(run('a'.repeat(40),runner,true).status,0);
  assert.equal(run(base,subject,false,runner).status,0);
  assert.notEqual(run(base,subject,false,target).status,0);
  const good=run();
  assert.equal(good.status,0,good.error);
  for(const pair of ['gates='+runner,'base='+base,'subject='+subject,'owner=tasks']) assert.ok(good.output.includes(pair));
  assert.notEqual(run(target).status,0);
  assert.notEqual(run(base,runner).status,0);
  // Use the actual preparation step with a separate pinned runner and an owner
  // commit that contains neither a workflow nor an inventory.
  const prepare=block('Prepare both revisions').split('mkdir "$RUNNER_TEMP/encoding"')[0];
  const metric={key:'member/quick/0apps/legacy/task_create/warm/1/0/bytes',owner:'tasks',limit:10,value:11};
  const other={...metric,key:'member/quick/0apps/legacy/task_get/warm/1/0/bytes',owner:'parity'};
  const bench='scripts/headless-bench/';
  for (const dir of ['runner','accepted','base','head','proof-source']) git('clone','-q','--local','.',dir);
  git('-C','base','checkout','-q',base);
  git('-C','head','checkout','-q',subject);
  for(const dir of ['runner','accepted']){
    writeFileSync(join(cwd,dir,bench,'kr1.json'),JSON.stringify([metric,other]));
    for(const name of ['candidate.mjs','pair.mjs','compare.mjs']){
      const src=new URL('../../../../'+bench+name,import.meta.url);
      if (existsSync(src)) writeFileSync(join(cwd,dir,bench,name),readFileSync(src));
    }
    git('-C',dir,'add','.');
    git('-C',dir,'commit','-qm','accepted');
  }
  const accepted=git('-C','accepted','rev-parse','HEAD');
  const gates=git('-C','runner','rev-parse','HEAD');
  function candidate(patch={}){
    const declaration={owner:'tasks',subject,base,accepted,gates,remove:[metric.key],...patch};
    writeFileSync(join(cwd,'proof-source',bench,'owner-proof.json'),JSON.stringify(declaration));
    git('-C','proof-source','add','.');
    git('-C','proof-source','commit','--allow-empty','-qm','request');
    const proof=git('-C','proof-source','rev-parse','HEAD');
    return spawnSync(shell,['-eo','pipefail','-c',prepare],{cwd,encoding:'utf8',env:{...env,
      MSYS2_ARG_CONV_EXCL:'*',RUNNER_TEMP:cwd,GITHUB_SHA:proof,GITHUB_REF_NAME:'measure/headless-proof-tasks-'+base+'-'+subject,
      GITHUB_EVENT_NAME:'push',OWNER:'tasks',ACCEPTED:accepted,GATES:gates,BASE:base,SUBJECT:subject}});
  }
  const prepared=candidate();
  assert.equal(prepared.status,0,prepared.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd,'candidate.json'))),[other]);
  const output=join(cwd,'comparison');
  mkdirSync(output);
  const fixture='member/quick/0apps';
  for(const side of ['base','head']) mkdirSync(join(output,side));
  for (const value of [11,10]) {
    for (const [side,sha] of [['base',base],['head',subject]]) {
      const metrics=[{...metric,value:side==='head'?value:11},other];
      writeFileSync(join(output,side,'proof.json'),JSON.stringify({fixture,sha,schema:'s',metrics,invalid:[]}));
    }
    const compared=spawnSync(process.execPath,['runner/'+bench+'compare.mjs',output,join(cwd,'accepted.json'),
      'tasks',base,subject,'member','quick'],{cwd,env:{...env,RUNNER_TEMP:cwd,GATES:gates,
        GITHUB_SHA:git('-C','proof-source','rev-parse','HEAD')}});
    assert.equal(compared.status,value===10?0:1);
    assert.equal(existsSync(join(output,'inventory.json')),value===10);
  }
  const receipt=JSON.parse(readFileSync(join(output,'inventory.json')));
  assert.equal(receipt.removed[0].sha,subject);
  assert.equal(receipt.proof,git('-C','proof-source','rev-parse','HEAD'));
  for(const patch of [{base:target},{subject:runner},{owner:'parity'},{accepted:target},{gates:target},
      {remove:[other.key]},{remove:[]},{remove:[metric.key,metric.key]}]) assert.notEqual(candidate(patch).status,0);
  pin('headless/bench',target);
  assert.notEqual(run().status,0);
  pin('headless/bench',runner);
  pin('headless-base/tasks',runner);
  assert.notEqual(run(runner).status,0);
  writeFileSync(join(cwd,'event-source',file),'different');
  assert.notEqual(run().status,0);
});
