import assert from 'node:assert/strict';
import test from 'node:test';
import { HIGHLIGHTS } from '@deft/shared';
import { over, ratio, resolve, SURFACES, tokensFor } from '../ui-tests/theme-tokens';
import { renderExperienceView, clearExperienceView, flushExperienceInputs, suspendExperienceView, EXPERIENCE_RENDERER_CSS, type ExperienceUiEvent, type ExperienceDocumentContext } from './app-experience-renderer';
import type { ExperienceView, ExperienceNode } from './app-experience-bridge';

// Minimal DOM seam exercises native event delivery and replacement, rather than CSS.
class Element {
  children: Element[] = []; dataset: Record<string, string> = {}; value = ''; placeholder = '';
  className = ''; textContent = ''; type = ''; disabled = false; scrollTop = 0;
  style: Record<string,string> = {};
  selectionStart: number | null = 0; selectionEnd: number | null = 0;
  classList = { add() {}, toggle() {} };
  listeners = new Map<string, ((event?: unknown) => void)[]>();
  constructor(readonly tag: string) {}
  get tagName() { return this.tag.toUpperCase(); }
  get firstElementChild() { return this.children[0]; }
  replaceChild(next: Element, old: Element) { this.children[this.children.indexOf(old)] = next; }
  append(...children: Element[]) { this.children.push(...children); }
  prepend(...children: Element[]) { this.children.unshift(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
  attributes = new Map<string,string>();
  setAttribute(name:string,value:string) { this.attributes.set(name,value); }
  removeAttribute(name:string) { this.attributes.delete(name); }
  getAttribute(name:string) { return this.attributes.get(name) ?? null; }
  addEventListener(name: string, callback: (event?: unknown) => void) { this.listeners.set(name, [...this.listeners.get(name) ?? [], callback]); }
  fire(name: string, event?: unknown) { this.listeners.get(name)?.forEach(callback => callback(event)); }
  focus() { dom.activeElement = this; }
  setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; }
  contains(element: Element): boolean { return this.children.some(child => child === element || child.contains(element)); }
  querySelectorAll(selector: string): Element[] {
    const children = this.children.flatMap(child => [child, ...child.querySelectorAll('*')]);
    if (selector === '*') return children;
    return children.filter(child => selector === '[data-scroll-key]' ? child.dataset.scrollKey !== undefined
      : selector.startsWith('input[') ? ['input', 'textarea'].includes(child.tag) && child.dataset.focusKey !== undefined
      : child.dataset.focusKey !== undefined);
  }
}
class Input extends Element {}
class Textarea extends Element {}
const dom = { activeElement: null as Element | null,
  createElement: (tag: string) => tag === 'input' ? new Input(tag) : tag === 'textarea' ? new Textarea(tag) : new Element(tag) };
const view = (value: string): ExperienceView => ({ root: { kind: 'stack', id: 'root', children: [
  { kind: 'input', id: 'query', label: 'Query', value }, { kind: 'button', id: 'clear', label: 'Clear' },
] } });

test('trusted field mounts are negotiated and callbacks are fenced on replacement, suspension and clear',()=>{
  const saved=new Map(['document','HTMLElement','HTMLInputElement','HTMLTextAreaElement'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  Object.assign(globalThis,{document:dom,HTMLElement:Element,HTMLInputElement:Input,HTMLTextAreaElement:Textarea});
  try{
    const container=new Element('div') as unknown as HTMLElement,contexts:Array<{signal:AbortSignal;current:()=>boolean}>=[];
    let mounts=0,disposed=0;const selected:ExperienceView={schema_version:'deft.experience_view.v2',capabilities:['richtext_field.v1'],root:{kind:'richtext_field',id:'body',label:'Body',
      profile:{profile_version:'deft.richtext_field.v1',format:'safe_compose_html',max_characters:4096,max_bytes:16384,links:'host_validated',inline_images:'none'},value:{html:'<p>  text</p>',plain_text:'  text'}}};
    const options={capabilities:['richtext_field.v1'] as const,mountControl:(_node:unknown,_wrap:HTMLElement,_emit:unknown,context:{signal:AbortSignal;current:()=>boolean})=>{mounts++;contexts.push(context);return()=>{disposed++;};}};
    renderExperienceView(container,selected,()=>{},options);assert.equal(mounts,1);assert.equal(contexts[0].current(),true);
    renderExperienceView(container,selected,()=>{},options);assert.equal(disposed,1);assert.equal(contexts[0].current(),false);assert.equal(contexts[0].signal.aborted,true);
    suspendExperienceView(container);assert.equal(contexts[1].current(),false);assert.equal(disposed,2);
    renderExperienceView(container,selected,()=>{},options);clearExperienceView(container);assert.equal(disposed,3);assert.equal(contexts[2].signal.aborted,true);
    renderExperienceView(container,selected,()=>{},{});assert.equal(mounts,3);
    renderExperienceView(container,{...selected,root:{...selected.root,value:{html:'<p>other</p>',plain_text:'different'}}} as ExperienceView,()=>{},options);assert.equal(mounts,3);
  }finally{for(const [key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}}
});

test('resource documents resolve through the host, reject late bodies and dispose on suspension and clear', async () => {
  const saved = new Map(['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, { document: dom, HTMLElement: Element, HTMLInputElement: Input, HTMLTextAreaElement: Textarea });
  const container = new Element('div') as unknown as HTMLElement;
  const recordId = '11111111-1111-4111-8111-111111111111';
  const resourceView: ExperienceView = { schema_version: 'deft.experience_view.v2', capabilities: ['resource_document.v1'],
    root: { kind: 'resource_document', id: 'body', profile_version: 'deft.resource_document.v1', resource_key: 'messages', record_id: recordId } };
  let resolve!: (document: Extract<ExperienceView['root'], { kind: 'document' }>) => void;
  const body = { kind: 'document' as const, id: 'resolved_body', format: 'plain' as const, content: '<script>literal body</script>' };
  let signal!: AbortSignal, disposed = 0, enhanced = 0;
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  try {
    const options = { capabilities: ['resource_document.v1'] as const, resourceKeys: ['messages'],
      resolveResourceDocument: async (node: any, context: any) => {
        assert.equal(node.record_id, recordId); assert.equal(node.resource_key, 'messages'); signal = context.signal;
        return new Promise<Extract<ExperienceView['root'], { kind: 'document' }>>(done => { resolve = done; });
      },
      enhanceResourceDocument: (_node: any, resolved: any, wrapper: HTMLElement, context: any) => {
        assert.equal(resolved.content, body.content); assert.equal(context.current(), true);
        assert.equal((wrapper as unknown as Element).children[0].textContent, body.content);
        enhanced++; return () => { disposed++; };
      } };
    renderExperienceView(container, resourceView, () => undefined, options); await tick();
    const retired = (container as unknown as Element).children[0];
    renderExperienceView(container, view('New view'), () => undefined);
    assert.equal(signal.aborted, true); resolve(body); await tick();
    assert.equal(enhanced, 0); assert.equal(retired.textContent, 'Loading document…');
    renderExperienceView(container, resourceView, () => undefined, options); await tick(); resolve(body); await tick();
    assert.equal(enhanced, 1); suspendExperienceView(container); assert.equal(signal.aborted, true); assert.equal(disposed, 1);
    renderExperienceView(container, resourceView, () => undefined, options); await tick(); resolve(body); await tick();
    clearExperienceView(container); assert.equal(disposed, 2); clearExperienceView(container); assert.equal(disposed, 2);
    renderExperienceView(container, resourceView, () => undefined); assert.equal((container as unknown as Element).children.length, 0);
  } finally {
    clearExperienceView(container);
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
  }
});

test('native click acknowledges authority wait immediately and unlocks after failure without changing body', async () => {
  const saved=new Map(['document','HTMLElement','HTMLInputElement','HTMLTextAreaElement'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  Object.assign(globalThis,{document:dom,HTMLElement:Element,HTMLInputElement:Input,HTMLTextAreaElement:Textarea});
  const container=new Element('div') as unknown as HTMLElement;
  let reject!: (reason: Error) => void;
  const pending=new Promise<void>((_resolve,fail)=>{reject=fail;});
  try {
    renderExperienceView(container,view('Kept text'),()=>pending);
    const nodes=(container as unknown as Element).querySelectorAll('[data-focus-key]');
    const button=nodes.find(node=>node.tag==='button')!; const input=nodes.find(node=>node.tag==='input')!;
    button.fire('click'); assert.equal(button.disabled,true); assert.equal(button.getAttribute('aria-busy'),'true'); assert.equal(input.value,'Kept text');
    reject(Error('APP_STALE')); await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(button.disabled,false); assert.equal(button.getAttribute('aria-busy'),null); assert.equal(input.value,'Kept text');
  } finally { clearExperienceView(container);for(const[key,descriptor]of saved)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key); }
});

test('resource print controls never print cached private bytes without current host authority', async () => {
  const saved = new Map(['document', 'window', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let frames = 0, prints = 0, opened = 0, denied = 0;
  const printDom = { ...dom, body: { append(frame: Element) { frame.fire('load'); } },
    createElement(tag: string) {
      const element = dom.createElement(tag);
      if (tag === 'iframe') {
        frames++;
        Object.assign(element, { contentWindow: { addEventListener() {}, focus() {}, print() { prints++; } } });
      }
      return element;
    } };
  Object.assign(globalThis, { document: printDom, window: { open() { opened++; }, setTimeout() { return 0; } },
    HTMLElement: Element, HTMLInputElement: Input, HTMLTextAreaElement: Textarea });
  const container = new Element('div') as unknown as HTMLElement;
  try {
    for (const linked of [false, true]) for (const rejected of [false, true]) {
      const resource = { kind: 'resource_document' as const, id: 'body', profile_version: 'deft.resource_document.v1' as const,
        resource_key: 'messages', record_id: '11111111-1111-4111-8111-111111111111', printable: true,
        ...(linked ? { print_control_id: 'print_body' } : {}) };
      const current: ExperienceView = { schema_version: 'deft.experience_view.v2', capabilities: ['resource_document.v1'],
        root: linked ? { kind: 'stack', id: 'root', children: [{ kind: 'button', id: 'print_body', label: 'Print' }, resource] } : resource };
      renderExperienceView(container, current, () => assert.fail('Printing must not emit an app action'), {
        capabilities: ['resource_document.v1'], resourceKeys: ['messages'],
        resolveResourceDocument: async () => ({ kind: 'document', id: 'resolved', format: 'plain', content: 'Private cached body' }),
        ...(rejected ? { printDocument: () => { denied++; return false; } } : {}),
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      const button = (container as unknown as Element).querySelectorAll('*').find(element => element.tag === 'button');
      assert.ok(button); button.fire('click');
      assert.equal(frames, 0); assert.equal(prints, 0); assert.equal(opened, 0);
    }
    assert.equal(denied, 2, 'Both direct and linked controls defer to the host denial');
    // Exercise the real print sink too: legacy authored documents retain their
    // ordinary printable fallback, proving the frame/print spies are live.
    renderExperienceView(container, { root: { kind: 'document', id: 'legacy', format: 'plain', content: 'Authored receipt', printable: true } }, () => undefined);
    (container as unknown as Element).querySelectorAll('*').find(element => element.tag === 'button')!.fire('click');
    assert.equal(frames, 1); assert.equal(prints, 1); assert.equal(opened, 0);
  } finally {
    clearExperienceView(container);
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
  }
});

test('linked native print uses only current validated view and never emits an App event', () => {
 const saved=new Map(['document','HTMLElement','HTMLInputElement','HTMLTextAreaElement'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 Object.assign(globalThis,{document:dom,HTMLElement:Element,HTMLInputElement:Input,HTMLTextAreaElement:Textarea});
 const container=new Element('div') as unknown as HTMLElement; let prints=0,events=0;
 const document={kind:'document' as const,id:'body',format:'plain' as const,content:'Current receipt',printable:true,print_control_id:'print_body'};
 const current:ExperienceView={root:{kind:'stack',id:'root',children:[{kind:'button',id:'print_body',label:'Print'},document]}};
 try {
  const options={printDocument:(node:{content:string})=>{assert.equal(node.content,'Current receipt');prints++;return true;}};
  renderExperienceView(container,current,()=>{events++;},options);
  const button=(container as unknown as Element).querySelectorAll('[data-focus-key]').find(node=>node.tag==='button')!;
  button.fire('click');assert.equal(prints,1);assert.equal(events,0);
  renderExperienceView(container,view('different document'),()=>{events++;});button.fire('click');assert.equal(prints,1,'retired print controls cannot print a stale snapshot');
  renderExperienceView(container,{root:document},()=>{events++;},options);assert.equal((container as unknown as Element).children.length,0,'mismatched linked view fails closed');
 }finally{clearExperienceView(container);for(const[key,descriptor]of saved)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
});

test('plain document rendering uses literal text and never creates executable or remote media elements',()=>{
 const saved=new Map(['document','HTMLElement','HTMLInputElement','HTMLTextAreaElement'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 Object.assign(globalThis,{document:dom,HTMLElement:Element,HTMLInputElement:Input,HTMLTextAreaElement:Textarea});
 const container=new Element('div') as unknown as HTMLElement,content='<img src="https://tracker.example.test/pixel" onerror="alert(1)"><script>alert(1)</script>\nSecond line';
 try{
  renderExperienceView(container,{root:{kind:'document',id:'body',format:'plain',content,truncated:true}},()=>undefined);
  const nodes=(container as unknown as Element).querySelectorAll('*');assert.equal(nodes.find(node=>node.className==='ex-safe-document')?.textContent,content);
  assert.equal(nodes.some(node=>['img','script','iframe','a'].includes(node.tag)),false);assert.ok(nodes.some(node=>/partial|truncat|part/i.test(node.textContent)));
 }finally{clearExperienceView(container);for(const [key,descriptor]of saved)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
});

test('native typing coalesces, preserves pending caret, flushes before clear, and retires buffers', async () => {
  const saved = new Map(['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, { document: dom, HTMLElement: Element, HTMLInputElement: Input, HTMLTextAreaElement: Textarea });
  const container = new Element('div') as unknown as HTMLElement;
  const events: ExperienceUiEvent[] = [], emit = (event: ExperienceUiEvent) => events.push(event);
  const field = () => (container as unknown as Element).querySelectorAll('input[data-focus-key]')[0]!;
  try {
    renderExperienceView(container, view(''), emit);
    const originalInput = field(); field().focus(); field().value = 'la'; field().setSelectionRange(2, 2); field().fire('input');
    renderExperienceView(container, view(''), emit);
    assert.equal(field(), originalInput, 'native input DOM identity survives view replacement'); assert.equal(field().value, 'la'); assert.equal(field().selectionStart, 2); assert.equal(dom.activeElement, originalInput);
    field().value = 'lXa'; field().setSelectionRange(2, 2); field().fire('input');
    renderExperienceView(container, view(''), emit);
    assert.equal(field(), originalInput); assert.equal(field().value, 'lXa'); assert.equal(field().selectionStart, 2);
    field().value = 'launch'; field().fire('input');
    await new Promise(resolve => setTimeout(resolve, 240));
    assert.deepEqual(events, [{ kind: 'input', node_id: 'query', value: 'launch' }]);
    field().value = 'draft'; field().fire('input');
    const button = (container as unknown as Element).querySelectorAll('[data-focus-key]').find(element => element.tag === 'button')!;
    button.fire('click');
    assert.deepEqual(events.slice(-2), [{ kind: 'input', node_id: 'query', value: 'draft' }, { kind: 'click', node_id: 'clear' }]);
    renderExperienceView(container, view(''), emit); assert.equal(field().value, '');
    renderExperienceView(container, view('loaded draft'), emit); assert.equal(field().value, 'loaded draft');
    field().value = 'last edit before hiding'; field().fire('input'); flushExperienceInputs(container);
    assert.deepEqual(events.at(-1),{kind:'input',node_id:'query',value:'last edit before hiding'});
    suspendExperienceView(container);
    renderExperienceView(container, view('loaded draft'), emit);
    assert.equal(field().value, 'last edit before hiding', 'held delivery cannot restore an older author value');
    renderExperienceView(container, view('last edit before hiding'), emit);
    field().value = 'continued typing after resume'; field().fire('input'); flushExperienceInputs(container);
    renderExperienceView(container, view('last edit before hiding'), emit);
    assert.equal(field().value, 'continued typing after resume', 'late earlier acknowledgement cannot overwrite a later flushed edit');
    renderExperienceView(container, view('continued typing after resume'), emit);
    renderExperienceView(container, view(''), emit);
    assert.equal(field().value, '', 'matching author acknowledgement releases the overlay for Clear');
    field().value = 'private pending value'; field().fire('input'); flushExperienceInputs(container);
    suspendExperienceView(container); clearExperienceView(container);
    renderExperienceView(container, view('fresh session'), emit);
    assert.equal(field().value, 'fresh session', 'terminal clearing while suspended removes every old-session overlay');
    field().value = 'must retire'; field().fire('input'); clearExperienceView(container);
    const count = events.length; await new Promise(resolve => setTimeout(resolve, 240)); assert.equal(events.length, count);
  } finally {
    clearExperienceView(container); dom.activeElement = null;
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
  }
});


test('closed select/check/more icons render native buttons and retain metadata-only click routing',async()=>{
 const original=globalThis.document;Object.assign(globalThis,{document:{...dom,createElementNS:(_namespace:string,tag:string)=>new Element(tag)},HTMLElement:Element,HTMLInputElement:Input,HTMLTextAreaElement:Textarea});
 const container=new Element('div') as unknown as HTMLElement,events:ExperienceUiEvent[]=[];
 try{for(const icon of ['select','check','more'] as const){
  renderExperienceView(container,{root:{kind:'button',id:'selection',label:'Select record',variant:'list',eyebrow:'Sender',meta:'Today',description:'Snippet',icon,selected:icon==='check'}},event=>{events.push(event);});
  const button=(container as unknown as Element).querySelectorAll('*').find(element=>element.tag==='button')!;
  const svg=button.children.find(element=>element.tag==='svg')!;assert.equal(svg.getAttribute('aria-hidden'),'true');assert.ok(svg.children[0].getAttribute('d'));assert.equal(button.dataset.icon,icon);assert.equal(button.getAttribute('aria-pressed'),String(icon==='check'));
  button.fire('click');await Promise.resolve();assert.deepEqual(events.at(-1),{kind:'click',node_id:'selection'});
 }}finally{clearExperienceView(container);Object.assign(globalThis,{document:original});}
});

test('toolbar buttons retain descriptions and disabled reasons as tooltips without expanding compact labels',()=>{
 const original=globalThis.document;Object.assign(globalThis,{document:dom,HTMLElement:Element,HTMLInputElement:Input,HTMLTextAreaElement:Textarea});
 const container=new Element('div') as unknown as HTMLElement;
 try{for(const disabled of [false,true]){
  renderExperienceView(container,{root:{kind:'stack',id:'toolbar',layout:'toolbar',children:[{kind:'button',id:'compose',label:'Compose',description:disabled?'Choose a connected account first.':'Start a new message.',disabled},{kind:'button',id:'row',label:'Saved message',variant:'list',description:'Keep this visible snippet.'}]}},()=>{});
  const buttons=(container as unknown as Element).querySelectorAll('*').filter(element=>element.tag==='button');
  assert.equal(buttons[0].children.some(child=>child.className==='ex-button-description'),false);assert.equal(buttons[0].getAttribute('aria-description'),disabled?'Choose a connected account first.':'Start a new message.');assert.equal((buttons[0] as unknown as HTMLButtonElement).title,`Compose: ${buttons[0].getAttribute('aria-description')}`);assert.equal(buttons[0].disabled,disabled);
  assert.equal(buttons[1].children.find(child=>child.className==='ex-button-description')?.textContent,'Keep this visible snippet.');
 }
 renderExperienceView(container,{root:{kind:'button',id:'card',label:'Message card',description:'Keep the card description.'}},()=>{});assert.equal((container as unknown as Element).querySelectorAll('*').find(child=>child.className==='ex-button-description')?.textContent,'Keep the card description.');
 }finally{clearExperienceView(container);Object.assign(globalThis,{document:original});}
});


test('menu dispatch rejects disabled parents/items, foreign IDs and callbacks from replaced or suspended views',()=>{
 const saved=new Map(['document','HTMLElement','HTMLInputElement','HTMLTextAreaElement'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 Object.assign(globalThis,{document:dom,HTMLElement:Element,HTMLInputElement:Input,HTMLTextAreaElement:Textarea});
 try{
  const container=new Element('div') as unknown as HTMLElement,events:ExperienceUiEvent[]=[],selects:Array<(id:string)=>unknown>=[];
  const menu={kind:'menu' as const,id:'actions',label:'Actions',items:[{id:'allowed',label:'Allowed'},{id:'disabled',label:'Disabled',disabled:true}]};
  const options={capabilities:['menu.v1'] as const,mountMenu:(_node:unknown,_wrapper:HTMLElement,select:(id:string)=>unknown)=>{selects.push(select);}};
  const view=(disabled=false):ExperienceView=>({schema_version:'deft.experience_view.v2',capabilities:['menu.v1'],root:{...menu,disabled}});
  renderExperienceView(container,view(true),event=>events.push(event),options);selects[0]('allowed');assert.equal(events.length,0);
  renderExperienceView(container,view(),event=>events.push(event),options);selects[1]('disabled');selects[1]('foreign');selects[0]('allowed');assert.equal(events.length,0);
  selects[1]('allowed');assert.deepEqual(events,[{kind:'click',node_id:'allowed'}]);
  suspendExperienceView(container);selects[1]('allowed');assert.equal(events.length,1);
  renderExperienceView(container,view(),event=>events.push(event),options);clearExperienceView(container);selects[2]('allowed');assert.equal(events.length,1);
 }finally{for(const [key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}}
});


test('trusted unchanged reader retains its delayed read across unrelated renders',async()=>{
 const saved=new Map(['document','HTMLElement','HTMLInputElement','HTMLTextAreaElement'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));Object.assign(globalThis,{document:dom,HTMLElement:Element,HTMLInputElement:Input,HTMLTextAreaElement:Textarea});
 const container=new Element('div')as unknown as HTMLElement;let release!:(node:Extract<ExperienceNode,{kind:'document'}>)=>void,reads=0,mounts=0,disposed=0;const contexts:ExperienceDocumentContext[]=[];
 const node={kind:'record_document' as const,id:'body',profile_version:'deft.record_document.v1' as const,store_key:'drafts',resource_key:'inbox',record_id:'11111111-1111-4111-8111-111111111111',content_digest:'sha256:'+'a'.repeat(64)},view={schema_version:'deft.experience_view.v2' as const,capabilities:['record_document.v1' as const],root:node};
 const options={capabilities:['record_document.v1' as const],storeKeys:['drafts'],resourceKeys:['inbox'],recordDocumentScope:()=> 'trusted-account-exposure',resolveRecordDocument:async(_node:Extract<ExperienceNode,{kind:'record_document'}>,context:ExperienceDocumentContext)=>{reads++;contexts.push(context);return new Promise<Extract<ExperienceNode,{kind:'document'}>>(done=>{release=done;});},enhanceRecordDocument:()=>{mounts++;return()=>disposed++;}};
 try{renderExperienceView(container,view,()=>{},options);await Promise.resolve();await Promise.resolve();const wrapper=(container as unknown as Element).children[0];renderExperienceView(container,view,()=>{},options);await Promise.resolve();assert.equal(reads,1);assert.equal(contexts[0].current(),true);assert.equal(contexts[0].signal.aborted,false);assert.equal((container as unknown as Element).children[0],wrapper);release({kind:'document',id:'body',format:'plain',content:'Exact current source'});await new Promise<void>(done=>setImmediate(done));assert.equal(mounts,1);clearExperienceView(container);assert.equal(disposed,1);assert.equal(contexts[0].current(),false);}
 finally{clearExperienceView(container);for(const [key,descriptor]of saved)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
});
test('status and progress text nodes are announced politely and icon buttons expose their label',()=>{
 const original=globalThis.document;Object.assign(globalThis,{document:{...dom,createElementNS:(_namespace:string,tag:string)=>new Element(tag)},HTMLElement:Element,HTMLInputElement:Input,HTMLTextAreaElement:Textarea});
 const container=new Element('div') as unknown as HTMLElement;
 try{
  renderExperienceView(container,{root:{kind:'stack',id:'root',children:[
    {kind:'text',id:'status',text:'Workspace updated.'},
    {kind:'text',id:'sync_progress',text:'Refreshing…'},
    {kind:'text',id:'save_notice',text:'Draft saved.'},
    {kind:'text',id:'body',text:'Ordinary text.'},
    {kind:'button',id:'refresh',label:'Refresh',icon:'refresh'},
  ]}},()=>undefined);
  const nodes=(container as unknown as Element).querySelectorAll('*');
  const byText=(text:string)=>nodes.find(node=>node.textContent===text)!;
  for(const text of ['Workspace updated.','Refreshing…','Draft saved.']){
   const node=byText(text);assert.equal(node.getAttribute('role'),'status',text);assert.equal(node.getAttribute('aria-live'),'polite',text);
  }
  assert.equal(byText('Ordinary text.').getAttribute('role'),null,'ordinary prose is not a live region');
  assert.equal(nodes.find(node=>node.tag==='button')!.getAttribute('aria-label'),'Refresh');
 }finally{clearExperienceView(container);Object.assign(globalThis,{document:original});}
});

test('Enter in a search input flushes the typed value and activates the adjacent search control',()=>{
 const saved=new Map(['document','HTMLElement','HTMLInputElement','HTMLTextAreaElement'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 Object.assign(globalThis,{document:{...dom,createElementNS:(_namespace:string,tag:string)=>new Element(tag)},HTMLElement:Element,HTMLInputElement:Input,HTMLTextAreaElement:Textarea});
 const container=new Element('div') as unknown as HTMLElement,events:ExperienceUiEvent[]=[];
 try{
  renderExperienceView(container,{root:{kind:'stack',id:'root',layout:'toolbar',children:[
    {kind:'input',id:'query',label:'Search',value:'',appearance:'search'},
    {kind:'button',id:'search',label:'Search',icon:'search'},
  ]}},event=>{events.push(event);});
  const input=(container as unknown as Element).querySelectorAll('input[data-focus-key]')[0]!;
  input.value='quarterly plan';input.fire('input');input.fire('keydown',{key:'Enter',keyCode:229});
  assert.deepEqual(events,[],'the Enter that accepts a word from an input method does not search (Safari tells it by the key code alone)');
  input.fire('keydown',{key:'Enter'});
  assert.deepEqual(events,[{kind:'input',node_id:'query',value:'quarterly plan'},{kind:'click',node_id:'search'}],
   'Enter flushes the pending search text before activating the search control');
 }finally{clearExperienceView(container);for(const[key,descriptor]of saved)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
});

test('shared renderer styles use Obsidian tokens, wrap reader headings and expose skeleton and attachment surfaces',()=>{
 for(const legacy of ['#1e293b','#f8fafc','#64748b','#2563eb','#eff6ff','#cbd5e1'])assert.equal(EXPERIENCE_RENDERER_CSS.includes(legacy),false,legacy);
 for(const token of ['var(--on-surface','var(--on-surface-variant','var(--surface)','var(--surface-container-low)','var(--surface-container)','var(--primary)','var(--primary-container)','var(--on-primary-container)','var(--border-default)','var(--accent-subtle)'])assert.ok(EXPERIENCE_RENDERER_CSS.includes(token),token);
 assert.match(EXPERIENCE_RENDERER_CSS,/\.ex-stack-document\s*>\s*\.ex-stack-toolbar\s*>\s*\.ex-text-heading\{[^}]*white-space:normal/);
 const headingRule=/\.ex-stack-document\s*>\s*\.ex-stack-toolbar\s*>\s*\.ex-text-heading\{([^}]*)\}/u.exec(EXPERIENCE_RENDERER_CSS)?.[1]??'';
 assert.ok(headingRule,'the document toolbar heading rule is present');
 assert.doesNotMatch(headingRule,/-webkit-line-clamp|display:-webkit-box/u,'the full subject must be able to wrap');
 assert.match(headingRule,/white-space:normal/u);assert.match(headingRule,/overflow-wrap:anywhere/u);
 assert.match(EXPERIENCE_RENDERER_CSS,/@media\(max-width:480px\)/);
 assert.match(EXPERIENCE_RENDERER_CSS,/@container\(max-width:480px\)/);
 assert.match(EXPERIENCE_RENDERER_CSS,/\.ex-document-view\[aria-busy="true"\]\{[^}]*linear-gradient/);
 assert.match(EXPERIENCE_RENDERER_CSS,/\.ex-document-view\[aria-busy="true"\]\{[^}]*animation:shimmer 1\.5s ease infinite/);
 assert.match(EXPERIENCE_RENDERER_CSS,/\.ex-attachment-chip\{[^}]*background:var\(--surface-container-low\)/);
 assert.match(EXPERIENCE_RENDERER_CSS,/\.ex-attachment-name\{[^}]*overflow-wrap:anywhere/);
});

test('primary action tokens keep small button text at 4.5:1 in both themes',()=>{
 const contrast=(foreground:string,background:string)=>{
  const luminance=(value:string)=>{const channels=(value.replace('#','').match(/../gu)??[]).map(channel=>Number.parseInt(channel,16)/255)
   .map(channel=>channel<=0.03928?channel/12.92:Math.pow((channel+0.055)/1.055,2.4));
   return 0.2126*channels[0]+0.7152*channels[1]+0.0722*channels[2];};
  const first=luminance(foreground),second=luminance(background);
  return (Math.max(first,second)+0.05)/(Math.min(first,second)+0.05);
 };
 // Fill, hover and white text come from the page together (ui-tests/highlight.test.ts measures them in all six
 // highlights); with no tokens on the page the fixed fallbacks are used together.
 const fallback=(name:string,token:string)=>{
  const found=[...EXPERIENCE_RENDERER_CSS.matchAll(new RegExp(`--${name}:var\\(--${token},(#[0-9a-fA-F]{6})\\)`,'gu'))].map(match=>match[1]);
  assert.equal(found.length,1,`${name} is one declaration, of --${token} with a fallback`);
  assert.equal(EXPERIENCE_RENDERER_CSS.split(`--${name}:`).length,2,`nothing sets ${name} again`);
  return found[0];
 };
 const fill=fallback('ex-primary-fill','accent-fill'),hover=fallback('ex-primary-hover','accent-hover');
 assert.equal(EXPERIENCE_RENDERER_CSS.split('--ex-primary-text:#FFFFFF').length,2,'white text, once');
 assert.equal(EXPERIENCE_RENDERER_CSS.split('--ex-primary-text:').length,2);
 assert.match(EXPERIENCE_RENDERER_CSS,/\.ex-button-primary:hover:not\(:disabled\),\.deft-experience button\[data-record-primary\]:hover:not\(:disabled\)\s*\{[^}]*background-color:var\(--ex-primary-hover\)/);
 assert.match(EXPERIENCE_RENDERER_CSS,/\.deft-experience button\s*\{[^}]*background:var\(--ex-primary-fill\)[^}]*color:var\(--ex-primary-text\)/);
 assert.ok(contrast('#FFFFFF',fill)>=4.5,`white on ${fill}`);
 assert.ok(contrast('#FFFFFF',hover)>=4.5,`white on hover ${hover}`);
});

test('a ticked row of an app list has the edge of every ticked box',()=>{
 assert.match(EXPERIENCE_RENDERER_CSS,/\[aria-pressed=true\]::before \{ content:'✓'; background:var\(--accent-fill\); border-color:var\(--primary-container\);/u);
});

test('a main button of an app shows its edge on every surface, at rest and under the pointer',()=>{
 const css=EXPERIENCE_RENDERER_CSS;
 const root=/\.deft-experience \{([^}]*)\}/u.exec(css)![1]!;
 const own=Object.fromEntries([...root.matchAll(/(--[\w-]+):((?:[^;(]|\([^)]*\))+)/gu)].map(match=>[match[1]!,match[2]!.trim()]));
 // Every rule that names this main button, in order; the last declaration of each property is what is drawn.
 const drawn=(button:string,hover:boolean)=>{
  const found:Record<string,string>={};
  for(const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)){
   const selectors=rule[1]!.split(/,(?![^(]*\))/u).map(selector=>selector.trim());
   if(!selectors.some(selector=>['button',button].flatMap(name=>[name,...(hover?[`${name}:hover`,`${name}:hover:not(:disabled)`]:[])]).includes(selector.replace('.deft-experience ',''))))continue;
   for(const [property,value] of rule[2]!.split(/;(?![^(]*\))/u).map(line=>line.split(/:(.*)/su).map(part=>part?.trim())))if(property)found[property]=value!;
  }
  return {fill:found['background-color']??found.background!,line:found['border-color']};
 };
 for(const button of ['.ex-button-primary','button[data-record-primary]'])for(const highlight of HIGHLIGHTS)for(const theme of ['light','dark'] as const)for(const hover of [false,true]){
  const tokens={...tokensFor(theme,highlight),...own},{fill,line}=drawn(button,hover);
  assert.equal(fill,hover?'var(--ex-primary-hover)':'var(--ex-primary-fill)',`${button}: its fill`);
  // The button's own border, drawn over its fill: the outermost pixel.
  assert.ok(line,`${button}: a line on the edge${hover?' under the pointer':''}`);
  const edge=over(resolve(tokens,line),resolve(tokens,fill));
  for(const surface of SURFACES)assert.ok(ratio(edge,resolve(tokens,surface))>=3,`${button} ${highlight} ${theme}${hover?' hover':''} on ${surface}: ${ratio(edge,resolve(tokens,surface)).toFixed(2)}`);
 }
});

test('phone document toolbars without a menu put the heading on its own row before wrapping actions',()=>{
 assert.match(EXPERIENCE_RENDERER_CSS,/@media\(max-width:720px\)\{[^@]*\.ex-stack-document>\.ex-stack-toolbar:not\(:has\(\.ex-menu\)\)\{[^}]*flex-direction:column/);
 assert.match(EXPERIENCE_RENDERER_CSS,/\.ex-stack-document>\.ex-stack-toolbar:not\(:has\(\.ex-menu\)\)>\.ex-text-heading\{[^}]*flex:0 0 auto;[^}]*width:100%/);
 assert.match(EXPERIENCE_RENDERER_CSS,/\.ex-stack-document>\.ex-stack-toolbar:not\(:has\(\.ex-menu\)\)>\.ex-stack-horizontal\{[^}]*flex-wrap:wrap/);
});

test('retention never survives changed record digest policy trusted scope suspension or clear',async()=>{
 const saved=new Map(['document','HTMLElement','HTMLInputElement','HTMLTextAreaElement'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));Object.assign(globalThis,{document:dom,HTMLElement:Element,HTMLInputElement:Input,HTMLTextAreaElement:Textarea});
 try{for(const change of ['record','digest','policy','scope','revoked','suspend','clear']){
  const container=new Element('div')as unknown as HTMLElement;let scope:string|undefined='account-session-exposure',reads=0,mounts=0;const contexts:ExperienceDocumentContext[]=[],releases:Array<(value:Extract<ExperienceNode,{kind:'document'}>)=>void>=[];
  const node:Extract<ExperienceNode,{kind:'record_document'}>={kind:'record_document',id:'body',profile_version:'deft.record_document.v1',store_key:'drafts',resource_key:'inbox',record_id:'11111111-1111-4111-8111-111111111111',content_digest:'sha256:'+'a'.repeat(64)};
  const view=()=>({schema_version:'deft.experience_view.v2' as const,capabilities:['record_document.v1' as const],root:{...node}});
  const options={capabilities:['record_document.v1' as const],storeKeys:['drafts'],resourceKeys:['inbox'],recordDocumentScope:()=>scope,resolveRecordDocument:async(_node:Extract<ExperienceNode,{kind:'record_document'}>,context:ExperienceDocumentContext)=>{reads++;contexts.push(context);return new Promise<Extract<ExperienceNode,{kind:'document'}>>(done=>releases.push(done));},enhanceRecordDocument:()=>{mounts++;}};
  renderExperienceView(container,view(),()=>{},options);await Promise.resolve();await Promise.resolve();
  if(change==='record')node.record_id='22222222-2222-4222-8222-222222222222';if(change==='digest')node.content_digest='sha256:'+'b'.repeat(64);if(change==='policy')node.image_policy={store_key:'preferences',record_id:'33333333-3333-4333-8333-333333333333',expected_revision:2,content_digest:'sha256:'+'b'.repeat(64),field:'external_images',automatic_value:'always'};if(change==='scope')scope='other-account-session-exposure';if(change==='revoked')scope=undefined;
  if(change==='suspend')suspendExperienceView(container);else if(change==='clear')clearExperienceView(container);else renderExperienceView(container,view(),()=>{},options);
  assert.equal(contexts[0].signal.aborted,true,change);assert.equal(contexts[0].current(),false,change);releases[0]({kind:'document',id:'body',format:'plain',content:'MUST NOT REVEAL LATE SOURCE'});await new Promise<void>(done=>setImmediate(done));assert.equal((container as unknown as Element).children.some(child=>child.textContent==='MUST NOT REVEAL LATE SOURCE'),false,change);assert.equal(mounts,0,'late previous source must never mount: '+change);assert.ok(reads<=2);clearExperienceView(container);releases.slice(1).forEach(done=>done({kind:'document',id:'body',format:'plain',content:'late'}));
 }}finally{for(const [key,descriptor]of saved)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}
});

test('phone document toolbar becomes a grid so the subject wraps at its real width (N-04)', () => {
  assert.ok(EXPERIENCE_RENDERER_CSS.includes('@media(max-width:720px){.deft-experience .ex-stack-document>.ex-stack-toolbar{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center}'));
  assert.ok(EXPERIENCE_RENDERER_CSS.includes('.deft-experience .ex-stack-document>.ex-stack-toolbar>.ex-text-heading{grid-column:1/-1;grid-row:2;'));
  assert.ok(EXPERIENCE_RENDERER_CSS.includes('.deft-experience .ex-stack-document>.ex-stack-toolbar:has(.ex-menu)') && EXPERIENCE_RENDERER_CSS.includes('flex-wrap:wrap'));
});
test('renderer excludes checkboxes/radios from full-width input rule and keeps checkbox rows 44px (UI-15)', () => {
  // Its weight is that of the class alone, so a search, inline or record field's own rule wins over it.
  assert.match(EXPERIENCE_RENDERER_CSS, /\.deft-experience :where\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\),textarea\) \{[^}]*width:100%/);
  assert.match(EXPERIENCE_RENDERER_CSS, /\.deft-experience label:has\(> input\[type="checkbox"\]\),\.deft-experience label:has\(> input\[type="radio"\]\) \{[^}]*min-height:44px/);
});
