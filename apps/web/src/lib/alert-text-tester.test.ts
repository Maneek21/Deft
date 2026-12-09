import assert from 'node:assert/strict';
import test from 'node:test';
import {messageTextSetting,MESSAGE_TEXT_LABEL} from './push-message-text';

test('checkbox matrix: enablement, workspace capability, and absent or explicit personal choice',()=>{
  assert.equal(MESSAGE_TEXT_LABEL,'Show message text in alerts');
  for(const enabled of [undefined,false,true])for(const workspace of [false,true])for(const choice of [undefined,false,true]){
    const push={...(enabled===undefined?{}:{enabled}),...(choice===undefined?{}:{message_previews:choice})};
    const before=structuredClone(push);
    assert.deepEqual(messageTextSetting(push,workspace),{shown:enabled===true&&workspace,checked:choice!==false});
    assert.deepEqual(push,before,'deriving checkbox state must not mutate stored preferences');
  }
  assert.deepEqual(messageTextSetting(undefined,true),{shown:false,checked:true});
});
test('temporary workspace or alert disabling retains the saved opt-out',()=>{
  const saved={enabled:true,message_previews:false};
  assert.deepEqual(messageTextSetting(saved,true),{shown:true,checked:false});
  assert.deepEqual(messageTextSetting(saved,false),{shown:false,checked:false});
  assert.deepEqual(messageTextSetting({...saved,enabled:false},true),{shown:false,checked:false});
  assert.deepEqual(messageTextSetting(saved,true),{shown:true,checked:false});
});

