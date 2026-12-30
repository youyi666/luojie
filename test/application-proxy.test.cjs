'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const apps = require('../src/application-proxy.cjs');
const windows = require('../src/windows-integration.cjs');
const settings = { mixedPort: 17998, noProxy: ['localhost'], stripSslKeyLog: true };

test('全机模式的全局应用变量进入统一分流，国内程序不挤入 AI 专用入口', () => {
    const result = apps.environment({ ...settings, fullComputer: true, aiGuard: { enabled: true, port: 19100 } });
    assert.equal(result.HTTP_PROXY, 'http://127.0.0.1:17998'); assert.equal(result.GEMINI_PROXY,result.HTTP_PROXY);
});
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adp-applications-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let system = windows.desiredSystem({ mixedPort: 17997 }), env = { HTTP_PROXY: 'http://127.0.0.1:17997', NODE_USE_ENV_PROXY: null }, writes = 0;
    system.AutoConfigURL = { exists: true, value: 'https://example.com/pac', kind: 'String' };
    const before = structuredClone({ system, env });
    const deps = { stateDir: dir, healthy: async () => true, readSystem: async () => structuredClone(system),
        writeSystem: async value => { writes++; system = structuredClone(value); }, readEnv: async names => Object.fromEntries(names.map(k => [k, env[k] ?? null])),
        writeEnv: async patch => { writes++; Object.assign(env, patch); } };
    return { deps, before, api: apps.create(deps), get system() { return system; }, set system(v) { system = v; }, get env() { return env; }, get writes() { return writes; } };
}
test('主按钮同步接入系统和新应用环境，重复启用保留原值，关闭还原 PAC 和缺失变量', async t => {
    const f = fixture(t);
    await f.api.apply(settings); await f.api.apply(settings);
    assert.equal(f.system.ProxyServer.value, '127.0.0.1:17998');
    assert.equal(f.env.HTTPS_PROXY, 'http://127.0.0.1:17998'); assert.equal(f.env.GEMINI_PROXY, f.env.HTTPS_PROXY); assert.equal(f.env.NODE_USE_ENV_PROXY, '1');
    assert.equal((await f.api.status(settings)).managed, true);
    assert.equal((await f.api.status(settings)).launchEnvironmentMatches, true);
    assert.equal((await f.api.restore()).restored, true);
    assert.deepEqual(f.system, f.before.system); assert.equal(f.env.HTTP_PROXY, f.before.env.HTTP_PROXY); assert.equal(f.env.HTTPS_PROXY, null); assert.equal(f.env.NODE_USE_ENV_PROXY, null);
    assert.equal((await f.api.status(settings)).restoreAvailable, false);
});
test('应用代理快照不完整时保留恢复记录，拒绝修改 Windows 设置', async t => {
    for (const corrupt of [
        saved => { delete saved.before.system.ProxyServer; },
        saved => { delete saved.before.env.HTTPS_PROXY; },
        saved => { delete saved.desired.env; },
        saved => { delete saved.desired.env.NO_PROXY; },
        saved => { saved.before.env.http_proxy = null; saved.desired.env.http_proxy = 'duplicate'; },
        saved => { saved.before.system.ProxyEnable.value = '1'; },
        saved => { saved.before.system.AutoConfigURL.exists = false; },
    ]) {
        const f = fixture(t);
        await f.api.apply(settings);
        const file = path.join(f.deps.stateDir, 'application-proxy.json');
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        corrupt(saved);
        const original = JSON.stringify(saved);
        fs.writeFileSync(file, original);
        const writes = f.writes;
        const status = await f.api.status(settings);
        assert.equal(status.managed, false);
        assert.equal(status.restoreAvailable, true);
        assert.equal(status.backupAvailable, false);
        await assert.rejects(f.api.apply(settings), /恢复快照缺失或不完整/);
        await assert.rejects(f.api.restore(), /恢复快照缺失或不完整/);
        assert.equal(f.writes, writes);
        assert.equal(fs.readFileSync(file, 'utf8'), original);
    }
});
test('Windows 为新程序生成的环境仍是旧值时，不报告成功并还原系统与用户变量', async t => {
    const f = fixture(t);
    f.deps.readLaunchEnv = async () => ({ HTTP_PROXY: 'http://127.0.0.1:17997' });
    const api = apps.create(f.deps);
    await assert.rejects(api.apply(settings), /新应用启动环境未更新/);
    assert.deepEqual(f.system, f.before.system);
    assert.equal(f.env.HTTP_PROXY, f.before.env.HTTP_PROXY);
    assert.equal((await api.status(settings)).managed, false);
    assert.equal((await api.status(settings)).restoreAvailable, false);
});
test('缺少环境变量读取结果时不把未知状态当作未设置', async t => {
    const f = fixture(t);
    const read = f.deps.readEnv;
    const api = apps.create({ ...f.deps, readEnv: async names => {
        const values = await read(names);
        delete values.HTTP_PROXY;
        return values;
    } });
    await assert.rejects(api.apply(settings), /未完整读取/);
    assert.equal(f.writes, 0);
    assert.equal(fs.existsSync(path.join(f.deps.stateDir, 'application-proxy.json')), false);
});
test('损坏的应用代理记录不会被当成首次接入', async t => {
    const f = fixture(t), file = path.join(f.deps.stateDir, 'application-proxy.json');
    for (const raw of ['{"applied":', 'null', '[]', '{"pending":"true"}', '{"applied":false}', '{"pending":false}']) {
        fs.writeFileSync(file, raw);
        await assert.rejects(f.api.apply(settings), /恢复记录损坏/);
        await assert.rejects(f.api.restore(), /恢复记录损坏/);
        assert.throws(() => f.api.recoveryStatus(), /恢复记录损坏/);
        assert.equal(fs.readFileSync(file, 'utf8'), raw);
    }
    assert.equal(f.writes, 0);
});
test('重复接入旧版快照时补记新变量原值，并保留已有变量的原值', async t => {
    const f = fixture(t);
    await f.api.apply(settings);
    const file = path.join(f.deps.stateDir, 'application-proxy.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete saved.before.env.GEMINI_PROXY;
    delete saved.desired.env.GEMINI_PROXY;
    fs.writeFileSync(file, JSON.stringify(saved));
    f.env.GEMINI_PROXY = 'http://other:9000';

    await f.api.apply(settings);
    assert.equal(f.env.GEMINI_PROXY, 'http://127.0.0.1:17998');
    assert.equal((await f.api.restore()).restored, true);
    assert.equal(f.env.GEMINI_PROXY, 'http://other:9000');
    assert.equal(f.env.HTTP_PROXY, f.before.env.HTTP_PROXY);
});
test('住宅守护启用时网页走分流、AI 环境走保护入口，忽略旧 NO_PROXY 中的海外域名', async t => {
    const f = fixture(t), s = { ...settings, aiGuard: { enabled: true, port: 19100 }, noProxy: ['chatgpt.com'] };
    await f.api.apply(s);
    assert.equal(f.system.ProxyServer.value, '127.0.0.1:17998'); assert.equal(f.env.HTTPS_PROXY, 'http://127.0.0.1:19100');
    assert.equal((await f.api.status(s)).systemProxy,'http://127.0.0.1:17998');
    assert.ok(!f.env.NO_PROXY.includes('chatgpt.com')); assert.ok(f.env.NO_PROXY.includes('100.64.0.0/10'));
});
test('部分变量写入失败时同时回退系统代理和环境；网络未就绪时完全不写', async t => {
    const f = fixture(t), original = f.deps.writeEnv; let first = true;
    f.deps.writeEnv = async patch => { await original(patch); if (first) { first = false; throw new Error('partial write'); } };
    const api = apps.create(f.deps);
    await assert.rejects(api.apply(settings), /partial write/);
    assert.deepEqual(f.system, f.before.system); assert.equal(f.env.HTTP_PROXY, f.before.env.HTTP_PROXY); assert.equal(f.env.HTTPS_PROXY, null);
    f.deps.healthy = async () => false; const count = f.writes;
    await assert.rejects(apps.create(f.deps).apply(settings), /未就绪/); assert.equal(f.writes, count);
});
test('还原时保留其它软件的新设置并逐项还原未改动变量；漂移不能冒充已接入', async t => {
    const f = fixture(t); await f.api.apply(settings);
    f.env.HTTPS_PROXY = 'http://other:9000'; f.system.ProxyServer.value = 'other:9000';
    assert.equal((await f.api.status(settings)).managed, false);
    await assert.rejects(f.api.apply(settings), /其它工具修改/);
    const result = await f.api.restore(); assert.equal(result.conflict, true);
    assert.equal(f.env.HTTPS_PROXY, 'http://other:9000'); assert.equal(f.env.HTTP_PROXY, f.before.env.HTTP_PROXY); assert.equal(f.system.ProxyServer.value, 'other:9000');
});
test('并发点击不会覆盖事务备份', async t => {
    const f = fixture(t); const first = f.api.apply(settings);
    await assert.rejects(f.api.apply(settings), /正在设置/); await first; await f.api.restore(); assert.deepEqual(f.system, f.before.system);
});
test('回滚未完成留下待恢复记录时，再次启用仍保留最初备份', async t => {
    const f = fixture(t), writeSystem = f.deps.writeSystem, writeEnv = f.deps.writeEnv;
    let systemCalls = 0, envCalls = 0;
    f.deps.writeSystem = async value => { if (++systemCalls > 1) throw new Error('rollback unavailable'); await writeSystem(value); };
    f.deps.writeEnv = async value => { if (++envCalls === 1) await writeEnv(value); throw new Error('environment unavailable'); };
    await assert.rejects(apps.create(f.deps).apply(settings), /部分设置未恢复/);
    f.deps.writeSystem = writeSystem; f.deps.writeEnv = writeEnv;
    const api = apps.create(f.deps); await api.apply(settings); await api.restore();
    assert.deepEqual(f.system, f.before.system); assert.equal(f.env.HTTP_PROXY, f.before.env.HTTP_PROXY);
});
for (const mode of ['system', 'application']) {
    test(mode + ' preserves explicit tailnet recovery bypass on apply, reapply and restore', async t => {
        const f = fixture(t), exception = '*.tail123abc.ts.net';
        f.system.ProxyOverride.value = 'localhost;'+exception+';chatgpt.com;*.TAIL123ABC.TS.NET';
        const before = structuredClone(f.system);
        const api = mode === 'system' ? windows.create(f.deps) : f.api;
        for (let i=0; i<2; i++) {
            if (mode === 'system') await api.applySystem(settings);
            else await api.apply(settings);
            const list = f.system.ProxyOverride.value.split(';');
            assert.equal(list.filter(item => item === exception).length,1);
            assert.ok(!list.includes('chatgpt.com'));
            if (mode === 'application') assert.equal((await api.status(settings)).managed,true);
        }
        if (mode === 'system') await api.restoreSystem();
        else await api.restore();
        assert.deepEqual(f.system,before);
    });
}
test('an exception added after takeover is never overwritten by stale backup',async t=>{
    const f=fixture(t);
    await f.api.apply(settings);
    f.system.ProxyOverride.value+=';*.tail123abc.ts.net';
    const result=await f.api.restore();
    assert.equal(result.conflict,true);
    assert.ok(f.system.ProxyOverride.value.includes('*.tail123abc.ts.net'));
});
