import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage, sealPage, taskPage, verifyPreview, signPreview, catalogPage } from '../src/lib/headless-platform-pages.js';

const actor = { org_id:'o', user_id:'u', kind:'oauth' as const, grant_id:'g', client_id:'c', token_id:'a',
  scopes:['read:workspace','read:tasks'], role:'guest' as const };

test('pages survive refresh and reject changed authority, query, source and expiration', () => {
  const binding = ['tasks', 'query', 'source'];
  const cursor = sealPage(actor, binding, { id:'item' }, 0);
  assert.deepEqual(openPage({ ...actor, token_id:'b', scopes:[...actor.scopes].reverse() }, binding, cursor, 100), { id:'item' });
  for (const patch of [{ org_id:'x' }, { user_id:'x' }, { role:'member' as const }, { grant_id:'x' }, { client_id:'x' }, { scopes:[] }]) {
    assert.throws(() => openPage({ ...actor, ...patch }, binding, cursor, 1));
  }
  for (const change of [['tasks','other','source'],['tasks','query','new']]) assert.throws(() => openPage(actor, change, cursor, 1));
  assert.throws(() => openPage(actor, binding, cursor + 'x', 1));
  assert.throws(() => openPage(actor, binding, cursor, 7*86400000));
  const manifest = [{ id:'one', version:1 }];
  const plan = signPreview(actor, 'archive', manifest, 0);
  assert.equal(verifyPreview(actor, 'archive', manifest, plan, false, 1), false);
  assert.equal(verifyPreview(actor, 'archive', manifest, plan, true, 1), true);
  assert.equal(verifyPreview(actor, 'archive', [], plan, true, 1), false);
  assert.equal(verifyPreview(actor, 'archive', manifest, plan, true, 600000), false);
});

test('exact keyset, one reconciliation pass and complete version-bound Unicode body', async () => {
  const body = '🙂abc'.repeat(400);
  const adapter = {
    async boundedAssignedTaskPage(_args: unknown, _ctx: unknown, after?: {id:string}) {
      return after ? { items:[{ id:'b', updated_at:'v' }] } : { items:[{ id:'c', updated_at:'v', description_truncated:true }], next:{id:'c', updated_at:'v'} };
    },
    async taskBodyPage(_ctx: unknown, _id: string, _field: string, after?: {offset:number;version:string}) {
      if (after) assert.equal(after.version, 'v');
      const offset = after?.offset ?? 0;
      return { text:Array.from(body).slice(offset,offset+512).join(''),
        next:offset+512<1600 ? { offset:offset+512, version:'v' } : undefined };
    },
  };
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await taskPage(actor, {cursor}, adapter);
    assert.equal(page.page.truncated,page.items[0]?.id==='c');
    seen.push(...page.items.map(row => String(row.id)));
    cursor = page.page.next_cursor ?? undefined;
  } while (cursor && seen.length < 8);
  assert.deepEqual(seen, ['c','b','c','b']);
  let text = '';
  do {
    const page = await taskPage(actor, {cursor, task_id:'c', field:'description'}, adapter);
    assert.equal(page.page.truncated,!!page.page.next_cursor);
    text += page.items[0]!.text;
    cursor = page.page.next_cursor ?? undefined;
  } while (cursor && text.length <= body.length);
  assert.equal(text, body);
});

test('catalog pages are complete and reject mid-page catalog changes', () => {
  const tools = Array.from({length:40}, (_,i) => ({name:'tool_'+i,description:'a'.repeat(1000)}));
  const first = catalogPage(actor, tools);
  assert.ok(first.nextCursor);
  assert.throws(() => catalogPage(actor, tools.slice(1), first.nextCursor));
  const second = catalogPage(actor, tools, first.nextCursor);
  assert.deepEqual([...first.tools,...second.tools], tools);
  assert.ok(!second.nextCursor);
});

test('legacy employee pages stay bound to the exact authenticated employee and policy',()=>{
  const employee={employee_id:'employee',slug:'bot',trust_level:'standard' as const,disabled_tools:[],unhealthy:false,unhealthy_reason:null};
  const legacy={org_id:'o',kind:'agent' as const,scopes:[],gateway_employees:[employee]};
  const cursor=sealPage(legacy,'tools','after');
  assert.equal(openPage(legacy,'tools',cursor),'after');
  assert.throws(()=>openPage({...legacy,token_id:'employee'},'tools',cursor));
  for(const change of [{employee_id:'other'},{unhealthy:true},{disabled_tools:['send_message']}]){
    assert.throws(()=>openPage({...legacy,gateway_employees:[{...employee,...change}]},'tools',cursor));
  }
});
