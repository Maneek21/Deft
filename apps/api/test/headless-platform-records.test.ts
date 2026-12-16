import assert from 'node:assert/strict';
import test from 'node:test';
import { RecordRecovery } from '../src/lib/headless-platform-records.js';

test('live writes stay bounded and owned past retry expiry across queues',async()=>{
  let now=0,started=0;
  const jobs:Array<()=>Promise<void>>=[];
  const releases:Array<()=>void>=[];
  const queues=Array.from({length:3},()=>new RecordRecovery<number>(async()=>{
    started++;
    await new Promise<void>(resolve=>releases.push(resolve));
  },run=>jobs.push(run),32,()=>now,5));
  await Promise.all(Array.from({length:30},(_,i)=>queues[i%3]!.write(i)));
  const peak=started;
  now=3600000;
  for(const job of jobs.splice(0))await job();
  await queues[0]!.write(31);
  const after=started;
  for(const release of releases)release();
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(peak<=8);
  assert.equal(after,peak);
});

test('expired poison and permanently busy records release saturated capacity',async()=>{
  let now=0;
  const jobs:Array<()=>Promise<void>>=[];
  let busy=0,release!:()=>void;
  const barrier=new Promise<void>(resolve=>{release=resolve;});
  const q=new RecordRecovery<string>(async value=>{
    if(value==='busy'){busy++;await barrier;return;}
    throw Error('offline');
  },job=>jobs.push(job),2,()=>now,5);
  assert.ok(await q.write('busy'));
  assert.ok(await q.write('poison'));
  assert.equal(await q.write('full'),false);
  now=3600000;
  await jobs.shift()!();
  assert.ok(await q.write('new'));
  assert.equal(busy,1);
  release();
  await new Promise(resolve=>setImmediate(resolve));
});

test('bounded recovery does not block new calls or require incoming traffic',async()=>{
  const timers:{delay:number;run:()=>Promise<void>}[]=[];
  const saved:string[]=[];
  let offline=true;
  const queue=new RecordRecovery<string>(async row=>{
    if(offline)throw Error('offline');
    saved.push(row);
  },(run,delay)=>timers.push({run,delay}),2,()=>0);
  assert.equal(await queue.write('one'),true);
  assert.equal(await queue.write('two'),true);
  assert.equal(await queue.write('overflow'),false);
  assert.equal(timers.length,1);
  assert.equal(timers[0]?.delay,1000);
  await timers.shift()!.run();
  assert.equal(timers[0]?.delay,2000);
  offline=false;
  await queue.write('current');
  assert.deepEqual(saved,['current']);
  await timers.shift()!.run();
  assert.deepEqual(saved,['current','one','two']);
  assert.equal(timers.length,0);
  for(let i=0;i<100;i++)await queue.write('throttle',true);
  assert.equal(saved.length,3+8);
  assert.equal(timers.length,1);
});

test('a permanent failure does not impose its backoff on later records',async()=>{
  const timers:{delay:number;run:()=>Promise<void>}[]=[];
  const saved:string[]=[];
  let offline=true;
  const queue=new RecordRecovery<string>(async value=>{
    if(offline||value==='poison')throw Error('offline');
    saved.push(value);
  },(run,delay)=>timers.push({run,delay}),1024,()=>0);
  await queue.write('poison');
  await timers.shift()!.run();
  await queue.write('fresh');
  assert.equal(timers.at(-1)!.delay,1000);
  offline=false;
  await timers.at(-1)!.run();
  assert.deepEqual(saved,['fresh']);
});

test('a stalled insert cannot block another record and retries never overlap it',{timeout:2000},async()=>{
  const timers:{run:()=>Promise<void>;cancelled:boolean}[]=[];
  let attempts=0,saved=0,release!:()=>void;
  const hung=new Promise<void>(resolve=>{release=resolve;});
  const queue=new RecordRecovery<string>(async value=>{
    if(value==='hung'){attempts++;await hung;}
    saved++;
  },run=>{
    const timer={run,cancelled:false};timers.push(timer);
    return ()=>{timer.cancelled=true;};
  },8,()=>0,20);
  await queue.write('hung');
  assert.equal(attempts,1);
  await timers.shift()!.run();
  await queue.write('other');
  assert.equal(attempts,1);
  assert.equal(saved,1);
  release();
  await timers.shift()!.run();
  assert.equal(saved,2);
  assert.equal(attempts,1);
});

test('superseded backoff timers are cancelled',async()=>{
  let cancelled=0;
  const timers:(()=>Promise<void>)[]=[];
  const queue=new RecordRecovery<string>(async()=>{throw Error('offline');},run=>{
    timers.push(run);return ()=>{cancelled++;};
  },4,()=>0);
  await queue.write('one');
  await timers.shift()!();
  await queue.write('two');
  assert.equal(cancelled,1);
});
