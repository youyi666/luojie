'use strict';
/**
 * 实时出站连通性监控与故障立即切线器。
 * 每 15 秒经 mixedPort 真实探测 HTTPS 204（先 Google 再 Cloudflare），
 * 一旦确认断线：立即隔离故障节点 → 催熟自动池重测 → 清理卡死连接 → 切换可用非港线路
 * （必要时将失效的手动固定节点重置回自动优选，或直连刷新订阅），并通过 ntfy 直连推送手机通知。
 */
const os = require('node:os');
const fs = require('node:fs');
const { PATHS } = require('./settings.cjs');
const net = require('./net.cjs');
const mihomo = require('./mihomo.cjs');
const network = require('./network.cjs');
const policy = require('./line-policy.cjs');
const routing = require('./routing-mode.cjs');
const notify = require('./notify.cjs');
const subs = require('./subscriptions.cjs');

const PROBE_URLS = ['https://www.google.com/generate_204', 'https://cp.cloudflare.com/generate_204'];
const QUARANTINE_MS = 10 * 60 * 1000;
const SWITCH_ALERT_COOLDOWN_MS = 2 * 60 * 1000;
const SUB_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
const GROUP_CANDIDATE_ORDER = ['PROJECT_SMART_AUTO', 'PROJECT_USEU_AUTO', 'PROJECT_JP_AUTO', 'PROJECT_NON_HK_AUTO', 'PROJECT_US_AUTO'];
const AUTO_TEST_GROUPS = ['PROJECT_SMART_AUTO', 'PROJECT_USEU_AUTO', 'PROJECT_JP_AUTO', 'PROJECT_NON_HK_AUTO', 'PROJECT_US_AUTO', 'PROJECT_AUTO'];

function defaultLog(msg) {
    try {
        fs.mkdirSync(PATHS.logs, { recursive: true });
        fs.appendFileSync(
            require('node:path').join(PATHS.logs, 'watchdog.log'),
            `[${new Date().toLocaleString('zh-CN', { hour12: false })}] [failover] ${require('./redact.cjs').redact(msg)}\n`,
            'utf8'
        );
    } catch { /* ignore log error */ }
}

function createFailoverMonitor(getSettings, deps = {}) {
    const now = deps.now || Date.now;
    const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const probe = deps.probe || net.probeViaProxy;
    const isHealthy = deps.healthy || net.healthy;
    const getController = deps.controller || net.controller;
    const getIntent = deps.getIntent || mihomo.getIntent;
    const sendNotice = deps.notify || ((s, msg) => notify.send(s, msg));
    const writeLog = deps.log || defaultLog;
    const hostname = typeof deps.hostname === 'function' ? deps.hostname() : (deps.hostname || os.hostname());
    const confirmDelayMs = deps.confirmDelayMs ?? 2000;
    const probeTimeoutMs = deps.probeTimeoutMs ?? 4500;
    const quarantined = new Map();

    const state = {
        online: null,
        busy: false,
        lastCheck: null,
        lastOkAt: null,
        lastError: null,
        consecutiveFailures: 0,
        currentNode: null,
        lastSwitch: null,
        lastOutageAlertAt: 0,
        lastSwitchAlertAt: 0,
        lastSubRefreshAt: 0,
        lastAlertResult: null,
        timer: null,
    };

    function pruneQuarantine() {
        const ts = now();
        for (const [name, exp] of quarantined) {
            if (exp <= ts) quarantined.delete(name);
        }
    }

    async function probeOutbound(settings) {
        const port = Number(settings.mixedPort);
        let lastErr = '';
        for (const url of PROBE_URLS) {
            try {
                const r = await probe(url, port, probeTimeoutMs);
                if (r && r.status === 204) {
                    return { ok: true, ms: r.ms ?? 0, url, error: null };
                }
                lastErr = r?.status ? `${url} 返回 HTTP ${r.status}` : `${url} 响应无效`;
            } catch (err) {
                lastErr = err?.message || '探测超时';
            }
        }
        return { ok: false, ms: null, url: PROBE_URLS[0], error: lastErr };
    }

    async function readCurrentNode(client) {
        try {
            const [allRes, provRes] = await Promise.all([
                client.proxies().catch(() => null),
                client.providers().catch(() => null),
            ]);
            const all = allRes?.proxies || {};
            const route = network.resolveRoute(all, provRes?.providers || {}, subs.list(), 'PROJECT_PROXY', []);
            return { node: route.resolved ? route.node : null, all };
        } catch {
            return { node: null, all: {} };
        }
    }

    async function sendAlert(settings, payload) {
        try {
            const res = await sendNotice(settings, payload);
            state.lastAlertResult = { at: new Date(now()).toISOString(), ok: Boolean(res?.ok), skipped: res?.skipped || null, error: res?.error || null };
            return res;
        } catch (err) {
            state.lastAlertResult = { at: new Date(now()).toISOString(), ok: false, skipped: null, error: err?.message || '发送异常' };
            return null;
        }
    }

    async function switchAndProbe(settings, client, target, failedNode) {
        await client.select('PROJECT_PROXY', target);
        if (typeof client.flushConnections === 'function') {
            await client.flushConnections({ chains: [failedNode, 'PROJECT_PROXY'].filter(Boolean) }).catch(() => {});
        }
        return probeOutbound(settings);
    }

    async function recoverOutbound(settings) {
        const coreAlive = await isHealthy(settings);
        if (!coreAlive) {
            writeLog('代理内核未响应，先触发看门狗拉起内核');
            await deps.onCoreDown?.();
            const afterStart = await probeOutbound(settings);
            return { probe: afterStart, failedNode: null, newNode: null };
        }

        const client = getController(settings);
        const before = await readCurrentNode(client);
        const failedNode = before.node;
        if (failedNode && policy.validLeaf(failedNode)) {
            quarantined.set(failedNode, now() + QUARANTINE_MS);
        }

        const all = before.all || {};
        const groupsToTest = [
            ...AUTO_TEST_GROUPS,
            ...Object.keys(all).filter(k => k.startsWith('ADP_LINE_') && ['URLTest', 'Fallback'].includes(all[k]?.type)),
        ].filter(g => all[g]);
        const uniqueGroups = [...new Set(groupsToTest)];

        const delayMaps = await Promise.all(
            uniqueGroups.map(g => client.groupDelay(g, 'https://www.google.com/generate_204', 4000, '204').catch(() => ({})))
        );
        if (typeof client.flushConnections === 'function') {
            await client.flushConnections({ chains: [failedNode, 'PROJECT_PROXY'].filter(Boolean) }).catch(() => {});
        }

        let probeResult = await probeOutbound(settings);
        if (probeResult.ok) {
            const after = await readCurrentNode(client);
            return { probe: probeResult, failedNode, newNode: after.node };
        }

        // 若用户固定了单节点且该节点断线，自动切回自动优选策略
        if (settings.linePolicies?.default?.mode === 'manual' && deps.resetToAuto) {
            writeLog(`固定节点 ${failedNode || '未知'} 断线，自动重置为默认自动优选（美欧→日本→其他，排除香港）`);
            try {
                await deps.resetToAuto();
                if (typeof client.flushConnections === 'function') {
                    await client.flushConnections({ chains: ['PROJECT_PROXY'] }).catch(() => {});
                }
                probeResult = await probeOutbound(settings);
                if (probeResult.ok) {
                    const after = await readCurrentNode(client);
                    return { probe: probeResult, failedNode, newNode: after.node };
                }
            } catch (err) {
                writeLog(`重置为自动优选失败：${err.message}`);
            }
        }

        // 逐个尝试 PROJECT_PROXY 下的备用自动组和未隔离的非港实测节点（最多 5 次）
        const freshAll = (await client.proxies().catch(() => null))?.proxies || all;
        const mainOptions = Array.isArray(freshAll.PROJECT_PROXY?.all) ? freshAll.PROJECT_PROXY.all : [];
        const measured = new Map();
        for (const m of delayMaps) {
            for (const [name, ms] of Object.entries(m || {})) {
                if (Number.isFinite(ms) && ms > 0) {
                    const prev = measured.get(name);
                    if (prev == null || ms < prev) measured.set(name, ms);
                }
            }
        }
        const leafCandidates = [...measured.entries()]
            .filter(([name]) =>
                policy.validLeaf(name) &&
                !policy.isGeminiBlocked(name) &&
                name !== failedNode &&
                !quarantined.has(name) &&
                mainOptions.includes(name)
            )
            .sort((a, b) => (policy.tierOf(a[0]) - policy.tierOf(b[0])) || (a[1] - b[1]))
            .map(([name]) => name);

        const candidates = [
            ...GROUP_CANDIDATE_ORDER.filter(g => mainOptions.includes(g) && g !== freshAll.PROJECT_PROXY?.now),
            ...leafCandidates,
        ].slice(0, 5);

        for (const cand of candidates) {
            try {
                const res = await switchAndProbe(settings, client, cand, failedNode);
                if (res.ok) {
                    const after = await readCurrentNode(client);
                    return { probe: res, failedNode, newNode: after.node || cand };
                }
                probeResult = res;
            } catch { /* try next candidate */ }
        }

        // 全部候选均不通且冷却已过：尝试直连刷新订阅并重载
        if (deps.refreshSubscriptionsDirect && now() - state.lastSubRefreshAt >= SUB_REFRESH_COOLDOWN_MS) {
            state.lastSubRefreshAt = now();
            writeLog('所有备用线路均不通，尝试直连刷新订阅');
            try {
                await deps.refreshSubscriptionsDirect();
                probeResult = await probeOutbound(settings);
                if (probeResult.ok) {
                    const after = await readCurrentNode(client);
                    return { probe: probeResult, failedNode, newNode: after.node };
                }
            } catch (err) {
                writeLog(`直连刷新订阅失败：${err.message}`);
            }
        }

        const after = await readCurrentNode(client);
        return { probe: probeResult, failedNode, newNode: after.node };
    }

    async function tick({ manual = false } = {}) {
        if (state.busy) return { ok: false, skipped: 'busy' };
        const settings = getSettings();
        if (deps.cancelled?.() && !manual) return { ok: false, skipped: 'cancelled' };
        if (getIntent().intent === 'stopped') return { ok: false, skipped: 'stopped' };
        if (routing.modeOf(settings) === 'direct') return { ok: true, skipped: 'direct' };
        if (settings.residential?.enabled && settings.residential.scope !== 'ai') {
            return { ok: true, skipped: 'residential' };
        }

        state.busy = true;
        pruneQuarantine();
        const checkedAt = new Date(now()).toISOString();
        state.lastCheck = checkedAt;

        try {
            const first = await probeOutbound(settings);
            if (first.ok) {
                const client = getController(settings);
                const { node } = await readCurrentNode(client);
                if (node) state.currentNode = node;
                const wasOffline = state.online === false;
                state.online = true;
                state.consecutiveFailures = 0;
                state.lastOkAt = checkedAt;
                state.lastError = null;
                if (wasOffline) {
                    writeLog(`网络已恢复正常（${node || '自动线路'}，${first.ms}ms）`);
                    deps.onEvent?.('ok', `网络已恢复正常（${node || '自动线路'}）`);
                    await sendAlert(settings, {
                        title: `✅ 络阶网络已恢复 [${hostname}]`,
                        message: `代理出口已恢复连通（当前节点：${node || '自动线路'}，延迟 ${first.ms}ms）。`,
                        priority: 'default',
                        tags: ['white_check_mark'],
                    });
                }
                return { ok: true, action: 'healthy', node, ms: first.ms };
            }

            if (!manual) {
                if (confirmDelayMs > 0) await sleep(confirmDelayMs);
                const confirm = await probeOutbound(settings);
                if (confirm.ok) {
                    state.online = true;
                    state.consecutiveFailures = 0;
                    state.lastOkAt = new Date(now()).toISOString();
                    state.lastError = null;
                    return { ok: true, action: 'transient-ok', ms: confirm.ms };
                }
            }

            const wasOffline = state.online === false;
            const { probe: finalProbe, failedNode, newNode } = await recoverOutbound(settings);
            const notifyCfg = notify.resolveConfig(settings, deps.notifyDeps);

            if (finalProbe.ok) {
                state.online = true;
                state.consecutiveFailures = 0;
                state.lastOkAt = new Date(now()).toISOString();
                state.lastError = null;
                state.currentNode = newNode || state.currentNode;
                state.lastSwitch = { at: new Date(now()).toISOString(), from: failedNode, to: newNode, ms: finalProbe.ms, ok: true };
                writeLog(`检测到断线（${failedNode || '未知'}），已自动切换至 ${newNode || '备用线路'}（${finalProbe.ms}ms）`);
                deps.onEvent?.('ok', `已自动切换线路：${newNode || '备用线路'}`);
                if (wasOffline) {
                    await sendAlert(settings, {
                        title: `✅ 络阶网络已恢复 [${hostname}]`,
                        message: `原线路 ${failedNode || '未知'} 中断，已自动切换至 ${newNode || '备用线路'}（${finalProbe.ms}ms）并恢复连通。`,
                        priority: 'default',
                        tags: ['white_check_mark'],
                    });
                } else if (notifyCfg.notifyOnSwitch && now() - state.lastSwitchAlertAt >= SWITCH_ALERT_COOLDOWN_MS) {
                    state.lastSwitchAlertAt = now();
                    await sendAlert(settings, {
                        title: `🔄 络阶已自动切换线路 [${hostname}]`,
                        message: `原线路 ${failedNode || '未知'} 探测失败，已立即切换至 ${newNode || '备用线路'}（${finalProbe.ms}ms）并清理旧连接。`,
                        priority: 'default',
                        tags: ['arrows_counterclockwise'],
                    });
                }
                return { ok: true, action: 'switched', from: failedNode, to: newNode, ms: finalProbe.ms };
            }

            state.online = false;
            state.consecutiveFailures += 1;
            state.lastError = finalProbe.error || first.error || '出站连通探测失败';
            writeLog(`网络掉线且自动切线未能恢复：${state.lastError}`);
            deps.onEvent?.('warn', `网络掉线：${state.lastError}`);
            if (now() - state.lastOutageAlertAt >= notifyCfg.cooldownSec * 1000) {
                state.lastOutageAlertAt = now();
                await sendAlert(settings, {
                    title: `🚨 络阶网络掉线告警 [${hostname}]`,
                    message: `检测到代理出口 ping/HTTPS 不通（原节点：${failedNode || '未知'}），已尝试自动更换备用线路仍失败：${state.lastError}。请检查本机网络或订阅状态。`,
                    priority: 'high',
                    tags: ['rotating_light'],
                });
            }
            return { ok: false, action: 'outage', error: state.lastError, from: failedNode };
        } finally {
            state.busy = false;
        }
    }

    function intervalMs() {
        const raw = Number(getSettings()?.connectivityCheckIntervalSec || 15);
        const sec = Number.isFinite(raw) ? Math.min(120, Math.max(5, Math.round(raw))) : 15;
        return sec * 1000;
    }

    return {
        start() {
            if (state.timer) return;
            const ms = intervalMs();
            writeLog(`实时连通性监控启动，间隔 ${ms / 1000}s`);
            state.timer = setInterval(() => { tick().catch(() => {}); }, ms);
            state.timer.unref();
        },
        stop() {
            if (state.timer) clearInterval(state.timer);
            state.timer = null;
        },
        tick,
        status() {
            pruneQuarantine();
            return {
                online: state.online,
                busy: state.busy,
                lastCheck: state.lastCheck,
                lastOkAt: state.lastOkAt,
                lastError: state.lastError,
                consecutiveFailures: state.consecutiveFailures,
                currentNode: state.currentNode,
                lastSwitch: state.lastSwitch,
                lastAlertResult: state.lastAlertResult,
                quarantinedCount: quarantined.size,
                intervalSec: intervalMs() / 1000,
            };
        },
    };
}

module.exports = {
    createFailoverMonitor,
    PROBE_URLS,
    QUARANTINE_MS,
    GROUP_CANDIDATE_ORDER,
};
