import test from 'node:test';
import assert from 'node:assert/strict';
import * as selection from '../../../../scripts/headless-bench/selection.mjs';
import * as verify from '../../../../scripts/headless-bench/verify.mjs';
import { compare, metricRows } from '../../../../scripts/headless-bench/pair.mjs';

test('proof names do not establish ownership, revision pins or ancestry',()=>{
  const a='a'.repeat(40),b='b'.repeat(40),c='c'.repeat(40);
  const proof={owner:'auth',base:a,subject:b};
  const refs=new Map([['headless/auth',b],['measure/170-ready-27-29',a]]);
  const check=(patch,ancestor=true)=>selection.verifyProof({...proof,...patch},ref=>refs.get(ref),
    (base,head)=>ancestor && base===a && head===b);
  check({});
  for (const patch of [{owner:'tasks'},{base:c},{subject:c},{base:b},{subject:a}]) assert.throws(()=>check(patch));
  assert.throws(()=>check({},false));
});

test('module response has exactly the web record and no conflicting output',()=>{
  const web={id:'one',resource_id:'module_record:one',revision:1,data:{name:'Sample vendor'}};
  const item={type:'text',text:JSON.stringify(web)};
  const check=patch=>verify.moduleRead({jsonrpc:'2.0',id:1,result:{content:[item],isError:false,...patch}},web);
  check({});
  check({structuredContent:web});
  for (const patch of [{content:[item,item]},{structuredContent:{...web,revision:2}},
      {extra:'hidden'},{isError:true},{content:[{...item,text:JSON.stringify({...web,revision:2})}]}]) {
    assert.throws(()=>check(patch));
  }
});

test('catalog transport totals and smaller pages cannot silently grow',()=>{
  const proof = sizes=>{
    const pages=sizes.map(bytes=>({bytes,tokens:bytes,oauthReads:1}));
    const total=sizes.reduce((a,b)=>a+b,0);
    const row={profile:'read',stage:'warm',concurrency:1,name:'tools/list',pages,
      bytes:total,tokens:total,logicalBytes:150,logicalTokens:150,maxBytes:500,maxTokens:500,
      reads:3,statements:4,taskReads:0,oauthReads:3,authWrites:1};
    return {fixture:'f',schema:'s',invalid:[],metrics:metricRows('f',[row],[])};
  };
  const run=sizes=>compare(proof([100,50,40]),proof(sizes),[],[],'bench').failures;
  assert.deepEqual(run([100,49,39]),[]);
  assert.ok(run([100,51,39]).some(f=>f.includes('pageBytes')));
  assert.ok(run([100,51,39]).some(f=>f.includes('pageTokens')));
  for (const key of ['wireBytes','wireTokens']) assert.ok(run([100,50,42]).some(f=>f.includes(key)));
});


test('the host owns request identity and rejects injected or impossible observations',async()=>{
  const { observeBatch }=await import('../../../../scripts/headless-bench/driver.mjs');
  const page={wire:'{}',ms:3,status:200,authCalls:1,timedOut:false};
  const check=(pages,elapsed=7)=>observeBatch({pages,comparisons:{prefix:0,gateway:1}},2,elapsed);
  assert.equal(check([[page],[page]]).elapsed,7);
  for (const pages of [[],[[page]],[[page],[]],[[page],[{...page,authCalls:0}]]]) assert.throws(()=>check(pages));
  assert.throws(()=>check([[page],[page]],1));
});

test('historical setup has a separate deadline and a timeout ends any batch',async()=>{
  const driver=await import('../../../../scripts/headless-bench/driver.mjs');
  for (const stage of ['lookupCold','miss']) assert.ok(driver.deadline(stage)>120000);
  for (const stage of ['warm','lookupWarm','warmup']) assert.equal(driver.deadline(stage),15000);
  const page={wire:'',authCalls:1,ms:1,timedOut:true};
  assert.throws(()=>driver.observeBatch({pages:[[page]],comparisons:{gateway:1,prefix:0}},1,2),/Timeout/);
});
test('only unordered cold successes use a population bound',()=>{
  const counters=(stage,gateway)=>metricRows('admin',[{name:'tools/list',stage,profile:'gateway',pages:[],
    batchComparisons:{gateway,prefix:0},population:50}],[]).find(m=>m.key.endsWith(stage==='lookupCold'?'/gatewayComparisonBound':'/gatewayComparisons'));
  assert.equal(counters('lookupCold',42).value,50);
  assert.equal(counters('lookupCold',42).limit,50);
  assert.throws(()=>counters('lookupCold',51));
  assert.equal(counters('lookupWarm',3).value,3);
});
test('write normalization requires a string identifier',()=>{
  const id=['19511a83-34b7-495b-84eb-ad77b902b33a'];
  assert.throws(()=>verify.comparable('task_create',{content:[{text:JSON.stringify({id})}]},1));
});

test('host records quick and round three requests and stops immediately on a full miss timeout',async t=>{
  const driver=await import('../../../../scripts/headless-bench/driver.mjs');
  const {drive}=driver;
  const {EventEmitter}=await import('node:events');
  const {PassThrough}=await import('node:stream');
  const {mkdtempSync,readFileSync,writeFileSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  for(const [timeout,controlled,offset,incomplete,role='guest'] of [[false,true,false,false,'unready'],[false,false,true],[true,false],[false,false,false,true],[false,false],[false,true],[false,true,false,false,'member']]) {
    const dir=mkdtempSync(join(tmpdir(),'bench-host-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    writeFileSync(join(dir,'fixture.json'),JSON.stringify({day:1}));
    const ops=[],created=[];
    let calls=0,setup=0,resets=0;
    const launch=()=>{
      const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()});
      const send=data=>child.stdout.write('@bench '+JSON.stringify(data)+'\n');
      if (controlled) send({waiting:true});
      if (controlled) send({cpu:{version:2,quota:12500,period:200000}});
      send({ready:role!=='unready'});
      const probes=['hidden','write','module','privateCatalog','privateRead','other'];
      const frames=probes.flatMap(probe=>['start','end'].map(edge=>({probe,edge})));
      function permission(id) {
        if (frames.length) {
          const frame=frames.shift();
          if (frame.edge==='end') calls++;
          send({id,...frame});
        } else send({id,checks:{},probes:incomplete?[]:probes.map(probe=>probe==='privateCatalog'
          ? {probe,pages:[{statements:1,reads:1}]} : {probe,statements:1,reads:1})});
      }
      child.stdin.on('data',line=>{
        if (String(line).trim()==='ready') return;
        const {id,op,profile,requests,deadline,prepare,reset}=JSON.parse(line);
        if (!op) return permission(id);
        if (reset) resets++;
        if (prepare) {
          assert.ok(reset && ['legacy','contributed','unrelated'].includes(profile));
          setup++;
        }
        ops.push(profile??op);
        if(op==='finish'){
          send({id,complete:true});
          child.stdout.end();
          child.emit('close',0);
        } else if(op==='permissions'){
          permission(id);
        } else {
          if(profile==='gatewayMiss') assert.equal(deadline,240000);
          const pages=[];
          for (const [index,request] of requests.entries()) {
            calls++;
            if (offset && request.params.name==='task_get') calls++;
            if (offset && profile==='group') calls--;
            let wire='{}';
            if (request.params.name==='task_create') {
              const receipt={id:'task',number:1};
              created.push({...receipt,title:request.params.arguments.title,valid:true});
              wire=JSON.stringify({result:{content:[{text:JSON.stringify(receipt)}]}});
            }
            send({id,index});
            pages.push([{wire,statements:1,reads:1,authCalls:1,ms:0.001,timedOut:timeout && profile==='gatewayMiss'}]);
          }
          send({id,pages,comparisons:{prefix:0,gateway:0}});
        }
      });
      return child;
    };
    const run=()=>drive(controlled?[dir,'small',role,'3']:[dir,'quick','member','1'],launch,()=>({
      calls:calls+setup,reads:calls,hidden:'same',created:created.slice(),total:created.length,counter:created.length}),()=>()=>{});
    if(role==='unready') {
      await assert.rejects(run(),/Missing worker/);
      assert.equal(driver.exitStatus,64);
    } else if(incomplete) {
      await assert.rejects(run(),/Incomplete permissions/);
      assert.equal(driver.exitStatus,68);
    } else if(offset) {
      await assert.rejects(run(),/Database evidence mismatch/);
    } else if(timeout) {
      await assert.rejects(run(),/Timeout/);
      assert.equal(ops.at(-1),'gatewayMiss');
    } else {
      await run();
      const rows=readFileSync(join(dir,'samples.ndjson'),'utf8').trim().split('\n').map(JSON.parse);
      if (controlled) {
        const {verifySeries}=await import('../../../../scripts/headless-bench/database.mjs');
        const samples=rows.filter(r=>r.request);
        const probes=rows.filter(r=>r.probe).map(p=>p.pages?p.pages.reduce((v,page)=>({
          probe:p.probe,statements:v.statements+page.statements,reads:v.reads+page.reads}),{statements:0,reads:0}):p);
        verifySeries(rows.find(r=>r.database).database,samples.map(r=>({...r,...r.pages[0]})),probes);
        assert.ok(samples.filter(r=>r.stage==='warm').every(r=>r.primeMs>0 && r.primeMs<=r.blockElapsedMs));
        const series=role==='guest'?9:11;
        assert.equal(setup,(series-2)*4+1);
        assert.equal(resets,setup+6);
        assert.equal(samples.filter(r=>r.stage==='blockPrime').length,setup-1);
        assert.equal(samples.filter(r=>r.stage==='reprime').length,6);
        assert.equal(rows.filter(r=>r.stage==='warm').length,series*400);
        assert.ok(rows.filter(r=>r.stage==='warm').every(r=>r.blockElapsedMs>0 && r.blockElapsedMs<300000));
        assert.equal(rows.find(r=>r.probe==='write').round,3);
        assert.equal(ops.includes('read'),false);
        assert.equal(ops[ops.indexOf('permissions')-1],'legacy');
      } else assert.equal(rows.filter(r=>r.request).length,22);
      assert.equal(rows.at(-1).complete,true);
      assert.equal(rows.at(-1).writes,controlled?(role==='guest'?0:1203):1);
    }
  }
});
