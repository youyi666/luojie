'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs');const os=require('os');const path=require('path');
const http=require('http');const net=require('net');const yaml=require('js-yaml');
const {createGate}=require('../src/guard-proxy.cjs');
const guard=require('../src/ai-guard.cjs');

test('一键准备允许短暂 TLS 失败后重新累计三次稳定检测，身份变化立即拒绝', async () => {
    let ticks = 0, streak = 0;
    const s = { aiGuard:{ enabled:true,expectedIp:'8.8.8.8',node:'fixed',autoApprove:false } };
    const instance = { start:async()=>{}, tick:async()=>{ticks++;streak=ticks===1?0:ticks-1;},
        status:()=>({checking:false,streak,reason:'temporary TLS error',latest:streak?{ip:'8.8.8.8',node:'fixed'}:null}),resume:async()=>({allowed:true}) };
    assert.equal((await guard.prepare(s,instance,{sleep:async()=>{}})).allowed,true);assert.equal(ticks,4);
    instance.status=()=>({checking:false,streak:0,reason:'出口 IP 变化',latest:{ip:'1.1.1.1',node:'fixed'}});
    await assert.rejects(guard.prepare(s,instance,{sleep:async()=>{}}),/IP 变化/);
});
const {DEFAULTS,loadTools}=require('../src/settings.cjs');
const {renderConfig}=require('../src/config_builder.cjs');
const inject=require('../src/inject.cjs');
const access=require('../src/access.cjs');
const {httpsGet}=require('../src/net.cjs');
test('家里备用来源在手动确认模式下仍需三次稳定，任何备用IP变化立即锁定',async t=>{
    const s=settings();s.aiGuard.tools=['openai'];let backup='8.8.8.8';
    const sampleDeps={sleep:async()=>{},client:()=>({proxies:async()=>({proxies:{[guard.PIN]:{now:s.aiGuard.node},[s.aiGuard.node]:{type:'Vless'}}})}),
        get:async url=>url.includes('api.ipify.org')?{status:403,body:'blocked'}:url.includes('cloudflare.com')?{status:200,body:'ip='+backup+'\n'}:{status:200,body:'8.8.8.8'},
        probe:async()=>({status:401,ms:1})};
    const g=guard.create(()=>s,{file:temp(t),sample:()=>guard.sample(s,sampleDeps),notify:async()=>{},log:()=>{}});
    t.after(()=>g.stop());await g.start();await waitFor(()=>g.status().streak===1);await g.tick();await g.tick();
    assert.equal(g.status().streak,3);assert.equal(g.status().allowed,false);
    assert.deepEqual(g.status().latest.sources,['amazon','cloudflare']);
    await g.resume();assert.equal(g.status().allowed,true);
    backup='1.1.1.1';await g.tick();assert.equal(g.status().allowed,false);assert.match(g.status().reason,/IP 变化|不一致/);
});
test('家里固定住宅前置组失配时不发送出口探测',async()=>{
    const s={residential:{enabled:true,node:'home'},customProxies:[{name:'home',dialerProxy:'US-fixed'}],aiGuard:{enabled:true,node:'home',expectedIp:'8.8.8.8',tools:['openai']}};
    let requests=0;
    await assert.rejects(guard.sample(s,{client:()=>({proxies:async()=>({proxies:{[guard.PIN]:{now:'home'},home:{type:'Http'},'US-fixed':{type:'Vless'},ADP_RESIDENTIAL_FRONT:{type:'Selector',now:'REJECT',all:['REJECT','US-fixed']}}})}),
        get:async()=>{requests++;return{status:200,body:'8.8.8.8'};},probe:async()=>({status:401,ms:1})}),e=>e.kind==='identity'&&e.identityType==='route');
    assert.equal(requests,0);
});
function temp(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adp-guard-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return path.join(dir,'guard.json');}
const settings=()=>({...DEFAULTS,secret:'test',aiGuard:{...guard.DEFAULTS,enabled:true,port:0,node:'fixed.node+[US]',expectedIp:'8.8.8.8',intervalSec:60,maxLatencyMs:4000,maxJitterMs:2000,autoResume:false,autoApprove:false,allowSingleSource:false,ignoreLatencyJitter:false,fastRetryMs:0,failureThreshold:1}});
async function waitFor(fn){for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,5));}throw new Error('timeout');}
async function setup(t,extra={}){
    const s=settings();let result={ip:'8.8.8.8',node:s.aiGuard.node,ms:100},failure=null,killed=[];
    const g=guard.create(()=>s,{file:temp(t),sample:async()=>{if(failure)throw new Error(failure);return{...result};},notify:async()=>{},kill:pid=>{killed.push(pid);return true;},...extra});
    t.after(()=>g.stop());await g.start();await waitFor(()=>g.status().lastCheck);await g.tick();await g.tick();
    return{g,s,result,killed,fail(value){failure=value;}};
}
test('保护入口：端口冲突、无效 IP、自动组配置与工具列表校验',()=>{
    const c={...guard.DEFAULTS,enabled:true,node:'fixed',expectedIp:'8.8.8.8'};
    assert.doesNotThrow(()=>guard.validateConfig(c,DEFAULTS));
    assert.throws(()=>guard.validateConfig({...c,port:17997},DEFAULTS),/冲突/);
    assert.throws(()=>guard.validateConfig({...c,expectedIp:'127.0.0.1'},DEFAULTS),/公网/);
    assert.throws(()=>guard.validateConfig({...c,tools:['invented']},DEFAULTS),/网站/);
    assert.throws(()=>guard.inspectRoute({AI_EXIT_PIN:{now:'AUTO'},AUTO:{now:'fixed'}},{node:'AUTO'}),/固定/);
    assert.equal(guard.publicIp('100.64.0.1'),false);assert.equal(guard.publicIp('8.8.8.8'),true);
});
test('固定监听器只在本机，初始 REJECT，精确过滤节点，不继承默认自动选线',()=>{
    const s=settings();s.aiGuard.port=19100;
    const doc=yaml.load(renderConfig({settings:s,tools:loadTools(),providers:[{id:'sub_test',kind:'file'}],proxyRules:[],cnRules:[]}));
    const pin=doc['proxy-groups'].find(g=>g.name===guard.PIN);
    assert.deepEqual(pin.proxies,['REJECT']);assert.ok(new RegExp(pin.filter).test(s.aiGuard.node));assert.ok(!new RegExp(pin.filter).test('fixedXnodeUS'));
    assert.equal(doc.listeners[0].listen,'127.0.0.1');assert.equal(doc.listeners[0].proxy,guard.PIN);
    assert.equal(inject.proxyUrl(s),'http://127.0.0.1:19100');
    const browser=access.browserPlan(s,{}, {candidates:[['edge','C:/edge.exe']],exists:()=>true,dataDir:'C:/test'});
    assert.ok(browser.profile.includes('protected-19100'));assert.ok(browser.args.includes('--proxy-server=http://127.0.0.1:19100'));
    const vars=inject.proxyEnv({...s,noProxy:['chatgpt.com']}).set;assert.ok(!vars.NO_PROXY.includes('chatgpt.com'),'保护注入不得允许绕过 AI 域名');
});
test('两个出口一致且固定组前后未变才接受样本；失败和漂移均不能蒙混通过',async()=>{
    const s=settings();s.aiGuard.tools=['openai'];
    let ips=['8.8.8.8','8.8.8.8'],calls=0;
    const deps={sleep:async()=>{},client:()=>({proxies:async()=>({proxies:{[guard.PIN]:{now:s.aiGuard.node},[s.aiGuard.node]:{type:'Vless'}}})}),get:async()=>({status:200,body:ips[calls++%2]}),probe:async()=>({status:401,ms:10})};
    assert.equal((await guard.sample(s,deps)).ip,'8.8.8.8');
    calls=0;ips=['8.8.8.8','1.1.1.1'];await assert.rejects(guard.sample(s,deps),/不一致/);
    calls=0;ips=['8.8.8.8','8.8.8.8'];deps.probe=async()=>({status:429,ms:10});const restricted=await guard.sample(s,deps);assert.equal(restricted.ip,'8.8.8.8');assert.equal(restricted.checks[0].ok,false);assert.match(restricted.checks[0].error,/429/);
    deps.probe=async()=>({status:200,ms:10});let reads=0;deps.client=()=>({proxies:async()=>({proxies:{[guard.PIN]:{now:++reads===1?s.aiGuard.node:'REJECT'},[s.aiGuard.node]:{type:'Vless'}}})});await assert.rejects(guard.sample(s,deps),/固定/);
});
test('先完成双源出口再做平台探测；平台失败保留单独诊断',async()=>{
    const s=settings();s.aiGuard.tools=['openai'];let clock=0,probeCalls=0,finishProbe;
    const pending=guard.sample(s,{now:()=>clock,sleep:async()=>{},client:()=>({proxies:async()=>({proxies:{[guard.PIN]:{now:s.aiGuard.node},[s.aiGuard.node]:{type:'Vless'}}})}),get:async()=>{clock=6000;return{status:200,body:'8.8.8.8'};},probe:()=>{probeCalls++;return new Promise(resolve=>{finishProbe=resolve;});}});
    await waitFor(()=>finishProbe);
    assert.equal(probeCalls,1);
    clock=9000;finishProbe({status:403,ms:3000});const r=await pending;
    assert.equal(r.ms,6000);assert.equal(r.durationMs,9000);assert.equal(r.observedAt,new Date(6000).toISOString());assert.equal(r.checks[0].ok,false);
    const broken=await guard.sample(s,{sleep:async()=>{},client:()=>({proxies:async()=>({proxies:{[guard.PIN]:{now:s.aiGuard.node},[s.aiGuard.node]:{type:'Vless'}}})}),get:async()=>({status:200,body:'8.8.8.8'}),probe:async()=>{throw new Error('Gemini TLS timeout');}});
    assert.equal(broken.ip,'8.8.8.8');assert.equal(broken.checks[0].ok,false);assert.match(broken.checks[0].error,/timeout/);
});
test('两个探测站一致但不等于认可出口仍立即拒绝，不等待平台探测',async()=>{
    const s=settings();s.aiGuard.tools=['openai'];let probed=false;
    const pending=guard.sample(s,{sleep:async()=>{},client:()=>({proxies:async()=>({proxies:{[guard.PIN]:{now:s.aiGuard.node},[s.aiGuard.node]:{type:'Vless'}}})}),get:async()=>({status:200,body:'1.1.1.1'}),probe:()=>{probed=true;return Promise.resolve({status:401,ms:100});}});
    await assert.rejects(pending,e=>e.kind==='identity'&&e.identityType==='ip'&&/IP 变化/.test(e.message));
    assert.equal(probed,false);
});
test('身份来源传输失败只使用一次独立备用，单源不放行；平台有限重试保持独立',async()=>{
    const s=settings();s.aiGuard.tools=['openai'];
    let ipCalls=0,probeCalls=0,delays=[],clock=0;
    const deps={sleep:async ms=>{delays.push(ms);clock+=ms;},now:()=>clock,
        client:()=>({proxies:async()=>({proxies:{[guard.PIN]:{now:s.aiGuard.node},[s.aiGuard.node]:{type:'Vless'}}})}),
        get:async url=>{ipCalls++;if(ipCalls<=2)throw new Error('Client network socket disconnected before secure TLS connection was established');return{status:200,body:'ip=8.8.8.8\n'};},
        probe:async()=>{probeCalls++;return{status:401,ms:10};}};
    await assert.rejects(guard.sample(s,deps),e=>e.code==='INSUFFICIENT_SOURCES');
    assert.equal(ipCalls,3);assert.equal(probeCalls,0);assert.deepEqual(delays,[]);
    ipCalls=0;deps.get=async()=>{ipCalls++;clock+=120;return{status:200,body:'8.8.8.8'};};
    const r=await guard.sample(s,deps);
    assert.equal(r.ip,'8.8.8.8');assert.equal(r.ms,120);assert.equal(ipCalls,2);assert.deepEqual(delays,[150]);
    assert.equal(guard.isTransientProbeError(new Error('Client network socket disconnected before secure TLS connection was established')),true);
    assert.equal(guard.isTransientProbeError(new Error('代理 CONNECT 失败：HTTP/1.1 502')),true);
    assert.equal(guard.isTransientProbeError(new Error('出口 IP 变化：期望 1，当前 2')),false);
    ipCalls=0;delays=[];deps.get=async()=>{ipCalls++;return{status:200,body:'1.1.1.1'};};
    await assert.rejects(guard.sample(s,deps),e=>e.kind==='identity'&&/IP 变化/.test(e.message));
    assert.equal(ipCalls,1);assert.deepEqual(delays,[]);
});

test('启动锁定、3 次稳定后只允许手动恢复；IP 改变立即锁定且不自动接受新出口',async t=>{
    const {g,result}=await setup(t);assert.equal(g.status().allowed,false);assert.equal(g.status().streak,3);
    await g.resume();assert.equal(g.status().allowed,true);
    result.ip='1.1.1.1';await g.tick();assert.equal(g.status().allowed,false);assert.match(g.status().reason,/IP 变化/);
    await g.tick();await g.tick();await g.tick();assert.equal(g.status().allowed,false);await assert.rejects(g.resume(),/3 次/);
    assert.ok(g.status().alerts.length>0);
});
test('3次稳定后传输失败不得沿用旧连续计数放行；一次新成功不能绕过连续要求；身份变化始终拒绝',async t=>{
    const {g,result,fail}=await setup(t);
    assert.equal(g.status().streak,3);assert.equal(g.status().allowed,false);assert.match(g.status().reason,/请确认出口 IP 后恢复/);
    fail('Client network socket disconnected before secure TLS connection was established');
    await g.tick();
    assert.equal(g.status().allowed,false);assert.equal(g.status().phase,'locked');
    assert.ok(g.status().streak<3);assert.doesNotMatch(g.status().reason,/请确认出口 IP 后恢复/);
    await assert.rejects(g.resume(),/连续 3 次稳定检测/);
    fail(null);await g.tick();
    assert.equal(g.status().allowed,false);assert.equal(g.status().streak,1);
    await assert.rejects(g.resume(),/连续 3 次稳定检测/);
    await g.tick();assert.equal(g.status().streak,2);await assert.rejects(g.resume(),/连续 3 次稳定检测/);
    result.ip='1.1.1.1';await g.tick();
    assert.equal(g.status().allowed,false);assert.ok(g.status().streak<3);assert.match(g.status().reason,/IP 变化/);
    await assert.rejects(g.resume(),/连续 3 次稳定检测|IP/);
});

test('用户点击应用接入可检测并恢复已指定出口；错误出口始终不放行', async t => {
    const { g, s, result } = await setup(t);
    assert.equal((await guard.prepare(s, g)).allowed, true);
    await g.lock('test', false); result.ip = '1.1.1.1';
    await assert.rejects(guard.prepare(s, g), /IP 变化/); assert.equal(g.status().allowed, false);
});
test('准备接入期间用户点击暂停，准备操作不得重新放行', async t => {
    const { g, s } = await setup(t); await g.lock('用户暂停', false);
    await assert.rejects(guard.prepare(s, g, { isCancelled: () => true }), /用户已暂停/);
    assert.equal(g.status().allowed, false);
});
test('抖动、探测错误都暂停；恢复检测成功仍不自动解锁',async t=>{
    const {g,result,fail}=await setup(t);await g.resume();result.ms=2500;await g.tick();assert.equal(g.status().allowed,false);assert.match(g.status().reason,/波动/);
    result.ms=100;await g.tick();await g.tick();await g.tick();await g.tick();await g.resume();fail('timeout');await g.tick();assert.match(g.status().reason,/检测失败/);assert.equal(g.status().allowed,false);
    fail(null);await g.tick();await g.tick();await g.tick();assert.equal(g.status().allowed,false);
});
test('检查租约过期会拒绝连接；重建保护实例不沿用放行状态',async t=>{
    let clock=Date.now();const {g,s}=await setup(t,{now:()=>clock});await g.resume();clock+=200000;assert.equal(g.status().allowed,false);
    await waitFor(()=>g.status().phase==='locked');assert.match(g.status().reason,/过期/);
    const other=guard.create(()=>s,{file:temp(t)});assert.equal(other.status().allowed,false);assert.equal(other.status().phase,'locked');
});

test('短暂故障后只在原认可 IP 连续两次稳定时自动恢复；初次启动不自动放行',async t=>{
    const {g,s,result,fail}=await setup(t);s.aiGuard.autoResume=true;
    await g.tick();assert.equal(g.status().allowed,false);
    await g.resume();fail('timeout');await g.tick();
    assert.equal(g.status().phase,'recovering');assert.equal(g.status().allowed,false);
    fail(null);await g.tick();assert.equal(g.status().allowed,false);await g.tick();assert.equal(g.status().allowed,true);
    result.ip='1.1.1.1';await g.tick();assert.equal(g.status().phase,'locked');
    result.ip='8.8.8.8';await g.tick();await g.tick();await g.tick();assert.equal(g.status().allowed,false);
});

test('受信任内核恢复期间立即阻断且不采样，完成后需两次新的稳定样本',async t=>{
    const epoch={active:false,generation:0};let calls=0;
    const {g,s}=await setup(t,{recoveryState:()=>({...epoch}),sample:async()=>{calls++;return{ip:'8.8.8.8',node:'fixed.node+[US]',ms:100};}});
    s.aiGuard.autoResume=true;await g.resume();
    const before=calls;epoch.active=true;epoch.generation++;
    assert.equal(g.status().allowed,false,'恢复标志出现后不能继续接受新连接');
    await g.lock('代理内核正在恢复',false,{recoverable:true,terminate:false});
    await g.tick();assert.equal(calls,before);assert.equal(g.status().phase,'recovering');
    epoch.active=false;epoch.generation++;
    await g.tick();assert.equal(g.status().allowed,false);assert.equal(g.status().streak,1);
    await g.tick();assert.equal(g.status().allowed,true);
});

test('采样跨越完整内核恢复epoch时不累计旧成功，仍保留同配置自动恢复权',async t=>{
    const epoch={active:false,generation:0};let pending=null;
    const {g,s}=await setup(t,{recoveryState:()=>({...epoch}),sample:async()=>pending||{ip:'8.8.8.8',node:'fixed.node+[US]',ms:100}});
    s.aiGuard.autoResume=true;await g.resume();
    let finish;pending=new Promise(resolve=>{finish=resolve;});
    const tick=g.tick();epoch.active=true;epoch.generation++;epoch.active=false;epoch.generation++;
    finish({ip:'8.8.8.8',node:s.aiGuard.node,ms:100});await tick;pending=null;
    assert.equal(g.status().streak,0);assert.equal(g.status().phase,'recovering');
    await g.tick();assert.equal(g.status().allowed,false);
    await g.tick();assert.equal(g.status().allowed,true);
});

test('新内核REJECT快照与恢复回调交错时不丢失审批，人工稳定REJECT仍硬锁',async t=>{
    const epoch={active:false,generation:0};let pending=null,manualReject=false;
    const {g,s}=await setup(t,{recoveryState:()=>({...epoch}),sample:async()=>{
        if(pending)return pending;
        if(manualReject)guard.inspectRoute({AI_EXIT_PIN:{now:'REJECT'}},{node:'fixed.node+[US]'});
        return{ip:'8.8.8.8',node:'fixed.node+[US]',ms:100};
    }});
    s.aiGuard.autoResume=true;await g.resume();
    let fail;pending=new Promise((_,reject)=>{fail=reject;});
    const tick=g.tick();epoch.active=true;epoch.generation++;
    await g.lock('代理内核正在恢复',false,{recoverable:true,terminate:false});
    epoch.active=false;epoch.generation++;
    const error=new Error('固定前置尚为REJECT');error.kind='identity';error.identityType='route';fail(error);
    await tick;pending=null;
    assert.equal(g.status().phase,'recovering');
    await g.tick();await g.tick();assert.equal(g.status().allowed,true);
    manualReject=true;await g.tick();assert.equal(g.status().phase,'locked');
    manualReject=false;await g.tick();await g.tick();await g.tick();
    assert.equal(g.status().allowed,false,'人工换组不能被内核恢复标志洗成可自动恢复');
});

test('真实IP漂移或未知身份异议不能被恢复epoch和guard generation变化掩盖',async t=>{
    for(const kind of ['returned-ip','ip-error','unknown-identity']){
        const epoch={active:false,generation:0};let pending=null;
        const {g,s}=await setup(t,{recoveryState:()=>({...epoch}),sample:async()=>pending||{ip:'8.8.8.8',node:'fixed.node+[US]',ms:100}});
        s.aiGuard.autoResume=true;await g.resume();
        let finish,fail;pending=new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
        const tick=g.tick();epoch.active=true;epoch.generation++;
        await g.lock('代理内核正在恢复',false,{recoverable:true,terminate:false});
        epoch.active=false;epoch.generation++;
        if(kind==='returned-ip')finish({ip:'1.1.1.1',node:s.aiGuard.node,ms:100});
        else {const error=new Error('已确认出口身份不符');error.kind='identity';if(kind==='ip-error')error.identityType='ip';fail(error);}
        await tick;pending=null;
        assert.equal(g.status().phase,'locked',kind);
        await g.tick();await g.tick();await g.tick();
        assert.equal(g.status().allowed,false,kind+'不得自动恢复');
    }
});

test('恢复期间手动暂停或修改住宅前置会取消自动恢复权',async t=>{
    for(const change of ['pause','front']){
        const epoch={active:false,generation:0};
        const {g,s}=await setup(t,{recoveryState:()=>({...epoch})});
        s.aiGuard.autoResume=true;
        s.residential={enabled:true,node:s.aiGuard.node};
        s.customProxies=[{name:s.aiGuard.node,server:'gateway.example.com',port:12323,username:'fixture-user',password:'fixture-password',dialerProxy:'US-one'}];
        await g.resume();epoch.active=true;epoch.generation++;
        await g.lock('代理内核正在恢复',false,{recoverable:true,terminate:false});
        if(change==='pause')await g.lock('用户主动暂停',false);
        else s.customProxies[0].dialerProxy='US-two';
        epoch.active=false;epoch.generation++;
        await g.tick();await g.tick();await g.tick();
        assert.equal(g.status().allowed,false,change);
        assert.equal(g.status().phase,'locked',change);
    }
});

test('单次普通失败不续租也不断流，连续失败才暂停；IP 改变仍立即阻断',async t=>{
    const {g,s,result,fail}=await setup(t);s.aiGuard.failureThreshold=2;s.aiGuard.autoResume=true;await g.resume();
    const lease=g.status().leaseUntil;fail('timeout');await g.tick();assert.equal(g.status().allowed,true);assert.equal(g.status().failures,1);assert.equal(g.status().leaseUntil,lease);
    fail(null);await g.tick();assert.equal(g.status().failures,0);assert.equal(g.status().allowed,true);
    fail('timeout');await g.tick();await g.tick();assert.equal(g.status().allowed,false);assert.equal(g.status().phase,'recovering');
    fail(null);await g.tick();await g.tick();assert.equal(g.status().allowed,true);
    result.ip='1.1.1.1';await g.tick();assert.equal(g.status().allowed,false);assert.equal(g.status().phase,'locked');
});
test('等待确认或已经暂停时仅记录诊断；真正从放行变为暂停才通知一次',async t=>{
    let clock=1000000,notices=0;const {g,fail}=await setup(t,{now:()=>clock,notify:async()=>{notices++;}});
    fail('first failure');await g.tick();clock+=600000;fail('different failure');await g.tick();await Promise.resolve();assert.equal(notices,0);assert.equal(g.status().alerts.at(-1).notify,false);
    fail(null);await g.tick();await g.tick();await g.tick();await g.resume();fail('timeout');await g.tick();await Promise.resolve();assert.equal(notices,1);assert.equal(g.status().alerts.at(-1).notify,true);
    clock+=600000;fail('TLS error');await g.tick();await Promise.resolve();assert.equal(notices,1);assert.equal(g.status().alerts.at(-1).notify,false);
});
test('平台异常不使已确认出口断流，出口恢复成功清除旧重试说明；租约从实际 IP 观测时刻计算',async t=>{
    let clock=1000000;const {g,s,result,fail}=await setup(t,{now:()=>clock});s.aiGuard.failureThreshold=2;await g.resume();
    fail('temporary error');await g.tick();assert.match(g.status().reason,/重试/);
    fail(null);clock+=1000;result.observedAt=new Date(clock-1000).toISOString();result.checks=[{tool:'gemini',ok:false,error:'TLS failure'}];await g.tick();
    assert.equal(g.status().allowed,true);assert.equal(g.status().platformWarnings.length,1);assert.doesNotMatch(g.status().reason,/重试/);assert.equal(g.status().leaseUntil,clock-1000+150000);
});

test('单次失败容错仍受租约和固定组身份约束，不因重试无限保留旧连接',async t=>{
    let clock=Date.now(),badIdentity=false;
    const {g,s}=await setup(t,{now:()=>clock,sample:async()=>{if(badIdentity){const e=new Error('固定组改变');e.kind='identity';throw e;}return{ip:'8.8.8.8',node:'fixed.node+[US]',ms:100};}});
    s.aiGuard.failureThreshold=2;await g.resume();badIdentity=true;await g.tick();assert.equal(g.status().allowed,false);
    badIdentity=false;await g.tick();await g.tick();await g.tick();await g.resume();clock+=200000;assert.equal(g.status().allowed,false);
    await waitFor(()=>g.status().phase==='locked');
});

test('手动暂停、身份异常和关闭策略不被自动恢复；已开始的旧检测不能解除暂停',async t=>{
    const {g,s,fail}=await setup(t);s.aiGuard.autoResume=true;await g.resume();
    await g.lock('用户暂停',false);fail('timeout');await g.tick();fail(null);await g.tick();await g.tick();await g.tick();assert.equal(g.status().allowed,false);
    await g.resume();
    const original=guard.inspectRoute;assert.throws(()=>original({AI_EXIT_PIN:{now:'REJECT'}},{node:'fixed'}),e=>e.kind==='identity');
    s.aiGuard.action='close';fail('timeout');await g.tick();assert.equal(g.status().phase,'locked');
    fail(null);await g.tick();await g.tick();await g.tick();assert.equal(g.status().allowed,false);
});

test('自动恢复遇到新的失败会重新累计；直接修改认可出口会立即使租约无效',async t=>{
    const {g,s,fail}=await setup(t);s.aiGuard.autoResume=true;await g.resume();
    fail('timeout');await g.tick();fail(null);await g.tick();fail('timeout');await g.tick();fail(null);await g.tick();assert.equal(g.status().allowed,false);await g.tick();assert.equal(g.status().allowed,true);
    s.aiGuard.expectedIp='1.1.1.1';assert.equal(g.status().allowed,false);await g.tick();assert.equal(g.status().phase,'locked');
});

test('手动暂停使正在等待的采样失效；固定组身份异常后原 IP 回归也不自动放行',async t=>{
    let pending=null,identityFailure=false;
    const {g,s}=await setup(t,{sample:async()=>{
        if(identityFailure){const error=new Error('固定组改变');error.kind='identity';throw error;}
        if(pending)return pending.promise;
        return {ip:'8.8.8.8',node:'fixed.node+[US]',ms:100};
    }});
    s.aiGuard.autoResume=true;await g.resume();
    let complete;pending={promise:new Promise(resolve=>{complete=resolve;})};
    const check=g.tick();await g.lock('用户暂停',false);complete({ip:'8.8.8.8',node:s.aiGuard.node,ms:100});await check;pending=null;
    assert.equal(g.status().streak,0);assert.equal(g.status().allowed,false);
    await g.tick();await g.tick();await g.tick();await g.resume();identityFailure=true;await g.tick();assert.equal(g.status().phase,'locked');
    identityFailure=false;await g.tick();await g.tick();await g.tick();assert.equal(g.status().allowed,false);
});
test('关闭策略只结束明确登记且身份一致的 AI 进程，PID 复用和共享浏览器不关闭',async t=>{
    let actual={pid:99123,name:'claude.exe',path:'C:/ai/claude.exe',created:'2026-10-30T01:00:00Z'};
    const {g,s,killed}=await setup(t,{processById:async()=>({...actual})});s.aiGuard.action='close';await g.register(actual.pid);await g.resume();await g.lock('failure');assert.deepEqual(killed,[99123]);
    await g.tick();await g.tick();await g.tick();await g.resume();actual.created='2026-10-30T02:00:00Z';await g.lock('changed');assert.deepEqual(killed,[99123]);
    actual.name='msedge.exe';await assert.rejects(g.register(actual.pid),/独立进程/);
});
test('AI 启动预检未通过时不启动应用',async()=>{
    let started=false;
    await assert.rejects(access.runManaged({...DEFAULTS,aiGuard:{enabled:true}},'test',[],{}, {healthy:async()=>true,assertGuard:async()=>{throw new Error('locked');},run:async()=>{started=true;}}),/locked/);
    assert.equal(started,false);
});
test('真实 HTTP/CONNECT 入口：关闭时拒绝，放行只走本机上游，锁定会切断已建隧道',async t=>{
    let open=false, hits=0, currentClient;
    const upstream=http.createServer((req,res)=>{hits++;res.end('via fixed upstream');});
    const upstreamSockets=new Set();upstream.on('connection',s=>{upstreamSockets.add(s);s.on('close',()=>upstreamSockets.delete(s));});
    upstream.on('connect',(_req,s)=>{hits++;s.write('HTTP/1.1 200 OK\r\n\r\n');s.on('data',data=>s.write(data));});
    await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
    const gate=createGate({allowed:()=>open,targetPort:()=>upstream.address().port,status:()=>({allowed:open})});const port=await gate.listen(0);
    t.after(async()=>{currentClient?.destroy();await gate.close();for(const s of upstreamSockets)s.destroy();await new Promise(r=>upstream.close(r));});
    const request=()=>new Promise((resolve,reject)=>{const req=http.get({host:'127.0.0.1',port,path:'http://unresolvable.invalid/'},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({code:res.statusCode,body}));});req.on('error',reject);});
    assert.equal((await request()).code,503);assert.equal(hits,0);open=true;assert.equal((await request()).body,'via fixed upstream');
    currentClient=net.connect(port,'127.0.0.1');await new Promise(r=>currentClient.once('connect',r));currentClient.write('CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n');
    await new Promise(r=>currentClient.once('data',d=>{assert.match(d.toString(),/200/);r();}));
    const closed=new Promise(r=>currentClient.once('close',r));open=false;gate.cut();await closed;assert.equal((await request()).code,503);
});
test('HTTPS 下载指定代理时真正发 CONNECT，不会因 Agent 默认行为直连',async t=>{
    let requested='';const proxy=http.createServer();proxy.on('connect',(req,s)=>{requested=req.url;s.end('HTTP/1.1 503 unavailable\r\n\r\n');});
    await new Promise(r=>proxy.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>proxy.close(r)));
    await assert.rejects(httpsGet('https://must-not-resolve.invalid/',{proxyPort:proxy.address().port,timeoutMs:500}));assert.equal(requested,'must-not-resolve.invalid:443');
});

test('采样前等待控制器就绪，未就绪则保持锁定且不发出口探测', async () => {
    const s = settings(); s.aiGuard.tools = ['openai']; s.controllerPort = 19098;
    let healthy = false, probes = 0, sleeps = 0;
    const deps = {
        healthy: async () => healthy,
        sleep: async () => { sleeps += 1; healthy = true; },
        controllerTimeoutMs: 800, controllerPollMs: 200,
        client: () => ({ proxies: async () => ({ proxies: { [guard.PIN]: { now: s.aiGuard.node }, [s.aiGuard.node]: { type: 'Vless' } } }) }),
        get: async () => { probes += 1; return { status: 200, body: '8.8.8.8' }; },
        probe: async () => ({ status: 200, ms: 10 }),
    };
    assert.equal((await guard.sample(s, deps)).ip, '8.8.8.8');
    assert.equal(probes, 2);
    assert.ok(sleeps >= 1);

    healthy = false;
    let requests = 0;
    await assert.rejects(guard.sample(s, {
        ...deps,
        healthy: async () => false,
        sleep: async () => {},
        get: async () => { requests += 1; return { status: 200, body: '8.8.8.8' }; },
    }), /控制器.*19098.*未就绪/);
    assert.equal(requests, 0);
});

test('三个身份来源均被拒绝时失败，单轮每家只请求一次且不超过三源上限', async () => {
    const s = settings(); s.aiGuard.tools = ['openai'];
    let calls = 0;
    const deps = {
        healthy: async () => true,
        client: () => ({ proxies: async () => ({ proxies: { [guard.PIN]: { now: s.aiGuard.node }, [s.aiGuard.node]: { type: 'Vless' } } }) }),
        get: async () => { calls += 1; return { status: 403, body: 'forbidden' }; },
        probe: async () => ({ status: 200, ms: 10 }),
    };
    await assert.rejects(guard.sample(s, deps), e => e.code === 'INSUFFICIENT_SOURCES' && e.sourceWarnings.length === 3 && e.sourceWarnings.every(w => w.status === 403));
    assert.equal(calls, 3);
    assert.equal(guard.MAX_IDENTITY_REQUESTS_PER_SAMPLE, 3);
    calls = 0;
    deps.get = async () => { calls++; throw new Error('代理 CONNECT 失败：HTTP/1.1 403 Forbidden'); };
    await assert.rejects(guard.sample(s, deps), e => e.code === 'INSUFFICIENT_SOURCES' && e.sourceWarnings.length === 3);
    assert.equal(calls, 3);
});

test('准备接入遇到 403 或超时时退避重试，仍需连续三次稳定且 403 不能当作成功', async () => {
    const s = { aiGuard: { enabled: true, expectedIp: '8.8.8.8', node: 'fixed' } };
    const delays = [];
    let ticks = 0;
    const instance = {
        start: async () => {},
        tick: async () => { ticks += 1; },
        status: () => ({ checking: false, streak: 0, reason: '检测失败：出口探测被拒绝（HTTP 403）', latest: null }),
        resume: async () => ({ allowed: true }),
    };
    await assert.rejects(guard.prepare(s, instance, { sleep: async ms => delays.push(ms) }), /连续稳定/);
    assert.ok(ticks >= 3);
    assert.ok(delays.some(d => d > 1000));
    assert.equal(delays[0], 1000);
    assert.equal(guard.prepareBackoffMs('检测失败：出口探测被拒绝（HTTP 403）', 1), 1000);
    assert.equal(guard.prepareBackoffMs('出口探测超时：context deadline exceeded', 2), 2000);
    assert.equal(guard.prepareBackoffMs('内核控制器（127.0.0.1:19098）未就绪，已保持锁定', 3), 4000);
    assert.equal(guard.prepareBackoffMs('temporary TLS error', 3), 1000);
    assert.equal(guard.prepareBackoffMs('出口检测未取得两个独立来源的一致公网 IP，保持断开', 3), 4000);
});

test('准备接入超过预算后即使刚好累计三次成功也不放行', async () => {
    let clock = 0, resumed = false;
    const s = { aiGuard: { enabled: true, expectedIp: '8.8.8.8', node: 'fixed' } };
    const instance = {
        start: async () => {}, tick: async () => { clock += 45001; },
        status: () => ({ checking: false, streak: 3, latest: { ip: '8.8.8.8', node: 'fixed' } }),
        resume: async () => { resumed = true; },
    };
    await assert.rejects(guard.prepare(s, instance, { now: () => clock }), /连续稳定/);
    assert.equal(resumed, false);
});

test('准备接入在启动前和等待后台采样时响应暂停', async () => {
    let cancelled = true, starts = 0, ticks = 0;
    const s = { aiGuard: { enabled: true, expectedIp: '8.8.8.8', node: 'fixed' } };
    const instance = {
        start: async () => { starts++; }, tick: async () => { ticks++; },
        status: () => ({ checking: true }), resume: async () => { throw new Error('不可放行'); },
    };
    const deps = { isCancelled: () => cancelled, sleep: async () => { cancelled = true; } };
    await assert.rejects(guard.prepare(s, instance, deps), /用户已暂停/);
    assert.equal(starts, 0);
    cancelled = false;
    await assert.rejects(guard.prepare(s, instance, deps), /用户已暂停/);
    assert.equal(starts, 1);
    assert.equal(ticks, 0);
});

test('住宅出口未变但固定前置组改变时立即拒绝，检查前已失配则不发探测',async()=>{
    const s={residential:{enabled:true,node:'home'},customProxies:[{name:'home',dialerProxy:'US-fixed'}],
        aiGuard:{enabled:true,node:'home',expectedIp:'8.8.8.8',tools:['openai']}};
    const all={AI_EXIT_PIN:{now:'home'},home:{type:'Http'},'US-fixed':{type:'Vless'},
        ADP_RESIDENTIAL_FRONT:{type:'Selector',now:'REJECT',all:['REJECT','US-fixed']}};
    let requests=0;
    const deps={sleep:async()=>{},client:()=>({proxies:async()=>({proxies:all})}),get:async()=>{requests++;return{status:200,body:'8.8.8.8'};},probe:async()=>({status:401,ms:1})};
    await assert.rejects(guard.sample(s,deps),e=>e.kind==='identity'&&e.identityType==='route');
    assert.equal(requests,0);
    let reads=0;
    deps.client=()=>({proxies:async()=>{
        reads++;return{proxies:{...all,ADP_RESIDENTIAL_FRONT:{...all.ADP_RESIDENTIAL_FRONT,now:reads===1?'US-fixed':'REJECT'}}};
    }});
    await assert.rejects(guard.sample(s,deps),e=>e.kind==='identity');
    assert.equal(requests,2);
});

test('默认高可用模式：启动即自动放行，不限固定 IP 时允许动态公网出口，高延迟与抖动不断流', async t => {
    const s = { ...DEFAULTS, secret: 'test', aiGuard: { ...guard.DEFAULTS, enabled: true, port: 0, node: 'ADP_RESIDENTIAL', expectedIp: '', maxLatencyMs: 1000, maxJitterMs: 500, fastRetryMs: 0 } };
    let ip = '203.0.113.10', ms = 200;
    const g = guard.create(() => s, { file: temp(t), sample: async () => ({ ip, node: 'ADP_RESIDENTIAL', ms }), notify: async () => {} });
    t.after(() => g.stop());
    await g.start();
    await waitFor(() => g.status().lastCheck);
    assert.equal(g.status().allowed, true, '启动首次检测通过即自动放行，无需人工确认');
    assert.equal(g.status().phase, 'protected');

    // 动态出口 IP 变化时不限制固定 IP，不锁死连接
    ip = '203.0.113.99';
    ms = 9500; // 同时模拟高延迟与剧烈抖动
    await g.tick();
    assert.equal(g.status().allowed, true, '动态出口轮换与高延迟抖动不得掐断连接');
    assert.equal(g.status().latest.ip, '203.0.113.99');
    assert.match(g.status().latencyWarning || '', /未断流/);
});

test('默认高可用模式：超时触发前置刷新钩子与快检恢复，连续 3 次超时触发内核兜底钩子，手动暂停绝不自动解除', async t => {
    const s = { ...DEFAULTS, secret: 'test', aiGuard: { ...guard.DEFAULTS, enabled: true, port: 0, node: 'ADP_RESIDENTIAL', expectedIp: '8.8.8.8', failureThreshold: 2, fastRetryMs: 50 } };
    let failing = false, currentIp = '8.8.8.8', transientCalls = 0, repeatedCalls = 0;
    const g = guard.create(() => s, {
        file: temp(t),
        sample: async () => { if (failing) throw new Error('ETIMEDOUT'); return { ip: currentIp, node: 'ADP_RESIDENTIAL', ms: 120 }; },
        onTransientFailure: () => { transientCalls++; },
        onRepeatedTimeout: () => { repeatedCalls++; },
        notify: async () => {},
    });
    t.after(() => g.stop());
    await g.start();
    await waitFor(() => g.status().allowed === true);

    // 连续超时触发前置催熟与连续 3 次内核兜底回调
    s.aiGuard.fastRetryMs = 0;
    failing = true;
    await g.tick();
    assert.equal(g.status().allowed, true, '首次超时保留租约并等待快检');
    await g.tick();
    assert.equal(g.status().phase, 'recovering', '第二次超时进入快检恢复态而非永久硬锁');
    await g.tick();
    await new Promise(r => setImmediate(r));
    assert.equal(transientCalls, 3);
    assert.equal(repeatedCalls, 1);

    // 上游一旦恢复，单次探测即静默放行（无需等两个 30 秒周期）
    failing = false;
    await g.tick();
    assert.equal(g.status().allowed, true, '探测恢复原认可 IP 后单次即静默放行');

    // 若明确返回陌生冲突 IP，仍立即安全锁死
    currentIp = '1.1.1.1';
    await g.tick();
    assert.equal(g.status().allowed, false);
    assert.equal(g.status().phase, 'locked');

    // 一键 heal 刷新链路在出口恢复后重新放行
    currentIp = '8.8.8.8';
    const healed = await g.heal();
    assert.equal(healed.allowed, true);

    // 用户主动点击手动暂停后，后台巡检绝不自动解除
    await g.lock('用户手动暂停了 AI 连接', false, { manual: true });
    assert.equal(g.status().manualPaused, true);
    await g.tick();
    await g.tick();
    assert.equal(g.status().allowed, false, '手动暂停不得被后台自动放行覆盖');
});

test('19100 转发网关：上游握手无响应超时主动 destroy 防止句柄挂死', async t => {
    const blackholeSockets = new Set();
    const blackhole = net.createServer(socket => {
        blackholeSockets.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => blackholeSockets.delete(socket));
    });
    await new Promise(r => blackhole.listen(0, '127.0.0.1', r));
    const gate = createGate({ allowed: () => true, targetPort: () => blackhole.address().port, status: () => ({ allowed: true }), handshakeTimeoutMs: 120 });
    const port = await gate.listen(0);
    t.after(async () => {
        await gate.close();
        for (const s of blackholeSockets) s.destroy();
        await new Promise(r => blackhole.close(r));
    });

    const client = net.connect(port, '127.0.0.1');
    await new Promise(r => client.once('connect', r));
    client.write('CONNECT stuck.example:443 HTTP/1.1\r\nHost: stuck.example:443\r\n\r\n');
    const response = await new Promise(resolve => {
        let buf = '';
        client.on('data', c => { buf += c.toString(); });
        client.once('end', () => client.end());
        client.once('close', () => resolve(buf));
    });
    assert.match(response, /503/);
    assert.equal(gate.tunnels().length, 0);
});
test('repair cannot reopen a manually paused guard',async t=>{
    const {g}=await setup(t);
    await g.resume();
    await g.lock('manual pause',false,{manual:true});
    const result=await g.heal();
    assert.equal(result.manualPaused,true);
    assert.equal(result.allowed,false);
});
test('repair cannot re-use a good sample after a failed exit check',async t=>{
    const {g,fail}=await setup(t);
    await g.resume();
    fail('fixture offline');
    await g.tick();
    assert.equal((await g.heal()).allowed,false);
});
test('manual confirmation still requires three fresh samples after failure',async t=>{
    const {g,fail}=await setup(t);
    await g.resume();
    fail('fixture offline');
    await g.tick();
    fail(null);
    const healed=await g.heal();
    assert.equal(healed.streak,1);
    assert.equal(healed.allowed,false);
    await g.tick();await g.tick();
    assert.equal((await g.resume()).allowed,true);
});
