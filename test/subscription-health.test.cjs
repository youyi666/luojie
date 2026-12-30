'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const health = require('../ui/subscription-health.js');

const plan = (quota, extra) => ({ enabled: true, quota, ...extra });

test('停用、未加载、资料缺失和不同来源的流量信息不触发误报', () => {
    assert.deepEqual(health([
        plan({expired:true,remaining:0}, {enabled:false,lastError:'failed'}),
        plan(null, {loaded:false,count:0}),
        plan({daysLeft:null,remaining:null,total:100}),
        plan({daysLeft:8,remaining:11,total:100}),
        plan({remaining:1,total:100,sources:{remaining:'node-name'}}),
    ]), []);
});

test('按订阅合并多个提醒，优先当前订阅，其次为紧急、更新失败和临期', () => {
    const alerts = health([
        plan({daysLeft:0}),
        plan({}, {lastError:'download error'}),
        plan({expired:true,daysLeft:0,remaining:0}),
        plan({}, {loaded:true,count:0}),
        plan({daysLeft:7,total:100,remaining:10}, {inUse:true}),
    ]);
    assert.deepEqual(alerts.map(a=>a.reasons), [
        ['7 天内到期','剩余流量不超过 10%'], ['已到期','流量已用完'],
        ['未加载到节点'], ['上次更新失败'], ['今日到期'],
    ]);
    assert.deepEqual(alerts.map(a=>a.urgent), [false,true,true,false,false]);
});

test('更新失败不暴露原始错误，恢复后清除提醒', () => {
    const p = plan({}, {lastError:'private details'});
    const [alert] = health([p]);
    assert.doesNotMatch(alert.reasons.join() + alert.advice, /private/);
    p.lastError = null;
    assert.deepEqual(health([p]), []);
});
