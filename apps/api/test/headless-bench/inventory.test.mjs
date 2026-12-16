import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inventory } from '../../../../scripts/headless-bench/inventory.mjs';

test('a freeze proposal needs nine valid profiles from one pair of commits', () => {
  const samples = ['member/0','guest/10','admin/50'].flatMap(item =>
    ['quick','small','large'].map(mode => {
      const [role,apps] = item.split('/');
      const fixture = [role,mode,apps+'apps'].join('/');
      return { complete:true, fixture, base:'a'.repeat(40),head:'b'.repeat(40),schema:'c'.repeat(64),run:'1',attempt:'1',gates:'d'.repeat(40),owner:'bench',
        candidates:[{ key:fixture+'/legacy/tools/list/catalog/1/1/0/0/tokens', value:21000,limit:18000,owner:'platform' }] };
    }));
  assert.equal(inventory(samples).length,9);
  const proof='e'.repeat(40);
  const requested=[samples[0].candidates[0].key];
  const green=samples.map((sample,i)=>({...sample,owner:'platform',proof,requested,green:true,
    removed:i?[]:[{...sample.candidates[0],head:15000,sha:sample.head}]}));
  assert.equal(inventory(green).length,9);
  for (const patch of [{green:false},{proof:'f'.repeat(40)},{requested:[]},{removed:[]},
      {removed:[{...green[0].removed[0],sha:green[0].base}]}]) {
    assert.throws(()=>inventory([{...green[0],...patch},...green.slice(1)]));
  }
  const {base,head,gates,run,attempt,owner} = samples[0];
  const context={base,head,gates,run,attempt,owner};
  for (const patch of [{attempt:'2'},{head:'e'.repeat(40)},{owner:'tasks'}]) {
    assert.throws(()=>inventory(samples,{...context,...patch}),/Wrong run/);
  }
  for (const mode of ['quick','small','large']) {
    assert.throws(()=>inventory(samples.filter(sample=>!sample.fixture.includes('/'+mode+'/'))));
  }
  assert.throws(()=>inventory([]));
  assert.throws(()=>inventory(samples.map(sample=>({...sample,complete:false}))));
  assert.throws(()=>inventory(samples.map(sample=>({...sample,candidates:null}))));

  for (const override of [{head:'other'}, {run:'2'}, {attempt:'2'}, {gates:'e'.repeat(40)}, {owner:'final'}, {fixture:samples[2].fixture}, {candidates:[{key:'other'}]}]) {
    assert.throws(() => inventory([{...samples[0], ...override},...samples.slice(1)]));
  }
  assert.throws(() => inventory(samples.slice(1)));
});
