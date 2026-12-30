'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { PATHS, DEFAULTS, loadTools, validateClientEnv } = require('../src/settings.cjs');
const guard = require('../src/ai-guard.cjs');
const access = require('../src/access.cjs');
const inject = require('../src/inject.cjs');
const clients = require('../src/clients.cjs');
const sandbox = require('../src/browser-sandbox.cjs');
const { authUrl } = require('../src/auth-url.cjs');
const opener = require('../scripts/safe-browser-opener.cjs');
const residential = require('../src/residential.cjs');
const { renderConfig } = require('../src/config_builder.cjs');
const yaml = require('js-yaml');
const { ipv6ProbeExpectedReject } = require('../scripts/check-unified-exit.cjs');

const settings = { ...DEFAULTS, secret: 'test-only', aiGuard: { ...guard.DEFAULTS, enabled: true, node: 'test-exit', expectedIp: '8.8.8.8' } };
const status = (patch = {}) => ({ active: true, enabled: true, phase: 'protected', allowed: true, leaseUntil: Date.now()+60000, config: { ...settings.aiGuard }, tunnels: [], ...patch });
const temp = t => { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adp-sandbox-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true})); return root; };
function child() { const c = new EventEmitter(); c.pid = 42; c.unref = ()=>{}; queueMicrotask(()=>c.emit('spawn')); return c; }
function browserDeps(t, view = status()) {
    let spawned = 0, args;
    const readStatus = async()=>view;
    const dataDir=path.join(temp(t),'data space 中文');fs.mkdirSync(dataDir);
    return { dataDir, candidates: [['edge','C:/edge.exe']], exists: ()=>true, readStatus, processes:async()=>[],
        ensureNetwork: async()=>guard.assertProtected(settings,{readStatus}), assertGuard: s=>guard.assertReady(s,{readStatus}),
        spawn: (_file,a,options)=>{spawned++;args=a;assert.equal(options.shell,false);return child();},
        get spawned(){return spawned;}, get args(){return args;} };
}

test('前置门禁只接受 Protected、有效租约和相同固定出口，拒绝 Disabled/Locked/Recovering/过期',async()=>{
    for(const patch of [{allowed:false},{phase:'locked'},{phase:'recovering'},{active:false},{enabled:false},{leaseUntil:0},{leaseUntil:Date.now()-1},{leaseUntil:null},{leaseUntil:'2999999999999'},{config:{...settings.aiGuard,node:'changed'}},{config:{...settings.aiGuard,probePort:19111}},{config:{...settings.aiGuard,port:19101}}]) {
        await assert.rejects(guard.assertProtected(settings,{readStatus:async()=>status(patch)}),/Locked|租约/);
    }
    await assert.rejects(guard.assertProtected({...settings,aiGuard:{enabled:false}}),/尚未启用/);
    await assert.doesNotReject(guard.assertProtected(settings,{readStatus:async()=>status()}));
});

test('真实本地守护状态读取验证租约，禁止只凭 allowed 放行',async t=>{
    let view;
    const server=http.createServer((_q,r)=>r.end(JSON.stringify(view)));
    await new Promise(r=>server.listen(0,'127.0.0.1',r)); t.after(()=>new Promise(r=>server.close(r)));
    const s={...settings,aiGuard:{...settings.aiGuard,port:server.address().port}};
    view=status({config:s.aiGuard});await guard.assertProtected(s);
    view={...view,leaseUntil:Date.now()-1};await assert.rejects(guard.assertProtected(s),/租约/);
});

test('Locked 启动门禁先于内核准备、浏览器、终端、命令和 VS Code 写入',async t=>{
    const locked=async()=>{throw new Error('Locked');};let touches=0;
    await assert.rejects(access.ensureNetwork(settings,{assertGuard:locked,healthy:()=>{touches++;},ready:()=>{touches++;}}),/Locked/);
    await assert.rejects(access.runManaged(settings,'claude',[],{},{assertGuard:locked,healthy:()=>{touches++;},run:()=>{touches++;}}),/Locked/);
    await assert.rejects(inject.openTerminal(settings,{}, {assertGuard:locked,spawn:()=>{touches++;}}),/Locked/);
    const deps=browserDeps(t,status({phase:'recovering',allowed:false}));
    await assert.rejects(access.launchBrowser(settings,{},deps),/Recovering/);assert.equal(deps.spawned,0);
    await assert.rejects(clients.launchVSCode(settings,{dataDir:deps.dataDir,userProfile:'C:/test',resolveCommand:()=> 'C:/VS/bin/code.cmd',exists:()=>true,ensureNetwork:locked,write:()=>{touches++;},spawn:()=>{touches++;}}),/Locked/);
    assert.equal(touches,0);
});

test('浏览器在准备后再次检查租约，过期时不创建 Profile 或启动进程',async t=>{
    const deps=browserDeps(t,status({leaseUntil:1}));deps.ensureNetwork=async()=>{};
    await assert.rejects(access.launchBrowser(settings,{},deps),/租约/);
    assert.equal(deps.spawned,0);assert.ok(!fs.existsSync(access.browserPlan(settings,{},deps).profile));
});

test('受保护浏览器无扩展、DNS/QUIC/WebRTC 隔离，仅本机回调绕过，语言同步',t=>{
    const deps=browserDeps(t),plan=access.browserPlan({...settings,clientEnv:{timezone:'America/New_York',lang:'en_US.UTF-8',disableTelemetry:true}}, {}, deps);
    for(const arg of sandbox.PRIVACY_ARGS)assert.ok(plan.args.includes(arg));
    assert.ok(plan.args.includes('--lang=en-US'));
    assert.ok(plan.args.includes('--proxy-server=http://127.0.0.1:19100'));
    assert.equal(plan.args.find(a=>a.startsWith('--proxy-bypass-list=')),'--proxy-bypass-list=localhost;127.0.0.1;[::1]');
    assert.ok(access.browserPlan({...settings,clientEnv:{lang:''}}, {}, deps).args.includes('--lang=en-US'));
    assert.deepEqual(clients.sandboxStatus({...settings,clientEnv:{lang:'ja_JP.UTF-8'}},null).browserLocale,{lang:'en-US',acceptLanguages:'en-US,en'});
});

const oauth='https://auth.example.com/authorize?code_challenge=A%2fb%2B_c&state=secret%26state&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&scope=openid+profile%20email&scope=offline_access&empty=&x=a=b#fragment';
test('后台环境漂移诊断的持久化进程摘要不含 OAuth argv 或原始异常',()=>{
    const {recentProcesses}=require('../src/watchdog.cjs');
    const summary=recentProcesses(5,()=>[{pid:42,ppid:1,name:'msedge.exe',created:new Date().toISOString(),cmd:`msedge.exe ${oauth}`}]);
    assert.match(summary,/PID=42.*msedge\.exe/);assert.doesNotMatch(summary,/secret|code_challenge|redirect_uri/);
    assert.doesNotMatch(recentProcesses(5,()=>{throw new Error(oauth);}),/secret|code_challenge/);
});
test('OAuth 完整原字节传给浏览器，保留重复参数、编码、空值、fragment，返回值和持久状态无 URL',async t=>{
    const deps=browserDeps(t);const result=await clients.openAuth(settings,oauth,{},deps);
    assert.equal(deps.args.at(-1),oauth);assert.equal(deps.args.filter(a=>a===oauth).length,1);
    assert.doesNotMatch(JSON.stringify(result),/secret|code_challenge|redirect_uri/);
    const plan=access.browserPlan(settings,{},deps);
    assert.doesNotMatch(fs.readFileSync(plan.selection,'utf8')+fs.readFileSync(path.join(plan.profile,'adp-owner.json'),'utf8'),/secret|code_challenge|redirect_uri/);
});

test('OAuth 拒绝非 HTTPS、用户凭据、控制符及浏览器参数注入，错误不回显输入',()=>{
    for(const input of ['file:///C:/secret','javascript:alert(1)','http://auth.example.com/?state=secret','https://user:secret@auth.example.com/','--proxy-server=http://example.com','https://auth.example.com/\n?secret','https://127.0.0.1/?secret','https://auth.example.com:1234/?secret','https://auth.example.com/?state="secret"'])assert.throws(()=>authUrl(input),e=>!e.message.includes('secret'));
    assert.equal(authUrl(oauth),oauth);
});

test('OAuth 启动错误即使包含完整 argv 也会脱敏，Locked 不会调用浏览器',async()=>{
    await assert.rejects(clients.openAuth(settings,oauth,{}, {readStatus:async()=>status(),launchBrowser:async()=>{throw new Error(oauth);}}),e=>!e.message.includes('secret')&&!e.message.includes('code_challenge'));
    let opened=0;await assert.rejects(clients.openAuth(settings,oauth,{}, {readStatus:async()=>status({allowed:false}),launchBrowser:()=>{opened++;}}));assert.equal(opened,0);
});

test('BROWSER 辅助脚本单参数原样传递，拒绝多参数且不调用系统默认打开器',async()=>{
    let received;await opener.main([oauth],{loadSettings:()=>settings,openAuth:async(s,url)=>{assert.equal(s,settings);received=url;}});assert.equal(received,oauth);
    await assert.rejects(opener.main([oauth,'extra'],{loadSettings:()=>{throw new Error('must not read');}}),/完整授权/);
    assert.ok(inject.clientEnvironment(settings).BROWSER.includes('safe-browser-opener.cjs'));
});

test('子进程注入 Locale/TZ/官方遥测退出变量；空值保留继承值，未开启不强制退出',()=>{
    const set=inject.proxyEnv({...settings,clientEnv:{timezone:'America/New_York',lang:'en_US.UTF-8',disableTelemetry:true}}).set;
    assert.equal(set.TZ,'America/New_York');assert.equal(set.LANG,'en_US.UTF-8');assert.equal(set.LC_ALL,set.LANG);
    for(const key of ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC','DISABLE_TELEMETRY','DO_NOT_TRACK'])assert.equal(set[key],'1');
    const empty=inject.proxyEnv({...settings,clientEnv:{timezone:'',lang:'',disableTelemetry:false}}).set;
    for(const key of ['TZ','LANG','LC_ALL','DO_NOT_TRACK','DISABLE_TELEMETRY'])assert.equal(empty[key],undefined);
    const inherited=process.env.TZ;
    try{process.env.TZ='Asia/Shanghai';assert.equal(inject.childEnv({...settings,clientEnv:{timezone:'',lang:''}}).TZ,'Asia/Shanghai');}
    finally{if(inherited===undefined)delete process.env.TZ;else process.env.TZ=inherited;}
});

test('全局应用变量不含客户端沙盒变量，保持 computer 恢复清单边界',()=>{
    const s={...settings,fullComputer:true,clientEnv:{timezone:'America/New_York',lang:'en_US',disableTelemetry:true}};
    const map=require('../src/application-proxy.cjs').environment(s);
    assert.equal(map.HTTPS_PROXY,'http://127.0.0.1:17998');
    for(const key of ['TZ','LANG','LC_ALL','BROWSER','CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC','DISABLE_TELEMETRY','DO_NOT_TRACK'])assert.equal(map[key],undefined);
});

test('环境设置拒绝无效时区、类型和 shell 注入，支持部分设置与空值',()=>{
    assert.equal(validateClientEnv({disableTelemetry:true}).lang,'en_US.UTF-8');
    assert.equal(validateClientEnv({lang:''}).lang,'');
    for(const value of [null,[],{timezone:'Mars/Olympus'},{lang:"en_US'; whoami"},{disableTelemetry:'true'},{lang:'x'.repeat(101)}])assert.throws(()=>validateClientEnv(value));
});

test('只读设置加载不创建 secret 或文件；保存部分客户端设置保留其它字段',t=>{
    const settingsModule=require('../src/settings.cjs'),before=PATHS.settings,dir=temp(t);PATHS.settings=path.join(dir,'settings.json');
    try{
        assert.equal(settingsModule.loadSettings({readOnly:true}).secret,'');assert.deepEqual(fs.readdirSync(dir),[]);
        fs.writeFileSync(PATHS.settings,JSON.stringify({secret:'0123456789abcdef0123456789abcdef',clientEnv:{timezone:'America/New_York',lang:'en_US.UTF-8',disableTelemetry:false}}));
        const loaded=settingsModule.saveSettings({clientEnv:{disableTelemetry:true}});
        assert.deepEqual(loaded.clientEnv,{timezone:'America/New_York',lang:'en_US.UTF-8',disableTelemetry:true});
        assert.throws(()=>settingsModule.saveSettings({clientEnv:'invalid'}));
    }finally{PATHS.settings=before;}
});

test('CLI 应用入口在开启独立 IP 且锁定时严格阻断，未开启独立 IP 时允许直接走标准分流入口',async()=>{
    const settingsModule=require('../src/settings.cjs'),oldLoad=settingsModule.loadSettings,oldAssert=guard.assertReady,cliPath=require.resolve('../cli/adp.cjs');
    let checks=0;settingsModule.loadSettings=()=>settings;guard.assertReady=async()=>{checks++;throw new Error('Locked');};delete require.cache[cliPath];
    try{
        const cli=require(cliPath);
        for(const argv of [['browser'],['run','--','claude'],['terminal'],['vscode'],['desktop'],['codex-desktop'],['codex-check']])await assert.rejects(cli.main(argv),/Locked/);
        assert.equal(checks,7);
    }finally{settingsModule.loadSettings=oldLoad;guard.assertReady=oldAssert;delete require.cache[cliPath];}
    assert.equal(await guard.assertReady({ ...DEFAULTS, residential: { enabled: false }, aiGuard: { enabled: false } }), null);
    assert.equal(clients.sandboxStatus({ ...DEFAULTS, residential: { enabled: false }, aiGuard: { enabled: false } }, null).gate, 'Standard');
    assert.equal(clients.sandboxStatus({ ...DEFAULTS, residential: { enabled: false }, aiGuard: { enabled: false } }, null).allowed, true);
});

test('fresh 切换独立沙盒供随后 OAuth 复用，保留旧缓存；reset 清除当前沙盒并重建',async t=>{
    const deps=browserDeps(t);await access.launchBrowser(settings,{},deps);const first=access.browserPlan(settings,{},deps);
    fs.writeFileSync(path.join(first.profile,'cookie-cache'),'old');
    await access.launchBrowser(settings,{fresh:true},deps);const fresh=access.browserPlan(settings,{},deps);
    assert.notEqual(first.profile,fresh.profile);assert.ok(fs.existsSync(path.join(first.profile,'cookie-cache')));
    fs.writeFileSync(path.join(fresh.profile,'cookie-cache'),'new');
    deps.processes=async()=>[];await access.launchBrowser(settings,{resetProfile:true},deps);
    assert.ok(!fs.existsSync(path.join(fresh.profile,'cookie-cache')));assert.ok(fs.existsSync(path.join(fresh.profile,'adp-owner.json')));
    await clients.openAuth(settings,oauth,{},deps);assert.ok(deps.args.includes(`--user-data-dir=${fresh.profile}`));
});

test('reset 拒绝正在运行或未标记的 Profile；保留其数据',async t=>{
    const deps=browserDeps(t);await access.launchBrowser(settings,{},deps);const plan=access.browserPlan(settings,{},deps);
    fs.writeFileSync(path.join(plan.profile,'cache'),'keep');
    deps.processes=async()=>[{cmd:`edge.exe --user-data-dir="${plan.profile}" --type=renderer`}];
    await assert.rejects(access.launchBrowser(settings,{resetProfile:true},deps),/先关闭/);assert.ok(fs.existsSync(path.join(plan.profile,'cache')));
    deps.processes=async()=>[{cmd:`edge.exe "--user-data-dir=${plan.profile}" --type=renderer`}];
    await assert.rejects(access.launchBrowser(settings,{resetProfile:true},deps),/先关闭/);
    fs.unlinkSync(path.join(plan.profile,'adp-owner.json'));deps.processes=async()=>[];
    await assert.rejects(access.launchBrowser(settings,{resetProfile:true},deps),/所有权/);assert.ok(fs.existsSync(path.join(plan.profile,'cache')));
});

test('Profile 生命周期拒绝越界、目录 junction 与并发重置，外部数据保留',async t=>{
    const dir=temp(t),root=path.join(dir,'browser-profiles'),outside=path.join(dir,'outside');fs.mkdirSync(root);fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'keep'),'keep');
    assert.throws(()=>sandbox.assertOwnedPath({root,profile:outside}),/越界/);
    const profile=path.join(root,'edge-protected-19100');fs.symlinkSync(outside,profile,'junction');
    await assert.rejects(sandbox.reset({root,profile}),/链接|越界/);assert.equal(fs.readFileSync(path.join(outside,'keep'),'utf8'),'keep');
    const plan={root,base:'edge-protected-19100'};
    await sandbox.withLock(plan,async()=>{await assert.rejects(sandbox.withLock(plan,async()=>{}),/正在操作/);});
    const lock=path.join(root,'.edge-protected-19100.lock');fs.writeFileSync(lock,'{"pid":999999}');
    await assert.rejects(sandbox.withLock(plan,async()=>{}),/另一个启动器/);assert.ok(fs.existsSync(lock));
});

test('同一 Profile 的旧浏览器进程缺少隔离参数时禁止复用，完整参数进程可以接收新窗口',async t=>{
    const deps=browserDeps(t),plan=access.browserPlan(settings,{},deps);
    deps.processes=async()=>[{cmd:`edge.exe "--user-data-dir=${plan.profile}" --disable-quic`}];
    await assert.rejects(access.launchBrowser(settings,{},deps),/旧保护参数/);assert.equal(deps.spawned,0);
    sandbox.initializePreferences(plan);
    deps.processes=async()=>[{cmd:`edge.exe ${plan.args.map(a=>`"${a}"`).join(' ')}`},{cmd:`edge.exe "--user-data-dir=${plan.profile}" --type=renderer`}];
    await access.launchBrowser(settings,{},deps);assert.equal(deps.spawned,1);
});

function diagnosticDeps(matching=true, chains=['test-exit','AI_EXIT_PIN']) {
    let host,port,probes=0;
    return {readStatus:async()=>status({tunnels:host?[{host,sourcePort:5000,upstreamPort:6000}]:[]}),
        client:{proxies:async()=>({proxies:{AI_EXIT_PIN:{now:'test-exit'},'test-exit':{type:'Http'}}}),connections:async()=>({connections:[{metadata:{host,sourcePort:matching?6000:9999},chains}]})},
        probe:async(url,p,_timeout,{onConnected})=>{probes++;host=new URL(url).hostname;port=p;await onConnected({host,sourcePort:5000});return{status:401};},get probes(){return probes;},get port(){return port;}};
}
test('claude-check 只读探测 19100，使用本次隧道端口和 AI_EXIT_PIN 证据，401 不等于账号验证',async()=>{
    const deps=diagnosticDeps();const report=await clients.claudeCheck(settings,deps);
    assert.equal(report.changed,false);assert.equal(report.credentialsAccessed,false);assert.equal(report.verified,true);assert.equal(deps.port,19100);assert.equal(deps.probes,2);
    assert.ok(report.endpoints.every(e=>e.routeVerified&&e.evidence[0].fixedListenerPort===19110));assert.match(report.message,/未验证账号/);
    assert.doesNotMatch(JSON.stringify(report),/test-only|auth\.json|access_token/);
});
test('claude-check 无本次关联或错误路线不通过，不采用其它进程已有连接',async()=>{
    for(const deps of [diagnosticDeps(false),diagnosticDeps(true,['test-exit']),diagnosticDeps(true,['test-exit','AI_EXIT_PIN','DIRECT'])])assert.equal((await clients.claudeCheck(settings,deps)).verified,false);
});
test('claude-check Locked、租约过期或控制器失败时不放行、不准备网络、不读取凭据',async()=>{
    for(const view of [status({allowed:false}),status({leaseUntil:1})]){
        const deps=diagnosticDeps();deps.readStatus=async()=>view;const report=await clients.claudeCheck(settings,deps);assert.equal(report.verified,false);assert.equal(deps.probes,0);assert.equal(report.endpoints.length,0);
    }
    const deps=diagnosticDeps();deps.client.proxies=async()=>{throw new Error('secret-in-controller-error');};const report=await clients.claudeCheck(settings,deps);assert.equal(report.verified,false);assert.doesNotMatch(JSON.stringify(report),/secret-in/);
});

test('共享 SDK/支付域名先于网站覆写进入保护组，不能改为直连',()=>{
    const domains=['sentry.io','statsig.com','statsigapi.net','segment.io','honeycomb.io','intercom.io','stripe.com'];
    const input={server:'gateway.example.com',port:12323,username:'account',password:'password',expectedIp:'8.8.8.8',dialerProxy:'US-fixture'};
    const frontCandidates=['US-fixture'];
    const s=residential.plan({...DEFAULTS,secret:'test'},input,{frontCandidates});s.siteRoutes=Object.fromEntries(domains.map(d=>[d,'proxy']));
    const doc=yaml.load(renderConfig({settings:s,frontCandidates,tools:loadTools(),providers:[{id:'fixture',kind:'file'}],proxyRules:[],cnRules:[]}));
    for(const d of domains){assert.equal(doc.rules.find(r=>r.startsWith(`DOMAIN-SUFFIX,${d},`)),`DOMAIN-SUFFIX,${d},AI_CLAUDE`);assert.ok(!doc.rules.includes(`DOMAIN-SUFFIX,${d},PROJECT_PROXY`));assert.throws(()=>residential.plan({...DEFAULTS,siteRoutes:{[d]:'direct'}},input,{frontCandidates}),/直连/);}
    assert.deepEqual(doc['proxy-groups'].find(g=>g.name==='AI_CLAUDE').proxies,['ADP_AI_GUARDED_ENTRY','REJECT']);
});

test('IPv6 探针预期拒绝必须具备双源 AAAA-only 与固定组无回退证据，不豁免核心端点',()=>{
    const dns=['a','b'].flatMap(resolver=>[{resolver,type:'A',answerCount:0},{resolver,type:'AAAA',answerCount:1}]);
    const flags={fixedAttempt:true,noFallback:true},host='brunhild.challenges.cloudflare.com';
    assert.equal(ipv6ProbeExpectedReject(host,dns,flags),true);
    assert.equal(ipv6ProbeExpectedReject('api.anthropic.com',dns,flags),false);
    assert.equal(ipv6ProbeExpectedReject(host,dns,{...flags,noFallback:false}),false);
    assert.equal(ipv6ProbeExpectedReject(host,dns.slice(0,2),flags),false);
    assert.equal(ipv6ProbeExpectedReject(host,[{...dns[0],answerCount:1},...dns.slice(1)],flags),false);
});
