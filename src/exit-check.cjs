'use strict';
// A separate short-lived core. No production selector, global proxy, TUN,
// DNS listener or persistent cache is changed while testing a candidate.
const fs=require('node:fs'),path=require('node:path');
const {randomBytes}=require('node:crypto');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {setTimeout:pause}=require('node:timers/promises');
const {PATHS,atomicWrite}=require('./settings.cjs');
const {controller,httpsGet}=require('./net.cjs');
const subs=require('./subscriptions.cjs');
const policy=require('./line-policy.cjs');

async function ports(n) {
    const held=[];
    try {
        for(let i=0;i<n;i++){
            const server=require('node:net').createServer().listen(0,'127.0.0.1');
            held.push(server);
            await once(server,'listening');
        }
        return held.map(s=>s.address().port);
    } finally {for(const s of held)s.close();}
}
function country(response){
    if(response.status!==200)return null;
    const matches=Array.from(response.body.matchAll(/^loc=([A-Z]{2})\r?$/gm));
    return matches.length===1 && matches[0][1]!=='XX'?matches[0][1]:null;
}
async function trace(port){
    if(!Number.isInteger(port)||port<=0)throw new Error('核验端口无效');
    const t=Date.now();
    const res=await httpsGet('https://www.cloudflare.com/cdn-cgi/trace',{
        proxyPort:port,timeoutMs:5500,followRedirects:false,maxBytes:4096,
        headers:{'User-Agent':'LuoJie-Exit-Check/1'}
    });
    return {region:country(res),ms:Date.now()-t};
}

async function measure(settings,rows,{source=subs.providerFile,probe=trace}={}){
    if(!rows.length)return new Map();
    require('./integrity.cjs').verifyRuntime();
    const n=Math.min(4,rows.length);
    const [controllerPort,...local]=await ports(n+1);
    const secret=randomBytes(32).toString('hex');
    const client=controller({controllerPort,secret});
    const result=new Map();
    const ids=[...new Set(rows.map(r=>r.subscriptions[0].id))];
    fs.mkdirSync(PATHS.state,{recursive:true});
    const dir=fs.mkdtempSync(path.join(PATHS.state,'verify-'));
    let child;
    try{
        const providers={};
        for(const [i,id] of ids.entries()){
            if(!/^[a-zA-Z0-9_-]+$/.test(id))throw new Error('订阅编号无效');
            const file=source(id),name='sample'+i+'.yaml';
            if(!fs.lstatSync(file).isFile())throw new Error('订阅缓存无效');
            // No additional plaintext copy. Only a file reference under private data.
            fs.linkSync(file,path.join(dir,name));
            providers[id]={type:'file',path:'./'+name,filter:policy.providerFilter(rows,id)};
        }
        const snapshot=policy.catalog(ids.map(id=>({id})),id=>path.join(dir,'sample'+ids.indexOf(id)+'.yaml'));
        const keys=new Set(snapshot.filter(x=>x.subscriptions.length===1).map(x=>x.subscriptions[0].key));
        if(rows.some(r=>r.subscriptions.length!==1||!keys.has(r.subscriptions[0].key)))throw new Error('核验期间订阅已变更');
        const groups=local.map((_,i)=>({name:'ADP_CHECK_'+i,type:'select',use:ids}));
        const config={
            'allow-lan':false,'bind-address':'127.0.0.1','external-controller':'127.0.0.1:'+controllerPort,
            'external-controller-cors':{'allow-origins':[],'allow-private-network':false},
            secret,'log-level':'silent',mode:'rule',ipv6:false,'geo-auto-update':false,
            profile:{'store-selected':false},tun:{enable:false},
            dns:{enable:true,ipv6:false,'enhanced-mode':'fake-ip',nameserver:settings.dns.nameserver,
                'default-nameserver':settings.dns.defaultNameserver,'proxy-server-nameserver':settings.dns.proxyServerNameserver},
            'proxy-providers':providers,'proxy-groups':groups,
            listeners:local.map((port,i)=>({name:'check'+i,type:'mixed',listen:'127.0.0.1',port,proxy:groups[i].name})),
            rules:['MATCH,REJECT']
        };
        atomicWrite(path.join(dir,'config.yaml'),JSON.stringify(config));
        child=spawn(PATHS.bin,['-d',dir],{cwd:dir,windowsHide:true,stdio:'ignore',timeout:85000});
        let failed=false;
        child.on('error',()=>{failed=true;});
        const start=Date.now();
        while(!await client.version(500).catch(()=>false)){
            if(failed||child.exitCode!==null||Date.now()-start>7000)throw new Error('独立核验内核未就绪');
            await pause(100);
        }
        let next=0;
        const workers=local.map(async(port,i)=>{
            const group=groups[i].name;
            while(next<rows.length && Date.now()-start<72000){
                const row=rows[next++];
                const key=row.subscriptions[0].key;
                await client.select(group,row.name);
                if((await client.proxy(group)).now!==row.name)throw new Error('核验线路不一致');
                const sample=await probe(port).catch(()=>null);
                if((await client.proxy(group)).now!==row.name)throw new Error('核验线路已变更');
                result.set(key,sample);
            }
        });
        const jobs=await Promise.allSettled(workers);
        if(jobs.some(j=>j.status==='rejected'))throw new Error('独立线路核验未完成');
        return result;
    }finally{
        if(child?.pid && child.exitCode===null && !child.signalCode){
            const closed=once(child,'close').catch(()=>{});
            child.kill();
            await closed;
        }
        fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
    }
}
module.exports={country,trace,measure};
