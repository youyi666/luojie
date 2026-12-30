'use strict';
// Fail-closed HTTP/CONNECT entry. It never connects directly to an internet host.
const http = require('http');
const net = require('net');
const HANDSHAKE_TIMEOUT_MS = 15000;
function statusKey(settings) {
    if (!settings?.secret) throw new Error('缺少守护认证密钥');
    return require('node:crypto').createHmac('sha256',settings.secret).update('luojie:guard:status:v1').digest('hex');
}
function createGate({ allowed, targetPort, status, statusSecret, handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS }) {
    const sockets = new Set();
    const tunnels = new Map();
    const track = socket => {
        sockets.add(socket);
        socket.setKeepAlive?.(true, 15000);
        socket.setNoDelay?.(true);
        socket.on('error', () => { if (!socket.destroyed) socket.destroy(); });
        socket.once('close', () => sockets.delete(socket));
        return socket;
    };
    const deny = socket => {
        try {
            if (!socket.destroyed) {
                socket.end('HTTP/1.1 503 AI exit protection locked\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => {
                    if (!socket.destroyed) socket.destroy();
                });
            }
        } catch { socket.destroy(); }
    };
    const server = http.createServer((req, res) => {
        if (req.url === '/__adp_guard') {
            res.setHeader('Content-Type','application/json');
            res.setHeader('Cache-Control','no-store');
            res.setHeader('Cross-Origin-Resource-Policy','same-origin');
            if (req.method !== 'GET' || !statusSecret || req.headers.origin ||
                req.headers['x-guard-key'] !== statusSecret()) {
                res.writeHead(403); res.end('{}'); return;
            }
            res.end(JSON.stringify(status())); return;
        }
        if (!allowed()) { res.writeHead(503); res.end('AI exit protection locked'); return; }
        let url; try { url = new URL(req.url); } catch { res.writeHead(400); res.end(); return; }
        if (url.protocol !== 'http:' || url.username || url.password) { res.writeHead(400); res.end(); return; }
        // Forward absolute-form HTTP to the forced-route listener, never directly to url.host.
        const headers = { ...req.headers, host: url.host, connection: 'close' }; delete headers['proxy-authorization']; delete headers['proxy-connection'];
        const upstream = http.request({ host: '127.0.0.1', port: targetPort(), path: url.href, method: req.method, headers, agent: false }, response => {
            upstream.setTimeout(0);
            if (!allowed()) { response.destroy(); res.destroy(); return; }
            response.on('error', () => res.destroy());
            res.writeHead(response.statusCode, response.headers); response.pipe(res);
        });
        upstream.setTimeout(handshakeTimeoutMs, () => upstream.destroy(new Error('upstream handshake timeout')));
        upstream.on('socket', track);
        upstream.on('error', () => {
            try { if (!res.headersSent && !res.destroyed) res.writeHead(502); if (!res.destroyed) res.end(); }
            catch { res.destroy(); }
        });
        req.on('error', () => upstream.destroy());
        req.on('aborted', () => upstream.destroy());
        res.on('error', () => upstream.destroy());
        res.on('close', () => upstream.destroy());
        req.pipe(upstream);
    });
    server.on('clientError', (_err, socket) => { if (!socket.destroyed) socket.destroy(); });
    server.on('connection', track);
    server.on('connect', (req, socket, head) => {
        track(socket);
        if (!allowed()) return deny(socket);
        if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\]):\d{1,5}$/i.test(req.url) || Number(req.url.split(':').at(-1)) > 65535) return socket.destroy();
        const upstream = track(net.connect({ host: '127.0.0.1', port: targetPort() }));
        upstream.setTimeout(handshakeTimeoutMs, () => { tunnels.delete(upstream); deny(socket); upstream.destroy(); });
        let buffer = Buffer.alloc(0);
        upstream.once('connect', () => {
            if (!allowed()) { deny(socket); upstream.destroy(); return; }
            // Relaying changes the source port seen by mihomo. Retain only active
            // socket pairs so a verifier can trace a specific client through the gate.
            const host = req.url.startsWith('[') ? req.url.slice(1, req.url.indexOf(']')) : req.url.split(':')[0];
            tunnels.set(upstream, { sourcePort: socket.remotePort, upstreamPort: upstream.localPort, host });
            upstream.once('close', () => tunnels.delete(upstream));
            upstream.write(`CONNECT ${req.url} HTTP/1.1\r\nHost: ${req.url}\r\n\r\n`);
        });
        const handshake = chunk => {
            buffer = Buffer.concat([buffer, chunk]);
            if (buffer.length > 16384) { socket.destroy(); upstream.destroy(); return; }
            const at = buffer.indexOf('\r\n\r\n'); if (at < 0) return;
            upstream.off('data', handshake); upstream.setTimeout(0);
            if (!/^HTTP\/1\.[01] 200\b/.test(buffer.toString('latin1')) || !allowed()) { deny(socket); upstream.destroy(); return; }
            socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (buffer.length > at + 4) socket.write(buffer.subarray(at + 4));
            if (head.length) upstream.write(head);
            socket.pipe(upstream); upstream.pipe(socket);
        };
        upstream.on('data', handshake); upstream.on('error', () => socket.destroy());
        upstream.on('close', () => socket.destroy()); socket.on('close', () => upstream.destroy());
    });
    return {
        listen: port => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); }); }),
        tunnels: () => [...tunnels.values()],
        cut() { for (const socket of sockets) socket.destroy(); },
        close() { this.cut(); return new Promise(resolve => server.close(resolve)); },
    };
}
module.exports = { statusKey, createGate, HANDSHAKE_TIMEOUT_MS };
