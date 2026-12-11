import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBroadcast, parseMentions } from '../src/lib/mentions.js';
import { normalizePlainAgentMentions } from '../src/lib/agent-mention-normalization.js';
const cases = [["blockquote fence","> ```js\n> @all\n> ```",false,false],["blockquote indented code",">     @here",false,false],["list fenced code","- example:\n\n  ```js\n  @all\n  ```",false,false],["list indented code","- example:\n\n      @here",false,false],["nested list fence","- item\n  - ```\n    @channel\n    ```",false,false],["CRLF fence outside ping","```js\r\n@all\r\n```\r\n@here",true,false],["CRLF tilde fence outside ping","~~~js\r\n@here\r\n~~~\r\n@all",false,true],["fence after blockquote ends","> ```\n> @all\n> ```\n\n@here",true,false],["quoted closing code attribute","<code title=\"</code>\">@all</code>",false,false],["quoted closing pre attribute","<pre title=\"</pre>\">@here</pre>",false,false],["HTML mixed case code","<CoDe class=\"example\">@ALL</cOdE>",false,false],["HTML comment","<!-- @all -->",false,false],["legacy blockquote code","> ```\n> <@all|Everyone>\n> ```",false,false],["HTML legacy code","<pre><code><@HERE|Online></code></pre>",false,false],["entity at","&#64;all",false,true],["entity name","@h&#101;re",true,false],["entity email","ops&#64;all.example",false,false],["inline split email","<p>ops<em>@channel</em>.example</p>",false,false],["Unicode left","猫@all",false,false],["Unicode right","@here猫",false,false],["underscore suffix","@all_more",false,false],["hyphen suffix","@here-now",false,false],["multiple ticks","`` use ` @all ``",false,false],["code then legacy","`@here` <@CHANNEL|Everyone>",false,true],["legacy case","<@HeRe|x> <@aLl|x>",true,true],["block boundaries","<p>hello</p><p>@CHANNEL</p>",false,true]];
for (const [label,input,here,all] of cases) test(String(label)+': '+JSON.stringify(input),()=>assert.deepEqual(parseBroadcast(String(input)),{here,all}));
for(const word of ['here','all','channel']) {
test('reserved person '+word,()=>assert.deepEqual(parseMentions('<@'+word.toUpperCase()+'|X> <span data-mention-uuid="'+word.toUpperCase()+'">@'+word+'</span> <@person-z|Zora>').userIds,['person-z']));
test('reserved alias '+word,()=>{
const actual=normalizePlainAgentMentions('@'+word.toUpperCase()+' @cobalt',[{userId:'bot-z',name:word.toUpperCase(),slug:'cobalt'}]);
assert.equal(actual.content,'@'+word.toUpperCase()+' <@bot-z|'+word.toUpperCase()+'>');
assert.deepEqual(actual.resolvedUserIds,['bot-z']);
});
}
test('ambiguous ordinary alias',()=>assert.deepEqual(normalizePlainAgentMentions('@cobalt',[{userId:'bot-a',name:'Cobalt',slug:'a'},{userId:'bot-b',name:'Cobalt',slug:'b'}]).resolvedUserIds,[]));
