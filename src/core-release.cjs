'use strict';
// 只从官方稳定版接口取得校验值。下载、解压和格式检查全部在内存中进行。
const crypto = require('node:crypto');
const https = require('node:https');
const { inflateRawSync } = require('node:zlib');
const { tunnel } = require('./net.cjs');

const api = 'https://api.github.com/repos/MetaCubeX/mihomo/releases/latest';
const releases = 'https://github.com/MetaCubeX/mihomo/releases';
const platform = 'mihomo-windows-amd64-compatible';
const maxZip = 64 * 1024 * 1024;
const maxExe = 128 * 1024 * 1024;
const trusted = new WeakSet();

function components(version) {
    if (typeof version !== 'string' || !/^v?(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(version))
        throw new Error('内核稳定版本号无效');
    return version.replace(/^v/, '').split('.').map(Number);
}

function compareVersions(a, b) {
    const x = components(a), y = components(b);
    return Math.sign(x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
}

// 每次都新建连接，不携带认证、Cookie 或前一次请求的响应头。仅允许一次官方资源跳转。
function request(url, proxyPort, limit, timeout, accept) {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('下载内核需要启用 TLS 校验');
    const agent = new https.Agent({ keepAlive: false });
    if (proxyPort) {
        agent.createConnection = (_, done) => {
            tunnel(proxyPort, url.hostname, 443, Math.min(15000, timeout)).then(socket => done(null, socket), done);
        };
    }
    return new Promise((resolve, reject) => {
        const headers = { 'User-Agent': 'ai-dev-proxy-core-updater', Accept: accept };
        const req = https.get(url, { agent, headers }, res => {
            if (res.statusCode !== 200) {
                res.destroy();
                if ([301, 302, 303, 307, 308].includes(res.statusCode))
                    return resolve({ redirect: res.headers.location });
                return reject(new Error(`GitHub 请求失败（HTTP ${res.statusCode}）`));
            }
            const chunks = [];
            let size = 0;
            res.on('data', chunk => {
                size += chunk.length;
                if (size > limit) {
                    reject(new Error('内核下载响应过大'));
                    res.destroy();
                } else chunks.push(chunk);
            });
            res.once('error', reject);
            res.once('end', () => resolve({ body: Buffer.concat(chunks) }));
        });
        const timer = setTimeout(() => req.destroy(new Error('内核下载超时')), timeout);
        req.once('close', () => { clearTimeout(timer); agent.destroy(); });
        req.once('error', reject);
    });
}

async function latestRelease({ proxyPort } = {}) {
    const { body } = await request(new URL(api), proxyPort, 2 * 1024 * 1024, 15000, 'application/vnd.github+json');
    if (!body) throw new Error('拒绝官方版本接口跳转');
    let data;
    try { data = JSON.parse(body.toString('utf8')); }
    catch { throw new Error('官方版本信息无法解析'); }
    const version = data?.tag_name;
    components(version);
    if (!version.startsWith('v') || data.prerelease !== false || data.draft !== false ||
        data.html_url !== `${releases}/tag/${version}` || !Array.isArray(data.assets))
        throw new Error('官方稳定版信息无效');
    const filename = `${platform}-${version}.zip`;
    const assets = data.assets.filter(a => a?.name === filename);
    const asset = assets[0];
    const url = `${releases}/download/${version}/${filename}`;
    if (assets.length !== 1 || asset.state !== 'uploaded' || asset.browser_download_url !== url ||
        !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maxZip ||
        typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset.digest))
        throw new Error('官方 Windows 内核包或 SHA-256 信息无效');
    const release = Object.freeze({ version, url, digest: asset.digest.slice(7), size: asset.size });
    trusted.add(release);
    return release;
}

// 上游用单文件 Deflate ZIP，无注释、无加密，不使用 ZIP64 或尾部数据描述符。
// 只读取固定名称的内容，不将任何压缩包路径交给文件系统。
function unpack(zip) {
    const name = Buffer.from(platform + '.exe');
    const u16 = i => zip.readUInt16LE(i), u32 = i => zip.readUInt32LE(i);
    function check(ok) { if (!ok) throw new Error('内核 ZIP 格式或内容无效'); }
    const end = zip.length - 22;
    check(end >= 76 && u32(end) === 0x06054b50 && u32(end + 4) === 0 &&
        u16(end + 8) === 1 && u16(end + 10) === 1 && u16(end + 20) === 0);
    const central = u32(end + 16);
    check(central >= 30 && central + 46 <= end && central + u32(end + 12) === end &&
        u32(central) === 0x02014b50 && u16(central + 34) === 0 && u32(central + 42) === 0);
    check(u16(central + 28) === name.length && zip.subarray(central + 46, central + 46 + name.length).equals(name) &&
        central + 46 + name.length + u16(central + 30) + u16(central + 32) === end);
    // 比较本地头和中央目录的版本、标记、压缩方式、时间、CRC、长度和文件名长度。
    check(u32(0) === 0x04034b50 && (u16(6) & ~0x806) === 0 && u16(8) === 8 &&
        zip.subarray(4, 28).equals(zip.subarray(central + 6, central + 30)) &&
        zip.subarray(30, 30 + name.length).equals(name));
    const start = 30 + name.length + u16(28), size = u32(22);
    check(start + u32(18) === central && size >= 128 && size <= maxExe);
    const { buffer, engine } = inflateRawSync(zip.subarray(start, central), { maxOutputLength: size, info: true });
    check(engine.bytesWritten === u32(18) && buffer.length === size);
    const pe = buffer.readUInt32LE(60);
    if (buffer.readUInt16LE(0) !== 0x5a4d || pe < 64 || pe + 26 > size || buffer.readUInt32LE(pe) !== 0x4550 ||
        buffer.readUInt16LE(pe + 4) !== 0x8664 || buffer.readUInt16LE(pe + 24) !== 0x20b)
        throw new Error('内核不是 Windows x64 可执行文件');
    return buffer;
}

async function fetchCore(release, { proxyPort } = {}) {
    // 磁盘缓存或跨进程传递的对象不能作为下载来源或信任根。
    if (!trusted.has(release)) {
        const official = await latestRelease({ proxyPort });
        if (Object.keys(official).some(k => release?.[k] !== official[k])) throw new Error('内核信息与官方当前稳定版不符');
        release = official;
    }
    const read = url => request(url, proxyPort, release.size, 120000, 'application/octet-stream');
    let result = await read(new URL(release.url));
    if (!result.body) {
        let next;
        try { next = new URL(result.redirect); }
        catch { throw new Error('内核下载跳转地址无效'); }
        if (next.origin !== 'https://release-assets.githubusercontent.com' || next.username || next.password ||
            next.hash || !next.pathname.startsWith('/github-production-release-asset/'))
            throw new Error('拒绝非官方内核下载跳转');
        result = await read(next);
        if (!result.body) throw new Error('拒绝内核下载多次跳转');
    }
    if (result.body.length !== release.size ||
        crypto.createHash('sha256').update(result.body).digest('hex') !== release.digest)
        throw new Error('内核包大小或 SHA-256 校验失败');
    return unpack(result.body);
}

module.exports = { latestRelease, fetchCore, compareVersions };
