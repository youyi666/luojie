'use strict';
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { PATHS, readJson, writeJson } = require('./settings.cjs');
const locks = new Set();
const PRIVACY_ARGS = [
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
    '--disable-quic', '--disable-extensions',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--enforce-webrtc-ip-permission-check', '--no-first-run', '--no-default-browser-check',
];
function location(settings, browser, options, dataDir = PATHS.data) {
    const root = path.resolve(dataDir, 'browser-profiles');
    const base = `${browser}-${settings.aiGuard?.enabled ? 'protected-' + Number(settings.aiGuard.port || 19100) : Number(settings.mixedPort)}`;
    const selection = path.join(root, `${base}.current.json`);
    const selected = readJson(selection, {}).name;
    const name = options.fresh ? `${base}-${randomUUID()}` : typeof selected === 'string' && (selected === base || new RegExp(`^${base}-[a-f0-9-]{36}$`).test(selected)) ? selected : base;
    return { profile: path.join(root, name), root, selection, name, base };
}
function assertOwnedPath(plan) {
    const root = path.resolve(plan.root), target = path.resolve(plan.profile);
    if (path.dirname(target) !== root || !/^(edge|chrome)-(protected-)?\d+(?:-[a-f0-9-]{36})?$/.test(path.basename(target))) throw new Error('沙盒路径越界，未清理');
    // Reject junctions/symlinks under the configured data directory, including
    // nested profile links. Never recursively delete through a reparse point.
    for (const dir of [root, target]) if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw new Error('沙盒目录包含链接，未清理');
    if (fs.existsSync(root) && fs.existsSync(target) && path.dirname(fs.realpathSync(target)).toLowerCase() !== fs.realpathSync(root).toLowerCase()) throw new Error('沙盒真实路径越界，未清理');
}
function usesProfile(process, profile) {
    const match = String(process.cmd || '').match(/(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"]+)))/i);
    return Boolean(match && path.resolve(match[1] || match[2] || match[3] || match[4]).toLowerCase() === path.resolve(profile).toLowerCase());
}
async function assertCompatible(plan, deps = {}) {
    const marker = readJson(path.join(plan.profile, 'adp-owner.json'), null);
    if (marker && marker.root !== PATHS.root) throw new Error('此沙盒属于其它项目，请使用 --fresh');
    const processes = await (deps.processes || require('./winproc.cjs').processesAsync)();
    const required = [...PRIVACY_ARGS, `--proxy-server=${plan.proxy}`, ...plan.args.filter(a=>/^--(?:lang|accept-lang)=/.test(a))];
    const related = processes.filter(p=>usesProfile(p, plan.profile));
    const main = related.filter(p=>!/(?:^|\s)"?--type(?:=|\s)/i.test(String(p.cmd)));
    if ((related.length && !main.length) || main.some(p=>!required.every(flag=>String(p.cmd).includes(flag)))) throw new Error('当前沙盒仍有使用旧保护参数的浏览器进程，请完全关闭后重开，或使用 --fresh');
    return { running: main.length > 0 };
}
function initializePreferences(plan, { running = false } = {}) {
    assertOwnedPath(plan);
    const directory = path.join(plan.profile, 'Default'), file = path.join(directory, 'Preferences');
    for (const target of [directory, file]) {
        try { if (fs.lstatSync(target).isSymbolicLink()) throw new Error('沙盒首选项包含目录或文件链接，未写入'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    let previous = {};
    if (fs.existsSync(file)) {
        try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch { throw new Error('沙盒首选项损坏，请使用 --fresh 或关闭沙盒后重置'); }
        if (!previous || typeof previous !== 'object' || Array.isArray(previous) || (previous.intl !== undefined && (!previous.intl || typeof previous.intl !== 'object' || Array.isArray(previous.intl)))) throw new Error('沙盒首选项格式无效，请使用 --fresh 或重置');
    }
    const intl = require('./browser-locale.cjs').sandboxPreferences(previous.intl);
    if (running) {
        if (previous.intl?.accept_languages !== intl.accept_languages || previous.intl?.selected_languages !== intl.selected_languages) {
            throw new Error('当前沙盒仍在运行且语言首选项不符，请完全关闭后重开，或使用 --fresh');
        }
        return;
    }
    writeJson(file, { ...previous, intl });
}
async function reset(plan, deps = {}) {
    assertOwnedPath(plan);
    if (!fs.existsSync(plan.profile)) return;
    const marker = readJson(path.join(plan.profile, 'adp-owner.json'), {});
    if (marker.root !== PATHS.root) throw new Error('此配置目录缺少本项目所有权标记，请使用 --fresh 新建沙盒');
    const processes = await (deps.processes || require('./winproc.cjs').processesAsync)();
    if (processes.some(p => usesProfile(p, plan.profile))) throw new Error('请先关闭使用此沙盒的全部浏览器窗口和后台进程，再重置；也可使用 --fresh');
    assertOwnedPath(plan);
    fs.rmSync(plan.profile, { recursive: true, force: true });
}
async function withLock(plan, fn) {
    const key = path.join(plan.root, plan.base).toLowerCase();
    if (locks.has(key)) throw new Error('此浏览器沙盒正在操作，请稍后重试');
    locks.add(key);
    let fd;
    const lock = path.join(plan.root, `.${plan.base}.lock`);
    try {
        if (!/^(edge|chrome)-(protected-)?\d+$/.test(plan.base)) throw new Error('沙盒锁路径无效');
        if (plan.profile) assertOwnedPath(plan);
        if (fs.existsSync(plan.root) && fs.lstatSync(plan.root).isSymbolicLink()) throw new Error('沙盒目录包含链接，未操作');
        fs.mkdirSync(plan.root, { recursive: true });
        try { fd = fs.openSync(lock, 'wx', 0o600); }
        catch (error) {
            if (error.code === 'EEXIST') throw new Error('沙盒正由另一个启动器操作；如上次异常退出，请先确认无操作后清理 browser-profiles 中对应的 .lock 文件');
            throw error;
        }
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }));
        return await fn();
    } finally {
        try { if (fd !== undefined) { fs.closeSync(fd); fs.unlinkSync(lock); } }
        finally { locks.delete(key); }
    }
}
function record(plan) {
    writeJson(path.join(plan.profile, 'adp-owner.json'), { root: PATHS.root });
    writeJson(plan.selection, { name: plan.name });
}
module.exports = { PRIVACY_ARGS, location, assertOwnedPath, reset, withLock, record, assertCompatible, initializePreferences };
