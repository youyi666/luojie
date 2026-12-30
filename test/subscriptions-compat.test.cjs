'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { DEFAULT_SUB_USER_AGENT, httpsGet } = require('../src/net.cjs');
const subs = require('../src/subscriptions.cjs');

const COMPAT_YAML = `proxies:
  - name: 您的客户端版本太老！
    type: ss
    server: 127.0.0.1
    port: 1080
    cipher: aes-128-gcm
    password: notice
  - name: 无法正常使用！
    type: ss
    server: 127.0.0.1
    port: 1080
    cipher: aes-128-gcm
    password: notice
  - name: 请到文档下载新版客户端！
    type: ss
    server: 127.0.0.1
    port: 1080
    cipher: aes-128-gcm
    password: notice
  - name: docs.example.invalid/help
    type: ss
    server: 127.0.0.1
    port: 1080
    cipher: aes-128-gcm
    password: notice
`;

const REAL_YAML = `proxies:
  - name: 美国 01
    type: ss
    server: us01.example.invalid
    port: 443
    cipher: aes-128-gcm
    password: test
  - name: 日本 02
    type: ss
    server: jp02.example.invalid
    port: 443
    cipher: aes-128-gcm
    password: test
`;

const COMPAT_BASE64 = Buffer.from([
    `ss://YWVzLTEyOC1nY206bm90aWNl@127.0.0.1:1080#${encodeURIComponent('您的客户端版本太老！')}`,
    `ss://YWVzLTEyOC1nY206bm90aWNl@127.0.0.1:1080#${encodeURIComponent('无法正常使用！')}`,
    `ss://YWVzLTEyOC1nY206bm90aWNl@127.0.0.1:1080#${encodeURIComponent('请到文档下载新版客户端！')}`,
    `ss://YWVzLTEyOC1nY206bm90aWNl@127.0.0.1:1080#${encodeURIComponent('docs.example.invalid/help')}`,
].join('\n')).toString('base64');

test('httpsGet 默认 User-Agent 使用 clash-verge/v2.4.3', async t => {
    let seenUa = null;
    const server = http.createServer((req, res) => {
        seenUa = req.headers['user-agent'];
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));

    const res = await httpsGet(`http://127.0.0.1:${server.address().port}/sub`);
    assert.equal(res.status, 200);
    assert.equal(DEFAULT_SUB_USER_AGENT, 'clash-verge/v2.4.3');
    assert.equal(seenUa, 'clash-verge/v2.4.3');
});

test('isNotice 同时识别流量提示与客户端版本过旧提示，不误伤正常节点', () => {
    assert.equal(subs.isNotice('剩余流量：120 GB'), true);
    assert.equal(subs.isNotice('套餐到期：2027-01-01'), true);
    assert.equal(subs.isNotice('您的客户端版本太老！'), true);
    assert.equal(subs.isNotice('无法正常使用！'), true);
    assert.equal(subs.isNotice('请到文档下载新版客户端！'), true);
    assert.equal(subs.isNotice('美国 01'), false);
    assert.equal(subs.isNotice('日本 02'), false);
});

test('isClientCompatPayload 识别 YAML 与 base64 提示包，放行含提示语的正常订阅', () => {
    assert.equal(subs.isClientCompatPayload(subs.parseProxies(COMPAT_YAML)), true);
    assert.equal(subs.isClientCompatPayload(subs.parseProxies(COMPAT_BASE64)), true);

    const mixedYaml = `proxies:
  - name: 剩余流量：100 GB
    type: ss
    server: 127.0.0.1
    port: 1080
    cipher: aes-128-gcm
    password: info
  - name: 官网：docs.example.invalid
    type: ss
    server: 127.0.0.1
    port: 1080
    cipher: aes-128-gcm
    password: info
  - name: 美国 01
    type: ss
    server: us01.example.invalid
    port: 443
    cipher: aes-128-gcm
    password: test
`;
    assert.equal(subs.isClientCompatPayload(subs.parseProxies(mixedYaml)), false);
});

test('download 遇到客户端版本提示时自动回退 User-Agent 并返回成功的 UA', async () => {
    const tried = [];
    const result = await subs.download('https://sub.example.invalid/clash', {
        fetch: async (_url, opts) => {
            const ua = opts.headers['User-Agent'];
            tried.push(ua);
            if (ua === 'clash.meta') return { status: 200, headers: {}, body: REAL_YAML };
            return { status: 200, headers: {}, body: COMPAT_YAML };
        },
    });
    assert.deepEqual(tried, ['clash-verge/v2.4.3', 'mihomo/1.19.36', 'clash.meta']);
    assert.equal(result.userAgent, 'clash.meta');
    assert.equal(result.parsed.count, 2);
});

test('download 所有 User-Agent 都返回版本过旧提示时抛出明确错误', async () => {
    const tried = [];
    await assert.rejects(
        subs.download('https://sub.example.invalid/clash', {
            fetch: async (_url, opts) => {
                tried.push(opts.headers['User-Agent']);
                return { status: 200, headers: {}, body: COMPAT_YAML };
            },
        }),
        err => err.message === subs.CLIENT_COMPAT_ERROR,
    );
    assert.deepEqual(tried, subs.SUB_USER_AGENTS);
});

test('download 遇到网络传输错误立即失败，不轮询全部 User-Agent', async () => {
    let calls = 0;
    await assert.rejects(
        subs.download('https://sub.example.invalid/clash', {
            fetch: async () => {
                calls++;
                throw new Error('connect ECONNREFUSED');
            },
        }),
        /直连下载失败/,
    );
    assert.equal(calls, 1);
});

test('addText 拒绝粘贴的 4 节点客户端版本提示 YAML 且不写入订阅文件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luojie-compat-test-'));
    const prev = process.env.ADP_DATA_DIR;
    process.env.ADP_DATA_DIR = dir;
    try {
        const settingsPath = require.resolve('../src/settings.cjs');
        const subsPath = require.resolve('../src/subscriptions.cjs');
        const savedSettings = require.cache[settingsPath];
        const savedSubs = require.cache[subsPath];
        delete require.cache[settingsPath];
        delete require.cache[subsPath];
        try {
            const isolatedSubs = require('../src/subscriptions.cjs');
            assert.throws(() => isolatedSubs.addText(COMPAT_YAML, { name: 'bad-sub' }), err => err.message === isolatedSubs.CLIENT_COMPAT_ERROR);
            assert.deepEqual(isolatedSubs.list(), []);
            const providersDir = path.join(dir, 'providers');
            assert.equal(fs.existsSync(providersDir) ? fs.readdirSync(providersDir).length : 0, 0);
        } finally {
            if (savedSettings) require.cache[settingsPath] = savedSettings; else delete require.cache[settingsPath];
            if (savedSubs) require.cache[subsPath] = savedSubs; else delete require.cache[subsPath];
        }
    } finally {
        if (prev === undefined) delete process.env.ADP_DATA_DIR; else process.env.ADP_DATA_DIR = prev;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
