'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createWatchdog}=require('../src/watchdog.cjs');
function setup({full=true,cached=full,verify=async()=>{},failBuild=false}={}){
 const s={controllerPort:57001,mixedPort:57002,fullComputer:full,watchdogCooldownSec:10};
 const calls=[];let running=false,intent='running',current=cached;
 const deps={getIntent:()=>({intent}),log:()=>{},checkEnvDrift:()=>{},configExists:()=>true,
  healthy:async()=>running,ownedProcess:()=>({pid:42}),
  configMatches:settings=>current===settings.fullComputer,
  build:async opts=>{calls.push(['build',opts.resolve]);if(failBuild)throw Error('rebuild');current=opts.settings.fullComputer},
  start:async()=>{calls.push(['start',current]);running=true;return {action:'started',pid:42,notes:[]}},
  verifyAdapter:async()=>{calls.push(['verify']);await verify()},
  onRecoveryFinish:ok=>calls.push(['result',ok])};
 return {s,calls,deps,run:()=>createWatchdog(()=>s,deps),cancel:()=>{intent='stopped'}};
}
test('discard an old TUN-off cache when full capture is requested',async()=>{
 const f=setup({cached:false});await f.run().tick();
 assert.deepEqual(f.calls,[['build',false],['start',true],['verify'],['result',true]]);
});
test('a stale on-cache must not enable capture after rollback',async()=>{
 const f=setup({full:false,cached:true});await f.run().tick();
 assert.deepEqual(f.calls,[['build',false],['start',false],['result',true]]);
});
test('controller alone is insufficient during full capture recovery',async()=>{
 const f=setup({verify:async()=>{throw Error('missing adapter')}}),wd=f.run();await wd.tick();
 assert.deepEqual(f.calls,[['start',true],['verify'],['result',false]]);
 assert.equal(wd.status().lastHealthy,false);
 await wd.tick();assert.equal(wd.status().lastHealthy,false);
 assert.equal(f.calls.filter(x=>x[0]==='start').length,1);
});
test('invalid cache is not launched if the offline rebuild fails',async()=>{
 const f=setup({cached:false,failBuild:true});await f.run().tick();
 assert.deepEqual(f.calls,[['build',false],['result',false]]);
});
test('stop while rebuilding cancels the pending restart',async()=>{
 const f=setup({cached:false});f.deps.build=async()=>f.cancel();await f.run().tick();
 assert.deepEqual(f.calls,[['result',false]]);
});
const fs=require('fs'),path=require('path'),os=require('os');
const {cachedConfigMatches}=require('../src/watchdog.cjs');
test('match actual TUN enablement, routes, loopback controller, secret and mixed port',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lj-tuncache-'));
 const file=path.join(dir,'cache.yaml');
 t.after(()=>{fs.unlinkSync(file);fs.rmdirSync(dir)});
 const settings={fullComputer:true,mixedPort:17998,controllerPort:19098,secret:'synthetic'};
 const {DEFAULTS,loadTools}=require('../src/settings.cjs');
 const doc=require('js-yaml').load(require('../src/config_builder.cjs').renderConfig({
  settings:{...DEFAULTS,...settings},tools:loadTools(),providers:[{id:'lab',kind:'file'}],proxyRules:[],cnRules:[]}));

 const check=(d,s=settings)=>{fs.writeFileSync(file,JSON.stringify(d));return cachedConfigMatches(s,file)};
 assert.equal(cachedConfigMatches(settings,file),false);
 assert.equal(check(doc),true);
 assert.equal(check(doc,{...settings,fullComputer:false}),false);
 assert.equal(check({...doc,tun:{enable:false}},{...settings,fullComputer:false}),true);
 for(const d of [{...doc,tun:null},{...doc,tun:{...doc.tun,'auto-route':false}},{...doc,tun:{...doc.tun,device:'wrong'}},{...doc,secret:'wrong'},{...doc,'mixed-port':17000},{...doc,'external-controller':'0.0.0.0:19098'}])assert.equal(check(d),false);
 fs.writeFileSync(file,'tun: [');assert.equal(cachedConfigMatches(settings,file),false);
});
test('a late adapter gets verified again without a duplicate process',async()=>{
 let i=0;
 const f=setup({verify:async()=>{if(!i++)throw Error('not ready')}}),wd=f.run();
 await wd.tick();assert.equal(wd.status().lastHealthy,false);await wd.tick();
 assert.equal(wd.status().lastHealthy,true);assert.equal(i,2);assert.equal(f.calls.filter(c=>c[0]==='start').length,1);
});
function stageRestart(t,f){
 const fs=require('node:fs'),path=require('node:path');
 const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'adp-restart-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=f.deps.configPath=path.join(dir,'live.yaml');
 fs.writeFileSync(file,'original');
 const build=f.deps.build;
 f.deps.build=async opts=>{await build(opts);fs.writeFileSync(opts.configPath,'candidate')};
 f.deps.validate=async()=>({ok:true});
 return {file,dir,fs};
}
test('a failed or cancelled rebuild never stops the core or replaces the live configuration',async t=>{
 for(const mode of ['build','validate','cancel','concurrent']){
  const f=setup({failBuild:mode==='build'});
  const {fs,file,dir}=stageRestart(t,f);
  f.deps.validate=async()=>{
   if(mode==='cancel')f.cancel();
   if(mode==='concurrent')fs.writeFileSync(file,'other');
   return {ok:mode!=='validate'};
  };
  f.deps.stop=async()=>f.calls.push('stop');
  f.deps.onRecoveryStart=async()=>f.calls.push('lock');
  const wd=f.run();
  assert.equal((await wd.forceRestart()).restarted,false);
  assert.deepEqual(f.calls,[['build',false]]);
  assert.equal(fs.readFileSync(file,'utf8'),mode==='concurrent'?'other':'original');
  assert.deepEqual(fs.readdirSync(dir),['live.yaml']);
  assert.equal(wd.status().busy,false);
 }
});
test('an unsuccessful internal restart does not persist user stop',async t=>{
 const core=require('../src/mihomo.cjs');let intent='running';
 t.mock.method(core,'stop',async(s,opts)=>{if(!opts.preserveIntent)intent='stopped'});
 const f=setup();stageRestart(t,f);f.deps.getIntent=()=>({intent});const wd=f.run();
 const start=f.deps.start;
 f.deps.start=async()=>{throw Error('offline')};
 assert.equal((await wd.forceRestart()).restarted,false);assert.equal(intent,'running');
 f.deps.start=start;
 await wd.tick();assert.equal(wd.status().lastHealthy,true);
});
test('an explicit user stop after internal stop cancels a forced restart',async t=>{
 const f=setup();stageRestart(t,f);f.deps.stop=async()=>f.cancel();
 const result=await f.run().forceRestart();
 assert.equal(result.restarted,false);assert.deepEqual(f.calls,[['build',false],['result',false]]);
});
test('a responsive controller cannot prove guest traffic worked; retry without a restart',async()=>{
 const f=setup();let up=false;
 f.deps.healthy=async()=>true;
 f.deps.verifyTraffic=async()=>{if(!up)throw Error('offline')};
 const wd=f.run();await wd.tick();
 assert.equal(wd.status().traffic?.ok,false);
 assert.equal(wd.status().lastHealthy,true);
 up=true;await wd.tick();assert.equal(wd.status().traffic?.ok,true);
 assert.deepEqual(f.calls,[]);
});
test('failed traffic after restart is visible but does not stop or repeatedly relaunch the core',async()=>{
 const f=setup();f.deps.verifyTraffic=async()=>{throw Error('offline')};
 const wd=f.run();await wd.tick();await wd.tick();
 assert.equal(wd.status().traffic?.ok,false);
 assert.deepEqual(f.calls,[['start',true],['verify'],['result',false]]);
});
test('no full-capture traffic check on deliberate stop, capture off, cancelled, or manual pause',async()=>{
 for(const mode of ['stopped','off','cancelled','paused']){
  const f=setup({full:mode!=='off'});f.deps.healthy=async()=>true;
  f.deps.verifyTraffic=async()=>f.calls.push('traffic');
  if(mode==='stopped')f.cancel();
  if(mode==='cancelled')f.deps.cancelled=()=>true;
  if(mode==='paused')f.deps.trafficPaused=()=>true;
  const wd=f.run();await wd.tick();assert.deepEqual(f.calls,[]);assert.ok(!wd.status().traffic);
 }
});
test('traffic checks straddling a change of settings cannot publish the old result',async()=>{
 const f=setup();f.deps.healthy=async()=>true;let called=false;
 f.deps.verifyTraffic=async()=>{called=true;f.s.fullComputer=false};
 const wd=f.run();await wd.tick();assert.ok(called);assert.ok(!wd.status().traffic);
});
test('failed recent traffic tests are distinct from a missing controller in the home view',()=>{
 const simple=require('../src/simple-status.cjs');
 const input={computer:{active:true},mihomo:{running:true,healthy:true},subscriptions:[{enabled:true}],traffic:{ok:false,at:Date.now()}};
 assert.equal(simple.buildSimpleStatus(input).state,'attention');
 input.traffic.ok=true;assert.equal(simple.buildSimpleStatus(input).state,'ok');
 input.traffic={ok:false,at:Date.now()-3600000};assert.equal(simple.buildSimpleStatus(input).state,'ok');
});
test('a brief warm-up failure is rechecked once on the same core before reporting recovery',async()=>{
 const f=setup();let samples=0;const delays=[];
 f.deps.sleep=async ms=>delays.push(ms);
 f.deps.verifyTraffic=async()=>{if(++samples===1)throw Error('warming up')};
 const wd=f.run();await wd.tick();
 assert.deepEqual(delays,[900]);assert.equal(samples,2);assert.equal(wd.status().traffic.ok,true);
 assert.deepEqual(f.calls,[['start',true],['verify'],['result',true]]);
});
test('a stop during warm-up must suppress the extra sample',async()=>{
 const f=setup();let samples=0;
 f.deps.sleep=async()=>f.cancel();
 f.deps.verifyTraffic=async()=>{samples++;throw Error('offline')};
 const wd=f.run();await wd.tick();assert.equal(samples,1);assert.ok(!wd.status().traffic);
 assert.deepEqual(f.calls,[['start',true],['verify'],['result',false]]);
});
test('a slow timeout or ongoing outage does not start a retry loop',async()=>{
 const f=setup();let samples=0,clock=1;
 f.deps.now=()=>clock;f.deps.sleep=async()=>assert.fail('no additional delay');
 f.deps.verifyTraffic=async()=>{clock+=25000;samples++;throw Error('timeout')};
 const wd=f.run();await wd.tick();assert.equal(samples,1);assert.equal(wd.status().traffic.ok,false);
 assert.deepEqual(f.calls,[['start',true],['verify'],['result',false]]);
});
