import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import test, { before, after } from 'node:test';
import pg from 'pg';
import { sql, and, eq } from 'drizzle-orm';
import { wikiPages } from '@deft/db/schema';
import { db, closeDb } from '../src/lib/db.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';
import { visibleWikiPageCondition } from '../src/lib/wiki-visibility.js';
import { nativeSourceAccessSql, nativeDeliveryAccessSql, nativeNotificationAccessSql } from '../src/lib/native-mention-visibility.js';
import type { ToolContext } from '../src/lib/mcp-tools/types.js';

const url = safeTestDatabaseUrl();
const org = uuid(), otherOrg = uuid();
const people = Object.fromEntries(['writer','member','removedSpace','neither','inactive','removedOrg','foreign'].map(n => [n, uuid()]));
const agents = [0,1].map(() => ({ id: uuid(), user: uuid() }));
const rooms: { id: string; type: string; archived: boolean; org: string }[] = [];
const origins = [null, 'manual', 'email_knowledge_auto', 'app_integration_capture', 'app_integration_transfer'];
const fixtures: { id: string; scope: string; room: string|null; via: string|null; deleted: boolean; label: string }[] = [];
let client: pg.Client;
let seeded = false;
const q = (s: string, v: unknown[] = []) => client.query(s,v);
const ctx = (a: typeof agents[number], trust: ToolContext['trust_level']): ToolContext => ({ org_id: org, employee_id:a.id, employee_slug:`blind-${a.id}`, trust_level:trust });
async function page(scope: string, room: string|null, via: string|null, user=people.writer, employee: string|null=null, pageOrg=org, deleted=false) {
  const id=uuid(), slug=`blind-${id}`;
  await q(`INSERT INTO wiki_pages(id,org_id,scope,space_id,user_id,agent_employee_id,type,title,slug,content,created_via,is_deleted)
    VALUES($1,$2,$3,$4,$5,$6,'fact','Blind fixture',$7,'Original content',$8,$9)`,[id,pageOrg,scope,room,user,employee,slug,via,deleted]);
  return {id,slug};
}
before(async () => {
  assert.ok(url, 'Explicit safe database required; do not silently skip');
  client = new pg.Client({connectionString:url,connectionTimeoutMillis:4000}); await client.connect();
  for (const id of [org,otherOrg]) await q('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$3)',[id,'Blind mention fixture',`blind-${id}`]);
  seeded=true;
  for (const [name,id] of [...Object.entries(people), ...agents.map(a => [`agent-${a.id}`, a.user])]) {
    const a=agents.find(a=>a.user===id);
    await q('INSERT INTO users(id,email,name,kind,is_agent,agent_employee_id) VALUES($1,$2,$3,$4,$5,$6)',[id,`${id}@example.test`,name,a?'agent':'human',!!a,a?.id??null]);
    if (name==='removedOrg') continue;
    await q("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',$4)",[uuid(),name==='foreign'?otherOrg:org,id,name!=='inactive']);
  }
  for(const a of agents) await q(`INSERT INTO agent_employees(id,org_id,user_id,name,slug,role,system_prompt,trust_level,is_active,is_byoa,runtime_kind,created_by)
    VALUES($1,$2,$3,'Blind agent',$4,'custom','Test','conservative',true,true,'custom_mcp',$5)`,[a.id,org,a.user,`blind-${a.id}`,people.writer]);
  for(const roomOrg of [org,otherOrg]) for(const type of ['private','public']) for(const archived of [false,true]) {
    const id=uuid(); rooms.push({id,type,archived,org:roomOrg});
    await q('INSERT INTO spaces(id,org_id,name,type,is_archived,created_by) VALUES($1,$2,$3,$4,$5,$6)',[id,roomOrg,'Blind room',type,archived,people.writer]);
    // Membership in a foreign workspace is valid even when the person also belongs here.
    for(const user of [people.member,people.inactive,people.removedOrg,people.foreign]) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)',[uuid(),id,user]);
    await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)',[uuid(),id,people.removedSpace]);
    await q('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2',[id,people.removedSpace]);
  }
  // Cross-workspace page->space references are excluded: current writers reject them.
  // Foreign-space membership still exists on readers, without malformed page rows.
  for(const scope of ['org','user','space']) for(const via of origins) for(const room of [null,...rooms.filter(r=>r.org===org).map(r=>r.id)]) for(const deleted of [false,true]) {
    const p=await page(scope,room,via,people.writer,null,org,deleted);
    fixtures.push({...p,scope,room,via,deleted,label:JSON.stringify({scope,via,room:rooms.find(r=>r.id===room)??null,deleted})});
  }
  // Deliveries remain stored after source deletion or membership removal.
  for (const user of Object.values(people)) {
    await q(`INSERT INTO native_reference_states(id,org_id,source_kind,source_id,content_hash)
      SELECT 'state-'||id,$1,'wiki_page',id,'blind' FROM wiki_pages WHERE org_id=$1 ON CONFLICT DO NOTHING`,[org]);
    await q(`INSERT INTO native_mention_deliveries(id,org_id,source_state_id,publication_revision,recipient_user_id,actor_user_id)
      SELECT 'delivery-'||source_id||'-'||$2,$1,id,1,$2,$3 FROM native_reference_states WHERE org_id=$1`,[org,user,people.writer]);
  }
});
after(async()=>{
  if(seeded) {
    for(const table of ['action_receipts','native_mention_deliveries','native_reference_states','attention_deliveries','attention_events','attention_items','notifications','agent_actions','wiki_links','wiki_ops_log']) await q(`DELETE FROM ${table} WHERE org_id=ANY($1::text[])`,[[org,otherOrg]]);
    await q('DELETE FROM wiki_page_versions WHERE page_id IN (SELECT id FROM wiki_pages WHERE org_id=ANY($1::text[]))',[[org,otherOrg]]);
    await q('DELETE FROM wiki_pages WHERE org_id=ANY($1::text[])',[[org,otherOrg]]);
    await q('DELETE FROM space_members WHERE space_id=ANY($1::text[])',[rooms.map(r=>r.id)]);
    for(const table of ['spaces','org_members','agent_employees']) await q(`DELETE FROM ${table} WHERE org_id=ANY($1::text[])`,[[org,otherOrg]]);
    await q('DELETE FROM orgs WHERE id=ANY($1::text[])',[[org,otherOrg]]);
    await q('DELETE FROM users WHERE id=ANY($1::text[])',[[...Object.values(people),...agents.map(a=>a.user)]]);
  }
  await client?.end(); await closeDb();
});

for(const scope of ['org','user','space']) test(`W1 ${scope}: differential visibility, source, delivery and notification`,async()=>{
  const mismatches:unknown[]=[];
  for(const name of ['writer','member','removedSpace','neither','writerMember']) {
    const user=name==='writerMember'?people.writer:people[name];
    if(name==='writerMember') for(const room of rooms.filter(r=>r.org===org)) await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)',[uuid(),room.id,user]);
    const rows=await db.select({id:wikiPages.id,
      expected:sql<boolean>`COALESCE((${visibleWikiPageCondition(user,org)} AND NOT ${wikiPages.is_deleted}),false)`,
      source:sql<boolean>`${nativeSourceAccessSql(user,sql`'wiki_page'`,sql`${wikiPages.id}`,sql`${org}`)}`,
      delivery:sql<boolean>`${nativeDeliveryAccessSql(user,sql`'delivery-'||${wikiPages.id}||'-'||${user}`,sql`${org}`)}`,
      notice:sql<boolean>`${nativeNotificationAccessSql(user,sql`jsonb_build_object('native_mention_delivery_id','delivery-'||${wikiPages.id}||'-'||${user})`,sql`${org}`,sql`NULL::text`,sql`'mention'`)}`,
    }).from(wikiPages).where(and(eq(wikiPages.org_id,org),eq(wikiPages.scope,scope)));
    for(const r of rows) if([r.source,r.delivery,r.notice].some(v=>v!==r.expected)) mismatches.push({reader:name,...r,fixture:fixtures.find(p=>p.id===r.id)?.label});
    if(name==='writerMember') await q('DELETE FROM space_members WHERE user_id=$1 AND space_id=ANY($2::text[])',[user,rooms.filter(r=>r.org===org).map(r=>r.id)]);
  }
  assert.equal(mismatches.length,0,JSON.stringify(mismatches.slice(0,12),null,2)+`\nTotal mismatches ${mismatches.length}`);
});
test('W1 reproduction through released MCP update: changing space scope to user retains space and disagrees with mention visibility',async()=>{
  const {executeWikiUpdate}=await import('../src/lib/mcp-tools/wiki-create.js');
  const room=rooms.find(r=>r.org===org&&r.type==='public'&&!r.archived)!;
  const p=await page('space',room.id,'manual',agents[0].user,agents[0].id);
  const result=await executeWikiUpdate({slug:p.slug,patch:{scope:'user'}},ctx(agents[0],'autonomous'),{skipReceipt:true});
  assert.ok(!result.isError,JSON.stringify(result));
  const stored=await snapshot(p.id);assert.equal(stored.scope,'user');assert.equal(stored.space_id,room.id);
  const [row]=await db.select({reference:sql<boolean>`COALESCE(${visibleWikiPageCondition(people.member,org)},false)`,
    mention:sql<boolean>`${nativeSourceAccessSql(people.member,sql`'wiki_page'`,sql`${wikiPages.id}`,sql`${org}`)}`})
    .from(wikiPages).where(eq(wikiPages.id,p.id));
  assert.equal(row.mention,row.reference,`Released MCP update produced ${JSON.stringify(row)} for a non-author space member`);
});
test('W2 inactive, removed and foreign workspace readers fail closed on every fixture',async()=>{
  for(const name of ['inactive','removedOrg','foreign']) {
    const user=people[name];
    const rows=await db.select({id:wikiPages.id,access:sql<boolean>`${nativeSourceAccessSql(user,sql`'wiki_page'`,sql`${wikiPages.id}`,sql`${org}`)}`}).from(wikiPages).where(eq(wikiPages.org_id,org));
    assert.equal(rows.filter(r=>r.access).length,0,name);
  }
});
async function snapshot(id:string) { return (await q('SELECT to_jsonb(w) AS value FROM wiki_pages w WHERE id=$1',[id])).rows[0].value; }
async function counts() { return (await q(`SELECT (SELECT count(*) FROM agent_actions WHERE org_id=$1) AS actions,(SELECT count(*) FROM action_receipts WHERE org_id=$1) AS receipts`,[org])).rows[0]; }
test('W3 all trust levels, lookup by slug/id, forbidden widening patch and cross-org slug are indistinguishable from missing',async()=>{
  const {wikiUpdate,executeWikiUpdate}=await import('../src/lib/mcp-tools/wiki-create.js');
  const foreign=await page('space',null,'manual',people.writer,null,otherOrg);
  const targets=[await page('space',null,'manual',people.writer),await page('space',null,null,agents[0].user,agents[0].id),foreign];
  for(const trust of ['conservative','standard','autonomous'] as const) for(const run of [wikiUpdate,executeWikiUpdate]) for(const p of targets) for(const by of ['slug','page_id']) {
    const patch={content:'Intruder changed content',scope:'org',title:'New title',metadata:{intruder:true}};
    const missing=await run({slug:`absent-${uuid()}`,patch},ctx(agents[1],trust));
    const before=await snapshot(p.id), oldCounts=await counts();
    const actual=await run({[by]:by==='slug'?p.slug:p.id,patch},ctx(agents[1],trust));
    assert.equal(actual.isError,true); assert.deepEqual(actual,missing,`${trust} ${by}`);
    assert.deepEqual(await snapshot(p.id),before); assert.deepEqual(await counts(),oldCounts);
  }
});
test('W3 approved proposals refuse unauthorized target before checking frozen revision and create no receipt',async()=>{
  const {executeWikiUpdate}=await import('../src/lib/mcp-tools/wiki-create.js');
  async function approved(p:{id:string;slug:string}) {
    const id=uuid(),args={slug:p.slug,patch:{content:'Intruder approved'}};
    await q(`INSERT INTO agent_actions(id,org_id,user_id,agent_employee_id,source,action,params,approval_tier,approval_status,before_state)
      VALUES($1,$2,$3,$4,'mcp','wiki_update',$5,'quick','approved',$6)`,[id,org,agents[1].user,agents[1].id,JSON.stringify(args),JSON.stringify({wiki_proposal_target:{v:1,mode:'update',page_id:p.id,slug:p.slug,revision:'historical-release-revision'}})]);
    return {id,args};
  }
  const deleted=await page('space',null,'manual',people.writer,null,org,true), gone=await approved(deleted);
  const expected=await executeWikiUpdate(gone.args,ctx(agents[1],'conservative'),{actionId:gone.id});
  for(const owner of [people.writer,agents[0].user]) {
    const p=await page('space',null,'manual',owner,owner===people.writer?null:agents[0].id), a=await approved(p);
    const before=await snapshot(p.id),oldCounts=await counts();
    const actual=await executeWikiUpdate(a.args,ctx(agents[1],'conservative'),{actionId:a.id});
    assert.equal(actual.isError,true);assert.deepEqual(actual,expected);
    assert.deepEqual(await snapshot(p.id),before);assert.deepEqual(await counts(),oldCounts);
  }
});
test('W4 author by employee-only or shadow-user-only can propose and execute loose pages; org and memory unchanged',async()=>{
  const {wikiUpdate,executeWikiUpdate}=await import('../src/lib/mcp-tools/wiki-create.js');
  for(const [scope,user,employee] of [['space',people.writer,agents[0].id],['space',agents[0].user,null],['user',agents[0].user,null],['org',people.writer,null]] as const) {
    const p=await page(scope,null,'manual',user,employee);
    const proposed=await wikiUpdate({slug:p.slug,patch:{content:'Writer proposal'}},ctx(agents[0],'conservative'));
    assert.ok(!proposed.isError,JSON.stringify(proposed));
    const executed=await executeWikiUpdate({slug:p.slug,patch:{content:'Writer execution'}},ctx(agents[0],'autonomous'),{skipReceipt:true});
    assert.ok(!executed.isError,JSON.stringify(executed));assert.equal((await snapshot(p.id)).content,'Writer execution');
  }
});
test('W4 private linked-space page requires membership; public linked-space page allows employee',async()=>{
  const {executeWikiUpdate}=await import('../src/lib/mcp-tools/wiki-create.js');
  for(const type of ['private','public']) {
    const room=rooms.find(r=>r.org===org&&r.type===type&&!r.archived)!;
    const p=await page('space',room.id,'manual',agents[0].user,agents[0].id);
    const args={slug:p.slug,patch:{content:'Linked updated'}};
    const first=await executeWikiUpdate(args,ctx(agents[0],'autonomous'),{skipReceipt:true});
    if(type==='public') assert.ok(!first.isError,JSON.stringify(first));
    else {
      assert.equal(first.isError,true);
      await q('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)',[uuid(),room.id,agents[0].user]);
      const next=await executeWikiUpdate(args,ctx(agents[0],'autonomous'),{skipReceipt:true}); assert.ok(!next.isError,JSON.stringify(next));
    }
  }
});
