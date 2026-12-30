'use strict';
/** 用户视角的网络状态、网站检测与线路归属。只凭运行时证据报告实际路由。 */
const { loadTools } = require('./settings.cjs');
const net = require('./net.cjs');
const subs = require('./subscriptions.cjs');
const policy = require('./line-policy.cjs');
const mihomo = require('./mihomo.cjs');
const defaults = require('../rules/watched-sites.json');
const checks = new Map();
const serviceEndpoints=new Map([
    ['https://chatgpt.com/','https://api.openai.com/v1/models'],
    ['https://claude.ai/','https://api.anthropic.com/v1/models'],
    ['https://gemini.google.com/','https://generativelanguage.googleapis.com/v1beta/models'],
    ['https://github.com/','https://api.github.com/zen']
]);
const pending = new Map();

function siteUrl(input) {
    let url;
    try { url = new URL(/^https?:\/\//i.test(String(input).trim()) ? String(input).trim() : `https://${String(input).trim()}`); }
    catch { throw new Error('请输入有效的网站域名或 HTTPS 地址'); }
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !/^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/i.test(url.hostname) || /(^|\.)(localhost|local|internal|lan)$/i.test(url.hostname)) throw new Error('网站检测支持公共网站的 HTTPS 地址，不接受账号密码或自定义端口');
    url.hash = '';
    url.search = ''; // 检测不需要账号令牌或业务参数。
    return url.toString();
}
function sites(settings) {
    const list = Array.isArray(settings.watchedSites) ? settings.watchedSites : defaults;
    return list.slice(0, 12).map(s => {
        const url = siteUrl(s.url);
        return { name: String(s.name || new URL(url).hostname).slice(0, 50), url, host: new URL(url).hostname, check: checks.get(url) || null };
    });
}

function resolveRoute(all, providers, subscriptions, group, customProxies = []) {
    const chain = [], seen = new Set();
    let node = group;
    while (node && !seen.has(node) && chain.length < 12) {
        seen.add(node); chain.push(node);
        if (!all[node]?.now) break;
        node = all[node].now;
    }
    const isCustom = (customProxies || []).some(cp => cp.name === node);
    if (isCustom) {
        return { node: node || null, chain, mode: 'manual',
            alive: all[node]?.alive === false ? false : all[node]?.alive === true ? true : null,
            delay: (all[node]?.history || []).at(-1)?.delay ?? null,
            subscriptions: [{ id: 'custom', name: '自定义代理（属性未独立验证）' }],
            ambiguous: false, resolved: true };
    }
    const subscriptionIds = Object.entries(providers)
        .filter(([id, p]) => id !== 'default' && !id.startsWith('ADP_') && !id.startsWith('AI_') && id !== 'PROJECT_PROXY' && (p.proxies || []).some(v => (typeof v === 'string' ? v : v.name) === node))
        .map(([id]) => id);
    const automatic = chain.some(n => ['URLTest', 'Fallback'].includes(all[n]?.type));
    const direct = node === 'DIRECT';
    return { node: node || null, chain, mode: direct ? 'direct' : automatic ? 'automatic' : 'manual',
        alive: direct ? true : all[node]?.alive === false ? false : all[node]?.alive === true ? true : null,
        delay: direct ? 0 : (all[node]?.history || []).at(-1)?.delay ?? null,
        subscriptions: subscriptionIds.map(id => ({ id, name: subscriptions.find(s => s.id === id)?.name || id })),
        ambiguous: subscriptionIds.length > 1, resolved: direct || Boolean(all[node] && !all[node].now && !Array.isArray(all[node].all)) };
}

function routeEvidence(connection, providers, subscriptions, customProxies = []) {
    if (!connection) return null;
    const chains = connection.chains || [];
    const names = new Set(chains);
    if ((customProxies || []).some(cp => names.has(cp.name))) {
        return { kind: 'proxy', node: chains[0] || null, chains, rule: connection.rule || null, rulePayload: connection.rulePayload || null,
            process: connection.metadata?.process || null, subscriptions: [{ id: 'custom', name: '自定义代理（属性未独立验证）' }] };
    }
    const subscriptionIds = Object.entries(providers)
        .filter(([id, p]) => id !== 'default' && !id.startsWith('ADP_') && !id.startsWith('AI_') && id !== 'PROJECT_PROXY' && (p.proxies || []).some(v => names.has(typeof v === 'string' ? v : v.name)))
        .map(([id]) => id);
    return { kind: chains.includes('DIRECT') ? 'direct' : chains.length ? 'proxy' : 'unknown',
        node: chains[0] || null, chains, rule: connection.rule || null, rulePayload: connection.rulePayload || null,
        process: connection.metadata?.process || null, subscriptions: subscriptionIds.map(id => ({ id, name: subscriptions.find(s => s.id === id)?.name || id })) };
}

function resultState(result) {
    if (!result || result.error) return 'failed';
    if ([401, 403, 407, 429].includes(result.status)) return 'restricted';
    if (result.status >= 300 && result.status < 400) return 'redirect';
    if (result.status >= 200 && result.status < 300) return 'accessible';
    return 'response-error';
}

async function overview(settings, deps = {}) {
    const client = deps.client || net.controller(settings);
    const [engine, allResponse, providerResponse] = await Promise.all([
        (deps.status || mihomo.status)(settings), client.proxies().catch(() => null), client.providers().catch(() => null),
    ]);
    const all = allResponse?.proxies || {}, providers = providerResponse?.providers || {};
    const subscriptions = (deps.subscriptions || subs.list)();
    const customProxies = settings?.customProxies || [];
    const route = resolveRoute(all, providers, subscriptions, 'PROJECT_PROXY', customProxies);
    const lineQuality=require('./line-quality.cjs').summary(settings);
    const pin=settings.linePolicies?.default;
    if(pin && !policy.locked(settings,'default'))route.mode=pin.mode;
    if(pin?.mode==='manual' && !policy.locked(settings,'default')){
        route.mode='manual';
        route.onBackup=Boolean(pin.failover && route.resolved && route.node!==pin.name && route.node!=='REJECT');
        route.blocked=route.node==='REJECT';
    }
    const plans = subscriptions.map(s => {
        const live = providers[s.id];
        const view = subs.publicView(s, { provider: live });
        const sources = [...new Set(Object.values(view.quota.sources).filter(Boolean))];
        return { ...view,
            quotaUpdatedAt: live?.updatedAt || s.updatedAt || null, quotaSource: sources.length > 1 ? 'mixed' : sources[0] || null,
            count: live?.proxies?.length ?? s.count, inUse: route.subscriptions.some(p => p.id === s.id), loaded: Boolean(live) };
    });
    return { engine: { running: engine.running, healthy: engine.healthy, stopped: engine.intent?.intent === 'stopped' },
        route, subscriptions: plans, sites: sites(settings), lineQuality,
        outerWarnings: (deps.outerWarnings || mihomo.outerProxyWarnings)(),
        regions:policy.regionsFor(settings), regionLimited:Boolean(settings.lineRegions), linePolicies:policy.scopes(settings),
        scopes: [{ id: 'default', name: '默认线路', group: 'PROJECT_PROXY', route }, ...loadTools().map(t => ({ id: t.id, name: t.label, group: t.group, route: resolveRoute(all, providers, subscriptions, t.group, customProxies) }))],
        automation: { lineIntervalSec: 30, connectivityCheckIntervalSec: Number(settings.connectivityCheckIntervalSec || 15), providerIntervalSec: 3600, siteChecks: 'on-open', applicationRecovery: true,
            note: '默认自动优选（排除香港，首选美欧、其次日本）；每 15 秒实时探测出站连通，故障立即切线清连接并推送 ntfy 手机通知。' } };
}

async function diagnose(settings, input, { compare = true, ...deps } = {}) {
    const url = siteUrl(input), host = new URL(url).hostname;
    const client = deps.client || net.controller(settings);
    const [before, providerResponse] = await Promise.all([client.connections().catch(() => null), client.providers().catch(() => null)]);
    const providers = providerResponse?.providers || {}, subscriptions = (deps.subscriptions || subs.list)();
    const existing = (before?.connections || []).filter(c => String(c.metadata?.host || '').toLowerCase() === host).slice(0, 8);
    let observedRoute = null;
    const started = new Date().toISOString();
    const proxyTask = (async () => {
        try {
            const r = await (deps.probe || net.probeViaProxy)(url, Number(settings.mixedPort), 8000, { onConnected: async ({ sourcePort }) => {
                if (!sourcePort) return;
                const live = await client.connections().catch(() => null);
                const c = (live?.connections || []).find(c => Number(c.metadata?.sourcePort) === sourcePort && String(c.metadata?.host || '').toLowerCase() === host);
                observedRoute = routeEvidence(c, providers, subscriptions, settings?.customProxies);
            } });
            return { ...r, state: resultState(r) };
        } catch (error) { return { state: 'failed', error: error.message }; }
    })();
    const directTask = compare ? (deps.direct || net.probeDirect)(url, 8000).then(r => ({ ...r, state: resultState(r) }), e => ({ state: 'failed', error: e.message })) : Promise.resolve(null);
    const [proxy, direct] = await Promise.all([proxyTask, directTask]);
    const result = { url, host, at: started, proxy, direct, route: observedRoute,
        existing: existing.map(c => routeEvidence(c, providers, subscriptions, settings?.customProxies)),
        observationAvailable: Boolean(before),
        tip: proxy.state === 'restricted' ? '已连接到网站，但网站限制访问。检查账号、所在地区或网站限制；换线不一定能解决。'
            : proxy.state === 'redirect' ? '已收到网站跳转。这里只检测当前地址，不代表跳转后的页面或登录一定可用。'
            : proxy.state === 'accessible' ? '本次检测已收到正常响应。若浏览器仍打不开，请检查浏览器是否接入本软件，以及页面依赖的其它域名。'
            : direct?.state === 'accessible' ? '不使用本软件代理时可连接。可尝试为该网站改用直连，或更换代理线路后复测。'
            : '尚未确认网站可用。先更新订阅并测试其它线路；也可能是网站本身、登录或网络环境的问题。' };
    checks.set(url, result);
    return result;
}

async function serviceCheck(settings,url,probe=diagnose){
    const page=await probe(settings,url,{compare:false});
    const endpoint=serviceEndpoints.get(url);
    if(endpoint){
        // Anonymous, status only. An auth challenge proves reachability, not login.
        const api=await probe(settings,endpoint,{compare:false});
        page.service={host:api.host,status:api.proxy.status||null,
            state:api.proxy.status===401?'auth':api.proxy.state,
            route:api.route?.kind||'unknown',ms:api.proxy.ms??null};
    }
    return page;
}

async function checkSites(settings) {
    const list = sites(settings);
    // 同一批请求合并，最多同时检测两个网站，避免反复刷新堆积探测。
    const key = list.map(s => s.url).join('|');
    if (pending.has(key)) return pending.get(key);
    const task = (async () => {
        const results = [];
        for (let i = 0; i < list.length; i += 2) results.push(...await Promise.all(list.slice(i, i + 2).map(s => serviceCheck(settings, s.url))));
        return results;
    })().finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
}

async function lines(settings, { url = 'https://www.gstatic.com/generate_204', test = false, client = net.controller(settings) } = {}) {
    url = siteUrl(url);
    let all = (await client.proxies()).proxies || {};
    const providers = (await client.providers()).providers || {};
    const subscriptions = subs.list();
    let delays = null;
    let delayFailed = false;
    let testError = null;
    if (test) {
        try {
            delays = await client.groupDelay('PROJECT_AUTO', url, 6000);
        } catch (error) {
            if (error?.statusCode === 503 || error?.statusCode === 504 || /timeout|delay/i.test(error?.message || '')) {
                delayFailed = true;
                delays = {};
                testError = String(error.message || '测速超时').replace(/^controller .*?→ /, '');
                all = (await client.proxies().catch(() => null))?.proxies || all;
            } else {
                throw error;
            }
        }
    }
    const ids = new Set(Object.values(providers).flatMap(p => (p.proxies || []).map(v => typeof v === 'string' ? v : v.name)));
    // Built-in providers also enumerate policy groups and internal local hops.
    const scores=settings?.verifiedLines?new Map(require('./line-quality.cjs').state(settings).allowed.map(x=>[x.name,x.quality])):null;
    const options = settings?.linePolicies?.default && !policy.locked(settings,'default')
        ? all.PROJECT_AUTO?.all : all.PROJECT_PROXY?.all;
    const rows = [...ids].filter(name => {
        const entry = all[name];
        return (!scores||scores.has(name)) && policy.validLeaf(name) && policy.permitted(settings,name) && entry && !entry.now && !Array.isArray(entry.all) &&
            (!Array.isArray(options) || options.includes(name)) &&
            !/^(?:DIRECT|REJECT(?:-DROP)?|PASS|COMPATIBLE|GLOBAL|CLASH_VERGE_7897)$/i.test(name) &&
            !/^(?:AI_|ADP_)/.test(name);
    }).map(name => {
        const history = all[name].history || [];
        const value = delays
            ? (Object.hasOwn(delays, name) ? delays[name] : (delayFailed ? 0 : null))
            : history.at(-1)?.delay ?? null;
        return { name,...(scores?{quality:scores.get(name)}:{}), protocol: all[name].type || null, alive: all[name].alive !== false, delay: value, region:policy.region(name), multiplier:policy.multiplier(name), state: value == null ? 'unknown' : value > 0 ? 'responsive' : 'failed',
            subscriptions: resolveRoute(all, providers, subscriptions, name, settings?.customProxies).subscriptions };
    }).sort((a, b) => Number(a.state==='failed')-Number(b.state==='failed') || (b.quality?.score||0)-(a.quality?.score||0) || (a.delay > 0 ? a.delay : Infinity) - (b.delay > 0 ? b.delay : Infinity));
    return { rows, at: test ? new Date().toISOString() : null, url: test ? url : null,
        recommended: test ? rows.find(r => r.state === 'responsive')?.name || null : null,
        testError,
        outerWarnings: mihomo.outerProxyWarnings(),
        caveat: '测速只表示测试地址的连通情况。切换后请重新检测你要访问的网站。' };
}

function scopeGroup(id) {
    if (!id || id === 'default') return 'PROJECT_PROXY';
    const tool = loadTools().find(t => t.id === id);
    if (!tool) throw new Error('请选择有效的应用范围');
    return tool.group;
}
async function chooseLine(settings, { scope, name, mode }, client = net.controller(settings)) {
    const group = scopeGroup(scope);
    const selected = mode === 'automatic' ? 'PROJECT_AUTO' : mode === 'follow' && group !== 'PROJECT_PROXY' ? 'PROJECT_PROXY' : String(name || '');
    const proxy = await client.proxy(group);
    if (!(proxy.all || []).includes(selected)) throw new Error('这条线路不在可用范围内，请更新订阅或重新检测');
    if (mode === 'automatic' && proxy.all.includes('PROJECT_AUTO') && client.proxies) {
        await require('./front-routes.cjs').releaseAutoPools(client);
    }
    if (client.delay && !['PROJECT_AUTO','PROJECT_PROXY','DIRECT'].includes(selected)) {
        const sample = await client.delay(selected,'https://www.gstatic.com/generate_204',6000).catch(()=>null);
        if (!(sample?.delay > 0)) throw new Error('新线路未通过连通检测，保留原线路');
    }
    await client.select(group, selected);
    if (typeof client.flushConnections === 'function') await client.flushConnections({ chains: [group] }).catch(() => {});
    return { group, selected, message: '已切换线路并清理旧连接，新请求将立即走新通道' };
}

/**
 * 一键软重置 / 故障自愈：不断全机开关、不改系统快照，
 * 主动触发自动组测速选路 → 仅替换已确认失效的选择 → 只清理失效节点连接 → 立即重验并放行 AI 出口。
 */
async function heal(settings, { scope = 'all', client = net.controller(settings), guard = null, ensureCore = null } = {}) {
    const fronts = require('./front-routes.cjs');
    const probeUrl = 'https://www.gstatic.com/generate_204';
    if (ensureCore) await ensureCore();
    const allBefore = (await client.proxies()).proxies || {};
    await fronts.releaseAutoPools(client, allBefore);
    const autoGroups = [fronts.AUTO_FRONT, fronts.SMART_AUTO, ...fronts.SMART_POOLS, 'PROJECT_US_AUTO', 'PROJECT_AUTO',
        ...Object.keys(allBefore).filter(k=>k.startsWith('ADP_LINE_') && ['URLTest','Fallback'].includes(allBefore[k].type))
    ].filter(g => allBefore[g]);
    const delayMaps = await Promise.all(autoGroups.map(g => client.groupDelay(g, probeUrl, 4000, '204').catch(() => ({}))));
    // No sample means "unknown". A successful sample from any pool outweighs
    // an isolated failed sample for the same provider node.
    const measured = new Map();
    for (const delays of delayMaps) {
        for (const [name, ms] of Object.entries(delays || {})) {
            if (Number.isFinite(ms) && ms >= 0) measured.set(name, Math.max(ms, measured.get(name) || 0));
        }
    }
    const responsiveCount = [...measured.values()].filter(ms => ms > 0).length;
    const allAfter = (await client.proxies()).proxies || {};
    const main = allAfter.PROJECT_PROXY;
    const cur = main?.now;
    let switchedMain = null;
    const canSwitch = scope === 'all' && !settings.linePolicies?.default && cur && !(settings.residential?.enabled && settings.residential.scope !== 'ai');
    if (canSwitch && responsiveCount > 0) {
        const deadLeaf = ![fronts.SMART_AUTO, ...fronts.LEGACY_GROUPS,'DIRECT','REJECT'].includes(cur) && measured.get(cur) === 0;
        const emptyUS = cur === 'PROJECT_US_AUTO' && fronts.emptyRegionalPool(allAfter[cur]);
        const target = [fronts.SMART_AUTO, ...fronts.LEGACY_GROUPS].find(name => main.all?.includes(name) &&
            name !== cur && (name === fronts.SMART_AUTO || measured.get(allAfter[name]?.now) > 0));
        if (target && (deadLeaf || emptyUS)) {
            await client.select('PROJECT_PROXY', target);
            switchedMain = target;
        }
    }
    await fronts.activate(settings, client).catch(() => {});
    if (settings.aiGuard?.enabled && allAfter.AI_EXIT_PIN && allAfter.AI_EXIT_PIN.now !== settings.aiGuard.node) {
        await client.select('AI_EXIT_PIN', settings.aiGuard.node).catch(() => {});
    }

    const flushed = switchedMain && measured.get(cur) === 0 && typeof client.flushConnections === 'function'
        ? await client.flushConnections({chains: [cur]}).catch(() => ({ closed: 0, mode: scope }))
        : { closed: 0, mode: scope };

    let guardView = null;
    if (guard && settings.aiGuard?.enabled) {
        guardView = typeof guard.heal === 'function' ? await guard.heal() : (await guard.tick(), guard.status());
    }
    const frontNow = allAfter[fronts.AUTO_FRONT]?.now || allAfter.PROJECT_US_AUTO?.now || allAfter.PROJECT_AUTO?.now || null;
    const aiText = !settings.aiGuard?.enabled ? ''
        : guardView?.allowed ? `，AI 出口 ${guardView.latest?.ip || ''} 已放行`
        : guardView?.reason ? `，AI 状态：${guardView.reason}` : '';
    const ok = guard && settings.aiGuard?.enabled ? Boolean(guardView?.allowed) : responsiveCount > 0;
    return {
        ok,
        responsiveNodes: responsiveCount,
        frontNow,
        switchedMain,
        closedConnections: flushed.closed,
        guard: guardView,
        message: `已重测选优（${responsiveCount} 个可用节点）${switchedMain ? `、默认出站切回 ${switchedMain}` : ''}，清理 ${flushed.closed} 条旧连接${aiText}。`,
    };
}

function updateInfo() {
    const {PATHS,readJson}=require('./settings.cjs');
    const read=name=>readJson(require('node:path').join(PATHS.state,name),null);
    return {daily:read('core-schedule.json')?.time==='04:15', report:read('core-update.json')};
}

async function maintenance(settings, client = net.controller(settings), {daily, report}=updateInfo()) {
    const version = await client.version().catch(() => null);
    const recent = report?.latest && (!settings.engineRelease || report.checkedAt>settings.engineRelease.checkedAt);
    const status = {current:'已是最新稳定版', upgraded:'升级后验证通过', 'rolled-back':'升级未通过，已恢复旧版',
        failed:'本次检查或升级失败', protected:'保护模式下暂缓升级', inactive:'服务未运行，暂缓升级',
        'recovery-needed':'升级恢复未完成', recovered:'已恢复旧版', available:'发现新版'};
    return { appVersion: require('../package.json').version, engineVersion: version?.version || null,
        clientUpdate: require('./client-update.cjs').status(),
        latest: recent ? {version:report.latest,checkedAt:report.checkedAt} : settings.engineRelease || null,
        daily,
        updates: [
            { name: '订阅线路', automatic: true, status: '服务运行且订阅已启用时，每小时检查', detail: '线路与协议参数由订阅服务商提供；可随时手动更新。' },
            { name: '网络引擎', automatic: daily, status: status[report?.state] || (daily?'已安排每日检查':'尚未启用定时升级'),
                detail: daily?'每天 04:15 检查官方稳定版。通过校验和隔离测试后升级，重启验证失败会回退。':'可手动检查官方稳定版，或按安装说明启用每日升级。' },
            { name: '网站分流规则', automatic: false, status: '随软件版本维护', detail: '检测后可为单个网站选择代理或直连；基础规则和地区数据目前不自动更新。' },
            require('./client-update.cjs').describe(),
        ], releaseUrl: 'https://github.com/MetaCubeX/mihomo/releases/latest' };
}

async function checkEngineRelease(settings, get = net.httpsGet) {
    const response = await get('https://api.github.com/repos/MetaCubeX/mihomo/releases/latest', { proxyPort: settings.mixedPort, timeoutMs: 12000, headers: { Accept: 'application/vnd.github+json' } });
    if (response.status !== 200) throw new Error('暂时无法检查官方更新，请稍后重试或打开官方发布页');
    const data = JSON.parse(response.body);
    if (!/^v?\d+\.\d+\.\d+[\w.-]*$/.test(data.tag_name) || data.prerelease || data.draft) throw new Error('官方返回的稳定版信息无效');
    return { version: data.tag_name, checkedAt: new Date().toISOString(), url: `https://github.com/MetaCubeX/mihomo/releases/tag/${encodeURIComponent(data.tag_name)}` };
}

module.exports = { serviceCheck, siteUrl, sites, overview, resolveRoute, routeEvidence, resultState, diagnose, checkSites, lines, chooseLine, heal, maintenance, checkEngineRelease, scopeGroup };
