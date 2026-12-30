'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DEFAULTS, loadTools } = require('../src/settings.cjs');
const inject = require('../src/inject.cjs');
const subs = require('../src/subscriptions.cjs');
const traffic = require('../src/traffic.cjs');
const { parseNetstat, listenerPids, clientPids } = require('../src/winproc.cjs');
const { usageByTool } = require('../src/usage.cjs');

const settings = { ...DEFAULTS, secret: 's' };

test('注入变量：大小写两套、NO_PROXY 用 CIDR、去掉 SSLKEYLOGFILE、工具专属变量', () => {
    const { set, unset } = inject.proxyEnv(settings, { tool: 'gemini' });
    assert.equal(set.HTTPS_PROXY, 'http://127.0.0.1:17998');
    assert.equal(set.https_proxy, set.HTTPS_PROXY);
    assert.match(set.NO_PROXY, /100\.64\.0\.0\/10/);
    assert.doesNotMatch(set.NO_PROXY, /\*/);
    assert.equal(set.GEMINI_PROXY, set.HTTPS_PROXY);
    assert.deepEqual(unset, ['SSLKEYLOGFILE']);
    assert.equal(inject.proxyEnv({ ...settings, stripSslKeyLog: false }).unset.length, 0);
    assert.throws(() => inject.proxyEnv(settings, { tool: 'nope' }), /没有这个工具/);
});

test('childEnv 不留旧的同名代理变量', () => {
    const saved = { ...process.env };
    try {
        process.env.HTTPS_PROXY = 'http://127.0.0.1:7897';
        process.env.SSLKEYLOGFILE = 'C:\\x.log';
        const env = inject.childEnv(settings, {});
        const keys = Object.keys(env).filter(k => k.toLowerCase() === 'https_proxy');
        assert.ok(keys.every(k => env[k] === 'http://127.0.0.1:17998'));
        assert.ok(!Object.keys(env).some(k => k.toLowerCase() === 'sslkeylogfile'));
        assert.equal(Object.keys(env).filter(k => /^path$/i.test(k)).length, 1);
    } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
    }
});

test('片段：三种 shell 都含端口，PowerShell 带还原行', () => {
    for (const sh of ['powershell', 'cmd', 'bash']) assert.match(inject.snippet(settings, sh), /127\.0\.0\.1:17998/);
    assert.match(inject.snippet(settings, 'powershell'), /还原/);
    assert.match(inject.snippet(settings, 'bash'), /^export HTTP_PROXY=/m);
});

test('订阅地址掩码：查询参数和长 token 段都遮住', () => {
    const m = subs.maskUrl('https://sub.example.com/api/v1/client/subscribe?token=abcdef1234567890');
    assert.doesNotMatch(m, /abcdef/);
    assert.match(m, /sub\.example\.com/);
    assert.doesNotMatch(subs.maskUrl('https://x.com/link/AbCdEf123456789xyz'), /AbCdEf/);
    assert.equal(subs.maskUrl('not a url'), '***');
    assert.doesNotMatch(subs.maskUrl('https://alice:password@example.com/sub?token=short'), /alice|password|short/);
});

test('订阅解析：yaml / JSON / 节点链接 / base64', () => {
    const y = subs.parseProxies('proxies:\n  - {name: a, type: ss, server: a.example.com, port: 1}\n  - {name: b, type: ss, server: 1.2.3.4, port: 2}\n');
    assert.equal(y.format, 'yaml'); assert.equal(y.count, 2);
    assert.deepEqual(subs.serverHosts(y.providerText), ['a.example.com']);
    const j = subs.parseProxies(JSON.stringify({ proxies: [{ name: 'c', type: 'trojan', server: 'c.example.com', port: 443 }] }));
    assert.equal(j.format, 'yaml'); assert.deepEqual(subs.serverHosts(j.providerText), ['c.example.com'], 'JSON 格式的缓存也要能取到 server');
    const links = 'ss://YWVz@h:1#a\ntrojan://p@h:443#b';
    assert.equal(subs.parseProxies(links).format, 'uri');
    assert.equal(subs.parseProxies(Buffer.from(links).toString('base64')).format, 'base64');
    assert.equal(subs.parseProxies('hello world').format, null);
});

test('netstat 解析：区分监听和本机客户端', () => {
    const text = [
        '  TCP    127.0.0.1:17998        0.0.0.0:0              LISTENING       100',
        '  TCP    127.0.0.1:50001        127.0.0.1:17998        ESTABLISHED     200',
        '  TCP    127.0.0.1:17998        127.0.0.1:50001        ESTABLISHED     100',
        '  TCP    [::1]:50002            [::1]:17998            ESTABLISHED     300',
        '  TCP    100.64.0.10:17997      0.0.0.0:0              LISTENING       400',
    ].join('\r\n');
    const rows = parseNetstat(text);
    assert.equal(rows.length, 5);
    assert.deepEqual(listenerPids(17998, rows), [100]);
    assert.deepEqual(clientPids(17998, rows).sort(), [200, 300]);
    assert.deepEqual(listenerPids(17997, rows), [400]);
});

test('流量归类：进程名优先，其次域名后缀', () => {
    const tools = loadTools();
    assert.equal(traffic.classify({ metadata: { process: 'codex.exe', host: 'www.google.com' } }, tools), 'openai');
    assert.equal(traffic.classify({ metadata: { host: 'api.anthropic.com' } }, tools), 'claude');
    assert.equal(traffic.classify({ metadata: { host: 'notanthropic.com' } }, tools), 'other');
    const s = traffic.summarize([
        { id: '1', upload: 10, download: 100, chains: ['节点A', 'PROJECT_PROXY'], metadata: { host: 'api.anthropic.com', process: 'node.exe' } },
        { id: '2', upload: 5, download: 50, chains: ['节点A'], metadata: { host: 'claude.ai', process: 'node.exe' } },
    ], tools);
    assert.equal(s.claude.connections, 2);
    assert.equal(s.claude.download, 150);
    assert.deepEqual(s.claude.chains, [{ name: '节点A', count: 2 }]);
});

test('流量累加：按连接 id 计增量，消失的连接不重复计', () => {
    const acc = traffic.createAccumulator(loadTools());
    const before = acc.today().totals.claude || { download: 0, connections: 0 };
    const c = (id, down) => ({ id, upload: 0, download: down, rule: 'DomainSuffix', metadata: { host: 'api.anthropic.com' } });
    acc.ingest([c('t-1', 100)]);
    acc.ingest([c('t-1', 300), c('t-2', 50)]);
    acc.ingest([c('t-2', 70)]);
    const after = acc.today().totals.claude;
    assert.equal(after.download - before.download, 370);
    assert.equal(after.connections - before.connections, 2);
});

test('用量快照：按工具汇总 token 和费用，多主机相加', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adp-usage-'));
    const day = '2026-10-27';
    fs.writeFileSync(path.join(dir, 'A.json'), JSON.stringify({
        host: 'A', generated_at: '2026-10-27T08:00:00Z',
        claude_cli: { daily: { [day]: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40, cost_cny: 1.5, requests: 3 } } },
        codex_cli: { daily: { [day]: { total_tokens: 1000, cost_cny: 2, sessions: 1 } } },
    }));
    fs.writeFileSync(path.join(dir, 'B.json'), JSON.stringify({ host: 'B', claude_cli: { daily: { [day]: { input_tokens: 1, cost_cny: 0.25, requests: 1 } } }, gpt_relay: { available: false } }));
    fs.writeFileSync(path.join(dir, 'bad.json'), '{oops');
    const u = usageByTool({ usageSnapshotDir: dir }, { day });
    assert.equal(u.available, true);
    assert.equal(u.hosts.length, 2);
    assert.equal(u.tools.claude.tokens, 101);
    assert.equal(u.tools.claude.costCny, 1.75);
    assert.equal(u.tools.claude.requests, 4);
    assert.equal(u.tools.openai.tokens, 1000);
    assert.equal(usageByTool({ usageSnapshotDir: path.join(dir, 'nope') }).available, false);
    // 不指定日期、快照还没覆盖今天：退回快照里最近的一天，并标明不是今天
    const fallback = usageByTool({ usageSnapshotDir: dir });
    assert.equal(fallback.day, day);
    assert.equal(fallback.isToday, false);
    assert.equal(fallback.tools.claude.tokens, 101);
    fs.rmSync(dir, { recursive: true, force: true });
});
