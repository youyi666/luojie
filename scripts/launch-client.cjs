'use strict';
const fs = require('node:fs'), path = require('node:path');
const { execFile } = require('node:child_process');
const { loadSettings } = require('../src/settings.cjs');
const { ensurePanel } = require('./computer-control.cjs');

function windowCommand(url, { env = process.env, exists = fs.existsSync } = {}) {
    const browsers = [
        path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ];
    const browser = browsers.find(exists);
    return browser ? { file: browser, args: [`--app=${url}`, '--new-window'] }
        : { file: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] };
}
async function panelRequest(settings, endpoint, body, timeoutMs = 5000) {
    const result = await fetch(`http://127.0.0.1:${settings.uiPort}/api/${endpoint}`, {
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
        headers: { ...require('../src/panel-auth.cjs').header(settings.uiPort), 'Content-Type':'application/json', 'X-ADP':'1' },
        redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    });
    const value = await result.json();
    if (!value.ok) throw new Error(value.error || '面板服务尚未就绪');
    return value.data;
}
async function launchClient(deps = {}) {
    const settings = (deps.settings || loadSettings)();
    const request = deps.request || panelRequest;
    // A version reload may recreate the AI gate. Preserve an already approved
    // connection, without enabling the full-computer switch or undoing a pause.
    const before = await request(settings, 'guard').catch(() => null);
    const panel = await (deps.ensurePanel || ensurePanel)(settings);
    const url = deps.request ? `http://127.0.0.1:${settings.uiPort}/#/home` : await require("../src/panel-auth.cjs").panelUrl(settings.uiPort);
    const command = (deps.windowCommand || windowCommand)(url);
    await (deps.open || ((file, args) => new Promise((resolve, reject) => {
        const child = execFile(file, args, { windowsHide: true }, () => {});
        child.once('spawn', resolve); child.once('error', reject);
        child.unref();
    })))(command.file, command.args);
    if (panel.action !== 'reused' && before?.allowed && before.config?.enabled) {
        const current = await request(settings, 'guard').catch(() => null);
        const same = current?.config?.node === before.config.node && current?.config?.expectedIp === before.config.expectedIp;
        if (same) await request(settings, 'access/applications/check', {}, 60000).catch(() => {});
    }
    return { opened: true, url:url.split("#")[0], check: await request(settings, 'startup/check').catch(() => null) };
}
if (require.main === module) launchClient().then(result => console.log(JSON.stringify({ opened: result.opened, ready: result.check?.ready, issues: result.check?.issues }))).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { launchClient, windowCommand };
