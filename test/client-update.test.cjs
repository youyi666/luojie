'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, status, checkNow, applyNow, compareSemver, schedule } = require('../src/client-update.cjs');

function mkRoot(t, json, { withCachedManifest = false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luojie-cu-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    if (json !== undefined) {
        fs.writeFileSync(path.join(dir, 'client-update.json'), typeof json === 'string' ? json : JSON.stringify(json));
    }
    if (withCachedManifest) {
        fs.mkdirSync(path.join(dir, 'download'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'download', 'luojie-win-x64.json'), '{}');
    }
    return dir;
}

test('非安装版返回手动更新提示', () => {
    const info = describe(null);
    assert.equal(info.automatic, false);
    assert.equal(info.status, '手动更新');
});

test('失败状态带可读原因时展示原因并过滤控制字符', t => {
    const dir = mkRoot(t, {
        state: 'failed',
        latest: '',
        detail: '无法获取私有发布：GitHub CLI 未登录\r\n请重新登录 gh',
    });
    const info = describe(dir);
    assert.equal(info.automatic, true);
    assert.match(info.status, /未完成/);
    assert.match(info.detail, /GitHub CLI 未登录 请重新登录 gh/);
    assert.equal(/[\r\n]/.test(info.detail), false);
});

test('兼容旧格式 client-update.json（无 detail 字段）与 pending/current 状态', t => {
    const failedOld = describe(mkRoot(t, { state: 'failed', latest: '' }));
    assert.match(failedOld.status, /未完成/);
    assert.match(failedOld.detail, /开始菜单/);

    const pending = describe(mkRoot(t, { state: 'pending', latest: '0.4.1' }));
    assert.equal(pending.status, '已下载 0.4.1，等待退出后安装');

    const current = describe(mkRoot(t, { state: 'current', latest: '0.4.1' }));
    assert.equal(current.status, '当前版本已是最新');
});

test('compareSemver 正确比较主次修订号', () => {
    assert.equal(compareSemver('0.4.5', '0.4.4'), 1);
    assert.equal(compareSemver('0.10.0', '0.9.9'), 1);
    assert.equal(compareSemver('v0.4.5', '0.4.5'), 0);
    assert.equal(compareSemver('0.4.3', '0.4.5'), -1);
});

test('status 准确计算 canApply 并清理已升级的陈旧 pending 状态', t => {
    const readyDir = mkRoot(t, { state: 'pending', latest: '0.4.6' }, { withCachedManifest: true });
    const ready = status(readyDir, '0.4.5');
    assert.equal(ready.installed, true);
    assert.equal(ready.state, 'pending');
    assert.equal(ready.canApply, true);
    assert.equal(ready.autoSilent, true);

    const noCacheDir = mkRoot(t, { state: 'pending', latest: '0.4.6' }, { withCachedManifest: false });
    assert.equal(status(noCacheDir, '0.4.5').canApply, false);

    const staleDir = mkRoot(t, { state: 'pending', latest: '0.4.5' }, { withCachedManifest: true });
    const stale = status(staleDir, '0.4.5');
    assert.equal(stale.state, 'current');
    assert.equal(stale.canApply, false);

    const manual = status(null, '0.4.5');
    assert.equal(manual.installed, false);
    assert.equal(manual.state, 'manual');
    assert.equal(manual.canApply, false);
    assert.equal(manual.autoSilent, false);
});

test('checkNow 免安装版通过发布清单识别新版与最新状态', async () => {
    const makeEnvelope = version => JSON.stringify({
        payload: Buffer.from(JSON.stringify({ product: 'LuoJie-win-x64', version })).toString('base64'),
        signature: 'mock',
    });
    const newer = await checkNow({}, {
        root: null,
        curVer: '0.4.4',
        fetch: async () => ({ status: 200, body: makeEnvelope('0.4.5') }),
    });
    assert.equal(newer.state, 'available');
    assert.equal(newer.latest, '0.4.5');
    assert.equal(newer.canApply, false);

    const current = await checkNow({}, {
        root: null,
        curVer: '0.4.5',
        fetch: async () => ({ status: 200, body: makeEnvelope('0.4.5') }),
    });
    assert.equal(current.state, 'current');
    assert.equal(current.latest, '0.4.5');
});

test('applyNow 拦截免安装版与全机接管状态，合法时触发异步安装重启', t => {
    assert.throws(() => applyNow({ root: null, curVer: '0.4.5', settings: {} }), /免安装或源码版/);

    const dir = mkRoot(t, { state: 'pending', latest: '0.4.6' }, { withCachedManifest: true });
    assert.throws(() => applyNow({ root: dir, curVer: '0.4.5', settings: { fullComputer: true } }), /TUN 全机接管/);

    let spawned = false;
    const result = applyNow({
        root: dir,
        curVer: '0.4.5',
        settings: { fullComputer: false },
        spawnWorker: () => { spawned = true; },
    });
    assert.equal(spawned, true);
    assert.deepEqual(result, { started: true, fromVersion: '0.4.5', targetVersion: '0.4.6' });
});

test('schedule 定时触发后台静默自动更新，免安装版不启动定时器', async t => {
    assert.equal(schedule({ root: null }), null);
    const dir = mkRoot(t, { state: 'current', latest: '0.5.1' });
    let hits = 0;
    const handle = schedule({
        root: dir,
        initialDelayMs: 15,
        intervalMs: 40,
        spawnWorker: () => { hits++; },
    });
    assert.ok(handle && typeof handle.stop === 'function');
    await new Promise(resolve => setTimeout(resolve, 90));
    handle.stop();
    assert.ok(hits >= 2, `expected at least 2 silent ticks, got ${hits}`);
});
