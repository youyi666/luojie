'use strict';
// Independent login resident. Does not claim or terminate unknown/legacy UI processes.
const fs=require('fs');
const path=require('path');
const {PATHS,loadSettings,readJson,writeJson,ensureDirs}=require('./settings.cjs');
const daemon=require('./daemon.cjs');
const win=require('./winproc.cjs');
const lock=path.join(PATHS.state,'resident.json');
const logFile=path.join(PATHS.logs,'resident.log');
async function supervise(settings,deps={}){
    const inspect=deps.inspect||daemon.inspect,state=await inspect(settings);
    if(state.state==='absent')return(deps.ensure||daemon.ensure)(settings);
    return{action:state.state,message:state.message||'面板服务正常'};
}
// A reboot may reuse the recorded PID for another application. Only discard
// the old record when its owner is gone or the observed process is newer.
// A matching resident is left alone regardless of timestamps.
function previousState(previous,live){
    if(!live)return 'stale';
    const entry=path.join(__dirname,'resident.cjs').toLowerCase();
    if(String(live.cmd||'').toLowerCase().includes(entry))return 'running';
    const recorded=Date.parse(previous?.startedAt), created=Date.parse(live.created);
    return Number.isFinite(recorded) && Number.isFinite(created) &&
        created>recorded+5000 ? 'stale' : 'uncertain';
}
async function main(){
    ensureDirs();
    const previous=readJson(lock,null);
    if(previous?.pid){
        const status=previousState(previous,await win.processByIdAsync(previous.pid));
        if(status==='running')return;
        if(status!=='stale')throw new Error('常驻记录对应的进程身份无法确认，请检查 data/state/resident.json');
    }
    // Atomic reservation prevents simultaneous login invocations creating two supervisors.
    if(previous)fs.rmSync(lock,{force:true});
    const fd=fs.openSync(lock,'wx');try{fs.writeFileSync(fd,JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()}));}finally{fs.closeSync(fd);}
    let busy=false,last='';
    const tick=async()=>{
        if(busy)return;busy=true;
        try{const result=await supervise(loadSettings());const text=result.action+': '+(result.message||'');if(text!==last){fs.appendFileSync(logFile,`[${new Date().toISOString()}] ${text}\n`);last=text;}}
        catch(error){const message=error.message;if(message!==last){fs.appendFileSync(logFile,`[${new Date().toISOString()}] ${message}\n`);last=message;}}
        finally{busy=false;}
    };
    await tick();const timer=setInterval(tick,30000);
    const shutdown=()=>{clearInterval(timer);if(readJson(lock,{}).pid===process.pid)fs.rmSync(lock,{force:true});process.exit(0);};
    process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
}
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports={supervise,previousState,start:main};
