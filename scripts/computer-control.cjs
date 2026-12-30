'use strict';
const path = require('path');
const { PATHS, loadSettings, readJson } = require('../src/settings.cjs');
const daemon = require('../src/daemon.cjs');
const win = require('../src/winproc.cjs');
const { execFile } = require('child_process');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function ensurePanel(settings, requireAdmin = false) {
    const state = await daemon.inspect(settings);
    if (state.state === 'outdated' || (requireAdmin && state.state === 'current' && state.elevated === false)) {
        const saved = readJson(PATHS.daemonPid, {}), p = await win.processByIdAsync(saved.pid);
        const entry = path.join(PATHS.root, 'src', 'server.cjs').toLowerCase();
        if (settings.aiGuard?.enabled || settings.fullComputer || !p || !daemon.ownsProjectPanel(p) || !p.cmd.toLowerCase().includes(entry)) throw new Error('Existing panel identity changed; refusing to stop it.');
        win.kill(saved.pid);
        for (let i = 0; i < 40; i++) { if ((await daemon.inspect(settings)).state === 'absent') break; await sleep(250); }
    }
    return daemon.ensure(settings);
}
async function main() {
    const action = process.argv[2] || 'start', s = loadSettings();
    if (!['start', 'stop', 'panel'].includes(action)) throw new Error('Expected start, stop or panel.');
    await ensurePanel(s, action !== "panel");
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', await require("../src/panel-auth.cjs").panelUrl(s.uiPort)], { windowsHide: true }, () => {});
    if (action !== 'panel') {
        const result = await new Promise((resolve, reject) => {
            const req = require('http').request({ host: '127.0.0.1', port: s.uiPort, path: `/api/computer/${action}`, method: 'POST', headers: { ...require('../src/panel-auth.cjs').header(s.uiPort), 'X-ADP': '1', 'Content-Type': 'application/json' }, timeout: 180000 }, res => {
                let body = ''; res.setEncoding('utf8'); res.on('data', c => { body += c; });
                res.on('end', () => { try { const r = JSON.parse(body); r.ok ? resolve(r.data) : reject(new Error(r.error)); } catch (e) { reject(e); } });
            });
            req.on('error', reject); req.on('timeout', () => req.destroy(new Error('Operation timed out; use the panel to check recovery.'))); req.end('{}');
        });
        console.log(result.message);
        if (result.conflict) process.exitCode = 1;
    }
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { ensurePanel };
