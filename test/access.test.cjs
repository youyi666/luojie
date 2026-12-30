'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs');
const path=require('path');
const os=require('os');
const {EventEmitter}=require('events');
const access=require('../src/access.cjs');
const capture=require('../src/capture.cjs');
const windows=require('../src/windows-integration.cjs');
const daemon=require('../src/daemon.cjs');
const {supervise}=require('../src/resident.cjs');
const migration=require('../src/migration.cjs');
const settings={mixedPort:17998,uiPort:19099,noProxy:['localhost'],stripSslKeyLog:true};
const clone=value=>structuredClone(value);
function temp(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adp-access-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}

test('独立浏览器参数固定 profile 和代理，清除网站令牌，不复用普通窗口',()=>{
    const p=access.browserPlan(settings,{urls:['https://example.com/?token=private']},{candidates:[['edge','C:/edge.exe']],exists:()=>true,dataDir:'C:/adp data'});
    assert.ok(p.args.includes('--proxy-server=http://127.0.0.1:17998'));
    assert.ok(p.args.some(a=>a.startsWith('--user-data-dir=')&&a.includes('edge-17998')));
    assert.ok(p.args.includes('https://example.com/'));assert.doesNotMatch(p.args.join(' '),/private/);
    assert.ok(p.args.find(a=>a.startsWith('--proxy-bypass-list=')).includes('100.127.*'));
    assert.throws(()=>access.browserPlan(settings,{browser:'unknown'}),/请选择/);
    assert.throws(()=>access.browserPlan(settings,{}, {candidates:[]}),/没有找到/);
});

test('网络准备失败时不启动浏览器；浏览器启动错误不会报成成功',async t=>{
    let spawned=false;const deps={dataDir:temp(t),candidates:[['edge','C:/edge.exe']],exists:()=>true,ensureNetwork:async()=>{throw new Error('网络失败');},spawn:()=>{spawned=true;}};
    await assert.rejects(access.launchBrowser(settings,{},deps),/网络失败/);assert.equal(spawned,false);
    deps.ensureNetwork=async()=>{};deps.spawn=()=>{const child=new EventEmitter();child.unref=()=>{};queueMicrotask(()=>child.emit('error',new Error('bad')));return child;};
    await assert.rejects(access.launchBrowser(settings,{},deps),/启动失败/);
});

test('整窗入口固定保护端口而非混合分流端口，新域名无需加入清单也使用同一入口',()=>{
    const s={...settings,aiGuard:{enabled:true,port:19100}};
    const p=access.browserPlan(s,{urls:['https://claude.ai/','https://example.com/']},{candidates:[['edge','C:/edge.exe']],exists:()=>true,dataDir:'C:/adp data'});
    assert.ok(p.args.includes('--proxy-server=http://127.0.0.1:19100'));
    assert.ok(!p.args.includes('--proxy-server=http://127.0.0.1:17998'));
    assert.ok(p.args.includes('--disable-quic'));
    assert.ok(p.profile.includes('protected-19100'));
    const bypass=p.args.find(a=>a.startsWith('--proxy-bypass-list='));
    assert.doesNotMatch(bypass,/google\.com|hcaptcha|cloudflare|example\.com/);
});

test('网络准备只有真实通过才允许继续；已健康实例无需重复初始化',async()=>{
    let called=0;await access.ensureNetwork(settings,{healthy:async()=>true,ready:async()=>{called++;}});assert.equal(called,0);
    await assert.rejects(access.ensureNetwork(settings,{healthy:async()=>false,ready:async()=>({ok:false})}),/尚未启动/);
    let prepared=0;const deps={healthy:async()=>false,ready:async()=>{prepared++;await new Promise(r=>setTimeout(r,10));return{ok:true};}};
    const concurrent=await Promise.all([access.ensureNetwork(settings,deps),access.ensureNetwork(settings,deps)]);assert.equal(prepared,1);assert.equal(concurrent.filter(r=>r.started).length,1);
});

test('托管命令自动准备网络并透传退出码；不回收已有、被替换或仍有依赖的实例',async()=>{
    let stopped=0,prepared=0;const deps={healthy:async()=>false,ensureNetwork:async()=>{prepared++;return{started:true};},status:async()=>({pid:123}),run:async()=>7,stop:async()=>{stopped++;return{stopped:false,refused:true};}};
    const r=await access.runManaged(settings,'tool',[],{stopOnExit:true},deps);assert.equal(r.code,7);assert.equal(prepared,1);assert.equal(stopped,1);assert.equal(r.cleanup.refused,true);
    deps.healthy=async()=>true;await access.runManaged(settings,'tool',[],{stopOnExit:true},deps);assert.equal(stopped,1);
    deps.healthy=async()=>false;let count=0;deps.status=async()=>({pid:++count===1?123:456});await access.runManaged(settings,'tool',[],{stopOnExit:true},deps);assert.equal(stopped,1);
    await assert.rejects(access.runManaged(settings,'tool',[],{autoStart:false},deps),/未启动/);
});

test('Codex 最小验证使用空临时目录；固定回复与同一进程的代理证据缺一不可',async()=>{
    for(const matching of [true,false]){
        const deps={findCli:()=> 'C:/codex.exe',ensureNetwork:async()=>{},netstat:async()=>[{pid:matching?222:333,localPort:555,remotePort:17998,remoteHost:'127.0.0.1'}],client:{connections:async()=>({connections:[{metadata:{sourcePort:555,host:'api.openai.com'},chains:['node','PROJECT_PROXY']}]})},
            spawn:(_file,args)=>{assert.ok(args.includes('--ephemeral'));assert.ok(args.includes('read-only'));const child=new EventEmitter();child.pid=222;child.kill=()=>{};setTimeout(()=>{fs.writeFileSync(args[args.indexOf('--output-last-message')+1],'ADP_PROXY_OK');child.emit('exit',0);},30);return child;}};
        const j=await access.startCodexCheck(settings,deps);await new Promise(r=>setTimeout(r,60));const result=access.codexCheck(j.id);assert.equal(result.replyPassed,true);assert.equal(result.verified,matching);assert.equal(result.state,'completed');
    }
});
test('受保护 Codex 验收关联本次进程、保护层中转端口和住宅路由，不能拿其它进程的证据', async () => {
    for (const matching of [true, false]) {
        const s = { ...settings, aiGuard: { enabled: true, port: 19100, node: 'residential-test' } };
        const deps = { findCli: () => 'C:/codex.exe', ensureNetwork: async () => {}, netstat: async () => [{ pid: 222, localPort: 555, remotePort: 19100, remoteHost: '127.0.0.1' }],
            guardStatus: async () => ({ allowed: true, tunnels: [{ sourcePort: matching ? 555 : 999, upstreamPort: 666, host: 'api.openai.com' }] }),
            client: { connections: async () => ({ connections: [{ metadata: { sourcePort: 666, host: 'api.openai.com' }, chains: ['residential-test', 'AI_EXIT_PIN'] }] }) },
            spawn: (_file, args) => { const child = new EventEmitter(); child.pid = 222; child.kill = () => {}; setTimeout(() => { fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], 'ADP_PROXY_OK'); child.emit('exit', 0); }, 30); return child; } };
        const job = await access.startCodexCheck(s, deps); await new Promise(r => setTimeout(r, 60));
        assert.equal(access.codexCheck(job.id).replyPassed, true); assert.equal(access.codexCheck(job.id).verified, matching);
    }
});

test('域名监听补捉连接和新增日志，运行中不允许应用；只能提交实际观察到的域名',async t=>{
    const dir=temp(t),log=path.join(dir,'core.log');fs.writeFileSync(log,'old log\n');
    const j=await capture.start(settings,{seconds:5},{log,client:{version:async()=>({}),connections:async()=>({connections:[{metadata:{host:'api.example.com',process:'codex.exe'},chains:['node','PROJECT_PROXY']},{metadata:{host:'host.ts.net'},chains:['DIRECT']}]})}});
    assert.throws(()=>capture.selected(j.id,['api.example.com']),/等待/);
    fs.appendFileSync(log,'[TCP] 127.0.0.1:123 --> short.example.com:443 match Match using PROJECT_PROXY[node]\n');
    const done=capture.stop(j.id);assert.deepEqual(done.domains.map(d=>d.host),['api.example.com','short.example.com']);
    assert.deepEqual(capture.selected(j.id,['api.example.com']),['api.example.com']);assert.throws(()=>capture.selected(j.id,['not-observed.example']),/只能选择/);
    assert.equal(capture.publicHost('127.0.0.1'),null);assert.equal(capture.publicHost('service.local'),null);
});

function registry(t){const stateDir=temp(t);let system={ProxyEnable:{exists:true,value:1,kind:'DWord'},ProxyServer:{exists:true,value:'127.0.0.1:7897',kind:'String'},ProxyOverride:{exists:false,value:null,kind:null},AutoConfigURL:{exists:true,value:'https://internal.example/pac?secret=original',kind:'String'}};let run=null,writes=0,fail=false;
    const original=clone(system);const deps={stateDir,healthy:async()=>true,readSystem:async()=>clone(system),writeSystem:async value=>{writes++;system=clone(value);if(fail){fail=false;throw new Error('write failed');}},readStartup:async()=>run,writeStartup:async value=>{run=value;}};
    return{api:windows.create(deps),original,get system(){return system;},set system(value){system=value;},get run(){return run;},set run(value){run=value;},get writes(){return writes;},failNext:()=>{fail=true;},deps};
}
test('系统代理的备份或目标缺项时保留记录，拒绝重写和恢复',async t=>{
    for(const field of ['before','desired']){
        const r=registry(t);
        await r.api.applySystem(settings);
        const file=path.join(r.deps.stateDir,'windows-integration.json');
        const saved=JSON.parse(fs.readFileSync(file,'utf8'));
        delete saved.system[field].ProxyOverride;
        const original=JSON.stringify(saved), writes=r.writes;
        fs.writeFileSync(file,original);
        const {system}=await r.api.status(settings);
        assert.equal(system.managed,false);
        assert.equal(system.backupAvailable,false);
        await assert.rejects(r.api.applySystem(settings),/恢复快照/);
        await assert.rejects(r.api.restoreSystem(),/恢复快照/);
        assert.equal(r.writes,writes);
        assert.equal(fs.readFileSync(file,'utf8'),original);
    }
});
test('已接管的系统代理缺少 applied 标志时不允许覆盖备份',async t=>{
    const r=registry(t);
    await r.api.applySystem(settings);
    const file=path.join(r.deps.stateDir,'windows-integration.json');
    const saved=JSON.parse(fs.readFileSync(file,'utf8'));
    delete saved.system.applied;
    const raw=JSON.stringify(saved), writes=r.writes;
    fs.writeFileSync(file,raw);
    await assert.rejects(r.api.applySystem(settings),/恢复记录损坏/);
    await assert.rejects(r.api.restoreSystem(),/恢复记录损坏/);
    assert.equal(r.writes,writes);
    assert.equal(fs.readFileSync(file,'utf8'),raw);
});
test('系统代理先备份，重复启用不覆盖最初备份；还原包括原 PAC 和缺失字段',async t=>{
    const r=registry(t);await r.api.applySystem(settings);await r.api.applySystem(settings);assert.equal(r.system.ProxyServer.value,'127.0.0.1:17998');assert.equal(r.system.AutoConfigURL.exists,false);
    assert.ok(r.system.ProxyOverride.value.includes('100.127.*'));assert.ok(!r.system.ProxyOverride.value.split(';').includes('100.*'));
    await r.api.restoreSystem();assert.deepEqual(r.system,r.original);
});
test('系统代理失败会恢复；其它工具改过时还原不覆盖它；网络不健康时不写',async t=>{
    const r=registry(t);r.failNext();await assert.rejects(r.api.applySystem(settings),/write failed/);assert.deepEqual(r.system,r.original);
    await r.api.applySystem(settings);r.system={...r.system,ProxyServer:{exists:true,value:'other:8080',kind:'String'}};const before=r.writes;assert.equal((await r.api.restoreSystem()).conflict,true);assert.equal(r.writes,before);
    r.deps.healthy=async()=>false;await assert.rejects(windows.create(r.deps).applySystem(settings),/未就绪/);assert.equal(r.writes,before);
});
test('登录启动只维护自己的命令，同名其它路径不会被覆盖',async t=>{
    assert.match(windows.startupCommand(),/-WindowStyle Hidden/);assert.match(windows.startupCommand(),/start-resident\.ps1/);
    const r=registry(t);await r.api.setStartup(true);assert.equal(r.run,windows.startupCommand());await r.api.setStartup(false);assert.equal(r.run,null);
    r.run='"C:/other.exe"';await assert.rejects(r.api.setStartup(true),/其它路径/);assert.equal((await r.api.setStartup(false)).conflict,true);assert.equal(r.run,'"C:/other.exe"');
});

test('无法核对的登录启动写入会回退原值；无法恢复的注册表类型在写前拒绝',async t=>{
    const r=registry(t);let value=null,first=true;r.deps.readStartup=async()=>value;r.deps.writeStartup=async next=>{value=next;if(first){first=false;throw new Error('blocked');}};
    await assert.rejects(windows.create(r.deps).setStartup(true),/blocked/);assert.equal(value,null);
    r.system={...r.system,ProxyOverride:{exists:true,value:[1,2],kind:'Binary'}};await assert.rejects(r.api.applySystem(settings),/未修改/);assert.equal(r.writes,0);
});
test('面板识别旧版/其它实例，常驻监督不接管占用服务',async()=>{
    const deps={tcpOpen:async()=>true,read:async()=>null};assert.equal((await daemon.inspect(settings,deps)).state,'occupied');
    deps.read=async()=>daemon.identity;assert.equal((await daemon.inspect(settings,deps)).state,'current');deps.read=async()=>({...daemon.identity,buildId:'old'});assert.equal((await daemon.inspect(settings,deps)).state,'outdated');
    let starts=0;const result=await supervise(settings,{inspect:async()=>({state:'occupied'}),ensure:async()=>{starts++;}});assert.equal(result.action,'occupied');assert.equal(starts,0);
    await supervise(settings,{inspect:async()=>({state:'absent'}),ensure:async()=>{starts++;return{};}});assert.equal(starts,1);
});
test('迁移检查只读，识别旧消费者但不把服务目录存在当作迁移完成，不输出账号秘密',async()=>{
    const r=await migration.audit(settings,{exists:()=>true,win:{systemProxyAsync:async()=>({enable:1,server:'127.0.0.1:17997'}),gitGlobalAsync:async()=> 'http://user:password@127.0.0.1:17997',getEnvAsync:async()=>({HTTP_PROXY:'http://127.0.0.1:17997'}),netstatAsync:async()=>[{pid:1,remotePort:17997,remoteHost:'127.0.0.1',state:'ESTABLISHED'}]}});
    assert.equal(r.changed,false);assert.equal(r.activeLegacyClients,1);assert.ok(r.dependencies.every(d=>d.usesLegacy));assert.ok(r.services.every(s=>s.state==='needs-check'));assert.doesNotMatch(JSON.stringify(r),/password|user:/);
    assert.deepEqual(r.legacy,{coreRunning:null,watchdogRunning:null,scheduledTasks:null,loginEntries:null,compatibilityForward:'unknown'});
});

test('迁移检查核对旧进程路径，区分本机转发、异常目标、无转发和读取失败',async()=>{
    const root='D:/fixture/_experiments/project_proxy_lab'.replaceAll('/','\\');
    let output='';
    const win={
        systemProxyAsync:async()=>null,gitGlobalAsync:async()=>null,getEnvAsync:async()=>({}),
        netstatAsync:async()=>[1,1,2].map(pid=>({pid,remotePort:17997,remoteHost:'::1',state:'ESTABLISHED'})),
        processesAsync:async()=>[{path:root.toUpperCase()+'\\bin\\mihomo.exe'},
            {cmd:'powershell "'+root+'\\watch_lab_mihomo.ps1" private-argument'}],
        runPsAsync:async script=>{
            if(script.includes('Get-ScheduledTask'))return JSON.stringify({tasks:2,run:1,details:'private-argument'});
            assert.match(script,/portproxy show v4tov4/);
            if(output===null)throw Error('private-error');
            return output;
        }
    };
    const audit=()=>migration.audit({legacyWorkspace:'D:/fixture',mixedPort:17998},{win,exists:()=>false});
    for (const [mapping,state] of [
        ['127.0.0.1 17997 127.0.0.1 17998','matched'],['127.0.0.1 17997 127.0.0.1 19099','unexpected'],
        ['0.0.0.0 17997 127.0.0.1 17998','unexpected'],['127.0.0.1 17997 192.0.2.1 17998','unexpected'],
        ['127.0.0.1 17996 127.0.0.1 17998','absent'],['','absent'],[null,'unknown']
    ]) {
        output=mapping;
        const r=await audit();
        assert.deepEqual(r.legacy,{coreRunning:true,watchdogRunning:true,scheduledTasks:2,loginEntries:1,compatibilityForward:state});
        assert.equal(r.activeLegacyClients,2);
        assert.doesNotMatch(JSON.stringify(r),/private-|fixture|192\.0\.2/);
    }
    win.processesAsync=async()=>[{path:'C:/other/mihomo.exe',cmd:'unrelated'}];
    win.runPsAsync=async()=>{throw Error('access denied')};
    assert.deepEqual((await audit()).legacy,{coreRunning:false,watchdogRunning:false,scheduledTasks:null,loginEntries:null,compatibilityForward:'unknown'});
});

test('reclaimStale 只清理本项目无响应端口占用，不杀健康实例或无关进程', async () => {
    const settings = { uiPort: 19099, aiGuard: { port: 19100 } };
    const entry = require('path').join(require('../src/settings.cjs').PATHS.root, 'src', 'server.cjs');
    const killed = [];
    let rows = [
            { state: 'LISTENING', localPort: 19099, pid: 101 },
            { state: 'LISTENING', localPort: 19100, pid: 102 },
            { state: 'LISTENING', localPort: 19099, pid: 303 },
        ];
    const deps = {
        netstat: async () => rows,
        listenerPids: (port, rows) => [...new Set(rows.filter(r => r.state === 'LISTENING' && r.localPort === Number(port)).map(r => r.pid))],
        processById: async pid => ({
            101: { pid: 101, cmd: `node "${entry}"` },
            102: { pid: 102, cmd: `node "${entry}"` },
            303: { pid: 303, cmd: 'node C:\\other\\app.js' },
        })[pid],
        kill: pid => { killed.push(pid); rows = rows.filter(r => r.pid !== pid); return true; },
        read: async () => null,
        probeGuard: async () => null,
        tcpOpen: async () => true,
    };
    const removed = await daemon.reclaimStale(settings, deps);
    assert.deepEqual(removed.map(x => x.pid).sort((a,b)=>a-b), [101, 102]);
    assert.deepEqual(killed.sort((a,b)=>a-b), [101, 102]);
    assert.equal(daemon.ownsProjectPanel({ cmd: 'node C:\\other\\app.js' }), false);

    killed.length = 0;
    deps.read = async () => daemon.identity;
    deps.probeGuard = async () => ({ ok: true });
    const kept = await daemon.reclaimStale(settings, deps);
    assert.deepEqual(kept, []);
    assert.deepEqual(killed, []);
});

test('ensure 在 occupied 僵尸占用时回收本项目进程后再拉起', async () => {
    const settings = { uiPort: 19099, aiGuard: { port: 19100 } };
    const entry = require('path').join(require('../src/settings.cjs').PATHS.root, 'src', 'server.cjs');
    let phase = 'zombie';
    let spawned = 0;
    const deps = {
        tcpOpen: async () => phase !== 'absent',
        read: async () => phase === 'current' ? daemon.identity : null,
        netstat: async () => phase === 'zombie' ? [{ state: 'LISTENING', localPort: 19099, pid: 77 }] : [],
        listenerPids: (port, rows) => [...new Set(rows.filter(r => r.state === 'LISTENING' && r.localPort === Number(port)).map(r => r.pid))],
        processById: async () => ({ pid: 77, cmd: `node "${entry}"` }),
        kill: () => { phase = 'absent'; return true; },
        probeGuard: async () => null,
        spawn: () => {
            spawned++;
            phase = 'current';
            const child = { pid: 88, unref() {}, once() {} };
            return child;
        },
    };
    const result = await daemon.ensure(settings, deps);
    assert.equal(result.action, 'started');
    assert.equal(spawned, 1);
});
