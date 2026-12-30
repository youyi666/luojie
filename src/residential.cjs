'use strict';
const fs = require('fs');
const net = require('net');
const { domainToASCII } = require('url');
const { PATHS, loadTools, saveSettings } = require('./settings.cjs');
const guard = require('./ai-guard.cjs');
const fronts = require('./front-routes.cjs');

const FRONT_GROUPS = fronts.AUTO_GROUPS;
const GUARDED_ENTRY = 'ADP_AI_GUARDED_ENTRY';
const protectedTool = (settings, tool) => settings.residential?.enabled && settings.residential.scope === 'ai' && ['claude', 'openai', 'gemini'].includes(tool);
function host(value) {
    const name = domainToASCII(String(value || '').trim().toLowerCase());
    if (!name || name.length > 253 || (!net.isIPv4(name) && !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(name))) throw new Error('请填写代理服务商提供的入口 IP 或域名，不含协议和路径');
    return name;
}
function plan(settings, input, options = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('住宅代理配置无效');
    const previous = (settings.customProxies || []).find(p => p.name === settings.residential?.node);
    const server = host(input.server), port = Number(input.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('代理端口应在 1–65535 之间');
    const username = String(input.username || '').trim();
    if (!username || username.length > 500 || /[\r\n\x00]/.test(username)) throw new Error('请填写有效的代理账号');
    const sameEndpoint = previous?.server === server && Number(previous.port) === port && previous.username === username;
    const password = typeof input.password === 'string' && input.password ? input.password : sameEndpoint ? previous.password : '';
    if (!password || password.length > 2000 || /[\r\n\x00]/.test(password)) throw new Error('新代理入口或账号需要填写密码；原入口可留空保留密码');
    const expectedIp = String(input.expectedIp || '').trim();
    if (expectedIp && !guard.publicIp(expectedIp)) throw new Error('认可出口 IP 须为有效的公网 IPv4；留空则不限制固定出口 IP');
    const dialerProxy = fronts.assertFront(settings, input.dialerProxy, fronts.resolve(settings, options.frontCandidates));
    const scope = input.scope || 'ai';
    if (!['ai', 'all'].includes(scope)) throw new Error('住宅代理范围无效');
    const node = settings.residential?.node || 'ADP_RESIDENTIAL';
    if (!previous && (settings.customProxies || []).some(p => p.name === node)) throw new Error('住宅节点名称与已有自定义代理冲突');
    const proxy = { name: node, type: 'http', server, port, username, password, dialerProxy };
    const aiGuard = guard.validateConfig({ ...guard.config(settings), enabled: true, node, expectedIp,
        intervalSec: input.intervalSec ?? guard.DEFAULTS.intervalSec,
        maxLatencyMs: input.maxLatencyMs ?? guard.DEFAULTS.maxLatencyMs,
        maxJitterMs: input.maxJitterMs ?? guard.DEFAULTS.maxJitterMs,
        autoResume: input.autoResume ?? true }, settings);
    const residential = { enabled: true, node, expectedIp, scope };
    const toolProxies = { ...(settings.toolProxies || {}) };
    // Older all-residential installations persisted the same pinned list on
    // every tool. GitHub must rejoin the ordinary pool when switching scope.
    if (scope === 'ai') delete toolProxies.github;
    if (Object.entries(settings.siteRoutes || {}).some(([domain, route]) => route === 'direct' && loadTools().filter(t => protectedTool({ residential }, t.id)).some(t => t.domains.some(d => domain === d || domain.endsWith('.' + d) || d.endsWith('.' + domain))))) throw new Error('AI 网站存在直连规则，请先恢复这些网站的默认路线');
    if (scope === 'all' && (settings.matchTarget === 'DIRECT' || Object.values(settings.siteRoutes || {}).includes('direct'))) throw new Error('全住宅模式不能包含直连覆写，请先恢复默认分流');
    return { ...settings, customProxies: [...(settings.customProxies || []).filter(p => p.name !== node), proxy], residential, aiGuard, toolProxies };
}
function view(settings, options = {}) {
    const r = settings.residential || {}, p = (settings.customProxies || []).find(p => p.name === r.node);
    const frontCandidates = fronts.resolve(settings, options.frontCandidates);
    const dialerProxy = p?.dialerProxy || p?.['dialer-proxy'] || '';
    const frontAuto = FRONT_GROUPS.includes(dialerProxy);
    const frontPinned = frontCandidates.includes(dialerProxy);
    const frontWarning = !dialerProxy ? '默认推荐使用 AI_FRONT_POOL 自动前置组，单节点抖动时自动无感切换。' :
        frontAuto ? '已启用高可用自动前置组（每 60 秒测速选优），单个机场节点掉线时自动故障转移。' :
            !frontPinned ? '原前置节点不在当前可用候选中；建议改用 AI_FRONT_POOL 自动前置组实现故障自愈。' :
                '当前绑定单个具体前置节点；若该节点掉线不会自动换线，日常高可用建议改选 AI_FRONT_POOL 自动前置组。';
    return { enabled: Boolean(r.enabled), scope: r.scope || 'all', expectedIp: r.expectedIp || '', node: r.node || '',
        server: p?.server || '', port: p?.port || '', username: p?.username || '', hasPassword: Boolean(p?.password),
        dialerProxy, frontGroups: FRONT_GROUPS, frontCandidates, frontAuto, frontPinned, frontWarning,
        policy: { intervalSec: guard.config(settings).intervalSec, maxLatencyMs: guard.config(settings).maxLatencyMs, maxJitterMs: guard.config(settings).maxJitterMs, autoResume: guard.config(settings).autoResume } };
}

function disablePlan(settings) {
    const residentialNode = settings.residential?.node;
    const residential = settings.residential ? { ...settings.residential, enabled: false } : { enabled: false, scope: 'ai' };
    const aiGuard = { ...guard.config(settings), enabled: false };
    const toolProxies = { ...(settings.toolProxies || {}) };
    if (residentialNode) {
        for (const [k, v] of Object.entries(toolProxies)) {
            if (Array.isArray(v) && v.includes(residentialNode)) delete toolProxies[k];
        }
    }
    return { ...settings, residential, aiGuard, toolProxies };
}

// Stage and validate before touching the live gate. Roll back both disk and kernel
// when activation fails; a failed rollback keeps the gate locked and is reported.
function create(deps = {}) {
    const configPath = deps.configPath || PATHS.config, settingsPath = deps.settingsPath || PATHS.settings;
    const build = deps.build || require('./config_builder.cjs').build;
    const validate = deps.validate || require('./validate.cjs').validate;
    const save = deps.save || saveSettings;
    return {
        async setup(settings, input, runtime) {
            const frontCandidates = fronts.resolve(settings, deps.frontCandidates);
            const candidate = plan(settings, input, { frontCandidates });
            const stage = `${configPath}.residential-${process.pid}-${require('crypto').randomUUID()}.yaml`;
            const beforeConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath) : null;
            const beforeSettings = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath) : null;
            let activated = false, touched = false;
            try {
                await build({ settings: candidate, configPath: stage, frontCandidates });
                const checked = await validate({ configPath: stage });
                if (!checked.ok) throw new Error('配置未通过内核校验，原设置保持不变');
                await runtime.guard.stop(); touched = true;
                fs.renameSync(stage, configPath);
                save({ customProxies: candidate.customProxies, residential: candidate.residential, aiGuard: candidate.aiGuard, toolProxies: candidate.toolProxies });
                await runtime.activate(candidate); activated = true;
                await runtime.guard.start();
                return { saved: true, verified: false, residential: view(candidate, { frontCandidates }), message: '独立 IP 配置已保存并应用，链路连通后将自动放行。' };
            } catch (error) {
                if (!touched) throw new Error('配置未能应用，原设置保持不变；请检查输入、订阅和内核校验');
                let rollbackFailed = false;
                try { await runtime.guard.stop(); } catch { rollbackFailed = true; }
                try {
                    if (beforeConfig) fs.writeFileSync(configPath, beforeConfig); else fs.rmSync(configPath, { force: true });
                    if (beforeSettings) fs.writeFileSync(settingsPath, beforeSettings); else fs.rmSync(settingsPath, { force: true });
                    await runtime.restore(settings, { activated });
                    if (settings.aiGuard?.enabled) await runtime.guard.start();
                } catch { rollbackFailed = true; }
                throw new Error(rollbackFailed ? '配置应用失败，恢复未完成；AI 保护入口保持锁定，请查看服务状态后重试' : '配置应用失败，已恢复原设置与内核配置；AI 连接需重新检测');
            } finally { fs.rmSync(stage, { force: true }); }
        },
        async disable(settings, runtime) {
            const frontCandidates = fronts.resolve(settings, deps.frontCandidates);
            const candidate = disablePlan(settings);
            const stage = `${configPath}.residential-off-${process.pid}-${require('crypto').randomUUID()}.yaml`;
            const beforeConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath) : null;
            const beforeSettings = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath) : null;
            let activated = false, touched = false;
            try {
                await build({ settings: candidate, configPath: stage, frontCandidates });
                const checked = await validate({ configPath: stage });
                if (!checked.ok) throw new Error('停用后的分流配置未通过内核校验，原设置保持不变');
                await runtime.guard.stop(); touched = true;
                fs.renameSync(stage, configPath);
                save({ residential: candidate.residential, aiGuard: candidate.aiGuard, toolProxies: candidate.toolProxies });
                await runtime.activate(candidate); activated = true;
                return { saved: true, enabled: false, residential: view(candidate, { frontCandidates }), message: '已停用独立 IP：AI 与海外流量已切回订阅自动容灾池；已保存的连接资料保留在本机，需要时可随时重开。' };
            } catch (error) {
                if (!touched) throw error;
                try {
                    if (beforeConfig) fs.writeFileSync(configPath, beforeConfig); else fs.rmSync(configPath, { force: true });
                    if (beforeSettings) fs.writeFileSync(settingsPath, beforeSettings); else fs.rmSync(settingsPath, { force: true });
                    await runtime.restore(settings, { activated });
                    if (settings.aiGuard?.enabled) await runtime.guard.start();
                } catch { throw new Error('停用独立 IP 失败且恢复未完成，请点击刷新链路或检查服务状态'); }
                throw new Error('停用独立 IP 未完成，已恢复原设置');
            } finally { fs.rmSync(stage, { force: true }); }
        },
    };
}
module.exports = { FRONT_GROUPS, GUARDED_ENTRY, protectedTool, host, plan, disablePlan, view, create };
