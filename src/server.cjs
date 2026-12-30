'use strict';
/**
 * 守护进程：本地 Web UI + API + 看门狗 + 流量累加。只监听 127.0.0.1。
 * 防跨站：校验 Host 头（防 DNS rebinding），所有写操作要求自定义头 X-ADP: 1（普通网页跨域带不上，会被预检拦掉）。
 * controller 的 secret 只留在服务端，页面拿不到。
 * mihomo 是 detached 的独立进程：这个守护进程挂了/被杀，代理照样在跑；重开界面即可。
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { PATHS, loadSettings, saveSettings, writeJson, ensureDirs, loadTools } = require('./settings.cjs');
const { controller, healthy } = require('./net.cjs');
const subs = require('./subscriptions.cjs');
const { build, addObservedDomains } = require('./config_builder.cjs');
const mihomo = require('./mihomo.cjs');
const nodes = require('./nodes.cjs');
const inject = require('./inject.cjs');
const traffic = require('./traffic.cjs');
const usage = require('./usage.cjs');
const network = require('./network.cjs');
const linePolicy = require('./line-policy.cjs');
const lineQuality = require('./line-quality.cjs');
const routing = require('./routing-mode.cjs');
const notify = require('./notify.cjs');
const failover = require('./failover.cjs');
const ready = (s,options) => require('./ready.cjs').ready(s,{
    ...options, onReload:()=>{reloadAttempted = true;}
});
const { createWatchdog, tail: watchdogTail } = require('./watchdog.cjs');
const win = require('./winproc.cjs');
const access = require('./access.cjs');
const capture = require('./capture.cjs');
const windowsIntegration = require('./windows-integration.cjs').create();
const applicationProxy = require('./application-proxy.cjs').create();
const clients = require('./clients.cjs');
const migration = require('./migration.cjs');
const daemon = require('./daemon.cjs');
const aiGuard = require('./ai-guard.cjs');
const residential = require('./residential.cjs');
const residentialManager = residential.create();
const computer = require('./computer.cjs').create({ applications: applicationProxy, prepareGuard: prepareApplicationProxy, adapterPending: () => watchdog.status().adapterPending });
const startupCheck = require('./startup-check.cjs').createStartupCheck({ elevated: async () => hostElevated === true,
    live: async () => {
        const [comp, apps, integration] = await Promise.all([
            computer.status(),
            applicationProxy.status(settings).catch(() => null),
            windowsIntegration.status(settings).catch(() => null),
        ]);
        return { guard: guard.status(), computer: comp, applications: apps, system: integration?.system || null };
    } });
const simpleStatus = require('./simple-status.cjs');
const healingTracker = simpleStatus.createHealingTracker();

const UI_DIR = path.join(PATHS.root, 'ui');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

const panel = require('./panel-auth.cjs');
const auth = panel.create();
const changes = require('./reverse-change.cjs');
const gate = changes.gate(), journal = changes.create();
let reloadAttempted = false, recovering = true, failures = 0;
let settings = loadSettings();
const getSettings = () => settings;
const acc = traffic.createAccumulator();
const watchdog = createWatchdog(getSettings, {
    cancelled: () => gate.busy() || recovering || changingAccess || changingResidential || changingGuard,
    trafficPaused: () => Boolean(guard.status().manualPaused),
    verifyTraffic: () => require('./computer.cjs').verifyTraffic(),
    onRecoveryStart: () => {
        healingTracker.start('watchdog', ['检测到代理程序未启动', '正在自动启动代理核心', '恢复线路并验证上网']);
        guard.lock('代理内核正在恢复，等待原固定线路重新就绪',false,{recoverable:true,terminate:false});
    },
    onRecoveryProgress: (stepIndex, detail) => healingTracker.advance(stepIndex, detail),
    onRecoveryFinish: async (ok, message) => {
        healingTracker.finish(ok, message);
        if (ok) { failures = 0; return; }
        if (++failures < 3 || gate.busy() || settings.fullComputer || aiGuard.config(settings).enabled ||
            settings.residential?.enabled || await require('./net.cjs').tcpOpen(Number(settings.mixedPort))) return;
        await gate.run(() => changes.recoverManaged({ windows:windowsIntegration, apps:applicationProxy,
            computer, settings, failed:true }));
    },
    verifyAdapter: () => require('./computer.cjs').verifyAdapter({ timeoutMs: 20000 }),
});
const failoverMonitor = failover.createFailoverMonitor(getSettings, {
    cancelled: () => gate.busy() || recovering || changingAccess || changingResidential || changingGuard || watchdog.status().busy,
    onCoreDown: () => watchdog.tick(),
    resetToAuto: async () => {
        settings = { ...saveSettings({ linePolicies: { ...settings.linePolicies, default: { ...linePolicy.DEFAULT_AUTO_POLICY } } }), uiPort: bindingPort };
        await applyConfig();
    },
    refreshSubscriptionsDirect: async () => {
        const items = subs.list().filter(s => s.enabled && s.kind === 'url');
        if (!items.length) return;
        const results = await Promise.all(items.map(item => subs.refresh(item.id, { proxyPort: undefined }).then(() => true, () => false)));
        if (results.some(Boolean)) await applyConfig();
    },
    onEvent: (level, text) => healingTracker.addEvent(level, text),
});
let backgroundHealing = false;
const guard = aiGuard.create(() => ({ ...loadSettings(), uiPort: bindingPort }), {
    // One missed exit sample must not interrupt active tunnels. A third miss
    // prompts a controller recheck, never an unconditional whole-PC restart.
    onTransientFailure: async ({ consecutiveTimeouts }) => {
        if (gate.busy() || recovering || consecutiveTimeouts < 2 || backgroundHealing || changingAccess || changingResidential || changingGuard) return;
        const view = guard.status();
        if (view.manualPaused || !view.enabled || view.allowed) return;
        backgroundHealing = true;
        try {
            if (await healthy(settings)) {
                if (changingAccess || changingResidential || changingGuard || guard.status().allowed) return;
                const result = await network.heal(settings, { scope: 'ai' });
                healingTracker.addEvent('warn', result.ok ? '已重测线路，等待 AI 出口复核' : '未测到可用线路，等待复测');
            } else if (consecutiveTimeouts >= 3 && !changingAccess && !changingResidential && !changingGuard) {
                await watchdog.tick();
            }
        } catch { healingTracker.addEvent('warn', '自动测速未完成，将继续复测'); }
        finally { backgroundHealing = false; }
    },
});
let changingGuard = false;
let lastLive = null;
let bindingPort = Number(settings.uiPort);
let development = false;
let changingAccess = false;
let applicationPreparationCancelled = false;
let changingResidential = false;
let hostElevated = null;
async function changeAccess(task) {
    if (changingAccess || changingGuard || changingResidential) throw new Error('网络设置正在处理，请稍候再试');
    changingAccess = true;
    try { return await task(); } finally {
        changingAccess = false;
        settings = { ...loadSettings(), uiPort: bindingPort };
    }
}
async function prepareApplicationProxy() {
    applicationPreparationCancelled = false;
    if (changingGuard) throw new Error('出口守护正在更新，请稍后重试');
    if (!await healthy(settings)) {
        const result = await ready(settings);
        if (!result.ok) throw new Error('新代理准备未通过，未修改应用接入设置');
    }
    if (aiGuard.config(settings).enabled) {
        await controller(settings).select(aiGuard.PIN, aiGuard.config(settings).node);
        await aiGuard.prepare(settings, guard, { isCancelled: () => applicationPreparationCancelled });
    }
}

/** 改了订阅/规则后：重建 → 校验 → 热加载（PUT /configs），不重启进程、不断现有连接。没在跑就只生成。 */
async function applyConfig({ matchTarget } = {}) {
    if (changingResidential) throw new Error('独立 IP 配置正在应用，请稍后重试');
    const b = await build({ settings, matchTarget });
    const v = await require('./validate.cjs').validateForRecovery();
    if (!v.ok) throw new Error(`新配置校验没过，未应用：${v.errors.join('；')}`);
    if (await healthy(settings)) {
        reloadAttempted = true;
        await controller(settings).call('PUT', '/configs?force=true', { path: PATHS.config }, 30000);
        await require('./front-routes.cjs').activate(settings, controller(settings));
        return { ...b, reloaded: true };
    }
    return { ...b, reloaded: false };
}

async function changeLine(body) {
    if (!await healthy(settings)) throw new Error('请先启动代理内核');
    const client = controller(settings);
    const {rows} = await network.lines(settings,{client});
    const item = linePolicy.plan(settings,body,rows);
    if (item.policy.mode==='manual') {
        const sample=await client.delay(item.policy.name,'https://www.gstatic.com/generate_204',6000).catch(()=>null);
        if (!(sample?.delay>0)) throw new Error('新线路未通过连通检测，保留原线路');
    }
    settings = {...saveSettings({linePolicies:{...settings.linePolicies,[item.id]:item.policy}}),uiPort:bindingPort};
    if (!(await applyConfig()).reloaded) throw new Error('内核未响应，已撤销修改');
    await linePolicy.verify(client,item,undefined,settings);
    // Do not tear down established connections (in particular remote desktops).
    return {group:item.group,policy:item.policy,message:'已切换线路并保存偏好，新连接开始生效'};
}

async function statusView() {
    const [st, sys, gitHttp, gitHttps] = await Promise.all([mihomo.status(settings), win.systemProxyAsync(), win.gitGlobalAsync('http.proxy'), win.gitGlobalAsync('https.proxy')]);
    return {
        mihomo: st,
        proxyUrl: inject.proxyUrl(settings),
        ports: { mixed: settings.mixedPort, controller: settings.controllerPort, ui: settings.uiPort },
        match: settings.matchTarget,
        watchdog: watchdog.status(),
        failover: failoverMonitor.status(),
        userEnv: inject.userEnvState(),
        gitProxy: { http: gitHttp, https: gitHttps },
        systemProxy: sys,
        subscriptions: subs.list().length,
        coreInstalled: fs.existsSync(PATHS.bin),
        tools: loadTools().map(t => ({ id: t.id, label: t.label, group: t.group, note: t.note })),
    };
}

const routes = {
    'GET /api/startup/check': () => startupCheck(settings),
    'POST /api/startup/prepare-files': () => ({ notes: require('./ready.cjs').setup(), message: '已准备本机能找到的运行文件，请重新检查。' }),
    'GET /api/computer': () => computer.status(),
    'POST /api/computer/start': () => changeAccess(() => computer.start()),
    'POST /api/computer/stop': () => changeAccess(() => computer.stop()),
    'GET /api/residential': () => residential.view(settings),
    'POST /api/residential/setup': async body => {
        if (changingResidential || changingGuard || changingAccess) throw new Error('网络设置正在处理，请稍后重试');
        changingResidential = true;
        try {
            const wasRunning = await healthy(settings);
            const previousGroups = wasRunning ? (await controller(settings).proxies()).proxies || {} : {};
            const selections = ['PROJECT_PROXY', aiGuard.PIN, ...loadTools().map(t=>t.group)].map(name=>[name,previousGroups[name]?.now]).filter(([,node])=>node);
            return await residentialManager.setup(settings, body, {
                guard,
                async activate(candidate) {
                    settings = { ...loadSettings(), uiPort: bindingPort };
                    if (wasRunning) await controller(settings).call('PUT', '/configs?force=true', { path: PATHS.config }, 30000);
                    else await mihomo.start(settings, { skipValidate: true });
                    const c = controller(settings);
                    await require('./residential-routing.cjs').applySelections(candidate, previousGroups, c);
                },
                async restore() {
                    settings = { ...loadSettings(), uiPort: bindingPort };
                    if (wasRunning) {
                        const c = controller(settings);
                        await c.call('PUT', '/configs?force=true', { path: PATHS.config }, 30000);
                        await require('./front-routes.cjs').activate(settings, c);
                        for (const [name,node] of selections) await c.select(name,node);
                    }
                    else { const stopped = await mihomo.stop(settings); if (stopped.refused) throw new Error('新内核已有依赖，未强行停止'); }
                },
            });
        } finally { settings = { ...loadSettings(), uiPort: bindingPort }; changingResidential = false; }
    },
    'POST /api/residential/disable': async () => {
        if (changingResidential || changingGuard || changingAccess) throw new Error('网络设置正在处理，请稍后重试');
        changingResidential = true;
        try {
            const wasRunning = await healthy(settings);
            const previousGroups = wasRunning ? (await controller(settings).proxies()).proxies || {} : {};
            const selections = ['PROJECT_PROXY', aiGuard.PIN, ...loadTools().map(t=>t.group)].map(name=>[name,previousGroups[name]?.now]).filter(([,node])=>node);
            return await residentialManager.disable(settings, {
                guard,
                async activate() {
                    settings = { ...loadSettings(), uiPort: bindingPort };
                    if (!wasRunning) return;
                    const c = controller(settings);
                    await c.call('PUT', '/configs?force=true', { path: PATHS.config }, 30000);
                    const all = (await c.proxies()).proxies || {};
                    const prevMain = previousGroups.PROJECT_PROXY?.now;
                    if (prevMain && prevMain !== settings.residential?.node && all.PROJECT_PROXY?.all?.includes(prevMain)) {
                        await c.select('PROJECT_PROXY', prevMain);
                    }
                    for (const t of loadTools()) {
                        if (all[t.group]?.all?.includes('PROJECT_PROXY')) await c.select(t.group, 'PROJECT_PROXY');
                    }
                    await c.flushConnections({ chains: ['AI_EXIT_PIN', settings.residential?.node, 'ADP_AI_GUARDED_ENTRY'].filter(Boolean) }).catch(() => {});
                },
                async restore() {
                    settings = { ...loadSettings(), uiPort: bindingPort };
                    if (wasRunning) {
                        const c = controller(settings);
                        await c.call('PUT', '/configs?force=true', { path: PATHS.config }, 30000);
                        await require('./front-routes.cjs').activate(settings, c);
                        for (const [name,node] of selections) await c.select(name,node);
                    }
                },
            });
        } finally { settings = { ...loadSettings(), uiPort: bindingPort }; changingResidential = false; }
    },
    'GET /api/guard': () => guard.status(),
    'GET /api/guard/apps': () => guard.candidates(),
    'POST /api/guard/check': async () => { await guard.tick(); return guard.status(); },
    'POST /api/guard/pause': async () => { applicationPreparationCancelled = true; await guard.lock('用户手动暂停了 AI 连接', false, { manual: true }); return guard.status(); },
    'POST /api/guard/resume': () => guard.resume(),
    'POST /api/guard/register': b => guard.register(b.pid),
    'POST /api/guard/remove': b => guard.remove(b.pid),
    'POST /api/guard/config': async b => {
        if (changingGuard || changingAccess || changingResidential) throw new Error('出口守护或应用接入正在更新，请稍后重试');
        changingGuard = true;
        try {
            const next = aiGuard.validateConfig({ ...aiGuard.config(settings), ...b }, settings);
            if (settings.residential?.enabled && (!next.enabled || next.node !== settings.residential.node || (next.expectedIp || '') !== (settings.residential.expectedIp || ''))) throw new Error('请在首页“配置或更换独立 IP”中修改住宅出口；这里可调整保护策略，或暂停 AI 连接');
            if (next.enabled) {
                const all = (await controller(settings).proxies()).proxies || {}, node = all[next.node];
                if (!node || node.now || node.all || ['DIRECT','REJECT','PASS','CLASH_VERGE_7897'].includes(next.node) || ['Direct','Reject','Pass'].includes(node.type)) throw new Error('请选择已加载的固定订阅节点，不支持直连、自动选线或外层代理');
            }
            await guard.stop();
            settings = saveSettings({ aiGuard: next });
            if (next.enabled) {
                await applyConfig();
                await controller(settings).select(aiGuard.PIN, next.node);
                await guard.start();
            }
            return guard.status();
        } finally { changingGuard = false; }
    },
    'GET /api/instance': () => {
        const info = { ...daemon.identity, elevated: hostElevated };
        try {
            auth.ensurePublished(bindingPort);
            return { ...info, keyReady:true };
        } catch {
            // Still identify the live process so recovery never kills a working guard.
            return { ...info, keyReady:false };
        }
    },
    'GET /api/access/status': async () => {
        let browser = null;
        try { browser = access.browserPlan(settings).browser; } catch { /* 页面说明未安装 */ }
        const [integration, applications, sandboxGuard] = await Promise.all([windowsIntegration.status(settings), applicationProxy.status(settings), aiGuard.readStatus(settings).catch(()=>null)]);
        return { browser, sandbox: clients.sandboxStatus(settings, sandboxGuard), codexAvailable: Boolean(inject.findCodexCli()), integration: { ...integration, applications, computer: await computer.status() },
            residential: { ...residential.view(settings), guard: guard.status() } };
    },
    'GET /api/access/apps': () => clients.connectionStatus(settings),
    'POST /api/access/applications/apply': () => changeAccess(async () => {
        if (!await healthy(settings)) { const result = await ready(settings); if (!result.ok) throw new Error('日常网络尚未就绪，未修改接入设置'); }
        return applicationProxy.apply(settings);
    }),
    'POST /api/access/applications/check': () => changeAccess(async () => { if (!aiGuard.config(settings).enabled) throw new Error('当前未启用独立出口，AI 已直接使用订阅自动池'); await prepareApplicationProxy(); return guard.status(); }),
    'POST /api/access/applications/restore': () => changeAccess(() => applicationProxy.restore()),
    'POST /api/access/antigravity': () => changeAccess(async () => { await aiGuard.assertReady(settings); return clients.launchAntigravity(settings); }),
    'POST /api/access/browser': async b => { await aiGuard.assertReady(settings); return access.launchBrowser(settings, { browser: b.browser || 'auto', urls: b.url ? [b.url] : b.urls || undefined, fresh: b.fresh === true, resetProfile: b.resetProfile === true }); },
    'POST /api/access/open-auth': b => clients.openAuth(settings, b.url, { browser: b.browser }),
    'POST /api/access/claude-check': () => clients.claudeCheck(settings),
    'POST /api/access/client-env': b => { settings = saveSettings({ clientEnv: require('./settings.cjs').validateClientEnv(b) }); return settings.clientEnv; },
    'POST /api/access/codex-check': async () => { await aiGuard.assertReady(settings); return access.startCodexCheck(settings); },
    'GET /api/access/codex-check': (_b, q) => access.codexCheck(q.get('id')),
    'POST /api/access/capture': b => capture.start(settings, { seconds: b.seconds ?? 30 }),
    'GET /api/access/capture': (_b, q) => capture.get(q.get('id')),
    'POST /api/access/capture/stop': b => capture.stop(b.id),
    'POST /api/access/capture/apply': async b => {
        const domains = capture.selected(b.id, b.domains);
        const observed = require('./config_builder.cjs').OBSERVED_FILE;
        const before = fs.existsSync(observed) ? fs.readFileSync(observed) : null;
        const config = fs.existsSync(PATHS.config) ? fs.readFileSync(PATHS.config) : null;
        try { const added = addObservedDomains(domains); return { added, apply: await applyConfig() }; }
        catch (error) {
            if (before) fs.writeFileSync(observed,before); else fs.rmSync(observed,{force:true});
            if (config) fs.writeFileSync(PATHS.config,config); else fs.rmSync(PATHS.config,{force:true});
            throw error;
        }
    },
    'POST /api/access/system/apply': () => changeAccess(() => windowsIntegration.applySystem(settings)),
    'POST /api/access/system/restore': () => changeAccess(() => windowsIntegration.restoreSystem()),
    'POST /api/access/startup': b => windowsIntegration.setStartup(b.enabled),
    'GET /api/access/migration': () => migration.audit(settings),
    'GET /api/simple/status': async () => {
        const [st, comp, startup, sys] = await Promise.all([
            mihomo.status(settings),
            computer.status(),
            startupCheck(settings).catch(() => ({})),
            win.systemProxyAsync().catch(() => ({})),
        ]);
        return simpleStatus.buildSimpleStatus({
            mihomo: st,
            computer: comp,
            sites: network.sites(settings),
            guard: guard.status(),
            startup,
            subscriptions: subs.list(),
            systemProxy: sys,
            healing: healingTracker.snapshot(),
            traffic: watchdog.status().traffic,
            adapterPending: watchdog.status().adapterPending,
            development,
        });
    },
    'GET /api/help/ai-report': async () => {
        const dohHosts = [
            'https://223.5.5.5/dns-query',
            'https://1.12.12.12/dns-query',
            'https://dns.alidns.com/dns-query',
            'https://doh.pub/dns-query',
        ];
        const [st, comp, startup, sys, ov, ln, dohChecks] = await Promise.all([
            mihomo.status(settings),
            computer.status(),
            startupCheck(settings).catch(() => ({})),
            win.systemProxyAsync().catch(() => ({})),
            network.overview(settings).catch(() => null),
            network.lines(settings).catch(() => null),
            Promise.all(dohHosts.map(u => require('./net.cjs').probeDirect(u, 4000)
                .then(r => ({ host: new URL(u).hostname, ok: r.status < 500, status: r.status, ms: r.ms }))
                .catch(e => ({ host: new URL(u).hostname, ok: false, error: require('./redact.cjs').redact(e.message) })))),
        ]);
        const outerWarnings = mihomo.outerProxyWarnings();
        const nodeSummary = ln ? (() => {
            const protocols = {};
            let alive = 0;
            for (const row of ln.rows || []) {
                const proto = row.protocol || 'unknown';
                protocols[proto] = (protocols[proto] || 0) + 1;
                if (row.alive !== false && (row.delay == null || row.delay > 0)) alive++;
            }
            return {
                total: (ln.rows || []).length,
                alive,
                protocols,
                chain: ov?.route?.chain || [],
                selectedAlive: ov?.route?.alive ?? null,
                selectedDelay: ov?.route?.delay ?? null,
            };
        })() : null;
        const simple = simpleStatus.buildSimpleStatus({
            mihomo: st,
            computer: comp,
            sites: network.sites(settings),
            guard: guard.status(),
            startup,
            subscriptions: subs.list(),
            systemProxy: sys,
            healing: healingTracker.snapshot(),
            traffic: watchdog.status().traffic,
            adapterPending: watchdog.status().adapterPending,
            development,
        });
        return simpleStatus.buildAiHelpReport({
            simpleStatus: simple,
            systemProxy: sys,
            watchdogTail: require('./redact.cjs').redact(watchdogTail(25)),
            mihomo: st,
            guard: guard.status(),
            outerWarnings,
            nodeSummary,
            dohChecks,
        });
    },
    'GET /api/network/overview': async () => ({ ...await network.overview(settings), development,
        routingMode:routing.modeOf(settings), protectedExit:Boolean(settings.residential?.enabled || settings.aiGuard?.enabled) }),
    'POST /api/network/dns-check': () => routing.dnsCheck(),
    'POST /api/network/mode': b => changeAccess(() => routing.change(settings,b,{computer:()=>computer.status()})),
    'POST /api/network/heal': () => changeAccess(async () => {
        healingTracker.start('manual', ['检查代理程序状态', '切换并测试更快线路', '确认网络恢复']);
        try {
            const res = await network.heal(settings, {
                scope: 'all',
                guard,
                ensureCore: async () => {
                    if (!await healthy(settings)) {
                        healingTracker.advance(0, '代理程序未启动，正在拉起…');
                        const r = await ready(settings, { skipSelect: true });
                        if (!r.ok) throw new Error('网络内核尚未就绪，请检查订阅和运行文件后重试');
                    }
                    healingTracker.advance(1, '正在测速并切换最佳线路…');
                    if (settings.fullComputer) {
                        const live = await controller(settings).call('GET', '/configs').catch(() => null);
                        if (!live?.tun?.enable) await require('./computer.cjs').applyKernel(settings);
                    }
                },
            });
            if (!res.ok) throw new Error(res.message);
            healingTracker.finish(true, '测速完成，' + res.message);
            return res;
        } catch (error) {
            healingTracker.finish(false, `刷新未成功：${error.message}`);
            throw error;
        }
    }),
    'POST /api/network/sites/check': () => network.checkSites(settings),
    'POST /api/network/sites': b => {
        const current = network.sites(settings).map(({ name, url }) => ({ name, url }));
        const url = network.siteUrl(b.url);
        const next = b.remove ? current.filter(s => s.url !== url) : current.some(s => s.url === url) ? current : [...current, { name: String(b.name || new URL(url).hostname).slice(0, 50), url }];
        if (next.length > 12) throw new Error('最多关注 12 个网站，请先移除不需要的网站');
        settings = saveSettings({ watchedSites: next });
        return network.sites(settings);
    },
    'POST /api/network/diagnose': b => network.diagnose(settings, b.url, { compare:b.compare === true }),
    'POST /api/network/site-route': async b => {
        const host = new URL(network.siteUrl(b.url)).hostname;
        if (!['proxy', 'direct', 'auto'].includes(b.route)) throw new Error('请选择代理、直连或恢复默认');
        const siteRoutes = { ...(settings.siteRoutes || {}) };
        if (b.route === 'auto') delete siteRoutes[host]; else siteRoutes[host] = b.route;
        const previous = settings.siteRoutes || {};
        const previousConfig = fs.existsSync(PATHS.config) ? fs.readFileSync(PATHS.config) : null;
        settings = saveSettings({ siteRoutes });
        try { return { host, route: b.route, apply: await applyConfig() }; }
        catch (error) {
            settings = saveSettings({ siteRoutes: previous });
            if (previousConfig) fs.writeFileSync(PATHS.config, previousConfig);
            else fs.rmSync(PATHS.config, { force: true });
            throw error;
        }
    },
    'GET /api/network/lines': () => network.lines(settings),
    'POST /api/network/lines/test': b => network.lines(settings, { url: b.url || undefined, test: true }),
    'POST /api/network/lines/select': b => changeLine(b),
    'GET /api/maintenance': () => network.maintenance(settings),
    'GET /api/client-update': () => require('./client-update.cjs').status(),
    'POST /api/client-update/check': async () => require('./client-update.cjs').checkNow(settings, { proxyPort: (await healthy(settings)) ? settings.mixedPort : undefined }),
    'POST /api/client-update/apply': () => require('./client-update.cjs').applyNow({ settings }),
    'GET /api/notifications': () => ({ ntfy: notify.publicView(settings), failover: failoverMonitor.status() }),
    'POST /api/notifications/config': b => {
        const next = notify.validateConfig(b, settings.notifications?.ntfy);
        settings = { ...saveSettings({ notifications: { ntfy: next } }), uiPort: bindingPort };
        return { ntfy: notify.publicView(settings), failover: failoverMonitor.status() };
    },
    'POST /api/notifications/test': () => notify.sendTest(settings),
    'GET /api/failover/status': () => failoverMonitor.status(),
    'POST /api/failover/check': () => failoverMonitor.tick({ manual: true }),
    'POST /api/maintenance/check': async () => {
        const latest = await network.checkEngineRelease(settings);
        settings = saveSettings({ engineRelease: latest });
        return network.maintenance(settings);
    },
    'POST /api/subs/quick-add': async b => {
        let item;
        if (b.text) item = subs.addText(b.text, { name: b.name });
        else item = await subs.addUrl(String(b.url || '').trim(), { name: b.name, proxyPort: await healthy(settings) ? settings.mixedPort : undefined });
        if (!item.enabled) item = subs.setEnabled(item.id, true);
        // 成功保存和成功启用分开返回；配置失败不能在界面里报成「已经可用」。
        try {
            const active = await healthy(settings) ? await applyConfig() : await ready(settings, { skipSelect: true });
            return { subscription: subs.publicView(item), active: Boolean(active.reloaded || active.ok), result: active };
        } catch (error) { return { subscription: subs.publicView(item), active: false, error: error.message }; }
    },
    'POST /api/subs/set-active': async b => {
        if (!b.enabled) linePolicy.assertSubscriptionFree(settings,b.id);
        const item = subs.setEnabled(b.id, b.enabled);
        try { const apply = await applyConfig(); return { subscription: subs.publicView(item), applied: apply.reloaded, apply }; }
        catch (error) { return { subscription: subs.publicView(item), applied: false, error: error.message }; }
    },
    'POST /api/subs/refresh-active': async () => {
        const items = subs.list().filter(s => s.enabled && s.kind === 'url');
        const proxyPort = await healthy(settings) ? settings.mixedPort : undefined;
        const results = await Promise.all(items.map(async item => {
            try { const updated = await subs.refresh(item.id, { proxyPort }); return { id: item.id, name: item.name, ok: true, count: updated.count }; }
            catch (error) {
                const msg = error?.message && /客户端版本过旧|不兼容|只有套餐信息/.test(error.message)
                    ? error.message
                    : '下载失败，请检查服务商链接或网络后重试';
                return { id: item.id, name: item.name, ok: false, error: msg };
            }
        }));
        if (!results.some(r => r.ok)) return { results, applied: false, error: items.length ? '没有订阅更新成功，仍保留原线路' : '没有已启用的在线订阅' };
        try { const apply = await applyConfig(); return { results, applied: apply.reloaded }; }
        catch (error) { return { results, applied: false, error: error.message }; }
    },
    'GET /api/status': () => statusView(),
    'POST /api/ready': b => ready(settings, { matchTarget: b.match }),
    'POST /api/start': async () => {
        await build({ settings });
        const result = await mihomo.start(settings);
        await require('./front-routes.cjs').activate(settings, controller(settings));
        return result;
    },
    'POST /api/stop': async b => (await computer.status()).restoreAvailable ? changeAccess(() => computer.stop()) : mihomo.stop(settings, { force: Boolean(b.force) }),
    'POST /api/smoke': () => nodes.smoke(settings),
    'POST /api/apply': b => applyConfig({ matchTarget: b.match }),

    'GET /api/subs': () => subs.list().map(subs.publicView),
    'POST /api/subs/url': async b => subs.publicView(await subs.addUrl(String(b.url || '').trim(), { name: b.name, proxyPort: (await healthy(settings)) ? settings.mixedPort : undefined })),
    'POST /api/subs/text': b => subs.publicView(subs.addText(b.text, { name: b.name })),
    'POST /api/subs/verge-scan': () => subs.scanVerge().map(p => ({ uid: p.uid, name: p.name, type: p.type, count: p.count, current: p.current, url: p.url ? subs.maskUrl(p.url) : null })),
    'POST /api/subs/verge-import': b => subs.importVerge({ uids: b.uids }).map(subs.publicView),
    'POST /api/subs/refresh': async b => subs.publicView(await subs.refresh(b.id, { proxyPort: (await healthy(settings)) ? settings.mixedPort : undefined })),
    'POST /api/subs/toggle': b => {
        if (!b.enabled) linePolicy.assertSubscriptionFree(settings,b.id);
        return subs.publicView(subs.setEnabled(b.id,b.enabled));
    },
    'POST /api/subs/rename': b => subs.publicView(subs.rename(b.id, b.name)),
    'POST /api/subs/remove': async b => {
        linePolicy.assertSubscriptionFree(settings,b.id);
        const active = subs.list().some(s=>s.id===b.id && s.enabled);
        subs.remove(b.id);
        // Keep removal and validation inside the same rollback journal.
        const apply = active && (settings.linePolicies || settings.lineRegions) ? await applyConfig() : null;
        return { removed:b.id, apply };
    },
    'POST /api/providers/refresh': async () => {
        const c = controller(settings);
        const names = subs.list().filter(s => s.enabled && s.kind === 'url').map(s => s.id);
        const results = [];
        for (const n of names) results.push(await c.refreshProvider(n).then(() => ({ id: n, ok: true }), e => ({ id: n, ok: false, error: e.message })));
        return results;
    },

    'GET /api/groups': () => nodes.groups(settings),
    'POST /api/select': b => nodes.select(settings, b.group, b.name),
    'POST /api/delay': b => nodes.delay(settings, b.name, b.url || 'https://www.gstatic.com/generate_204'),
    'POST /api/group-delay': b => nodes.groupDelay(settings, b.group, b.url || 'https://www.gstatic.com/generate_204'),
    'GET /api/tool-latency': () => nodes.toolLatency(settings),
    'POST /api/auto-select': () => nodes.autoSelect(settings),

    'GET /api/traffic': () => ({ live: lastLive, today: acc.today(), unknownHosts: acc.unknownHosts() }),
    'GET /api/usage': async () => usage.usageByTool(await usage.refresh(settings)),
    'GET /api/usage/dashboard': async (_b, q) => usage.usageDashboard(await usage.refresh(settings), { days: q.get('days') || 14, end: q.get('end') || undefined }),
    'POST /api/observed': async b => ({ added: addObservedDomains(b.domains || []), apply: await applyConfig() }),

    'GET /api/inject/snippet': (_b, q) => ({ text: inject.snippet(settings, q.get('shell') || 'powershell', { tool: q.get('tool') || undefined }) }),
    'POST /api/inject/terminal': async b => { await aiGuard.assertReady(settings); await access.ensureNetwork(settings); return inject.openTerminal(settings, { tool: b.tool || undefined, cwd: b.cwd || undefined }); },
    'POST /api/inject/user-env/apply': () => changeAccess(() => inject.applyUserEnv(settings)),
    'POST /api/inject/user-env/restore': () => changeAccess(() => inject.restoreUserEnv()),
    'POST /api/inject/git/apply': async () => inject.applyGitProxy(settings, { alive: await healthy(settings) }),
    'POST /api/inject/git/restore': () => inject.restoreGitProxy(),
    'POST /api/inject/codex-desktop': () => changeAccess(async () => { await aiGuard.assertReady(settings); return clients.launchDesktop(settings); }),

    'GET /api/logs': (_b, q) => ({ text: q.get('which') === 'watchdog' ? require('./redact.cjs').redact(watchdogTail(80)) : mihomo.logTail(120) }),
};

function allowedHost(req) {
    const host = String(req.headers.host || '');
    return host === `127.0.0.1:${bindingPort}` || host === `localhost:${bindingPort}`;
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' http://127.0.0.1:8000",
        'Referrer-Policy':'no-referrer', 'X-Frame-Options':'DENY', 'Cross-Origin-Resource-Policy':'same-origin' });
    res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', c => { size += c.length; if (size > 4 * 1024 * 1024) { reject(new Error('请求太大')); req.destroy(); } else chunks.push(c); });
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            try { resolve(text ? JSON.parse(text) : {}); } catch { reject(new Error('请求体不是 JSON')); }
        });
        req.on('error', reject);
    });
}

async function writeRequest(url, body, fn) {
    if (recovering || backgroundHealing || require('./watchdog.cjs').recoveryState(settings)?.active)
        throw new Error('网络正在恢复，请稍候再试');
    if (routing.modeOf(settings) !== 'rule' && /^\/api\/(computer\/start|residential\/setup|guard\/config|network\/site-route)$/.test(url.pathname))
        throw new Error('请先切回智能分流，再修改接管、保护或网站规则');
    const comp = await computer.status();
    if (comp.busy) throw new Error('全机代理正在切换，请稍候再操作');
    if (comp.restoreAvailable && /^\/api\/(access\/(system|applications\/(apply|restore))|inject\/(user-env|git))/.test(url.pathname))
        throw new Error('全机代理已统一管理这些设置，请使用首页总开关关闭并恢复');
    const task = async () => {
        const data = await fn(body, url.searchParams);
        if (reloadAttempted && url.pathname.startsWith('/api/subs/') && !data?.error &&
            !settings.residential?.enabled && !settings.aiGuard?.enabled && routing.modeOf(settings)!=='direct') {
            const c=controller(settings);
            const policies=linePolicy.scopes(settings).filter(s=>s.policy && !s.locked);
            for(const item of policies)await linePolicy.verify(c,item,undefined,settings);
            if(!policies.some(s=>s.id==='default')){
                const test=await c.delay('PROJECT_PROXY','https://www.gstatic.com/generate_204',6000).catch(()=>null);
                if (!(test?.delay>0)) throw new Error('更新后线路未通过验证，恢复原配置');
            }
        }
        return data;
    };
    if (!/^\/api\/(subs\/.+|ready|start|apply|observed|network\/(site-route|mode|lines\/select)|guard\/config|access\/capture\/apply)$/.test(url.pathname))
        return task();
    reloadAttempted = false;
    const changingLine=url.pathname==='/api/network/lines/select';
    const group=changingLine?network.scopeGroup(body.scope):null;
    const previous=changingLine?(await controller(settings).proxy(group)).now:null;
    return journal.run(task, async () => {
        settings = { ...loadSettings(), uiPort:bindingPort };
        if (reloadAttempted && fs.existsSync(PATHS.config)) {
            const c = controller(settings);
            await c.call('PUT', '/configs?force=true', {path:PATHS.config}, 30000);
            await require('./front-routes.cjs').activate(settings, c);
            if (previous && (await c.proxy(group)).all?.includes(previous)) await c.select(group,previous);
        }
        if (url.pathname === '/api/guard/config' && aiGuard.config(settings).enabled) await guard.start();
    });
}

async function handle(req, res) {
    if (!allowedHost(req) || !panel.sameOrigin(req)) return send(res, 403, { ok: false, error: 'Host 不允许' });
    const url = new URL(req.url, `http://127.0.0.1:${settings.uiPort}`);
    if (url.pathname.startsWith('/api/')) {
        const token = req.headers['x-adp-token'];
        const read = req.method === 'GET';
        const identity = read && url.pathname === '/api/instance';
        if (!read && (req.method !== 'POST' || req.headers['x-adp'] !== '1' ||
            !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')))
            return send(res, 403, { ok:false, error:'请求格式无效' });
        if (!read && url.pathname === '/api/session') {
            const session = auth.exchange(token);
            return send(res, session ? 200 : 403, session ? {ok:true,data:{session}} : {ok:false,error:'登录已过期'});
        }
        if (!identity && !auth.valid(token))
            return send(res, 403, {ok:false,error:'请从络阶托盘或启动快捷方式重新打开面板'});
        if (!read && url.pathname === '/api/pair' && auth.native(token))
            return send(res, 200, {ok:true,data:{ticket:auth.ticket()}});
        const fn = routes[req.method + ' ' + url.pathname];
        if (!fn) return send(res,404,{ok:false,error:'没有这个接口'});
        try {
            if (identity) return send(res,200,{ok:true,data:await fn()});
            if (!gate.busy()) settings = { ...loadSettings(), uiPort: bindingPort };
            if (read) return send(res,200,{ok:true,data:await fn({},url.searchParams)});
            const body = await readBody(req);
            panel.checkInput(url.pathname,body,hostElevated);
            const data = url.pathname === '/api/guard/pause' ? await fn(body) :
                await gate.run(() => writeRequest(url,body,fn));
            return send(res,200,{ok:true,data});
        } catch (error) {
            return send(res,200,{ok:false,error:require('./redact.cjs').redact(error.message)});
        }
    }
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.join(UI_DIR, path.normalize(rel));
    if (!file.startsWith(UI_DIR + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'not found', 'text/plain; charset=utf-8');
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
}

async function pollTraffic() {
    try {
        const r = await controller(settings).connections();
        acc.ingest(r.connections || []);
        lastLive = { at: new Date().toISOString(), uploadTotal: r.uploadTotal, downloadTotal: r.downloadTotal, byTool: traffic.summarize(r.connections || []) };
    } catch { lastLive = null; }
}

function serve({ isolated = false } = {}) {
    ensureDirs();
    // Bind the loopback status endpoint without blocking on cold PowerShell.
    // Unknown elevation is never treated as permission to change the system.
    hostElevated = null;
    const elevation = win.runPsAsync("([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)")
        .then(value => { hostElevated = value.toLowerCase() === 'true'; })
        .catch(() => { hostElevated = null; console.error('[adp] Windows permission check unavailable'); });
    development = isolated;
    const server = http.createServer((req, res) => { handle(req, res).catch(e => send(res, 500, { ok: false, error: require('./redact.cjs').redact(e.message) })); });
    server.on('error', error => {
        if (error.code === 'EADDRINUSE') { console.error(`[adp] 界面端口 ${settings.uiPort} 已被占用（守护进程可能已在运行）`); process.exit(3); }
        throw error;
    });
    server.listen(isolated ? 0 : Number(settings.uiPort), '127.0.0.1', () => {
        bindingPort = server.address().port;
        settings.uiPort = bindingPort;
        let stage = 'journal.recover';
        try {
            if (!isolated && journal.recover()) settings = { ...loadSettings(), uiPort:bindingPort };
            stage = 'secureExisting';
            require('./settings.cjs').secureExisting();
            stage = 'publishKey';
            auth.publish(bindingPort);
            stage = 'writePid';
            writeJson(isolated ? path.join(PATHS.state,'development-ui.json') : PATHS.daemonPid, { pid: process.pid, port: bindingPort, startedAt: new Date().toISOString() });
        } catch (error) {
            // The runtime exception logger must not leave a half-started panel listening.
            server.close();
            server.closeAllConnections();
            process.exitCode = 1;
            const code = /^E[A-Z_]{1,36}$/.test(error?.code) ? error.code : 'FAILED';
            const detail = stage + ' (' + code + ')';
            console.error('[adp] [panel-start] ' + detail);
            logDaemonError('panel-start',detail);
            return;
        }
        recovering = !isolated;
        console.log(`[adp] ${isolated ? '可操作开发面板（原服务保持运行）' : '界面'} http://127.0.0.1:${bindingPort}/`);
        if (!isolated) {
            require('./client-update.cjs').schedule();
            elevation.then(async () => {
                await changes.recoverManaged({ windows:windowsIntegration, apps:applicationProxy, computer, settings });
                settings = { ...loadSettings(), uiPort:bindingPort };
            }).catch(error => logDaemonError('rollback', error)).finally(() => {
                recovering = false;
                if (!server.listening) return;
                if (aiGuard.config(settings).enabled) guard.start().catch(error => logDaemonError('guard',error));
                watchdog.start();
                failoverMonitor.start();
            });
            // The core only reads local providers. Keep hourly updates transactional.
            setInterval(async () => {
                if (gate.busy() || recovering || settings.fullComputer || settings.residential?.enabled ||
                    settings.aiGuard?.enabled || !subs.list().some(item=>item.enabled && item.kind==='url') ||
                    !await healthy(settings)) return;
                const route = '/api/subs/refresh-active';
                await gate.run(() => writeRequest(new URL(route,'http://127.0.0.1'),{},routes['POST '+route]))
                    .catch(e => logDaemonError('refresh',e));
            }, 3600000).unref();
            // Re-evaluate the exact endpoint fingerprints, including quarantined
        // candidates. A score sample alone never reloads a working selector.
        setInterval(async()=>{
            if(!settings.verifiedLines || gate.busy() || recovering || backgroundHealing ||
                settings.residential?.enabled || settings.aiGuard?.enabled ||
                routing.modeOf(settings)==='direct' || !await healthy(settings))return;
            await gate.run(async()=>{
                settings={...loadSettings(),uiPort:bindingPort};
                if(!settings.verifiedLines || (await computer.status()).busy)return;
                await lineQuality.refresh(settings);
                if(lineQuality.matches(settings,fs.readFileSync(PATHS.config,'utf8')))return;
                await writeRequest(new URL('/api/apply','http://127.0.0.1'),{},routes['POST /api/apply']);
            }).catch(e=>logDaemonError('verified-lines',e));
        },300000).unref();
        setInterval(pollTraffic, 3000).unref();
            setInterval(() => acc.flush(), 60000).unref();
        }
    });
    const logDaemonError = (tag, error) => {
        try {
            fs.mkdirSync(PATHS.logs, { recursive: true });
            fs.appendFileSync(path.join(PATHS.logs, 'watchdog.log'), `[${new Date().toLocaleString('zh-CN', { hour12: false })}] [${tag}] ${require("./redact.cjs").redact(error?.message || error).slice(0, 240)}\n`, 'utf8');
        } catch { /* ignore logging error */ }
    };
    process.on('uncaughtException', error => logDaemonError('uncaughtException', error));
    process.on('unhandledRejection', error => logDaemonError('unhandledRejection', error));
    const shutdown = async () => { failoverMonitor.stop(); await guard.stop(); if (!isolated) { acc.flush(); fs.rmSync(PATHS.daemonPid, { force: true }); } process.exit(0); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return server;
}

if (require.main === module) serve({ isolated: process.argv.includes('--isolated') });

module.exports = { serve, routes };
