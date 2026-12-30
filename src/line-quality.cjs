'use strict';
const fs=require('node:fs'),path=require('node:path');
const {PATHS,readJson,atomicWrite}=require('./settings.cjs');
const policy=require('./line-policy.cjs');
const subs=require('./subscriptions.cjs');
const {measure}=require('./exit-check.cjs');
const file=path.join(PATHS.state,'line-quality.json');
const interval=30*60*1000;
const lifetime=2*60*60*1000;
const keyOf=row=>row.subscriptions[0].key;

function candidates(settings,providers,source=subs.providerFile){
    if(!Array.isArray(settings.lineRegions))throw new Error('真实出口校验需要配置允许地区');
    policy.regionsFor(settings);
    return policy.catalog(providers,source).filter(x=>policy.permitted(settings,x.name) && x.subscriptions.length===1);
}
function advance(previous,sample,expected,now){
    const previousSamples=previous?.samples||[];
    const matched=sample?.region===expected && Number.isFinite(sample.ms) && sample.ms>0;
    const mismatch=!!sample?.region && sample.region!==expected;
    const samples=[...previousSamples,matched?Math.round(sample.ms):0].slice(-24);
    const valid=samples.filter(Boolean).sort((a,b)=>a-b);
    const median=valid.length?valid[Math.floor(valid.length/2)]:0;
    const jitter=valid.length?valid[Math.floor(valid.length*0.9)]-valid[Math.floor(valid.length*0.1)]:0;
    const loss=Math.round(100*(samples.length-valid.length)/samples.length);
    const misses=matched?0:(previous?.misses||0)+1;
    // One timeout is inconclusive. Explicit country mismatches revoke immediately.
    const verifiedAt=matched?now:mismatch||misses>=2?0:previous?.verifiedAt||0;
    const score=Math.max(0,Math.round(100-Math.min(35,median/35)-Math.min(15,jitter/50)-loss*0.6-Math.min(20,misses*10)));
    const rank=previous && Math.abs(previous.rank-score)<8?previous.rank:score;
    return {checkedAt:now,verifiedAt,region:sample?.region||previous?.region||null,
        samples,misses,loss,median,score,rank,mismatch:mismatch||(!matched && !!previous?.mismatch)};
}
function valid(sample,row,now=Date.now()){
    return Boolean(sample?.verifiedAt>0 && sample.verifiedAt<=now && now-sample.verifiedAt<lifetime &&
        !sample.mismatch && sample.region===row.region);
}
function view(rows,records,now=Date.now()){
    const allowed=[],byRegion={};
    let mismatch=0;
    for(const row of rows){
        const record=records[keyOf(row)];
        const group=byRegion[row.region]??={total:0,verified:0};
        group.total++;
        if(record?.mismatch)mismatch++;
        if(!valid(record,row,now))continue;
        group.verified++;
        const {region,score,rank,median,loss,verifiedAt,misses}=record;
        allowed.push({...row,quality:{region,score,rank,median,loss,verifiedAt,misses,samples:record.samples.length}});
    }
    return {allowed,byRegion,mismatch};
}
function load(){return readJson(file,{})||{};}
function enabled(){return subs.list().filter(x=>x.enabled && fs.existsSync(subs.providerFile(x.id)));}
function state(settings,providers=enabled()){
    const db=load();
    return {...view(candidates(settings,providers),db.records||{}),at:db.at||null};
}
function signature(settings,rows=state(settings).allowed){
    const order=policy.scopes(settings).filter(x=>!x.locked && (x.id==='default'||x.policy)).map(x=>{
        const rule=policy.normalize(x.policy||{mode:'automatic'});
        return [x.id,rule,rule.mode==='follow'?[]:policy.rankedRows(rows,rule).map(keyOf)];
    });
    return require('node:crypto').createHash('sha256')
        .update(JSON.stringify([rows.map(keyOf),order])).digest('hex');
}
function matches(settings,text){
    return text.includes('# verified-lines: '+signature(settings)+'\n');
}
function summary(settings){
    if(!settings.verifiedLines)return null;
    const {at,byRegion,mismatch,allowed}=state(settings);
    return {at,byRegion,mismatch,verified:allowed.length};
}
async function refresh(settings,providers=enabled(),{force=false,source=subs.providerFile,probe=measure}={}){
    if(!settings.verifiedLines)return;
    const rows=candidates(settings,providers,source);
    const db=load(),prev=db.records||{},start=Date.now();
    const due=rows.filter(x=>force || !prev[keyOf(x)] || prev[keyOf(x)].checkedAt>start ||
        start-prev[keyOf(x)].checkedAt>=interval).sort((a,b)=>(prev[keyOf(a)]?.checkedAt||0)-(prev[keyOf(b)]?.checkedAt||0));
    if(!due.length)return;
    const samples=await probe(settings,due.slice(0,64),{source});
    const records={},at=Date.now();
    for(const row of rows){
        const k=keyOf(row);
        if(samples.has(k))records[k]=advance(prev[k],samples.get(k),row.region,at);
        else if(prev[k])records[k]=prev[k];
    }
    // Never persist node names, URLs, credentials, response bodies or exit IPs.
    atomicWrite(file,JSON.stringify({records,at}));
}
module.exports={signature,matches,state,refresh,summary,advance,valid,candidates,view,interval,lifetime};
