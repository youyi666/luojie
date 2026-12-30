'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('path');
const {EventEmitter}=require('events');
const clients=require('../src/clients.cjs');
const {PROXY_VARS}=require('../src/winproc.cjs');
const settings={mixedPort:17998,noProxy:['localhost','127.0.0.1'],stripSslKeyLog:true};
const rootProcess={pid:101,name:'ChatGPT.exe',path:String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_1_x64__id\app\ChatGPT.exe`,cmd:'ChatGPT.exe'};
function vscodeFixture(){
    const writes=new Map();let launches=0,spawnOptions;
    const deps={dataDir:path.resolve('data/test-vscode-fixture'),userProfile:'C:/TestUser',resolveCommand:()=> 'C:/VSCode/bin/code.cmd',exists:file=>writes.has(file)||file.endsWith('Code.exe'),read:file=>writes.get(file),write:(file,value)=>writes.set(file,value),mkdir:()=>{},ensureNetwork:async()=>{},confirmWindow:async()=>true,spawn:(_file,_args,options)=>{launches++;spawnOptions=options;const child=new EventEmitter();child.pid=42;child.unref=()=>{};queueMicrotask(()=>child.emit('spawn'));return child;}};
    return{deps,writes,get launches(){return launches;},get options(){return spawnOptions;}};
}
test('VS Code 测试窗口同时配置编辑器、终端和 Claude 扩展的新端口，不写现有用户目录',async()=>{
    const f=vscodeFixture();const plan=clients.vscodePlan(settings,f.deps);const result=await clients.launchVSCode(settings,f.deps);
    assert.equal(result.opened,true);assert.equal(result.verified,false);assert.ok(plan.args.includes('--proxy-server=http://127.0.0.1:17998'));
    const prefs=f.writes.get(path.join(plan.profile,'User','settings.json'));
    assert.equal(prefs['http.proxy'],'http://127.0.0.1:17998');assert.equal(prefs['terminal.integrated.env.windows'].HTTPS_PROXY,prefs['http.proxy']);
    assert.equal(prefs['claudeCode.environmentVariables'].find(v=>v.name==='HTTPS_PROXY').value,prefs['http.proxy']);
    assert.ok([...f.writes.keys()].every(file=>file.startsWith(f.deps.dataDir)));assert.equal(f.options.env.HTTPS_PROXY,prefs['http.proxy']);assert.equal(f.options.env.SSLKEYLOGFILE,undefined);
});
test('新代理未就绪或测试目录不属于本项目时不启动 VS Code',async()=>{
    const f=vscodeFixture();f.deps.ensureNetwork=async()=>{throw new Error('unavailable');};await assert.rejects(clients.launchVSCode(settings,f.deps),/unavailable/);assert.equal(f.launches,0);assert.equal(f.writes.size,0);
    f.deps.ensureNetwork=async()=>{};const plan=clients.vscodePlan(settings,f.deps);f.writes.set(path.join(plan.profile,'User','settings.json'),{original:true});await assert.rejects(clients.launchVSCode(settings,f.deps),/未覆盖/);assert.equal(f.launches,0);
});
test('收到启动事件但没有可见窗口时，不宣称窗口已经打开',async()=>{
    const f=vscodeFixture();f.deps.confirmWindow=async()=>false;const result=await clients.launchVSCode(settings,f.deps);
    assert.equal(result.opened,false);assert.equal(result.launchRequested,true);assert.equal(result.verified,false);assert.match(result.message,/未确认可见窗口/);
});
test('正在使用的桌面客户端不会被关闭或更改代理',async()=>{
    let changed=false;const result=await clients.launchDesktop(settings,{processes:()=>[rootProcess],setEnv:()=>{changed=true;},ensureNetwork:()=>{throw new Error('must not run');}});
    assert.equal(result.requiresExit,true);assert.equal(result.opened,false);assert.equal(changed,false);
});
function desktopFixture(){
    let started=false;const updates=[];const before=Object.fromEntries([...PROXY_VARS,'GEMINI_PROXY'].map(k=>[k,k.toLowerCase().includes('no_proxy')?'localhost':k==='GEMINI_PROXY'?null:'http://127.0.0.1:17997']));
    const deps={processes:()=>started?[rootProcess,{pid:102,ppid:101,name:'codex.exe'}]:[],ensureNetwork:async()=>{},discover:async()=>['OpenAI.Codex_2p2nqsd0c76g0!App'],getEnv:()=>before,setEnv:map=>updates.push(structuredClone(map)),write:()=>{},sleep:async()=>{},activate:async()=>{started=true;}};
    return{deps,updates,before};
}
test('桌面应用启动后立即还原临时用户环境，不把启动当成回复验收',async()=>{
    const f=desktopFixture();const result=await clients.launchDesktop(settings,f.deps);
    assert.equal(result.opened,true);assert.equal(result.verified,false);assert.equal(f.updates[0].HTTPS_PROXY,'http://127.0.0.1:17998');assert.deepEqual(f.updates[1],f.before);
});
test('桌面激活失败或启动时修改用户变量失败时仍恢复原环境',async()=>{
    const f=desktopFixture();f.deps.activate=async()=>{throw new Error('activation failed');};await assert.rejects(clients.launchDesktop(settings,f.deps),/activation failed/);assert.deepEqual(f.updates.at(-1),f.before);
    const g=desktopFixture();g.deps.setEnv=map=>{g.updates.push(structuredClone(map));if(g.updates.length===1)throw new Error('partial write');};await assert.rejects(clients.launchDesktop(settings,g.deps),/partial write/);assert.deepEqual(g.updates[1],g.before);
});
test('桌面安装入口不明确时不修改环境；渲染子进程不冒充主应用',async()=>{
    const f=desktopFixture();f.deps.discover=async()=>[];await assert.rejects(clients.launchDesktop(settings,f.deps),/唯一确认/);assert.equal(f.updates.length,0);
    assert.equal(clients.desktopRoots([{...rootProcess,cmd:'ChatGPT.exe --type=renderer'}]).length,0);
});

test('Antigravity 新实例的界面和后台都带新代理；已有进程时不复用旧后台', async () => {
    let options, args, launches = 0;
    const deps = { processes: async () => [], exists: file => file.endsWith('Antigravity.exe'), resolveCommand: () => 'C:/Antigravity/bin/antigravity.cmd', ensureNetwork: async () => {},
        spawn: (_file, a, o) => { launches++; args = a; options = o; const child = new EventEmitter(); child.pid = 500; child.unref = () => {}; queueMicrotask(() => child.emit('spawn')); return child; } };
    const result = await clients.launchAntigravity(settings, deps);
    assert.equal(result.launchRequested, true); assert.equal(result.verified, false);
    assert.ok(args.includes('--proxy-server=http://127.0.0.1:17998')); assert.ok(args.includes('--disable-quic')); assert.equal(options.env.HTTPS_PROXY, 'http://127.0.0.1:17998');
    deps.processes = async () => [{ name: 'Antigravity.exe', pid: 1 }];
    assert.equal((await clients.launchAntigravity(settings, deps)).requiresExit, true); assert.equal(launches, 1);
    deps.processes = async () => []; deps.ensureNetwork = async () => { throw new Error('locked'); };
    await assert.rejects(clients.launchAntigravity(settings, deps), /locked/); assert.equal(launches, 1);
});
test('后台证据排除界面联网和无关语言服务；新旧连接并存不标为已接入', async () => {
    const all = [{ ...rootProcess, ppid: 0 }, { pid: 102, ppid: 101, name: 'codex.exe' }, { pid: 103, ppid: 101, name: 'ChatGPT.exe' },
        { pid: 201, name: 'Antigravity.exe' }, { pid: 202, ppid: 201, name: 'language_server.exe' }, { pid: 999, name: 'language_server.exe' }];
    const row = (pid, port) => ({ pid, remotePort: port, remoteHost: '127.0.0.1', state: 'ESTABLISHED' });
    const result = await clients.connectionStatus(settings, { processes: async () => all, netstat: async () => [row(102, 17997), row(103, 17998), row(202, 17998), row(202, 17997), row(999, 17998)] });
    assert.equal(result.apps[0].state, 'old'); assert.equal(result.apps[0].newConnections, 0);
    assert.equal(result.apps[1].state, 'mixed'); assert.equal(result.apps[1].newConnections, 1);
    const full = await clients.connectionStatus({ ...settings, fullComputer: true, aiGuard:{ enabled:true, port:19100 } }, { processes: async () => all, netstat: async () => [row(102,17998)] });
    assert.equal(full.apps[0].state,'new'); assert.equal(full.apps[0].oldConnections,0);
});
