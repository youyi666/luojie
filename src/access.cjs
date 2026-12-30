'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { PATHS } = require('./settings.cjs');
const inject = require('./inject.cjs');
const net = require('./net.cjs');
const mihomo = require('./mihomo.cjs');
const { ready } = require('./ready.cjs');
const { siteUrl } = require('./network.cjs');
const preparations = new Map();
const sandbox = require('./browser-sandbox.cjs');

async function ensureNetwork(settings, deps = {}) {
    const checkGuard = () => (deps.assertGuard || require('./ai-guard.cjs').assertReady)(settings);
    await checkGuard();
    if (await (deps.healthy || net.healthy)(settings)) { await checkGuard(); return { started: false }; }
    const key = `${settings.mixedPort}:${settings.controllerPort}`;
    if (preparations.has(key)) { await preparations.get(key); await checkGuard(); return { started: false, reusedPreparation: true }; }
    const task = (async () => {
        const result = await (deps.ready || ready)(settings);
        if (!result.ok) throw new Error('网络准备未通过，应用尚未启动。请检查订阅与线路后重试。');
        return { started: true, result };
    })().finally(() => preparations.delete(key));
    preparations.set(key,task);
    const result = await task;
    await checkGuard();
    return result;
}

function browserCandidates(env = process.env) {
    return [
        ['edge', path.join(env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe')],
        ['edge', path.join(env.ProgramFiles || 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe')],
        ['chrome', path.join(env.ProgramFiles || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe')],
        ['chrome', path.join(env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe')],
    ];
}
function browserPlan(settings, { urls = ['https://www.google.com/','https://chatgpt.com/'], browser = 'auto', fresh = false, auth = false } = {}, deps = {}) {
    if (!['auto','edge','chrome'].includes(browser)) throw new Error('请选择 Edge、Chrome 或自动选择');
    if (!Array.isArray(urls) || !urls.length || urls.length > 6) throw new Error('一次可打开 1 到 6 个网站');
    const safeUrls = urls.map(auth ? require('./auth-url.cjs').authUrl : siteUrl);
    const chosen = (deps.candidates || browserCandidates()).find(([kind, file]) => (browser === 'auto' || kind === browser) && (deps.exists || fs.existsSync)(file));
    if (!chosen) throw new Error('没有找到 Edge 或 Chrome，请先安装浏览器');
    const workspace = sandbox.location(settings, chosen[0], { fresh }, deps.dataDir);
    const locale = require('./browser-locale.cjs').sandboxLocale();
    const bypass = settings.aiGuard?.enabled ? ['localhost','127.0.0.1','[::1]'] : ['localhost','127.*','[::1]','10.*','192.168.*','*.local','*.ts.net',...Array.from({length:16},(_,i)=>`172.${i+16}.*`),...Array.from({length:64},(_,i)=>`100.${i+64}.*`)];
    return { browser: chosen[0], file: chosen[1], ...workspace, locale, proxy: inject.proxyUrl(settings),
        args: ['--new-window',`--user-data-dir=${workspace.profile}`,`--proxy-server=${inject.proxyUrl(settings)}`,
            `--proxy-bypass-list=${bypass.join(';')}`, ...sandbox.PRIVACY_ARGS, ...(locale.lang ? [`--lang=${locale.lang}`, `--accept-lang=${locale.acceptLanguages}`] : []), ...safeUrls] };
}
async function launchBrowser(settings, options = {}, deps = {}) {
    if (options.fresh && options.resetProfile) throw new Error('请分别选择新建沙盒或重置当前沙盒');
    let plan = browserPlan(settings, options, deps);
    await (deps.ensureNetwork || ensureNetwork)(settings);
    return sandbox.withLock(plan, async () => {
        // Re-read the selection under the lifecycle lock; a concurrent fresh
        // request may have selected another workspace while we checked the gate.
        plan = browserPlan(settings, options, deps);
        if (options.resetProfile) await sandbox.reset(plan, deps);
        const compatibility = settings.aiGuard?.enabled ? await sandbox.assertCompatible(plan, deps) : { running: false };
        // This second check covers lease expiry during network/profile preparation.
        await (deps.assertGuard || require('./ai-guard.cjs').assertReady)(settings);
        sandbox.assertOwnedPath(plan);
        (deps.mkdir || fs.mkdirSync)(plan.profile, { recursive: true });
        sandbox.initializePreferences(plan, { running: compatibility.running });
        const child = (deps.spawn || spawn)(plan.file, plan.args, { env: inject.childEnv(settings), detached: true, stdio: 'ignore', windowsHide: false, shell: false });
        await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => reject(new Error('浏览器启动失败，请检查安装后重试'))); });
        child.unref();
        sandbox.record(plan);
        return { opened: true, browser: plan.browser, pid: child.pid, verified: false,
            message: '已打开独立代理浏览器。请在新窗口访问目标网站；已有浏览器窗口的设置保持原状。' };
    });
}

/** 只回收这次启动的实例；原本就在用的代理、被换过的实例和仍有依赖的实例均保留。 */
async function runManaged(settings, command, args, options = {}, deps = {}) {
    await (deps.assertGuard || require('./ai-guard.cjs').assertReady)(settings);
    const healthy = deps.healthy || net.healthy;
    const before = await healthy(settings);
    let preparation;
    if (!before) {
        if (options.autoStart === false) throw new Error('网络服务尚未运行，应用未启动');
        preparation = await (deps.ensureNetwork || ensureNetwork)(settings);
    }
    const status = deps.status || mihomo.status;
    await (deps.assertGuard || require('./ai-guard.cjs').assertReady)(settings);
    const startedPid = !before && preparation?.started && options.stopOnExit ? (await status(settings)).pid : null;
    let code, runError, cleanup = null;
    try { code = await (deps.run || inject.run)(settings, command, args, options); }
    catch (error) { runError = error; }
    finally {
        if (startedPid) {
            try {
                const current = await status(settings);
                cleanup = current.pid === startedPid ? await (deps.stop || mihomo.stop)(settings) : { stopped: false, reason: '实例已变化，保留当前网络' };
            } catch { cleanup = { stopped: false, reason: '未能确认回收结果，请检查网络状态' }; }
        }
    }
    if (runError) throw runError;
    return { code, cleanup };
}

function codexArgs(workspace, output) {
    return ['exec','--ephemeral','--skip-git-repo-check','--sandbox','read-only','-C',workspace,'--output-last-message',output,'Reply with exactly ADP_PROXY_OK. Do not use tools or read files.'];
}
const jobs = new Map();
function jobView(job) { const { child, timer, ...view } = job; return view; }
function pruneJobs() { for (const [id, j] of jobs) if (j.state !== 'running' && Date.now() - Date.parse(j.startedAt) > 3600000) jobs.delete(id); }

/** 通过独立 CLI 进程验收，只有其源端口匹配的 controller 连接才算路由证据。 */
async function startCodexCheck(settings, deps = {}) {
    pruneJobs();
    if ([...jobs.values()].some(j => j.state === 'running')) throw new Error('已有 Codex 验证正在进行，请等它结束');
    const cli = (deps.findCli || inject.findCodexCli)();
    if (!cli || !/\.exe$/i.test(cli)) throw new Error('未找到可直接运行的 Codex CLI，请检查安装');
    await (deps.ensureNetwork || ensureNetwork)(settings);
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'adp-codex-check-'));
    const output = path.join(temp, 'last-message.txt');
    const id = require('crypto').randomUUID();
    const job = { id, state: 'running', startedAt: new Date().toISOString(), replyPassed: false, verified: false, connections: [], message: '正在发送最小测试请求并核对代理连接…' };
    jobs.set(id, job);
    const client = deps.client || net.controller(settings);
    let observation = null;
    const observe = () => {
        if (observation) return observation;
        if (job.state !== 'running' || !job.child?.pid) return Promise.resolve();
        const pid = job.child.pid;
        observation = (async () => {
        try {
            const protectedEntry = Boolean(settings.aiGuard?.enabled);
            const [rows, data, gate] = await Promise.all([(deps.netstat || require('./winproc.cjs').netstatAsync)(), client.connections(), protectedEntry ? (deps.guardStatus || require('./ai-guard.cjs').readStatus)(settings) : null]);
            const port = Number(new URL(inject.proxyUrl(settings)).port);
            const ports = new Set(rows.filter(r => r.pid === pid && r.remotePort === port && /^(127\.0\.0\.1|::1)$/.test(r.remoteHost)).map(r => r.localPort));
            const relays = protectedEntry && gate?.allowed ? (gate.tunnels || []).filter(t => ports.has(t.sourcePort)) : [];
            for (const c of data.connections || []) if (protectedEntry ? relays.some(t => t.upstreamPort === Number(c.metadata?.sourcePort) && t.host === c.metadata?.host) : ports.has(Number(c.metadata?.sourcePort))) {
                const host = String(c.metadata?.host || '');
                if (/(^|\.)(openai\.com|chatgpt\.com)$/.test(host) && !job.connections.some(r => r.host === host)) job.connections.push({ host, chains: c.chains || [] });
            }
        } catch { /* 无证据就保留未确认，不能推断直连 */ }
        } )().finally(() => { observation = null; });
        return observation;
    };
    let done = false, timeout, interval;
    const finish = (state, message, code) => {
        if (done) return; done = true;
        clearTimeout(timeout); clearInterval(interval);
        job.state = state; job.finishedAt = new Date().toISOString(); job.exitCode = code;
        try { job.replyPassed = code === 0 && fs.readFileSync(output, 'utf8').trim() === 'ADP_PROXY_OK'; } catch { /* 没有输出 */ }
        job.verified = job.replyPassed && job.connections.some(c => c.chains.length && !c.chains.includes('DIRECT') && (!settings.aiGuard?.enabled || c.chains.includes(settings.aiGuard.node)));
        job.message = message || (job.verified ? 'Codex 回复与本次进程的代理连接均已验证' : job.replyPassed ? 'Codex 回复通过，但未取得本次进程的代理证据，暂不标为代理验收通过' : 'Codex 未完成固定回复，请检查登录、额度及网络后重试');
        delete job.child;
        fs.rmSync(temp, { recursive: true, force: true });
    };
    try {
        job.child = (deps.spawn || spawn)(cli, codexArgs(temp, output), { env: inject.childEnv(settings, { tool: 'openai' }), windowsHide: true, stdio: ['ignore','ignore','ignore'] });
        job.child.once('error', () => finish('failed','Codex CLI 启动失败'));
        job.child.once('exit', async code => { await observe(); finish(code === 0 ? 'completed' : 'failed',null,code); });
        interval = setInterval(observe, 700); interval.unref();
        timeout = setTimeout(() => { const child = job.child; finish('failed','Codex 验证超时，本次测试已结束'); child?.kill(); }, deps.timeoutMs || 90000); timeout.unref();
        observe();
    } catch { finish('failed','Codex CLI 未能启动'); }
    return jobView(job);
}
function codexCheck(id) { const job = jobs.get(id); if (!job) throw new Error('没有找到这次验证，请重新开始'); return jobView(job); }

module.exports = { ensureNetwork, browserCandidates, browserPlan, launchBrowser, runManaged, codexArgs, startCodexCheck, codexCheck };
