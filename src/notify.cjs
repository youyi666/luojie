'use strict';
/**
 * 手机推送通知模块（ntfy，默认直连绕过本机代理）。
 * 采用标准 ntfy JSON POST 协议（UTF-8 body，支持中文与 emoji 标题），
 * 确保代理断线时告警仍能直达手机。
 */
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const os = require('node:os');

const PRIORITY_LEVEL = Object.freeze({ min: 1, low: 2, default: 3, high: 4, urgent: 5 });
const DEFAULT_SERVER = 'https://ntfy.sh';
const DEFAULT_COOLDOWN_SEC = 300;

function parseDotEnvFile(file) {
    const out = {};
    try {
        if (!file || !fs.existsSync(file)) return out;
        const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
        for (const raw of text.split(/\r?\n/)) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;
            const eq = line.indexOf('=');
            if (eq <= 0) continue;
            const key = line.slice(0, eq).trim();
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
            let value = line.slice(eq + 1).trim();
            if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
                value = value.slice(1, -1);
            } else {
                const hash = value.indexOf(' #');
                if (hash >= 0) value = value.slice(0, hash).trim();
            }
            out[key] = value;
        }
    } catch { /* ignore unreadable .env */ }
    return out;
}

function maskTopic(topic) {
    const s = String(topic || '').trim();
    if (!s) return '';
    if (s.length <= 2) return '*'.repeat(s.length);
    if (s.length <= 6) return s.slice(0, 1) + '*'.repeat(s.length - 2) + s.slice(-1);
    return s.slice(0, 2) + '***' + s.slice(-2);
}

function cleanServer(raw) {
    const value = String(raw || DEFAULT_SERVER).trim().replace(/\/+$/, '');
    if (!value || value.length > 256 || /[\u0000-\u001f]/.test(value)) {
        throw new Error('ntfy 服务器地址无效');
    }
    let url;
    try { url = new URL(value); } catch { throw new Error('ntfy 服务器地址格式无效'); }
    if (url.username || url.password) throw new Error('ntfy 服务器地址不能包含账号密码');
    const isPrivateHttp = url.protocol === 'http:' &&
        /^(127\.0\.0\.1|localhost|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)$/i.test(url.hostname);
    if (url.protocol !== 'https:' && !isPrivateHttp) {
        throw new Error('ntfy 服务器仅支持 HTTPS（或本机/私网 HTTP 地址）');
    }
    return value;
}

function resolveConfig(settings = {}, deps = {}) {
    const cfg = settings?.notifications?.ntfy || {};
    const env = deps.env || process.env;
    const dotEnvPath = deps.dotEnvPath ?? (settings?.legacyWorkspace ? path.join(settings.legacyWorkspace, '.env') : '');
    const dotEnv = deps.dotEnv || (dotEnvPath ? parseDotEnvFile(dotEnvPath) : {});

    const fromCfg = String(cfg.topic || '').trim();
    const fromEnv = String(env.NTFY_TOPIC || '').trim();
    const fromLegacy = String(dotEnv.NTFY_TOPIC || '').trim();
    const topic = fromCfg || fromEnv || fromLegacy || '';
    const source = fromCfg ? 'settings' : fromEnv ? 'env' : fromLegacy ? 'legacy-env' : 'none';

    const rawServer = String(cfg.server || env.NTFY_SERVER || dotEnv.NTFY_SERVER || DEFAULT_SERVER).trim();
    let server = DEFAULT_SERVER;
    try { server = cleanServer(rawServer); } catch { server = DEFAULT_SERVER; }

    const token = String(cfg.token || env.NTFY_TOKEN || dotEnv.NTFY_TOKEN || '').trim();
    const cooldownRaw = Number(cfg.cooldownSec ?? DEFAULT_COOLDOWN_SEC);
    const cooldownSec = Number.isFinite(cooldownRaw) ? Math.min(3600, Math.max(30, Math.round(cooldownRaw))) : DEFAULT_COOLDOWN_SEC;

    return {
        enabled: cfg.enabled !== false,
        server,
        topic,
        token,
        source,
        cooldownSec,
        notifyOnSwitch: cfg.notifyOnSwitch !== false,
        dotEnvPath: source === 'legacy-env' ? dotEnvPath : '',
    };
}

function validateConfig(input, existing = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('通知设置格式无效');
    }
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : (existing.enabled !== false);
    const notifyOnSwitch = input.notifyOnSwitch !== undefined ? Boolean(input.notifyOnSwitch) : (existing.notifyOnSwitch !== false);
    const server = cleanServer(input.server !== undefined ? input.server : (existing.server || DEFAULT_SERVER));

    let topic = existing.topic || '';
    if (input.clearTopic === true) {
        topic = '';
    } else if (input.topic !== undefined) {
        const nextTopic = String(input.topic || '').trim();
        if (nextTopic && !/^[A-Za-z0-9_.-]{1,128}$/.test(nextTopic)) {
            throw new Error('ntfy 主题只能包含字母、数字、下划线、点或短横线（1–128 位）');
        }
        topic = nextTopic;
    }

    let token = existing.token || '';
    if (input.clearToken === true) {
        token = '';
    } else if (input.token !== undefined) {
        const nextToken = String(input.token || '').trim();
        if (nextToken.length > 256 || /[\u0000-\u001f]/.test(nextToken)) {
            throw new Error('ntfy 访问令牌格式无效');
        }
        if (nextToken) token = nextToken;
    }

    const rawCooldown = input.cooldownSec !== undefined ? Number(input.cooldownSec) : Number(existing.cooldownSec ?? DEFAULT_COOLDOWN_SEC);
    if (!Number.isFinite(rawCooldown) || rawCooldown < 30 || rawCooldown > 3600) {
        throw new Error('告警冷却时间须为 30–3600 秒');
    }
    return { enabled, server, topic, token, cooldownSec: Math.round(rawCooldown), notifyOnSwitch };
}

function sanitizeError(err, secrets = []) {
    let msg = String(err?.cause?.code || err?.code || err?.message || err || '未知错误');
    for (const s of secrets) {
        if (s && s.length >= 2) msg = msg.split(s).join('***');
    }
    return msg.slice(0, 200);
}

/**
 * 严格直连发送 ntfy JSON 消息（agent: false 强制绕过 HTTP(S)_PROXY / NODE_USE_ENV_PROXY）。
 */
function sendDirectJson(serverUrl, payload, { token = '', timeoutMs = 12000 } = {}) {
    const at = new Date().toISOString();
    let url;
    try { url = new URL(serverUrl); } catch (err) {
        return Promise.resolve({ ok: false, status: 0, error: sanitizeError(err), at });
    }
    const lib = url.protocol === 'http:' ? http : https;
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'User-Agent': 'LuoJie-Notify/1',
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    return new Promise(resolve => {
        let done = false;
        const finish = result => { if (!done) { done = true; resolve({ ...result, at }); } };
        const req = lib.request({
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || (url.protocol === 'http:' ? 80 : 443),
            path: url.pathname || '/',
            method: 'POST',
            headers,
            agent: false,
            timeout: timeoutMs,
        }, res => {
            const chunks = [];
            let size = 0;
            res.on('data', c => { if (size < 4096) { chunks.push(c); size += c.length; } });
            res.on('end', () => {
                const ok = res.statusCode >= 200 && res.statusCode < 300;
                const detail = ok ? '' : Buffer.concat(chunks).toString('utf8').trim();
                finish({
                    ok,
                    status: res.statusCode,
                    error: ok ? null : sanitizeError(`HTTP ${res.statusCode}${detail ? ' ' + detail : ''}`, [payload.topic, token]),
                });
            });
            res.on('error', err => finish({ ok: false, status: res.statusCode || 0, error: sanitizeError(err, [payload.topic, token]) }));
        });
        const timer = setTimeout(() => { req.destroy(new Error('发送超时')); }, timeoutMs);
        req.once('close', () => clearTimeout(timer));
        req.on('timeout', () => req.destroy(new Error('发送超时')));
        req.on('error', err => finish({ ok: false, status: 0, error: sanitizeError(err, [payload.topic, token]) }));
        req.end(body);
    });
}

async function send(settings, { title, message, priority = 'default', tags = [] } = {}, deps = {}) {
    const cfg = resolveConfig(settings, deps);
    if (!cfg.enabled) return { ok: false, skipped: 'disabled', error: 'ntfy 通知已关闭', at: new Date().toISOString() };
    if (!cfg.topic) return { ok: false, skipped: 'missing-topic', error: '未配置 NTFY_TOPIC', at: new Date().toISOString() };
    const payload = {
        topic: cfg.topic,
        title: String(title || '络阶网络通知'),
        message: String(message || ' '),
        priority: PRIORITY_LEVEL[priority] || PRIORITY_LEVEL.default,
    };
    if (Array.isArray(tags) && tags.length) payload.tags = tags.map(String).slice(0, 8);
    const transport = deps.sendDirectJson || sendDirectJson;
    return transport(cfg.server, payload, { token: cfg.token, timeoutMs: deps.timeoutMs ?? 12000 });
}

async function sendTest(settings, deps = {}) {
    const host = (deps.hostname || os.hostname)();
    const time = new Date().toLocaleString('zh-CN', { hour12: false });
    return send(settings, {
        title: `🔔 络阶手机通知测试 [${host}]`,
        message: `直连 ntfy 通道正常（${time}）。代理断线或自动切线时将通过此通道提醒你。`,
        priority: 'default',
        tags: ['bell'],
    }, deps);
}

function publicView(settings, deps = {}) {
    const cfg = resolveConfig(settings, deps);
    return {
        enabled: cfg.enabled,
        server: cfg.server,
        configured: Boolean(cfg.topic),
        topicMasked: maskTopic(cfg.topic),
        source: cfg.source,
        hasToken: Boolean(cfg.token),
        cooldownSec: cfg.cooldownSec,
        notifyOnSwitch: cfg.notifyOnSwitch,
    };
}

module.exports = {
    DEFAULT_SERVER,
    DEFAULT_COOLDOWN_SEC,
    PRIORITY_LEVEL,
    parseDotEnvFile,
    maskTopic,
    resolveConfig,
    validateConfig,
    sendDirectJson,
    send,
    sendTest,
    publicView,
};
