'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { create, verifyAdapter } = require('../src/computer.cjs');
test('恢复原有代理内核后启用固定住宅前置，原本未运行时不新建服务',async()=>{
    const {restoreKernel}=require('../src/computer.cjs'),calls=[],client={};
    const deps={healthy:async()=>false,stop:async()=>calls.push('stop'),build:async()=>calls.push('build'),
        start:async()=>calls.push('start'),controller:()=>client,activateFront:async(_s,c)=>{assert.equal(c,client);calls.push('front');}};
    await restoreKernel({},true,deps);assert.deepEqual(calls,['stop','build','start','front']);
    calls.length=0;await restoreKernel({},false,deps);assert.deepEqual(calls,['stop','build']);
});
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adp-computer-'));
    t.after(() => { if (path.resolve(dir).startsWith(path.join(os.tmpdir(), 'adp-computer-'))) fs.rmSync(dir, { recursive: true, force: true }); });
    let settings = { fullComputer: false, mixedPort: 17998, aiGuard: { enabled: true } }, tun = false, apps = false;
    const git = { 'http.proxy': 'http://127.0.0.1:17997', 'https.proxy': null }, initial = structuredClone(git), events = [];
    const deps = { hasAdapter: () => tun, stateDir: dir, getSettings: () => settings, saveSettings: patch => Object.assign(settings, patch),
        elevated: async () => true, healthy: async () => true, ready: async () => { events.push('ready'); return { ok: true }; },
        prepareGuard: async () => { events.push('guard'); },
        applyKernel: async s => { tun = s.fullComputer; events.push('tun:' + tun); }, inspectKernel: async () => ({ enable: tun }),
        applications: { status: async () => ({ restoreAvailable: apps, backupAvailable: apps }), apply: async () => { apps = true; events.push('apps'); }, restore: async () => { apps = false; events.push('restore-apps'); return { restored: true }; } },
        readGit: async name => git[name], writeGit: async (name, value) => { git[name] = value; }, verifyTraffic: async () => { events.push('traffic'); } };
    return { deps, events, git, initial, get settings() { return settings; }, get tun() { return tun; }, file: path.join(dir, 'computer-session.json') };
}
test('全机开关先验证再接管，重复开启不覆盖备份，关闭精确还原', async t => {
    const f = fixture(t), api = create(f.deps);
    await api.start(); assert.equal((await api.status()).active, true);
    assert.deepEqual(f.events, ['ready','guard','tun:true','guard','apps','traffic']);
    const first = fs.readFileSync(f.file, 'utf8'); await api.start(); assert.equal(fs.readFileSync(f.file,'utf8'), first);
    assert.equal(f.git['http.proxy'],'http://127.0.0.1:17998');
    assert.equal((await api.stop()).restored,true); assert.deepEqual(f.git,f.initial); assert.equal(f.tun,false); assert.equal(f.settings.fullComputer,false);
    assert.equal((await api.status()).restoreAvailable,false);
});
test('独立出口校验失败时不启用接管，也不改应用或 Git', async t => {
    const f=fixture(t); f.deps.prepareGuard=async()=>{throw new Error('wrong IP');};
    await assert.rejects(create(f.deps).start(), /wrong IP/);
    assert.equal(f.tun,false);assert.deepEqual(f.git,f.initial);assert.ok(!f.events.includes('apps'));
});

test('全机快照缺少 Git 原值时拒绝重新接管和恢复，不改网络设置', async t => {
    const f = fixture(t), api = create(f.deps);
    await api.start();
    const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    delete saved.before.git['https.proxy'];
    fs.writeFileSync(f.file, JSON.stringify(saved));
    const events = [...f.events];
    const git = { ...f.git };
    await assert.rejects(api.start(), /全机代理恢复快照缺失或不完整/);
    await assert.rejects(api.stop(), /全机代理恢复快照缺失或不完整/);
    assert.equal((await api.status()).phase, 'recovery');
    assert.equal(f.tun, true);
    assert.deepEqual(f.events, events);
    assert.deepEqual(f.git, git);
});

test('应用记录丢失时反复关闭和重新启动均不会跳过校验', async t => {
    const f = fixture(t), api = create(f.deps);
    await api.start();
    const original = fs.readFileSync(f.file, 'utf8'), events = [...f.events], git = { ...f.git };
    f.deps.applications.recoveryStatus = () => ({ restoreAvailable: false, backupAvailable: false });
    for (const action of [api.stop, create(f.deps).stop, api.start]) {
        await assert.rejects(action(), /应用代理恢复快照/);
        assert.equal(fs.readFileSync(f.file, 'utf8'), original);
    }
    assert.equal((await api.status()).active, false);
    assert.deepEqual(f.events, events);
    assert.deepEqual(f.git, git);
});
test('不能读取 Git 原值时在接管前停止', async t => {
    const f = fixture(t);
    f.deps.readGit = async () => { throw new Error('Git read failed'); };
    await assert.rejects(create(f.deps).start(), /Git read failed/);
    assert.equal(fs.existsSync(f.file), false);
    assert.deepEqual(f.events, []);
});
test('拒绝截断的会话或意外的 Git 字段，保留原始文件', async t => {
    const f = fixture(t), api = create(f.deps);
    await api.start();
    const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    const events = [...f.events];
    saved.before.git.extra = 'other';
    for (const raw of [JSON.stringify(saved), '{"phase":', '{"phase":"unknown"}', 'null']) {
        fs.writeFileSync(f.file, raw);
        await assert.rejects(api.start(), /恢复记录|恢复快照/);
        await assert.rejects(api.stop(), /恢复记录|恢复快照/);
        assert.equal(fs.readFileSync(f.file, 'utf8'), raw);
        assert.equal((await api.status()).phase, 'recovery');
    }
    assert.deepEqual(f.events, events);
});
test('应用代理快照不完整时全机恢复在修改内核或 Git 之前停止', async t => {
    const f = fixture(t), api = create(f.deps);
    await api.start();
    f.deps.applications.status = async () => ({ restoreAvailable: true, backupAvailable: false });
    const events = [...f.events];
    const git = { ...f.git };
    await assert.rejects(api.stop(), /应用代理恢复快照缺失或不完整/);
    assert.equal(f.tun, true);
    assert.deepEqual(f.events, events);
    assert.deepEqual(f.git, git);
});

test('虚拟网卡创建、状态缓存及路由传播允许有界等待，不因首个空结果而误报失败', async () => {
    let time = 0, checks = 0;
    const states = [null, new Error('CIM cache busy'), { up: false, routes: 0 }, { up: true, routes: 0 }, { up: true, routes: 5 }];
    const ready = await verifyAdapter({ inspect: async () => { const value = states[checks++]; if (value instanceof Error) throw value; return value; }, now: () => time, sleep: async ms => { time += ms; }, pollMs: 100, timeoutMs: 1000 });
    assert.equal(ready.routes, 5); assert.equal(checks, 5); assert.equal(time, 400);
});

test('虚拟网卡一直无路由或查询失败时按时拒绝，不把管理员权限当成唯一原因', async () => {
    for (const queryFails of [false, true]) {
        let time = 0;
        await assert.rejects(verifyAdapter({ inspect: async () => { if (queryFails) throw new Error('query timeout'); return { up: true, routes: 0 }; }, now: () => time, sleep: async ms => { time += ms; }, timeoutMs: 100, pollMs: 40 }), queryFails ? /状态查询/ : /接管路由/);
        assert.equal(time, 100);
    }
});

test('内核切换及失败回退后必须重新检测同一 AI 出口，再写应用设置或报告恢复', async t => {
    const f = fixture(t); let verified = false, guardChecks = 0;
    const apply = f.deps.applyKernel;
    f.deps.applyKernel = async s => { verified = false; await apply(s); };
    f.deps.prepareGuard = async () => { verified = true; guardChecks++; };
    f.deps.applications.apply = async () => { assert.equal(verified, true); };
    f.deps.verifyTraffic = async () => { throw new Error('traffic failed'); };
    const api = create(f.deps);
    await assert.rejects(api.start(), /已恢复原设置.*traffic failed/);
    assert.equal(guardChecks, 3); assert.equal(verified, true); assert.equal(f.tun, false);
    assert.equal((await api.status()).phase, 'off');
});

test('切换后出口检查失败时不写应用变量，回退后复核成功才结束事务', async t => {
    const f = fixture(t); let count = 0;
    f.deps.prepareGuard = async () => { if (++count === 2) throw new Error('after-reload identity failed'); };
    await assert.rejects(create(f.deps).start(), /已恢复原设置.*after-reload identity failed/);
    assert.equal(count, 3); assert.equal(f.tun, false); assert.equal(f.events.includes('apps'), false);
    assert.deepEqual(f.git, f.initial);
});

test('AI 出口持续故障也先恢复普通网络与变量，并保留单独暂停原因', async t => {
    const f = fixture(t), api = create(f.deps); await api.start();
    f.deps.prepareGuard = async () => { throw new Error('fixed exit offline'); };
    const stopped = await api.stop();
    assert.equal(stopped.restored, true); assert.match(stopped.guardWarning, /保持暂停.*fixed exit offline/);
    assert.equal(f.tun, false); assert.deepEqual(f.git, f.initial); assert.ok(f.events.includes('restore-apps'));
    assert.equal((await api.status()).phase, 'off'); assert.match((await api.status()).message, /fixed exit offline/);
});

test('独立恢复进程没有守护回调也可离线恢复网络', async t => {
    const f = fixture(t); await create(f.deps).start();
    const rescue = { ...f.deps }; delete rescue.prepareGuard;
    assert.equal((await create(rescue).stop()).restored, true);
    assert.equal(f.tun, false); assert.deepEqual(f.git, f.initial);
});
test('无代理变量的真实联网检查失败时回退所有已写设置', async t => {
    const f=fixture(t); f.deps.verifyTraffic=async()=>{throw new Error('TUN failed');};
    const api=create(f.deps);await assert.rejects(api.start(),/已恢复原设置.*TUN failed/);
    assert.equal(f.tun,false); assert.ok(f.events.includes('restore-apps'));assert.deepEqual(f.git,f.initial);assert.equal((await api.status()).phase,'off');
});
test('部分失败的恢复保留原始快照，可跨进程重试', async t => {
    const f=fixture(t), api=create(f.deps);await api.start();
    const original=f.deps.applyKernel;f.deps.applyKernel=async()=>{throw new Error('offline failure');};
    await assert.rejects(create(f.deps).stop(),/offline failure/);assert.equal((await api.status()).restoreAvailable,true);
    f.deps.applyKernel=original;await create(f.deps).stop();assert.deepEqual(f.git,f.initial);assert.equal(f.tun,false);
});
test('关闭时保留第三方的新 Git 设置，同时记录冲突并允许重试', async t => {
    const f=fixture(t),api=create(f.deps);await api.start();f.git['https.proxy']='http://other:1234';
    const result=await api.stop();assert.equal(result.conflict,true);assert.equal(f.git['https.proxy'],'http://other:1234');assert.equal(f.git['http.proxy'],f.initial['http.proxy']);assert.equal((await api.status()).restoreAvailable,true);
    f.git['https.proxy']=f.initial['https.proxy'];assert.equal((await api.stop()).restored,true);
});
test('非管理员、旧接入快照和并发操作不会覆盖原设置', async t => {
    const f=fixture(t);f.deps.elevated=async()=>false;await assert.rejects(create(f.deps).start(),/管理员/);assert.equal(fs.existsSync(f.file),false);
    f.deps.elevated=async()=>true;const status=f.deps.applications.status;f.deps.applications.status=async()=>({restoreAvailable:true});await assert.rejects(create(f.deps).start(),/旧版/);assert.equal(fs.existsSync(f.file),false);f.deps.applications.status=status;
    const api=create(f.deps),first=api.start();await assert.rejects(api.start(),/正在切换/);await first;
});
test('服务失联与关闭有明确区分，不会把未接管显示为已开启', async t => {
    const f=fixture(t), api=create(f.deps);await api.start();f.deps.inspectKernel=async()=>{throw new Error('offline');};
    const status=await create(f.deps).status();assert.equal(status.active,false);assert.equal(status.restoreAvailable,true);
});

test('主动开启时自动归位残留 starting/recovery，并重新走守护核对', async t => {
    const f = fixture(t), api = create(f.deps);
    fs.writeFileSync(f.file, JSON.stringify({
        phase: 'starting', at: new Date().toISOString(),
        before: { running: true, fullComputer: false, git: f.initial },
        appsTouched: false, gitProxy: 'http://127.0.0.1:17998'
    }));
    f.events.length = 0;
    await api.start();
    assert.equal((await api.status()).active, true);
    assert.equal((await api.status()).phase, 'on');
    // restore() may briefly disable TUN while healing the leftover transaction.
    assert.ok(f.events.includes('ready'));
    assert.ok(f.events.includes('guard'));
    assert.ok(f.events.includes('tun:true'));
    assert.ok(f.events.includes('apps'));
    assert.ok(f.events.includes('traffic'));
    assert.equal(f.events.indexOf('guard') < f.events.indexOf('tun:true'), true);
});

test('归位后若仍有冲突快照，不得强行覆盖开启', async t => {
    const f = fixture(t);
    // Mark application snapshot as pending so restore() surfaces conflicts.
    f.deps.applications.status = async () => ({ restoreAvailable: true, backupAvailable: true });
    f.deps.applications.restore = async () => ({ restored: false, conflict: true, conflicts: ['HTTP_PROXY'], message: '应用变量被其它软件修改' });
    fs.writeFileSync(f.file, JSON.stringify({
        phase: 'recovery', at: new Date().toISOString(),
        before: { running: true, fullComputer: false, git: f.initial },
        appsTouched: true, gitProxy: 'http://127.0.0.1:17998', conflicts: ['http.proxy']
    }));
    await assert.rejects(create(f.deps).start(), /尚待恢复|冲突|关闭并恢复|其它软件修改/);
    assert.equal(f.settings.fullComputer, false);
    assert.ok(!f.events.includes('apps'));
});

test('回滚成功后状态为 off，不显示上次操作未完成，但保留 lastError', async t => {
    const f = fixture(t);
    f.deps.ready = async () => { f.events.push('ready'); return { ok: false }; };
    const api = create(f.deps);
    await assert.rejects(api.start(), /已恢复原设置.*日常线路检测未通过/);
    const status = await api.status();
    assert.equal(status.phase, 'off');
    assert.equal(status.active, false);
    assert.equal(status.restoreAvailable, false);
    assert.doesNotMatch(status.message, /未完成/);
    assert.match(status.message, /开启前自动备份/);
    assert.match(status.lastError, /日常线路检测未通过/);
    assert.equal(f.tun, false);
    assert.deepEqual(f.git, f.initial);
    assert.ok(f.events.indexOf('tun:false') < f.events.indexOf('guard'), 'ordinary networking must be restored before AI revalidation');
});


test('兼容旧会话：phase=off 且仅有 error 字段时也不再显示未完成', async t => {
    const f = fixture(t);
    fs.writeFileSync(f.file, JSON.stringify({
        phase: 'off', error: '日常线路检测未通过，未接管电脑流量',
        restoredAt: new Date().toISOString(),
        before: { running: true, fullComputer: false, git: f.initial },
        appsTouched: false, gitProxy: 'http://127.0.0.1:17998'
    }));
    const status = await create(f.deps).status();
    assert.equal(status.phase, 'off');
    assert.doesNotMatch(status.message, /未完成/);
    assert.match(status.lastError, /日常线路检测未通过/);
});

// v5 recovery

test('broken core rollback does not strand app and Git proxies',async t=>{
    const f=fixture(t);
    await create(f.deps).start();
    const original=f.deps.applyKernel;
    f.deps.applyKernel=async()=>{throw Error('offline failure');};
    await assert.rejects(create(f.deps).stop(),/offline failure/);
    assert.ok(f.events.includes('restore-apps'));
    assert.deepEqual(f.git,f.initial);
    assert.equal((await create(f.deps).status()).restoreAvailable,true);
    f.deps.applyKernel=original;
    assert.equal((await create(f.deps).stop()).restored,true);
});
test('failure writing one Git key cannot block restoring its sibling',async t=>{
    const f=fixture(t);
    await create(f.deps).start();
    const original=f.deps.writeGit;
    f.deps.writeGit=async(k,v)=>{if(k==='http.proxy')throw Error('file locked');await original(k,v);};
    await assert.rejects(create(f.deps).stop(),/file locked/);
    assert.equal(f.git['https.proxy'],f.initial['https.proxy']);
    f.deps.writeGit=original;
    await create(f.deps).stop();
    assert.deepEqual(f.git,f.initial);
});
test('app rollback failure cannot prevent independent Git restoration',async t=>{
    const f=fixture(t);
    await create(f.deps).start();
    const original=f.deps.applications.restore;
    f.deps.applications.restore=async()=>{throw Error('app failure')};
    await assert.rejects(create(f.deps).stop(),/app failure/);
    assert.deepEqual(f.git,f.initial);
    f.deps.applications.restore=original;
    assert.equal((await create(f.deps).stop()).restored,true);
});

test('the controller TUN flag alone cannot confirm capture during startup',async t=>{
    const f=fixture(t);
    let exists=true, pending=false;
    const api=create({...f.deps,hasAdapter:()=>exists,adapterPending:()=>pending});
    await api.start();assert.equal((await api.status()).active,true);
    exists=false;assert.equal((await api.status()).active,false);
    await assert.rejects(api.start());assert.equal((await api.status()).restoreAvailable,true);
    exists=true;pending=true;assert.equal((await api.status()).active,false);
    pending=false;assert.equal((await api.status()).active,true);
});
