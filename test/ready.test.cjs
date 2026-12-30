'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { smokePassed, smokeUntilReady, SMOKE_RETRY } = require('../src/ready.cjs');

function result(okGoogle, okGithub, okBaidu = true) {
    return {
        results: [
            { url: 'https://www.google.com/generate_204', ok: okGoogle },
            { url: 'https://api.github.com/', ok: okGithub },
            { url: 'https://www.baidu.com/', ok: okBaidu },
        ],
    };
}

test('日常冒烟判定仍要求 google 可达，且关键站点过半通过', () => {
    assert.equal(smokePassed(result(true, true)), true);
    assert.equal(smokePassed(result(true, false)), true);
    assert.equal(smokePassed(result(false, true)), false);
    assert.equal(smokePassed(result(false, false)), false);
    assert.equal(smokePassed({ results: [] }), false);
});

test('配置热加载后冒烟失败会有限重试，随后成功则通过', async () => {
    const delays = [];
    let n = 0;
    const smoke = async () => {
        n += 1;
        return result(n === 3, n === 3);
    };
    const out = await smokeUntilReady({}, {}, {
        smoke, sleep: async ms => delays.push(ms), now: () => 0,
    });
    assert.equal(out.ok, true);
    assert.equal(out.attempts, 3);
    assert.deepEqual(delays, [1000, 2000]);
});

test('三次冒烟均失败才返回 ok=false，不会假装成功', async () => {
    let n = 0;
    const out = await smokeUntilReady({}, {}, {
        smoke: async () => { n += 1; return result(false, false, false); },
        sleep: async () => {}, now: () => 0,
    });
    assert.equal(out.ok, false);
    assert.equal(out.attempts, 3);
    assert.equal(n, 3);
});

test('重试总时长超过上限时提前停止，不再追加探测', async () => {
    let n = 0, clock = 0;
    const out = await smokeUntilReady({}, {}, {
        smoke: async () => { n += 1; return result(false, true); },
        sleep: async ms => { clock += ms; },
        now: () => clock,
        delaysMs: [2000, 2000],
        budgetMs: 1500,
        attempts: 3,
    });
    assert.equal(out.ok, false);
    assert.equal(n, 1);
    assert.equal(out.attempts, 1);
    assert.equal(SMOKE_RETRY.attempts, 3);
    assert.equal(SMOKE_RETRY.budgetMs, 15000);
});

test('每轮冒烟只使用剩余预算，到期后不再发起探测或接受结果', async () => {
    let clock = 0;
    const timeouts = [];
    const out = await smokeUntilReady({}, {}, {
        smoke: async (_settings, options) => {
            timeouts.push(options.timeoutMs);
            clock += options.timeoutMs;
            return result(false, true);
        },
        sleep: async ms => { clock += ms; }, now: () => clock,
    });
    assert.deepEqual(timeouts, [12000, 2000]);
    assert.equal(clock, 15000);
    assert.equal(out.ok, false);
    const late = await smokeUntilReady({}, {}, {
        smoke: async () => { clock += 15001; return result(true, true); },
        now: () => clock,
    });
    assert.equal(late.ok, false);
});
