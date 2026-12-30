'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const auth = require('../src/panel-auth.cjs');
const changes = require('../src/reverse-change.cjs');
const windows = require('../src/windows-integration.cjs');
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lj-private-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('Windows UTF-8 BOM is accepted without rewriting the configuration',t=>{
  const file=path.join(temp(t),'subscriptions.json');
  const content='\uFEFF[{"id":"sample"}]';
  fs.writeFileSync(file,content);
  assert.deepEqual(require('../src/settings.cjs').readJson(file),[{id:'sample'}]);
  assert.equal(fs.readFileSync(file,'utf8'),content);
});
test('browser ticket is one-use and sessions expire independently',()=>{
  let now=10;
  const panel=auth.create(()=>now);
  const a=panel.ticket(), b=panel.ticket();
  assert.equal(panel.valid(a),false);
  const s=panel.exchange(a);
  assert.ok(panel.valid(s));
  assert.equal(panel.exchange(a),null);
  now+=46000;
  assert.equal(panel.exchange(b),null);
  assert.ok(panel.valid(s));
  now+=12*3600000;
  assert.equal(panel.valid(s),false);
  assert.equal(auth.sameOrigin({headers:{origin:'https://example.org',host:'localhost:19099'}}),false);
  assert.throws(()=>auth.checkInput('/api/inject/terminal',{},true));
  assert.throws(()=>auth.checkInput('/api/computer/start',{},false));
  assert.throws(()=>auth.checkInput('/api/guard/remove',{pid:'2'},false));
});
test('failed update and interrupted recovery restore files and remove uncommitted providers',async t=>{
  const dir=temp(t);
  const paths=Object.fromEntries(['config','settings','subscriptions','providers','state'].map(n=>[n,path.join(dir,n)]));
  fs.mkdirSync(paths.providers);
  const previous=path.join(paths.providers,'old.yaml'),added=path.join(paths.providers,'added.yaml');
  for(const name of [previous,paths.config,paths.subscriptions]) fs.writeFileSync(name,'before');
  const journal=changes.create(paths);
  let interrupted;
  await assert.rejects(journal.run(async()=>{
    interrupted=fs.readFileSync(path.join(paths.state,'pending-change.json'));
    fs.unlinkSync(previous);
    for(const name of [added,paths.config,paths.subscriptions]) fs.writeFileSync(name,'new');
    return {active:false,error:'rejected'};
  }),/rejected/);
  assert.ok(!fs.existsSync(added));
  for(const name of [previous,paths.config,paths.subscriptions]) assert.equal(fs.readFileSync(name,'utf8'),'before');
  fs.writeFileSync(path.join(paths.state,'pending-change.json'),interrupted);
  fs.writeFileSync(paths.config,'partial');
  assert.equal(changes.create(paths).recover(),true);
  assert.equal(journal.recover(),false);
  assert.equal(fs.readFileSync(paths.config,'utf8'),'before');
});
test('pending registry recovery never overwrites unrelated changes and is idempotent',async t=>{
  const stateDir=temp(t),desired=windows.desiredSystem({mixedPort:17998});
  const before=Object.fromEntries(Object.keys(desired).map(k=>[k,{exists:false,value:null,kind:null}]));
  const file=path.join(stateDir,'windows-integration.json');
  fs.writeFileSync(file,JSON.stringify({system:{pending:true,before,desired}}));
  let current={...desired,ProxyServer:{exists:true,value:'other',kind:'String'}}, writes=0;
  const adapter=windows.create({stateDir,readSystem:async()=>current,writeSystem:async x=>{current=x;writes++;}});
  assert.equal((await adapter.recoverSystem()).conflict,true);
  assert.equal(writes,0);
  current={...before,ProxyServer:desired.ProxyServer};
  await adapter.recoverSystem();await adapter.recoverSystem();
  assert.deepEqual(current,before);assert.equal(writes,1);
});
test('startup restores pending but leaves committed application settings alone',async()=>{
  let pending=false, count=0;
  const deps={settings:{},computer:{status:async()=>({phase:'off'})},
    apps:{status:async()=>({pending,restoreAvailable:true,managed:true}),restore:async()=>count++}};
  await changes.recoverManaged(deps);
  assert.equal(count,0);
  pending=true;await changes.recoverManaged(deps);
  assert.equal(count,1);
  pending=false;await changes.recoverManaged({...deps,failed:true});
  assert.equal(count,2);
});
test('controller credentials and subscriptions are encrypted and tampering is refused',{skip:process.platform!=='win32'},t=>{
  const dir=temp(t);
  const store=require('../src/settings.cjs');
  const f=path.join(dir,'subscriptions.json'),data=[{id:'sample',url:'https://example.test/abc-secret'}];
  store.writeJson(f,data);
  assert.doesNotMatch(fs.readFileSync(f,'utf8'),/abc-secret/);
  assert.deepEqual(store.readJson(f),data);
  const raw=JSON.parse(fs.readFileSync(f));
  raw[0].id='other';fs.writeFileSync(f,JSON.stringify(raw));
  assert.throws(()=>store.readJson(f));
});
test('provider URLs are absent from generated config, downgrade and modified binaries fail closed',async t=>{
  const {renderConfig}=require('../src/config_builder.cjs');
  const {DEFAULTS}=require('../src/settings.cjs');
  const options={settings:{...DEFAULTS,secret:'ab'.repeat(32),fullComputer:true},
    providers:[{id:'sample',kind:'url',url:'https://example.test/abc-secret'}],tools:[],proxyRules:[],cnRules:[]};
  const text=renderConfig(options);
  assert.doesNotMatch(text,/abc-secret/);
  assert.match(text,/2000::\/3,REJECT/);
  assert.deepEqual(require('../src/validate.cjs').staticCheck(text),[]);
  await assert.rejects(require('../src/subscriptions.cjs').addUrl('http://example.test/'),/HTTPS/);
  const file=path.join(temp(t),'mihomo.exe');fs.writeFileSync(file,'modified');
  assert.throws(()=>require('../src/integrity.cjs').verify(file),/SHA-256/);
  const safe=require('../src/redact.cjs').redact('Bearer PRIVATE https://example.test/a?token=TOKEN 203.0.113.2 foo.example.org');
  assert.doesNotMatch(safe,/PRIVATE|TOKEN|203\.0|example/);
});

function runPanel(t,...args){
  const dir=temp(t);
  fs.cpSync(path.resolve(__dirname,'../src'),path.join(dir,'src'),{recursive:true});
  fs.cpSync(path.resolve(__dirname,'../rules'),path.join(dir,'rules'),{recursive:true});
  fs.copyFileSync(path.resolve(__dirname,'../package.json'),path.join(dir,'package.json'));
  fs.mkdirSync(path.join(dir,'ui'));fs.writeFileSync(path.join(dir,'ui/index.html'),'fixture');
  fs.mkdirSync(path.join(dir,'data'));
  fs.writeFileSync(path.join(dir,'data/subscriptions.json'),'\uFEFF[]');
  fs.writeFileSync(path.join(dir,'data/settings.json'),JSON.stringify({controllerPort:65530,secret:'ab'.repeat(32)}));
  return spawnSync(process.execPath,[path.join(__dirname,'panel-fixture.cjs'),...args],{
    cwd:dir,env:{...process.env,NODE_PATH:path.resolve(__dirname,'../node_modules')},encoding:'utf8',timeout:85000,windowsHide:true});
}
test('panel initialization errors close the listener and log the stage without private data',{timeout:90000},t=>{
  const child=runPanel(t,'fail-start');
  assert.equal(child.status,1);
  assert.match(child.stderr,/panel-start.*secureExisting/);
  assert.doesNotMatch(child.stderr,/confidential-fixture-text/);
});
test('isolated HTTP panel recovers its key and enforces authorization, cross-origin rejection and serial writes',{timeout:90000},t=>{
  const child=runPanel(t);
  assert.equal(child.status,0,child.stderr+' '+child.stdout);
});

test('AI guard only returns local status after separate authentication',async t=>{
  const {createGate,statusKey}=require('../src/guard-proxy.cjs');
  const key=statusKey({secret:'ab'.repeat(32)});
  const instance=createGate({allowed:()=>false,status:()=>({private:true}),statusSecret:()=>key});
  const port=await instance.listen(0);
  t.after(()=>instance.close());
  const url='http://127.0.0.1:'+port+'/__adp_guard';
  assert.equal((await fetch(url)).status,403);
  const r=await fetch(url,{headers:{'X-Guard-Key':key}});
  assert.equal((await r.json()).private,true);
});
test('a failed manual line probe leaves the selector unchanged',async()=>{
  let selected=false;
  await assert.rejects(require('../src/network.cjs').chooseLine({}, {name:'fixture'}, {
    proxy:async()=>({all:['fixture']}),delay:async()=>({delay:0}),select:async()=>{selected=true}
  }),/保留原线路/);
  assert.equal(selected,false);
});
