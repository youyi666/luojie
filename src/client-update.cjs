'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { PATHS } = require('./settings.cjs');
const { httpsGet } = require('./net.cjs');

const RELEASE_URL = 'https://github.com/youyi666/luojie/releases/latest';
const MANIFEST_URL = 'https://github.com/youyi666/luojie/releases/latest/download/luojie-win-x64.json';
const SILENT_INITIAL_DELAY_MS = 120000;
const SILENT_INTERVAL_MS = 2 * 3600 * 1000;

function currentVersion() {
    try { return String(require('../package.json').version || '0.0.0'); } catch { return '0.0.0'; }
}

function compareSemver(a, b) {
    const parse = v => String(v || '').replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0);
    const pa = parse(a);
    const pb = parse(b);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
    }
    return 0;
}

function installation() {
    if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return null;
    const root = path.join(process.env.LOCALAPPDATA, 'LuoJieDesktop');
    if (path.relative(PATHS.root, path.join(root, 'app')) ||
        !fs.existsSync(path.join(root, '.luojie-desktop')) ||
        !fs.existsSync(path.join(root, 'Manager.ps1'))) return null;
    return root;
}

function sanitizeDetail(text) {
    if (typeof text !== 'string') return '';
    return text.replace(/[\x00-\x1F\r\n]+/g, ' ').trim().slice(0, 180);
}

function hasCachedUpdate(root, curVer, latest) {
    if (!root || !latest || compareSemver(latest, curVer) <= 0) return false;
    return fs.existsSync(path.join(root, 'download', 'luojie-win-x64.json'));
}

function status(root = installation(), curVer = currentVersion()) {
    if (!root) {
        return {
            installed: false,
            currentVersion: curVer,
            state: 'manual',
            latest: '',
            checkedAt: null,
            detail: '当前为免安装版或源码版，可点击「检查更新」查看是否有新版本。',
            canApply: false,
            autoSilent: false,
            releaseUrl: RELEASE_URL,
        };
    }
    let result;
    try { result = JSON.parse(fs.readFileSync(path.join(root, 'client-update.json'), 'utf8')); } catch { /* not checked yet */ }
    const latest = /^\d+\.\d+\.\d+$/.test(result?.latest) ? result.latest : '';
    let state = ['installed', 'current', 'failed', 'pending'].includes(result?.state) ? result.state : 'idle';
    if (state === 'pending' && latest && compareSemver(latest, curVer) <= 0) state = 'current';
    const canApply = state === 'pending' && hasCachedUpdate(root, curVer, latest);
    const reason = sanitizeDetail(result?.detail);
    return {
        installed: true,
        currentVersion: curVer,
        state,
        latest,
        checkedAt: result?.checkedAt || null,
        detail: reason,
        canApply,
        autoSilent: true,
        releaseUrl: RELEASE_URL,
    };
}

function describe(root = installation()) {
    const name = '络阶客户端';
    if (!root) return { name, automatic: false, status: '手动更新', detail: '安装版支持自动升级。源码版和免安装版请手动更新。' };
    let result;
    try { result = JSON.parse(fs.readFileSync(path.join(root, 'client-update.json'), 'utf8')); } catch { /* not checked yet */ }
    const latest = /^\d+\.\d+\.\d+$/.test(result?.latest) ? result.latest : '';
    const reason = sanitizeDetail(result?.detail);
    const stateText = {
        installed: '已安装', current: '当前版本已是最新', failed: '检查或安装未完成，请检查更新源',
        pending: '已下载 ' + latest + '，等待退出后安装',
    }[result?.state] || '等待首次检查';
    const baseDetail = '已开启后台自动无感升级（每 2 小时静默检查、验签、原地更新并重启服务）。也可在设置页点击「检查更新」或从开始菜单打开「络阶 - 检查客户端更新」。';
    const detail = result?.state === 'failed' && reason ? `${reason} ${baseDetail}` : baseDetail;
    return { name, automatic: true, status: stateText, detail };
}

function powershellPath() {
    return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
}

function cleanEnv() {
    const env = { ...process.env };
    delete env.PSModulePath;
    return env;
}

async function checkNow(settings, { root = installation(), curVer = currentVersion(), proxyPort, fetch = httpsGet, runManager } = {}) {
    if (root) {
        const invoke = runManager || (() => new Promise(resolve => {
            execFile(
                powershellPath(),
                ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'Manager.ps1'), '-Action', 'Check', '-Quiet'],
                { cwd: root, env: cleanEnv(), windowsHide: true, timeout: 120000 },
                () => resolve(),
            );
        }));
        await invoke();
        return status(root, curVer);
    }
    let lastError = null;
    for (const via of [undefined, proxyPort].filter((v, i, arr) => i === 0 || (v && arr.indexOf(v) === i))) {
        try {
            const res = await fetch(MANIFEST_URL, { proxyPort: via, timeoutMs: 15000, headers: { Accept: 'application/json' } });
            if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
            const envelope = JSON.parse(res.body);
            const payload = JSON.parse(Buffer.from(String(envelope?.payload || ''), 'base64').toString('utf8'));
            const latest = /^\d+\.\d+\.\d+$/.test(payload?.version) ? payload.version : '';
            if (!latest) throw new Error('发布清单格式无效');
            const newer = compareSemver(latest, curVer) > 0;
            return {
                installed: false,
                currentVersion: curVer,
                state: newer ? 'available' : 'current',
                latest,
                checkedAt: new Date().toISOString(),
                detail: newer ? `发现新版本 v${latest}。当前为免安装/源码版，请前往发布页下载更新。` : `当前 v${curVer} 已是最新版本。`,
                canApply: false,
                releaseUrl: RELEASE_URL,
            };
        } catch (error) {
            lastError = error;
        }
    }
    return {
        installed: false,
        currentVersion: curVer,
        state: 'failed',
        latest: '',
        checkedAt: new Date().toISOString(),
        detail: `检查更新失败：${sanitizeDetail(lastError?.message || '无法连接 GitHub 发布源')}`,
        canApply: false,
        releaseUrl: RELEASE_URL,
    };
}

function applyNow({ root = installation(), curVer = currentVersion(), settings, spawnWorker } = {}) {
    if (!root) throw new Error('当前为免安装或源码版，无法自动覆盖安装，请前往发布页下载新版。');
    if (settings?.fullComputer) throw new Error('请先在概览页关闭「TUN 全机接管」，再执行一键更新。');
    const st = status(root, curVer);
    const launch = spawnWorker || (() => {
        const worker = spawn(
            powershellPath(),
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'Manager.ps1'), '-Action', 'ApplyNow', '-Quiet'],
            { cwd: root, env: cleanEnv(), windowsHide: true, detached: true, stdio: 'ignore' },
        );
        worker.on('error', () => { /* failure surfaces through polling timeout */ });
        worker.unref();
    });
    launch();
    return { started: true, fromVersion: curVer, targetVersion: st.latest || '' };
}

function schedule({ root = installation(), initialDelayMs = SILENT_INITIAL_DELAY_MS, intervalMs = SILENT_INTERVAL_MS, spawnWorker } = {}) {
    if (!root) return null;
    const run = spawnWorker || (() => {
        const worker = spawn(powershellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
            '-File', path.join(root, 'Manager.ps1'), '-Action', 'SilentUpdate', '-Quiet'], { cwd: root, env: cleanEnv(), windowsHide: true, detached: true, stdio: 'ignore' });
        worker.on('error', () => { /* check again at the next interval */ });
        worker.unref();
    });
    const first = setTimeout(run, initialDelayMs);
    const loop = setInterval(run, intervalMs);
    if (first.unref) first.unref();
    if (loop.unref) loop.unref();
    return {
        stop() {
            clearTimeout(first);
            clearInterval(loop);
        },
    };
}

module.exports = { describe, schedule, status, checkNow, applyNow, compareSemver, SILENT_INITIAL_DELAY_MS, SILENT_INTERVAL_MS };
