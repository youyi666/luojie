'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { create } = require('../src/recovery.cjs');
const { readJson, writeJson } = require('../src/settings.cjs');
const settings = { mixedPort:17998, controllerPort:19098, legacyWorkspace:'D:/legacy', noProxy:['localhost'], stripSslKeyLog:true };
const initial = () => ({ system:{ ProxyEnable:{exists:true,value:1,kind:'DWord'},ProxyServer:{exists:true,value:'127.0.0.1:17997',kind:'String'} },env:{http_proxy:'http://127.0.0.1:17997',GEMINI_PROXY:null},git:{'http.proxy':'http://127.0.0.1:17997','https.proxy':null} });
function fixture(t, extra = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'adp-recovery-test-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    let time = 0, state = initial();
    const events = [];
    const deps = { stateDir:dir,integrationDir:dir, now:()=>time, sleep:async ms=>{time+=ms;},settings:()=>settings,
        readState:async()=>structuredClone(state), verifyOwner:async()=>true,verifyAssets:()=>true,rescueHealthy:async()=>true,
        ensureRescue:async()=>{events.push('start-rescue');}, candidateHealthy:async()=>true,
        writeSystem:async v=>{events.push('system');state.system=structuredClone(v);},
        setUserEnv:patch=>{events.push('env');Object.assign(state.env,patch);},
        setGitGlobal:(k,v)=>{events.push('git');state.git[k]=v;},
        launch:async(file,args)=>{events.push('launch');assert.ok(file);assert.match(args[0],/recovery\.cjs$/);const p=path.join(dir,`${args[2]}.json`);writeJson(p,{...readJson(p),status:'armed',workerPid:42});return 42;}, ...extra };
    const api = create(deps);
    return { api,deps,events,dir,get state(){return state;},set state(value){state=value;},advance:ms=>{time+=ms;} };
}

test('登记救援先确认独立进程就绪，不改系统/用户/Git，不关闭任一代理',async t=>{
    const f=fixture(t),before=structuredClone(f.state);
    const result=await f.api.arm(settings,{seconds:30});
    assert.equal(result.status,'armed');assert.equal(result.workerPid,42);assert.deepEqual(f.events,['launch']);assert.deepEqual(f.state,before);
    const record=readJson(path.join(f.dir,`${result.id}.json`));assert.deepEqual(record.before,before);assert.equal(record.deadline,30000);
    assert.equal('before' in f.api.status(),false);await assert.rejects(f.api.arm(settings),/已有救援/);
});

test('两轮新代理故障会先恢复旧监听，再恢复设置，不依赖面板或大模型',async t=>{
    const f=fixture(t,{candidateHealthy:async()=>false});const {id}=await f.api.arm(settings);
    f.state={system:{...f.state.system,ProxyServer:{exists:true,value:'127.0.0.1:17998',kind:'String'}},env:{http_proxy:'http://127.0.0.1:17998',GEMINI_PROXY:'http://127.0.0.1:17998'},git:{'http.proxy':'http://127.0.0.1:17998','https.proxy':'http://127.0.0.1:17998'}};
    const result=await f.api.watch(id);
    assert.equal(result.status,'restored');assert.match(result.reason,/连续两轮/);assert.deepEqual(f.state,initial());assert.equal(f.events[1],'start-rescue');assert.deepEqual(f.events.slice(2),['system','env','git','git']);
});

test('新代理一直健康也在期限结束恢复，避免模型断网却无人发出回滚命令',async t=>{
    const f=fixture(t);const {id}=await f.api.arm(settings,{seconds:30});const result=await f.api.watch(id);
    assert.equal(result.status,'restored');assert.match(result.reason,/时间到/);assert.deepEqual(f.events,['launch','start-rescue']);
});

test('一次瞬时失败后恢复不会立刻回滚；探测异常连续发生会回滚',async t=>{
    let calls=0;const f=fixture(t,{candidateHealthy:async()=>{calls++;if(calls===1)return false;if(calls===2)return true;throw new Error('offline');}});
    const {id}=await f.api.arm(settings);const result=await f.api.watch(id);assert.equal(calls,4);assert.equal(result.status,'restored');
});

test('恢复时保留其它工具的新设置，报告冲突，不能假报恢复成功',async t=>{
    const f=fixture(t);await f.api.arm(settings);f.state.system.ProxyServer.value='other:8080';f.state.env.http_proxy='http://other:8080';f.state.git['http.proxy']='http://other:8080';
    const result=await f.api.restore();assert.equal(result.status,'needs-attention');assert.equal(result.conflicts.length,3);assert.deepEqual(f.events,['launch','start-rescue']);assert.equal(f.state.env.http_proxy,'http://other:8080');
});

test('旧通道上游故障仍执行本机启动和设置恢复，结果标待处理',async t=>{
    let healthy=true;const f=fixture(t,{rescueHealthy:async()=>healthy});await f.api.arm(settings);healthy=false;
    const result=await f.api.restore();assert.equal(result.status,'needs-attention');assert.equal(result.legacyReachable,false);assert.ok(f.events.includes('start-rescue'));
});

test('救援失败可以离线重试；成功后的重复救援幂等',async t=>{
    let fail=true;const f=fixture(t,{ensureRescue:async()=>{if(fail)throw new Error('missing core');}});await f.api.arm(settings);
    await assert.rejects(f.api.restore(),/missing core/);assert.equal(f.api.status().status,'failed');fail=false;assert.equal((await f.api.restore()).status,'restored');assert.equal((await f.api.restore()).status,'restored');
});

test('手动救援可以重复恢复后来又改为新端口的配置，并清理对应管理标记',async t=>{
    const f=fixture(t);await f.api.arm(settings);await f.api.restore();
    f.state.env.http_proxy='http://127.0.0.1:17998';f.state.git['http.proxy']='http://127.0.0.1:17998';
    writeJson(path.join(f.dir,'user-env.json'),{applied:true,proxy:'http://127.0.0.1:17998'});
    writeJson(path.join(f.dir,'git-proxy.json'),{applied:true,before:initial().git});
    assert.equal((await f.api.restore()).status,'restored');assert.deepEqual(f.state,initial());
    assert.equal(readJson(path.join(f.dir,'user-env.json')).applied,false);assert.equal(readJson(path.join(f.dir,'git-proxy.json')).applied,false);
});

test('旧代理未验证、错误端口、已迁移的快照、超界时长均不能开始停用测试',async t=>{
    const f=fixture(t,{verifyOwner:async()=>false});await assert.rejects(f.api.arm(settings),/旧诊断通道/);assert.deepEqual(f.events,[]);
    await assert.rejects(f.api.arm({...settings,mixedPort:17997}),/独立/);await assert.rejects(f.api.arm(settings,{seconds:10}),/30–600/);
    const g=fixture(t);g.state.env.http_proxy='http://127.0.0.1:17998';await assert.rejects(g.api.arm(settings),/诊断环境/);assert.deepEqual(g.events,[]);
    const h=fixture(t,{verifyAssets:()=>false});await assert.rejects(h.api.arm(settings),/缓存配置/);assert.deepEqual(h.events,[]);
});

test('未收到恢复程序确认时禁止继续；记录 id 不能读取任意文件',async t=>{
    const f=fixture(t,{launch:async()=>42});await assert.rejects(f.api.arm(settings),/未收到/);assert.equal(f.api.status().status,'failed');assert.throws(()=>f.api.status('../settings.json'),/编号无效/);
});
