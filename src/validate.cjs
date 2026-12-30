'use strict';
/**
 * 启动前校验：静态检查 + `mihomo -t`。
 * -t 放在独立临时目录里跑（geo 数据和 providers 用硬链接/复制过去）：和正在运行的实例共用 -d 目录会抢 cache.db，
 * 打出 `[CacheFile] can't open cache file: timeout`——那行是并发噪音，不代表进程卡死，以前被误判过。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const yaml = require('js-yaml');
const { PATHS, RESERVED_PORTS } = require('./settings.cjs');
const { PUBLIC_DNS_RE } = require('./config_builder.cjs');

const GEO_FILES = ['Country.mmdb', 'geoip.dat', 'geosite.dat', 'GeoSite.dat', 'geoip.metadb'];

// An old cache can turn TUN on yet capture the remote support connection.
// Require the generated profile's route, DNS and policy exclusions together.
function hasTailnetBypass(doc) {
    const tun = doc?.tun, dns = doc?.dns;
    const excluded = tun?.['route-exclude-address'], filters = dns?.['fake-ip-filter'];
    if (tun?.['strict-route'] !== true || !Array.isArray(excluded) ||
        !['100.64.0.0/10', 'fd7a:115c:a1e0::/48'].every(net => excluded.includes(net))) return false;
    if (!Array.isArray(filters) || (dns['fake-ip-filter-mode'] ?? 'blacklist') !== 'blacklist' ||
        !['+.ts.net', '+.tailscale.com', '+.tailscale.io'].every(name => filters.includes(name))) return false;
    if (!Array.isArray(doc.rules)) return false;
    const direct = new Set();
    for (const rule of doc.rules) {
        if (typeof rule !== 'string' || !/,DIRECT(?:,no-resolve)?$/.test(rule)) break;
        direct.add(rule);
    }
    return ['PROCESS-NAME,tailscaled.exe,DIRECT', 'PROCESS-NAME,tailscale-ipn.exe,DIRECT',
        'DOMAIN-SUFFIX,tailscale.com,DIRECT', 'DOMAIN-SUFFIX,tailscale.io,DIRECT',
        'DOMAIN-SUFFIX,ts.net,DIRECT', 'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
        'IP-CIDR6,fc00::/7,DIRECT,no-resolve'].every(rule => direct.has(rule));
}
function staticCheck(text) {
    const errors = [];
    let doc;
    try { doc = yaml.load(text); } catch (e) { return [`yaml 解析失败：${e.message}`]; }
    if (doc?.tun?.enable && !hasTailnetBypass(doc)) errors.push('全机接管配置缺少 Tailscale 直连保护，请重新生成配置');
    if (RESERVED_PORTS.includes(Number(doc['mixed-port']))) errors.push('mixed-port 用了 Clash Verge 的 7897');
    if (!/^127\.0\.0\.1:\d+$/.test(String(doc['external-controller'] || ''))) errors.push('external-controller 必须只监听 127.0.0.1');
    if (doc['bind-address'] !== '127.0.0.1') errors.push('混合端口必须绑定回环');
    if (doc?.tun?.enable && (!doc.ipv6 || !doc.tun['inet6-address']?.length ||
        !doc.rules?.includes('IP-CIDR6,2000::/3,REJECT,no-resolve'))) errors.push('缺少 IPv6 保护');
    if (Object.values(doc['proxy-providers'] || {}).some(p=>p.type!=='file')) errors.push('订阅必须使用已校验的本地缓存');
    for (const key of ['nameserver','default-nameserver','proxy-server-nameserver']) {
        if (!doc.dns?.[key]?.length || doc.dns[key].some(x=>!/^(https|tls):\/\//.test(x))) errors.push('需要加密 DNS');
    }
    if (doc['allow-lan'] !== false) errors.push('allow-lan 必须是 false');
    if (!doc.secret) errors.push('controller 没有 secret');
    if (!doc.dns || doc.dns['enhanced-mode'] !== 'fake-ip') errors.push('dns.enhanced-mode 必须是 fake-ip');
    const psn = (doc.dns && doc.dns['proxy-server-nameserver']) || [];
    if (!psn.length) errors.push('dns.proxy-server-nameserver 为空');
    for (const s of psn) if (PUBLIC_DNS_RE.test(s)) errors.push(`proxy-server-nameserver 混入了公共 DNS：${s}`);
    const rules = doc.rules || [];
    if (!rules.length || !/^MATCH,/.test(rules[rules.length - 1])) errors.push('最后一条规则必须是 MATCH');
    if (rules.some(r => /^GEOIP,CN,DIRECT,no-resolve$/i.test(r))) errors.push('GEOIP,CN 不能带 no-resolve（会漏判国内域名）');
    if (!rules.some(r => /^IP-CIDR,100\.64\.0\.0\/10,DIRECT/.test(r))) errors.push('缺少 100.64.0.0/10 直连（Tailscale）');
    const groups = new Set(['DIRECT', 'REJECT', ...(doc['proxy-groups'] || []).map(g => g.name), ...(doc.proxies || []).map(p => p.name)]);
    for (const r of rules) {
        if (/^AND,\(\(NETWORK,UDP\),\(DST-PORT,443\)\),REJECT$/.test(r)) continue;
        const parts = r.split(',');
        const target = parts[0] === 'MATCH' ? parts[1] : parts[2];
        if (target && !groups.has(target)) { errors.push(`规则指向不存在的组：${r}`); break; }
    }
    for (const g of doc['proxy-groups'] || []) {
        for (const u of g.use || []) if (!(doc['proxy-providers'] || {})[u]) errors.push(`组 ${g.name} 引用了不存在的 provider ${u}`);
    }
    return errors;
}

function linkOrCopy(src, dest) {
    try { fs.linkSync(src, dest); } catch { fs.copyFileSync(src, dest); }
}

// Keep a real failure reason even when the child produced no output.
function checkResult(result, limit) {
    const output = (String(result.stdout || '') + String(result.stderr || '')).trim();
    if (result.error || result.status !== 0 || !/test is successful/i.test(output)) {
        const reason = result.error?.code === 'ETIMEDOUT' || result.error?.killed
            ? 'timeout after ' + limit + ' ms'
            : (result.error?.code || result.signal || 'exit ' + result.status);
        return {ok:false, output: [output, reason].filter(Boolean).join('\n')};
    }
    return {ok:true,output};
}
function prepareTestFiles(tmp) {
        for (const name of GEO_FILES) {
            const src = path.join(PATHS.runtime, name);
            if (fs.existsSync(src)) linkOrCopy(src, path.join(tmp, name));
        }
        if (fs.existsSync(PATHS.providers)) {
            fs.mkdirSync(path.join(tmp, 'providers'));
            for (const f of fs.readdirSync(PATHS.providers)) linkOrCopy(path.join(PATHS.providers, f), path.join(tmp, 'providers', f));
        }
}

function mihomoTest(configPath = PATHS.config, bin = PATHS.bin) {
    if (!fs.existsSync(bin)) return { ok: false, output: `找不到 mihomo 内核：${bin}（先跑 adp setup）` };
    require('./integrity.cjs').verifyRuntime(bin);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adp-t-'));
    try {
        prepareTestFiles(tmp);
        const r = spawnSync(bin, ['-t', '-d', tmp, '-f', configPath], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
        return checkResult(r, 60000);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

// Keep the panel responsive during startup validation. No cached success.
async function validateForRecovery({configPath=PATHS.config,bin=PATHS.bin,run=require('child_process').execFile,
    timeout=process.env.LUOJIE_PS_REUSE==='1'?180000:60000}={}) {
    if (run===require('child_process').execFile) require('./integrity.cjs').verifyRuntime(bin);
    const bytes=fs.readFileSync(configPath);
    const errors=staticCheck(bytes.toString('utf8'));
    if(errors.length)return {ok:false,errors};
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'adp-t-'));
    try {
        prepareTestFiles(tmp);
        const result=await new Promise(resolve=>run(bin,['-t','-d',tmp,'-f',configPath],
            {encoding:'utf8',windowsHide:true,timeout},(error,stdout,stderr)=>{
                resolve(checkResult({error,stdout,stderr,status:error?error.code:0,signal:error?.signal},timeout));
            }));
        if(!result.ok)errors.push('mihomo -t: '+result.output.split(/\r?\n/).slice(-5).join(' | '));
        if(!bytes.equals(fs.readFileSync(configPath)))errors.push('Configuration changed during validation');
        return {ok:errors.length===0,errors,mihomo:result};
    } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
}
function validate({ configPath = PATHS.config, runMihomo = true } = {}) {
    if (!fs.existsSync(configPath)) return { ok: false, errors: ['配置还没生成（adp build）'] };
    const errors = staticCheck(fs.readFileSync(configPath, 'utf8'));
    let mihomo = null;
    if (!errors.length && runMihomo) {
        mihomo = mihomoTest(configPath);
        if (!mihomo.ok) errors.push(`mihomo -t 失败：${mihomo.output.split(/\r?\n/).slice(-5).join(' | ')}`);
    }
    return { ok: errors.length === 0, errors, mihomo };
}

module.exports = { checkResult, validateForRecovery, hasTailnetBypass, staticCheck, mihomoTest, validate, GEO_FILES };
