'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {sync,asyncCall,request}=require('../src/ps-worker.cjs');
test('private Windows helper rejects invalid parameters without launching',()=>{
 assert.throws(()=>request(null),/Invalid/);assert.throws(()=>request('0',-1),/Invalid/);
});
test('launch state is private, sequential, and synchronous and asynchronous results stay distinct',{skip:process.platform!=='win32'},async()=>{
 const first=sync('$local:marker=7;[string]$PID');
 assert.match(first,/^\d+$/);
 const waiting=asyncCall('Start-Sleep -Milliseconds 120; "abc"');
 assert.equal(sync('if(Get-Variable marker -ErrorAction SilentlyContinue){throw "leak"};[string]$PID'),first);
 assert.equal(await waiting,'abc');
 const values=await Promise.all([asyncCall('1+2'),asyncCall('1+4'),asyncCall('1+9')]);
 assert.deepEqual(values,['3','5','10']);
 assert.equal(sync("[char]0x7edc"),'\u7edc');
 await assert.rejects(asyncCall("throw 'synthetic exception'"),/synthetic exception/);
 assert.equal(sync('$null'),"");
 assert.equal(sync("[string]$PID"),first);
});
test('timeout stops the private child and cancels pending writes instead of replaying them',{skip:process.platform!=='win32'},async()=>{
 const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lj-queue-')),file=path.join(dir,'marker.txt');
 const marker="'"+file.replace(/'/g,"''")+"'";
 try{
  const before=sync('[string]$PID');
  const stalled=asyncCall("Start-Sleep -Seconds 4",{timeout:300});
  const pending=asyncCall("Set-Content -LiteralPath "+marker+" -Value 'must not run'");
  const [a,b]=await Promise.allSettled([stalled,pending]);
  assert.equal(a.status,'rejected');assert.match(a.reason.message,/timeout/);
  assert.equal(b.status,'rejected');assert.match(b.reason.message,/cancelled/);
  assert.notEqual(sync('[string]$PID'),before);assert.equal(fs.existsSync(file),false);
 }finally{if(fs.existsSync(file))fs.unlinkSync(file);fs.rmdirSync(dir)}
});