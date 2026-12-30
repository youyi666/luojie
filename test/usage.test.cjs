'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { usageDashboard, readSnapshots } = require('../src/usage.cjs');

function fixture(t, snapshots) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adp-dashboard-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [file, data] of Object.entries(snapshots)) fs.writeFileSync(path.join(dir, file), JSON.stringify(data));
    return { usageSnapshotDir: dir };
}

test('统计区间跨月、按工具和主机汇总一致，保留缓存及请求/会话口径', t => {
    const settings = fixture(t, {
        'A.json': { host: 'A', generated_at: '2026-10-03T12:00:00Z', claude_cli: { daily: {
            '2026-10-03': { input_tokens: '10', output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40, cost_cny: '1.25', requests: 3 },
            '2026-09-29': { input_tokens: 50, cost_cny: 0.5, requests: 1 },
            '2026-09-26': { input_tokens: 9000, cost_cny: 9 },
        } }, codex_cli: { daily: { '2026-10-03': { total_tokens: 1000, sessions: 2, cost_cny: 2 } } } },
        'B.json': { host: 'B', claude_cli: { daily: { '2026-10-03': { input_tokens: 5, cost_cny: 0.25, requests: 1 } } },
            gpt_relay: { daily: { '2026-10-02': { total_tokens: 200, cost_cny: 0.5, requests: 4 } } },
            codex_cli: { available: false, daily: { '2026-10-03': { total_tokens: 99999 } } } },
    });
    const result = usageDashboard(settings, { days: 7, end: '2026-10-03' });
    assert.equal(result.start, '2026-09-27');
    assert.equal(result.daily.length, 7);
    assert.deepEqual(result.totals, { tokens: 1355, costCny: 4.5, requests: 11 });
    for (const group of [result.byHost, result.byTool, result.bySource]) {
        for (const key of ['tokens', 'requests', 'costCny']) assert.equal(group.reduce((n, row) => n + row[key], 0), result.totals[key]);
    }
    assert.equal(result.daily[0].hasData, false);
    assert.equal(result.byHost[1].stale, true);
    assert.equal(result.untracked.length, 2);
});

test('最新日忽略不可用来源、非法日期和未来日期，零记录与缺失区分', t => {
    const settings = fixture(t, { 'A.json': { host: 'A', claude_cli: { daily: {
        '2026-10-03': { input_tokens: 0, requests: 0, sessions: 12 }, '2099-01-01': { input_tokens: 500 }, 'bad': {}, '2026-02-31': {},
    } }, gpt_relay: { available: false, daily: { '2026-10-04': { total_tokens: 200 } } } } });
    const result = usageDashboard(settings);
    assert.equal(result.end, '2026-10-03');
    assert.equal(result.available, true);
    assert.equal(result.daily.at(-1).hasData, true);
    assert.equal(result.daily.at(-2).hasData, false);
    assert.equal(result.totals.requests, 0);
    assert.equal(result.totals.tokens, 0);
});

test('重复主机仅选最新快照，空文件和坏文件跳过；无目录返回空态', t => {
    const settings = fixture(t, {
        'old.json': { host: 'A', generated_at: '2026-10-01T00:00:00Z', codex_cli: { daily: { '2026-10-01': { total_tokens: 999 } } } },
        'new.json': { host: 'A', generated_at: '2026-10-02T00:00:00Z', codex_cli: { daily: { '2026-10-02': { total_tokens: 12, cost_cny: -1 } } } },
        'empty.json': null,
    });
    fs.writeFileSync(path.join(settings.usageSnapshotDir, 'broken.json'), '{oops');
    assert.equal(readSnapshots(settings.usageSnapshotDir).length, 1);
    assert.equal(usageDashboard(settings).totals.tokens, 12);
    assert.equal(usageDashboard(settings).totals.costCny, 0);
    const empty = usageDashboard({ usageSnapshotDir: path.join(settings.usageSnapshotDir, 'missing') });
    assert.equal(empty.available, false);
    assert.equal(empty.byHost.length, 0);
    assert.ok(empty.daily.every(d => !d.hasData));
});

test('拒绝无效周期和结束日期', () => {
    const settings = { usageSnapshotDir: '' };
    for (const days of [0, -7, 999999, 'oops']) assert.throws(() => usageDashboard(settings, { days }), /周期/);
    for (const end of ['2026-02-31', '2099-01-01', '2026-1-1', '<script>']) assert.throws(() => usageDashboard(settings, { end }), /日期/);
});
