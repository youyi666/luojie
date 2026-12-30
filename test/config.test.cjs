'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const yaml = require('js-yaml');
const { DEFAULTS, loadTools, assertPortsAllowed } = require('../src/settings.cjs');
const { renderConfig, checkDns } = require('../src/config_builder.cjs');
const { staticCheck } = require('../src/validate.cjs');

const settings = { ...DEFAULTS, secret: 'test-secret' };
const providers = [{ id: 'sub_aaaaaa', kind: 'url', url: 'https://example.com/sub?token=x' }, { id: 'sub_bbbbbb', kind: 'file' }];
const base = { settings, tools: loadTools(), providers, proxyRules: ['DOMAIN-SUFFIX,google.com,PROJECT_PROXY', 'DOMAIN-SUFFIX,anthropic.com,PROJECT_PROXY'], cnRules: ['DOMAIN-SUFFIX,jd.com,DIRECT'] };
const rulesOf = text => yaml.load(text).rules;

test('全机模式开启 TUN、IPv6 路由和域名识别，保留 Tailnet 并阻止 QUIC 绕过 HTTP 专线', () => {
    const doc = yaml.load(renderConfig({ ...base, settings: { ...settings, fullComputer: true } }));
    assert.equal(doc.tun.enable, true); assert.equal(doc.tun['auto-route'], true); assert.equal(doc.tun['strict-route'], true);
    assert.equal(doc.ipv6, true); assert.ok(doc.tun['inet6-address'].length); assert.ok(doc.tun['route-exclude-address'].includes('100.64.0.0/10'));
    assert.equal(doc.sniffer.enable, true); assert.ok(doc.rules.includes('AND,((NETWORK,UDP),(DST-PORT,443)),REJECT'));
    assert.deepEqual(staticCheck(require('js-yaml').dump(doc)), []);
    assert.equal(yaml.load(renderConfig(base)).tun.enable, false);
});

test('统一住宅模式移除所有工具的其它出口、强制 DoH 经住宅出口并允许守护固定自定义节点', () => {
    const node = 'residential-test';
    const s = { ...settings, residential: { enabled: true, node, expectedIp: '203.0.113.8' },
        customProxies: [{ name: node, type: 'http', server: '203.0.113.8', port: 12323, username: 'test', password: 'dummy', dialerProxy: 'PROJECT_US_AUTO' }],
        aiGuard: { enabled: true, node, expectedIp: '203.0.113.8' } };
    const text = renderConfig({ ...base, settings: s }), doc = yaml.load(text);
    assert.deepEqual(staticCheck(text), []);
    for (const name of ['PROJECT_PROXY', ...loadTools().map(t => t.group)]) assert.deepEqual(doc['proxy-groups'].find(g => g.name === name).proxies, [node, 'REJECT']);
    assert.deepEqual(doc['proxy-groups'].find(g => g.name === 'AI_EXIT_PIN').proxies, ['REJECT', node]);
    assert.ok(doc.dns.nameserver.every(server => server.startsWith('https://') && server.endsWith('#' + node)));
    assert.ok(Object.values(doc.dns['nameserver-policy']).flat().every(server => server.endsWith('#' + node)));
    assert.throws(() => renderConfig({ ...base, settings: s, matchTarget: 'DIRECT' }), /固定住宅模式/);
    assert.throws(() => renderConfig({ ...base, settings: { ...s, siteRoutes: { 'claude.ai': 'direct' } } }), /直连规则/);
    assert.throws(() => renderConfig({ ...base, settings: { ...s, customProxies: [] } }), /住宅链路缺失/);
});

test('生成的配置能通过静态校验', () => {
    assert.deepEqual(staticCheck(renderConfig(base)), []);
});

test('规则顺序：Tailscale 最前、工具组先于通用代理、GEO 在后、MATCH 最后', () => {
    const rules = rulesOf(renderConfig(base));
    assert.equal(rules[0], 'PROCESS-NAME,tailscaled.exe,DIRECT');
    const idx = p => rules.findIndex(r => r.startsWith(p));
    assert.ok(idx('IP-CIDR,100.64.0.0/10,DIRECT') < idx('DOMAIN-SUFFIX,anthropic.com'));
    assert.equal(rules[idx('DOMAIN-SUFFIX,anthropic.com')], 'DOMAIN-SUFFIX,anthropic.com,AI_CLAUDE', '同一域名只保留优先级高的工具组那条');
    assert.ok(idx('DOMAIN-SUFFIX,jd.com') < idx('GEOSITE,cn'));
    assert.ok(idx('GEOSITE,cn') < idx('GEOIP,CN'));
    assert.equal(rules[rules.length - 1], 'MATCH,PROJECT_PROXY');
    assert.ok(rules.includes('GEOIP,CN,DIRECT'), 'GEOIP,CN 不带 no-resolve');
});

test('MATCH 可切到 DIRECT，其它值拒绝', () => {
    assert.equal(rulesOf(renderConfig({ ...base, matchTarget: 'DIRECT' })).pop(), 'MATCH,DIRECT');
    assert.throws(() => renderConfig({ ...base, matchTarget: 'REJECT' }), /MATCH 只能是/);
});

test('网站排障的用户规则优先于工具默认分流；非法域名和模式不进入配置',()=>{
    const rules=rulesOf(renderConfig({...base,settings:{...settings,siteRoutes:{'claude.ai':'direct','custom.example':'proxy','bad,REJECT':'direct','ignored.example':'bad'}}}));
    assert.ok(rules.includes('DOMAIN-SUFFIX,claude.ai,DIRECT'));
    assert.ok(!rules.includes('DOMAIN-SUFFIX,claude.ai,AI_CLAUDE'));
    assert.ok(rules.includes('DOMAIN-SUFFIX,custom.example,PROJECT_PROXY'));
    assert.ok(!rules.some(r=>r.includes('ignored.example')||r.includes('bad,REJECT')));
    assert.ok(rules.indexOf('IP-CIDR,127.0.0.0/8,DIRECT,no-resolve') < rules.indexOf('DOMAIN-SUFFIX,claude.ai,DIRECT'));
});

test('只监听本机、带 secret、关 allow-lan、fake-ip', () => {
    const doc = yaml.load(renderConfig(base));
    assert.equal(doc['external-controller'], '127.0.0.1:19098');
    assert.equal(doc['allow-lan'], false);
    assert.equal(doc.secret, 'test-secret');
    assert.equal(doc.dns['enhanced-mode'], 'fake-ip');
    assert.equal(doc['mixed-port'], 17998);
});

test('端口：拒绝 7897，17997 需要显式接管，端口不能重复', () => {
    assert.throws(() => assertPortsAllowed({ ...settings, mixedPort: 7897 }), /Clash Verge/);
    assert.throws(() => assertPortsAllowed({ ...settings, mixedPort: 17997 }), /takeover17997/);
    assert.doesNotThrow(() => assertPortsAllowed({ ...settings, mixedPort: 17997, takeover17997: true }));
    assert.throws(() => assertPortsAllowed({ ...settings, uiPort: 19098 }), /不能相同/);
});

test('proxy-server-nameserver 混入公共 DNS 会被拒绝', () => {
    assert.throws(() => checkDns({ proxyServerNameserver: ['https://dns.alidns.com/dns-query', '223.5.5.5'] }), /公共 DNS/);
    assert.throws(() => checkDns({ proxyServerNameserver: ['https://dns.google/dns-query'] }), /公共 DNS/);
    assert.throws(() => checkDns({ proxyServerNameserver: [] }), /为空/);
    assert.doesNotThrow(() => checkDns(DEFAULTS.dns));
});

test('加密节点 DNS 使用显式引导解析器，旧配置也不依赖内核隐式的 8.8.8.8', () => {
    const { defaultNameserver, ...legacyDns } = settings.dns;
    const doc = yaml.load(renderConfig({ ...base, settings: { ...settings, dns: legacyDns } }));
    assert.deepEqual(doc.dns['default-nameserver'], ['https://223.5.5.5/dns-query', 'https://1.1.1.1/dns-query']);
    assert.deepEqual(doc.dns['proxy-server-nameserver'], legacyDns.proxyServerNameserver);
    const custom = yaml.load(renderConfig({ ...base, settings: { ...settings, dns: { ...legacyDns, defaultNameserver: ['tls://192.168.1.1'] } } }));
    assert.deepEqual(custom.dns['default-nameserver'], ['tls://192.168.1.1']);
});

test('没有订阅时拒绝生成', () => {
    assert.throws(() => renderConfig({ ...base, providers: [] }), /没有启用的订阅/);
});

test('每个 AI 工具都有自己的组，且引用了全部 provider', () => {
    const doc = yaml.load(renderConfig(base));
    for (const t of loadTools()) {
        const g = doc['proxy-groups'].find(x => x.name === t.group);
        assert.ok(g, t.group);
        assert.equal(g.proxies[0], 'PROJECT_PROXY');
        assert.deepEqual(g.use, providers.map(p => p.id));
    }
});

test('staticCheck 抓得到常见错误', () => {
    const bad = renderConfig(base)
        .replace('allow-lan: false', 'allow-lan: true')
        .replace('GEOIP,CN,DIRECT', 'GEOIP,CN,DIRECT,no-resolve')
        .replace(/\n  - IP-CIDR,100\.64\.0\.0\/10,DIRECT,no-resolve/, '');
    const errors = staticCheck(bad).join('\n');
    assert.match(errors, /allow-lan/);
    assert.match(errors, /no-resolve/);
    assert.match(errors, /100\.64/);
    assert.match(staticCheck('mixed-port: 7897\nrules: []').join('\n'), /7897/);
});

test('支持 customProxies 链式代理与工具专属纯净策略绑定', () => {
    const customProxies = [
        {
            name: 'RESIDENTIAL_US_SAMPLE',
            type: 'http',
            server: '203.0.113.88',
            port: 12323,
            username: 'test-proxy-user',
            password: 'test-proxy-password',
            dialerProxy: 'PROJECT_US_AUTO',
        }
    ];
    const toolProxies = {
        claude: ['RESIDENTIAL_US_SAMPLE', 'PROJECT_US_AUTO', 'REJECT']
    };
    const cfgText = renderConfig({
        ...base,
        settings: { ...settings, customProxies, toolProxies }
    });
    const doc = yaml.load(cfgText);
    assert.deepEqual(staticCheck(cfgText), []);
    const resProxy = doc.proxies.find(p => p.name === 'RESIDENTIAL_US_SAMPLE');
    assert.ok(resProxy);
    assert.equal(resProxy.server, '203.0.113.88');
    assert.equal(resProxy['dialer-proxy'], 'PROJECT_US_AUTO');
    const claudeGroup = doc['proxy-groups'].find(g => g.name === 'AI_CLAUDE');
    assert.ok(claudeGroup);
    assert.deepEqual(claudeGroup.proxies, ['RESIDENTIAL_US_SAMPLE', 'PROJECT_US_AUTO', 'REJECT']);
    assert.ok(!claudeGroup.proxies.includes('DIRECT'), 'Claude 策略组杜绝 DIRECT');
    assert.ok(doc.dns['nameserver-policy']['+.anthropic.com']);
});

test('顶层开启积极 TCP 保活与并发拨号，前置池与日常自动组均为 60 秒主动测速容灾', () => {
    const doc = yaml.load(renderConfig(base));
    assert.equal(doc['keep-alive-idle'], 15);
    assert.equal(doc['keep-alive-interval'], 15);
    assert.equal(doc['tcp-concurrent'], true);
    for (const name of ['AI_FRONT_POOL', 'PROJECT_US_AUTO', 'PROJECT_AUTO']) {
        const g = doc['proxy-groups'].find(x => x.name === name);
        assert.ok(g, name);
        assert.equal(g.type, 'url-test');
        assert.equal(g.interval, 60);
        assert.equal(g.tolerance, 100);
        assert.equal(g.lazy, false);
        assert.equal(g['expected-status'], '204');
    }
    const smart = doc['proxy-groups'].find(x => x.name === 'PROJECT_SMART_AUTO');
    assert.ok(smart);
    assert.equal(smart.type, 'fallback');
    assert.equal(smart['expected-status'], '204');
    assert.deepEqual(smart.proxies, ['PROJECT_USEU_AUTO', 'PROJECT_JP_AUTO', 'PROJECT_NON_HK_AUTO']);
    assert.equal(doc['proxy-groups'].find(x => x.name === 'PROJECT_PROXY').proxies[0], 'PROJECT_SMART_AUTO');
    for (const name of ['PROJECT_USEU_AUTO', 'PROJECT_JP_AUTO', 'PROJECT_NON_HK_AUTO']) {
        const g = doc['proxy-groups'].find(x => x.name === name);
        assert.ok(g && g['exclude-filter'], name);
        assert.match(g['exclude-filter'], /香港/);
        assert.equal(g['expected-status'], '204');
    }
});

test('availableLines 仅生成非空层级，且严格排除香港节点', () => {
    const doc = yaml.load(renderConfig({
        ...base,
        availableLines: [
            { name: 'HK-1', region: 'HK', subscriptions: [{ id: 'sub_aaaaaa' }] },
            { name: 'Tokyo-1', region: 'JP', subscriptions: [{ id: 'sub_aaaaaa' }] },
            { name: 'SG-1', region: 'SG', subscriptions: [{ id: 'sub_aaaaaa' }] },
        ],
    }));
    const smart = doc['proxy-groups'].find(x => x.name === 'PROJECT_SMART_AUTO');
    assert.deepEqual(smart.proxies, ['PROJECT_JP_AUTO', 'PROJECT_NON_HK_AUTO']);
    assert.equal(doc['proxy-groups'].find(x => x.name === 'PROJECT_USEU_AUTO'), undefined);
});

// v5 recovery

test('full-computer route exclusions protect the IPv6 tailnet too',()=>{
    const d=yaml.load(renderConfig({...base,settings:{...settings,fullComputer:true}}));
    assert.ok(d.tun['route-exclude-address'].includes('fd7a:115c:a1e0::/48'));
    assert.ok(d.rules.indexOf('DOMAIN-SUFFIX,ts.net,DIRECT')>=0);
});
test('quota announcements cannot become proxy routes on subscription refresh',()=>{
    const d=yaml.load(renderConfig(base));
    for (const p of Object.values(d['proxy-providers'])) {
        const rule=p['exclude-filter'];
        assert.ok(rule);
        const re=new RegExp(rule.replace(/^\(\?i\)/,''),'i');
        for(const notice of ['剩余流量：103.4 GB','套餐到期:2027-01-03','距离下次重置剩余：3 天'])assert.ok(re.test(notice));
        for(const name of ['US-NY-1','Japan 02','🇺🇸 Seattle','US remaining bandwidth'])assert.ok(!re.test(name));
    }
});
