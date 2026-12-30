'use strict';
/**
 * 生成 mihomo 配置（data/runtime/mihomo.yaml）。生成物每次启动都重建，修规则改 rules/ 下的源文件，不要改生成物——
 * 以前两次「修好了又坏」都是别的 AI 改了生成文件，下次重建就丢了。
 *
 * 规则顺序（从上到下第一条命中生效）：
 *   1. Tailscale 自身与 100.64.0.0/10 → DIRECT（tailscaled 控制面连接被代理吞掉会间歇失联；100.x 走代理只会 502）
 *   2. 本机/局域网 → DIRECT
 *   3. 各 AI 工具域名 → 该工具自己的组（AI_CLAUDE 等，默认跟随 PROJECT_PROXY，可单独固定节点）
 *   4. rules/proxy-domains.txt + 观察到的域名 → PROJECT_PROXY
 *   5. rules/cn-direct-domains.txt → DIRECT（显式域名规则：memconservative 下 GEOSITE 惰性加载不可靠）
 *   6. GEOSITE,cn / GEOIP,CN → DIRECT（GEOIP 不加 no-resolve，加了会漏判国内域名，京东跳国际站就是这么来的）
 *   7. MATCH → PROJECT_PROXY（未知辅助域名也走代理，Claude OAuth 漏域名会 App unavailable）；应急可 --match=DIRECT
 */
const fs = require('fs');
const path = require('path');
const { PATHS, DEFAULTS, assertPortsAllowed, loadTools, saveSettings } = require('./settings.cjs');
const subs = require('./subscriptions.cjs');
const { FRONT_GROUPS, GUARDED_ENTRY, protectedTool } = require('./residential.cjs');
const frontRoutes = require('./front-routes.cjs');
const policies = require('./line-policy.cjs');
const quality = require('./line-quality.cjs');

const MAIN = 'PROJECT_PROXY';
const HEALTH_URL = 'https://www.gstatic.com/generate_204';
const PUBLIC_DNS_RE = /(^|\/\/|\b)(223\.5\.5\.5|223\.6\.6\.6|119\.29\.29\.29|114\.114\.114\.114|8\.8\.8\.8|8\.8\.4\.4|1\.1\.1\.1|1\.0\.0\.1|9\.9\.9\.9|dns\.google|cloudflare-dns\.com|dns\.quad9\.net)\b/i;
const OBSERVED_FILE = path.join(PATHS.state, 'observed-domains.txt');

const q = v => JSON.stringify(String(v));

function readRuleFile(file, target, allowedTypes) {
    if (!fs.existsSync(file)) return [];
    const out = [];
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        if (!line.includes(',')) { out.push(`DOMAIN-SUFFIX,${line},${target}`); continue; }
        const parts = line.split(',').map(p => p.trim()).filter(Boolean);
        if (!allowedTypes.includes(parts[0])) throw new Error(`${path.basename(file)} 里有不支持的规则类型：${line}`);
        out.push(parts.length === 2 ? `${parts[0]},${parts[1]},${target}` : parts.join(','));
    }
    return out;
}

function checkDns(dnsCfg) {
    const bad = (dnsCfg.proxyServerNameserver || []).filter(s => PUBLIC_DNS_RE.test(s));
    if (bad.length) throw new Error(`proxy-server-nameserver 不能混入公共 DNS（会拿到污染/不可用的节点入口）：${bad.join(', ')}`);
    if (!(dnsCfg.proxyServerNameserver || []).length) throw new Error('proxy-server-nameserver 为空；请在 data/settings.json 的 dns.proxyServerNameserver 填订阅服务商的 DNS');
}

/** 纯函数部分：给定输入拼 yaml 文本，便于测试。 */
function renderConfig({ settings, tools, providers, hostMap = new Map(), proxyRules, cnRules, matchTarget, frontCandidates = [], availableLines = null }) {
    assertPortsAllowed(settings);
    checkDns(settings.dns);
    for (const list of [settings.dns.nameserver,settings.dns.proxyServerNameserver,
        settings.dns.defaultNameserver || DEFAULTS.dns.defaultNameserver]) {
        if (!list?.length || list.some(x=>!/^(https|tls):\/\//.test(x))) throw new Error('仅允许加密 DNS');
    }
    if (!providers.length) throw new Error('没有启用的订阅；先导入订阅（adp sub add / adp sub import-verge）');
    const target = matchTarget || settings.matchTarget || MAIN;
    const residential = settings.residential?.enabled ? settings.residential : null;
    const splitResidential = residential?.scope === 'ai';
    let fixedFront = null;
    if (residential) {
        const landing = (settings.customProxies || []).find(p => p.name === residential.node);
        if (!landing || landing.type !== 'http' || !landing.username || !landing.password) throw new Error('固定住宅链路缺失或前置加速通道不符，拒绝生成可回退配置');
        const front = landing.dialerProxy || landing['dialer-proxy'];
        // Automatic url-test pools (AI_FRONT_POOL / PROJECT_US_AUTO / PROJECT_AUTO)
        // provide seamless failover; concrete single-node pinning remains optional.
        if (!FRONT_GROUPS.includes(front)) {
            fixedFront = frontRoutes.assertFixed(settings, front, frontCandidates);
            if ((settings.customProxies || []).some(proxy => proxy.name === frontRoutes.PINNED_FRONT)) throw new Error('住宅固定前置保留组名与自定义代理冲突，拒绝生成');
        }
        if (!settings.aiGuard?.enabled || settings.aiGuard.node !== residential.node || (settings.aiGuard.expectedIp || '') !== (residential.expectedIp || '')) throw new Error('统一住宅模式需要启用守护并固定相同的住宅节点与认可 IP');
        if (settings.dns.proxyServerNameserver.some(server => !/^(https|tls):\/\//.test(server))) throw new Error('固定住宅模式需要加密的节点 DNS，不允许明文解析器');
        if (!splitResidential && target === 'DIRECT') throw new Error('固定住宅模式不允许未匹配海外请求改为直连');
        for (const [host, route] of Object.entries(settings.siteRoutes || {})) if (route === 'direct' && (!splitResidential || tools.filter(t => protectedTool(settings,t.id)).some(t => t.domains.some(d => host === d || host.endsWith('.'+d) || d.endsWith('.'+host))))) throw new Error('固定住宅模式不允许受保护网站的直连规则，请先恢复网站默认路线');
    }
    if (![MAIN, 'DIRECT'].includes(target)) throw new Error(`MATCH 只能是 ${MAIN} 或 DIRECT`);
    let allLines;
    if (settings.lineRegions!=null || settings.verifiedLines) {
        policies.regionsFor(settings);
        allLines=settings.verifiedLines?quality.state(settings,providers).allowed:
            policies.catalog(providers).filter(x=>policies.permitted(settings,x.name));
        if(!allLines.length && !settings.verifiedLines)throw new Error('启用的订阅中没有本机允许地区的节点，已取消修改');
        if(fixedFront && !allLines.some(x=>x.name===fixedFront))throw new Error('固定前置不在本机允许的地区内');
    }
    function writePolicy(scope, group) {
        const rule = settings.linePolicies?.[scope] || (settings.verifiedLines && scope==='default'?{mode:'automatic'}:null);
        if (!rule || policies.locked(settings,scope)) return false;
        allLines ??= policies.catalog(providers);
        for (const entry of policies.compile(scope,group,rule,allLines,providers,HEALTH_URL,settings.verifiedLines))
            L.push('  - ' + JSON.stringify(entry));
        return true;
    }
    const use = providers.map(p => `      - ${p.id}`);

    const L = [
        '# 由 ai-dev-proxy 生成，每次启动重建。改规则请改 rules/ 下的源文件，不要改这里。',
        `mixed-port: ${Number(settings.mixedPort)}`,
        'allow-lan: false',
        'bind-address: 127.0.0.1',
        'external-controller-cors:', '  allow-origins: []', '  allow-private-network: false',
        'mode: rule',
    '# routing-mode: ' + (settings.routingMode || 'rule'),
        'log-level: silent',
        `ipv6: ${Boolean(settings.fullComputer)}`,
        `external-controller: ${q(`127.0.0.1:${Number(settings.controllerPort)}`)}`,
        `secret: ${q(settings.secret)}`,
        'find-process-mode: always',
        'unified-delay: true',
        'tcp-concurrent: true',
        'keep-alive-idle: 15',
        'keep-alive-interval: 15',
        'geo-auto-update: false',
        'profile:',
        '  store-selected: true',
        '  store-fake-ip: true',
        '',
    ];
    if(settings.verifiedLines)L.push('# verified-lines: '+quality.signature(settings,allLines));
    // A named adapter lets the transaction verify actual Windows routes.
    // Explicitly disable it on rollback; omitting tun would be ambiguous on reload.
    L.push('tun:', `  enable: ${Boolean(settings.fullComputer)}`, '  device: LuoJie',
        '  stack: mixed', '  auto-route: true', '  auto-detect-interface: true',
        '  inet6-address: ["fdfe:dcba:9876::1/126"]',
        '  strict-route: true', '  dns-hijack: [any:53, tcp://any:53]',
        '  route-exclude-address: [127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, fd7a:115c:a1e0::/48]',
        'sniffer:', '  enable: true', '  sniff:', '    HTTP: {ports: [80, 8080-8880], override-destination: true}',
        '    TLS: {ports: [443, 8443]}', '    QUIC: {ports: [443, 8443]}', '');
    if (hostMap.size) {
        L.push('hosts:');
        for (const [h, ip] of hostMap) L.push(`  ${q(h)}: ${q(ip)}`);
        L.push('');
    }
    L.push(
        'dns:',
        '  enable: true',
        '  ipv6: false',
        '  default-nameserver:',
        ...(settings.dns.defaultNameserver || DEFAULTS.dns.defaultNameserver).map(s => `    - ${q(s)}`),
        '  enhanced-mode: fake-ip',
        '  fake-ip-range: 198.18.0.1/16',
        '  fake-ip-filter:',
        ...['+.tailscale.com', '+.tailscale.io', '+.ts.net', '+.lan', '+.local', '+.msftconnecttest.com', '+.msftncsi.com'].map(s => `    - ${q(s)}`),
        '  nameserver:',
        ...(residential && !splitResidential ? [`https://1.1.1.1/dns-query#${residential.node}`, `https://1.0.0.1/dns-query#${residential.node}`] : settings.dns.nameserver).map(s => `    - ${q(s)}`),
        '  proxy-server-nameserver:',
        ...settings.dns.proxyServerNameserver.map(s => `    - ${q(s)}`),
        '  nameserver-policy:',
        ...['anthropic.com', 'claude.ai', 'claude.com', 'claudeusercontent.com'].map(host => `    ${q('+.' + host)}: ${JSON.stringify(residential ? [`https://1.1.1.1/dns-query#${residential.node}`, `https://1.0.0.1/dns-query#${residential.node}`] : ['https://1.1.1.1/dns-query', 'https://dns.google/dns-query'])}`),
        '',
        'proxy-providers:',
    );
    for (const p of providers) {
        L.push(`  ${p.id}:`);
        if (!/^[a-z0-9_-]+$/i.test(p.id)) throw new Error('订阅编号无效');
        L.push('    type: file');
        if(settings.lineRegions!=null)L.push('    filter: '+q(policies.providerFilter(allLines,p.id)));
        L.push(`    path: ${q(`./providers/${p.id}.yaml`)}`,
            '    exclude-filter: '+q(subs.NOTICE_FILTER),
            '    health-check:', '      enable: true', '      interval: 120', `      url: ${q(HEALTH_URL)}`, '      expected-status: "204"');
    }
    L.push(
        '',
        'proxies:',
        '  - name: CLASH_VERGE_7897',
        '    type: http',
        '    server: 127.0.0.1',
        '    port: 7897',
    );
    for (const cp of (settings.customProxies || [])) {
        // 独立住宅 IP 已停用时，不把旧住宅节点写入运行时配置，避免引用已移除的前置组导致校验失败
        if (!residential && (cp.name === settings.residential?.node || cp.name === 'ADP_RESIDENTIAL')) continue;
        L.push(
            `  - name: ${q(cp.name)}`,
            `    type: ${q(cp.type || 'http')}`,
            `    server: ${q(cp.server)}`,
            `    port: ${Number(cp.port)}`,
        );
        if (cp.username) L.push(`    username: ${q(cp.username)}`);
        if (cp.password) L.push(`    password: ${q(cp.password)}`);
        const dialer = cp.dialerProxy || cp['dialer-proxy'];
        if (dialer) L.push(`    dialer-proxy: ${q(fixedFront && cp.name === residential.node ? frontRoutes.PINNED_FRONT : dialer)}`);
    }
    if (splitResidential) L.push(`  - name: ${GUARDED_ENTRY}`, '    type: http', '    server: 127.0.0.1', `    port: ${Number(settings.aiGuard.port || 19100)}`);
    L.push('', 'proxy-groups:');
    if (fixedFront) {
        const filter = '^' + fixedFront.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
        // Provider leaves are not valid dialer-proxy references. Keep one
        // fail-closed selector with an exact provider filter and no fallback.
        L.push(`  - name: ${frontRoutes.PINNED_FRONT}`, '    type: select', '    proxies: [REJECT]',
            '    use:', ...use, `    filter: ${q(filter)}`);
    }
    // An empty Mihomo provider can otherwise yield COMPATIBLE (direct).
    function rejectPool(group) {
        L.push('  - name: '+group,'    type: select','    proxies: [REJECT]');
    }
    const empty=settings.verifiedLines && !allLines.length;
    const us=settings.verifiedLines?allLines.filter(x=>x.region==='US'):null;
    const smartTiers=[];
    const smartSource=allLines || (Array.isArray(availableLines)?availableLines:null);
    const emitSmartPool=(name,filter,excludeFilter)=>{
        L.push(
            `  - name: ${name}`,
            '    type: url-test',
            `    url: ${q(HEALTH_URL)}`,
            '    expected-status: "204"',
            '    interval: 30',
            '    tolerance: 80',
            '    lazy: false',
            ...(filter?[`    filter: ${q(filter)}`]:[]),
            ...(excludeFilter?[`    exclude-filter: ${q(excludeFilter)}`]:[]),
            '    use:', ...use,
        );
    };
    if(!residential || splitResidential){
        if(empty){
            rejectPool('PROJECT_SMART_AUTO');
        } else if(smartSource){
            const nonBlocked=smartSource.filter(x=>!policies.isGeminiBlocked(x.name));
            const tierUseu=nonBlocked.filter(x=>policies.tierOf(x)===0);
            const tierJp=nonBlocked.filter(x=>policies.tierOf(x)===1);
            const tierOther=nonBlocked.filter(x=>policies.tierOf(x)>=2);
            if(tierUseu.length){
                emitSmartPool('PROJECT_USEU_AUTO',settings.verifiedLines?policies.labelFilter(tierUseu):policies.USEU_FILTER,policies.GEMINI_BLOCKED_FILTER);
                smartTiers.push('PROJECT_USEU_AUTO');
            }
            if(tierJp.length){
                emitSmartPool('PROJECT_JP_AUTO',settings.verifiedLines?policies.labelFilter(tierJp):policies.JP_FILTER,policies.GEMINI_BLOCKED_FILTER);
                smartTiers.push('PROJECT_JP_AUTO');
            }
            if(tierOther.length){
                emitSmartPool('PROJECT_NON_HK_AUTO',settings.verifiedLines?policies.labelFilter(tierOther):null,policies.GEMINI_BLOCKED_FILTER);
                smartTiers.push('PROJECT_NON_HK_AUTO');
            }
            if(smartTiers.length){
                L.push(
                    '  - name: PROJECT_SMART_AUTO',
                    '    type: fallback',
                    `    url: ${q(HEALTH_URL)}`,
                    '    expected-status: "204"',
                    '    interval: 30',
                    '    lazy: false',
                    `    proxies: ${JSON.stringify(smartTiers)}`,
                );
            } else {
                L.push('  - name: PROJECT_SMART_AUTO','    type: select','    proxies: [PROJECT_AUTO]');
            }
        } else {
            emitSmartPool('PROJECT_USEU_AUTO',policies.USEU_FILTER,policies.GEMINI_BLOCKED_FILTER);
            emitSmartPool('PROJECT_JP_AUTO',policies.JP_FILTER,policies.GEMINI_BLOCKED_FILTER);
            emitSmartPool('PROJECT_NON_HK_AUTO',null,policies.GEMINI_BLOCKED_FILTER);
            L.push(
                '  - name: PROJECT_SMART_AUTO',
                '    type: fallback',
                `    url: ${q(HEALTH_URL)}`,
                '    expected-status: "204"',
                '    interval: 30',
                '    lazy: false',
                '    proxies: [PROJECT_USEU_AUTO, PROJECT_JP_AUTO, PROJECT_NON_HK_AUTO]',
            );
        }
    }
    if(empty)rejectPool(frontRoutes.AUTO_FRONT);
    else L.push(
        `  - name: ${frontRoutes.AUTO_FRONT}`,
        '    type: url-test',
        `    url: ${q(HEALTH_URL)}`,
        '    expected-status: "204"',
        '    interval: 60',
        '    tolerance: 100',
        '    lazy: false',
        '    use:', ...use,
    );
    if (!writePolicy('default', MAIN)) L.push(
        `  - name: ${MAIN}`,
        '    type: select',
        residential && !splitResidential ? `    proxies: ${JSON.stringify([residential.node, 'REJECT'])}` : '    proxies: [PROJECT_SMART_AUTO, PROJECT_US_AUTO, PROJECT_AUTO, DIRECT, CLASH_VERGE_7897]',
        ...(residential && !splitResidential ? [] : ['    use:', ...use]),
    );
    if(us && !us.length)rejectPool('PROJECT_US_AUTO');
    else L.push(
        '  - name: PROJECT_US_AUTO',
        '    type: url-test',
        `    url: ${q(HEALTH_URL)}`,
        '    expected-status: "204"',
        '    interval: 60',
        '    tolerance: 100',
        '    lazy: false',
        `    filter: ${q(us?policies.labelFilter(us):settings.nodeFilterUS)}`,
        '    use:', ...use,
    );
    if(empty)rejectPool('PROJECT_AUTO');
    else L.push(
        '  - name: PROJECT_AUTO',
        '    type: url-test',
        `    url: ${q(HEALTH_URL)}`,
        '    expected-status: "204"',
        '    interval: 60',
        '    tolerance: 100',
        '    lazy: false',
        '    use:', ...use,
    );
    for (const t of tools) {
        if (writePolicy(t.id, t.group)) continue;
        const customToolProxies = settings.toolProxies && settings.toolProxies[t.id];
        if (protectedTool(settings,t.id)) {
            L.push(`  - name: ${t.group}`, '    type: select', `    proxies: ${JSON.stringify([GUARDED_ENTRY, 'REJECT'])}`);
        } else if (residential && !splitResidential) {
            L.push(`  - name: ${t.group}`, '    type: select', `    proxies: ${JSON.stringify([residential.node, 'REJECT'])}`);
        } else if (Array.isArray(customToolProxies) && customToolProxies.length) {
            L.push(`  - name: ${t.group}`, '    type: select', `    proxies: [${customToolProxies.join(', ')}]`);
        } else if(settings.verifiedLines) {
            L.push(`  - name: ${t.group}`, '    type: select', `    proxies: [${MAIN}]`);
        } else {
            L.push(`  - name: ${t.group}`, '    type: select', `    proxies: [${MAIN}, PROJECT_US_AUTO, PROJECT_AUTO, DIRECT]`, '    use:', ...use);
        }
    }
    if (settings.aiGuard?.enabled) {
        const guard = require('./ai-guard.cjs').validateConfig(settings.aiGuard, settings);
        const exact = '^' + guard.node.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
        const customPin = (settings.customProxies || []).some(p => p.name === guard.node);
        L.push('  - name: AI_EXIT_PIN', '    type: select', `    proxies: ${JSON.stringify(customPin ? ['REJECT', guard.node] : ['REJECT'])}`, `    filter: ${q(exact)}`, ...(customPin ? [] : ['    use:', ...use]),
            '', 'listeners:', '  - name: ai-exit-monitor', '    type: http', '    listen: 127.0.0.1', `    port: ${guard.probePort}`, '    proxy: AI_EXIT_PIN');
    }

    const rules = [
        // Keep the pre-existing diagnostic core on its original upstream. Its
        // loopback clients cannot be migrated by a TUN interface.
        'PROCESS-NAME,tailscaled.exe,DIRECT',
        'PROCESS-NAME,tailscale-ipn.exe,DIRECT',
        ...(settings.legacyWorkspace ? [`PROCESS-PATH,${path.join(settings.legacyWorkspace, '_experiments', 'project_proxy_lab', 'bin', 'mihomo.exe')},DIRECT`] : []),
        'DOMAIN-SUFFIX,tailscale.com,DIRECT',
        'DOMAIN-SUFFIX,tailscale.io,DIRECT',
        'DOMAIN-SUFFIX,ts.net,DIRECT',
        'IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
        'DOMAIN,localhost,DIRECT',
        'DOMAIN-SUFFIX,local,DIRECT',
        'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
        'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
        'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
        'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
        'IP-CIDR6,::1/128,DIRECT,no-resolve',
        'IP-CIDR6,fc00::/7,DIRECT,no-resolve',
    ];
    // HTTP residential exits cannot carry QUIC. Reject it so browsers retry TLS
    // over TCP instead of bypassing AI protection or stalling on UDP.
    if (settings.fullComputer) rules.push('IP-CIDR6,2000::/3,REJECT,no-resolve');
    if (settings.fullComputer) rules.push('AND,((NETWORK,UDP),(DST-PORT,443)),REJECT');
    // System browsers enter the mixed port too. Keep AI rules ahead of broad
    // website overrides so a parent-domain rule cannot bypass the guarded hop.
    // ai-tools also owns shared SDK/telemetry/payment dependencies. Keep them
    // ahead of broad website overrides, on the same guarded route as AI APIs.
    if (splitResidential) for (const t of tools.filter(t => protectedTool(settings,t.id))) for (const d of t.domains) rules.push(`DOMAIN-SUFFIX,${d},${t.group}`);
    // Never set mihomo's native global/direct modes. They skip earlier remote
    // support, LAN and protected application rules.
    const mode = settings.routingMode || 'rule';
    if (!['rule','global','direct'].includes(mode)) throw new Error('未知分流模式');
    if (mode !== 'rule' && (settings.fullComputer || settings.aiGuard?.enabled || residential))
        throw new Error('启用全机接管或独立出口前，请先恢复智能分流');
    if (mode !== 'rule') {
        rules.push(mode === 'direct' ? 'MATCH,DIRECT' : 'MATCH,PROJECT_PROXY');
    } else {
        // 网站排障中的用户选择优先于工具默认规则；本地/局域网保护仍排在最前。
        for (const [host, route] of Object.entries(settings.siteRoutes || {})) {
            if (/^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/i.test(host) && ['proxy', 'direct'].includes(route)) rules.push(`DOMAIN-SUFFIX,${host},${route === 'direct' ? 'DIRECT' : MAIN}`);
        }
        for (const t of tools) for (const d of t.domains) rules.push(`DOMAIN-SUFFIX,${d},${t.group}`);
        rules.push(...proxyRules, ...cnRules, 'GEOSITE,cn,DIRECT', 'GEOIP,CN,DIRECT', `MATCH,${target}`);
    }
    const seen = new Set();
    L.push('', 'rules:');
    for (const r of rules) {
        const key = r.split(',').slice(0, 2).join(',');
        if (seen.has(key)) continue; // 同一匹配条件只保留第一条（优先级高的那条）
        seen.add(key);
        L.push(`  - ${r}`);
    }
    L.push('');
    return L.join('\n');
}

async function build({ settings, matchTarget, configPath = PATHS.config, frontCandidates } = {}) {
    const tools = loadTools();
    const providers = subs.list().filter(s => s.enabled && fs.existsSync(subs.providerFile(s.id)));
    if(settings.verifiedLines)await quality.refresh(settings,providers);
    const proxyRules = [
        ...readRuleFile(path.join(PATHS.rules, 'proxy-domains.txt'), MAIN, ['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'GEOSITE', 'IP-CIDR', 'IP-CIDR6', 'PROCESS-NAME']),
        ...readRuleFile(OBSERVED_FILE, MAIN, ['DOMAIN', 'DOMAIN-SUFFIX']),
    ];
    const cnRules = readRuleFile(path.join(PATHS.rules, 'cn-direct-domains.txt'), 'DIRECT', ['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'IP-CIDR', 'IP-CIDR6']);
    const hostMap = new Map();
    let availableLines = null;
    try { availableLines = policies.catalog(providers); } catch { availableLines = null; }
    const text = renderConfig({ settings, tools, providers, hostMap, proxyRules, cnRules, matchTarget,
        frontCandidates: frontRoutes.resolve(settings, frontCandidates), availableLines });
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    require('./settings.cjs').atomicWrite(configPath, text);
    // 显式指定的 MATCH 要记住：否则看门狗自愈/下次启动重建时会悄悄切回默认值
    if (matchTarget && matchTarget !== settings.matchTarget) Object.assign(settings, saveSettings({ matchTarget }));
    return { path: configPath, providers: providers.length, pinnedHosts: hostMap.size, rules: (text.match(/^  - [A-Z-]+,/gm) || []).length, match: matchTarget || settings.matchTarget };
}

/** 把观察到的域名追加进白名单（只收合法域名）。 */
function addObservedDomains(domains) {
    const existing = fs.existsSync(OBSERVED_FILE) ? fs.readFileSync(OBSERVED_FILE, 'utf8').split(/\r?\n/).filter(Boolean) : [];
    const set = new Set(existing);
    const added = [];
    for (const d of domains) {
        const v = String(d).trim().toLowerCase();
        if (/^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/.test(v) && !set.has(v)) { set.add(v); added.push(v); }
    }
    fs.mkdirSync(path.dirname(OBSERVED_FILE), { recursive: true });
    fs.writeFileSync(OBSERVED_FILE, [...set].join('\n') + '\n', 'utf8');
    return added;
}

module.exports = { renderConfig, build, checkDns, readRuleFile, addObservedDomains, MAIN, OBSERVED_FILE, PUBLIC_DNS_RE };
