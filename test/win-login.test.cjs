'use strict';
const fs=require('fs'),os=require('os'),path=require('path'),assert=require('node:assert/strict'),test=require('node:test');
const windows=require('../src/windows-integration.cjs');
const {PATHS,readJson}=require('../src/settings.cjs');
const normal={mixedPort:17998};
function setup(t){
 const stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'lj-login-test-'));
 const live={command:null,missing:'',writes:0};
 t.after(()=>{const f=path.join(stateDir,'windows-integration.json');if(fs.existsSync(f))fs.unlinkSync(f);fs.rmdirSync(stateDir)});
 const api=windows.create({stateDir,readStartup:async()=>live.command,writeStartup:async s=>{live.command=s;live.writes++},
 readSystem:async()=>({}),startupFileExists:p=>path.basename(p)!==live.missing});
 return {api,live,file:path.join(stateDir,'windows-integration.json')};
}
test('the distribution includes the login script and its worker',()=>{
 for(const item of ['scripts/start-resident.ps1','src/resident.cjs','src/server.cjs'])assert.ok(fs.statSync(path.join(PATHS.root,item)).isFile());
});
test('refuse broken startup without touching the old value or backup',async t=>{
 const {api,live,file}=setup(t);
 for(const name of ['start-resident.ps1','resident.cjs','server.cjs',path.basename(process.execPath)]){
  live.missing=name;
  await assert.rejects(api.setStartup(true),/\u542f\u52a8/);
  assert.equal(live.writes,0);assert.equal(fs.existsSync(file),false);
 }
});
test('stale Run value cannot report active if the worker has been removed; disable still works',async t=>{
 const {api,live}=setup(t);
 await api.setStartup(true);live.missing='resident.cjs';
 let status=await api.status(normal);
 assert.equal(status.startup.enabled,false);
 assert.equal(status.startup.incomplete,true);
 await api.setStartup(false);assert.equal(live.command,null);
});
test('a command without a matching applied state does not launch',async t=>{
 const {api,live}=setup(t);live.command=windows.startupCommand();
 assert.equal((await api.status(normal)).startup.enabled,false);
 await api.setStartup(true);assert.equal((await api.status(normal)).startup.enabled,true);
 await api.setStartup(false);assert.equal(live.command,null);
});
test('disable reports a failed write and preserves the restore record',async t=>{
 const stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'lj-login-test-'));
 const file=path.join(stateDir,'windows-integration.json');
 t.after(()=>{if(fs.existsSync(file))fs.unlinkSync(file);fs.rmdirSync(stateDir)});
 let value=null;
 const api=windows.create({stateDir,readStartup:async()=>value,writeStartup:async command=>{if(command)value=command}});
 await api.setStartup(true);await assert.rejects(api.setStartup(false),/\u6838\u5bf9/);
 assert.equal(readJson(file,{}).startup.applied,true);
});
test('a process ID reused after a reboot must not block login',()=>{
 const resident=require('../src/resident.cjs');
 const record={pid:123,startedAt:'2026-12-10T00:00:00Z'};
 const live={pid:123,cmd:'different.exe',created:'2026-12-12T00:00:00Z'};
 assert.equal(resident.previousState(record,live),'stale');
 assert.equal(resident.previousState(record,null),'stale');
 assert.equal(resident.previousState(record,{...live,created:null}),'uncertain');
 assert.equal(resident.previousState(record,{...live,created:record.startedAt}),'uncertain');
 const cmd='"node" "'+path.join(PATHS.root,'src','resident.cjs')+'"';
 assert.equal(resident.previousState(record,{...live,cmd}),'running');
});