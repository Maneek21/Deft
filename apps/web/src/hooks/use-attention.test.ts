import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import {sessionSWRKey,sessionSWRPath,sessionSWRScope,isActiveSessionCacheKey,setActiveSessionCacheScope} from '../lib/session-cache';
const source=readFileSync(new URL('./use-attention.ts',import.meta.url),'utf8'),tree=ts.createSourceFile('attention.ts',source,ts.ScriptTarget.Latest,true);
function nodeNamed(name:string){let found:ts.Node|undefined;const visit=(n:ts.Node)=>{if((ts.isVariableDeclaration(n)||ts.isFunctionDeclaration(n))&&n.name?.getText(tree)===name)found=n;ts.forEachChild(n,visit);};visit(tree);assert.ok(found);return found;}
function compile(code:string,context:Record<string,unknown>){return vm.runInNewContext(ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText,context);}
test('attention pagination keys never share one cache between verified sessions or logout',()=>{
 const node=nodeNamed('getKey') as ts.VariableDeclaration;
 const key=(scope:string|null)=>compile(`(${node.initializer!.getText(tree)})`,{baseQuery:'limit=12',sessionCacheScope:scope,URLSearchParams,sessionSWRKey})(0,null);
 assert.notEqual(key('org:owner:sid-a:1'),key('org:owner:sid-b:2'));
 assert.equal(key(null),null);
 assert.equal(sessionSWRPath(key('org:owner:sid-a:1')),'/api/attention?limit=12');
});
test('attention fetch rejects before I/O and after a held session transition',async()=>{
 const node=nodeNamed('fetchAttention'),scope='org:owner:sid-a:1',key=sessionSWRKey(scope,'/api/attention?limit=12')!;
 let calls=0,resolve!:(value:Response)=>void;
 const read=compile(`(${node.getText(tree)})`,{api:{get:async()=>{calls++;return new Promise<Response>(done=>{resolve=done;});}},sessionSWRPath,sessionSWRScope,isActiveSessionCacheKey});
 setActiveSessionCacheScope(null);await assert.rejects(read(key),/access changed/);assert.equal(calls,0);
 setActiveSessionCacheScope(scope);const held=read(key);setActiveSessionCacheScope('org:other:sid-b:2');resolve(Response.json({items:[{title:'Private old owner'}],counts:{},next_cursor:null}));await assert.rejects(held,/access changed/);
 setActiveSessionCacheScope(scope);const fresh=read(key);resolve(Response.json({items:[],counts:{},next_cursor:null}));assert.equal((await fresh).session_scope,scope);setActiveSessionCacheScope(null);
});
test('attention mutations reject an old session before request and before cache publication',async()=>{
 const scope='org:owner:sid-a:1';let calls=0,published=0,resolve!:(value:Response)=>void;
 const node=nodeNamed('transition') as ts.VariableDeclaration;
 const transition=compile(`(${node.initializer!.getText(tree)})`,{useCallback:(callback:unknown)=>callback,sessionCacheScope:scope,getActiveSessionCacheScope:()=>active,api:{post:async()=>{calls++;return new Promise<Response>(done=>{resolve=done;});}},mutate:async()=>{published++;}});
 let active:string|null=null;await assert.rejects(transition('id','seen'),/access changed/);assert.equal(calls,0);
 active=scope;const held=transition('id','seen');active='org:other:sid-b:2';resolve(Response.json({ok:true}));await assert.rejects(held,/access changed/);assert.equal(published,0);
 active=scope;const fresh=transition('id','seen');resolve(Response.json({ok:true}));await fresh;assert.equal(published,1);
});
test('an item already gone (404) is dropped quietly: the list refreshes and nothing throws; other failures still throw',async()=>{
 const scope='org:owner:sid-a:1';let published=0,reply:Response=Response.json({error:'Not found'},{status:404});
 const node=nodeNamed('transition') as ts.VariableDeclaration;
 const transition=compile(`(${node.initializer!.getText(tree)})`,{useCallback:(callback:unknown)=>callback,sessionCacheScope:scope,getActiveSessionCacheScope:()=>scope,api:{post:async()=>reply},mutate:async()=>{published++;}});
 assert.equal(await transition('gone-id','seen'),null);assert.equal(published,1,'the list refreshes so the gone row leaves');
 reply=Response.json({error:'Server error'},{status:500});await assert.rejects(transition('id','seen'),/Server error/);assert.equal(published,1);
});
test('a 404 for an old session is refused, whether the session changed before the refresh or during it',async()=>{
 const scope='org:owner:sid-a:1';let active:string|null=scope,published=0,resolve!:(value:Response)=>void,during:(()=>void)|null=null;
 const node=nodeNamed('transition') as ts.VariableDeclaration;
 const transition=compile(`(${node.initializer!.getText(tree)})`,{useCallback:(callback:unknown)=>callback,sessionCacheScope:scope,getActiveSessionCacheScope:()=>active,api:{post:async()=>new Promise<Response>(done=>{resolve=done;})},mutate:async()=>{published++;during?.();}});
 const held=transition('gone-id','seen');active='org:other:sid-b:2';resolve(Response.json({error:'Not found'},{status:404}));await assert.rejects(held,/access changed/);assert.equal(published,0,'no refresh for an old session');
 active=scope;during=()=>{active='org:other:sid-b:2';};const refreshing=transition('gone-id','seen');resolve(Response.json({error:'Not found'},{status:404}));await assert.rejects(refreshing,/access changed/);assert.equal(published,1);
});
test('feedback on an item already gone (404) is dropped quietly too; other failures still throw',async()=>{
 const scope='org:owner:sid-a:1';let published=0,reply:Response=Response.json({error:'Not found'},{status:404});
 const node=nodeNamed('feedback') as ts.VariableDeclaration;
 const feedback=compile(`(${node.initializer!.getText(tree)})`,{useCallback:(callback:unknown)=>callback,sessionCacheScope:scope,getActiveSessionCacheScope:()=>scope,api:{post:async()=>reply},mutate:async()=>{published++;}});
 assert.equal(await feedback('gone-id','not_for_me'),undefined);assert.equal(published,1,'the list refreshes so the gone row leaves');
 reply=Response.json({error:'Server error'},{status:500});await assert.rejects(feedback('id','not_urgent'),/Could not save attention feedback/);assert.equal(published,1);
});
