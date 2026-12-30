'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const yaml = require('js-yaml');
const fronts = require('../src/front-routes.cjs');

const leaf = (name, extra = {}) => ({ name, type:'http', server:'airport.example.com', port:443,
    username:'private-user',password:'private-password',...extra });
function fixture(items, enabled = items.map((_, i) => ({ id:`sub_${i}`,enabled:true }))) {
    return { list:() => enabled, readProvider:id => {
        const text=items[Number(id.slice(4))];
        if(text instanceof Error)throw text;
        return typeof text === 'string' ? text : yaml.dump({proxies:text});
    } };
}

test('候选只来自启用的可读缓存，只返回具体节点名称，不包含配置或凭据',()=>{
    const deps=fixture([[leaf('US-fixed')],[leaf('disabled')],new Error('missing'), 'not-a-provider'],[
        {id:'sub_0',enabled:true},{id:'sub_1',enabled:false},{id:'sub_2',enabled:true},{id:'sub_3',enabled:true},
    ]);
    const result=fronts.candidates({},deps);
    assert.deepEqual(result,['US-fixed']);
    assert.doesNotMatch(JSON.stringify(result),/private|airport\.example/);
});

test('组、内置入口、本地服务、递归前置与同名节点均不能作为固定前置候选',()=>{
    const list=[leaf('valid'),leaf('PROJECT_US_AUTO'),leaf('AI_EXIT_PIN'),leaf('AI_OPENAI'),leaf('DIRECT'),
        leaf('group',{type:'url-test'}),leaf('selector',{type:'Selector'}),leaf('local',{server:'127.0.0.1'}),
        leaf('lan',{server:'router.lan'}),leaf('local-v6',{server:'::1'}),leaf('private',{server:'192.168.1.2'}),
        leaf('local-decimal',{server:'2130706433'}),leaf('local-short',{server:'127.1'}),leaf('local-dot',{server:'localhost.'}),
        leaf('local-mapped',{server:'::ffff:7f00:1'}),
        leaf('recursive',{'dialer-proxy':'ADP_RESIDENTIAL'}),leaf('indirect',{dialerProxy:'PROJECT_AUTO'}),
        leaf('custom-collision'),leaf('duplicate')];
    assert.deepEqual(fronts.candidates({customProxies:[{name:'custom-collision'}]},fixture([list,[leaf('duplicate')]])),['valid']);
});

test('无法解析 URI 缓存时不给出猜测候选；未知名称和旧自动组不能通过新保存校验',()=>{
    assert.deepEqual(fronts.candidates({},fixture(['ss://not-a-name-index'])),[]);
    assert.deepEqual(fronts.candidates({},{list:()=>({enabled:true})}),[]);
    for(const name of ['PROJECT_AUTO','PROJECT_US_AUTO','AI_EXIT_PIN','DIRECT']){
        assert.throws(()=>fronts.assertFixed({},name,['US-fixed',name]),/具体机场节点/);
    }
    assert.throws(()=>fronts.assertFixed({},'unknown',['US-fixed']),/具体机场节点/);
    assert.equal(fronts.assertFixed({},'US-fixed',['US-fixed']),'US-fixed');
    assert.throws(()=>fronts.assertFixed({customProxies:[{name:'US-fixed'}]},'US-fixed',['US-fixed']),/具体机场节点/);
});

test('依赖可注入候选但仍过滤保留名，不把正常 fc 前缀域名误当作本地 IPv6',()=>{
    assert.deepEqual(fronts.resolve({},()=>['US-fixed','DIRECT','US-fixed']),['US-fixed']);
    assert.deepEqual(fronts.candidates({},fixture([[leaf('cdn',{server:'fcdn.example.com'})]])),['cdn']);
});

function fixedSettings(){
    return {residential:{enabled:true,node:'home'},customProxies:[{name:'home',dialerProxy:'US-fixed'}]};
}
function live(now='REJECT'){
    return {[fronts.PINNED_FRONT]:{type:'Selector',all:['REJECT','US-fixed'],now},'US-fixed':{type:'Http'}};
}

test('固定前置启动从 REJECT 显式选择唯一叶节点，再检查生效；重复启动不再切换',async()=>{
    const settings=fixedSettings(),all=live(),selections=[];
    const client={proxies:async()=>({proxies:all}),select:async(group,name)=>{selections.push([group,name]);all[group].now=name;}};
    const result=await fronts.activate(settings,client);
    assert.equal(result.selected,true);assert.equal(result.frontNode,'US-fixed');
    assert.deepEqual(selections,[[fronts.PINNED_FRONT,'US-fixed']]);
    assert.equal((await fronts.activate(settings,client)).selected,false);
    assert.equal(selections.length,1);
    assert.equal(fronts.inspect(settings,all).mode,'fixed');
});

test('固定前置缺失、额外成员、组叶节点或错误选择时拒绝放行且不擅自换线',async()=>{
    const settings=fixedSettings();
    const changes=[
        all=>{delete all[fronts.PINNED_FRONT];},
        all=>{all[fronts.PINNED_FRONT].all=['REJECT'];},
        all=>{all[fronts.PINNED_FRONT].all.push('DIRECT');},
        all=>{all[fronts.PINNED_FRONT].all.push('US-other');},
        all=>{all[fronts.PINNED_FRONT].type='URLTest';},
        all=>{all[fronts.PINNED_FRONT].now='US-other';},
        all=>{all['US-fixed']={type:'URLTest',now:'some-leaf',all:['some-leaf']};},
        all=>{all['US-fixed']={type:'Direct'};},
        all=>{delete all['US-fixed'];},
    ];
    for(const change of changes){
        const all=live('US-fixed');change(all);let selections=0;
        assert.throws(()=>fronts.inspect(settings,all),error=>error.kind==='identity');
        await assert.rejects(fronts.activate(settings,{proxies:async()=>({proxies:all}),select:async()=>{selections++;}}),error=>error.kind==='identity');
        assert.equal(selections,0);
    }
    assert.throws(()=>fronts.inspect(settings,live()),error=>error.kind==='identity');
});

test('控制器未真正应用固定前置选择时拒绝报告已生效',async()=>{
    const all=live();
    await assert.rejects(fronts.activate(fixedSettings(),{proxies:async()=>({proxies:all}),select:async()=>{}}),error=>error.kind==='identity');
});

test('旧自动前置和未启用住宅配置不改变运行时选择',async()=>{
    const legacy=fixedSettings();legacy.customProxies[0].dialerProxy='PROJECT_US_AUTO';
    const client={proxies:async()=>{throw new Error('should not inspect legacy controller');},select:async()=>{throw new Error('should not select legacy');}};
    assert.equal((await fronts.activate(legacy,client)).mode,'legacy');
    assert.equal(fronts.inspect(legacy,{}).mode,'legacy');
    assert.equal((await fronts.activate({},client)).mode,'disabled');
});
