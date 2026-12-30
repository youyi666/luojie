'use strict';
/**
 * 给 AI 工具注入代理。默认走进程级（只影响新起的子进程，不改系统代理、不改 User 环境）。
 * 必须改 User 级时（Codex Desktop 这类不从父进程继承环境的 GUI），先备份、可一键还原；临时桥接模式拉起后立即还原。
 * 经验：
 *  - 已经在跑的进程吃不到新环境变量——验收只看新起的进程，旧 Codex/旧浏览器不算数。
 *  - 大写小写两套都设（有的工具只认小写）。NO_PROXY 用 CIDR 写法：curl 不认 100.* 通配，访问 tailnet 会被代理截胡返回 502。
 *  - Gemini 只认 GEMINI_PROXY；Node 22 的 fetch 不读代理变量（Node 24+ 可用 NODE_USE_ENV_PROXY=1）。
 *  - 深信服设的 SSLKEYLOGFILE 指向无写权限的文件，会让 Python HTTPS 报 PermissionError，子进程里去掉即可。
 *  - 长期把 User 级 HTTP_PROXY 指向一个会死的端口会污染之后启动的所有进程，所以持久模式要显式选，且看门狗会巡检漂移。
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { PATHS, loadTools, readJson, writeJson, ensureDirs } = require('./settings.cjs');
const win = require('./winproc.cjs');

const USER_ENV_STATE = path.join(PATHS.state, 'user-env.json');
const GIT_STATE = path.join(PATHS.state, 'git-proxy.json');
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function proxyUrl(settings) {
    return `http://127.0.0.1:${Number(settings.aiGuard?.enabled ? settings.aiGuard.port || 19100 : settings.mixedPort)}`;
}

/** 返回 { set: {k:v}, unset: [k] }。tool 可选，用来加专属变量。 */
function proxyEnv(settings, { tool, stripSslKeyLog = settings.stripSslKeyLog, client = true } = {}) {
    const url = proxyUrl(settings);
    const noProxy = (settings.aiGuard?.enabled ? require('./settings.cjs').DEFAULTS.noProxy : settings.noProxy).join(',');
    const set = {
        HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url,
        http_proxy: url, https_proxy: url, all_proxy: url,
        NO_PROXY: noProxy, no_proxy: noProxy,
        ADP_PROXY_URL: url,
        NODE_USE_ENV_PROXY: '1', // Node 24+ 的 fetch 才会读代理变量；旧版本忽略，无副作用
    };
    const tools = tool ? loadTools().filter(t => t.id === tool) : loadTools();
    if (tool && !tools.length) throw new Error(`没有这个工具：${tool}（可选：${loadTools().map(t => t.id).join(', ')}）`);
    for (const t of tools) for (const k of t.extraEnv || []) set[k] = url;
    // Client-only values must never enter User registry / computer snapshots.
    if (client) Object.assign(set, clientEnvironment(settings));
    const unset = stripSslKeyLog ? ['SSLKEYLOGFILE'] : [];
    return { set, unset };
}

function browserOpener() {
    // BROWSER is a command on some CLIs and a path on others. A quoted Node
    // command supports paths with spaces without sending the URL through cmd.
    return `"${process.execPath}" "${path.join(PATHS.root, 'scripts', 'safe-browser-opener.cjs')}"`;
}
function clientEnvironment(settings) {
    const c = require('./settings.cjs').validateClientEnv(settings.clientEnv);
    const env = { BROWSER: browserOpener() };
    if (c.timezone) env.TZ = c.timezone;
    if (c.lang) { env.LANG = c.lang; env.LC_ALL = c.lang; }
    if (c.disableTelemetry) Object.assign(env, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' });
    return env;
}

function childEnv(settings, opts) {
    const { set, unset } = proxyEnv(settings, opts);
    // 先去掉继承来的同名变量（不区分大小写），再统一写入，避免旧值和新值以不同大小写并存
    const drop = new Set([...Object.keys(set), ...unset].map(k => k.toLowerCase()));
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (/^path$/i.test(k)) { env.Path = env.Path || v; continue; }
        if (drop.has(k.toLowerCase())) continue;
        env[k] = v;
    }
    return Object.assign(env, set);
}

function snippet(settings, shell = 'powershell', opts = {}) {
    const { set, unset } = proxyEnv(settings, opts);
    const lines = [];
    if (shell === 'powershell') {
        for (const [k, v] of Object.entries(set)) lines.push(`$env:${k}='${v}'`);
        for (const k of unset) lines.push(`Remove-Item Env:\\${k} -ErrorAction SilentlyContinue`);
        lines.push(`# 还原：${Object.keys(set).concat(unset).map(k => `Remove-Item Env:\\${k}`).join('; ')}`);
    } else if (shell === 'cmd') {
        for (const [k, v] of Object.entries(set)) lines.push(`set ${k}=${v}`);
        for (const k of unset) lines.push(`set ${k}=`);
    } else {
        for (const [k, v] of Object.entries(set)) lines.push(`export ${k}='${v}'`);
        for (const k of unset) lines.push(`unset ${k}`);
        lines.push(`# 还原：unset ${Object.keys(set).join(' ')}`);
    }
    return lines.join('\n');
}

function resolveCommand(cmd) {
    if (path.isAbsolute(cmd) || cmd.includes('\\') || cmd.includes('/')) return cmd;
    const r = spawnSync('where.exe', [cmd], { encoding: 'utf8', windowsHide: true });
    const hits = (r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).filter(p => !/\\WindowsApps\\/i.test(p));
    return hits.find(p => /\.(exe|cmd|bat)$/i.test(p)) || hits[0] || cmd;
}

/** 进程级运行：stdio 继承，退出码透传。 */
function run(settings, cmd, args = [], opts = {}) {
    const file = resolveCommand(cmd);
    const env = childEnv(settings, opts);
    const shell = /\.(cmd|bat)$/i.test(file);
    return new Promise((resolve, reject) => {
        const child = spawn(file, args, { stdio: 'inherit', env, cwd: opts.cwd || process.cwd(), shell, windowsHide: false });
        child.on('error', reject);
        child.on('exit', code => resolve(code == null ? 1 : code));
    });
}

/** 开一个新的 PowerShell 窗口，里面的环境已经带代理：在里面跑 claude / codex / gemini 即可。 */
async function openTerminal(settings, { cwd, tool } = {}, deps = {}) {
    await (deps.assertGuard || require('./ai-guard.cjs').assertReady)(settings);
    const env = childEnv(settings, { tool });
    const banner = `Write-Host '[ai-dev-proxy] 本窗口已注入代理 ${proxyUrl(settings)}（只影响这个窗口及其子进程）' -ForegroundColor Green`;
    const child = (deps.spawn || spawn)(path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
        ['-NoExit','-NoLogo','-NoProfile','-EncodedCommand',Buffer.from(banner,'utf16le').toString('base64')], {
        env, cwd: cwd || process.env.USERPROFILE, detached: true, stdio: 'ignore', windowsHide: true,
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => reject(new Error('终端未能启动'))); });
    child.unref();
    return { opened: true, cwd: cwd || process.env.USERPROFILE };
}

function backupUserEnv() {
    ensureDirs();
    const file = path.join(PATHS.backups, `user-env-${stamp()}.json`);
    const values = win.getEnv('User', [...win.PROXY_VARS, 'GEMINI_PROXY']);
    writeJson(file, { at: new Date().toISOString(), values });
    return file;
}

function userEnvMap(settings) {
    const { set } = proxyEnv(settings, { stripSslKeyLog: false, client: false });
    // 只写备份/还原清单里有的变量，否则还原后会残留
    delete set.ADP_PROXY_URL;
    delete set.NODE_USE_ENV_PROXY;
    return set;
}

/** 持久写入 User 级代理变量（先备份）。 */
function applyUserEnv(settings) {
    const backup = backupUserEnv();
    win.setUserEnv(userEnvMap(settings));
    writeJson(USER_ENV_STATE, { applied: true, mode: 'persistent', backup, proxy: proxyUrl(settings), at: new Date().toISOString() });
    return { backup, note: '只对之后新启动的程序生效；已开着的 VS Code / Codex / 终端要重开' };
}

function restoreUserEnv(file) {
    const state = readJson(USER_ENV_STATE, {});
    const backup = file || state.backup || latestBackup('user-env-');
    if (!backup || !fs.existsSync(backup)) throw new Error('没有可用的 User 环境变量备份');
    const { values } = readJson(backup, {});
    const map = {};
    for (const k of [...win.PROXY_VARS, 'GEMINI_PROXY']) map[k] = values && values[k] != null ? values[k] : null;
    win.setUserEnv(map);
    writeJson(USER_ENV_STATE, { applied: false, restoredFrom: backup, at: new Date().toISOString() });
    return { restoredFrom: backup };
}

function latestBackup(prefix) {
    if (!fs.existsSync(PATHS.backups)) return null;
    const f = fs.readdirSync(PATHS.backups).filter(n => n.startsWith(prefix)).sort().pop();
    return f ? path.join(PATHS.backups, f) : null;
}

function userEnvState() {
    return readJson(USER_ENV_STATE, { applied: false });
}

/** git 不支持代理 fallback，写之前确认端口真的活着，并备份原值。 */
function applyGitProxy(settings, { alive }) {
    if (!alive) throw new Error('代理端口没在服务，不写 git 代理（写一个死端口会让 push/pull 全挂）');
    ensureDirs();
    const before = { 'http.proxy': win.gitGlobal('http.proxy'), 'https.proxy': win.gitGlobal('https.proxy') };
    const state = readJson(GIT_STATE, null);
    if (!state || !state.applied) writeJson(GIT_STATE, { applied: true, before, at: new Date().toISOString() });
    win.setGitGlobal('http.proxy', proxyUrl(settings));
    win.setGitGlobal('https.proxy', proxyUrl(settings));
    return { before };
}

function restoreGitProxy() {
    const state = readJson(GIT_STATE, null);
    if (!state || !state.applied) throw new Error('没有由本工具写入的 git 代理可还原');
    for (const [k, v] of Object.entries(state.before)) win.setGitGlobal(k, v);
    writeJson(GIT_STATE, { applied: false, restored: state.before, at: new Date().toISOString() });
    return { restored: state.before };
}

function findCodexCli() {
    const ext = path.join(process.env.USERPROFILE || '', '.vscode', 'extensions');
    if (fs.existsSync(ext)) {
        const dirs = fs.readdirSync(ext).filter(n => /^openai\.chatgpt-.*-win32-x64$/.test(n)).sort().reverse();
        for (const d of dirs) {
            const p = path.join(ext, d, 'bin', 'windows-x86_64', 'codex.exe');
            if (fs.existsSync(p)) return p;
        }
    }
    const sandbox = path.join(process.env.USERPROFILE || '', '.codex', '.sandbox-bin', 'codex.exe');
    if (fs.existsSync(sandbox)) return sandbox;
    const r = resolveCommand('codex');
    return r !== 'codex' && !/\\WindowsApps\\/i.test(r) ? r : null;
}

/** 使用当前 Windows 应用登记入口，兼容 ChatGPT.exe 外壳与独立 codex.exe 后台。 */
async function launchCodexDesktop(settings, opts = {}) {
    return require('./clients.cjs').launchDesktop(settings, opts);
}
module.exports = { proxyUrl, proxyEnv, childEnv, snippet, run, openTerminal, applyUserEnv, restoreUserEnv, userEnvState, applyGitProxy, restoreGitProxy, launchCodexDesktop, findCodexCli, resolveCommand, clientEnvironment, browserOpener };
