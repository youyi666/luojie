'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { applySelections } = require('../src/residential-routing.cjs');
const tools = [{ id: 'openai', group: 'AI_OPENAI' }, { id: 'github', group: 'AI_GITHUB' }];
const settings = scope => ({ residential: { enabled: true, scope, node: 'home' },
    customProxies: [{ name: 'home', dialerProxy: 'fixed-airport' }] });
function client() {
    const calls = [];
    return { calls, proxies: async () => ({ proxies: { PROJECT_PROXY: { all: ['ordinary-airport', 'fixed-airport'], now: 'ordinary-airport' },
        ADP_RESIDENTIAL_FRONT: { type:'Selector', all:['REJECT','fixed-airport'], now:'fixed-airport' },
        'fixed-airport':{type:'Http'} } }),
        select: async (...args) => calls.push(args) };
}
test('保存 AI 住宅出口保留普通 MAIN 原选择，不把 MAIN 改成住宅前置', async () => {
    const c = client();
    await applySelections(settings('ai'), { PROJECT_PROXY: { now: 'ordinary-airport' } }, c, tools);
    assert.deepEqual(c.calls, [['PROJECT_PROXY','ordinary-airport'], ['AI_OPENAI','ADP_AI_GUARDED_ENTRY'],
        ['AI_GITHUB','PROJECT_PROXY'], ['AI_EXIT_PIN','home']]);
});
test('普通旧节点消失时，不擅自改选住宅前置；全住宅模式仍选择住宅节点', async () => {
    const c = client();
    await applySelections(settings('ai'), { PROJECT_PROXY: { now: 'missing' } }, c, tools);
    assert.ok(!c.calls.some(([group]) => group === 'PROJECT_PROXY'));
    c.calls.length = 0;
    await applySelections(settings('all'), {}, c, tools);
    assert.deepEqual(c.calls, [['PROJECT_PROXY','home'], ['AI_OPENAI','home'],
        ['AI_GITHUB','home'], ['AI_EXIT_PIN','home']]);
});
