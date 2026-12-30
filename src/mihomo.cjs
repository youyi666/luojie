'use strict';
/**
 * mihomo 进程生命周期。延续实验包修过的坑：
 *  - 进程活着 ≠ 健康：复用前必须 controller /version 应答；冷启动后再探一次，不应答就报错，不假装成功。
 *  - pid 文件会丢：按「可执行文件完整路径 == 本项目 bin/mihomo.exe」找孤儿；别人的 mihomo（含 Clash Verge 的 verge-mihomo）绝不碰。
 *  - PID 会被系统复用：pid 文件记 pid + 路径 + 启动时间，三项都对上才算自己的。
 *  - mihomo detached 启动，不随守护进程/面板退出（面板被静默杀掉过，网络不能跟着断）。
 *  - stop 前审计依赖（活跃客户端 / 三级代理环境变量 / git 全局代理），有依赖默认拒绝。
 *  - 用户主动 stop 时写 intent=stopped，看门狗据此不自愈。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { PATHS, ensureDirs, readJson, writeJson, assertPortsAllowed } = require('./settings.cjs');
const { tcpOpen, healthy } = require('./net.cjs');
const win = require('./winproc.cjs');
const { validate, GEO_FILES } = require('./validate.cjs');

const samePath = (a, b) => Boolean(a && b) && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function setIntent(intent, reason) {
    writeJson(PATHS.intent, { intent, reason: reason || null, at: new Date().toISOString() });
}

function getIntent() {
    return readJson(PATHS.intent, { intent: 'unknown' });
}

/** pid 文件里记的进程现在还是不是我们那个 mihomo。 */
function isOwned(rec, p) {
    if (!p || !samePath(p.path, PATHS.bin)) return false;
    return !(rec.created && p.created && Math.abs(new Date(rec.created) - new Date(p.created)) > 5000);
}

function ownedProcess() {
    const rec = readJson(PATHS.mihomoPid, null);
    if (!rec || !rec.pid) return null;
    const p = win.processById(rec.pid);
    return isOwned(rec, p) ? p : null;
}

async function ownedProcessAsync() {
    const rec = readJson(PATHS.mihomoPid, null);
    if (!rec || !rec.pid) return null;
    const p = await win.processByIdAsync(rec.pid);
    return isOwned(rec, p) ? p : null;
}

/** 所有路径等于本项目内核的 mihomo 进程（含 pid 文件丢失后的孤儿）。 */
function ownedByPath() {
    return win.processes(path.basename(PATHS.bin)).filter(p => samePath(p.path, PATHS.bin));
}

async function status(settings) {
    // 守护进程每几秒调一次，全程不能有同步子进程（见 winproc.runPsAsync 的说明）
    const [own, mixedOpen, ok] = await Promise.all([ownedProcessAsync(), tcpOpen(Number(settings.mixedPort)), healthy(settings)]);
    let listenerNote = null;
    if (mixedOpen && !own) {
        const pids = win.listenerPids(settings.mixedPort);
        const others = pids.map(pid => win.processById(pid)).filter(Boolean);
        listenerNote = others.map(p => `${p.name} (PID ${p.pid})`).join(', ') || null;
    }
    return { running: Boolean(own), pid: own ? own.pid : null, mixedPort: Number(settings.mixedPort), controllerPort: Number(settings.controllerPort), mixedOpen, healthy: ok, foreignListener: listenerNote, intent: getIntent() };
}

/** 依赖审计：哪些东西还在靠这个端口上网。 */
function dependencies(settings) {
    const port = Number(settings.mixedPort);
    const re = new RegExp(`(127\\.0\\.0\\.1|localhost):${port}(/|$)`);
    const deps = [];
    const own = ownedProcess();
    const rows = win.netstat();
    for (const pid of win.clientPids(port, rows)) {
        if (own && pid === own.pid) continue;
        const p = win.processById(pid);
        deps.push(`活跃客户端：${p ? p.name : '未知进程'} (PID ${pid})`);
    }
    for (const scope of ['User', 'Machine']) {
        const env = win.getEnv(scope, ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']);
        for (const [k, v] of Object.entries(env)) if (v && re.test(v)) deps.push(`${scope} 环境变量：${k}=${v}`);
    }
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
        if (process.env[k] && re.test(process.env[k])) deps.push(`当前进程环境变量：${k}=${process.env[k]}`);
    }
    for (const k of ['http.proxy', 'https.proxy']) {
        const v = win.gitGlobal(k);
        if (v && re.test(v)) deps.push(`git 全局代理：${k}=${v}`);
    }
    const sys = win.systemProxy();
    if (sys && sys.enable === 1 && sys.server.includes(`:${port}`)) deps.push(`Windows 系统代理：${sys.server}`);
    return [...new Set(deps)];
}

/** 外层代理套娃检测：Clash Verge 的系统代理/TUN 还开着时，本实例出站可能再绕一层，专线入口会拒绝。只警告。 */
function outerProxyWarnings() {
    const warnings = [];
    const sys = win.systemProxy();
    if (sys && sys.enable === 1 && /:7897\b/.test(sys.server)) warnings.push(`Windows 系统代理指向 Clash Verge（${sys.server}），如节点握手失败先关掉它`);
    try {
        const verge = win.processes('verge-mihomo.exe').concat(win.processes('verge-mihomo-alpha.exe'));
        if (verge.length) {
            const cfg = path.join(process.env.APPDATA || '', 'io.github.clash-verge-rev.clash-verge-rev', 'config.yaml');
            if (fs.existsSync(cfg) && /^tun:\s*\n(?:\s+.*\n)*?\s+enable:\s*true/m.test(fs.readFileSync(cfg, 'utf8'))) {
                warnings.push('Clash Verge 正在运行且开着 TUN，本实例出站会被它再代理一层（套娃），如节点握手 EOF 先关 TUN');
            }
        }
    } catch { /* 只是提示 */ }
    return warnings;
}

function copyGeoAssets() {
    ensureDirs();
    const appdata = process.env.APPDATA || '';
    const sources = [
        path.join(appdata, 'io.github.clash-verge-rev.clash-verge-rev'),
        path.join(appdata, 'un.un.clashrev'),
        path.join(process.env.LOCALAPPDATA || '', 'un.un.clashrev'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Clash Verge', 'resources'),
    ];
    const copied = [];
    for (const dir of sources) {
        for (const name of Object.keys(require('./integrity.cjs').pins).slice(1)) {
            const src = path.join(dir, name);
            const dest = path.join(PATHS.runtime, name);
            if (fs.existsSync(src) && !fs.existsSync(dest)) { require('./integrity.cjs').verify(src,name); fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL); copied.push(name); }
        }
    }
    return copied;
}

async function stopPid(pid, port) {
    win.kill(pid);
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && (await tcpOpen(port))) await sleep(300);
}

/**
 * 启动或复用。返回 { action: 'reused'|'started'|'restarted', pid, notes[] }。
 * 不负责生成配置；调用方先 build + validate（ready 流程里会做）。
 */
async function start(settings, { skipValidate = false, cancelled } = {}) {
    assertPortsAllowed(settings);
    ensureDirs();
    if (!fs.existsSync(PATHS.bin)) throw new Error(`找不到 mihomo 内核：${PATHS.bin}（先跑 adp setup）`);
    if (!fs.existsSync(PATHS.config)) throw new Error('配置还没生成（adp build）');
    const notes = [...copyGeoAssets().map(n => `复制运行时数据 ${n}`), ...outerProxyWarnings().map(w => `警告：${w}`)];
    const port = Number(settings.mixedPort);

    require('./integrity.cjs').verifyRuntime();
    if (!skipValidate) {
        const v = cancelled ? await require('./validate.cjs').validateForRecovery() : validate();
        if (cancelled?.()) throw new Error('Recovery cancelled during validation');
        if (!v.ok) throw new Error(`配置校验没过，未启动：\n  - ${v.errors.join('\n  - ')}`);
    }

    const own = ownedProcess();
    if (own) {
        if (await healthy(settings)) {
            setIntent('running', 'start: reused');
            return { action: 'reused', pid: own.pid, notes };
        }
        notes.push(`PID ${own.pid} 活着但 controller 不应答（僵尸），杀掉重启`);
        await stopPid(own.pid, port);
    }
    for (const orphan of ownedByPath()) {
        notes.push(`清理孤儿 mihomo PID ${orphan.pid}（pid 文件丢失或不匹配）`);
        await stopPid(orphan.pid, port);
    }
    fs.rmSync(PATHS.mihomoPid, { force: true });

    if (await tcpOpen(port)) {
        const holders = win.listenerPids(port).map(pid => win.processById(pid)).filter(Boolean).map(p => `${p.name} (PID ${p.pid}, ${p.path || '路径不可读'})`);
        throw new Error(`端口 ${port} 被别的程序占着：${holders.join(', ') || '未知'}。拒绝启动，也不会去杀它`);
    }
    if (await tcpOpen(Number(settings.controllerPort))) throw new Error(`controller 端口 ${settings.controllerPort} 被别的程序占着`);

    require('./integrity.cjs').verifyRuntime();
    // Windows PowerShell 5 下 Path/PATH 会重复，直接传给子进程会出问题；去重成一个 Path
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (/^path$/i.test(k)) { env.Path = env.Path || v; continue; }
        env[k] = v;
    }
    const child = spawn(PATHS.bin, ['-d', PATHS.runtime, '-f', PATHS.config], { cwd: PATHS.runtime, detached: true, stdio: 'ignore', windowsHide: true, env });
    child.unref();
    const pid = child.pid;
    await sleep(300);
    const info = win.processById(pid);
    writeJson(PATHS.mihomoPid, { pid, path: PATHS.bin, created: info ? info.created : new Date().toISOString(), startedAt: new Date().toISOString() });

    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
        if (!win.processById(pid)) {
            fs.rmSync(PATHS.mihomoPid, { force: true });
            throw new Error(`mihomo 启动后退出了，看 ${path.join(PATHS.logs, 'mihomo.log')} 末尾`);
        }
        if ((await tcpOpen(port)) && (await healthy(settings))) break;
        await sleep(500);
    }
    if (!(await tcpOpen(port))) throw new Error(`mihomo 30 秒内没有打开端口 ${port}`);
    if (!(await healthy(settings))) throw new Error(`端口 ${port} 开了但 controller ${settings.controllerPort} 不应答（PID ${pid}），可能卡在初始化，看 data/logs/mihomo.log`);
    setIntent('running', 'start');
    return { action: own ? 'restarted' : 'started', pid, notes };
}

async function stop(settings, { force = false, preserveIntent = false } = {}) {
    const deps = dependencies(settings);
    if (deps.length && !force) return { stopped: false, refused: true, dependencies: deps };
    // An internal restart must stay retryable if rebuilding or launching fails.
    if (!preserveIntent) setIntent('stopped', force && deps.length ? `force; deps: ${deps.join('; ')}` : 'stop');
    const port = Number(settings.mixedPort);
    const killed = [];
    const own = ownedProcess();
    if (own) { await stopPid(own.pid, port); killed.push(own.pid); }
    for (const orphan of ownedByPath()) { await stopPid(orphan.pid, port); killed.push(orphan.pid); }
    fs.rmSync(PATHS.mihomoPid, { force: true });
    return { stopped: true, killed, dependencies: deps };
}

function logTail(lines = 80) {
    const file = path.join(PATHS.logs, 'mihomo.log');
    if (!fs.existsSync(file)) return '';
    const stat = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    const size = Math.min(stat.size, 256 * 1024);
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, stat.size - size);
    fs.closeSync(fd);
    return require('./redact.cjs').redact(buf.toString('utf8')).split(/\r?\n/).slice(-lines).join('\n');
}

module.exports = { start, stop, status, dependencies, outerProxyWarnings, copyGeoAssets, setIntent, getIntent, ownedProcess, logTail };
