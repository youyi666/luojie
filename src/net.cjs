'use strict';
/**
 * 网络原语。全部用 Node 自己的 net/tls：这台机器上 PowerShell/.NET/curl 的 Schannel 会把 HTTPS CONNECT 误报成 TLS 失败，
 * Invoke-RestMethod 还会把 controller 返回的中文节点名解码错（回传 PUT 报 proxy not exist），所以 controller 也只在 Node 里调。
 */
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');

function readUntil(socket, marker, timeoutMs) {
    return new Promise((resolve, reject) => {
        let buffer = Buffer.alloc(0);
        const timer = setTimeout(() => { cleanup(); reject(new Error('等待响应超时')); }, timeoutMs);
        function cleanup() {
            clearTimeout(timer);
            socket.off('data', onData); socket.off('error', onError); socket.off('end', onEnd);
        }
        function onData(chunk) {
            buffer = Buffer.concat([buffer, chunk]);
            const idx = buffer.indexOf(marker);
            if (idx !== -1) {
                cleanup();
                resolve({ head: buffer.slice(0, idx + marker.length).toString('latin1'), rest: buffer.slice(idx + marker.length) });
            }
        }
        function onError(error) { cleanup(); reject(error); }
        function onEnd() { cleanup(); reject(new Error('连接在响应前关闭')); }
        socket.on('data', onData); socket.on('error', onError); socket.on('end', onEnd);
    });
}

function connectTcp(host, port, timeoutMs) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port });
        const timer = setTimeout(() => socket.destroy(new Error('TCP 连接超时')), timeoutMs);
        socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
        socket.once('error', error => { clearTimeout(timer); reject(error); });
    });
}

function tcpOpen(port, host = '127.0.0.1', timeoutMs = 400) {
    return connectTcp(host, port, timeoutMs).then(s => { s.destroy(); return true; }, () => false);
}

/** 经 HTTP 代理 CONNECT 建 TLS 隧道，返回已握手的 TLS socket。 */
async function tunnel(proxyPort, hostname, port, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(1, deadline - Date.now());
    const socket = await connectTcp('127.0.0.1', proxyPort, Math.min(timeoutMs, 5000));
    socket.write(`CONNECT ${hostname}:${port} HTTP/1.1\r\nHost: ${hostname}:${port}\r\n\r\n`);
    let res;
    try { res = await readUntil(socket, Buffer.from('\r\n\r\n'), remaining()); }
    catch (error) { socket.destroy(); throw error; }
    if (!/^HTTP\/1\.[01] 200\b/.test(res.head)) {
        socket.destroy();
        throw new Error(`代理 CONNECT 失败：${res.head.split(/\r?\n/)[0]}`);
    }
    if (res.rest.length) socket.unshift(res.rest);
    return new Promise((resolve, reject) => {
        const secure = tls.connect({ socket, servername: hostname, ALPNProtocols: ['http/1.1'] });
        const timer = setTimeout(() => secure.destroy(new Error('TLS 握手超时')), remaining());
        secure.once('secureConnect', () => { clearTimeout(timer); resolve(secure); });
        secure.once('error', error => { clearTimeout(timer); socket.destroy(); reject(error); });
    });
}

/**
 * 经代理发一次 HTTPS GET 只读状态行。401/403/404 这类说明已经到达远端，算「可达」；>=500 或传输错误才算失败。
 */
async function probeViaProxy(urlText, proxyPort, timeoutMs = 10000, { onConnected } = {}) {
    const url = new URL(urlText);
    const started = Date.now();
    const secure = await tunnel(proxyPort, url.hostname, Number(url.port || 443), timeoutMs);
    try {
        if (onConnected) await onConnected({ host: url.hostname, sourcePort: secure.localPort });
        secure.write(`GET ${url.pathname || '/'}${url.search} HTTP/1.1\r\nHost: ${url.hostname}\r\nUser-Agent: ai-dev-proxy-smoke/1\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
        if (Date.now() - started >= timeoutMs) throw new Error('探测超时');
        const res = await readUntil(secure, Buffer.from('\r\n'), timeoutMs - (Date.now() - started));
        const m = res.head.match(/^HTTP\/\d(?:\.\d)?\s+(\d+)/);
        if (!m) throw new Error(`响应格式不对：${res.head.trim().slice(0, 80)}`);
        const status = Number(m[1]);
        return { status, ms: Date.now() - started, reachable: status < 500 };
    } finally {
        secure.destroy();
    }
}

/** 不使用本软件代理的对照检测；系统 TUN/VPN 仍可能影响出站，因此不称为物理直连。 */
function probeDirect(urlText, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const req = https.get(urlText, { agent: false, headers: { 'User-Agent': 'ai-dev-proxy-check/1' } }, res => {
            resolve({ status: res.statusCode, ms: Date.now() - started, reachable: res.statusCode < 500 });
            res.destroy();
        });
        const timer = setTimeout(() => req.destroy(new Error('连接超时')), timeoutMs);
        req.on('close', () => clearTimeout(timer));
        req.on('error', reject);
    });
}

const DEFAULT_SUB_USER_AGENT = 'clash-verge/v2.4.3';

/** 下载订阅：可选经本机代理（订阅域名直连被墙时）。返回 { status, headers, body }。 */
function httpsGet(urlText, { proxyPort, timeoutMs = 20000, headers = {}, maxBytes = 16 * 1024 * 1024, followRedirects = true, redirects = 0 } = {}) {
    const url = new URL(urlText);
    const deadline = Date.now() + timeoutMs;
    const lib = url.protocol === 'http:' ? http : https;
    return new Promise((resolve, reject) => {
        const options = { method: 'GET', headers: { 'User-Agent': DEFAULT_SUB_USER_AGENT, ...headers }, timeout: timeoutMs };
        if (proxyPort && url.protocol === 'https:') {
            // An explicit Agent is required: the shared HTTPS agent can ignore a request-level createConnection.
            const agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
            agent.createConnection = (_opts, cb) => {
                tunnel(proxyPort, url.hostname, Number(url.port || 443), timeoutMs).then(s => cb(null, s), cb);
            };
            options.agent = agent;
        }
        const req = lib.request(url, options, res => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                if (!followRedirects || redirects >= 5) { res.destroy(); reject(new Error('拒绝跳转或跳转次数过多')); return; }
                res.resume();
                let next;
                try { next = new URL(res.headers.location,url); }
                catch { reject(new Error('跳转地址无效')); return; }
                if (next.username || next.password || (url.protocol==='https:' && next.protocol!=='https:')) {
                    reject(new Error('拒绝不安全的跳转')); return;
                }
                if (next.origin !== url.origin) headers = {};
                if (proxyPort && next.protocol !== 'https:') { reject(new Error('拒绝代理探测降级到非 HTTPS')); return; }
                const remainingMs = deadline - Date.now();
                if (remainingMs <= 0) { reject(new Error('下载超时')); return; }
                httpsGet(next.toString(), { proxyPort, timeoutMs: remainingMs, headers, maxBytes, followRedirects, redirects: redirects + 1 }).then(resolve, reject);
                return;
            }
            const chunks = [];
            let size = 0;
            res.on('data', c => { size += c.length; if (size > maxBytes) { res.destroy(); reject(new Error('响应过大')); } else chunks.push(c); });
            res.on('error', reject);
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        });
        // Socket inactivity alone does not bound a slow response that keeps
        // dripping bytes. Identity checks and redirects share a total budget.
        const timer = setTimeout(() => req.destroy(new Error('下载超时')), Math.max(1, deadline - Date.now()));
        req.once('close', () => clearTimeout(timer));
        req.on('timeout', () => req.destroy(new Error('下载超时')));
        if (options.agent) req.once('close', () => options.agent.destroy());
        req.on('error', reject);
        req.end();
    });
}

// Newer mihomo versions only list configured proxies and groups in /proxies.
// Compatible providers repeat these entries. Never guess which same-named
// subscription is intended, or let a provider shadow a configured group.
function providerLeaves(view) {
    const leaves = new Map();
    for (const [id, provider] of Object.entries(view.providers)) {
        if (provider.vehicleType === 'Compatible') continue;
        for (const leaf of provider.proxies || []) {
            if (typeof leaf?.name !== 'string' || !leaf.name || leaf.all || leaf.now) continue;
            leaves.set(leaf.name, leaves.has(leaf.name) ? null : {id, leaf});
        }
    }
    return leaves;
}

/** mihomo controller 客户端（带 secret）。 */
function controller(settings) {
    function request(method, pathname, body, timeoutMs = 6000) {
        return new Promise((resolve, reject) => {
            const data = body ? JSON.stringify(body) : '';
            const req = http.request({
                host: '127.0.0.1', port: Number(settings.controllerPort), path: pathname, method, timeout: timeoutMs,
                headers: { Authorization: `Bearer ${settings.secret}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
            }, res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
                    if (res.statusCode >= 400) reject(Object.assign(new Error(`controller ${method} ${pathname} → HTTP ${res.statusCode} ${text.slice(0, 200)}`), {statusCode:res.statusCode}));
                    else resolve(json);
                });
            });
            req.on('timeout', () => req.destroy(new Error('controller 超时')));
            req.on('error', reject);
            req.end(data);
        });
    }
    const enc = encodeURIComponent;
    // Share a single provider read with parallel overview() and immediately
    // following lines() calls. Do not retain health or selection snapshots.
    let batch, listing = 0;
    const routes = new Map();
    function release(view) {
        setImmediate(() => { if (!listing && batch === view) batch = null; });
    }
    function providers(timeoutMs) {
        if (batch) return batch.promise;
        const view = batch = {promise: request('GET', '/providers/proxies', null, timeoutMs)};
        const done = () => { view.done = true; release(view); };
        view.promise.then(done, done);
        return view.promise;
    }
    async function proxies(timeoutMs = 6000) {
        const deadline = Date.now() + timeoutMs;
        if (!listing && batch?.done) batch = null;
        listing++;
        try {
            const view = await request('GET', '/proxies', null, timeoutMs);
            const all = view.proxies;
            routes.clear();
            if (!Object.values(all).some(p => Array.isArray(p?.all) && p.all.some(name => !Object.hasOwn(all,name)))) return view;
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new Error('controller 超时');
            const leaves = providerLeaves(await providers(remaining));
            for (const [name, entry] of leaves) {
                if (!entry || Object.hasOwn(all,name)) continue;
                routes.set(name,entry.id);
                Object.defineProperty(all, name, {value:entry.leaf, enumerable:true, writable:true, configurable:true});
            }
            return view;
        } finally {
            listing--;
            if (batch) release(batch);
        }
    }
    function call(method, pathname, body, timeoutMs) {
        // The watchdog reads this endpoint directly with a shared deadline.
        if (method === 'GET' && pathname === '/proxies') return proxies(timeoutMs);
        if (method !== 'GET') { routes.clear(); batch = null; }
        return request(method, pathname, body, timeoutMs);
    }
    async function single(name, query = '', timeoutMs = 6000) {
        const deadline = Date.now() + timeoutMs;
        if (!routes.has(name)) {
            try {
                return await request('GET', '/proxies/' + enc(name) + (query ? '/delay' + query : ''), null, timeoutMs);
            } catch (error) {
                if (error.statusCode !== 404) throw error;
                const entry = providerLeaves(await providers(Math.max(1,deadline-Date.now()))).get(name);
                if (entry === null) throw new Error('多份订阅包含同名节点，无法确定线路');
                if (!entry) throw error;
                routes.set(name,entry.id);
                if (!query) return entry.leaf;
            }
        }
        const path = '/providers/proxies/' + enc(routes.get(name)) + '/' + enc(name);
        return request('GET', path + (query ? '/healthcheck' + query : ''), null, Math.max(1,deadline-Date.now()));
    }
    return {
        call,
        version: (timeoutMs = 3000) => call('GET', '/version', null, timeoutMs),
        proxies, proxy: name => single(name),
        select: (group, name) => call('PUT', `/proxies/${enc(group)}`, { name }),
        delay: (name, url, timeout = 5000, expected) => single(name, `?url=${enc(url)}&timeout=${timeout}${expected ? `&expected=${enc(expected)}` : ''}`, timeout + 2000),
        groupDelay: (name, url, timeout = 5000, expected) => call('GET', `/group/${enc(name)}/delay?url=${enc(url)}&timeout=${timeout}${expected ? `&expected=${enc(expected)}` : ''}`, null, timeout + 8000),
        providers: () => providers(),
        refreshProvider: name => call('PUT', `/providers/proxies/${enc(name)}`, null, 30000),
        connections: () => call('GET', '/connections'),
        closeConnection: id => call('DELETE', `/connections/${enc(id)}`),
        closeAllConnections: () => call('DELETE', '/connections'),
        async flushConnections({ chains } = {}) {
            if (!Array.isArray(chains) || !chains.length) {
                const live = await call('GET', '/connections').catch(() => null);
                const count = live?.connections?.length || 0;
                await call('DELETE', '/connections');
                return { closed: count, mode: 'all' };
            }
            const targets = new Set(chains.filter(Boolean));
            const live = await call('GET', '/connections');
            const matched = (live?.connections || []).filter(c => (c.chains || []).some(hop => targets.has(hop)));
            await Promise.allSettled(matched.map(c => call('DELETE', `/connections/${enc(c.id)}`)));
            return { closed: matched.length, mode: 'filtered' };
        },
    };
}

async function healthy(settings, timeoutMs = 3000) {
    try { return Boolean(await controller(settings).version(timeoutMs)); } catch { return false; }
}

module.exports = { DEFAULT_SUB_USER_AGENT, tcpOpen, tunnel, probeViaProxy, probeDirect, httpsGet, controller, healthy };
