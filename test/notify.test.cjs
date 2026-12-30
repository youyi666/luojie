'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const notify = require('../src/notify.cjs');

test('resolveConfig 优先级：settings > env > legacy .env，且正确脱敏', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lj-ntfy-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, '.env'), '# comment\nNTFY_TOPIC="legacy123"\nNTFY_SERVER=https://ntfy.example.com/\n');

    const r1 = notify.resolveConfig({ legacyWorkspace: dir }, { env: {} });
    assert.equal(r1.topic, 'legacy123');
    assert.equal(r1.server, 'https://ntfy.example.com');
    assert.equal(r1.source, 'legacy-env');

    const r2 = notify.resolveConfig({ legacyWorkspace: dir }, { env: { NTFY_TOPIC: 'env456' } });
    assert.equal(r2.topic, 'env456');
    assert.equal(r2.source, 'env');

    const r3 = notify.resolveConfig({
        legacyWorkspace: dir,
        notifications: { ntfy: { topic: 'cfg789', cooldownSec: 120, notifyOnSwitch: false } },
    }, { env: { NTFY_TOPIC: 'env456' } });
    assert.equal(r3.topic, 'cfg789');
    assert.equal(r3.source, 'settings');
    assert.equal(r3.cooldownSec, 120);
    assert.equal(r3.notifyOnSwitch, false);

    const view = notify.publicView({
        legacyWorkspace: dir,
        notifications: { ntfy: { topic: 'my-secret-topic', token: 'tk_abc' } },
    }, { env: {} });
    assert.equal(view.configured, true);
    assert.equal(view.hasToken, true);
    assert.doesNotMatch(JSON.stringify(view), /my-secret-topic|tk_abc/);
    assert.equal(view.topicMasked, 'my***ic');
});

test('validateConfig 校验服务器、主题与冷却时间，并保留已有 token', () => {
    const next = notify.validateConfig({ server: 'https://ntfy.sh/', topic: 'abc_123', cooldownSec: 180 }, { token: 'old-token' });
    assert.equal(next.server, 'https://ntfy.sh');
    assert.equal(next.topic, 'abc_123');
    assert.equal(next.token, 'old-token');
    assert.equal(next.cooldownSec, 180);

    const cleared = notify.validateConfig({ clearToken: true, clearTopic: true }, { topic: 'abc', token: 'old' });
    assert.equal(cleared.topic, '');
    assert.equal(cleared.token, '');

    assert.throws(() => notify.validateConfig({ server: 'http://ntfy.sh' }), /HTTPS/);
    assert.throws(() => notify.validateConfig({ topic: 'bad topic!' }), /ntfy 主题/);
    assert.throws(() => notify.validateConfig({ cooldownSec: 10 }), /30–3600/);
});

test('sendDirectJson 直连发送 UTF-8 JSON（含中文与 emoji），忽略坏代理环境，失败不抛异常', async t => {
    let received = null;
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            received = {
                method: req.method,
                contentType: req.headers['content-type'],
                auth: req.headers.authorization,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: 'ok' }));
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());

    const prevProxy = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = 'http://127.0.0.1:1';
    t.after(() => { if (prevProxy === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = prevProxy; });

    const port = server.address().port;
    const res = await notify.send({
        notifications: { ntfy: { enabled: true, server: `http://127.0.0.1:${port}`, topic: 'demo-topic', token: 'secret-tok' } },
    }, { title: '🚨 络阶掉线告警', message: '已切换备用节点', priority: 'high', tags: ['rotating_light'] }, { env: {}, dotEnv: {} });

    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(received.method, 'POST');
    assert.match(received.contentType, /application\/json/);
    assert.equal(received.auth, 'Bearer secret-tok');
    assert.equal(received.body.topic, 'demo-topic');
    assert.equal(received.body.title, '🚨 络阶掉线告警');
    assert.equal(received.body.priority, 4);
    assert.deepEqual(received.body.tags, ['rotating_light']);

    const disabled = await notify.send({ notifications: { ntfy: { enabled: false, topic: 'x' } } }, { title: 'a' }, { env: {}, dotEnv: {} });
    assert.equal(disabled.ok, false);
    assert.equal(disabled.skipped, 'disabled');

    const failed = await notify.send({ notifications: { ntfy: { enabled: true, server: 'http://127.0.0.1:1', topic: 'leak-check-topic' } } }, { title: 'a' }, { env: {}, dotEnv: {}, timeoutMs: 1000 });
    assert.equal(failed.ok, false);
    assert.doesNotMatch(String(failed.error), /leak-check-topic/);
});
