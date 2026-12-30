'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const daemon=require('../src/daemon.cjs');
const settings={uiPort:19100};
test('recover a single lost status response only with the expected identity',async()=>{
 let n=0;
 const r=await daemon.inspect(settings,{tcpOpen:async()=>true,read:async()=>++n===1?null:daemon.identity});
 assert.equal(r.state,'current');assert.equal(n,2);assert.equal(r.attempts,2);
});
test('never accept a foreign or unresponsive panel',async()=>{
 for(const bad of [{app:'unrelated'},null]){
  let tries=0;
  const r=await daemon.inspect(settings,{tcpOpen:async()=>true,read:async()=>{tries++;return bad}});
  assert.equal(r.state,'occupied');assert.equal(tries,bad?1:2);
 }
});
test('a live panel with a blocked key cannot be reused or killed',async()=>{
 const entry=require('node:path').resolve(__dirname,'../src/server.cjs');
 const deps={
  tcpOpen:async()=>true,read:async()=>({...daemon.identity,keyReady:false}),
  netstat:async()=>[],listenerPids:()=>[3456],processById:async()=>({cmd:'node "' + entry + '"'}),
  probeGuard:async()=>null,
  kill:()=>assert.fail('stopped live panel'),spawn:()=>assert.fail('started second panel')
 };
 assert.equal((await daemon.inspect(settings,deps)).state,'unavailable');
 await assert.rejects(daemon.ensure({...settings,aiGuard:{port:19101}},deps),/登录密钥/);
});
test('a late status response cannot authorize terminating a live panel',async()=>{
 const p=require('node:path');
 let hits=0,kills=0;
 const removed=await daemon.reclaimStale(settings,{
  netstat:async()=>[],listenerPids:()=>[3456],processById:async()=>({pid:3456,cmd:'node "' + p.join(__dirname,'..','src','server.cjs')+'"'}),
  tcpOpen:async()=>true,read:async()=>++hits===1?null:daemon.identity,kill:()=>{kills++;return true}
 });
 assert.deepEqual(removed,[]);assert.equal(kills,0);assert.equal(hits,2);
});
const guarded={uiPort:19099,aiGuard:{enabled:true}};
function listeners(ui,guard,age=300000){
 const entry=require('node:path').resolve(__dirname,'../src/server.cjs');
 const created=new Date(Date.now()-age).toISOString();
 const killed=[];
 const deps={
  netstat:async()=>[[19099,ui],[19100,guard]].filter(([,pid])=>pid&&!killed.includes(pid))
   .map(([localPort,pid])=>({state:'LISTENING',localPort,pid})),
  processById:async pid=>({pid,cmd:'node "'+entry+'"',created}),
  tcpOpen:async()=>true,read:async()=>null,probeGuard:async()=>null,
  kill:pid=>{killed.push(pid);return true;},spawn:()=>assert.fail('started second panel')
 };
 return {deps,killed};
}
test('a responsive guard preserves its shared PID without authorizing panel reuse',async()=>{
 const {deps,killed}=listeners(401,401);
 deps.probeGuard=async port=>{assert.equal(port,19100);return {ok:false,status:403};};
 await assert.rejects(daemon.ensure(guarded,deps),/未确认新版身份/);
 assert.deepEqual(killed,[]);
});
test('a fresh panel gets startup grace before its guard has bound',async()=>{
 const {deps,killed}=listeners(401,null,1000);
 assert.deepEqual(await daemon.reclaimStale(guarded,deps),[]);
 assert.deepEqual(killed,[]);
});
test('a stale shared PID is reclaimed once and a different live guard cannot mask a stale UI',async()=>{
 for(const guard of [401,402]){
  const {deps,killed}=listeners(401,guard);
  if(guard===402)deps.probeGuard=async()=>({ok:true,status:403});
  const explicit={uiPort:19099,aiGuard:{enabled:true,port:19100}};
  assert.deepEqual(await daemon.reclaimStale(explicit,deps),[{pid:401,port:19099}]);
  assert.deepEqual(killed,[401]);
 }
});
