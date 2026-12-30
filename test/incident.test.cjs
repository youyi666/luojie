'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {buildSimpleStatus}=require('../src/simple-status.cjs');
const network=require('../src/network.cjs');
const base={subscriptions:[{enabled:true}],mihomo:{running:true,healthy:true},computer:{active:true}};
test('dashboard keeps restore available if TUN failed',()=>{
    const result=buildSimpleStatus({...base,computer:{active:false,restoreAvailable:true}});
    assert.equal(result.nextAction.kind,'toggle_off');
    assert.equal(result.state,'attention');
});
test('dashboard does not turn a restricted endpoint into a success',()=>{
    const sites=[{name:'fixture',check:{at:new Date().toISOString(),proxy:{state:'restricted'}}}];
    const result=buildSimpleStatus({...base,sites});
    assert.equal(result.state,'attention');
    assert.equal(result.nextAction.kind,'diagnose');
});
test('locked guard keeps the actual master switch visible',()=>{
    const result=buildSimpleStatus({...base,guard:{enabled:true,allowed:false,manualPaused:true}});
    assert.equal(result.quickMeta.fullComputer,true);
    assert.equal(result.nextAction.kind,'guard');
});
test('automatic line test leaves unrelated streams running',async()=>{
    let flushes=0;
    const client={proxies:async()=>({proxies:{PROJECT_AUTO:{type:'URLTest',now:'fixture'}}}),
        groupDelay:async()=>({fixture:20}),flushConnections:async()=>{flushes++;return {closed:1}}};
    await network.heal({},{scope:'ai',client});
    assert.equal(flushes,0);
});
test('available nodes cannot override a locked AI exit during repair',async()=>{
    const client={proxies:async()=>({proxies:{PROJECT_AUTO:{type:'URLTest',now:'fixture'}}}),groupDelay:async()=>({fixture:20})};
    const result=await network.heal({aiGuard:{enabled:true}},{client,guard:{heal:async()=>({allowed:false,reason:'paused'})}});
    assert.equal(result.ok,false);
});
test('legacy DNS validator accepts only known complete profiles',()=>{
    const source=require('fs').readFileSync(require('path').join(__dirname,'legacy-validator.cjs'),'utf8');
    const pure=source.slice(source.indexOf('const DEFAULT_ALLOWED_MATCH_TARGETS'),source.indexOf('function runMihomoTest'));
    function check(pair){
        const text=['mixed-port: 53933','external-controller: "127.0.0.1:53934"','dns:','  enhanced-mode: fake-ip','  proxy-server-nameserver:',...pair.map(v=>'    - '+v),'proxy-providers: {}','rules:','  - MATCH,PROJECT_PROXY'].join('\n');
        return require('vm').runInNewContext(pure+'\nvalidateStatic("fixture",text,{})',{text},{timeout:1000}).errors;
    }
    const a=['223.5.5.5','119.29.29.29'], b=['https://query.nmsls.pub/dns-query','tls://query.nmsls.pub:8453'];
    for(const pair of [a,b])assert.equal(check(pair).length,0);
    for(const pair of [[],[a[0],a[0]],[a[0],b[1]],['192.0.2.1',a[1]]])assert.equal(check(pair).length,1);
});
test('empty regional automatic pool must not strand the default route',async()=>{
    const proxies={
        PROJECT_PROXY:{type:'Selector',now:'PROJECT_US_AUTO',all:['PROJECT_US_AUTO','PROJECT_AUTO']},
        PROJECT_US_AUTO:{type:'URLTest',now:'COMPATIBLE',all:['COMPATIBLE']},
        PROJECT_AUTO:{type:'URLTest',now:'live',all:['live']},
    };
    const client={proxies:async()=>({proxies}),groupDelay:async name=>name==='PROJECT_AUTO'?{live:110}:{},
        select:async (group,name)=>{proxies[group].now=name}};
    const res=await network.heal({},{client});
    assert.equal(res.switchedMain,'PROJECT_AUTO');
    assert.equal(proxies.PROJECT_PROXY.now,'PROJECT_AUTO');
});
test('failed measurement must not overwrite manual selection or drop live traffic',async()=>{
    let changes=0;
    const proxies={PROJECT_PROXY:{type:'Selector',now:'chosen',all:['PROJECT_AUTO','chosen']},
        PROJECT_AUTO:{type:'URLTest',now:'chosen',all:['chosen']}};
    const client={proxies:async()=>({proxies}),groupDelay:async()=>{throw Error('timeout')},
        select:async()=>{changes++},flushConnections:async()=>{changes++;return {closed:1}}};
    const res=await network.heal({},{client});
    assert.equal(res.ok,false);
    assert.equal(changes,0);
});
test('startup only falls back from an empty regional pool to a live group, preserving fixed exits', async()=>{
    const {recoverEmptyRegionalPool}=require('../src/front-routes.cjs');
    const groups={PROJECT_PROXY:{now:'PROJECT_US_AUTO',all:['PROJECT_US_AUTO','PROJECT_AUTO']},
        PROJECT_US_AUTO:{type:'URLTest',all:['COMPATIBLE']},PROJECT_AUTO:{type:'URLTest',now:'fixture',all:['fixture']},
        fixture:{alive:false}};
    const changes=[],client={select:async (...pair)=>changes.push(pair)};
    assert.equal(await recoverEmptyRegionalPool({},client,groups),false);
    groups.fixture.alive=true;
    assert.equal(await recoverEmptyRegionalPool({residential:{enabled:true,scope:'all'}},client,groups),false);
    assert.equal(await recoverEmptyRegionalPool({},client,groups),true);
    groups.PROJECT_US_AUTO.all=['real'];
    assert.equal(await recoverEmptyRegionalPool({},client,groups),false);
    assert.deepEqual(changes,[['PROJECT_PROXY','PROJECT_AUTO']]);
});
