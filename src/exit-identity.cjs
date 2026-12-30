'use strict';
const net = require('net');

// Each source is a different operator. All requests must use the caller's
// existing protected IPv4 path; this module never chooses a proxy or route.
const SOURCES = Object.freeze([
    Object.freeze({ id:'ipify', url:'https://api.ipify.org/', format:'plain' }),
    Object.freeze({ id:'amazon', url:'https://checkip.amazonaws.com/', format:'plain' }),
    Object.freeze({ id:'cloudflare', url:'https://www.cloudflare.com/cdn-cgi/trace', format:'trace' }),
]);
const TRANSPORT_CODES = new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN',
    'EHOSTUNREACH','ENETUNREACH','ERR_TLS_CERT_ALTNAME_INVALID','CERT_HAS_EXPIRED',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE','DEPTH_ZERO_SELF_SIGNED_CERT','SOURCE_TIMEOUT']);

function identityError(message) {
    const error = new Error(message);
    error.kind = 'identity';
    error.identityType = 'ip';
    return error;
}

function parseBody(source, body) {
    if (Buffer.isBuffer(body)) body = body.toString('utf8');
    if (typeof body !== 'string' || body.length > 4096) return null;
    if (source.format === 'plain') return body.trim();
    // Duplicate, differently cased, or malformed ip fields cannot be silently
    // ignored while picking a more convenient address from the same response.
    const lines = body.split(/\r?\n/).filter(line => /^\s*ip\s*=/i.test(line));
    if (lines.length !== 1 || !/^ip=\S+$/.test(lines[0])) return null;
    return lines[0].slice(3);
}

async function boundedGet(get, url, timeoutMs) {
    let timer;
    try {
        return await Promise.race([
            Promise.resolve().then(() => get(url)),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(Object.assign(new Error('出口检测请求超时'), { code:'SOURCE_TIMEOUT' })), timeoutMs);
            }),
        ]);
    } finally { clearTimeout(timer); }
}

async function sampleIdentity(config, { get, publicIp, timeoutMs = 7000, serial = false, minSources } = {}) {
    if (typeof get !== 'function' || typeof publicIp !== 'function') throw new Error('出口检测依赖缺失');
    // The normal HTTPS helper also bounds requests. Keep the identity stage
    // bounded even if a caller supplies a helper which never resolves.
    timeoutMs = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(7000, timeoutMs)) : 7000;
    const requiredSources = Number.isInteger(minSources) ? Math.max(1, Math.min(2, minSources))
        : (config?.allowSingleSource ? 1 : 2);
    const accepted = new Map(), warnings = new Map();

    function accept(source, ip) {
        if ([...accepted.values()].some(previous => previous !== ip)) {
            throw identityError('两个出口探测结果不一致，可能存在轮换出口');
        }
        if (config?.expectedIp && ip !== config.expectedIp) {
            throw identityError('出口 IP 变化：检测结果不等于认可出口，保持断开');
        }
        accepted.set(source.id, ip);
    }

    async function inspectSource(source) {
        let response;
        try { response = await boundedGet(get, source.url, timeoutMs); }
        catch (error) {
            // Do not persist helper messages, bodies, proxy URLs, or arbitrary
            // error codes which could themselves contain credentials.
            warnings.set(source.id, { source:source.id, status:null,
                errorCode:TRANSPORT_CODES.has(error?.code) ? error.code : 'TRANSPORT_ERROR' });
            return;
        }
        const status = Number.isInteger(response?.status) ? response.status : null;
        if (status !== 200) {
            warnings.set(source.id, { source:source.id, status, errorCode:'HTTP_STATUS' });
            return;
        }
        const ip = parseBody(source, response.body);
        if (net.isIP(ip || '') === 6) throw identityError('出口探测返回 IPv6，与受保护的 IPv4 路径不符，保持断开');
        if (net.isIP(ip || '') !== 4 || !publicIp(ip)) {
            warnings.set(source.id, { source:source.id, status, errorCode:'INVALID_IP_RESPONSE' });
            return;
        }
        accept(source, ip);
    }

    // Both primary requests start together. A valid changed address rejects
    // immediately, even if its peer remains pending; it is never outvoted by
    // querying the reserve source.
    if (serial) {
        for (const source of SOURCES.slice(0, 2)) await inspectSource(source);
    } else {
        await Promise.all(SOURCES.slice(0, 2).map(inspectSource));
    }
    if (accepted.size < requiredSources) await inspectSource(SOURCES[2]);
    if (accepted.size < requiredSources) {
        const error = new Error(requiredSources === 1
            ? '出口检测所有独立来源均超时或未返回有效公网 IP，等待快检重试'
            : '出口检测未取得两个独立来源的一致公网 IP，保持断开');
        error.code = 'INSUFFICIENT_SOURCES';
        error.sourceWarnings = SOURCES.flatMap(source => warnings.has(source.id) ? [warnings.get(source.id)] : []);
        throw error;
    }
    return { ip:[...accepted.values()][0], sources:SOURCES.filter(source => accepted.has(source.id)).map(source => source.id),
        sourceWarnings:SOURCES.flatMap(source => warnings.has(source.id) ? [warnings.get(source.id)] : []) };
}

module.exports = { SOURCES, sampleIdentity };
