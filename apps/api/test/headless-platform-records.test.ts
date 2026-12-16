import assert from 'node:assert/strict';
import test from 'node:test';
import { RecordRecovery } from '../src/lib/headless-platform-records.js';

test('bounded recovery does not block new calls or require incoming traffic',async()=>{
  const timers:{delay:number;run:()=>Promise<void>}[]=[];
  const saved:string[]=[];
  let offline=true;
  const queue=new RecordRecovery<string>(async row=>{
    if(offline)throw Error('offline');
    saved.push(row);
  },(run,delay)=>timers.push({run,delay}),2);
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
