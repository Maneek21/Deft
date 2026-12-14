import assert from 'node:assert/strict';import test from 'node:test';import {createElement} from 'react';import {renderToStaticMarkup} from 'react-dom/server';import {readFileSync} from 'node:fs';import ts from 'typescript';import {runInNewContext} from 'node:vm';import {createRequire} from 'node:module';
import { KeyboardShortcutList, shortcutGroupsForPlatform } from './keyboard-shortcuts';

test('shortcut help describes the Notifications and chat actions and omits unbound view keys', () => {
  for (const mac of [false, true]) {
    const shortcuts = shortcutGroupsForPlatform(mac).flatMap((group) => group.shortcuts);
    const label = (...keys: string[]) => shortcuts.find((row) => row.keys.join(' ') === keys.join(' '))?.description;
    assert.deepEqual(
      [label('G', 'A'), label(mac ? '⌘' : 'Ctrl', 'Shift', 'M'), label('V', 'B'), label('V', 'L')],
      ['Go to Notifications → Needs you', 'Mark current chat as read', undefined, undefined],
    );
    assert.equal(label('C'), 'Create new task');
    assert.equal(label('↑'), 'Edit last message');
  }
});

test('Email help describes only implemented actions and preserves existing global help',()=>{const normal=renderToStaticMarkup(createElement(KeyboardShortcutList));assert.match(normal,/Command palette/);assert.doesNotMatch(normal,/Compose a new email/);const email=renderToStaticMarkup(createElement(KeyboardShortcutList,{email:true}));for(const action of ['Compose a new email','Focus mail search','Focus next / previous message','Open focused message','Reply to the open message','Close reader More menu'])assert.ok(email.includes(action));assert.doesNotMatch(email,/Send email|Ctrl.*Enter|Delete message/);assert.match(email,/shortcuts pause while typing/);});
test('actual help uses existing focus-trapped AppDialog and scopes Email help to exact native route',()=>{
 const source=ts.createSourceFile('help.tsx',readFileSync(new URL('./keyboard-shortcuts.tsx',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);let component:ts.FunctionDeclaration|undefined;const visit=(n:ts.Node)=>{if(ts.isFunctionDeclaration(n)&&n.name?.getText(source)==='KeyboardShortcuts')component=n;ts.forEachChild(n,visit);};visit(source);assert.ok(component);const require=createRequire(import.meta.url);let path='/email';const AppDialog=()=>null;const context={exports:{},require,usePathname:()=>path,AppDialog,X:()=>null,KeyboardShortcutList};
 const actual=runInNewContext(ts.transpileModule('('+component.getText(source).replace(/^export /u,'')+')',{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText,context);const close=()=>{};const node=actual({open:true,onClose:close});assert.equal(node.type,AppDialog);assert.equal(node.props.open,true);assert.equal(node.props.onClose,close);assert.equal(node.props.headerActions.props['aria-label'],'Close keyboard shortcuts');assert.equal(node.props.children.props.email,true);path='/apps/example/main';assert.equal(actual({open:true,onClose:close}).props.children.props.email,false);
});
