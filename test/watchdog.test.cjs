'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { createWatchdog, recoverSelections, recoveryState } = require('../src/watchdog.cjs');
let nextPort = 32000;
function fixture(options = {}) {
    const settings = { controllerPort: nextPort++, mixedPort: nextPort++, watchdogCooldownSec: 300,
        residential: { enabled: true, node: 'home', expectedIp: '8.8.8.8' },
        customProxies: [{ name: 'home', dialerProxy: 'US-fixed' }],
        aiGuard: { enabled: true, node: 'home', expectedIp: '8.8.8.8' } };
    const all = { ADP_RESIDENTIAL_FRONT: { type: 'Selector', now: 'REJECT', all: ['REJECT', 'US-fixed'] },
        'US-fixed': { type: 'Vless' }, AI_EXIT_PIN: { type: 'Selector', now: 'REJECT', all: ['REJECT', 'home'] },
        home: { type: 'Http' } };
    const calls = [], logs = [], delays = [];
    let clock = 0, healthy = false, intent = 'running';
    const client = { call: async (method, path, body, timeout) => {
        assert.ok(timeout > 0 && timeout <= 3000);
        if (method === 'GET') return { proxies: structuredClone(all) };
        const group = decodeURIComponent(path.slice('/proxies/'.length));
        calls.push(['select', group, body.name]); all[group].now = body.name;
    } };
    const deps = { healthy: async () => healthy, getIntent: () => ({ intent }),
        configExists: () => true, build: async () => calls.push(['build']),
        start: async () => { calls.push(['start']); healthy = true; return { action: 'restarted', pid: 42, notes: [] }; },
        ownedProcess: () => ({ pid: 42 }), controller: () => client,
        now: () => clock, sleep: async ms => { delays.push(ms); clock += ms; },
        log: message => logs.push(message), checkEnvDrift: () => {}, ...options };
    return { settings, all, calls, logs, delays, deps, client,
        setHealthy: value => { healthy = value; }, setIntent: value => { intent = value; } };
}

test('owned restart restores only configured front and residential pin inside a scoped epoch', async () => {
    const f = fixture(), observed = [];
    f.deps.onRecoveryStart = async () => { observed.push(recoveryState(f.settings)); assert.equal(f.calls.length, 0); };
    const watchdog = createWatchdog(() => f.settings, f.deps);
    assert.deepEqual(recoveryState(f.settings), { active: false, generation: 0 });
    await watchdog.tick();
    assert.deepEqual(f.calls, [['start'], ['select', 'ADP_RESIDENTIAL_FRONT', 'US-fixed'], ['select', 'AI_EXIT_PIN', 'home']]);
    assert.deepEqual(observed, [{ active: true, generation: 1 }]);
    assert.deepEqual(recoveryState(f.settings), { active: false, generation: 2 });
    assert.deepEqual(recoveryState({ ...f.settings, mixedPort: 1 }), { active: false, generation: 0 });
    assert.match(watchdog.status().lastAction, /自愈成功/);
    assert.equal(watchdog.status().lastHealthy, true);
});

test('healthy polling never overrides an intentional REJECT or changes generations', async () => {
    const f = fixture(); f.setHealthy(true);
    f.deps.onRecoveryStart = async () => { throw new Error('must not run'); };
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick(); await watchdog.tick();
    assert.deepEqual(f.calls, []);
    assert.equal(f.all.ADP_RESIDENTIAL_FRONT.now, 'REJECT');
    assert.deepEqual(recoveryState(f.settings), { active: false, generation: 0 });
});

test('start reused after a health-check race does not select a healthy core group', async () => {
    const f = fixture();
    f.deps.start = async () => { f.calls.push(['start']); f.setHealthy(true); return { action: 'reused', pid: 42, notes: [] }; };
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick();
    assert.deepEqual(f.calls, [['start']]);
    assert.equal(f.all.AI_EXIT_PIN.now, 'REJECT');
    assert.deepEqual(recoveryState(f.settings), { active: false, generation: 2 });
});

test('user stopped intent is preserved without starting, rebuilding or opening an epoch', async () => {
    const f = fixture(); f.setIntent('stopped'); f.deps.configExists = () => false;
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick();
    assert.deepEqual(f.calls, []);
    assert.equal(watchdog.status().lastHealthy, 'stopped');
    assert.deepEqual(recoveryState(f.settings), { active: false, generation: 0 });
});

test('group loading waits are bounded and do not select before leaves are present', async () => {
    const f = fixture(), actualCall = f.client.call; let reads = 0;
    f.client.call = async (...args) => {
        if (args[0] === 'GET' && ++reads <= 2) return { proxies: {} };
        return actualCall(...args);
    };
    await createWatchdog(() => f.settings, f.deps).tick();
    assert.deepEqual(f.delays, [200, 200]);
    assert.equal(f.all.ADP_RESIDENTIAL_FRONT.now, 'US-fixed');
    assert.equal(f.all.AI_EXIT_PIN.now, 'home');
});

test('malformed fixed front is not repaired and activation failure is not success', async () => {
    const f = fixture(); f.all.ADP_RESIDENTIAL_FRONT.all.push('unexpected');
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick(); await watchdog.tick();
    assert.deepEqual(f.calls, [['start']]);
    assert.match(watchdog.status().lastAction, /自愈失败/);
    assert.equal(f.all.ADP_RESIDENTIAL_FRONT.now, 'REJECT');
    assert.deepEqual(recoveryState(f.settings), { active: false, generation: 2 });
});

test('unexpected residential pin members prevent even the front selection', async () => {
    const f = fixture(); f.all.AI_EXIT_PIN.all = ['REJECT', 'other'];
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick();
    assert.deepEqual(f.calls, [['start']]);
    assert.match(watchdog.status().lastAction, /自愈失败.*成员异常/);
});

test('a residential pin pointing to a group or changed identity cannot be restored', async () => {
    for (const change of [f => { f.all.home = { type: 'Selector', all: ['other'], now: 'other' }; },
        f => { f.settings.aiGuard.expectedIp = '1.1.1.1'; }]) {
        const f = fixture(); change(f);
        const watchdog = createWatchdog(() => f.settings, f.deps);
        await watchdog.tick();
        assert.deepEqual(f.calls, [['start']]);
        assert.match(watchdog.status().lastAction, /自愈失败.*成员异常/);
    }
});

test('post-selection verification refuses a pin whose members changed during activation', async () => {
    const f = fixture(), actualCall = f.client.call;
    f.client.call = async (...args) => {
        const result = await actualCall(...args);
        if (args[0] === 'PUT' && args[1] === '/proxies/AI_EXIT_PIN') f.all.AI_EXIT_PIN.all.push('unexpected');
        return result;
    };
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick();
    assert.match(watchdog.status().lastAction, /自愈失败.*已改变/);
    assert.equal(recoveryState(f.settings).active, false);
});

test('missing groups exhaust the total recovery budget and always close the epoch', async () => {
    const f = fixture({ recoveryTimeoutMs: 500, recoveryPollMs: 200 });
    f.client.call = async () => ({ proxies: {} });
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick();
    assert.deepEqual(f.delays, [200, 200, 100]);
    assert.deepEqual(f.calls, [['start']]);
    assert.match(watchdog.status().lastAction, /自愈失败.*超时/);
    assert.equal(recoveryState(f.settings).active, false);
});

test('the polling cap also terminates when an injected clock does not advance', async () => {
    const f = fixture({ recoveryTimeoutMs: 20, recoveryPollMs: 10, sleep: async () => {} });
    f.client.call = async () => ({ proxies: {} });
    await assert.rejects(recoverSelections(f.settings, f.deps), /未就绪/);
    assert.deepEqual(f.calls, []);
});

test('unconfirmed owned PID cannot activate either route', async () => {
    const f = fixture({ ownedProcess: () => ({ pid: 99 }) });
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick();
    assert.deepEqual(f.calls, [['start']]);
    assert.match(watchdog.status().lastAction, /进程身份/);
    assert.equal(recoveryState(f.settings).active, false);
});

test('a failed gate-cut callback prevents start and releases the recovery epoch', async () => {
    const f = fixture({ onRecoveryStart: async () => { throw new Error('cut failed'); } });
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick();
    assert.deepEqual(f.calls, []);
    assert.match(watchdog.status().lastAction, /自愈失败.*cut failed/);
    assert.equal(recoveryState(f.settings).active, false);
});

test('stop during group loading cancels before any selector mutation', async () => {
    const f = fixture();
    f.client.call = async () => ({ proxies: {} });
    f.deps.sleep = async () => f.setIntent('stopped');
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick();
    assert.deepEqual(f.calls, [['start']]);
    assert.match(watchdog.status().lastAction, /自愈失败.*取消/);
    assert.equal(recoveryState(f.settings).active, false);
});

test('configuration changes while groups load cancel the stale restoration', async () => {
    const f = fixture(); let reads = 0;
    const actualCall = f.client.call;
    f.client.call = async (...args) => ++reads === 1 ? { proxies: {} } : actualCall(...args);
    f.deps.sleep = async () => { f.settings.customProxies[0].dialerProxy = 'US-new-choice'; };
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick();
    assert.deepEqual(f.calls, [['start']]);
    assert.match(watchdog.status().lastAction, /自愈失败.*取消/);
    assert.equal(recoveryState(f.settings).active, false);
});

test('overlapping ticks do not create a second owned restart or recovery epoch', async () => {
    const f = fixture(); let finish;
    f.deps.start = async () => {
        f.calls.push(['start']); await new Promise(resolve => { finish = resolve; });
        f.setHealthy(true); return { action: 'started', pid: 42, notes: [] };
    };
    const watchdog = createWatchdog(() => f.settings, f.deps), first = watchdog.tick();
    while (!finish) await Promise.resolve();
    assert.equal(recoveryState(f.settings).active, true);
    await watchdog.tick(); assert.deepEqual(f.calls, [['start']]);
    finish(); await first;
    assert.equal(recoveryState(f.settings).generation, 2);
});

test('AI_FRONT_POOL 自动前置模式与空 expectedIp 在内核重启后仍正确恢复 AI_EXIT_PIN', async () => {
    const f = fixture();
    f.settings.residential.expectedIp = '';
    f.settings.aiGuard.expectedIp = '';
    f.settings.customProxies[0].dialerProxy = 'AI_FRONT_POOL';
    delete f.all.ADP_RESIDENTIAL_FRONT;
    f.all.AI_FRONT_POOL = { type: 'URLTest', now: 'US-fixed', all: ['US-fixed'] };
    const watchdog = createWatchdog(() => f.settings, f.deps);
    await watchdog.tick();
    assert.deepEqual(f.calls, [['start'], ['select', 'AI_EXIT_PIN', 'home']]);
    assert.equal(f.all.AI_EXIT_PIN.now, 'home');
    assert.match(watchdog.status().lastAction, /自愈成功/);
});

test('forceRestart 执行内核级热重启与 TUN 核验，且受冷却时间保护不产生重启死循环', async t => {
    let clock = 100000, stops = 0, adapterVerified = 0;
    const fs = require('node:fs'), path = require('node:path');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'adp-wd-'));
    t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
    const file = path.join(dir,'config.yaml');
    const f = fixture({
        now: () => clock,
        configPath: file,
        build: async ({configPath}) => fs.writeFileSync(configPath, 'new'),
        validate: async () => ({ok:true}),
        stop: async () => { assert.equal(fs.readFileSync(file,'utf8'),'new'); stops++; },
        verifyAdapter: async () => { adapterVerified++; },
    });
    f.settings.fullComputer = true;
    f.setHealthy(true);
    const watchdog = createWatchdog(() => f.settings, f.deps);
    const first = await watchdog.forceRestart('连续 3 次全线超时');
    assert.equal(first.restarted, true);
    assert.equal(stops, 1);
    assert.equal(adapterVerified, 1);
    assert.equal(f.all.AI_EXIT_PIN.now, 'home');

    const throttled = await watchdog.forceRestart('冷却期内重复触发');
    assert.equal(throttled.restarted, false);
    assert.equal(throttled.skipped, 'cooldown');
    assert.equal(stops, 1);

    clock += 95000;
    const second = await watchdog.forceRestart('冷却结束后再次触发');
    assert.equal(second.restarted, true);
    assert.equal(stops, 2);
});
