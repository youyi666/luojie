'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PATHS } = require('./settings.cjs');
const { controller } = require('./net.cjs');
const { siteUrl } = require('./network.cjs');
const jobs = new Map();

function publicHost(input) {
    try { const host = new URL(siteUrl(input)).hostname; return /(^|\.)(tailscale\.(com|io)|ts\.net)$/.test(host) ? null : host; } catch { return null; }
}
function logRecords(text) {
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
        const match = line.match(/-->\s+([a-z0-9.-]+):\d+.*?using\s+([^\r\n]+)/i);
        const host = match && publicHost(match[1]);
        if (host) rows.push({ host, route: /\bDIRECT\b/.test(match[2]) ? 'direct' : 'proxy', source: 'log' });
    }
    return rows;
}
function remember(job, { host, route, process: processName, source }) {
    host = publicHost(host); if (!host || (job.records.size >= 1000 && !job.records.has(host))) return;
    const row = job.records.get(host) || { host, routes: new Set(), processes: new Set(), sources: new Set() };
    row.routes.add(route || 'unknown'); if (processName) row.processes.add(processName); row.sources.add(source || 'connections');
    job.records.set(host,row);
}
function view(job) {
    return { id:job.id,state:job.state,startedAt:job.startedAt,endsAt:job.endsAt,finishedAt:job.finishedAt || null,
        seconds:job.seconds,errors:job.errors,remainingSec:job.state === 'running' ? Math.max(0,Math.ceil((Date.parse(job.endsAt)-Date.now())/1000)) : 0,
        domains:[...job.records.values()].map(r=>({host:r.host,routes:[...r.routes],processes:[...r.processes],sources:[...r.sources]})).sort((a,b)=>a.host.localeCompare(b.host)),
        note:'只记录接入本软件的连接及新增日志。没有观察到的域名不代表应用一定直连；勾选后才会修改规则。' };
}
function finish(job) { if (job.state !== 'running') return; clearInterval(job.timer); clearTimeout(job.deadline); job.state='completed';job.finishedAt=new Date().toISOString(); }
function pollLog(job) {
    try {
        const size=fs.statSync(job.log).size;
        if(size<job.offset)job.offset=0;
        const start=Math.max(job.offset,size-256*1024),length=size-start;
        if(!length)return;
        const fd=fs.openSync(job.log,'r'),buf=Buffer.alloc(length);
        try{fs.readSync(fd,buf,0,length,start);}finally{fs.closeSync(fd);}
        job.offset=size;
        for(const record of logRecords(buf.toString('utf8')))remember(job,record);
    }catch{/* 日志不存在时仍能通过连接采集 */}
}
async function start(settings,{seconds=30}={},deps={}) {
    seconds=Number(seconds);if(!Number.isInteger(seconds)||seconds<5||seconds>120)throw new Error('监听时长支持 5 到 120 秒');
    for(const [id,job] of jobs){if(job.state==='running')throw new Error('已有监听正在进行，请先完成或停止');if(Date.now()-Date.parse(job.startedAt)>3600000)jobs.delete(id);}
    const client=deps.client||controller(settings);
    await client.version();
    const log=deps.log||path.join(PATHS.logs,'mihomo.log');
    let offset=0;try{offset=fs.statSync(log).size;}catch{}
    const job={id:crypto.randomUUID(),state:'running',seconds,startedAt:new Date().toISOString(),endsAt:new Date(Date.now()+seconds*1000).toISOString(),records:new Map(),errors:0,log,offset,busy:false};
    jobs.set(job.id,job);
    const poll=async()=>{
        if(job.busy||job.state!=='running')return;job.busy=true;
        try{
            const result=await client.connections();
            if(job.state==='running')for(const c of result.connections||[])remember(job,{host:c.metadata?.host,route:(c.chains||[]).includes('DIRECT')?'direct':c.chains?.length?'proxy':'unknown',process:c.metadata?.process});
        }catch{job.errors++;}finally{if(job.state==='running')pollLog(job);job.busy=false;}
    };
    job.timer=setInterval(poll,deps.intervalMs||1000);job.timer.unref();
    job.deadline=setTimeout(()=>{pollLog(job);finish(job);},seconds*1000);job.deadline.unref();
    await poll();return view(job);
}
function get(id){const job=jobs.get(id);if(!job)throw new Error('没有找到本次监听，请重新开始');return view(job);}
function stop(id){const job=jobs.get(id);if(!job)throw new Error('没有找到本次监听');pollLog(job);finish(job);return view(job);}
function selected(id,domains){const job=jobs.get(id);if(!job||job.state==='running')throw new Error('请等待监听结束，再确认要补充的域名');if(!Array.isArray(domains)||!domains.length)throw new Error('请先勾选要加入代理规则的域名');const list=[...new Set(domains.map(publicHost))];if(list.some(host=>!host||!job.records.has(host)))throw new Error('只能选择本次实际观察到的公共域名');return list;}
module.exports={publicHost,logRecords,start,get,stop,selected};
