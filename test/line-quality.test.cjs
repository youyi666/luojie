'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {country}=require('../src/exit-check.cjs');
const q=require('../src/line-quality.cjs');
const p=require('../src/line-policy.cjs');
const net=require('../src/network.cjs');
const settings={verifiedLines:true,lineRegions:['US','JP','DE']};
const now=1710000000000;
const row=(name,id='a',rank=95)=>({name,region:p.region(name),quality:{rank},multiplier:p.multiplier(name),subscriptions:[{id,key:name}]});
const good=q.advance(null,{region:'DE',ms:340},'DE',now);

test('exit evidence must be a single region on a successful secure response',()=>{
    for(const body of ['','notloc=DE','loc=us','loc=XX','loc=DE\nloc=US','loc=HK<script>'])
        assert.equal(country({status:200,body}),null);
    assert.equal(country({status:301,body:'loc=DE'}),null);
    assert.equal(country({status:200,body:'ip=192.0.2.1\r\nloc=DE\r\n'}),'DE');
    assert.doesNotMatch(JSON.stringify(good),/192\.0/);
});

test('fail closed on changed country, old samples, clock rollback and repeated timeouts',()=>{
    const r=row('DE 1');
    assert.ok(q.valid(good,r,now));
    assert.ok(!q.valid(good,r,now-1));
    assert.ok(!q.valid(good,r,now+q.lifetime));
    assert.ok(!q.valid(good,row('US 1'),now));
    const miss=q.advance(good,null,'DE',now+1);
    assert.ok(q.valid(miss,r,now+1));
    assert.ok(!q.valid(q.advance(miss,null,'DE',now+2),r,now+2));
    for(const region of ['HK','TW','US']){
        const bad=q.advance(good,{region,ms:20},'DE',now+1);
        assert.equal(q.valid(bad,r,now+2),false);
        assert.equal(q.view([r],{[r.name]:bad},now+2).mismatch,1);
        assert.equal(q.valid(q.advance(bad,null,'DE',now+2),r,now+2),false);
    }
});

test('quality score discounts instability, keeps near ties stable, bounds history',()=>{
    let v=good;
    for(let i=0;i<32;i++)v=q.advance(v,{region:'DE',ms:340+i},'DE',now+i);
    assert.equal(v.samples.length,24);
    assert.equal(v.rank,good.rank);
    const unstable=q.advance(v,null,'DE',now+33);
    assert.ok(unstable.score<v.score);
    assert.ok(unstable.loss>0);
});

test('reusing a label cannot inherit verification after changing the proxy address',t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'verified-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const file=path.join(dir,'source.yml');
    const write=server=>fs.writeFileSync(file,JSON.stringify({proxies:[{name:'DE 1',type:'http',server,port:8080}]}));
    const list=[{id:'a'}];
    write('192.0.2.1');
    const first=q.candidates(settings,list,()=>file);
    assert.equal(first.length,1);
    const records={[first[0].subscriptions[0].key]:good};
    write('192.0.2.2');
    const changed=q.candidates(settings,list,()=>file);
    assert.equal(q.view(changed,records,now).allowed.length,0);
    assert.notEqual(q.signature(settings,first),q.signature(settings,changed));
    assert.equal(q.candidates(settings,[...list,{id:'b'}],()=>file).length,0);
});

test('manual recovery follows pin first, subscription and multiplier, no cross-country fallback',()=>{
    const rule=p.normalize({mode:'manual',name:'DE 1 x1',subscriptionId:'a',failover:true,maxMultiplier:2});
    const rows=[row('DE 2 x2'),row('US x1'),row('DE 3 x1','b'),row('DE 1 x1','a',50),row('DE 4 x3')];
    assert.deepEqual(p.rankedRows(rows,rule).map(x=>x.name),['DE 1 x1','DE 2 x2']);
    assert.equal(p.rankedRows(rows,{...rule,failover:false}).length,1);
    assert.deepEqual(p.compile('default','PROJECT_PROXY',rule,[],[{id:'a'}],'',true)[0].proxies,['REJECT']);
    assert.throws(()=>p.normalize({...rule,failover:1}));
});

test('page status and anonymous API authentication remain independent',async()=>{
    const calls=[];
    const result=await net.serviceCheck({},'https://chatgpt.com/',async(_,url,opts)=>{
        calls.push(url);assert.equal(opts.compare,false);
        return {proxy:{state:'restricted',status:calls.length===1?403:401}};
    });
    assert.equal(calls.length,2);
    assert.equal(result.proxy.status,403);
    assert.equal(result.service.state,'auth');
    const custom=await net.serviceCheck({},'https://example.test/',async()=>({proxy:{status:200}}));
    assert.equal(custom.service,undefined);
});
