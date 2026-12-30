'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {EventEmitter}=require('node:events');
const {validateForRecovery,checkResult}=require('../src/validate.cjs');
const daemon=require('../src/daemon.cjs');
const {DEFAULTS,loadTools}=require('../src/settings.cjs');
const {renderConfig}=require('../src/config_builder.cjs');
test('a late panel cannot trigger a second launch from the same resident',async()=>{
 let spawned=0,live=false;
 const s={uiPort:19126},child=new EventEmitter();
 child.pid=925;child.unref=()=>{};
 const deps={tcpOpen:async()=>live,read:async()=>daemon.identity,netstat:async()=>[],waitRounds:0,
   spawn:()=>{spawned++;return child}};
 await assert.rejects(daemon.ensure(s,deps));
 await assert.rejects(daemon.ensure(s,deps),/already in progress/);
 assert.equal(spawned,1);
 live=true;assert.equal((await daemon.ensure(s,deps)).action,'reused');
 assert.equal(spawned,1);
});
test('timeout, process error and empty unsuccessful validation have distinct diagnostics',()=>{
 assert.match(checkResult({error:{code:'ETIMEDOUT'}},13).output,/timeout after 13/);
 assert.match(checkResult({error:{code:'ENOENT'}},10).output,/ENOENT/);
 assert.match(checkResult({status:1},5).output,/exit 1/);
 assert.equal(checkResult({status:0,stdout:'test is successful'},5).ok,true);
});
test('recovery requires validation of the unchanged profile and cleans up on every path',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lj-validate-'));
 const file=path.join(dir,'test.yaml');
 t.after(()=>{fs.unlinkSync(file);fs.rmdirSync(dir)});
 const text=renderConfig({settings:{...DEFAULTS,secret:'synthetic',fullComputer:true},tools:loadTools(),providers:[{id:'lab',kind:'file'}],proxyRules:['DOMAIN-SUFFIX,google.com,PROJECT_PROXY','DOMAIN-SUFFIX,anthropic.com,PROJECT_PROXY'],cnRules:[]});
 let temp;
 for(const mode of ['ok','timeout','modified']){
  fs.writeFileSync(file,text);
  const result=await validateForRecovery({configPath:file,timeout:123,run:(bin,args,opts,done)=>{
   assert.equal(opts.timeout,123);temp=args[2];assert.notEqual(temp,dir);
   if(mode==='modified')fs.appendFileSync(file,'\n# change');
   setImmediate(()=>done(mode==='timeout'?{killed:true}:null,'test is successful',''));
  }});
  assert.equal(result.ok,mode==='ok',JSON.stringify(result.errors));
  assert.equal(fs.existsSync(temp),false);
 }
});