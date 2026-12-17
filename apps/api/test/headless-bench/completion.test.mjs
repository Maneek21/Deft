import assert from 'node:assert/strict';
import test from 'node:test';
import * as verify from '../../../../scripts/headless-bench/verify.mjs';
import {watchdog} from '../../../../scripts/headless-bench/driver.mjs';

const page=(tools,nextCursor)=>({status:200,wire:JSON.stringify({result:{tools,nextCursor}})});
test('staggered catalogs defer expensive duplicate validation until both signals',async()=>{
  const events=[];
  const tools=Array.from({length:2000},(_,i)=>({name:'tool_'+i,description:'x'.repeat(100)}));
  const large=page([...tools,tools[0]]);
  let release;
  const delayed=new Promise(resolve=>{release=resolve});
  const batch=verify.finishBatch(1,[large,page(tools)],async(first,index)=>{
    if(index) await delayed;
    return (await verify.walkCatalogs([first],()=>assert.fail()))[0];
  },async({index})=>events.push(index),group=>verify.validateCatalog(group));
  const rejected=assert.rejects(batch,/Duplicate/);
  await new Promise(resolve=>setImmediate(resolve));
  const early=events.slice();
  release();
  await rejected;
  assert.deepEqual(early,[0]);
  assert.deepEqual(events,[0,1]);
});

test('continuation still rejects repeated cursors and the 129th page before validation',async()=>{
  const first=page([{name:'start'}],'a');
  await assert.rejects(verify.walkCatalogs([first],()=>page([{name:'next'}],'a')),/cursor/);
  let calls=1;
  await assert.rejects(verify.walkCatalogs([first],()=>page([{name:'next'}],String(++calls))),/cursor/);
  assert.equal(calls,128);
});

test('timely markers cannot excuse final parsing at or past the host deadline',async()=>{
  for(const limit of [15000,60000,240000]) {
    for(const delay of [0,1]){
      let now=5,stopped=0;
      const work=async()=>{
        now+=1;
        await Promise.resolve();
        now+=limit-1+delay;
        return JSON.parse('{"complete":true}');
      };
      await assert.rejects(watchdog(work,limit,()=>stopped++,()=>now),{code:67});
      assert.equal(stopped,1);
    }
  }
});

test('digest preserves each visible record in seeded order at the requested limit',()=>{
  for(const role of ['member','guest','admin']){
    const ids={role,user_id:'u',org_id:'o',owner:'author',space_id:'space',project_id:'project',
      task_id:'t0',assigned:Array.from({length:6},(_,i)=>'t'+i),messages:Array.from({length:5},(_,i)=>'m'+i)};
    for(const limit of [2,5]){
      const request={params:{name:'attention_digest',arguments:{limit}}};
      const messages=ids.messages.slice(0,limit).map(id=>({id,user_id:ids.owner,space_id:ids.space_id}));
      const data={workspace:{user:{id:'u'},org:{id:'o'}},
        assigned_tasks:ids.assigned.slice(0,limit).map((id,i)=>({id,title:'Parcel '+i,task_key:'ORD-'+(i+1)})),
        mentions:messages,unread_messages:messages};
      const check=patch=>verify.validateResult(request,{content:[{type:'text',text:JSON.stringify({...data,...patch})}]},ids);
      assert.ok(check({}));
      for(const key of ['assigned_tasks','mentions','unread_messages']){
        const rows=data[key],last=rows.at(-1);
        for(const replacement of [rows.slice(0,-1),[...rows,last],rows.with(-1,rows[0]),
          rows.with(-1,{...last,id:'some-other-id'}),rows.toReversed()]) assert.equal(check({[key]:replacement}),false,key);
        for(const field of key==='assigned_tasks'?['title','task_key']:['user_id','space_id']){
          assert.equal(check({[key]:rows.with(-1,{...last,[field]:'other'})}),false,field);
        }
      }
    }
  }
});

test('visible parent CPU limits are checked without writing above the worker',async()=>{
  const {workerQuota}=await import('../../../../scripts/headless-bench/worker-quota.mjs');
  const id='1'.repeat(64),group='/system.slice/docker-'+id+'.scope';
  const leaf='/sys/fs/cgroup'+group+'/cpu.max';
  const parent='/sys/fs/cgroup/system.slice/cpu.max';
  const root='/sys/fs/cgroup/cpu.max';
  const files=new Map([[leaf,'14000 200000'],[parent,'max 100000'],[root,'100000 100000']]);
  const writes=[];
  const check=workerQuota('small',id,'0::'+group,path=>files.get(path),(path,value)=>{
    writes.push(path);files.set(path,value);
  });
  for(const path of [parent,root]){
    const old=files.get(path);
    files.set(path,'5000 100000');
    assert.throws(check,/parent/i);
    files.set(path,old);
    check();
  }
  assert.deepEqual(writes,[leaf]);
});
