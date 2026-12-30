'use strict';
/**
 * 看门狗（跑在守护进程里）。零打扰：不弹窗、不开浏览器、不发通知，只写 data/logs/watchdog.log，状态在界面里看。
 *  - 每 watchdogIntervalSec 探一次 controller；不应答且用户没主动停（intent≠stopped）→ 走 mihomo.start 自愈（含僵尸判定）。
 *  - 首次故障立即自愈；之后持续失败最多每 watchdogCooldownSec 重试一次。只在状态变化时写日志，不刷屏。
 *  - 持久注入模式下巡检 User 级 HTTP(S)_PROXY 是否被别的进程改掉（09-26 出过一次，VS Code 重启后才暴露成 403），
 *    发现漂移只记日志，并附上前几分钟新启动的进程，方便找元凶。
 */
const fs = require('fs');
const path = require('path');
const { PATHS } = require('./settings.cjs');
const { healthy, controller } = require('./net.cjs');
const mihomo = require('./mihomo.cjs');
const { build } = require('./config_builder.cjs');
const inject = require('./inject.cjs');
const win = require('./winproc.cjs');

const LOG = path.join(PATHS.logs, 'watchdog.log');
const recoveries = new Map();
const RECOVERY_WAIT = { timeoutMs: 8000, pollMs: 200 };
const recoveryKey = settings => `${Number(settings.controllerPort)}:${Number(settings.mixedPort)}`;

// Process-local epochs let the guard reject snapshots which straddle an owned
// core restart, including one which starts and finishes during a single await.
function recoveryState(settings) {
    const value = recoveries.get(recoveryKey(settings));
    return value ? { active: value.active, generation: value.generation } : { active: false, generation: 0 };
}
function beginRecovery(settings) {
    const key = recoveryKey(settings), previous = recoveries.get(key);
    if (previous?.active) throw new Error('自有内核恢复已在进行');
    const value = { active: true, generation: (previous?.generation || 0) + 1 };
    recoveries.set(key, value);
    return () => { value.active = false; value.generation += 1; };
}

async function recoverSelections(settings, deps = {}) {
    const fronts = require('./front-routes.cjs');
    const landing = (settings.customProxies || []).find(p => p.name === settings.residential?.node);
    const front = landing?.dialerProxy || landing?.['dialer-proxy'];
    if (!settings.residential?.enabled) return;
    if (fronts.LEGACY_GROUPS.includes(front) && !settings.aiGuard?.enabled) return;
    const autoFront = fronts.AUTO_GROUPS.includes(front);
    const client = (deps.controller || controller)(settings);
    const now = deps.now || Date.now, sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const timeoutMs = deps.recoveryTimeoutMs ?? RECOVERY_WAIT.timeoutMs;
    const pollMs = deps.recoveryPollMs ?? RECOVERY_WAIT.pollMs;
    const deadline = now() + timeoutMs;
    const maxTries = Math.max(1, Math.ceil(timeoutMs / Math.max(pollMs, 1)) + 1);
    const assertCurrent = () => {
        if (deps.cancelled?.()) throw new Error('恢复已取消，保持固定线路断开');
        if (now() >= deadline) throw new Error('固定线路恢复超时，保持断开');
    };
    // The controller's /version can precede provider/group loading. All calls
    // share this recovery budget, rather than resetting it at each stage.
    const limited = {
        proxies: async () => {
            assertCurrent();
            return client.call ? client.call('GET', '/proxies', null, Math.min(3000, deadline - now())) : client.proxies();
        },
        select: async (group, name) => {
            assertCurrent();
            return client.call ? client.call('PUT', `/proxies/${encodeURIComponent(group)}`, { name }, Math.min(3000, deadline - now())) : client.select(group, name);
        },
    };
    let all;
    for (let i = 0; i < maxTries; i++) {
        assertCurrent();
        try { all = (await limited.proxies()).proxies || {}; }
        catch (error) {
            // Once connected, malformed groups are validated below and must
            // never be repaired by selecting an arbitrary alternative.
            if (deps.cancelled?.() || now() >= deadline) throw error;
            all = {};
        }
        const pinReady = !settings.aiGuard?.enabled || (all.AI_EXIT_PIN && all[settings.aiGuard.node]);
        const frontReady = autoFront ? Boolean(all[front]) : Boolean(all[fronts.PINNED_FRONT] && all[front]);
        if (frontReady && pinReady) break;
        if (i === maxTries - 1) throw new Error('固定线路代理组未就绪，保持断开');
        await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
    }
    assertCurrent();
    // Validate the residential pin before performing any selection. The only
    // permitted mutation is the configured leaf after this owned restart.
    const pin = settings.aiGuard?.enabled ? all.AI_EXIT_PIN : null;
    const node = settings.aiGuard?.node;
    const leaf = node ? all[node] : null;
    if (pin && (node !== settings.residential.node ||
        (settings.aiGuard.expectedIp || '') !== (settings.residential.expectedIp || '') ||
        !leaf || String(leaf.type).toLowerCase() !== 'http' || leaf.now || leaf.all ||
        !['select', 'selector'].includes(String(pin.type).toLowerCase()) ||
        !Array.isArray(pin.all) || pin.all.length !== 2 ||
        !pin.all.includes('REJECT') || !pin.all.includes(node) || !['REJECT', node].includes(pin.now))) {
        throw new Error('住宅固定出口组成员异常，保持断开');
    }
    await fronts.activate(settings, limited);
    if (pin) {
        // Re-read after activating the front; do not restore a stale snapshot.
        const current = (await limited.proxies()).proxies || {};
        const actual = current.AI_EXIT_PIN;
        if (!actual || actual.type !== pin.type || !Array.isArray(actual.all) ||
            actual.all.length !== 2 || !actual.all.includes('REJECT') || !actual.all.includes(node) ||
            !['REJECT', node].includes(actual.now)) throw new Error('住宅固定出口组已改变，保持断开');
        if (actual.now !== node) await limited.select('AI_EXIT_PIN', node);
        const verified = (await limited.proxies()).proxies || {};
        fronts.inspect(settings, verified);
        const finalPin = verified.AI_EXIT_PIN, finalLeaf = verified[node];
        if (!finalPin || finalPin.now !== node || finalPin.type !== pin.type ||
            !Array.isArray(finalPin.all) || finalPin.all.length !== 2 ||
            !finalPin.all.includes('REJECT') || !finalPin.all.includes(node) ||
            !finalLeaf || String(finalLeaf.type).toLowerCase() !== 'http' || finalLeaf.now || finalLeaf.all) {
            throw new Error('住宅固定出口未生效或已改变，保持断开');
        }
    }
    assertCurrent();
}

function log(msg) {
    fs.mkdirSync(PATHS.logs, { recursive: true });
    fs.appendFileSync(LOG, `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${require("./redact.cjs").redact(msg)}\n`, 'utf8');
}

function recentProcesses(minutes, processes = () => win.processes()) {
    const since = Date.now() - minutes * 60000;
    try {
        // argv may contain a complete OAuth URL. Persist process identity only.
        return processes().filter(p => p.created && new Date(p.created).getTime() >= since)
            .map(p => `  ${p.created.slice(11, 19)} PID=${p.pid} PPID=${p.ppid} ${p.name}`).join('\n') || '  （无）';
    } catch { return '  （取进程列表失败）'; }
}

// A crash can leave a valid but stale YAML file between a settings write
// and the next rebuild. Never re-enable a rolled-back TUN from that file.
function cachedConfigMatches(settings, file = PATHS.config) {
    try {
        const source = fs.readFileSync(file, 'utf8');
    if(settings.verifiedLines && !require('./line-quality.cjs').matches(settings,source))return false;
    const mode = /^# routing-mode: (\w+)$/m.exec(source)?.[1] || 'rule';
    if (mode !== (settings.routingMode || 'rule')) return false;
    const doc = require('js-yaml').load(source);
        const capture = Boolean(settings.fullComputer);
        return doc?.['bind-address'] === '127.0.0.1' && doc['allow-lan'] === false &&
            !Object.values(doc['proxy-providers'] || {}).some(p=>p.type!=='file') &&
            require('./validate.cjs').staticCheck(source).length === 0 &&
            doc?.tun?.enable === capture &&
            (!capture || (doc.tun.device === 'LuoJie' && doc.tun['auto-route'] === true &&
                require('./validate.cjs').hasTailnetBypass(doc))) &&
            doc['mixed-port'] === Number(settings.mixedPort) &&
            doc['external-controller'] === '127.0.0.1:' + Number(settings.controllerPort) &&
            Boolean(settings.secret) && doc.secret === settings.secret;
    } catch { return false; }
}
function createWatchdog(getSettings, deps = {}) {
    const matches = deps.configMatches || deps.configExists || cachedConfigMatches;
    let pendingAdapter = false;
    let traffic = null;
    // A listener, a live interface and a working outbound request are different
    // observations. A failed request must never by itself trigger a restart.
    async function sampleTraffic(settings, cancelled) {
        if (!settings.fullComputer || !deps.verifyTraffic || cancelled() || deps.trafficPaused?.()) {
            traffic = null;
            return null;
        }
        let ok = true;
        try { await deps.verifyTraffic(settings); }
        catch { ok = false; }
        if (cancelled() || deps.trafficPaused?.()) { traffic = null; return null; }
        if (traffic?.ok !== ok) writeLog(ok ? '接管联网检测通过' : '接管联网检测未通过，保留当前内核并等待复测');
        traffic = { ok, at: now() };
        return ok;
    }
    async function verifyCapture(settings, cancelled) {
        if (cancelled()) throw new Error('恢复已取消');
        pendingAdapter = Boolean(settings.fullComputer && deps.verifyAdapter);
        if (pendingAdapter) await deps.verifyAdapter();
        if (cancelled()) throw new Error('恢复已取消');
        pendingAdapter = false;
        const startedAt = now();
        let reachable = await sampleTraffic(settings, cancelled);
        // The adapter can appear just before the first outbound socket works.
        // Confirm a fast failure once. Never duplicate a slow request.
        if (reachable === false && now() - startedAt < 4000) {
            await (deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms))))(900);
            if (cancelled() || deps.trafficPaused?.()) {
                traffic = null;
                throw new Error('恢复复测已取消');
            }
            reachable = await sampleTraffic(settings, cancelled);
        }
        if (cancelled()) throw new Error('恢复已取消');
        if (reachable === false) throw new Error('网卡已就绪，实际联网检测未通过');
    }
    const isHealthy = deps.healthy || healthy, getIntent = deps.getIntent || mihomo.getIntent;
    const writeLog = deps.log || log, now = deps.now || Date.now;
    const state = { lastHealthy: null, lastAttempt: 0, lastForceRestart: 0, lastCheck: null, lastAction: null, envProblem: null, timer: null, busy: false };

    // Keep the live core and its config intact until the replacement passes
    // the same offline validation used by startup. Never publish a stale build.
    async function prepareRestart(settings, cancelled) {
        const file = deps.configPath || PATHS.config;
        const stage = file + '.' + require('node:crypto').randomUUID() + '.yaml';
        const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
        try {
            await (deps.build || build)({ settings, resolve: false, configPath: stage });
            if (cancelled()) throw new Error('恢复已取消');
            const result = await (deps.validate || require('./validate.cjs').validateForRecovery)({ configPath: stage });
            if (!result.ok) throw new Error('新配置校验失败，保留当前内核');
            if (cancelled() || (previous ? !previous.equals(fs.readFileSync(file)) : fs.existsSync(file)))
                throw new Error('配置或启动状态已变化，恢复已取消');
            fs.renameSync(stage, file);
        } finally { fs.rmSync(stage, { force: true }); }
    }

    async function forceRestart(reason = '连续全线探测超时，执行内核热重启与 TUN 重挂') {
        if (state.busy) return { restarted: false, skipped: 'busy' };
        const settings = getSettings();
        if (getIntent().intent === 'stopped') return { restarted: false, skipped: 'stopped' };
        const cooldown = Math.max(30000, Number(settings.watchdogForceCooldownSec || 90) * 1000);
        if (state.lastForceRestart && now() - state.lastForceRestart < cooldown) {
            return { restarted: false, skipped: 'cooldown' };
        }
        state.busy = true;
        state.lastForceRestart = now();
        const settingsStamp = JSON.stringify(settings);
        const isCancelled = () => getIntent().intent === 'stopped' ||
            JSON.stringify(getSettings()) !== settingsStamp || Boolean(deps.cancelled?.());
        writeLog(`触发内核级兜底热重启：${reason}`);
        let finishRecovery;
        let announced = false;
        try {
            if (isCancelled()) throw new Error('恢复已取消');
            finishRecovery = beginRecovery(settings);
            await prepareRestart(settings, isCancelled);
            if (isCancelled()) throw new Error('恢复已取消');
            announced = true;
            await deps.onRecoveryStart?.();
            if (isCancelled()) throw new Error('恢复已取消');
            await (deps.stop || (s => mihomo.stop(s, { force: true, preserveIntent: true })))(settings);
            if (isCancelled()) throw new Error('恢复已取消');
            deps.onRecoveryProgress?.(1, '正在重启代理程序…');
            const r = await (deps.start || mihomo.start)(settings, {cancelled:isCancelled});
            const owned = (deps.ownedProcess || mihomo.ownedProcess)();
            if (!owned || owned.pid !== r.pid) throw new Error('恢复进程身份未通过核对');
            deps.onRecoveryProgress?.(2, '正在恢复线路并验证连通…');
            await recoverSelections(settings, { ...deps, cancelled: isCancelled });
            await verifyCapture(settings, isCancelled);
            state.lastHealthy = true;
            state.lastAction = `兜底热重启成功（PID ${r.pid}${settings.fullComputer ? '，已重挂 TUN' : ''}）`;
            writeLog(state.lastAction);
            await deps.onRecoveryFinish?.(true, '已自动重启代理并恢复正常');
            return { restarted: true, pid: r.pid, message: state.lastAction };
        } catch (error) {
            state.lastAction = `兜底热重启失败：${error.message}`;
            writeLog(state.lastAction);
            // A rejected candidate never began a network change. Do not count
            // it as an outage or run the server's proxy-rollback callback.
            if (announced) await deps.onRecoveryFinish?.(false, `自动重启未成功：${error.message}`);
            return { restarted: false, error: error.message };
        } finally {
            finishRecovery?.();
            state.busy = false;
        }
    }

    async function tick() {
        if (state.busy) return;
        state.busy = true;
        const settings = getSettings();
        const settingsStamp = JSON.stringify(settings);
        const isCancelled = () => getIntent().intent === 'stopped' ||
            JSON.stringify(getSettings()) !== settingsStamp || Boolean(deps.cancelled?.());
        try {
            state.lastCheck = new Date().toISOString();
            const intent = getIntent().intent;
            const ok = await isHealthy(settings);
            if (!settings.fullComputer || !ok || intent === 'stopped') traffic = null;
            if (ok) {
                if (pendingAdapter) {
                    if (intent === 'stopped' || !settings.fullComputer) pendingAdapter = false;
                    else {
                        try { await verifyCapture(settings, isCancelled); }
                        catch { state.lastHealthy = false; return; }
                        state.lastAction = '已重新确认接管网卡和路由';
                        writeLog(state.lastAction);
                    }
                } else await sampleTraffic(settings, isCancelled);
                if (state.lastHealthy !== true) writeLog(`controller ${settings.controllerPort} 正常`);
                state.lastHealthy = true;
            } else if (intent === 'stopped') {
                if (state.lastHealthy !== 'stopped') writeLog('mihomo 未运行（用户主动停止，不自愈）');
                state.lastHealthy = 'stopped';
            } else {
                const cooldown = settings.watchdogCooldownSec * 1000;
                if (state.lastHealthy !== false || now() - state.lastAttempt >= cooldown) {
                    state.lastAttempt = now();
                    writeLog(`controller ${settings.controllerPort} 不应答，尝试自愈`);
                    let finishRecovery;
                    try {
                        if (isCancelled()) throw new Error('恢复已取消，保持固定线路断开');
                        finishRecovery = beginRecovery(settings);
                        await deps.onRecoveryStart?.();
                        if (isCancelled()) throw new Error('恢复已取消，保持固定线路断开');
                        if (!matches(settings)) await (deps.build || build)({ settings, resolve: false });
                        if (isCancelled()) throw new Error('恢复已取消，保持固定线路断开');
                        deps.onRecoveryProgress?.(1, '正在启动代理核心…');
                        const r = await (deps.start || mihomo.start)(settings, {cancelled:isCancelled});
                        if (['started', 'restarted'].includes(r.action)) {
                            const owned = (deps.ownedProcess || mihomo.ownedProcess)();
                            if (!owned || owned.pid !== r.pid) throw new Error('恢复进程身份未通过核对');
                            deps.onRecoveryProgress?.(2, '正在恢复线路并检查连通…');
                            await recoverSelections(settings, { ...deps, cancelled: isCancelled });
                        }
                        await verifyCapture(settings, isCancelled);
                        state.lastAction = `自愈成功（${r.action}，PID ${r.pid}）`;
                        writeLog(state.lastAction + (r.notes.length ? `；${r.notes.join('；')}` : ''));
                        await deps.onRecoveryFinish?.(true, '代理程序已自动启动并就绪');
                    } catch (error) {
                        state.lastAction = `自愈失败：${error.message}`;
                        writeLog(state.lastAction);
                        await deps.onRecoveryFinish?.(false, `自动恢复未成功：${error.message}`);
                    } finally { finishRecovery?.(); }
                }
                state.lastHealthy = !pendingAdapter && await isHealthy(settings);
            }
            (deps.checkEnvDrift || checkEnvDrift)(settings);
        } finally {
            state.busy = false;
        }
    }

    function checkEnvDrift(settings) {
        const env = inject.userEnvState();
        if (!env.applied) { state.envProblem = null; return; }
        const want = inject.proxyUrl(settings);
        let problem = null;
        try {
            const cur = win.getEnv('User', ['HTTP_PROXY', 'HTTPS_PROXY']);
            const bad = Object.entries(cur).filter(([, v]) => v !== want).map(([k, v]) => `${k}=${v == null ? '<缺失>' : '<已改变>'}`);
            problem = bad.length ? bad.join(', ') : null;
        } catch { return; }
        if (problem && problem !== state.envProblem) {
            const minutes = Math.ceil(settings.watchdogIntervalSec / 60) + 3;
            writeLog(`User 代理变量漂移：${problem}（期望 ${want}）。界面「注入」页可重新写入。最近 ${minutes} 分钟新启动的进程：\n${recentProcesses(minutes)}`);
        } else if (!problem && state.envProblem) {
            writeLog('User 代理变量恢复正常');
        }
        state.envProblem = problem;
    }

    return {
        start() {
            if (state.timer) return;
            writeLog(`看门狗启动，间隔 ${getSettings().watchdogIntervalSec}s，PID ${process.pid}`);
            tick();
            state.timer = setInterval(tick, getSettings().watchdogIntervalSec * 1000);
            state.timer.unref();
        },
        stop() { if (state.timer) clearInterval(state.timer); state.timer = null; },
        tick,
        forceRestart,
        status: () => ({ busy: state.busy, traffic: traffic && { ...traffic }, adapterPending: pendingAdapter, lastHealthy: state.lastHealthy, lastCheck: state.lastCheck, lastAction: state.lastAction, envProblem: state.envProblem, log: LOG }),
    };
}

function tail(lines = 40) {
    if (!fs.existsSync(LOG)) return '';
    return fs.readFileSync(LOG, 'utf8').split(/\r?\n/).slice(-lines - 1).join('\n');
}

module.exports = { cachedConfigMatches, createWatchdog, tail, LOG, recentProcesses, recoveryState, recoverSelections, RECOVERY_WAIT };
