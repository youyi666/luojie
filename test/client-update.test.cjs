'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe } = require('../src/client-update.cjs');

function mkRoot(t, json) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luojie-cu-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    if (json !== undefined) {
        fs.writeFileSync(path.join(dir, 'client-update.json'), typeof json === 'string' ? json : JSON.stringify(json));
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
