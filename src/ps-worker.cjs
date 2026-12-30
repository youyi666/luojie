'use strict';
// A single private child for trusted, internal PowerShell calls in slow Windows
// environments. No socket, files, service registration or automatic replay.
const {Worker,workerData,parentPort}=require('node:worker_threads');
const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const STARTUP=235000, MAX_BYTES=32*1024*1024;
const shell=String.raw`
$ProgressPreference='SilentlyContinue'
$WarningPreference='SilentlyContinue'
$encoding=[Text.UTF8Encoding]::new($false)
[Console]::InputEncoding=$encoding
[Console]::OutputEncoding=$encoding
$OutputEncoding=$encoding
[Console]::WriteLine('LJ_READY')
while($null -ne ($line=[Console]::ReadLine())){
 try {
    $request=ConvertFrom-Json -InputObject $line
    $command=[ScriptBlock]::Create([string]$request.script)
    $text=(& $command | Out-String -Width 32768).Trim()
    $response=@{ok=$true;text=$text}
 } catch {
    $response=@{ok=$false;text=[string]$_.Exception.Message}
 }
 [Console]::WriteLine((ConvertTo-Json -InputObject $response -Compress -Depth 3))
 $request=$command=$line=$text=$response=$null
}
`;
function sendReply(job,result) {
    if(!job.shared){parentPort.postMessage({id:job.id,...result});return}
    const state=new Int32Array(job.shared,0,2);
    const bytes=Buffer.from(JSON.stringify(result));
    if(bytes.length>job.shared.byteLength-8)Atomics.store(state,0,2);
    else{
        Buffer.from(job.shared,8).set(bytes);
        Atomics.store(state,1,bytes.length);Atomics.store(state,0,1);
    }
    Atomics.notify(state,0);
}
function startWorker(){
    let child=null,ready=false,active=null,timer=null;
    const queue=[];
    function fail(proc,code){
        if(!proc||proc!==child)return;
        child=null;ready=false;clearTimeout(timer);
        try{proc.kill()}catch{}
        if(active){sendReply(active,{ok:false,text:code});active=null;}
        for(const job of queue.splice(0))sendReply(job,{ok:false,text:'PowerShell queue cancelled'});
    }
    function pump(){
        if(active||!queue.length)return;
        if(!child){
            const proc=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',shell],{
                windowsHide:true,stdio:['pipe','pipe','pipe']});
            child=proc;
            const onFailure=()=>fail(proc,'PowerShell stopped');
            proc.on('error',onFailure);proc.on('exit',onFailure);
            proc.stdin.on('error',onFailure);proc.stdout.on('error',onFailure);proc.stderr.resume();
            timer=setTimeout(()=>fail(proc,'PowerShell startup timeout'),STARTUP);
            createInterface({input:proc.stdout,crlfDelay:Infinity}).on('line',line=>{
                if(proc!==child)return;
                if(!ready&&line.trim()==='LJ_READY'){
                    clearTimeout(timer);ready=true;pump();return;
                }
                if(!active)return fail(proc,'Unexpected PowerShell output');
                let response;
                try{response=JSON.parse(line)}catch{return fail(proc,'Invalid PowerShell reply')}
                if(typeof response.ok!=='boolean'||typeof response.text!=='string')return fail(proc,'Malformed PowerShell reply');
                clearTimeout(timer);sendReply(active,response);active=null;pump();
            });
            return;
        }
        if(!ready)return;
        const job=queue.shift(),remaining=job.expire-Date.now();
        if(remaining<=0){sendReply(job,{ok:false,text:'PowerShell request expired'});pump();return}
        active=job;
        const proc=child;
        timer=setTimeout(()=>fail(proc,'PowerShell command timeout'),Math.min(job.timeout,remaining));
        proc.stdin.write(JSON.stringify({script:job.script})+'\n');
    }
    parentPort.on('message',job=>{
        if(queue.length>=48)return sendReply(job,{ok:false,text:'PowerShell queue full'});
        queue.push(job);pump();
    });
}
let thread=null,counter=0;
const pending=new Map();
function getWorker(){
    if(thread)return thread;
    const w=thread=new Worker(__filename,{workerData:{privateShell:true}});
    w.on('message',msg=>{
        const job=pending.get(msg.id);
        if(!job)return;
        pending.delete(msg.id);
        if(!pending.size)w.unref();
        if(msg.ok)job.resolve(msg.text);else job.reject(new Error(msg.text));
    });
    function closed(){
        if(thread!==w)return;
        thread=null;
        for(const job of pending.values())job.reject(new Error('PowerShell worker stopped'));
        pending.clear();
    }
    w.on('error',closed);w.on('exit',closed);w.unref();return w;
}
function request(script,timeout=20000){
    if(typeof script!=='string'||!Number.isFinite(timeout)||timeout<=0)throw Error('Invalid PowerShell request');
    const duration=timeout;
    return {id:++counter,script,timeout:duration,expire:Date.now()+STARTUP+duration+60000};
}
function sync(script,{timeout}={}){
    const job=request(script,timeout),w=getWorker();
    job.shared=new SharedArrayBuffer(MAX_BYTES+8);
    const state=new Int32Array(job.shared,0,2);
    w.postMessage(job);
    if(Atomics.wait(state,0,0,Math.max(1,job.expire-Date.now()+2000))==='timed-out')throw Error('PowerShell request deadline exceeded');
    if(Atomics.load(state,0)!==1)throw Error('PowerShell result too large');
    const result=JSON.parse(Buffer.from(job.shared,8,Atomics.load(state,1)).toString('utf8'));
    if(!result.ok)throw Error(result.text);return result.text;
}
function asyncCall(script,{timeout}={}){
    const job=request(script,timeout),w=getWorker();
    return new Promise((resolve,reject)=>{
        pending.set(job.id,{resolve,reject});w.ref();
        try{w.postMessage(job)}catch(e){pending.delete(job.id);if(!pending.size)w.unref();reject(e)}
    });
}
if(workerData?.privateShell&&parentPort)startWorker();
module.exports={sync,asyncCall,request,shell};