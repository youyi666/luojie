'use strict';
/**
 * 节点：分组视图、切换、测速、自动选节点、冒烟测试。
 * 自动选节点：先按延迟排出候选，再逐个用真实 AI 端点（经本代理 CONNECT+TLS）验证；全部失败只警告并保留原选择，
 * 是否真能用交给冒烟测试把关（不能因为测速失败就让整个启动失败）。
 */
const { controller, probeViaProxy } = require('./net.cjs');
const { loadTools } = require('./settings.cjs');
const { MAIN } = require('./config_builder.cjs');

const BUILTIN = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL']);
const SMOKE_URLS = [
    'https://www.google.com/generate_204',
    'https://api.openai.com/v1/models',
    'https://chatgpt.com/',
    'https://api.anthropic.com/v1/models',
    'https://api.github.com/',
];
const CN_URLS = ['https://www.baidu.com/'];

const { multiplier } = require('./line-policy.cjs');

function lastDelay(p) {
    const h = (p && p.history) || [];
    return h.length ? h[h.length - 1].delay || 0 : null;
}

/** 给 UI 的组视图：主组、自动组、每个 AI 工具组，以及全部节点。 */
async function groups(settings) {
    const all = (await controller(settings).proxies()).proxies || {};
    const tools = loadTools();
    const names = [MAIN, 'PROJECT_US_AUTO', 'PROJECT_AUTO', ...tools.map(t => t.group)];
    const view = names.filter(n => all[n]).map(n => {
        const tool = tools.find(t => t.group === n);
        return { name: n, type: all[n].type, now: all[n].now, tool: tool ? { id: tool.id, label: tool.label, probe: tool.probe } : null, options: all[n].all || [] };
    });
    const nodes = Object.values(all)
        .filter(p => !BUILTIN.has(p.name) && !['Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay'].includes(p.type))
        .map(p => ({ name: p.name, type: p.type, delay: lastDelay(p), alive: p.alive !== false, multiplier: multiplier(p.name) }));
    return { groups: view, nodes };
}

/** 一个组当前实际出口（跟着 select / url-test 往下追到具体节点）。 */
async function resolveNow(settings, group) {
    const all = (await controller(settings).proxies()).proxies || {};
    let cur = group;
    for (let i = 0; i < 6 && all[cur] && all[cur].now; i++) cur = all[cur].now;
    return cur;
}

async function select(settings, group, name) {
    const c = controller(settings);
    await c.select(group, name);
    await c.flushConnections({ chains: [group] }).catch(() => {});
    return { group, now: name };
}

async function delay(settings, name, url, timeout = 5000) {
    try {
        const r = await controller(settings).delay(name, url, timeout);
        return { name, delay: r.delay, ok: true };
    } catch (error) {
        return { name, delay: null, ok: false, error: error.message.replace(/^controller .*?→ /, '') };
    }
}

async function groupDelay(settings, group, url, timeout = 5000) {
    try { return await controller(settings).groupDelay(group, url, timeout); } catch { return {}; }
}

/** 每个 AI 工具：当前出口节点 + 用该工具真实端点测的延迟。 */
async function toolLatency(settings) {
    const tools = loadTools();
    return Promise.all(tools.map(async t => {
        const node = await resolveNow(settings, t.group).catch(() => null);
        const d = node ? await delay(settings, t.group, t.probe, 6000) : { ok: false, error: '组不存在' };
        return { id: t.id, label: t.label, group: t.group, node, delay: d.delay, ok: d.ok, error: d.error || null };
    }));
}

async function autoSelect(settings, { maxCandidates = 10, log = () => {} } = {}) {
    const c = controller(settings);
    const main = await c.proxy(MAIN);
    const original = main.now;
    if (settings.residential?.enabled && settings.residential.scope !== 'ai') {
        await c.select(MAIN, settings.residential.node);
        return { ok: true, selected: settings.residential.node, tried: 0 };
    }
    if (settings.linePolicies?.default) return { ok:true, selected:main.now, tried:0 };
    // 每个端点探两轮：同一节点对 api.openai.com 时通时断（10-27 实测一半 TLS 超时），只探一次会把半坏节点选上
    const { isGeminiBlocked, tierOf } = require('./line-policy.cjs');
    const probeUrls = settings.residential?.enabled && settings.residential.scope === 'ai'
        ? ['https://www.google.com/generate_204', 'https://api.github.com/']
        : ['https://www.google.com/generate_204', 'https://chatgpt.com/', 'https://api.openai.com/v1/models', 'https://api.anthropic.com/v1/models'];
    const rounds = 2;
    const delays = { ...(await groupDelay(settings, 'PROJECT_AUTO', 'https://www.gstatic.com/generate_204', 4000, '204')) };
    const ranked = Object.entries(delays)
        .filter(([n, d]) => d > 0 && !isGeminiBlocked(n))
        .sort((a, b) => (tierOf(a[0]) - tierOf(b[0])) || (a[1] - b[1]))
        .map(([n]) => n);
    const poolOrder = ['PROJECT_SMART_AUTO', 'PROJECT_USEU_AUTO', 'PROJECT_JP_AUTO', 'PROJECT_US_AUTO'].filter(n => (main.all || []).includes(n));
    const candidates = [...poolOrder, ...ranked.filter(n => (main.all || []).includes(n)), ...(main.all?.includes('PROJECT_AUTO') ? ['PROJECT_AUTO'] : [])].slice(0, maxCandidates);
    const failures = [];
    for (const cand of candidates) {
        try {
            await c.select(MAIN, cand);
            for (let i = 0; i < rounds; i++) {
                const rs = await Promise.all(probeUrls.map(u => probeViaProxy(u, Number(settings.mixedPort), 8000).catch(e => ({ error: e.message, url: u }))));
                const bad = rs.map((r, k) => [probeUrls[k], r]).find(([, r]) => r.error || !r.reachable);
                if (bad) throw new Error(`${bad[0]} ${bad[1].error || `HTTP ${bad[1].status}`}`);
            }
            log(`选中 ${cand}`);
            return { ok: true, selected: cand, tried: failures.length + 1 };
        } catch (error) {
            failures.push(`${cand}: ${error.message}`);
            log(`候选 ${cand} 不通：${error.message}`);
        }
    }
    if (original) await c.select(MAIN, original).catch(() => {});
    return { ok: false, selected: original, warning: `没有候选节点通过探测，保留原选择 ${original}；是否可用以冒烟测试为准`, failures };
}

async function smoke(settings, { urls = SMOKE_URLS, cn = true, timeoutMs = 12000 } = {}) {
    const port = Number(settings.mixedPort);
    const list = cn ? [...urls, ...CN_URLS] : urls;
    const results = await Promise.all(list.map(async url => {
        try {
            const r = await probeViaProxy(url, port, timeoutMs);
            return { url, ok: r.reachable, status: r.status, ms: r.ms };
        } catch (error) {
            return { url, ok: false, error: error.message };
        }
    }));
    return { ok: results.every(r => r.ok), results };
}

module.exports = { groups, select, delay, groupDelay, toolLatency, autoSelect, smoke, multiplier, resolveNow, SMOKE_URLS };
