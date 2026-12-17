import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {createRequire} from 'node:module';import {runInNewContext} from 'node:vm';
const require=createRequire(import.meta.url),ts=require('typescript'),source=ts.createSourceFile('panel.tsx',readFileSync(new URL('./source-nomination-panel.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
assert.equal(source.parseDiagnostics.length,0);const declaration=source.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='SourceNominationPanel');
const body=ts.transpileModule('('+declaration.getText(source).replace(/^export /u,'')+')',{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText;
function fixture(taskOnly,focusedKind,savedDraft){const states=[];let cursor=0;const marker=name=>Object.assign(()=>null,{displayName:name});const env={sessionStorage:{getItem:key=>key.startsWith('deft.app-source-draft.')&&savedDraft?JSON.stringify(savedDraft):null},React:{createElement:(type,props,...children)=>({type,props:{...props,children:children.flat(Infinity)}})},useState:initial=>{const i=cursor++;if(!(i in states))states[i]=initial;return [states[i],next=>{states[i]=next;}];},useMemo:fn=>fn(),useEffect:()=>{},ReviewedDestination:marker('ReviewedDestination'),CalendarInvitationControls:marker('Calendar'),IntegrationAccessSettings:marker('Access'),KnowledgeCaptureSettings:marker('Knowledge'),TaskQuickCreate:marker('TaskQuickCreate'),AppIntegrationTaskDetailsSchema:{parse:value=>value}};
 const Panel=runInNewContext(body,env),surface={taskOnly,focusedKind,nomination:{account_ref:'sender',store_key:'drafts',resource_key:'inbox',record_id:'00000000-0000-4000-8000-000000000001',content_digest:'sha256:'+'a'.repeat(64)},installationId:'install',scopeKey:'owner',presentation:{headers:[{label:'Subject',value:'Governed email'}],plain_text:'Private source',truncated:false},current:()=>true,signal:new AbortController().signal,calendar:{}};
 const render=()=>{cursor=0;const all=[];const visit=node=>{if(!node||typeof node!=='object')return;all.push(node);node.props.children.forEach(visit);};visit(Panel({surface,onClose:()=>{}}));return all;};return {render,surface};}
test('reader Task entry starts Task-only and forwards exact source through existing audience review',()=>{const f=fixture(true);let nodes=f.render();assert.equal(nodes.filter(n=>n.type==='select').length,1);assert.ok(!nodes.some(n=>['Calendar','Access','Knowledge'].includes(n.type?.displayName)));
 nodes.find(n=>n.type==='select').props.onChange({target:{value:'project'}});nodes=f.render();const review=nodes.find(n=>n.type==='button'&&n.props.children[0]==='Task details and review');assert.equal(review.props.disabled,false);review.props.onClick();const form=f.render().find(n=>n.type?.displayName==='TaskQuickCreate');assert.equal(form.props.projectId,'project');form.props.onReview({title:'Follow up',description:'A native Task',status:'todo',priority:'p1',assignee_id:'owner',due_date:'2026-10-20'});const destination=f.render().find(n=>n.type?.displayName==='ReviewedDestination');
 assert.equal(destination.props.input.destination.kind,'task');assert.equal(destination.props.input.destination.project_id,'project');assert.deepEqual(JSON.parse(JSON.stringify(destination.props.input.source)),{installation_id:'install',account_ref:'sender',store_key:'drafts',ref:{resource_key:'inbox',record_id:f.surface.nomination.record_id,content_digest:f.surface.nomination.content_digest}});assert.equal(destination.props.input.mode,'source_link');assert.equal(destination.props.input.title,'Follow up');assert.deepEqual(JSON.parse(JSON.stringify(destination.props.input.task_details)),{description:'A native Task',status:'todo',priority:'p1',assignee_id:'owner',due_date:'2026-10-20'});
});
test('existing nomination caller still starts Private Note with destination choices',()=>{const nodes=fixture(false).render();assert.equal(nodes.find(n=>n.type==='select').props.value,'note');assert.ok(nodes.some(n=>n.type?.displayName==='Calendar'));assert.ok(nodes.some(n=>n.type?.displayName==='Knowledge'));});

test('focused Knowledge uses existing exact source settings and manual Knowledge destination',()=>{const f=fixture(false,'knowledge'),nodes=f.render();assert.ok(nodes.some(n=>n.type?.displayName==='Knowledge'));assert.ok(!nodes.some(n=>['Calendar','Access'].includes(n.type?.displayName)));assert.equal(nodes.find(n=>n.type==='select').props.value,'');});

test('normal native Task form reviews all selected details without reserving or creating a Task',async t=>{
 const file=ts.createSourceFile('task.tsx',readFileSync(new URL('../../task-quick-create.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX),fn=file.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='TaskQuickCreate');
 const declarations=file.statements.filter(n=>ts.isVariableStatement(n)&&/^(?:const DEFAULT_STATUS_OPTIONS|const PRIORITY_OPTIONS)/u.test(n.getText(file))).map(n=>n.getText(file)).join('\n');
 const code=ts.transpileModule(declarations+'\n('+fn.getText(file).replace(/^export /u,'')+')',{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText;
 for (const [name, mentionsEnabled, description, showHint] of [
   ['ordinary description', false, 'Details', false],
   ['typed name with mentions off', false, 'Ask @Rita', false],
   ['typed name with mentions on', true, 'Ask @Rita', true],
   ['email address with mentions on', true, 'Ask rita@example.test', false],
 ]) {
   await t.test(name, async () => {
     let posted = 0, reserved = 0, before = 0, cancelled = 0, reviewed;
     const Component = runInNewContext(code, {
       React: { createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }) },
       useState: v => [v, () => {}], useRef: v => ({ current: v }), useEffect: () => {}, useCallback: fn => fn,
       statusLabel: v => v, useProjectResolvedConfig: () => ({ config: null }),
       useNativeMentionsCapability: () => mentionsEnabled,
       createNativeCreateIntent: () => ({ keyFor: () => { reserved++; return 'intent'; }, cancel: () => { cancelled++; } }),
       api: { post: () => { posted++; throw Error('No create permitted'); } },
       X: () => null, PersonAvatar: () => null, TemplatePickerModal: () => null, AppDialog: () => null, TaskFieldMenu: () => null, StatusMark: () => null, PriorityTag: () => null, useDeftyUserId: () => null,
     });
     const tree = Component({
       projectId: 'project', initialTitle: 'Follow up', initialDescription: description,
       defaultStatus: 'todo', defaultPriority: 'p1', defaultAssigneeId: 'owner', defaultDueDate: '2026-10-20',
       onReview: v => { reviewed = v; }, beforeCreate: () => { before++; }, onCreated: () => {}, onClose: () => {},
     });
     const nodes = [];
     const visit = node => {
       if (!node || typeof node !== 'object') return;
       nodes.push(node);
       node.props.children.forEach(visit);
     };
     visit(tree);
     const hint = nodes.find(n => n.props.children.join('').includes('A typed name'));
     assert.equal(Boolean(hint), showHint);
     if (showHint) {
       assert.equal(hint.props.role, 'status');
       assert.match(hint.props.children.join(''), /type @ in its description and choose them from the list/);
     }

     await nodes.find(n => n.type === 'form').props.onSubmit({ preventDefault() {} });
     assert.deepEqual(JSON.parse(JSON.stringify(reviewed)), {
       title: 'Follow up', description, status: 'todo', priority: 'p1', assignee_id: 'owner', due_date: '2026-10-20',
     });
     assert.equal(posted, 0);
     assert.equal(reserved, 0);
     assert.equal(before, 0);
     nodes.find(n => n.type === 'button' && n.props.children.includes('Cancel')).props.onClick();
     assert.equal(cancelled, 0);
   });
 }
});

function sourceOpenFixture(replies){
 const parsed=ts.createSourceFile('open.tsx',readFileSync(new URL('./source-open.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX),fn=parsed.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='AppIntegrationSourceOpen');
 const navigation=ts.transpileModule(readFileSync(new URL('../../../lib/app-integration-source-navigation.ts',import.meta.url),'utf8').replace('export function','function')+'\nappIntegrationSourceHref;', {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const states=[],requests=[],navigated=[];let cursor=0,previous,cleanup;const router={replace:href=>navigated.push(href)},href=runInNewContext(navigation,{URL});
 const Component=runInNewContext(ts.transpileModule('('+fn.getText(parsed).replace(/^export /u,'')+')',{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText,{React:{createElement:(type,props,...children)=>({type,props:{...props,children:children.flat(Infinity)}})},useRouter:()=>router,useState:initial=>{const i=cursor++;if(!(i in states))states[i]=initial;return [states[i],next=>{states[i]=typeof next==='function'?next(states[i]):next;}];},useEffect:(effect,deps)=>{if(!previous||deps.some((v,i)=>v!==previous[i])){cleanup?.();previous=deps;cleanup=effect();}},AbortController,appIntegrationSourceHref:href,api:{fetch:async(path,options)=>{requests.push({path,options});return typeof replies[requests.length-1]==='function'?replies[requests.length-1]():replies[requests.length-1];}}});
 let props={sourceId:'00000000-0000-4000-8000-000000000001',kind:'transfer'};return {requests,navigated,changeSource:id=>{props={...props,sourceId:id};},render:()=>{cursor=0;const nodes=[];const visit=n=>{if(!n||typeof n!=='object')return;nodes.push(n);n.props.children.forEach(visit);};visit(Component(props));return nodes;}};
}
const validSourceHref='/apps/00000000-0000-4000-8000-000000000004/main?'+new URLSearchParams({account_ref:'account',source_store_key:'drafts',source_resource_key:'inbox',source_record_id:'00000000-0000-4000-8000-000000000005',source_digest:'sha256:'+'a'.repeat(64)});
test('Task original source can retry only the same GET and still requires a validated navigation response',async()=>{
 const f=sourceOpenFixture([{ok:false},{ok:true,json:async()=>({href:validSourceHref})}]);f.render();await new Promise(setImmediate);let nodes=f.render();assert.equal(f.requests.length,1);nodes.find(n=>n.type==='button').props.onClick();f.render();await new Promise(setImmediate);f.render();assert.equal(f.requests.length,2);assert.equal(f.requests[0].path,f.requests[1].path);assert.equal(f.requests[0].options.method,undefined);assert.deepEqual(f.navigated,[validSourceHref]);
 const denied=sourceOpenFixture([{ok:true,json:async()=>({href:'javascript:alert(1)'})}]);denied.render();await new Promise(setImmediate);assert.ok(denied.render().some(n=>n.type==='button'));assert.equal(denied.navigated.length,0);
});
test('an aborted original-source response cannot navigate after the source changes',async()=>{
 let finish;const f=sourceOpenFixture([()=>new Promise(resolve=>{finish=resolve;}),{ok:false}]);f.render();f.changeSource('00000000-0000-4000-8000-000000000002');f.render();finish({ok:true,json:async()=>({href:validSourceHref})});await new Promise(setImmediate);assert.equal(f.requests[0].options.signal.aborted,true);assert.equal(f.navigated.length,0);
});


test('task review stays in a focused panel beside the source and before source settings',()=>{
 const nodes=fixture(true).render();const aside=nodes.find(n=>n.type==='aside');assert.ok(aside,'task controls need a focused side panel');assert.match(aside.props.className,/order-first/);assert.match(aside.props.className,/sticky/);
 const controls=[];const walk=n=>{if(!n||typeof n!=='object')return;controls.push(n);n.props.children.forEach(walk);};walk(aside);assert.ok(controls.some(n=>n.props['aria-label']==='Create from source'));assert.ok(!controls.some(n=>['Access','Knowledge'].includes(n.type?.displayName)));
});


test('capture failures name the problem and open actionable source and destination guidance',()=>{
 const parsed=ts.createSourceFile('capture.tsx',readFileSync(new URL('./knowledge-capture-settings.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX),fn=parsed.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='KnowledgeCaptureSettings');
 const code=ts.transpileModule('('+fn.getText(parsed).replace(/^export /u,'')+')',{compilerOptions:{target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText;
 const policy={enabled:true,destination:{scope:'user',space_id:null},history_days:30,include_bulk:false,excluded_senders:[],excluded_folders:[]},states=[{policy,progress:{processed:112,captured:7,skipped:103,failed:2}},policy,'',false,false,true,false];let cursor=0,calls=0;
 const Component=runInNewContext(code,{React:{createElement:(type,props,...children)=>({type,props:{...props,children:children.flat(Infinity)}})},useState:()=>{const i=cursor++;return [states[i],value=>{states[i]=typeof value==='function'?value(states[i]):value;}];},useEffect:()=>{},Link:'a',AppIntegrationCapturePolicyInputSchema:{safeParse:()=>({success:true})},api:{fetch:()=>{calls++;throw Error('No request from problem disclosure');}}});
 const render=()=>{cursor=0;const all=[],walk=n=>{if(!n||typeof n!=='object')return;all.push(n);n.props.children.forEach(walk);};walk(Component({source:{},spaces:[],current:()=>true,signal:new AbortController().signal}));return all;};let nodes=render();
 assert.ok(nodes.some(n=>n.props.role==='status'&&n.props.children.join('').includes('2 could not be saved')));assert.ok(!nodes.some(n=>n.props['aria-label']==='Capture problems'));
 nodes.find(n=>n.type==='button'&&n.props.children[0]==='Review capture problems (').props.onClick();nodes=render();assert.ok(nodes.some(n=>n.props['aria-label']==='Capture problems'));assert.ok(nodes.some(n=>n.type==='a'&&n.props.href==='/settings/apps/private-resources'));assert.ok(nodes.some(n=>n.type==='p'&&n.props.children.includes('Private Knowledge')));assert.equal(calls,0);
});

test('assistant selector and notification navigation use owner-readable labels',()=>{
 assert.doesNotMatch(readFileSync(new URL('./integration-access-settings.tsx',import.meta.url),'utf8'),/>Assistant or personal MCP token/);
 assert.match(readFileSync(new URL('./integration-access-settings.tsx',import.meta.url),'utf8'),/>Assistant or connected tool/);
 assert.match(readFileSync(new URL('../../sidebar.tsx',import.meta.url),'utf8'),/name: 'Notifications', href: '\/inbox'/);
});


test('focused Task ignores a saved general Note selection while keeping its reviewed Task path',()=>{for(const [taskOnly,focusedKind] of [[true,undefined],[false,'task']]){const f=fixture(taskOnly,focusedKind,{kind:'note'});let nodes=f.render();const project=nodes.find(n=>n.type==='select');assert.ok(project,'the focused Task project selector must remain visible');assert.equal(nodes.filter(n=>n.type==='select').length,1);project.props.onChange({target:{value:'project'}});nodes=f.render();const review=nodes.find(n=>n.type==='button'&&n.props.children[0]==='Task details and review');assert.ok(review);review.props.onClick();assert.ok(f.render().some(n=>n.type?.displayName==='TaskQuickCreate'));}});
test('focused Knowledge ignores a saved general Note or Task selection and keeps the Knowledge destination',()=>{for(const kind of ['note','task']){const f=fixture(false,'knowledge',{kind});let nodes=f.render();const space=nodes.find(n=>n.type==='select');assert.ok(space,'the focused Knowledge space selector must remain visible');assert.equal(space.props.value,'');space.props.onChange({target:{value:'space'}});nodes=f.render();nodes.find(n=>n.type==='button'&&n.props.children[0]==='Review audience and create').props.onClick();const review=f.render().find(n=>n.type?.displayName==='ReviewedDestination');assert.equal(review.props.input.destination.kind,'knowledge');assert.equal(review.props.input.destination.space_id,'space');}});
test('general source panel retains an existing general destination choice',()=>{const nodes=fixture(false,undefined,{kind:'chat'}).render();assert.equal(nodes.find(n=>n.type==='select').props.value,'chat');});
