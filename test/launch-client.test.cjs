'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path'), fs = require('node:fs'), os = require('node:os');
const { execFileSync } = require('node:child_process');
const { launchClient, windowCommand } = require('../scripts/launch-client.cjs');
test('打开客户端只复用面板和打开独立窗口，不开启或关闭全机代理', async () => {
    const calls = [];
    const result = await launchClient({ settings: () => ({ uiPort: 19099 }), ensurePanel: async () => { calls.push('ensure'); return { action: 'reused' }; },
        request: async (_s, key, body) => { calls.push(key); assert.equal(body, undefined); return key === 'guard' ? { allowed: true } : { ready: false, issues: 2 }; },
        windowCommand: url => ({ file: 'browser', args: [`--app=${url}`] }), open: async (file, args) => { calls.push('open'); assert.equal(file, 'browser'); assert.deepEqual(args, ['--app=http://127.0.0.1:19099/#/home']); } });
    assert.equal(result.opened, true); assert.equal(result.check.issues, 2); assert.deepEqual(calls, ['guard', 'ensure', 'open', 'startup/check']);
});
test('面板升级后仅复核原本已放行的同一出口，保留手动暂停和出口变更', async () => {
    for (const state of ['approved', 'paused', 'changed']) {
        const posts = []; let reads = 0;
        await launchClient({ settings: () => ({ uiPort: 19099 }), ensurePanel: async () => ({ action: 'started' }), open: async () => {},
            windowCommand: () => ({ file: 'browser', args: [] }), request: async (_s, key, body) => {
                if (body) posts.push(key);
                if (key === 'guard') return { allowed: reads++ === 0 && state !== 'paused', config: { enabled: true, node: state === 'changed' && reads > 1 ? 'other' : 'fixed', expectedIp: '203.0.113.8' } };
                return { ready: true };
            } });
        assert.deepEqual(posts, state === 'approved' ? ['access/applications/check'] : []);
    }
});
test('浏览器应用窗口优先 Edge，可降级为系统浏览器，参数不经过命令拼接', () => {
    const url = 'http://127.0.0.1:19099/#/home';
    const edge = windowCommand(url, { exists: file => file.endsWith(path.join('Application', 'msedge.exe')) });
    assert.ok(edge.file.endsWith('msedge.exe')); assert.deepEqual(edge.args, ['--app=' + url, '--new-window']);
    assert.deepEqual(windowCommand(url, { exists: () => false }), { file: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] });
});
test('Windows 启动脚本缺依赖时给出可操作提示，中文脚本使用 UTF-8 BOM', { skip: process.platform !== 'win32' }, () => {
    const source = path.join(__dirname, '..', 'scripts', 'launch-client.ps1'); const bytes = fs.readFileSync(source);
    assert.deepEqual([...bytes.subarray(0, 3)], [239, 187, 191]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luojie-bootstrap-'));
    try {
        fs.mkdirSync(path.join(dir, 'scripts')); const target = path.join(dir, 'scripts', 'launch-client.ps1'); fs.copyFileSync(source, target);
        let stdout = ''; try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', target, '-CheckOnly'], { windowsHide: true, encoding: 'utf8' }); } catch (error) { stdout = error.stdout; }
        const result = JSON.parse(stdout); assert.equal(result.ready, false); assert.match(result.error, /npm install/);
    } finally { assert.ok(path.resolve(dir).startsWith(path.join(os.tmpdir(), 'luojie-bootstrap-'))); fs.rmSync(dir, { recursive: true, force: true }); }
});
