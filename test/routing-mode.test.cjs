'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const yaml = require('js-yaml');
const { DEFAULTS } = require('../src/settings.cjs');
const { renderConfig } = require('../src/config_builder.cjs');
const { staticCheck } = require('../src/validate.cjs');
const { change, dnsCheck } = require('../src/routing-mode.cjs');

const config = mode => renderConfig({settings:{...DEFAULTS,secret:'fixture',routingMode:mode},
    tools:[],providers:[{id:'sample'}],proxyRules:[],cnRules:[]});
test('三种模式都保留局域网、Tailscale 和回环直连规则', () => {
    for (const mode of ['rule','global','direct']) {
        const text = config(mode), doc = yaml.load(text);
        assert.deepEqual(staticCheck(text), []);
        assert.equal(doc.mode,'rule');
        assert.equal(doc.rules.at(-1),mode === 'direct' ? 'MATCH,DIRECT' : 'MATCH,PROJECT_PROXY');
        for (const rule of ['DOMAIN-SUFFIX,ts.net,DIRECT','IP-CIDR,100.64.0.0/10,DIRECT,no-resolve',
            'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve','DOMAIN,localhost,DIRECT','PROCESS-NAME,tailscaled.exe,DIRECT'])
            assert.ok(doc.rules.includes(rule));
        assert.equal(doc.rules.includes('GEOSITE,cn,DIRECT'), mode === 'rule');
    }
});
function fixture(t) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'luojie-mode-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const file=path.join(dir,'mode.yaml'); fs.writeFileSync(file,'old');
    const history=[], saved=[];
    const deps={ file, read:()=>({}), computer:async()=>({}), healthy:async()=>true,
        build:async({configPath})=>fs.writeFileSync(configPath,'new'),
        validate:async()=>({ok:true}),save:p=>saved.push(p),client:{
            proxy:async()=>({now:'PROJECT_AUTO'}),
            call:async method=>{if(method==='PUT')history.push(fs.readFileSync(file,'utf8'));return {mode:'rule'};}
        }};
    return {deps,history,saved};
}
const request = {mode:'global',expected:'rule'};
test('操作前阻止过期状态、全机接管、待还原和独立出口',async t=>{
    const {deps,history}=fixture(t);
    for(const settings of [{routingMode:'direct'},{aiGuard:{enabled:true}},{residential:{enabled:true}},{fullComputer:true}])
        await assert.rejects(change(settings,request,deps));
    for (const state of [{active:true},{restoreAvailable:true},{busy:true}])
        await assert.rejects(change({},request,{...deps,computer:async()=>state}));
    assert.deepEqual(history,[]);
});
test('只有校验通过且服务响应后才保存模式',async t=>{
    const {deps,history,saved}=fixture(t);
    await assert.rejects(change({},request,{...deps,validate:async()=>({ok:false})}));
    assert.deepEqual(saved,[]);assert.deepEqual(history,[]);
    await change({},request,deps);
    assert.deepEqual(history,['new']); assert.deepEqual(saved,[{routingMode:'global'}]);
});
test('热加载后服务未响应，恢复原文件并重新载入',async t=>{
    const {deps,history,saved}=fixture(t);
    deps.healthy=async()=>history.length!==1;
    await assert.rejects(change({},request,deps),/已恢复原配置/);
    assert.deepEqual(history,['new','old']); assert.deepEqual(saved,[]);
    assert.equal(fs.readFileSync(deps.file,'utf8'),'old');
});
test('DNS 检查分别处理正常返回、失败和超时',async()=>{
    assert.ok((await dnsCheck(async()=>({address:'192.0.2.1'}))).ok);
    assert.equal((await dnsCheck(async()=>{throw Error('offline');})).ok,false);
    assert.equal((await dnsCheck(()=>new Promise(()=>{}),10)).ok,false);
});
