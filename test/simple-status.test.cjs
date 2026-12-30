'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    redactSensitive,
    createHealingTracker,
    buildSimpleStatus,
    buildAiHelpReport,
} = require('../src/simple-status.cjs');

test('极简状态：无订阅时明确提示去更换或添加订阅', () => {
    const st = buildSimpleStatus({
        mihomo: { running: false, healthy: false },
        computer: { enabled: false, busy: false },
        subscriptions: [],
    });
    assert.equal(st.state, 'attention');
    assert.equal(st.nextAction.kind, 'subscriptions');
});

test('极简状态：全机正常运行时显示绿灯且提示无需操作', () => {
    const st = buildSimpleStatus({
        mihomo: { running: true, healthy: true, mixedPort: 17998 },
        computer: { enabled: true, busy: false },
        guard: { enabled: false },
        subscriptions: [{ id: '1', enabled: true }],
    });
    assert.equal(st.state, 'ok');
    assert.equal(st.badge, '已接管');
    assert.match(st.explanation, /尚无近期网站检测结果/);
    assert.equal(st.nextAction.kind, 'toggle_off');
});

test('极简状态：自动修复期间显示黄灯和实时步骤进度', () => {
    const tracker = createHealingTracker();
    tracker.start('auto', ['检查代理程序', '切换备用线路', '验证恢复']);
    tracker.advance(1, '正在测试备用线路…');
    const st = buildSimpleStatus({
        mihomo: { running: true, healthy: false },
        computer: { enabled: true, busy: false },
        subscriptions: [{ id: '1', enabled: true }],
        healing: tracker.snapshot(),
    });
    assert.equal(st.state, 'healing');
    assert.equal(st.nextAction.kind, 'wait');
    assert.equal(st.healing.steps[0].status, 'done');
    assert.equal(st.healing.steps[1].status, 'running');
    assert.equal(st.healing.steps[2].status, 'pending');

    tracker.finish(true, '已自动修好');
    const after = tracker.snapshot();
    assert.equal(after.active, false);
    assert.equal(after.outcome, 'ok');
    assert.equal(after.recentEvents[0].level, 'ok');
});

test('一键求助 AI 诊断报告自动隐藏敏感链接、密码与 token', () => {
    const simpleStatus = buildSimpleStatus({
        mihomo: { running: false, healthy: false, mixedPort: 17998 },
        computer: { enabled: true, busy: false },
        subscriptions: [{ id: '1', enabled: true }],
    });
    const report = buildAiHelpReport({
        simpleStatus,
        systemProxy: { enabled: true, server: '127.0.0.1:17997' },
        watchdogTail: 'fetch https://sub.secret-airport.example/api?token=abc12345 failed password=mysecret',
        mihomo: { running: false, healthy: false },
        guard: { enabled: false },
    });
    assert.match(report.text, /一键求助诊断报告/);
    assert.doesNotMatch(report.text, /abc12345/);
    assert.doesNotMatch(report.text, /mysecret/);
    assert.doesNotMatch(report.text, /secret-airport\.example/);
    assert.match(report.text, /127\.0\.0\.1:17997/);
});

test('redactSensitive 保留本机地址并脱敏外链与凭据', () => {
    const out = redactSensitive('local http://127.0.0.1:19099/api remote https://a.b/c?token=xyz');
    assert.match(out, /http:\/\/127\.0\.0\.1:19099\/api/);
    assert.doesNotMatch(out, /xyz/);
    assert.match(out, /\[已隐藏链接\]/);
});

const daily = {
    mihomo: { running: true, healthy: true, mixedPort: 18555 },
    subscriptions: [{enabled:true}], computer: {active:false},
    systemProxy: {enable:1, server:'127.0.0.1:18555'}
};
test('日常模式识别实际配置端口，并且不引导用户开启全机接管', () => {
    for (const server of ['127.0.0.1:18555','http://localhost:18555/','[::1]:18555']) {
        const v=buildSimpleStatus({...daily, systemProxy:{enabled:true, server}});
        assert.equal(v.state,'ok'); assert.equal(v.quickMeta.systemSelected,true);
        assert.equal(v.quickMeta.fullComputer,false); assert.equal(v.nextAction.kind,'check_sites');
    }
});
test('其它主机、端口前缀、禁用和读取失败都不算已接入', () => {
    for(const systemProxy of [{enable:1,server:'example.org:18555'},{enable:1,server:'127.0.0.1:185550'},{...daily.systemProxy,enable:0},null]){
        const v=buildSimpleStatus({...daily,systemProxy});
        assert.equal(v.quickMeta.systemSelected,false);assert.notEqual(v.state,'ok');
    }
    assert.equal(buildSimpleStatus({...daily,systemProxy:null}).nextAction.kind,'refresh');
});
test('系统代理模式保留故障、网站限制、独立出口和恢复提示', () => {
    assert.equal(buildSimpleStatus({...daily,mihomo:{...daily.mihomo,healthy:false}}).state,'attention');
    assert.equal(buildSimpleStatus({...daily,sites:[{check:{at:new Date().toISOString(),proxy:{state:'restricted'}}}]}).nextAction.kind,'diagnose');
    assert.equal(buildSimpleStatus({...daily,guard:{enabled:true,allowed:false,manualPaused:true}}).nextAction.kind,'guard');
    assert.equal(buildSimpleStatus({...daily,computer:{restoreAvailable:true}}).nextAction.kind,'toggle_off');
    assert.equal(buildSimpleStatus({...daily,healing:{active:true}}).state,'healing');
});
