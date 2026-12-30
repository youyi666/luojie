'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const policy=require('../src/line-policy.cjs');
const subs=require('../src/subscriptions.cjs');
const {DEFAULTS,loadTools}=require('../src/settings.cjs');
const {renderConfig}=require('../src/config_builder.cjs');
const limited={lineRegions:['US','JP','DE']};
const providers=[{id:'a'},{id:'b'}];
const row=(name,id='a')=>({name,region:policy.region(name),multiplier:policy.multiplier(name),subscriptions:[{id}]});
const rows=[row('US [a]+ x1'),row('Tokyo x2'),row('Frankfurt'),row('HK'),row('Taipei'),row('DE x1','b')];

test('全机接管时停用或删除订阅要保留另一份有合规节点的缓存', t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adp-sub-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const items=[{id:'a',enabled:true},{id:'b',enabled:false}];
    t.mock.method(subs,'list',()=>items);
    t.mock.method(subs,'providerFile',id=>path.join(dir,id+'.yaml'));
    const settings={...limited,fullComputer:true};
    const check=()=>policy.assertSubscriptionFree(settings,'a');
    assert.doesNotThrow(()=>policy.assertSubscriptionFree(settings,'b'));
    assert.doesNotThrow(()=>policy.assertSubscriptionFree({},'a'));
    assert.throws(check,/至少保留/);
    items[1].enabled=true;
    assert.throws(check,/至少保留/);
    for (const name of ['剩余流量: 5GB','香港','Tokyo']) {
        fs.writeFileSync(subs.providerFile('b'),JSON.stringify({proxies:[{name,type:'http'}]}));
        if (name==='Tokyo') assert.doesNotThrow(check);
        else assert.throws(check,/至少保留/);
    }
    settings.verifiedLines=true;
    const quality=t.mock.method(require('../src/line-quality.cjs'),'state',()=>({allowed:[]}));
    assert.throws(check,/至少保留/);
    assert.deepEqual(quality.mock.calls[0].arguments[1],[items[1]]);
});

test('device country restrictions also cover manual, fallback, unknown and mixed labels',()=>{
    for(const name of ['香港','台灣','臺北','HKG','Taiwan','HK-01','ＴＷ','US + HK','JP 台北','DE 香\u200b港','Tokyo via TPE','unknown','Singapore','\ud83c\udded\ud83c\uddf0','\ud83c\uddf9\ud83c\uddfc']){
        assert.equal(policy.permitted(limited,name),false,name);
        assert.throws(()=>policy.plan(limited,{name,mode:'manual'},[row(name)]));
    }
    for(const name of ['USA','US-01','日本','Tokyo','德国','Frankfurt','德国 x1.5'])
        assert.equal(policy.permitted(limited,name),true);
    assert.deepEqual(policy.regionsFor(limited).map(x=>x.id),limited.lineRegions);
    assert.throws(()=>policy.plan(limited,{mode:'automatic',policy:{region:'HK',fallback:true}},rows));
    for(const lineRegions of [[],false,['OTHER'],['XX']])assert.throws(()=>policy.regionsFor({lineRegions}));
    assert.equal(policy.permitted({},'HK'),true);
});

test('manual selection is scoped to one subscription and handles name collisions',()=>{
    const same={...row('DE'),subscriptions:providers};
    assert.throws(()=>policy.plan(limited,{mode:'manual',name:'DE'},[same]),/同名/);
    const item=policy.plan(limited,{mode:'manual',name:'DE',policy:{subscriptionId:'b'}},[same]);
    const [pool,selector]=policy.compile(item.id,item.group,item.policy,[same],providers,'https://example.test/');
    assert.deepEqual(pool.use,['b']);
    assert.equal(pool.type,'select');
    assert.deepEqual(selector.proxies,[pool.name]);
    assert.throws(()=>policy.compile(item.id,item.group,item.policy,[same],[providers[0]],''));
    assert.throws(()=>policy.assertSubscriptionFree({linePolicies:{default:item.policy}},'b'));
    assert.throws(()=>policy.plan(limited,{mode:'manual',name:'DE x1',policy:{subscriptionId:'a'}},rows));
});

test('fallback respects provider, multiplier cap, exclusion and exact labels',()=>{
    const rule=policy.normalize({mode:'automatic',subscriptionId:'a',region:'US',fallback:true,exclude:['HK','TW'],maxMultiplier:2});
    const [first,next,fallback,selector]=policy.compile('default','PROJECT_PROXY',rule,rows,providers,'https://example.test/');
    assert.equal(fallback.type,'fallback');
    assert.deepEqual(fallback.proxies,[first.name,next.name]);
    assert.deepEqual(selector.proxies,[fallback.name]);
    for(const [pool,expected] of [[first,rows[0]],[next,rows[1]]]){
        assert.deepEqual(pool.use,['a']);
        assert.deepEqual(rows.filter(x=>new RegExp(pool.filter).test(x.name)),[expected]);
    }
    assert.equal(policy.multiplier('1.5x'),1.5);
    assert.equal(policy.multiplier('1.5倍'),1.5);
    assert.equal(policy.allowed(rows[2],rule),false);
    assert.throws(()=>policy.selectRows(rows,{...rule,maxMultiplier:0.5}));
    assert.throws(()=>policy.selectRows(rows,{...rule,mode:'manual',name:'old'}));
});

test('invalid input, locked routes, follow and explicit preferences',()=>{
    for(const patch of [{mode:'follow'},{mode:'other'},{scope:'other'},{policy:{maxMultiplier:0}},{policy:{region:'US',exclude:['US']}},{policy:{exclude:'HK'}},{policy:{secret:'x'}},{policy:{subscriptionId:'../'}}])
        assert.throws(()=>policy.plan(limited,{mode:'automatic',...patch},rows));
    const {id,group}=loadTools()[0];
    assert.throws(()=>policy.plan({toolProxies:{[id]:['custom']}},{scope:id,mode:'automatic'},rows));
    assert.throws(()=>policy.plan({residential:{enabled:true}},{mode:'automatic'},rows));
    assert.throws(()=>policy.plan({routingMode:'direct'},{mode:'automatic'},rows));
    const item=policy.plan(limited,{scope:id,mode:'follow'},rows);
    assert.deepEqual(policy.compile(id,group,item.policy,[],[],''),[{name:group,type:'select',proxies:['PROJECT_PROXY']}]);
    const selected=policy.plan({...limited,linePolicies:{default:{subscriptionId:'a',mode:'automatic'}}},{mode:'manual',name:rows[0].name},rows);
    assert.equal(selected.policy.subscriptionId,'a');
    const fromBackup=policy.plan(limited,{mode:'manual',name:rows[1].name,policy:{region:'US',fallback:true}},rows);
    assert.equal(fromBackup.policy.region,'JP');
    assert.equal(fromBackup.policy.fallback,false);
});

test('generated provider filters protect all pools, with no silent fallback to disallowed nodes',t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adp-rules-'));
    const original=subs.providerFile;
    subs.providerFile=id=>path.join(dir,id+'.yaml');
    t.after(()=>{subs.providerFile=original;fs.rmSync(dir,{recursive:true,force:true});});
    const set=names=>fs.writeFileSync(subs.providerFile('a'),JSON.stringify({proxies:names.map(name=>({name,type:'http',server:'127.0.0.1',port:1}))}));
    const settings={...DEFAULTS,...limited,linePolicies:{default:{mode:'automatic'}}};
    const config=()=>require('js-yaml').load(renderConfig({settings,tools:loadTools(),providers:[providers[0]],proxyRules:[],cnRules:[]}));
    set(['JP A|DE.*','HK','Taipei','unknown','DE (1)']);
    const doc=config(),re=new RegExp(doc['proxy-providers'].a.filter);
    assert.deepEqual(['JP A|DE.*','JP A','DE hi','DE (1)','Taipei','HK','unknown'].filter(x=>re.test(x)),['JP A|DE.*','DE (1)']);
    assert.deepEqual(doc['proxy-groups'].find(x=>x.name==='PROJECT_PROXY').proxies,['ADP_LINE_default']);
    set(['HK','TW']);
    assert.throws(config,/允许地区/);
});

test('reject a failed probe or wrong live provider after reload',async()=>{
    const item=policy.plan(limited,{mode:'automatic',policy:{subscriptionId:'a',region:'US'}},rows);
    const client={
        proxies:async()=>({proxies:{PROJECT_PROXY:{now:'ADP_LINE_default'},ADP_LINE_default:{now:rows[0].name}}}),
        providers:async()=>({providers:{b:{proxies:[rows[0]]}}}),
        delay:async()=>({delay:0}),groupDelay:async()=>({})
    };
    await assert.rejects(policy.verify(client,item),/连通/);
    client.delay=async()=>({delay:10});
    await assert.rejects(policy.verify(client,item),/不匹配/);
    client.providers=async()=>({providers:{a:{proxies:[rows[0]]}}});
    await policy.verify(client,item);
    client.proxy=async()=>({all:[rows[0].name,'Taipei']});
    await assert.rejects(policy.verify(client,item,undefined,limited),/未允许/);
});

test('默认自动优选按 美欧 -> 日本 -> 其他 分层，排除香港且要求 204', () => {
    const sample = [row('US-1'), row('Frankfurt-1'), row('Tokyo-1'), row('SG-1'), row('HK-1')];
    const groups = policy.compile('default', 'PROJECT_PROXY', policy.DEFAULT_AUTO_POLICY, sample, providers, 'https://www.gstatic.com/generate_204');
    const fb = groups.find(g => g.name === 'ADP_LINE_default');
    assert.equal(fb.type, 'fallback');
    assert.equal(fb['expected-status'], '204');
    assert.deepEqual(fb.proxies, ['ADP_LINE_default_USEU', 'ADP_LINE_default_JP', 'ADP_LINE_default_OTHER']);
    const useu = groups.find(g => g.name === 'ADP_LINE_default_USEU');
    assert.match(useu.filter, /US-1/);
    assert.match(useu.filter, /Frankfurt-1/);
    assert.doesNotMatch(JSON.stringify(groups), /HK-1/);
    assert.equal(policy.tierOf('HK-1'), 3);
    assert.equal(policy.tierOf('英国 London'), 0);
    assert.equal(policy.tierOf('日本 Tokyo'), 1);
    assert.equal(policy.tierOf('新加坡 SG'), 2);
});
