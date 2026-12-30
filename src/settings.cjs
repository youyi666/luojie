'use strict';
/**
 * 路径与本机设置。所有运行时状态都在仓库内 data/（gitignore，每台机器独立，不放 Syncthing 同步目录，
 * 避免活文件被对端旧副本回滚）。生成的 mihomo 配置也在 data/runtime/，每次启动重建，不要手改。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const PATHS = {
    root: ROOT,
    data: DATA,
    bin: path.join(ROOT, 'bin', 'mihomo.exe'),
    rules: path.join(ROOT, 'rules'),
    runtime: path.join(DATA, 'runtime'),            // mihomo -d 目录：geo 数据、cache.db、providers/
    providers: path.join(DATA, 'runtime', 'providers'),
    config: path.join(DATA, 'runtime', 'mihomo.yaml'),
    subscriptions: path.join(DATA, 'subscriptions.json'),
    settings: path.join(DATA, 'settings.json'),
    state: path.join(DATA, 'state'),
    logs: path.join(DATA, 'logs'),
    backups: path.join(DATA, 'backups'),
    mihomoPid: path.join(DATA, 'state', 'mihomo.json'),
    intent: path.join(DATA, 'state', 'intent.json'),
    daemonPid: path.join(DATA, 'state', 'daemon.json'),
};

// 7897 属于 Clash Verge，永远不监听。17997 是现役实验包（start_dev_network / AI 中转 / tailscale serve 等都依赖它），
// 只有显式 takeover17997=true 才允许使用。
const RESERVED_PORTS = [7897];
const LEGACY_PORT = 17997;

const DEFAULTS = {
    fullComputer: false,
    mixedPort: 17998,
    controllerPort: 19098,
    uiPort: 19099,
    takeover17997: false,
    legacyWorkspace: '',
    matchTarget: 'PROJECT_PROXY',
    // proxy-server-nameserver 只放订阅服务商的私有 DNS，禁止混入公共 DNS（混入会拿到污染/不可用入口，节点握手 EOF）
    dns: {
        // 仅解析加密 DNS 服务自身的域名；节点域名交给下方加密 DoH 解析器。
        defaultNameserver: [
            'https://223.5.5.5/dns-query',
            'https://223.6.6.6/dns-query',
            'https://1.12.12.12/dns-query',
            'https://120.53.53.53/dns-query',
            'https://1.1.1.1/dns-query',
        ],
        nameserver: ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
        proxyServerNameserver: ['https://dns.alidns.com/dns-query', 'https://doh.pub/dns-query'],
    },
    nodeFilterUS: '(?i)(美国|美國|\\bUS\\b|USA|United States|America|Los Angeles|San Jose|Seattle|New York|Dallas|Silicon Valley|洛杉矶|圣何塞|西雅图|纽约|达拉斯|硅谷)',
    watchdogIntervalSec: 120,
    watchdogCooldownSec: 300,
    connectivityCheckIntervalSec: 15,
    notifications: {
        ntfy: {
            enabled: true,
            server: 'https://ntfy.sh',
            topic: '',
            token: '',
            cooldownSec: 300,
            notifyOnSwitch: true,
        },
    },
    usageSnapshotDir: '',
    // Claude / Codex 优先读本机 agentsview；快照文件仅作回退，以及补齐 gpt_relay。
    usageFromAgentsview: true,
    stripSslKeyLog: true,
    clientEnv: { timezone: '', lang: 'en_US.UTF-8', disableTelemetry: false },
    customProxies: [],
    toolProxies: {},
    noProxy: ['localhost', '127.0.0.1', '::1', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '.local', '.ts.net'],
};

function ensureDirs() {
    for (const dir of [PATHS.data, PATHS.runtime, PATHS.providers, PATHS.state, PATHS.logs, PATHS.backups]) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

// Windows PowerShell 5 can leave a UTF-8 BOM on an otherwise valid configuration.
function parseJsonFile(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function readJson(file, fallback) {
    let parsed;
    try { parsed = parseJsonFile(file); }
    catch (e) {
        if (e.code !== 'ENOENT' && [PATHS.settings,PATHS.subscriptions].includes(file)) throw new Error('本地配置损坏，保留原文件');
        return fallback;
    }
    return require('./private-data.cjs').transform(file,parsed,false);
}

function atomicWrite(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + crypto.randomBytes(12).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, {force:true}); }
}
function writeJson(file, value) {
  atomicWrite(file, JSON.stringify(require('./private-data.cjs').transform(file,value,true), null, 2));
}

function loadSettings({ readOnly = false } = {}) {
    const saved = readJson(PATHS.settings, {});
    const settings = {
        ...DEFAULTS,
        ...saved,
        dns: { ...DEFAULTS.dns, ...(saved.dns || {}) },
        notifications: {
            ...DEFAULTS.notifications,
            ...(saved.notifications || {}),
            ntfy: { ...DEFAULTS.notifications.ntfy, ...(saved.notifications?.ntfy || {}) },
        },
        clientEnv: validateClientEnv(saved.clientEnv),
    };
    for (const key of ['nameserver','defaultNameserver','proxyServerNameserver']) {
        const group = settings.dns[key];
        if (!Array.isArray(group) || !group.length || group.some(x => !/^(https|tls):\/\//i.test(x)))
            settings.dns[key] = DEFAULTS.dns[key];
    }
    const oldBootstrap = ['https://223.5.5.5/dns-query', 'https://1.1.1.1/dns-query'];
    if (Array.isArray(settings.dns.defaultNameserver) &&
        settings.dns.defaultNameserver.length === oldBootstrap.length &&
        settings.dns.defaultNameserver.every((v, i) => v === oldBootstrap[i])) {
        settings.dns.defaultNameserver = DEFAULTS.dns.defaultNameserver;
    }
    if (settings.secret && !/^[a-f0-9]{32,128}$/i.test(settings.secret))
    throw new Error('控制器密钥格式不安全，请在停用内核后重新生成');
  if (!settings.secret) {
        // controller 带 secret：mihomo 默认允许跨域，没有 secret 时任意网页都能改本机代理选择
        settings.secret = readOnly ? '' : crypto.randomBytes(32).toString('hex');
        if (!readOnly) writeJson(PATHS.settings, { ...saved, secret: settings.secret });
    }
    return settings;
}

function secureExisting() {
    if (process.platform !== 'win32') return;
    const vault = require('./private-data.cjs');
    vault.restrict(PATHS.data);
    const prepared = [];
    // Check both files, including authenticated fields from prior launches,
    // before replacing either file. Never log JSON or assertion diffs.
    for (const file of [PATHS.settings,PATHS.subscriptions]) {
        if (!fs.existsSync(file)) continue;
        const subs = file === PATHS.subscriptions;
        let step = subs ? 'ESUBS_READ' : 'ESETTINGS_READ';
        try {
            const st = fs.lstatSync(file);
            if (!st.isFile() || st.nlink !== 1) throw new Error();
            const source = fs.readFileSync(file, 'utf8');
            const raw = JSON.parse(source.replace(/^\uFEFF/, ''));
            if (!raw || typeof raw !== 'object' || Array.isArray(raw) !== subs) throw new Error();
            const pending = subs ? raw.some(s=>typeof s.url==='string' && s.url.length>0) :
                ['secret','customProxies','residential','aiGuard'].some(k=>raw[k] != null && !Object.hasOwn(raw[k],'protectedV1'));
            step = subs ? 'ESUBS_DECRYPT' : 'ESETTINGS_DECRYPT';
            const previous = vault.transform(file,raw,false);
            if (!pending) continue;
            step = subs ? 'ESUBS_ENCRYPT' : 'ESETTINGS_ENCRYPT';
            const encoded = JSON.stringify(vault.transform(file,previous,true),null,2);
            step = subs ? 'ESUBS_VERIFY' : 'ESETTINGS_VERIFY';
            const restored = vault.transform(file,JSON.parse(encoded),false);
            if (!require('node:util').isDeepStrictEqual(restored,previous)) throw new Error();
            prepared.push({file, source, encoded, subs});
        } catch (e) {
            if (/^E[A-Z_]{1,36}$/.test(e?.code)) throw e;
            throw Object.assign(new Error('配置保护中止 ('+step+')'),{code:step});
        }
    }
    for (const {file,source,encoded,subs} of prepared) {
        vault.checkKey(PATHS.data);
        if (fs.readFileSync(file,'utf8')!==source)
            throw Object.assign(new Error('配置已更改，请重新打开面板。'),{code:'ECONFIG_CHANGED'});
        try { atomicWrite(file,encoded); }
        catch {
            const code = subs ? 'ESUBS_WRITE' : 'ESETTINGS_WRITE';
            throw Object.assign(new Error('无法保存加密配置 ('+code+')'),{code});
        }
    }
}
function saveSettings(patch) {
    const saved = readJson(PATHS.settings, {});
    if (Object.hasOwn(patch, 'clientEnv')) {
        validateClientEnv(patch.clientEnv);
        patch = { ...patch, clientEnv: validateClientEnv({ ...DEFAULTS.clientEnv, ...saved.clientEnv, ...patch.clientEnv }) };
    }
    writeJson(PATHS.settings, { ...saved, ...patch });
    return loadSettings();
}

function validateClientEnv(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('客户端环境配置无效');
    const next = { ...DEFAULTS.clientEnv, ...value };
    if (typeof next.timezone !== 'string' || next.timezone.length > 100) throw new Error('时区格式无效');
    if (next.timezone) {
        try { new Intl.DateTimeFormat('en', { timeZone: next.timezone }); }
        catch { throw new Error('请使用有效时区，例如 America/New_York'); }
    }
    if (typeof next.lang !== 'string' || next.lang.length > 100 || (next.lang && !/^[a-zA-Z]{1,8}(?:[_-][a-zA-Z0-9]{1,8})*(?:\.[a-zA-Z0-9-]+)?(?:@[a-zA-Z0-9-]+)?$/.test(next.lang))) throw new Error('语言格式无效，例如 en_US.UTF-8');
    if (typeof next.disableTelemetry !== 'boolean') throw new Error('遥测退出开关必须为布尔值');
    return { timezone: next.timezone, lang: next.lang, disableTelemetry: next.disableTelemetry };
}

function assertPortsAllowed(settings) {
    for (const key of ['mixedPort', 'controllerPort', 'uiPort']) {
        const port = Number(settings[key]);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`${key}=${settings[key]} 不是合法端口`);
        if (RESERVED_PORTS.includes(port)) throw new Error(`${key}=${port} 是 Clash Verge 的端口，拒绝使用`);
        if (port === LEGACY_PORT && !settings.takeover17997) {
            throw new Error(`${key}=17997 是现役实验包端口；确认要接管时在 data/settings.json 设 "takeover17997": true`);
        }
    }
    const ports = [settings.mixedPort, settings.controllerPort, settings.uiPort].map(Number);
    if (new Set(ports).size !== ports.length) throw new Error('mixedPort / controllerPort / uiPort 不能相同');
}

function loadTools() {
    return JSON.parse(fs.readFileSync(path.join(PATHS.rules, 'ai-tools.json'), 'utf8')).tools;
}

module.exports = { secureExisting, atomicWrite, PATHS, DEFAULTS, RESERVED_PORTS, LEGACY_PORT, ensureDirs, readJson, writeJson, loadSettings, saveSettings, assertPortsAllowed, loadTools, validateClientEnv };
