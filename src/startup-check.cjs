'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { PATHS, assertPortsAllowed } = require('./settings.cjs');

function createStartupCheck(deps = {}) {
    const files = deps.paths || PATHS, exists = deps.exists || fs.existsSync;
    return async function check(settings) {
        const checks = [];
        const add = (id, title, status, message, target = null, label = '去配置') => checks.push({ id, title, status, message, ...(target ? { action: { target, label } } : {}) });
        const windows = (deps.platform || process.platform) === 'win32';
        const version = deps.nodeVersion || process.versions.node;
        add('runtime', '运行环境', windows && Number(version.split('.')[0]) >= 20 ? 'ok' : 'missing', windows ? Number(version.split('.')[0]) >= 20 ? 'Windows 与 Node.js 运行环境已就绪。' : '请安装 Node.js 20 或以上版本，然后重新打开络阶。' : '全机接管需要在 Windows 上运行。', 'environment', '查看安装说明');
        let writable = true;
        try { (deps.access || fs.accessSync)(exists(files.data) ? files.data : files.root, fs.constants.W_OK); } catch { writable = false; }
        add('storage', '本机配置保存', writable ? 'ok' : 'missing', writable ? '配置目录可写，可保存订阅和恢复备份。' : '配置目录无法写入。请将整个络阶文件夹移到你有写入权限的位置后重新打开。', writable ? null : 'environment', '查看处理方法');
        const core = exists(files.bin);
        const missingGeo = Object.keys(require('./integrity.cjs').pins)
            .filter(name => name !== 'mihomo.exe' && !exists(path.join(files.runtime, name)));
        const installed = core && !missingGeo.length;
        add('engine', '网络运行文件', installed ? 'ok' : 'missing', installed ? '代理内核与分流数据已安装。' :
            !core ? '缺少代理内核，请检查 bin 文件夹中的 mihomo.exe。' : '缺少分流数据：' + missingGeo.join('、'),
            installed ? null : 'environment', '准备运行文件');
        let portsValid = true;
        try { assertPortsAllowed(settings); require('./config_builder.cjs').checkDns(settings.dns); } catch { portsValid = false; }
        add('network-config', '基础网络配置', portsValid ? 'ok' : 'missing', portsValid ? '端口与节点 DNS 配置已通过检查。' : '端口或节点 DNS 配置不完整。请按安装说明检查设置，勿直接改动生成文件。', portsValid ? null : 'environment', '查看配置位置');
        const subscriptions = (deps.subscriptions || require('./subscriptions.cjs').list)();
        const enabled = (Array.isArray(subscriptions) ? subscriptions : []).filter(s => s.enabled);
        const cached = enabled.filter(s => /^sub_[a-z0-9]+$/i.test(s.id) && exists(path.join(files.providers, `${s.id}.yaml`)));
        add('subscriptions', '日常网络订阅', cached.length ? 'ok' : 'missing', cached.length ? `已有 ${cached.length} 份启用并缓存的订阅。` : enabled.length ? '订阅已启用，但还没有可用的本机线路缓存。请更新订阅，或重新导入节点。' : '尚无启用的订阅。进入「我的订阅」，粘贴服务商订阅链接，或导入已有节点。', cached.length ? null : 'subscriptions', enabled.length ? '更新订阅' : '添加订阅');
        const guardConfig = require('./ai-guard.cjs').config(settings);
        const residential = settings.residential || {};
        const aiExitEnabled = Boolean(residential.enabled || guardConfig.enabled);
        const proxy = (settings.customProxies || []).find(p => p.name === residential.node);
        const missingFields = [];
        if (residential.enabled) {
            for (const [name, valid] of [['服务商入口', Boolean(proxy?.server)], ['端口', Number(proxy?.port) > 0 && Number(proxy?.port) <= 65535], ['用户名', Boolean(proxy?.username)], ['密码', Boolean(proxy?.password)], ['认可出口 IP', !residential.expectedIp || require('./ai-guard.cjs').publicIp(residential.expectedIp)]]) if (!valid) missingFields.push(name);
        }
        let guardValid = false;
        try { require('./ai-guard.cjs').validateConfig(guardConfig, settings); guardValid = guardConfig.enabled && Boolean(guardConfig.node) && (!guardConfig.expectedIp || require('./ai-guard.cjs').publicIp(guardConfig.expectedIp)); } catch { /* configuration guidance below */ }
        const identityMatches = !residential.enabled || (guardConfig.node === residential.node && (guardConfig.expectedIp || '') === (residential.expectedIp || ''));
        const aiConfigured = aiExitEnabled && guardValid && !missingFields.length && identityMatches;
        if (!aiExitEnabled) {
            add('ai-exit', 'AI 独立出口（可选）', 'info', '当前未启用独立 IP：AI 与日常海外流量直接使用订阅自动容灾池；有需要时可随时选配独立出口。');
        } else {
            add('ai-exit', 'AI 独立出口', aiConfigured ? 'ok' : 'missing', aiConfigured ? '独立出口资料与保护策略已配置；链路连通后自动放行。' : missingFields.length ? `请补齐：${missingFields.join('、')}。认可出口 IP 可留空（不限制固定 IP），若填写须为有效公网 IPv4。` : !identityMatches ? '独立出口与保护策略不一致，请在首页重新保存独立 IP 配置。' : '独立出口配置不完整，请补齐资料或停用独立 IP 改走普通订阅自动池。', aiConfigured ? null : 'residential', '配置独立 IP');
        }
        const elevated = await (deps.elevated || (async () => true))();
        add('permissions', '全机接管权限', elevated ? 'ok' : 'warning', elevated ? '管理员权限已就绪，可使用全机代理开关。' : '当前可查看面板。全机接管需要管理员权限，请使用桌面「络阶网络助手」入口重新打开，并允许 Windows 权限提示。', elevated ? null : 'environment', '查看启动方法');
        const live = await (deps.live || (async () => ({})))(settings);
        if (['starting', 'recovery'].includes(live.computer?.phase)) add('recovery', '上次网络操作', 'warning', '上次接管尚未完成。请先在首页点击「一键关闭并恢复原设置」，恢复后再开启。', 'computer', '去恢复网络');
        else {
            const systemActive = Boolean(live.applications?.managed || live.system?.enabled);
            const networkMessage = live.computer?.active
                ? '全机代理正在运行，打开客户端会保留当前状态。'
                : systemActive
                    ? '系统代理已开启，打开客户端会保留当前状态。日常使用无需开启全机接管。'
                    : '客户端已打开。要接管电脑网络，请使用首页开启系统代理或全机代理。';
            add('network-state', '网络开关', 'info', networkMessage);
        }
        if (aiConfigured && !live.guard?.allowed) add('ai-connection', 'AI 连接状态', 'warning', live.guard?.reason || '独立出口已配置但尚未放行。请刷新链路或查看 AI 连接；手动暂停不会自动解除。', 'ai-check', '查看 AI 连接');
        const issues = checks.filter(c => ['missing', 'warning'].includes(c.status));
        const missing = checks.filter(c => c.status === 'missing');
        return { checkedAt: new Date().toISOString(), ready: !issues.length, configurationReady: !missing.length, issues: issues.length,
            headline: missing.length ? `还有 ${missing.length} 项配置需要完成` : issues.length ? `还有 ${issues.length} 项需要处理` : '启动检查通过',
            summary: missing.length ? '按下面提示补齐配置，完成后点「重新检查」。打开客户端不会自动更改电脑网络。' : issues.length ? '安装和配置已齐，请处理下面的权限或连接提示。' : '环境和配置已就绪。网络开关保持原状态，可直接使用首页控制。', checks };
    };
}
module.exports = { createStartupCheck };
