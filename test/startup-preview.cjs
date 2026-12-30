'use strict';
// Isolated first-run UI fixture; no requests are sent to the production API.
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const fixture = require('./network-ui-fixtures.cjs')();
const { DEFAULTS } = require('../src/settings.cjs');
const check = require('../src/startup-check.cjs').createStartupCheck({ exists: () => false, access: () => {}, platform: 'win32',
    subscriptions: () => [], elevated: async () => false, live: async () => ({ guard: fixture.guard, computer: fixture.access.integration.computer }) });
fixture.network.engine = { healthy: false, running: false };
fixture.network.subscriptions = [];
const root = path.resolve(__dirname, '../ui');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('Cache-Control', 'no-store');
    if (url.pathname.startsWith('/api/')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        if (req.method !== 'GET') return res.end(JSON.stringify({ ok: false, error: '首次使用测试预览，不修改本机设置' }));
        const values = { '/api/network/overview': fixture.network, '/api/access/status': { ...fixture.access, residential: { ...fixture.residential, guard: fixture.guard } },
            '/api/residential': fixture.residential, '/api/guard': fixture.guard, '/api/guard/apps': [], '/api/network/lines': fixture.lines,
            '/api/maintenance': fixture.maintenance, '/api/status': { coreInstalled: false, userEnv: {} } };
        const data = url.pathname === '/api/startup/check' ? await check({ ...DEFAULTS, aiGuard: { enabled: false } }) : values[url.pathname];
        if (!data) { res.writeHead(404); return res.end(JSON.stringify({ ok: false, error: '此预览未提供该操作' })); }
        return res.end(JSON.stringify({ ok: true, data }));
    }
    const file = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
    res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream'); res.end(fs.readFileSync(file));
});
server.listen(0, '127.0.0.1', () => console.log(`First-run preview: http://127.0.0.1:${server.address().port}/`));
