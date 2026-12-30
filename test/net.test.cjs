'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { tunnel, httpsGet } = require('../src/net.cjs');

test('CONNECT 等待和 TLS 握手共享一次探测预算', async t => {
    const sockets = new Set();
    const proxy = http.createServer();
    proxy.on('connection', socket => {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.once('close', () => sockets.delete(socket));
    });
    // Move the clock to the deadline when CONNECT completes. A stalled TLS
    // handshake must not receive another full second of network time.
    const realNow = Date.now.bind(Date);
    let advanced = false;
    t.mock.method(Date, 'now', () => realNow() + (advanced ? 1000 : 0));
    proxy.on('connect', (_req, socket) => {
        advanced = true;
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        socket.resume();
    });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => proxy.close(resolve));
    });
    const begin = realNow();
    await assert.rejects(tunnel(proxy.address().port, 'example.invalid', 443, 1000), /超时/);
    assert.ok(realNow() - begin < 800, 'TLS must not reset the elapsed CONNECT budget');
});

test('持续缓慢返回数据不能无限延长出口探测', async t => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200);
        res.write('8');
        const timer = setInterval(() => res.write('.'), 15);
        const finish = setTimeout(() => res.end(), 400);
        res.once('close', () => { clearInterval(timer); clearTimeout(finish); });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    await assert.rejects(httpsGet(`http://127.0.0.1:${server.address().port}/`, { timeoutMs: 100 }), /下载超时/);
});

test('controller.flushConnections 支持全量清空与按代理链精准斩断僵尸连接', async t => {
    const { controller } = require('../src/net.cjs');
    const deleted = [];
    let deleteAllCount = 0;
    const mockController = http.createServer((req, res) => {
        if (req.headers.authorization !== 'Bearer test-secret') { res.writeHead(401); res.end(); return; }
        if (req.method === 'GET' && req.url === '/connections') {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
                connections: [
                    { id: 'conn-ai-1', chains: ['ADP_RESIDENTIAL', 'AI_EXIT_PIN'] },
                    { id: 'conn-web-2', chains: ['HK-01', 'PROJECT_AUTO', 'PROJECT_PROXY'] },
                    { id: 'conn-direct-3', chains: ['DIRECT'] },
                ],
            }));
            return;
        }
        if (req.method === 'DELETE' && req.url === '/connections') {
            deleteAllCount++;
            res.writeHead(204); res.end();
            return;
        }
        if (req.method === 'DELETE' && req.url.startsWith('/connections/')) {
            deleted.push(decodeURIComponent(req.url.slice('/connections/'.length)));
            res.writeHead(204); res.end();
            return;
        }
        res.writeHead(404); res.end();
    });
    await new Promise(resolve => mockController.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => mockController.close(resolve)));

    const client = controller({ controllerPort: mockController.address().port, secret: 'test-secret' });
    const filtered = await client.flushConnections({ chains: ['AI_EXIT_PIN'] });
    assert.deepEqual(filtered, { closed: 1, mode: 'filtered' });
    assert.deepEqual(deleted, ['conn-ai-1']);
    assert.equal(deleteAllCount, 0);

    const all = await client.flushConnections();
    assert.deepEqual(all, { closed: 3, mode: 'all' });
    assert.equal(deleteAllCount, 1);
});
