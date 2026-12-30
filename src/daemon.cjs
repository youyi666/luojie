'use strict';
const fs=require('fs');
const path=require('path');
const crypto=require('crypto');
const http=require('http');
const {spawn}=require('child_process');
const {PATHS}=require('./settings.cjs');
const {tcpOpen}=require('./net.cjs');
const STARTUP_GRACE_MS=240000;
const diskBuildId=()=>crypto.createHash('sha256').update(fs.readdirSync(__dirname).filter(n=>n.endsWith('.cjs')).sort().map(n=>fs.readFileSync(path.join(__dirname,n))).join('\n')).digest('hex').slice(0,16);
const buildId=diskBuildId();
const identity=Object.freeze({app:'ai-dev-proxy',rootId:crypto.createHash('sha256').update(PATHS.root.toLowerCase()).digest('hex').slice(0,16),buildId,version:require('../package.json').version});
async function inspect(settings,deps={}){
    const port=Number(settings.uiPort);
    const open=deps.tcpOpen||tcpOpen;
    if(!await open(port,'127.0.0.1',1500))return{state:'absent',attempts:1};
    const read=deps.read||(timeout=>new Promise(resolve=>{
        const req=http.get({host:'127.0.0.1',port,path:'/api/instance',timeout,agent:false},res=>{
            if(res.statusCode!==200){res.resume();resolve({});return;}
            let text='';
            res.on('data',chunk=>{text+=chunk;if(text.length>16384){resolve({});req.destroy();}});
            res.on('aborted',()=>resolve(null));res.on('error',()=>resolve(null));
            res.on('end',()=>{try{resolve(JSON.parse(text).data||{});}catch{resolve({});}});
        });
        req.on('timeout',()=>{resolve(null);req.destroy();});req.on('error',()=>resolve(null));
    }));
    // A slow panel can miss one deadline during logon. Only retry a missing
    // response. A foreign identity or malformed reply cannot pass this check.
    let live=await read(2500),attempts=1;
    if(live==null){attempts=2;live=await read(5000);}
    if(!live||live.app!==identity.app||live.rootId!==identity.rootId)return{state:'occupied',attempts,message:'面板端口已有服务，但未确认新版身份；可能是旧版、无响应或其它服务。未接管或停止它，请检查当前面板服务。'};
    if(live.keyReady===false)return{state:'unavailable',attempts,message:'面板正在运行，但无法恢复登录密钥。请检查 data\\state 目录和写入权限。已保留现有代理连接。'};
    return live.buildId===diskBuildId()?{state:'current',attempts,elevated:live.elevated}:{state:'outdated',attempts,elevated:live.elevated,message:'旧面板仍在运行，请重载面板服务以使用新版功能。代理内核无需因此停止。'};
}
async function probeLocal(port, pathname){
    return await new Promise(resolve=>{
        const req=http.get({host:'127.0.0.1',port:Number(port),path:pathname,timeout:1500,agent:false},res=>{
            resolve({ok:true,status:res.statusCode});
            res.destroy();
        });
        req.on('timeout',()=>req.destroy());req.on('error',()=>resolve(null));
    });
}
function ownsProjectPanel(proc){
    const cmd=String(proc?.cmd||'').toLowerCase();
    const entry=path.join(PATHS.root,'src','server.cjs').toLowerCase();
    const root=String(PATHS.root).toLowerCase();
    return Boolean(cmd&&(cmd.includes(entry)||(cmd.includes(root)&&cmd.includes('server.cjs'))));
}
async function reclaimStale(settings,deps={}){
    const win=deps.winproc||require('./winproc.cjs');
    const rows=deps.netstat?await deps.netstat():await win.netstatAsync();
    const listenerPids=deps.listenerPids||win.listenerPids;
    const processById=deps.processById||win.processByIdAsync;
    const kill=deps.kill||win.kill;
    const uiPort=Number(settings.uiPort);
    const guardPort=Number(settings.aiGuard?.port??(settings.aiGuard?.enabled?require('./ai-guard.cjs').DEFAULTS.port:0));
    const listeners=port=>new Set(Number.isInteger(port)&&port>=1024?listenerPids(port,rows):[]);
    const uiPids=listeners(uiPort);
    const guardPids=guardPort===uiPort?new Set():listeners(guardPort);
    const killed=[];
    for(const pid of new Set([...uiPids,...guardPids])){
        if(pid===process.pid)continue;
        const proc=await processById(pid);
        if(!ownsProjectPanel(proc))continue;
        // A second launcher cannot see pendingLaunches while Windows protects the files.
        const age=Date.now()-Date.parse(proc.created);
        if(age>=0&&age<STARTUP_GRACE_MS)continue;
        if(uiPids.has(pid)){
            const live=await inspect(settings,deps);
            if(['current','outdated','unavailable'].includes(live.state))continue;
        }
        if(guardPids.has(pid)){
            const probe=deps.probeGuard?await deps.probeGuard(guardPort):await probeLocal(guardPort,'/__adp_guard');
            // Even a 403 proves liveness. Only inspect() can authorize UI reuse.
            if(probe?.ok||probe?.status===403)continue;
        }
        if(kill(pid))killed.push({pid,port:uiPids.has(pid)?uiPort:guardPort});
    }
    if(killed.length){
        for(let i=0;i<10;i++){
            const latest=deps.netstat?await deps.netstat():await win.netstatAsync();
            const still=killed.some(k=>(deps.listenerPids||win.listenerPids)(k.port,latest).includes(k.pid));
            if(!still)break;
            await new Promise(r=>setTimeout(r,100));
        }
    }
    return killed;
}
// A slow child may still be loading when the resident polls again.
const pendingLaunches = new Map();
async function ensure(settings,deps={}){
    const port = Number(settings.uiPort);
    const pending = pendingLaunches.get(port);
    if (pending && pending.expires > Date.now()) {
        const live = await inspect(settings, deps);
        if (live.state === 'current') {
            if (pendingLaunches.get(port) === pending) pendingLaunches.delete(port);
            return {action:'reused'};
        }
        throw new Error('Panel startup already in progress');
    }
    await reclaimStale(settings,deps);
    let state=await inspect(settings,deps);
    if(state.state==='current')return{action:'reused'};
    if(state.state==='occupied'){
        await reclaimStale(settings,deps);
        state=await inspect(settings,deps);
        if(state.state==='current')return{action:'reused'};
    }
    if(state.state!=='absent')throw new Error(state.message);
    fs.mkdirSync(PATHS.logs,{recursive:true});const out=fs.openSync(path.join(PATHS.logs,'daemon.log'),'a');let child;
    const childEnv={...process.env};delete childEnv.NODE_USE_ENV_PROXY;
    try{child=(deps.spawn||spawn)(process.execPath,[path.join(PATHS.root,'src/server.cjs')],{detached:true,stdio:['ignore',out,out],windowsHide:true,cwd:PATHS.root,env:childEnv});child.unref();}finally{fs.closeSync(out);}
    const launching = {expires:Date.now()+STARTUP_GRACE_MS};
    pendingLaunches.set(port, launching);
    const release = () => { if (pendingLaunches.get(port) === launching) pendingLaunches.delete(port); };
    child.once('exit', release);
    child.once('error', release);
    let spawnError;child.once('error',()=>{spawnError=true;});
    for(let i=0;i<(deps.waitRounds??40);i++){if(spawnError)throw new Error('面板服务未能启动，请检查 Node.js 安装');await new Promise(r=>setTimeout(r,250));if((await inspect(settings,deps)).state==='current'){release();return{action:'started',pid:child.pid};}}
    throw new Error('面板服务启动未通过检查，请查看 data/logs/daemon.log');
}
module.exports={identity,inspect,ensure,reclaimStale,ownsProjectPanel};
