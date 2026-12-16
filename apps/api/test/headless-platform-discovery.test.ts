import { appDataDenied } from '../src/lib/app-data-authority.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogDeclarations, checkAccounts, uniqueInstalledTools } from '../src/lib/app-installed-tool-discovery.js';

test('bounded account checks share only identical operation authority within one list', async () => {
  const accounts = Array.from({length:50}, (_,i) => ({ installation_id:'i'+i, account_ref:'a', store_key:'s', operation:'read' }));
  const inputs = [...accounts, {...accounts[0]!}, {...accounts[0]!,operation:'write'}, {...accounts[0]!,account_ref:'b'}];
  let live = 0, peak = 0, count = 0;
  const check = async (row:typeof inputs[number]) => {
    peak = Math.max(peak, ++live);
    count++;
    await new Promise(resolve => setImmediate(resolve));
    live--;
    if (row.account_ref === 'b') return undefined;
    return row.installation_id+row.operation;
  };
  await assert.rejects(checkAccounts(inputs,async row=>{
    if(row.account_ref==='b')throw Error('unavailable');
    return row.installation_id;
  }));
  await assert.rejects(checkAccounts(inputs,async row=>{
    if(row.account_ref==='b')throw appDataDenied();
    return row.installation_id;
  }));
  const result = await checkAccounts(inputs,check);
  assert.equal(count,52);
  assert.equal(peak,3);
  assert.equal(result[50],result[0]);
  assert.equal(result[51],'i0write');
  assert.equal(result[52],undefined);
  await checkAccounts(inputs,check);
  assert.equal(count,104);
});

test('immutable declarations never supply authority or retain edits across requests', async t => {
  const tool = { key:'customer_read',description:'Read a granted record',operation:'read',mode:'data',
    store_key:'records',resource_key:'customers',runtime_requirement_key:'provider',
    input_schema:{type:'object',additionalProperties:false,properties:{account:{type:'string'}}},
    account_input_key:'account',data_operations:['record_read'],input_pins:[],visibility:'delegated_tools' };
  const [declaration]=catalogDeclarations('single',[tool],[tool]);
  const first={installation_id:'one',account_ref:'a',declaration:declaration!};
  assert.deepEqual(uniqueInstalledTools([first,{...first,account_ref:'b'}]),[{installation_id:first.installation_id,declaration:first.declaration}]);
  assert.deepEqual(uniqueInstalledTools([first,first]),[]);
  const plain={...first,declaration:{...first.declaration,account_input_key:undefined}};
  const pair=[plain,{...plain,account_ref:'b'}];
  assert.deepEqual(uniqueInstalledTools(pair),[]);
  assert.deepEqual(uniqueInstalledTools(pair,[],'defty'),[{installation_id:'one',declaration:plain.declaration}]);
  assert.deepEqual(uniqueInstalledTools(pair,[plain.declaration.key],'defty'),[]);
  for (const count of [0,10,50]) for (const concurrent of [1,4]) {
    const rows = Array.from({ length:count }, (_,i) => ({installation_id:'i'+i,account_ref:'a',store_key:'s',operation:'read'}));
    for (const phase of ['cold','warm','invalidation']) {
      let checks = 0;
      await Promise.all(Array.from({length:concurrent}, async () => {
        const result = await checkAccounts(rows, async target => {
          const revision = [count,concurrent,target,phase === 'invalidation' ? 2 : 1];
          const cached = catalogDeclarations(revision,[tool],[tool]);
          assert.equal(cached[0]?.key,tool.key);
          cached[0]!.description = 'edited';
          assert.equal(catalogDeclarations(revision,[tool],[tool])[0]?.description,tool.description);
          assert.deepEqual(catalogDeclarations(revision,[tool],[]),[]);
          checks++;
          return phase === 'invalidation' ? undefined : target;
        });
        assert.equal(result.filter(Boolean).length,phase === 'invalidation' ? 0 : count);
      }));
      assert.equal(checks,count * concurrent);
      t.diagnostic(JSON.stringify({count,concurrent,phase,checks}));
    }
  }
});
