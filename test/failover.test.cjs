'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFailoverMonitor } = require('../src/failover.cjs');

function makeFixture({ probes, allProxies, linePolicies } = {}) {
    let idx = 0, clock = 1000000;
    const events = [], notices = [], flushed = [], selected = [], delayed = [];
    let resetCalled = 0, refreshCalled = 0, coreDownCalled = 0;
    const settings = {
        mixedPort: 17998,
        controllerPort: 19098,
        connectivityCheckIntervalSec: 15,
        linePolicies: linePolicies || {},
        notifications: { ntfy: { enabled: true, topic: 'test-topic', cooldownSec: 300, notifyOnSwitch: true } },
    };
    const all = allProxies || {
        PROJECT_PROXY: { type: 'Selector', now: 'PROJECT_SMART_AUTO', all: ['PROJECT_SMART_AUTO', 'PROJECT_USEU_AUTO', 'PROJECT_JP_AUTO', 'US-backup', 'JP-backup', 'HK-fast'] },
        PROJECT_SMART_AUTO: { type: 'Fallback', now: 'PROJECT_USEU_AUTO', all: ['PROJECT_USEU_AUTO', 'PROJECT_JP_AUTO'] },
        PROJECT_USEU_AUTO: { type: 'URLTest', now: 'US-dead', all: ['US-dead', 'US-backup'] },
        PROJECT_JP_AUTO: { type: 'URLTest', now: 'JP-backup', all: ['JP-backup'] },
        'US-dead': { type: 'Vmess' },
        'US-backup': { type: 'Vmess' },
        'JP-backup': { type: 'Vmess' },
        'HK-fast': { type: 'Vless' },
    };
    const client = {
        proxies: async () => ({ proxies: all }),
        providers: async () => ({ providers: { sub_a: { proxies: [{ name: 'US-dead' }, { name: 'US-backup' }, { name: 'JP-backup' }, { name: 'HK-fast' }] } } }),
        groupDelay: async (g, url, timeout, expected) => {
            delayed.push({ g, url, timeout, expected });
            return { 'US-dead': 0, 'US-backup': 150, 'JP-backup': 80, 'HK-fast': 12 };
        },
        select: async (group, name) => {
            selected.push([group, name]);
            all[group].now = name;
        },
        flushConnections: async opts => { flushed.push(opts); return { closed: 2 }; },
    };
    const monitor = createFailoverMonitor(() => settings, {
        now: () => clock,
        sleep: async () => { clock += 2000; },
        confirmDelayMs: 10,
        hostname: 'TEST-PC',
        getIntent: () => ({ intent: 'running' }),
        healthy: async () => true,
        controller: () => client,
        probe: async () => {
            const val = probes[Math.min(idx++, probes.length - 1)];
            if (val instanceof Error) throw val;
            return val;
        },
        notify: async (_s, payload) => { notices.push(payload); return { ok: true, status: 200 }; },
        log: msg => events.push(msg),
        onCoreDown: async () => { coreDownCalled++; },
        resetToAuto: async () => { resetCalled++; settings.linePolicies = {}; all.PROJECT_PROXY.now = 'PROJECT_SMART_AUTO'; },
        refreshSubscriptionsDirect: async () => { refreshCalled++; },
    });
    return {
        monitor, settings, all, events, notices, flushed, selected, delayed,
        advanceClock: ms => { clock += ms; },
        counters: () => ({ resetCalled, refreshCalled, coreDownCalled }),
    };
}

test('瞬时单次失败但二次复测成功时不切线不报警', async () => {
    const f = makeFixture({
        probes: [
            { status: 502, ms: 100 }, { status: 502, ms: 100 }, // first attempt fails both URLs
            { status: 204, ms: 90 }, // confirm retry passes
        ],
    });
    const res = await f.monitor.tick();
    assert.equal(res.ok, true);
    assert.equal(res.action, 'transient-ok');
    assert.equal(f.selected.length, 0);
    assert.equal(f.notices.length, 0);
});

test('确认断线后立即催熟自动池、清理旧连接、隔离坏节点并推送切线通知', async () => {
    const f = makeFixture({
        probes: [
            { status: 0 }, { status: 0 }, // initial fail
            { status: 0 }, { status: 0 }, // confirm fail
            { status: 204, ms: 130 },     // succeeds after groupDelay + flush!
        ],
    });
    f.all.PROJECT_USEU_AUTO.now = 'US-backup';
    const res = await f.monitor.tick();
    assert.equal(res.ok, true);
    assert.equal(res.action, 'switched');
    assert.equal(res.ms, 130);
    assert.ok(f.delayed.some(d => d.g === 'PROJECT_SMART_AUTO' && d.expected === '204'));
    assert.ok(f.flushed.length >= 1);
    assert.equal(f.monitor.status().quarantinedCount, 1);
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0].title, /已自动切换线路/);
});

test('固定单节点断线后自动重置为自动优选并切换恢复', async () => {
    const f = makeFixture({
        linePolicies: { default: { mode: 'manual', name: 'US-dead' } },
        probes: [
            { status: 0 }, { status: 0 },
            { status: 0 }, { status: 0 },
            { status: 0 }, { status: 0 }, // still dead after groupDelay
            { status: 204, ms: 110 },     // ok after resetToAuto
        ],
    });
    const res = await f.monitor.tick();
    assert.equal(res.ok, true);
    assert.equal(res.action, 'switched');
    assert.equal(f.counters().resetCalled, 1);
    assert.equal(f.settings.linePolicies.default, undefined);
});

test('全部线路失效时推送高优先级 ntfy 掉线告警并受冷却防刷屏，恢复时推送恢复通知', async () => {
    const f = makeFixture({
        probes: [{ status: 0 }],
    });
    const r1 = await f.monitor.tick();
    assert.equal(r1.ok, false);
    assert.equal(r1.action, 'outage');
    assert.equal(f.notices.length, 1);
    assert.equal(f.notices[0].priority, 'high');
    assert.match(f.notices[0].title, /掉线告警/);

    // 冷却时间内再次失败不重复推告警
    f.advanceClock(30000);
    const r2 = await f.monitor.tick();
    assert.equal(r2.ok, false);
    assert.equal(f.notices.length, 1);

    // 冷却过后再次失败会再次推告警
    f.advanceClock(300000);
    const r3 = await f.monitor.tick();
    assert.equal(r3.ok, false);
    assert.equal(f.notices.length, 2);

    // 恢复连通推送恢复通知
    let fail = true;
    const f3 = makeFixture({ probes: [{ status: 0 }] });
    const inst = createFailoverMonitor(() => f3.settings, {
        confirmDelayMs: 0,
        hostname: 'TEST-PC',
        getIntent: () => ({ intent: 'running' }),
        healthy: async () => true,
        controller: () => ({
            proxies: async () => ({ proxies: f3.all }),
            providers: async () => ({ providers: {} }),
            groupDelay: async () => ({}),
            flushConnections: async () => ({ closed: 0 }),
            select: async () => {},
        }),
        probe: async () => fail ? { status: 0 } : { status: 204, ms: 85 },
        notify: async (_s, payload) => { f3.notices.push(payload); return { ok: true }; },
    });
    await inst.tick({ manual: true });
    assert.equal(f3.notices.length, 1);
    fail = false;
    const rec = await inst.tick({ manual: true });
    assert.equal(rec.ok, true);
    assert.equal(f3.notices.length, 2);
    assert.match(f3.notices[1].title, /已恢复/);
});
