// Independent black-box probes for guest project discovery. Do not import the author's tests.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import pg from 'pg';
import { Hono } from 'hono';
import { db } from '../src/lib/db.js';
import { projectRoutes } from '../src/routes/projects.js';
import { taskRoutes } from '../src/routes/tasks.js';
import { taskTemplateRoutes } from '../src/routes/task-templates.js';
import { searchRoutes } from '../src/routes/search.js';
import { dashboardRoutes } from '../src/routes/dashboard.js';
import { memberRoutes } from '../src/routes/members.js';
import { teamRoutes } from '../src/routes/teams.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { inboxRoutes } from '../src/routes/inbox.js';
import * as human from '../src/lib/mcp-tools/human.js';
import { executeToolCall } from '../src/lib/agent-context.js';
import { MESSAGES_AND_TASKS } from '../src/lib/workspace-export/datasets-content.js';

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
const run = uuid().slice(0, 6), org = uuid(), otherOrg = uuid();
const guest = uuid(), member = uuid(), owner = uuid(), admin = uuid(), agent = uuid();
const room = uuid(), archivedRoom = uuid(), foreignRoom = uuid(), team = uuid();
const keys = ['hidden', 'room', 'archivedRoom', 'lead', 'assigned', 'coassigned', 'creator', 'named', 'watched', 'deletedTask', 'archivedHidden', 'deletedHidden', 'foreign'] as const;
type Key = typeof keys[number];
const p = Object.fromEntries(keys.map(k => [k, uuid()])) as Record<Key, string>;
const tid = Object.fromEntries(keys.map(k => [k, uuid()])) as Record<Key, string>;
const name = (k: Key) => `blind${run} ${k}`;
const prefix = (k: Key) => `B${keys.indexOf(k).toString().padStart(2, '0')}`;
const visible: Key[] = ['room', 'archivedRoom', 'lead', 'assigned', 'coassigned', 'creator', 'named'];
const hidden: Key[] = ['hidden', 'watched', 'deletedTask', 'archivedHidden', 'deletedHidden', 'foreign'];
before(async () => {
  await c.connect();
  for (const id of [org, otherOrg]) await c.query('INSERT INTO orgs(id,name,slug) VALUES($1,$2,$1)', [id, `blind ${run}`]);
  for (const [id, role] of [[guest, 'guest'], [member, 'member'], [owner, 'owner'], [admin, 'admin'], [agent, 'member']]) {
    await c.query("INSERT INTO users(id,email,name,password_hash,kind,is_agent) VALUES($1,$2,$3,'hash',$4,$5)", [id, `${id}@blind.test`, `blind ${role}`, id === agent ? 'agent' : 'human', id === agent]);
    await c.query('INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,$4,true)', [uuid(), org, id, role]);
  }
  // In the second workspace the same human is a MEMBER, never a guest.
  await c.query("INSERT INTO org_members(id,org_id,user_id,role,is_active) VALUES($1,$2,$3,'member',true)", [uuid(), otherOrg, guest]);
  for (const [id, oid, archived] of [[room, org, false], [archivedRoom, org, true], [foreignRoom, otherOrg, false]]) {
    await c.query("INSERT INTO spaces(id,org_id,name,type,created_by,is_archived) VALUES($1,$2,'blind room','private',$3,$4)", [id, oid, owner, archived]);
    for (const uid of [guest, member]) await c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)', [uuid(), id, uid]);
  }
  for (const k of keys) {
    const oid = k === 'foreign' ? otherOrg : org;
    await c.query('INSERT INTO projects(id,org_id,name,prefix,description,icon,color,lead_id,task_counter,is_archived,is_deleted,deleted_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,888,$9,$10,$11)', [p[k], oid, name(k), prefix(k), `secret description ${k}`, 'rocket', '#123456', k === 'lead' ? guest : member, k === 'archivedHidden', k === 'deletedHidden', k === 'deletedHidden' ? new Date() : null]);
    await c.query("INSERT INTO tasks(id,org_id,project_id,number,title,created_by,assignee_id,metadata,is_deleted,status) VALUES($1,$2,$3,1,$4,$5,$6,$7,$8,'todo')", [tid[k], oid, p[k], `task ${name(k)}`, k === 'creator' ? guest : member, k === 'assigned' ? guest : member, JSON.stringify(k === 'named' ? {visibility:'restricted', visible_user_ids:[guest]} : {}), k === 'deletedTask']);
  }
  for (const [key, rid] of [['room', room], ['archivedRoom', archivedRoom]] as const) await c.query('INSERT INTO project_spaces(id,project_id,space_id) VALUES($1,$2,$3)', [uuid(), p[key], rid]);
  await c.query('INSERT INTO task_assignees(id,task_id,user_id) VALUES($1,$2,$3)', [uuid(), tid.coassigned, guest]);
  await c.query('INSERT INTO task_watchers(id,task_id,user_id) VALUES($1,$2,$3)', [uuid(), tid.watched, guest]);
  await c.query('UPDATE tasks SET assignee_id=$1 WHERE id=$2', [guest, tid.deletedTask]);
  // A hidden restricted task must not inflate a connected project's counts.
  await c.query("INSERT INTO tasks(id,org_id,project_id,number,title,created_by,metadata) VALUES($1,$2,$3,2,'restricted secret',$4,'{\"visibility\":\"restricted\"}')", [uuid(), org, p.room, member]);
  await c.query("INSERT INTO teams(id,org_id,name,handle,created_by) VALUES($1,$2,'blind team',$3,$4)", [team, org, `blind${run}`, member]);
  await c.query('INSERT INTO team_members(id,org_id,team_id,user_id) VALUES($1,$2,$3,$4)', [uuid(), org, team, guest]);
  for (const k of ['hidden','room'] as const) await c.query("INSERT INTO team_resources(id,org_id,team_id,resource_type,resource_id,label) VALUES($1,$2,$3,'project',$4,$5)", [uuid(), org, team, p[k], name(k)]);
  for (const k of ['hidden', 'room'] as const) {
    await c.query("INSERT INTO notifications(id,org_id,user_id,type,title,metadata) VALUES($1,$2,$3,'task_updated',$4,$5)", [uuid(), org, guest, `notice ${name(k)}`, JSON.stringify({project_id:p[k]})]);
    await c.query("INSERT INTO attention_items(id,org_id,user_id,kind,lane,dedupe_key,source_type,source_id,title) VALUES($1,$2,$3,'task_update','needs_you',$1,'project',$4,$5)", [uuid(), org, guest, p[k], `attention ${name(k)}`]);
  }
});
after(async () => {
  // Fixture owns both orgs; several org_id columns do not cascade.
  for (const table of ['attention_events','attention_items','notifications','job_queue','team_resources','team_members','teams','task_activity','task_comments']) {
    await c.query('DELETE FROM '+table+' WHERE org_id=ANY($1::text[])', [[org,otherOrg]]);
  }
  for (const table of ['task_watchers','task_assignees']) await c.query('DELETE FROM '+table+' WHERE task_id IN (SELECT id FROM tasks WHERE org_id=ANY($1::text[]))',[[org,otherOrg]]);
  await c.query('DELETE FROM tasks WHERE org_id=ANY($1::text[])',[[org,otherOrg]]);
  await c.query('DELETE FROM project_spaces WHERE project_id IN (SELECT id FROM projects WHERE org_id=ANY($1::text[]))',[[org,otherOrg]]);
  await c.query('DELETE FROM projects WHERE org_id=ANY($1::text[])',[[org,otherOrg]]);
  await c.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id=ANY($1::text[]))',[[org,otherOrg]]);
  await c.query('DELETE FROM spaces WHERE org_id=ANY($1::text[])',[[org,otherOrg]]);
  await c.query('DELETE FROM org_members WHERE org_id=ANY($1::text[])',[[org,otherOrg]]);
  await c.query('DELETE FROM orgs WHERE id=ANY($1::text[])', [[org, otherOrg]]);
  await c.query('DELETE FROM users WHERE id=ANY($1::text[])', [[guest, member, owner, admin, agent]]);
  await c.end();
});
function app(uid = guest, oid = org) {
  const h = new Hono();
  h.use('*', async (ctx, next) => { ctx.set('user', {id:uid, org_id:oid, role:'member', email:`${uid}@blind.test`, sid:'blind'} as never); await next(); });
  h.route('/api/projects', projectRoutes); h.route('/api/projects', taskTemplateRoutes);
  h.route('/api/tasks', taskRoutes); h.route('/api/search', searchRoutes);
  h.route('/api/dashboard', dashboardRoutes); h.route('/api/members', memberRoutes);
  h.route('/api/teams', teamRoutes); h.route('/api/notifications', notificationRoutes); h.route('/api/inbox', inboxRoutes);
  return h;
}
async function rest(path: string, method = 'GET', body?: unknown, uid = guest, oid = org) {
  const r = await app(uid, oid).request(path, {method, headers:{'content-type':'application/json'}, ...(body === undefined ? {} : {body:JSON.stringify(body)})});
  const text = await r.text(); let data: any; try { data = JSON.parse(text); } catch { data = text; }
  return {status:r.status, data, text};
}
const ctx = (uid = guest, oid = org): human.HumanToolContext => ({user_id:uid, org_id:oid, role:'member', scopes:['read:workspace','read:tasks','read:messages','write:workspace','write:tasks']});
const txt = (r: any) => r.content.map((x: any) => x.text).join('\n');
const noHidden = (text: string) => { for (const k of hidden) { assert.ok(!text.includes(p[k]) && !text.includes(name(k)), `leaked ${k}: ${text}`); } };

for (const k of keys) test(`REST project detail connection: ${k}`, async () => {
  const r = await rest(`/api/projects/${p[k]}`);
  assert.equal(r.status, visible.includes(k) ? 200 : 404, r.text);
});
for (const suffix of ['', '/tasks', '/resolved-config', '/velocity']) test(`hidden/missing/foreign REST parity ${suffix}`, async () => {
  const missing = await rest(`/api/projects/${uuid()}${suffix}`);
  for (const k of hidden) { const r = await rest(`/api/projects/${p[k]}${suffix}`); assert.deepEqual({status:r.status,data:r.data}, {status:missing.status,data:missing.data}, `${k}: ${r.text}`); }
});
for (const [method,suffix,body] of [['PATCH','',{name:'stolen'}], ['PATCH','',{is_archived:true}], ['DELETE','',undefined], ['POST','/restore',{}], ['POST','/tasks',{title:'intrusion'}], ['POST','/apply-template',{template_id:uuid()}]] as const) test(`hidden project write ${method} ${suffix} ${JSON.stringify(body)}`, async () => {
  const missing = await rest(`/api/projects/${uuid()}${suffix}`,method,body);
  const r = await rest(`/api/projects/${p.hidden}${suffix}`,method,body);
  assert.equal(r.status,404,r.text); assert.equal(r.data.code,missing.data.code,r.text);
});
for (const lead of [undefined, guest, member]) test(`REST create forbidden exact message, lead=${lead ? (lead === guest ? 'self':'member'):'omitted'}`, async () => {
  for (const pre of [prefix('hidden'), 'FREE']) { const r = await rest('/api/projects','POST',{name:'intrusion',prefix:pre,...(lead ? {lead_id:lead}:{})}); assert.equal(r.status,403,r.text); assert.deepEqual(r.data,{error:"Guests can't create projects; ask a member",code:'FORBIDDEN'}); }
});
for (const path of ['/api/projects?include_archived=true','/api/projects/recently-deleted','/api/search?q=blind','/api/dashboard', `/api/members/${member}`, '/api/teams', `/api/teams/${team}`, `/api/teams/${team}/dashboard`, `/api/teams/${team}/summary`, '/api/inbox','/api/notifications','/api/tasks/table?mine=true']) test(`REST collection hides metadata ${path}`, async () => {
  const r=await rest(path); assert.equal(r.status,200,r.text); noHidden(r.text);
});
for (const path of ['/api/tasks', `/api/tasks/project/${p.hidden}`]) test(`REST task create denied ${path}`, async () => {
  const r=await rest(path,'POST',{project_id:p.hidden,title:'intrusion'}); assert.equal(r.status,404,r.text); noHidden(r.text);
});
test('guest visible task retains project name; restricted counts stay private',async()=>{
  const r=await rest(`/api/tasks/${tid.assigned}`); assert.equal(r.status,200,r.text); assert.ok(r.text.includes(name('assigned')),r.text);
  const list=await rest('/api/projects'); const row=list.data.find((x:any)=>x.id===p.room); assert.equal(row.total_tasks,1); assert.equal(row.task_counter,null);
});

const mcpLists: Array<[string,(cx:human.HumanToolContext)=>Promise<any>]> = [
  ['project_list',cx=>human.humanProjectList({include_archived:true},cx)],
  ['platform_context',cx=>human.humanPlatformContext({},cx)],
  ['search',cx=>human.humanSearch({query:`blind${run}`},cx)],
  ['task_query',cx=>human.humanTaskQuery({limit:100},cx)],
  ['team_context',cx=>human.humanTeamContext({team_id:team},cx)],
];
for (const [label,fn] of mcpLists) test(`MCP collection ${label}`,async()=>{const r=await fn(ctx());assert.notEqual(r.isError,true,txt(r));noHidden(txt(r));});
for (const [label,fn] of [
  ['get',(id:string)=>human.humanProjectGet({project_id:id},ctx())],
  ['progress',(id:string)=>human.humanProjectProgress({project_id:id},ctx())],
  ['update',(id:string)=>human.humanProjectUpdate({project_id:id,name:'stolen'},ctx())],
  ['archive',(id:string)=>human.humanProjectArchive({project_id:id},ctx())],
  ['fetch',(id:string)=>human.humanFetch({id:`project:${id}`},ctx())],
] as const) test(`MCP hidden/missing parity ${label}`,async()=>{
  const a=await fn(p.hidden), b=await fn(uuid()); assert.equal(a.isError,b.isError,txt(a)); assert.equal(txt(a),txt(b)); noHidden(txt(a));
});
for (const k of visible) test(`MCP get connected ${k}`,async()=>{ const r=await human.humanProjectGet({project_id:p[k]},ctx()); assert.notEqual(r.isError,true,txt(r));assert.ok(txt(r).includes(name(k))); });
for (const field of ['project_name','project_identifier','project_id']) test(`MCP task_create hidden by ${field}`,async()=>{
  const value=field==='project_name'?name('hidden'):field==='project_identifier'?prefix('hidden'):p.hidden;
  const r=await human.humanTaskCreate({title:'intrusion',[field]:value},ctx()); assert.equal(r.isError,true,txt(r)); assert.ok(!txt(r).includes(name('hidden')),txt(r));
});
test('resolvers omit hidden candidates and ambiguity',async()=>{
  const r=await human.humanResolveProject({query:`blind${run}`},ctx());noHidden(txt(r));
  const b=await human.humanResolveTargets({projects:[prefix('hidden')]},ctx()); assert.equal(JSON.parse(txt(b)).projects[prefix('hidden')].status,'not_found',txt(b));
});
for (const lead of [undefined,guest]) test(`MCP create forbidden code and message with lead=${!!lead}`,async()=>{
  const r=await human.humanProjectCreate({name:'intrusion',prefix:prefix('hidden'),...(lead?{lead_id:lead}:{})},ctx()); assert.equal(r.isError,true,txt(r)); let data:any; try { data=JSON.parse(txt(r)); } catch { data={error:txt(r)}; } assert.equal(data.code,'FORBIDDEN',txt(r));assert.ok(data.error.includes("Guests can't create projects; ask a member"),txt(r));
});
for (const tool of ['list_projects','search_tasks','get_team_workload']) test(`Defty collection ${tool}`,async()=>{noHidden(JSON.stringify(await executeToolCall(tool,{query:`blind${run}`,include_archived:true},org,guest)));});
for (const field of ['project_id','project_name','project_identifier']) test(`Defty progress hidden ${field}`,async()=>{
  const value=field==='project_id'?p.hidden:field==='project_name'?name('hidden'):prefix('hidden');
  const r=await executeToolCall('get_project_progress',{[field]:value},org,guest); assert.ok(JSON.stringify(r.result).includes('not found'),JSON.stringify(r));
});
for (const uid of [member,owner,admin,agent]) test(`non-guest control ${uid===member?'member':uid===owner?'owner':uid===admin?'admin':'agent'}`,async()=>{
  const r=await rest('/api/projects?include_archived=true','GET',undefined,uid);assert.equal(r.status,200,r.text);assert.ok(r.text.includes(p.hidden),r.text);
  const m=await human.humanProjectGet({project_id:p.hidden},ctx(uid));assert.notEqual(m.isError,true,txt(m));
});
test('second workspace role is independent',async()=>{const r=await rest(`/api/projects/${p.foreign}`,'GET',undefined,guest,otherOrg);assert.equal(r.status,200,r.text);});
test('room removal immediately revokes empty project discovery',async()=>{
  await c.query('DELETE FROM space_members WHERE space_id=$1 AND user_id=$2',[archivedRoom,guest]);
  try { const r=await rest(`/api/projects/${p.archivedRoom}`);assert.equal(r.status,404,r.text);assert.equal((await human.humanProjectGet({project_id:p.archivedRoom},ctx())).isError,true); }
  finally { await c.query('INSERT INTO space_members(id,space_id,user_id) VALUES($1,$2,$3)',[uuid(),archivedRoom,guest]); }
});
for (const dataset of MESSAGES_AND_TASKS.filter(d=>['data/projects.jsonl','data/tasks.jsonl'].includes(d.path))) test(`member-scope export ${dataset.path}`,async()=>{
  const r:any=await db.execute(dataset.query({orgId:org,scope:{kind:'member',user_id:guest,role:'guest'}}));noHidden(JSON.stringify(r.rows));
  const control:any=await db.execute(dataset.query({orgId:org,scope:{kind:'member',user_id:member,role:'member'}}));assert.ok(JSON.stringify(control.rows).includes(p.hidden));
});
for (const path of [(id:string)=>`/api/tasks/table?project_id=${id}`, (id:string)=>`/api/tasks/project/${id}`]) test(`task project query parity ${path(p.hidden).split('?')[0]}`,async()=>{
  const r=await rest(path(p.hidden)), missing=await rest(path(uuid())); assert.equal(r.status,missing.status,r.text); assert.deepEqual(r.data,missing.data);
});
test('an empty linked archived room still connects its project',async()=>{
  await c.query('UPDATE tasks SET is_deleted=true WHERE id=$1',[tid.archivedRoom]);
  try {const r=await rest(`/api/projects/${p.archivedRoom}`);assert.equal(r.status,200,r.text);}
  finally {await c.query('UPDATE tasks SET is_deleted=false WHERE id=$1',[tid.archivedRoom]);}
});
test('a deleted project with a visible live task remains named to that task viewer',async()=>{
  await c.query('UPDATE projects SET is_deleted=true,deleted_at=now() WHERE id=$1',[p.assigned]);
  try {const r=await rest('/api/projects/recently-deleted');assert.ok(r.text.includes(name('assigned')),r.text);noHidden(r.text);}
  finally {await c.query('UPDATE projects SET is_deleted=false,deleted_at=null WHERE id=$1',[p.assigned]);}
});
test('MCP fetch uses task visibility, including watched-only denial',async()=>{
  const r=await human.humanFetch({id:`task:${tid.watched}`},ctx());assert.equal(r.isError,true,txt(r));
  const allowed=await human.humanFetch({id:`task:${tid.assigned}`},ctx());assert.notEqual(allowed.isError,true,txt(allowed));
});
test('hidden project cannot make a visible project-name resolution ambiguous',async()=>{
  const common=`blind${run} duplicate`;
  await c.query('UPDATE projects SET name=$1 WHERE id=ANY($2::text[])',[common,[p.hidden,p.room]]);
  try {
    const r=JSON.parse(txt(await human.humanResolveProject({query:common},ctx())));assert.equal(r.status,'resolved',JSON.stringify(r));assert.equal(r.selected.id,p.room);
    const creation=await human.humanTaskCreate({title:'independent ambiguity control',project_name:common},ctx());assert.notEqual(creation.isError,true,txt(creation));assert.equal(JSON.parse(txt(creation)).project_id,p.room);
  } finally { for (const k of ['hidden','room'] as const) await c.query('UPDATE projects SET name=$1 WHERE id=$2',[name(k),p[k]]); }
});
test('team project resource count excludes an unconnected project',async()=>{
  const r=await rest(`/api/teams/${team}/summary`);assert.equal(r.status,200,r.text);assert.equal(r.data.resources_by_type.project,1,r.text);
});
test('Inbox unread count excludes an old notification naming an unconnected project',async()=>{
  const r=await rest('/api/notifications');assert.equal(r.status,200,r.text);assert.equal(r.data.unread_count,1,r.text);
});
