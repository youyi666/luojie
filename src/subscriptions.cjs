'use strict';
/**
 * 多订阅管理。每个订阅对应 mihomo 的一个 proxy-provider（名字 = 订阅 id），可单独启用/停用。
 * - url：订阅链接，mihomo 按 interval 自己刷新；我们在录入时先下载一份缓存，这样启动不依赖首次下载、也能预解析节点域名。
 * - file：粘贴的 yaml / 节点链接 / 本地文件 / Clash Verge 本地配置，内容固定。
 * 节点字段原样透传，不注入 client-fingerprint 之类的握手特征（注入过会被专线入口拒绝）。
 * 订阅 URL 含 token：只存在 data/subscriptions.json（gitignore），对外输出一律掩码。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const yaml = require('js-yaml');
const { PATHS, readJson, writeJson, ensureDirs } = require('./settings.cjs');
const { httpsGet } = require('./net.cjs');

// Keep quota labels in the original file for display, outside routable pools.
const NOTICE_FILTER = '(?i)(^[^a-z0-9一-龥]*(剩余流量|剩餘流量|套餐到期|订阅到期|訂閱到期|到期时间|到期日期|距离下次重置剩余|距离下次重置|下次重置|流量重置|remaining traffic|expires on)[ ]*[:：]|客户端版本太老|客户端版本过低|客户端版本过旧|版本太老|版本过低|版本过旧|请到文档下载新版客户端|下载新版客户端|请更新客户端|请升级客户端|不支持当前客户端|不支持此客户端|客户端不受支持|无法正常使用|client version.*too old|unsupported client)';
const noticeName = new RegExp(NOTICE_FILTER.slice(4), 'i');
const isNotice = name => noticeName.test(String(name || ''));
const SUB_USER_AGENTS = ['clash-verge/v2.4.3', 'mihomo/1.19.36', 'clash.meta', 'ClashMeta'];
const CLIENT_COMPAT_ERROR = '订阅服务端返回了「客户端版本过旧/不兼容」提示，未包含可用节点（已自动尝试多种 Clash/Mihomo 标识）。请确认填写的是 Clash / Mihomo 订阅链接，或在服务商后台导出 YAML 后通过「粘贴节点或配置」导入。';
const CLIENT_COMPAT_RE = /客户端版本太老|客户端版本过低|客户端版本过旧|版本太老|版本过低|版本过旧|下载新版客户端|请更新客户端|请升级客户端|更换客户端|不支持当前客户端|不支持此客户端|客户端不受支持|client version.*too old|please update.*client|unsupported client/i;
const AUX_NOTICE_RE = /无法正常使用|不可用|请到文档|请查看文档|使用文档|文档链接|文档地址|帮助文档|教程地址|新版客户端|官网|官方网站|最新网址|永久网址|订阅转换|联系客服|加入群组|telegram|t\.me|^https?:\/\//i;
const PLACEHOLDER_HOSTS = new Set(['127.0.0.1', '0.0.0.0', '1.1.1.1', '8.8.8.8', 'localhost', 'example.com', 'example.invalid']);

function decodeFragment(value) {
    try { return decodeURIComponent(value); } catch { return value; }
}

/** 提取订阅中的节点显示名，兼容 yaml、uri 列表与 base64 uri 列表。 */
function proxyNames(parsed) {
    if (!parsed) return [];
    if (Array.isArray(parsed.proxies)) return parsed.proxies.map(p => String(p?.name || ''));
    const text = parsed.format === 'base64'
        ? Buffer.from(String(parsed.providerText || '').replace(/\s+/g, ''), 'base64').toString('utf8')
        : String(parsed.providerText || '');
    return text.split(/\r?\n/).map(line => line.trim()).filter(l => /^[a-z0-9+.-]+:\/\/\S+/i.test(l)).map(line => {
        if (/^vmess:\/\//i.test(line)) {
            try {
                const payload = line.slice(8).split('#')[0];
                const meta = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
                if (meta && typeof meta.ps === 'string') return meta.ps;
            } catch { /* fall back to fragment */ }
        }
        const hashIdx = line.indexOf('#');
        return hashIdx >= 0 ? decodeFragment(line.slice(hashIdx + 1)) : '';
    });
}

function isClientCompatPayload(parsed) {
    const names = proxyNames(parsed);
    if (!names.length || !names.some(n => CLIENT_COMPAT_RE.test(n))) return false;
    return names.every((raw, i) => {
        const name = String(raw || '').trim();
        if (CLIENT_COMPAT_RE.test(name) || isNotice(name) || AUX_NOTICE_RE.test(name)) return true;
        if (/^[^\s]*\.[a-z]{2,}(?:\/\S*)?$/i.test(name)) return true;
        const host = String(parsed.proxies?.[i]?.server || '').trim().toLowerCase();
        return Boolean(host && PLACEHOLDER_HOSTS.has(host));
    });
}

function isAllNoticePayload(parsed) {
    const names = proxyNames(parsed);
    return names.length > 0 && names.every(n => isNotice(n));
}
function maskUrl(raw) {
    let u;
    try { u = new URL(String(raw)); } catch { return '***'; }
    if (u.username) u.username = '***';
    if (u.password) u.password = '***';
    for (const key of Array.from(u.searchParams.keys())) u.searchParams.set(key, '***');
    u.pathname = u.pathname.split('/').map(p => (p.length >= 12 && /[A-Za-z0-9_-]{12,}/.test(p) ? '***' : p)).join('/');
    u.hash = '';
    return u.toString();
}

/** 识别订阅内容：Clash/mihomo yaml(含 JSON)、节点链接列表、base64 节点链接。 */
function parseProxies(text) {
    const raw = String(text || '').replace(/^﻿/, '').trim();
    if (!raw) return { format: null, count: 0 };
    try {
        const doc = yaml.load(raw, { schema:yaml.JSON_SCHEMA, maxAliasCount:50 });
        const seen = new WeakSet();
        function inspect(value, depth = 0) {
            if (!value || typeof value !== 'object') return;
            if (depth > 32 || seen.has(value)) throw new Error('订阅结构过于复杂');
            seen.add(value);
            for (const child of Object.values(value)) inspect(child,depth+1);
        }
        inspect(doc);
        const list = Array.isArray(doc) ? doc : doc && Array.isArray(doc.proxies) ? doc.proxies : null;
        if (list && list.length && list.every(p => p && typeof p === 'object' && p.name && p.type)) {
            return { format: 'yaml', count: list.length, proxies: list, providerText: yaml.dump({ proxies: list }, { lineWidth: -1, noRefs: true }) };
        }
    } catch { /* 不是 yaml */ }
    const uriLines = s => s.split(/\r?\n/).map(l => l.trim()).filter(l => /^[a-z0-9+.-]+:\/\/\S+/i.test(l));
    const direct = uriLines(raw);
    if (direct.length) return { format: 'uri', count: direct.length, providerText: direct.join('\n') + '\n' };
    if (/^[A-Za-z0-9+/=_\-\s]+$/.test(raw)) {
        const decoded = uriLines(Buffer.from(raw.replace(/\s+/g, ''), 'base64').toString('utf8'));
        if (decoded.length) return { format: 'base64', count: decoded.length, providerText: raw + '\n' };
    }
    return { format: null, count: 0 };
}

/** 从 yaml 节点里取出 server 域名（IP 不算），用于启动前预解析写进 hosts。 */
function serverHosts(providerText) {
    const parsed = parseProxies(providerText);
    if (!parsed.proxies) return [];
    const net = require('net');
    return [...new Set(parsed.proxies.map(p => String(p.server || '').trim()).filter(h => h && !net.isIP(h)))].sort();
}

function list() {
    return readJson(PATHS.subscriptions, []);
}

function save(items) {
    writeJson(PATHS.subscriptions, items);
}

function providerFile(id) {
  if (!/^[a-z0-9_-]{1,128}$/i.test(id)) throw new Error('订阅编号不合法');
    return path.join(PATHS.providers, `${id}.yaml`);
}

function newId() {
    return 'sub_' + crypto.randomBytes(3).toString('hex');
}

function publicView(item, options = {}) {
    const { url, ...rest } = item;
    return { ...rest, url: url ? maskUrl(url) : undefined, cached: fs.existsSync(providerFile(item.id)), quota: subscriptionQuota(item, options?.provider) };
}

/** 缺少上限/到期字段时保留 null，不能将 0 解释为无限额度或永不到期。 */
function parseUserinfo(value, now = Date.now()) {
    const raw = typeof value === 'string'
        ? Object.fromEntries(value.split(';').map(part => part.trim().split('=').map(s => s.trim())).filter(pair => pair.length === 2))
        : value || {};
    const fields = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.toLowerCase(), v]));
    const n = key => fields[key] !== '' && fields[key] != null && Number.isFinite(Number(fields[key])) && Number(fields[key]) >= 0 ? Number(fields[key]) : null;
    const upload = n('upload'), download = n('download'), total = n('total'), expire = n('expire');
    const used = upload != null && download != null ? upload + download : null;
    const expiresAt = expire > 0 && expire < 8640000000000 ? new Date(expire * 1000).toISOString() : null;
    return { upload, download, used, total: total > 0 ? total : null,
        remaining: total > 0 && used != null ? Math.max(0, total - used) : null,
        expiresAt, expired: expiresAt ? Date.parse(expiresAt) <= now : null,
        daysLeft: expiresAt ? Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 86400000)) : null };
}

/** Some providers publish account summaries as informational node names. */
function parseNodeQuota(proxies, now = Date.now()) {
    const amounts = new Map(), dates = new Set();
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
    for (const proxy of proxies || []) {
        const name = String(typeof proxy === 'string' ? proxy : proxy?.name || '').trim().replace(/^[^\p{L}\p{N}]+/u, '');
        const amount = name.match(/^(?:剩余流量|剩餘流量|remaining(?:\s+traffic)?)\s*[:：]\s*(\d+(?:\.\d+)?)\s*(TiB|GiB|MiB|KiB|TB|GB|MB|KB|B)(?:\s|$|[|｜])/i);
        if (amount) {
            const value = Number(amount[1]), unit = amount[2].toUpperCase();
            const power = ['B', 'KB', 'MB', 'GB', 'TB'].indexOf(unit.replace('IB', 'B'));
            const bytes = value * 1024 ** power;
            if (Number.isFinite(bytes) && bytes <= Number.MAX_SAFE_INTEGER) amounts.set(bytes, { remaining: bytes, remainingText: `${value} ${unit.includes('I') ? unit[0] + 'iB' : unit}` });
        }
        const date = name.match(/^(?:套餐到期|订阅到期|訂閱到期|到期时间|到期日期|到期|有效期至|expires?(?:\s+on)?)\s*[:：]\s*(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日)?\s*$/i);
        if (date) {
            const [, year, month, day] = date.map(Number);
            const instant = new Date(Date.UTC(year, month - 1, day));
            if (year >= 2000 && year <= 9999 && instant.getUTCFullYear() === year && instant.getUTCMonth() === month - 1 && instant.getUTCDate() === day) dates.add(instant.toISOString().slice(0, 10));
        }
    }
    const expiresOn = dates.size === 1 ? [...dates][0] : null;
    // Date-only notices have no precise expiry instant. Keep the printed date,
    // comparing calendar days in the panel timezone instead of inventing one.
    return { ...(amounts.size === 1 ? [...amounts.values()][0] : { remaining: null, remainingText: null }), expiresOn,
        expired: expiresOn ? expiresOn < today : null,
        daysLeft: expiresOn ? Math.max(0, Math.round((Date.parse(expiresOn) - Date.parse(today)) / 86400000)) : null };
}

function subscriptionQuota(item, provider, now = Date.now()) {
    const live = parseUserinfo(provider?.subscriptionInfo, now), saved = parseUserinfo(item.userinfo, now);
    // Keep each traffic snapshot together; never combine upload/download from
    // different updates to manufacture a remaining balance.
    const traffic = live.remaining != null || live.total != null ? live : saved;
    const expiry = live.expiresAt ? live : saved;
    const quota = { ...traffic, expiresAt: expiry.expiresAt, expired: expiry.expired, daysLeft: expiry.daysLeft,
        sources: { remaining: traffic.remaining != null ? traffic === live ? 'running' : 'saved' : null,
            expiry: expiry.expiresAt ? expiry === live ? 'running' : 'saved' : null } };
    if (quota.remaining != null && quota.expiresAt) return quota;
    let proxies = provider?.proxies;
    if (!Array.isArray(proxies)) {
        try { proxies = parseProxies(fs.readFileSync(providerFile(item.id), 'utf8')).proxies || []; } catch { proxies = []; }
    }
    const hints = parseNodeQuota(proxies, now);
    if (quota.remaining == null && hints.remaining != null) {
        quota.remaining = hints.remaining; quota.remainingText = hints.remainingText; quota.sources.remaining = 'node-name';
    }
    if (!quota.expiresAt && hints.expiresOn) {
        quota.expiresOn = hints.expiresOn; quota.expired = hints.expired; quota.daysLeft = hints.daysLeft; quota.sources.expiry = 'node-name';
    }
    return quota;
}

function upsert(item) {
    const items = list();
    const idx = items.findIndex(x => x.id === item.id);
    if (idx === -1) items.push(item); else items[idx] = item;
    save(items);
    return item;
}

function writeProvider(id, parsed) {
    if (isClientCompatPayload(parsed)) throw new Error(CLIENT_COMPAT_ERROR);
    if (isAllNoticePayload(parsed)) throw new Error('订阅只有套餐信息，保留原缓存');
    ensureDirs();
    require('./settings.cjs').atomicWrite(providerFile(id), parsed.providerText);
}

async function download(url, { proxyPort, userAgent, userAgents, fetch = httpsGet } = {}) {
    let lastError;
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.username || target.password) throw new Error('订阅地址必须使用 HTTPS 且不能包含用户口令');
    const candidates = [...new Set([userAgent, ...(userAgents || SUB_USER_AGENTS)].filter(Boolean))];
    const uaRetryStatuses = new Set([400, 403, 406, 415, 426, 451]);
    for (const via of [proxyPort || null]) {
        let compatRejected = false;
        let attemptError = null;
        for (const ua of candidates) {
            let res;
            try {
                res = await fetch(url, { proxyPort: via || undefined, headers: { 'User-Agent': ua } });
            } catch (error) {
                attemptError = error;
                break;
            }
            if (res.status !== 200) {
                attemptError = new Error(`HTTP ${res.status}`);
                if (uaRetryStatuses.has(res.status)) continue;
                break;
            }
            const parsed = parseProxies(res.body);
            if (!parsed.format) {
                attemptError = new Error('下载到的内容不是 Clash/mihomo 订阅或节点链接');
                continue;
            }
            if (isClientCompatPayload(parsed)) {
                compatRejected = true;
                attemptError = new Error(CLIENT_COMPAT_ERROR);
                continue;
            }
            if (isAllNoticePayload(parsed)) {
                attemptError = new Error('订阅只有套餐信息，没有可用节点');
                continue;
            }
            return { parsed, via: via ? `127.0.0.1:${via}` : 'direct', userinfo: res.headers['subscription-userinfo'] || null, userAgent: ua };
        }
        if (compatRejected) {
            lastError = new Error(CLIENT_COMPAT_ERROR);
        } else {
            lastError = new Error(`${via ? `经 127.0.0.1:${via}` : '直连'}下载失败：${require('./redact.cjs').redact(attemptError ? attemptError.message : '未知错误')}`);
        }
    }
    throw lastError;
}

async function addUrl(url, { name, proxyPort, source = 'url' } = {}) {
    if (!/^https:\/\//i.test(String(url))) throw new Error('订阅地址必须使用 HTTPS');
    const existing = list().find(x => x.url === url);
    if (existing) return refresh(existing.id, { proxyPort });
    const item = { id: newId(), name: name || new URL(url).hostname, kind: 'url', source, url, enabled: true, addedAt: new Date().toISOString() };
    const { parsed, via, userinfo, userAgent } = await download(url, { proxyPort });
    writeProvider(item.id, parsed);
    return upsert({ ...item, count: parsed.count, format: parsed.format, userinfo, userAgent, updatedAt: new Date().toISOString(), lastVia: via, lastError: null });
}

function addText(text, { name, source = 'yaml' } = {}) {
    const parsed = parseProxies(text);
    if (!parsed.format) throw new Error('没有识别出节点：支持 Clash/mihomo yaml（含 proxies:）、节点链接（ss:// vmess:// …）或其 base64');
    const item = { id: newId(), name: name || `粘贴的节点 ${new Date().toLocaleString('zh-CN')}`, kind: 'file', source, enabled: true, addedAt: new Date().toISOString() };
    writeProvider(item.id, parsed);
    return upsert({ ...item, count: parsed.count, format: parsed.format, updatedAt: new Date().toISOString() });
}

function addFile(file, { name } = {}) {
    return addText(fs.readFileSync(file, 'utf8'), { name: name || path.basename(file), source: 'file' });
}

async function refresh(id, { proxyPort } = {}) {
    const item = list().find(x => x.id === id);
    if (!item) throw new Error(`没有这个订阅：${id}`);
    if (item.kind !== 'url') return item;
    try {
        const { parsed, via, userinfo, userAgent } = await download(item.url, { proxyPort, userAgent: item.userAgent });
        writeProvider(id, parsed);
        return upsert({ ...item, count: parsed.count, format: parsed.format, userinfo, userAgent, updatedAt: new Date().toISOString(), lastVia: via, lastError: null });
    } catch (error) {
        upsert({ ...item, lastError: error.message });
        throw error;
    }
}

function setEnabled(id, enabled) {
    const item = list().find(x => x.id === id);
    if (!item) throw new Error(`没有这个订阅：${id}`);
    return upsert({ ...item, enabled: Boolean(enabled) });
}

function rename(id, name) {
    const item = list().find(x => x.id === id);
    if (!item) throw new Error(`没有这个订阅：${id}`);
    return upsert({ ...item, name: String(name).slice(0, 80) });
}

function remove(id) {
    save(list().filter(x => x.id !== id));
    fs.rmSync(providerFile(id), { force: true });
}

/** Clash Verge 的数据目录名换过几次，都试一遍。 */
function vergeDataDirs() {
    const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return [
        path.join(appdata, 'io.github.clash-verge-rev.clash-verge-rev'),
        path.join(appdata, 'un.un.clashrev'),
        path.join(local, 'un.un.clashrev'),
    ].filter(d => fs.existsSync(path.join(d, 'profiles.yaml')));
}

/** 列出 Clash Verge 里能导入的配置（远程订阅 + 本地配置），不写任何东西。 */
function scanVerge(dataDir) {
    const dirs = dataDir ? [dataDir] : vergeDataDirs();
    const found = [];
    for (const dir of dirs) {
        const doc = yaml.load(fs.readFileSync(path.join(dir, 'profiles.yaml'), 'utf8')) || {};
        for (const it of doc.items || []) {
            if (!it || !['remote', 'local'].includes(it.type) || !it.file) continue;
            const file = path.join(dir, 'profiles', it.file);
            let count = 0;
            try { count = parseProxies(fs.readFileSync(file, 'utf8')).count; } catch { /* 文件不在 */ }
            found.push({ dir, uid: it.uid, type: it.type, name: it.name || it.uid, url: it.url || null, file, count, current: doc.current === it.uid });
        }
    }
    return found;
}

/** 导入 Clash Verge：远程订阅存成 url 类（用 Verge 已下载的那份做初始缓存），本地配置存成 file 类。 */
function importVerge({ dataDir, uids } = {}) {
    const items = list();
    const imported = [];
    for (const p of scanVerge(dataDir)) {
        if (uids && uids.length && !uids.includes(p.uid)) continue;
        if (!p.count) continue;
        if (items.some(x => x.vergeUid === p.uid || (p.url && x.url === p.url))) continue;
        const parsed = parseProxies(fs.readFileSync(p.file, 'utf8'));
        const item = {
            id: newId(), name: `${p.name}（Clash Verge）`, kind: p.type === 'remote' && p.url ? 'url' : 'file', source: 'clash-verge',
            url: p.type === 'remote' ? p.url : undefined, vergeUid: p.uid, enabled: true,
            addedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), count: parsed.count, format: parsed.format,
        };
        writeProvider(item.id, parsed);
        items.push(item);
        imported.push(item);
    }
    save(items);
    return imported;
}

module.exports = { NOTICE_FILTER, SUB_USER_AGENTS, CLIENT_COMPAT_ERROR, isNotice, proxyNames, isClientCompatPayload, download, maskUrl, parseProxies, parseUserinfo, parseNodeQuota, subscriptionQuota, serverHosts, list, publicView, providerFile, addUrl, addText, addFile, refresh, setEnabled, rename, remove, scanVerge, importVerge, vergeDataDirs };
