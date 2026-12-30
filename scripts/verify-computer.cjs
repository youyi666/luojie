'use strict';
const fs = require('fs'), path = require('path');
const { execFile } = require('child_process');
const { PATHS, loadSettings, writeJson } = require('../src/settings.cjs');
const { controller } = require('../src/net.cjs');
const win = require('../src/winproc.cjs');
const application = require('../src/application-proxy.cjs').create();
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function request(action) {
    const r = await fetch(`http://127.0.0.1:${loadSettings().uiPort}/api/${action}`, { method:'POST',redirect:'error',headers:{...require('../src/panel-auth.cjs').header(loadSettings().uiPort),'X-ADP':'1','Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(160000) });
    const v=await r.json();if(!v.ok)throw new Error(v.error);return v.data;
}
async function probe(url) {
    const seen = [], c=controller(loadSettings());let done=false;
    const timer=setInterval(()=>{if(done)return;c.connections().then(v=>{for(const row of v.connections||[])if(row.metadata?.host===new URL(url).hostname)seen.push({host:row.metadata.host,network:row.metadata.network,chains:row.chains,rule:row.rule,process:row.metadata.process});}).catch(()=>{});},80);
    const result=await new Promise(resolve=>execFile('curl.exe',['--noproxy','*','--max-time','25','--silent','--output','NUL','--write-out','%{http_code}',url],{windowsHide:true,timeout:30000},(error,stdout)=>resolve({url,status:Number(stdout),ok:!error,error:error?.code||null})));
    done=true;clearInterval(timer);return{...result,routes:[...new Map(seen.map(v=>[JSON.stringify(v),v])).values()]};
}
async function main(){
    if(process.argv.includes('--probe')){for(const url of ['https://www.google.com/generate_204','https://www.baidu.com/','https://api.openai.com/v1/models','https://claude.ai/'])console.log(JSON.stringify(await probe(url)));return;}
    const saved=await application.status(loadSettings());console.log('legacyApplicationRecord',saved.restoreAvailable);
    if(saved.restoreAvailable)throw new Error('A legacy application record must be restored before live acceptance.');
    const id=require('crypto').randomUUID();const pid=await win.startIndependent(process.execPath,[path.join(__dirname,'computer-safety.cjs'),id,'180'],PATHS.root);
    for(let i=0;i<30;i++){try{const armed=JSON.parse(fs.readFileSync(path.join(PATHS.state,'computer-acceptance.json'),'utf8'));if(armed.id===id&&armed.pid===pid)break;}catch{}await sleep(100);if(i===29)throw new Error('Safety worker did not acknowledge.');}
    console.log('independentRollbackArmed',pid);
    const before={system:await require('../src/windows-integration.cjs').readSystem(),env:await win.getEnvAsync('User',Object.keys(require('../src/application-proxy.cjs').environment({...loadSettings(),fullComputer:true}))),git:{http:await win.gitGlobalAsync('http.proxy'),https:await win.gitGlobalAsync('https.proxy')}};
    writeJson(path.join(PATHS.state,'computer-before-acceptance.json'),before);
    try{
        console.log('start',JSON.stringify(await request('computer/start')));
        const probes=[];for(const url of ['https://www.google.com/generate_204','https://www.baidu.com/','https://api.openai.com/v1/models']){const v=await probe(url);probes.push(v);console.log(JSON.stringify(v));}
        require('node:assert/strict').ok(probes.every(p=>p.ok&&p.status>=200&&p.status<500),'All sites must respond');
        require('node:assert/strict').ok(probes[0].routes.some(r=>r.chains.includes('PROJECT_PROXY')),'Google must use the airport');
        require('node:assert/strict').ok(probes[1].routes.some(r=>r.chains.includes('DIRECT')),'Baidu must be direct');
        require('node:assert/strict').ok(probes[2].routes.some(r=>r.chains.includes('ADP_AI_GUARDED_ENTRY'))&&probes[2].routes.some(r=>r.chains.includes('ADP_RESIDENTIAL')),'AI must use the guarded residential chain');
        console.log('stop',JSON.stringify(await request('computer/stop')));
        const after={system:await require('../src/windows-integration.cjs').readSystem(),env:await win.getEnvAsync('User',Object.keys(before.env)),git:{http:await win.gitGlobalAsync('http.proxy'),https:await win.gitGlobalAsync('https.proxy')}};
        require('node:assert/strict').deepEqual(after,before);
        const tun=(await controller(loadSettings()).call('GET','/configs')).tun;require('node:assert/strict').equal(tun.enable,false);
        const adapter=await win.runPsAsync("@(Get-NetAdapter -Name 'LuoJie' -ErrorAction SilentlyContinue | Where-Object Status -eq 'Up').Count");
        require('node:assert/strict').equal(Number(adapter),0,'No active interception adapter may remain');
        writeJson(path.join(PATHS.state,'computer-acceptance-result.json'),{restoredExactly:true,tunDisabled:true,probes,at:new Date().toISOString()});
        writeJson(path.join(PATHS.state,'computer-acceptance.json'),{id,armed:false});
        console.log('RESTORED_EXACTLY');
    }catch(e){console.error(e.message);try{console.log('restore',JSON.stringify(await request('computer/stop')));}catch{}throw e;}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
