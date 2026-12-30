'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const yaml = require('js-yaml');
const residential = require('../src/residential.cjs');
const fronts = require('../src/front-routes.cjs');
const { DEFAULTS, loadTools } = require('../src/settings.cjs');
const { renderConfig } = require('../src/config_builder.cjs');
const { staticCheck } = require('../src/validate.cjs');
const frontCandidates = ['US-fixed-airport'];
const plan = (settings, input) => residential.plan(settings, input, { frontCandidates });
const input = () => ({ server:'gateway.example.com',port:12323,username:'account',password:'private-password',expectedIp:'8.8.8.8',dialerProxy:'US-fixed-airport' });
const settings = () => ({ ...DEFAULTS,secret:'private-controller-secret' });

test('统一表单分开入口域名与出口 IP，原子同步住宅、守护与节点，不回显密码',()=>{
    const candidate=plan(settings(),input());
    assert.equal(candidate.residential.expectedIp,'8.8.8.8');assert.equal(candidate.residential.scope,'ai');
    assert.equal(candidate.customProxies[0].server,'gateway.example.com');assert.equal(candidate.customProxies[0].dialerProxy,'US-fixed-airport');
    assert.equal(candidate.aiGuard.node,candidate.residential.node);assert.equal(candidate.aiGuard.expectedIp,candidate.residential.expectedIp);
    assert.equal(candidate.aiGuard.autoResume,true);assert.equal(candidate.aiGuard.maxLatencyMs,10000);
    assert.ok(!JSON.stringify(residential.view(candidate,{frontCandidates})).includes('private-'));
    assert.equal(plan(candidate,{...input(),password:''}).customProxies[0].password,'private-password');
    assert.throws(()=>plan(candidate,{...input(),server:'other.example.com',password:''}),/需要填写密码/);
});

test('拒绝入口注入、无效端口、无效出口与递归前置；受保护 AI 不能通过网站规则绕过',()=>{
    for(const patch of [{server:'http://user:pass@example.com'}, {server:'x\nproxies:'}, {port:0}, {expectedIp:'127.0.0.1'}, {dialerProxy:'AI_EXIT_PIN'}, {autoResume:'yes'}]) assert.throws(()=>plan(settings(),{...input(),...patch}));
    assert.throws(()=>plan({...settings(),siteRoutes:{'openai.com':'direct'}},input()),/直连规则/);
    assert.doesNotThrow(()=>plan({...settings(),siteRoutes:{'jd.com':'direct'}},input()));
});

test('默认推荐 AI_FRONT_POOL 自动高可用前置组并允许不限制固定出口 IP，仍拒绝未知与非法节点',()=>{
    const autoPlan=plan(settings(),{...input(),expectedIp:'',dialerProxy:''});
    assert.equal(autoPlan.residential.expectedIp,'');
    assert.equal(autoPlan.aiGuard.expectedIp,'');
    assert.equal(autoPlan.customProxies[0].dialerProxy,'AI_FRONT_POOL');
    const autoView=residential.view(autoPlan,{frontCandidates});
    assert.equal(autoView.frontAuto,true);
    assert.equal(autoView.frontPinned,false);
    assert.match(autoView.frontWarning,/自动前置组/);
    for(const groupName of ['AI_FRONT_POOL','PROJECT_US_AUTO','PROJECT_AUTO']){
        const saved=plan(autoPlan,{...input(),expectedIp:'',dialerProxy:groupName,password:''});
        assert.equal(saved.customProxies[0].dialerProxy,groupName);
        const text=renderConfig({settings:saved,tools:loadTools(),providers:[{id:'sub_test',kind:'file'}],proxyRules:[],cnRules:[]});
        assert.equal(yaml.load(text).proxies.find(p=>p.name===saved.residential.node)['dialer-proxy'],groupName);
    }
    for(const bad of ['unknown','DIRECT','AI_EXIT_PIN']){
        assert.throws(()=>plan(autoPlan,{...input(),dialerProxy:bad,password:''}),/具体机场节点/);
    }
    const pinned=plan(autoPlan,{...input(),password:''});
    const details=residential.view(pinned,{frontCandidates});
    assert.equal(details.frontPinned,true);
    assert.equal(details.frontAuto,false);
    assert.equal(pinned.customProxies[0].password,'private-password');
});

test('生成的住宅前置精确固定；未知或缺失候选拒绝生成，不回退自动线路',()=>{
    const s=plan(settings(),input());
    const args={settings:s,tools:loadTools(),providers:[{id:'sub_test',kind:'file'}],proxyRules:[],cnRules:[]};
    assert.throws(()=>renderConfig(args),/具体机场节点/);
    const doc=yaml.load(renderConfig({...args,frontCandidates}));
    assert.equal(doc.proxies.find(p=>p.name===s.residential.node)['dialer-proxy'],fronts.PINNED_FRONT);
    const pinned=doc['proxy-groups'].find(g=>g.name===fronts.PINNED_FRONT);
    assert.equal(pinned.type,'select');assert.deepEqual(pinned.proxies,['REJECT']);
    assert.deepEqual(pinned.use,['sub_test']);assert.equal(pinned.filter,'^US-fixed-airport$');
    assert.equal(doc['proxy-groups'].find(g=>g.name==='PROJECT_US_AUTO').type,'url-test');
    assert.deepEqual(doc['proxy-groups'].find(g=>g.name==='AI_EXIT_PIN').proxies,['REJECT',s.residential.node]);
});

test('专用前置组精确转义节点名，不包含 DIRECT 或其他回退；旧配置不新增组',()=>{
    const name='US.(fixed)+[1]';
    const s=residential.plan(settings(),{...input(),dialerProxy:name},{frontCandidates:[name]});
    const args={settings:s,tools:loadTools(),providers:[{id:'sub_test',kind:'file'}],proxyRules:[],cnRules:[],frontCandidates:[name]};
    const doc=yaml.load(renderConfig(args));
    const pinned=doc['proxy-groups'].find(g=>g.name===fronts.PINNED_FRONT);
    const exact=new RegExp(pinned.filter);
    assert.equal(exact.test(name),true);assert.equal(exact.test('prefix'+name),false);
    assert.equal(exact.test(name+'suffix'),false);assert.equal(exact.test('US-Xfixed1'),false);
    assert.deepEqual(pinned.proxies,['REJECT']);assert.equal(pinned.type,'select');
    s.customProxies[0].dialerProxy='PROJECT_AUTO';
    const legacy=yaml.load(renderConfig({...args,settings:s}));
    assert.equal(legacy['proxy-groups'].some(g=>g.name===fronts.PINNED_FRONT),false);
    assert.equal(legacy.proxies.find(p=>p.name===s.residential.node)['dialer-proxy'],'PROJECT_AUTO');
});

test('智能分流中 AI 域名经过保护闸门，日常默认、GitHub 与国内 DNS 保持普通线路',()=>{
    const s=plan({...settings(),toolProxies:{github:['old-residential','REJECT']}},input());s.siteRoutes={'google.com':'proxy'};
    assert.equal(s.toolProxies.github,undefined,'迁移旧的全住宅覆盖，GitHub 才能重新进入普通线路池');
    const text=renderConfig({settings:s,tools:loadTools(),providers:[{id:'sub_test',kind:'file'}],proxyRules:[],cnRules:['DOMAIN-SUFFIX,jd.com,DIRECT'],frontCandidates}),doc=yaml.load(text);
    assert.deepEqual(staticCheck(text),[]);
    const group=name=>doc['proxy-groups'].find(g=>g.name===name);
    assert.equal(group('PROJECT_PROXY').proxies[0],'PROJECT_SMART_AUTO');
    for(const name of ['AI_CLAUDE','AI_OPENAI','AI_GEMINI']) assert.deepEqual(group(name).proxies,[residential.GUARDED_ENTRY,'REJECT']);
    assert.equal(group('AI_GITHUB').proxies[0],'PROJECT_PROXY');
    const local=doc.proxies.find(p=>p.name===residential.GUARDED_ENTRY);
    assert.equal(local.server,'127.0.0.1');assert.equal(local.port,19100);
    assert.deepEqual(group('AI_EXIT_PIN').proxies,['REJECT',s.residential.node]);
    assert.deepEqual(doc.dns.nameserver,DEFAULTS.dns.nameserver);
    assert.ok(doc.rules.indexOf('DOMAIN-SUFFIX,gemini.google.com,AI_GEMINI')<doc.rules.indexOf('DOMAIN-SUFFIX,google.com,PROJECT_PROXY'));
    for (const host of ['geminiweb-pa.clients6.google.com','clients6.google.com','gemini.gstatic.com','play.google.com','makersuite.google.com']) {
        const hit=doc.rules.find(r=>r.startsWith('DOMAIN-SUFFIX,')&&(host===r.split(',')[1]||host.endsWith('.'+r.split(',')[1])));
        assert.equal(hit.split(',')[2],'AI_GEMINI',host+' must use AI_GEMINI');
        assert.ok(doc.rules.indexOf(hit)<doc.rules.indexOf('DOMAIN-SUFFIX,google.com,PROJECT_PROXY'),host+' must beat google.com override');
    }
    assert.ok(doc.rules.includes('DOMAIN-SUFFIX,jd.com,DIRECT'));
});

test('登录与验证码依赖和 Claude 主站使用同一保护入口，不能被广泛网站覆写改回机场或直连',()=>{
    const s=plan(settings(),input());
    s.siteRoutes={'google.com':'proxy','cloudflare.com':'proxy','hcaptcha.com':'proxy','auth0.com':'proxy'};
    const doc=yaml.load(renderConfig({settings:s,tools:loadTools(),providers:[{id:'sub_test',kind:'file'}],proxyRules:[],cnRules:[],frontCandidates}));
    for(const host of ['accounts.google.com','challenges.cloudflare.com','hcaptcha.com','cdn.auth0.com']){
        const hit=doc.rules.find(r=>r.startsWith('DOMAIN-SUFFIX,')&&(host===r.split(',')[1]||host.endsWith('.'+r.split(',')[1])));
        assert.equal(hit,`DOMAIN-SUFFIX,${host},AI_CLAUDE`);
        assert.throws(()=>plan({...settings(),siteRoutes:{[host]:'direct'}},input()),/直连规则/);
    }
    assert.deepEqual(doc['proxy-groups'].find(g=>g.name==='AI_CLAUDE').proxies,[residential.GUARDED_ENTRY,'REJECT']);
    assert.equal(doc.rules.at(-1),'MATCH,PROJECT_PROXY');
    assert.throws(()=>plan({...settings(),siteRoutes:{'google.com':'direct'}},input()),/直连规则/);
});

function transaction(t,extra={}) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adp-residential-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const settingsPath=path.join(dir,'settings.json'),configPath=path.join(dir,'mihomo.yaml');
    fs.writeFileSync(settingsPath,JSON.stringify(settings()));fs.writeFileSync(configPath,'old-config');
    let stops=0,starts=0,restores=0;
    const api=residential.create({settingsPath,configPath,frontCandidates,build:async({configPath,settings:s})=>fs.writeFileSync(configPath,JSON.stringify(s)),validate:()=>({ok:true}),save:patch=>fs.writeFileSync(settingsPath,JSON.stringify({...settings(),...patch})),...extra});
    const runtime={guard:{stop:async()=>{stops++;},start:async()=>{starts++;}},activate:async()=>{},restore:async()=>{restores++;}};
    return {api,runtime,dir,settingsPath,configPath,get stops(){return stops;},get starts(){return starts;},get restores(){return restores;}};
}
test('内核预校验失败不触碰现役保护入口、设置与生成配置，也不把校验日志中的密码返回',async t=>{
    const f=transaction(t,{validate:()=>({ok:false,errors:['private-password']})});
    await assert.rejects(f.api.setup(settings(),input(),f.runtime),e=>!e.message.includes('private-password'));
    assert.equal(f.stops,0);assert.equal(fs.readFileSync(f.configPath,'utf8'),'old-config');
    assert.deepEqual(JSON.parse(fs.readFileSync(f.settingsPath)),settings());assert.equal(fs.readdirSync(f.dir).length,2);
});
test('配置应用失败恢复原始磁盘与内核；恢复失败保持锁定并如实报告',async t=>{
    const f=transaction(t);f.runtime.activate=async()=>{throw new Error('private-password');};
    await assert.rejects(f.api.setup(settings(),input(),f.runtime),/已恢复原设置与内核/);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.settingsPath)),settings());assert.equal(fs.readFileSync(f.configPath,'utf8'),'old-config');assert.equal(f.restores,1);
    f.runtime.restore=async()=>{throw new Error('offline');};await assert.rejects(f.api.setup(settings(),input(),f.runtime),/恢复未完成/);assert.equal(f.starts,0);
});
test('配置通过后才切换内核并重启锁定的守护；保留原入口密码只存在本机',async t=>{
    const f=transaction(t);const result=await f.api.setup(settings(),input(),f.runtime);
    assert.equal(result.saved,true);assert.equal(result.verified,false);assert.equal(f.starts,1);assert.equal(f.stops,1);
    assert.ok(!JSON.stringify(result).includes('private-'));assert.equal(JSON.parse(fs.readFileSync(f.settingsPath)).customProxies[0].password,'private-password');
});

test('停用独立 IP 后关闭住宅与 19100 守护、AI 回归普通分流池，同时保留本机已保存的凭据便于后续重开', async t => {
    const enabled = plan(settings(), input());
    const f = transaction(t, { save: patch => fs.writeFileSync(f.settingsPath, JSON.stringify({ ...enabled, ...patch })) });
    const result = await f.api.disable(enabled, f.runtime);
    assert.equal(result.enabled, false);
    assert.equal(result.residential.enabled, false);
    assert.equal(f.stops, 1);
    assert.equal(f.starts, 0);
    const saved = JSON.parse(fs.readFileSync(f.settingsPath, 'utf8'));
    assert.equal(saved.residential.enabled, false);
    assert.equal(saved.aiGuard.enabled, false);
    assert.equal(saved.customProxies[0].password, 'private-password');
    const doc = yaml.load(renderConfig({ settings: saved, tools: loadTools(), providers: [{ id: 'sub_test', kind: 'file' }], proxyRules: [], cnRules: [] }));
    assert.equal(doc['proxy-groups'].find(g => g.name === 'AI_CLAUDE').proxies[0], 'PROJECT_PROXY');
});
