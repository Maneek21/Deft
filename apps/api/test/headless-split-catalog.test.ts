import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { REMOTE_MCP_READ_SCOPES, REMOTE_MCP_WRITE_SCOPES, REMOTE_MCP_SCOPES } from '../src/lib/oauth-mcp.js';

const broad = [...REMOTE_MCP_READ_SCOPES, ...REMOTE_MCP_WRITE_SCOPES];
const profiles = {
  member: broad,
  admin: broad,
  guest: [...REMOTE_MCP_READ_SCOPES],
  tasks: ['read:tasks', 'write:tasks'],
  employee: [...REMOTE_MCP_SCOPES],
  apps: [...REMOTE_MCP_SCOPES],
  private: ['read:workspace', 'read:app-private-resources'],
};
// Ordered inventory from the original seven profile fixtures. Admin and member
// previously shared the same names. Spell out only the reviewed changes below.
const original:Record<string,string[]> = {
  member: `
    activity_query agent_employee_get agent_employee_list agent_employee_update_state approval_approve approval_get
    approval_list approval_reject attention_acknowledge attention_digest attention_get attention_list
    attention_resolve attention_snooze calendar_availability calendar_event_cancel calendar_event_create calendar_event_update
    calendar_get calendar_list comment_on_task document_comment document_create document_edit
    document_get document_search drive_list events_query fetch inbox_get
    inbox_list inbox_mark_all_read inbox_mark_read list_my_tasks member_get member_list
    memory_list memory_recall memory_write message_post messages_recent messages_search
    module_list module_record_archive module_record_bulk_create module_record_create module_record_get module_record_incoming
    module_record_latest_related module_record_query module_record_search module_record_task_link module_record_task_links module_record_task_unlink
    module_record_update module_schema_get native_mentions_publish native_mentions_search note_archive note_create
    note_get note_list note_update platform_context project_archive project_create
    project_get project_list project_progress project_update resolve_member resolve_project
    resolve_space resolve_targets search send_message sheet_read_range sheet_write_cells
    space_get space_list task_bulk_update task_create task_get task_query
    task_saved_view_create task_saved_view_get task_saved_view_list task_transition task_update team_context
    team_get team_list team_workload thread_fetch wiki_search wiki_upsert
    workspace_capabilities
  `.trim().split(/\s+/),
  guest: `
    activity_query agent_employee_get agent_employee_list approval_get approval_list attention_digest
    attention_get attention_list calendar_availability calendar_get calendar_list document_get
    document_search drive_list events_query fetch inbox_get inbox_list
    list_my_tasks member_get member_list memory_list memory_recall messages_recent
    messages_search module_list module_record_get module_record_incoming module_record_latest_related module_record_query
    module_record_search module_record_task_links module_schema_get native_mentions_search note_get note_list
    platform_context project_get project_list project_progress resolve_member resolve_project
    resolve_space resolve_targets search sheet_read_range space_get space_list
    task_get task_query task_saved_view_get task_saved_view_list team_context team_get
    team_list team_workload thread_fetch wiki_search workspace_capabilities
  `.trim().split(/\s+/),
  tasks: `
    comment_on_task fetch list_my_tasks native_mentions_publish project_progress search
    task_bulk_update task_create task_get task_query task_saved_view_create task_saved_view_get
    task_saved_view_list task_transition task_update team_workload
  `.trim().split(/\s+/),
  employee: `
    app_action_batch_cancel app_action_batch_get app_action_batch_propose app_binding_invoke app_run_get app_runtime_action_get
    app_runtime_action_list attachment_list attachment_read capability_get capability_list delegation_self_report
    document_comment document_create document_edit document_get document_search document_send
    drive_list events_query fetch_unread member_list memory_list memory_recall
    memory_update memory_write mention_attention_acknowledge mention_attention_list message_post messages_search
    module_list module_record_archive module_record_bulk_create module_record_create module_record_get module_record_incoming
    module_record_latest_related module_record_query module_record_search module_record_task_link module_record_task_links module_record_task_unlink
    module_record_update module_schema_get native_mentions_resolve native_mentions_search ping_alive platform_context
    poll_pending_work project_progress record_action_attempt record_conversation_turn record_decision record_outcome
    record_progress record_reasoning_step request_human_approval send_message sheet_read_range sheet_write_cells
    space_memory_get space_memory_set task_create task_detail task_query task_update
    team_context team_get team_list team_workload thread_fetch wiki_create
    wiki_search wiki_update work_item_close workspace_plan_import
  `.trim().split(/\s+/),
  apps: `
    activity_query agent_employee_get agent_employee_list agent_employee_update_state app_action_batch_cancel app_action_batch_get
    app_action_batch_propose app_binding_invoke app_run_get app_runtime_action_get app_runtime_action_list approval_approve
    approval_get approval_list approval_reject attention_acknowledge attention_digest attention_get
    attention_list attention_resolve attention_snooze calendar_availability calendar_event_cancel calendar_event_create
    calendar_event_update calendar_get calendar_list capability_get capability_list comment_on_task
    document_comment document_create document_edit document_get document_search drive_list
    events_query fetch inbox_get inbox_list inbox_mark_all_read inbox_mark_read
    list_my_tasks member_get member_list memory_list memory_recall memory_write
    message_post messages_recent messages_search module_list module_record_archive module_record_bulk_create
    module_record_create module_record_get module_record_incoming module_record_latest_related module_record_query module_record_search
    module_record_task_link module_record_task_links module_record_task_unlink module_record_update module_schema_get native_mentions_publish
    native_mentions_search note_archive note_create note_get note_list note_update
    platform_context project_archive project_create project_get project_list project_progress
    project_update resolve_member resolve_project resolve_space resolve_targets search
    send_message sheet_read_range sheet_write_cells space_get space_list task_bulk_update
    task_create task_get task_query task_saved_view_create task_saved_view_get task_saved_view_list
    task_transition task_update team_context team_get team_list team_workload
    thread_fetch wiki_search wiki_upsert workspace_capabilities
  `.trim().split(/\s+/),
  private: `
    activity_query agent_employee_get agent_employee_list app_private_resource_cite app_private_resource_read app_private_resource_search
    approval_get approval_list attention_digest attention_get attention_list document_get
    document_search drive_list fetch inbox_get inbox_list member_get
    member_list native_mentions_search note_get note_list platform_context project_get
    project_list resolve_member resolve_project resolve_targets search sheet_read_range
    team_context team_get team_list workspace_capabilities
  `.trim().split(/\s+/),
};
function expectedNames(profile:string) {
  const names=original[profile==='admin'?'member':profile]!.filter(name=>
    name!=='agent_employee_update_state'||!['member','apps'].includes(profile));
  if(!['employee','tasks'].includes(profile)) names.push('tool_describe');
  return names.sort();
}
function fingerprint(text: string) {
  return [Buffer.byteLength(text), createHash('sha256').update(text).digest('hex')];
}

// Keep the HTTP handler, schema transforms, sorting and serialization real.
// Supply only fixture identities, private availability and in-memory event sinks.
test('personal and employee catalogs retain their wire order and capabilities', async t => {
  const accounting = () => ({records:new Map<string,Record<string,unknown>>(), attempts:[] as Record<string,unknown>[]});
  const originalProfiles = accounting();
  const paginated = accounting();
  let active = originalProfiles;
  let discoveryReads=0;
  const sink={
    save(entry:any){
      const {records,attempts}=active;
      attempts.push(structuredClone(entry));
      if(!records.has(entry.id)){
        records.set(entry.id,structuredClone(entry));
        throw Error('lost insert acknowledgement');
      }
      assert.deepEqual(entry,records.get(entry.id));
    },
    db:{
      select:()=>({from:()=>({where:async()=>[{id:'fixture-private',user_id:'user',org_id:'org',app_run_authorization_version:1}]})}),
      execute:async()=>{discoveryReads++;return {rows:[]};},
    },
  };
  Object.assign(globalThis,{splitSink:sink});
  t.after(()=>{Reflect.deleteProperty(globalThis,'splitSink');});
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const route = context.parentURL?.endsWith('/routes/mcp-server-v1.ts');
      const privateTools = context.parentURL?.endsWith('/lib/app-private-mcp-dispatch.ts');
      let fixture = '';
      if (route && specifier === '../lib/mcp-token.js') {
        fixture = 'export const resolveMcpPrincipal = async () => globalThis.catalogPrincipal;';
      } else if (route && specifier === '../lib/db.js') {
        fixture = `export const db = {insert:()=>({values:entry=>({onConflictDoNothing:async()=>{
          globalThis.splitSink.save(entry);
        }})}), execute:async()=>({rows:[]})};`;
      } else if(context.parentURL?.endsWith('/app-installed-tool-discovery.ts') && specifier==='./db.js'){
        fixture='export const db=globalThis.splitSink.db;';
      } else if (privateTools && specifier === './mcp-token.js') {
        const source=new URL('./mcp-token.ts',context.parentURL).href;
        fixture = 'import {firstClassMcpAuthentication as realStamp} from '+JSON.stringify(source)+
          ';export const firstClassMcpAuthentication = principal => principal.kind==="human" ? principal : realStamp(principal);';
      } else if (privateTools && specifier === './app-private-mcp-authority.js') {
        fixture = 'export const privateMcpEnabled = () => true;';
      }
      if (!fixture) return nextResolve(specifier, context);
      const real = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href;
      const source = 'export * from ' + JSON.stringify(real) + ';' + fixture;
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
    },
  });
  t.after(() => { hooks.deregister(); Reflect.deleteProperty(globalThis, 'catalogPrincipal'); });
  const { mcpServerV1Routes } = await import('../src/routes/mcp-server-v1.js');
  const human = await import('../src/lib/mcp-tools/human.js');
  const { toolSchemas } = await import('../src/lib/mcp-tools/index.js');
  const employee = JSON.stringify(toolSchemas);
  const snapshot: Record<string, unknown> = {};
  // All Apps scopes plus the admin-only agent control cross the real page
  // boundary. This separate OAuth caller exercises the personal cursor binding.
  for (const [name, scopes] of Object.entries({...profiles,pagedPersonal:profiles.apps})) {
    const extra = name === 'pagedPersonal';
    active = extra ? paginated : originalProfiles;
    const {records} = active;
    const principal = {
      org_id: 'org', user_id: 'user', token_id: 'fixture-'+name, scopes,
      ...(!['employee','private'].includes(name)?{client_id:'client-'+name,grant_id:'grant-'+name}:{}),
      role: extra ? 'admin' : name === 'admin' || name === 'guest' ? name : 'member',
      kind: name === 'employee' ? 'agent' : name === 'private' ? 'human' : 'oauth',
      gateway_employees: [{ employee_id: 'employee', slug:'helper', unhealthy:false, trust_level:'standard', disabled_tools: [] }],
    };
    Object.assign(globalThis, { catalogPrincipal: principal });
    async function rpc(method: string, params = {}) {
      const start = performance.now();
      const response = await mcpServerV1Routes.request('/', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const text = await response.text();
      const elapsed = performance.now() - start;
      assert.equal(response.status, 200, name + ' ' + method);
      assert.ok(JSON.parse(text).result);
      t.diagnostic(JSON.stringify({ name, method, bytes: Buffer.byteLength(text), ms: elapsed }));
      return text;
    }
    const collected: {name:string}[]=[];
    const pages:unknown[]=[];
    const cursors=new Set<string>();
    let cursor:string|undefined;
    do {
      const wire=await rpc('tools/list',cursor?{cursor}:{});
      assert.ok(Buffer.byteLength(wire)<=65536);
      if (name === 'apps') assert.equal(Buffer.byteLength(wire),64431);
      const page=JSON.parse(wire);
      assert.ok(Array.isArray(page.result.tools)&&page.result.tools.length);
      collected.push(...page.result.tools);
      cursor=page.result.nextCursor;
      let raw=wire;
      if(cursor!==undefined){
        assert.ok(typeof cursor==='string' && cursor.length>0 && cursor.length<=2048 && !cursors.has(cursor));
        cursors.add(cursor);
        // Only the random ciphertext changes. Keep all other bytes including whitespace.
        assert.equal(cursor.length,name==='employee'?72:76);
        const quoted=JSON.stringify(cursor);
        assert.equal(wire.split(quoted).length,2);
        raw=wire.replace(quoted,'"<authenticated>"');
        const reject=async(value:string,patch:Record<string,unknown>,expired=false)=>{
          const before=records.size;
          const clock=Date.now;
          if(expired)Date.now=()=>clock()+7*86400000;
          Object.assign(globalThis,{catalogPrincipal:{...principal,...patch}});
          try{
            const response=await mcpServerV1Routes.request('/',{method:'POST',
              headers:{'content-type':'application/json',authorization:'Bearer fixture'},
              body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{cursor:value}})});
            assert.equal(response.status,200);
            const answer=await response.json() as any;
            assert.equal(answer.error?.code,-32602);
            assert.equal(answer.error.message,'Catalog changed or cursor invalid. Restart tools/list.');
            assert.equal(answer.result,undefined);
            assert.equal(records.size,before+1);
            assert.equal(([...records.values()].at(-1)!.metadata as any).outcome,'refused');
          }finally{Date.now=clock;Object.assign(globalThis,{catalogPrincipal:principal});}
        };
        await reject((cursor[0]==='a'?'b':'a')+cursor.slice(1),{});
        for(const offset of [12,-1]){
          const bytes=Buffer.from(cursor,'base64url');
          const i=offset<0?bytes.length+offset:offset;
          bytes[i]=bytes[i]!^1;
          await reject(bytes.toString('base64url'),{});
        }
        await reject(cursor,{org_id:'other'});
        if(name==='employee')await reject(cursor,{gateway_employees:[{...principal.gateway_employees[0],employee_id:'other'}]});
        else {
          await reject(cursor,{user_id:'other'});
          await reject(cursor,{client_id:'other'});
        }
        await reject(cursor,{},true);
        await reject(cursor,name==='employee'?{token_id:'other'}:{grant_id:'other'});
        await reject(cursor,name==='employee'?{gateway_employees:[{...principal.gateway_employees[0],disabled_tools:['send_message']}]}:{scopes:['read:tasks']});
      }
      pages.push(fingerprint(raw));
      assert.ok(pages.length<=128);
    } while(cursor);
    const list=JSON.stringify({jsonrpc:'2.0',id:1,result:{tools:collected}});
    const names=collected.map(tool=>tool.name);
    assert.equal(new Set(names).size,names.length);
    assert.deepEqual(names.filter(n=>n.startsWith('app_private_')),name==='private'
      ? ['app_private_resource_cite','app_private_resource_read','app_private_resource_search']:[]);
    if (name === 'apps') {
      assert.equal(names.length,106);
      assert.equal(pages.length,1);
      assert.equal(Buffer.byteLength(list),64431);
    }
    if (extra) {
      assert.equal(pages.length,2);
      assert.equal(cursors.size,1);
      assert.equal(names.length,107);
      assert.deepEqual(names,[...expectedNames('apps'),'agent_employee_update_state'].sort());
      assert.deepEqual(names,[...names].sort());
      assert.equal(paginated.records.size,11);
      assert.equal(paginated.attempts.length,22);
      const patches = [{},{},{},{},{org_id:'other'},{user_id:'other'},{client_id:'other'},
        {},{grant_id:'other'},{},{}];
      for (const [index,[id,entry]] of [...paginated.records].entries()) {
        const who = {...principal,...patches[index]};
        const ok = index === 0 || index === 10;
        assert.match(id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
        assert.ok(!originalProfiles.records.has(id));
        assert.deepEqual(paginated.attempts.slice(2*index,2*index+2),[entry,entry]);
        assert.deepEqual(entry,{
          id,org_id:who.org_id,user_id:who.user_id,client_id:who.client_id,event:'mcp_tool_call',
          metadata:{tool_name:'tools/list',idempotency_key:null,idempotency_digest:null,
            success:ok,outcome:ok?'ok':'refused',surface:'jsonrpc',request_id:id,
            principal_kind:'oauth',token_id:null,grant_id:who.grant_id},
        });
      }
      t.diagnostic('Personal continuation passed with two pages, nine cursor refusals and 11 matching retry pairs');
      continue;
    }
    assert.deepEqual(names,expectedNames(name));
    assert.deepEqual(names, [...names].sort());
    assert.equal(names.includes('app_private_resource_read'), name === 'private');
    if(name==='guest')assert.ok(names.includes('tool_describe'));
    if(name==='member')assert.ok(!names.includes('agent_employee_update_state'));
    if(name==='private'){
      assert.equal(discoveryReads,1);
      Object.assign(globalThis,{catalogPrincipal:{...principal,kind:'oauth',client_id:'client',grant_id:'grant'}});
      const oauth=JSON.parse(await rpc('tools/list')).result.tools.map((tool:{name:string})=>tool.name);
      assert.deepEqual(oauth,names.filter(n=>!n.startsWith('app_private_')));
      assert.equal(discoveryReads,1);
      Object.assign(globalThis,{catalogPrincipal:principal});
    }
    if(name==='member'||name==='guest'){
      const description=JSON.parse(await rpc('tools/call',{name:'tool_describe',arguments:{query:'agent_employee_update_state'}})).result;
      assert.deepEqual(description.structuredContent.data.matches,[]);
      assert.deepEqual(JSON.parse(description.content[0].text),description.structuredContent);
      assert.equal(description.content[0].type,'text');
    }
    const capabilities = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    const workspace = names.includes('workspace_capabilities') && name !== 'employee'
      ? await rpc('tools/call', { name: 'workspace_capabilities', arguments: {} }) : null;
    snapshot[name] = [names.length, pages, ...fingerprint(JSON.stringify(names)), ...fingerprint(list), ...fingerprint(JSON.stringify(JSON.parse(capabilities).result.capabilities)),
      ...(workspace ? fingerprint(workspace) : [])];
  }
  const {records,attempts}=originalProfiles;
  assert.equal(records.size,24);
  assert.equal(attempts.length,48);
  const kinds:string[]=[];
  for(const [id,entry] of records){
    assert.match(id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.deepEqual(attempts.filter(value=>value.id===id),[entry,entry]);
    const metadata=entry.metadata as Record<string,unknown>;
    assert.equal(metadata.request_id,id);
    kinds.push(String(entry.tool_name??metadata.tool_name));
  }
  assert.deepEqual(kinds.sort(),[...Array(2).fill('tool_describe'),...Array(17).fill('tools/list'),...Array(5).fill('workspace_capabilities')]);
  const entries=[...records.values()];
  assert.equal(entries.filter(row=>(row.metadata as any).outcome==='refused').length,8);
  assert.equal(entries.filter(row=>row.tool_name==='tools/list'&&row.success===true).length,2);
  assert.equal(entries.filter(row=>(row.metadata as any).outcome==='ok').length,16);
  const outcomes = entries.map(row => {
    const metadata = row.metadata as Record<string,unknown>;
    return String(row.tool_name ?? metadata.tool_name) + '/' + String(metadata.outcome);
  });
  assert.deepEqual(outcomes.sort(), [
    ...Array(2).fill('tool_describe/ok'), ...Array(9).fill('tools/list/ok'),
    ...Array(8).fill('tools/list/refused'), ...Array(5).fill('workspace_capabilities/ok'),
  ]);
  t.diagnostic('Original profiles passed with 24 records, 48 attempts, 16 successes and eight refusals');
  assert.equal(JSON.stringify(toolSchemas), employee);
  const { HUMAN_TOOLS: tools, HUMAN_TOOL_SCOPES, HUMAN_READ_TOOLS, HUMAN_WRITE_TOOLS } = human;
  assert.equal(tools.wiki_search, tools.memory_recall);
  assert.deepEqual(Object.keys(tools).filter(name => name.startsWith('agent_employee_')),
    ['agent_employee_list', 'agent_employee_get', 'agent_employee_update_state']);
  const ctx = { org_id: 'org', user_id: 'user', role: 'member' as const, scopes: [] };
  const responses = [];
  for (const name of ['task_get', 'note_get', 'native_mentions_search', 'calendar_list', 'space_list', 'workspace_capabilities']) {
    const result = await tools[name]!({}, ctx);
    assert.equal(result.isError, true);
    responses.push(result);
  }
  snapshot.legacy = fingerprint(JSON.stringify([Object.keys(human).sort(), Object.keys(tools), HUMAN_TOOL_SCOPES,
    [...HUMAN_READ_TOOLS], [...HUMAN_WRITE_TOOLS], responses, human.buildHumanToolSchemas([]), employee]));
  // Count, normalized page fingerprints, ordered names, full reconstructed
  // response, initialize capabilities and workspace result where applicable.
  assert.deepEqual(snapshot, {
    member: [97,[[55922,"9bcaf828ddcf5380f441b96765c5bb636c8f07185a6b76db1e5f2677db0ac7ce"]],1739,"f1b15dfb6c5e2002870347745db085f3fd15f1d8bf170b13c34dcf84007fb3c1",55922,"9bcaf828ddcf5380f441b96765c5bb636c8f07185a6b76db1e5f2677db0ac7ce",12,"ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019",3278,"8f3342dd191f9224fa3d61ce56e0bdd667a33d28c6d0478e89fc469d0cbcf94a"],
    admin: [98,[[56359,"e5d1511cf3244adb8699ea8e440a9db021d21b9c61bf66595eaeb91292d2c37a"]],1769,"d8e400c98d922bdd4e3612ce741ee1397cd10825cc8b436284a42e0210416486",56359,"e5d1511cf3244adb8699ea8e440a9db021d21b9c61bf66595eaeb91292d2c37a",12,"ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019",3309,"4208b2a54430d2cf61060379288b441e067e37d94a6939d2d5d1ee650cef868b"],
    guest: [60,[[25558,"77eaa315d88da866ad4071b13210b33d5b2afe701245a6e1af3a3bd6e62d14ab"]],1014,"c347eab16b49bb3b63dd13eab56896680c388cd721637c392708f97d021f28d7",25558,"77eaa315d88da866ad4071b13210b33d5b2afe701245a6e1af3a3bd6e62d14ab",12,"ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019",2367,"92d6abcf950ccb311ea0d6cb0a692a1a9ee2be43b0e3d009119e94906def6b21"],
    tasks: [16,[[9574,"579bdac4752f0727b2027c9ca1e43f2035cd64cc4bcdac17dcef0ed1bb0c9d7f"]],272,"fd6e518a5b28d79b37c409e11945c0615b7b663e990fbc54be80ae306ca06294",9574,"579bdac4752f0727b2027c9ca1e43f2035cd64cc4bcdac17dcef0ed1bb0c9d7f",12,"ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019"],
    employee: [76,[[64365,"7dbb3f8ed9b3f50d0a5e1ebb225f0ac54101ec48e95c864f51eea0a69978d441"],[5113,"66b59a5531f4f8fc389cfd3bc07dcc7cf2fd696c725fb202277ae92c3158cd1c"]],1478,"8d48a3b191a06ecf65de18b368c17665f2d26527a3529d4ac970041751d0a677",69402,"e6a0b4cc9fcb4f9b3809ae2b9a2e861a056fdc6bd429788eb3eb3d8efaa4befc",12,"ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019"],
    apps: [106,[[64381,"7dad4baf2eb419e01662dab882c8c430fc0e41bb9d48cfb96b6937db35d585f8"],[311,"480dbc31cfa19d1b6ac54702811d04bd0ead769f4dccd70bdb636448950b53bd"]],1936,"97b2f591697a6abdc2430d832337b21fe70547a022ac1b746c23a5b2152e84d1",64616,"a1e215dcf618f8a98699366e338bc831e2fc750ec70d723bb3d1868c06fb83a8",12,"ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019",3552,"4c99074d36af4ceaf0968197b955bcb02d781bca78a325638d55de59a280da27"],
    private: [35,[[13641,"932ba05860d664047113ee0ef19a48585988ac057ab5dff0b473109f42d794d0"]],592,"33c54bea486e83f288aaa4c46f5f61dd573b2de18ab6c25dfa95517795fa9640",13641,"932ba05860d664047113ee0ef19a48585988ac057ab5dff0b473109f42d794d0",12,"ba8e230d1afc3aa130cb8466ad81050412fa42bbe94eee7a4d564a13bb37a019",1712,"55aaffef56fd3b206692721bce8bb5b3c7ed527d040aa1667b76fb23daee902a"],
    legacy: [132933,"183886e9ba2e16a666c2a6971a3dcfceddfa6d1562e6fb0e36665a7cbea73860"],
  });
});
