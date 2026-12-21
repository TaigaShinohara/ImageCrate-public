import test from 'node:test';
import assert from 'node:assert/strict';
import {checkReply} from '../extension/runtime-validation.js';
import {sessionDefaults} from '../extension/session-state.js';

test('workspace replies must match the request and contain usable state',()=>{
  const state=sessionDefaults({id:'work'});
  const check=data=>checkReply('get','work',{ok:true,data});
  check(state);
  for(const patch of [{id:'other'},{items:[null]},{jobs:[{}]},{ui:{query:42}},{scan:{addedURLs:{}}},{ui:{...state.ui,onlySelected:'false'}},{batch:[]},{selectedURLs:[{}]},{revision:-1}]){
    assert.throws(()=>check({...state,...patch}),/接続/);
  }
  assert.throws(()=>checkReply('get','work',{ok:'false',data:state}),/接続/);
  assert.throws(()=>checkReply('preview-access','work',{ok:true,data:'false'}),/接続/);
  checkReply('preview-access','work',{ok:true,data:false});
});
