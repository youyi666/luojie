'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseUserinfo } = require('../src/subscriptions.cjs');
const network = require('../src/network.cjs');

const all = { PROJECT_PROXY: { type: 'Selector', now: 'PROJECT_AUTO' }, PROJECT_AUTO: { type: 'URLTest', now: 'US one', all: ['US one','JP two'] },
    'US one': { type: 'Shadowsocks', history: [{ delay: 20 }] }, 'JP two': { type: 'Trojan', history: [{ delay: 0 }] } };
const providers = { sub_a: { proxies: [{ name: 'US one' }] }, sub_b: { proxies: [{ name: 'JP two' }] } };
const subscriptions = [{ id: 'sub_a', name: '服务 A', enabled: true, kind: 'url', userinfo: 'upload=10;download=20;total=100;expire=0', url: 'https://provider.example/sub?token=secret-token' }, { id: 'sub_b', name: '服务 B', enabled: true, kind: 'file' }];
const baseClient = () => ({ proxies: async()=>({proxies:all}), providers:async()=>({providers}), version:async()=>({version:'v1.2.3'}) });

test('服务商额度：解析上传下载、剩余额度、到期与缺失字段；不把缺失解释为无限', () => {
    const now = Date.parse('2026-10-30T00:00:00Z');
    const expire = Date.parse('2026-11-02T00:00:00Z') / 1000;
    const q = parseUserinfo(`upload=10; download=20; total=100; expire=${expire}`,now);
    assert.equal(q.remaining,70);assert.equal(q.daysLeft,3);assert.equal(q.expired,false);
    assert.equal(parseUserinfo({Upload:10,Download:100,Total:100,Expire:expire},now).remaining,0);
    assert.equal(parseUserinfo(`expire=${expire}`,now+4*86400000).expired,true);
    for (const value of [null,'','upload=0;total=0;expire=0','upload=bad;download=-1']) {
        const missing=parseUserinfo(value,now);assert.equal(missing.remaining,null);assert.equal(missing.expiresAt,null);
    }
    assert.equal(parseUserinfo('total=100;download=20').remaining,null,'缺少上传数时不能假装已用量完整');
});

test('出站沿组追踪到线路和服务商；自动、固定和直连分别说明，重复名称保留歧义', () => {
    const r=network.resolveRoute(all,providers,subscriptions,'PROJECT_PROXY');
    assert.equal(r.node,'US one');assert.equal(r.mode,'automatic');assert.equal(r.subscriptions[0].name,'服务 A');assert.equal(r.resolved,true);
    assert.equal(network.resolveRoute({...all,PROJECT_PROXY:{type:'Selector',now:'US one'}},providers,subscriptions,'PROJECT_PROXY').mode,'manual');
    assert.equal(network.resolveRoute(all,providers,subscriptions,'DIRECT').mode,'direct');
    assert.equal(network.resolveRoute(all,{...providers,sub_b:{proxies:[{name:'US one'}]}},subscriptions,'PROJECT_PROXY').ambiguous,true);
    const loop={A:{now:'B'},B:{now:'A'}};assert.equal(network.resolveRoute(loop,{},[],'A').resolved,false);
    assert.equal(network.resolveRoute({}, {}, [], 'PROJECT_PROXY').resolved,false);
});

test('概览优先使用运行时订阅额度，不泄露订阅令牌；未检测的网站不默认成功', async()=>{
    const client=baseClient();client.providers=async()=>({providers:{...providers,sub_a:{...providers.sub_a,subscriptionInfo:{Upload:10,Download:40,Total:100,Expire:0}}}});
    const result=await network.overview({}, {client,status:async()=>({running:true,healthy:true,intent:{intent:'running'}}),subscriptions:()=>subscriptions});
    assert.equal(result.subscriptions[0].quota.remaining,50);
    assert.equal(result.subscriptions[0].inUse,true);
    assert.doesNotMatch(result.subscriptions[0].url,/secret-token/);
    assert.ok(result.sites.every(s=>s.check===null));
    assert.deepEqual(new Set(result.sites.map(s=>s.name)),new Set(['ChatGPT','Google','X','Claude','Gemini','GitHub']));
});

test('概览将运行时节点摘要用于订阅卡片，标记来源且不伪造总量', async()=>{
    const client = baseClient();
    client.providers = async()=>({providers:{sub_b:{updatedAt:'2026-11-07T00:00:00Z',proxies:[{name:'套餐到期：2026-12-05'},{name:'剩余流量：647 GB'}]}}});
    const result = await network.overview({}, {client,status:async()=>({running:true,healthy:true}),subscriptions:()=>subscriptions});
    const plan = result.subscriptions.find(s=>s.id==='sub_b');
    assert.equal(plan.quota.remainingText,'647 GB');assert.equal(plan.quota.expiresOn,'2026-12-05');
    assert.equal(plan.quota.total,null);assert.equal(plan.quotaSource,'node-name');
    assert.equal(plan.quotaUpdatedAt,'2026-11-07T00:00:00Z');
});

test('401/403/429 不当作网站可用；本次测试路线与已有应用连接分别返回',async()=>{
    let calls=0;const client=baseClient();
    client.connections=async()=>({connections:++calls===1?[{chains:['DIRECT'],metadata:{host:'example.com',process:'browser.exe',sourcePort:100},rule:'DomainSuffix'}]:[{chains:['US one','PROJECT_AUTO','PROJECT_PROXY'],metadata:{host:'example.com',sourcePort:12345},rule:'Match'}]});
    const r=await network.diagnose({mixedPort:17998},'example.com',{client,subscriptions:()=>subscriptions,
        probe:async(_url,_port,_timeout,{onConnected})=>{await onConnected({sourcePort:12345});return{reachable:true,status:403,ms:22};},
        direct:async()=>({reachable:true,status:200,ms:10})});
    assert.equal(r.proxy.state,'restricted');assert.equal(r.direct.state,'accessible');
    assert.equal(r.route.kind,'proxy');assert.equal(r.route.subscriptions[0].name,'服务 A');
    assert.equal(r.existing[0].kind,'direct');assert.equal(r.existing[0].process,'browser.exe');
    assert.match(r.tip,/限制访问/);
    for(const status of [401,403,407,429])assert.equal(network.resultState({status,reachable:true}),'restricted');
    assert.equal(network.resultState({status:302}),'redirect');
});

test('没有连接证据时不猜测路由；代理失败而对照检测成功时提供直连建议',async()=>{
    const client=baseClient();client.connections=async()=>({connections:[]});
    const r=await network.diagnose({mixedPort:17998},'unobserved.example',{client,subscriptions:()=>[],probe:async()=>{throw new Error('TLS 超时');},direct:async()=>({status:200,ms:10})});
    assert.equal(r.route,null);assert.equal(r.existing.length,0);assert.equal(r.observationAvailable,true);assert.match(r.tip,/直连/);
});

test('批量测速只测试不切线；未知结果和失败区分，推荐仅来自本次有响应线路',async()=>{
    const client=baseClient();let selected=false;client.select=async()=>{selected=true;};client.groupDelay=async()=>({'US one':80,'JP two':0});
    const r=await network.lines({}, {client,test:true});assert.equal(selected,false);assert.equal(r.recommended,'US one');assert.equal(r.rows.find(x=>x.name==='JP two').state,'failed');
    client.groupDelay=async()=>({});const empty=await network.lines({}, {client,test:true});assert.equal(empty.recommended,null);assert.ok(empty.rows.every(x=>x.state==='unknown'));
    const failErr=Object.assign(new Error('controller GET /group/PROJECT_AUTO/delay → HTTP 504 {"message":"get delay: all proxies timeout"}'),{statusCode:504});
    client.groupDelay=async()=>{throw failErr;};
    const timeoutRes=await network.lines({}, {client,test:true});
    assert.equal(timeoutRes.recommended,null);
    assert.match(timeoutRes.testError,/504.*all proxies timeout/);
    assert.ok(timeoutRes.rows.every(x=>x.state==='failed'));
});

test('resolveRoute 返回叶节点存活状态，旧版双项 defaultNameserver 自动升级为多国内 DoH 冗余', () => {
    const r = network.resolveRoute(
        { PROJECT_PROXY: { type: 'Selector', now: 'NodeA' }, NodeA: { type: 'Hysteria2', alive: false, history: [{ delay: 0 }] } },
        { sub_a: { proxies: [{ name: 'NodeA' }] } },
        [{ id: 'sub_a', name: 'A' }],
        'PROJECT_PROXY',
    );
    assert.equal(r.node, 'NodeA');
    assert.equal(r.alive, false);
    assert.equal(r.delay, 0);
    const { DEFAULTS } = require('../src/settings.cjs');
    assert.ok(DEFAULTS.dns.defaultNameserver.includes('https://223.6.6.6/dns-query'));
    assert.ok(DEFAULTS.dns.defaultNameserver.includes('https://1.12.12.12/dns-query'));
    assert.ok(DEFAULTS.dns.defaultNameserver.includes('https://120.53.53.53/dns-query'));
});

test('切线限定有效应用和该组已有线路；自动选线与应用跟随默认分别处理',async()=>{
    const chosen=[];const client={proxy:async()=>({all:['US one','PROJECT_AUTO','PROJECT_PROXY']}),select:async(group,name)=>chosen.push([group,name])};
    await network.chooseLine({}, {mode:'automatic'},client);assert.deepEqual(chosen.pop(),['PROJECT_PROXY','PROJECT_AUTO']);
    await network.chooseLine({}, {scope:'claude',mode:'follow'},client);assert.deepEqual(chosen.pop(),['AI_CLAUDE','PROJECT_PROXY']);
    await assert.rejects(network.chooseLine({}, {name:'missing'},client),/不在可用范围/);
    await assert.rejects(network.chooseLine({}, {scope:'missing',name:'US one'},client),/有效的应用/);
});

test('网站输入去除账号参数，不允许本机地址、自定义协议或凭据',()=>{
    assert.equal(network.siteUrl('example.com/page?token=sensitive#here'),'https://example.com/page');
    for(const url of ['http://example.com','https://localhost','https://127.0.0.1','https://a.local','https://user:pass@example.com','https://example.com:1234','file:///C:/a'])assert.throws(()=>network.siteUrl(url));
});

test('更新说明不承诺自动升级；只接受官方稳定版格式，返回固定来源链接',async()=>{
    const data=await network.maintenance({},baseClient(),{daily:false});assert.equal(data.updates.filter(x=>x.automatic).length,1);
    const daily=await network.maintenance({},baseClient(),{daily:true,report:{state:'rolled-back',latest:'v1.19.35'}});
    assert.equal(daily.updates[1].automatic,true);assert.match(daily.updates[1].status,/恢复旧版/);
    assert.equal(daily.latest.version,'v1.19.35');
    const r=await network.checkEngineRelease({},async(url)=>{assert.equal(url,'https://api.github.com/repos/MetaCubeX/mihomo/releases/latest');return{status:200,body:JSON.stringify({tag_name:'v1.2.4'})};});
    assert.equal(r.version,'v1.2.4');assert.match(r.url,/^https:\/\/github.com\/MetaCubeX\/mihomo\/releases\/tag\//);
    await assert.rejects(network.checkEngineRelease({},async()=>({status:200,body:JSON.stringify({tag_name:'v1.2.4',prerelease:true})})),/无效/);
});

test('network.heal 一键软重置：催熟自动组测速、踢走死绑单节点、只清理故障节点连接并立即恢复 AI 出口', async () => {
    const groupsTested = [], selected = [], flushed = [];
    const proxies = {
        AI_FRONT_POOL: { type: 'URLTest', now: 'HK-fast', all: ['HK-fast', 'US-dead'] },
        PROJECT_US_AUTO: { type: 'URLTest', now: 'US-live', all: ['US-live', 'US-dead'] },
        PROJECT_AUTO: { type: 'URLTest', now: 'HK-fast', all: ['HK-fast', 'US-live', 'US-dead'] },
        PROJECT_PROXY: { type: 'Selector', now: 'US-dead', all: ['PROJECT_US_AUTO', 'PROJECT_AUTO', 'US-dead', 'HK-fast'] },
        AI_EXIT_PIN: { type: 'Selector', now: 'REJECT', all: ['REJECT', 'ADP_RESIDENTIAL'] },
        ADP_RESIDENTIAL: { type: 'Http' },
    };
    const client = {
        proxies: async () => ({ proxies }),
        groupDelay: async name => { groupsTested.push(name); return { 'HK-fast': 45, 'US-live': 120, 'US-dead': 0 }; },
        select: async (group, name) => { selected.push([group, name]); proxies[group].now = name; },
        flushConnections: async opts => { flushed.push(opts); return { closed: 7, mode: opts?.chains ? 'filtered' : 'all' }; },
    };
    let guardHealed = false;
    const mockGuard = { heal: async () => { guardHealed = true; return { allowed: true, latest: { ip: '203.0.113.8' } }; } };
    const settings = {
        residential: { enabled: true, scope: 'ai', node: 'ADP_RESIDENTIAL', expectedIp: '' },
        customProxies: [{ name: 'ADP_RESIDENTIAL', dialerProxy: 'AI_FRONT_POOL' }],
        aiGuard: { enabled: true, node: 'ADP_RESIDENTIAL', expectedIp: '' },
    };
    const result = await network.heal(settings, { scope: 'all', client, guard: mockGuard });
    assert.equal(result.ok, true);
    assert.deepEqual(groupsTested, ['AI_FRONT_POOL', 'PROJECT_US_AUTO', 'PROJECT_AUTO']);
    assert.deepEqual(selected, [['PROJECT_PROXY', 'PROJECT_US_AUTO'], ['AI_EXIT_PIN', 'ADP_RESIDENTIAL']]);
    assert.equal(result.switchedMain, 'PROJECT_US_AUTO');
    assert.equal(result.closedConnections, 7);
    assert.deepEqual(flushed[0].chains, ['US-dead']);
    assert.equal(guardHealed, true);
    assert.match(result.message, /清理 7 条旧连接/);
});

test('换线列表排除内置策略、不可选节点和旧代理入口，保留真实协议', async () => {
    const client = baseClient();
    const names = ['PROJECT_AUTO', 'REJECT', 'DIRECT', 'CLASH_VERGE_7897', 'US one', 'JP two'];
    client.providers = async () => ({ providers: { default: { proxies: names } } });
    client.proxies = async () => ({ proxies: { ...all,
        PROJECT_PROXY: { all: names.slice(0,-1) }, REJECT: {}, DIRECT: {}, CLASH_VERGE_7897: { type:'Http' }
    } });
    const result = await network.lines({}, { client });
    assert.deepEqual(result.rows.map(row => [row.name, row.protocol]), [['US one', 'Shadowsocks']]);
});
