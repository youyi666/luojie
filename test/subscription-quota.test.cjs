'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { parseNodeQuota, subscriptionQuota, publicView, providerFile } = require('../src/subscriptions.cjs');
const now = Date.parse('2026-11-07T02:00:00Z');
const notices = [{ name: '套餐到期：2026-12-05' }, { name: '剩余流量：647 GB' }, { name: '美国4-2-备用' }];

test('节点额度摘要补充余额与日期，不反推已用、总量或精确到期时刻', () => {
    const q = subscriptionQuota({ id: 'no-cache' }, { proxies: notices }, now);
    assert.equal(q.remaining, 647 * 1024 ** 3);
    assert.equal(q.remainingText, '647 GB');
    assert.equal(q.expiresOn, '2026-12-05');
    assert.equal(q.daysLeft, 28);
    assert.equal(q.expired, false);
    for (const field of ['upload','download','used','total','expiresAt']) assert.equal(q[field], null);
    assert.deepEqual(q.sources, { remaining: 'node-name', expiry: 'node-name' });
});

test('节点提示支持零余额、小数、二进制单位与装饰符；没有明确标签时保持未知', () => {
    assert.equal(parseNodeQuota(['剩余流量：0 GB'], now).remaining, 0);
    const q = parseNodeQuota(['📊 剩余流量: 1.5 GiB', '到期时间: 2026/12/05'], now);
    assert.equal(q.remaining, 1.5 * 1024 ** 3);
    assert.equal(q.remainingText, '1.5 GiB');
    assert.equal(q.expiresOn, '2026-12-05');
    for (const label of ['美国 647 GB','剩余流量：无限','剩余流量：-1 GB','剩余流量：999999999999 TB','套餐到期：永久','套餐到期：2026-02-30']) {
        const missing = parseNodeQuota([label], now);
        assert.equal(missing.remaining, null); assert.equal(missing.expiresOn, null);
    }
});

test('冲突的节点提示不任意选择余额或日期；重复同值仍可识别', () => {
    const conflict = parseNodeQuota([...notices, '剩余流量：10 GB', '套餐到期：2026-12-06'], now);
    assert.equal(conflict.remaining, null); assert.equal(conflict.expiresOn, null);
    const duplicate = parseNodeQuota([...notices, ...notices], now);
    assert.equal(duplicate.remainingText, '647 GB'); assert.equal(duplicate.expiresOn, '2026-12-05');
});

test('仅日期的提示按上海日历判断，不因当天已过零点或浏览器时区而提前过期', () => {
    const label = ['套餐到期：2026-11-07'];
    assert.equal(parseNodeQuota(label, Date.parse('2026-11-07T15:59:59Z')).expired, false);
    assert.equal(parseNodeQuota(label, Date.parse('2026-11-07T15:59:59Z')).daysLeft, 0);
    assert.equal(parseNodeQuota(label, Date.parse('2026-11-07T16:00:00Z')).expired, true);
});

test('标准额度优先于节点提示；缺失日期可独立补充，空运行时信息保留已保存额度', () => {
    const item = { id: 'no-cache', userinfo: 'upload=10;download=20;total=100;expire=0' };
    const q = subscriptionQuota(item, { subscriptionInfo: { Upload: 5, Download: 5, Total: 200, Expire: 0 }, proxies: notices }, now);
    assert.equal(q.remaining, 190); assert.equal(q.remainingText, undefined);
    assert.equal(q.expiresOn, '2026-12-05');
    assert.deepEqual(q.sources, { remaining: 'running', expiry: 'node-name' });
    assert.equal(subscriptionQuota(item, { subscriptionInfo: { Upload: 0, Download: 0, Total: 0 }, proxies: notices }, now).remaining, 70);
    const expiry = Date.parse('2027-01-01T00:00:00Z') / 1000;
    const standard = subscriptionQuota(item, { subscriptionInfo: { Upload: 0, Download: 0, Total: 100, Expire: expiry }, proxies: notices }, now);
    assert.equal(standard.remaining, 100); assert.equal(standard.expiresAt, '2027-01-01T00:00:00.000Z');
    assert.equal(standard.expiresOn, undefined);
});

test('离线订阅视图可从本机 YAML 缓存读取摘要，仍掩码订阅令牌', () => {
    const item = { id: `quota-test-${process.pid}`, url: 'https://example.com/sub?token=private-token' };
    const file = providerFile(item.id);
    try {
        fs.mkdirSync(require('path').dirname(file), { recursive: true });
        fs.writeFileSync(file, 'proxies:\n  - {name: "剩余流量：647 GB", type: ss}\n  - {name: "套餐到期：2026-12-05", type: ss}\n');
        const view = publicView(item);
        assert.equal(view.quota.remainingText, '647 GB'); assert.equal(view.quota.expiresOn, '2026-12-05');
        assert.doesNotMatch(view.url, /private-token/);
        assert.equal(publicView(item, { provider: { proxies: [] } }).quota.remaining, null, '运行时明确没有摘要时不使用旧缓存');
    } finally { fs.rmSync(file, { force: true }); }
});
