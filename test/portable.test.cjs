'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {include,runtimeFiles}=require('../scripts/package-win.cjs');
const {inventory,verify}=require('../scripts/verify-portable.cjs');
const {pins,stable35}=require('../src/integrity.cjs');
function fixture(t) {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'luojie-pack-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    function add(name) {
        const file=path.join(root,name);
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,'fixture');
    }
    for (const f of ['bin/node.exe','bin/mihomo.exe','bin/LuoJie.Tray.exe','src/server.cjs','ui/index.html',
        'node_modules/js-yaml/package.json','scripts/launch-client.ps1','data/runtime/Country.mmdb',
        'data/runtime/geoip.dat','data/runtime/geosite.dat']) add(f);
    return {root,add,manifest:{format:1,node:process.version,files:inventory(root)}};
}
test('只选择运行所需的源码路径，禁止复制本机配置、生成物和开发脚本',()=>{
    for (const f of ['启动络阶.cmd','src/server.cjs','scripts/start-resident.ps1','ui/shared/icons.js','rules/ai-tools.json']) assert.ok(include(f),f);
    for (const f of ['.env','ui/.env','ui/../data/settings.json','data/subscriptions.json','data/runtime/mihomo.yaml',
        'data/state/panel.key','scripts/package-win.cjs','test/ui-smoke.cjs','bin/node.exe','node_modules/js-yaml/index.js']) assert.equal(include(f),false,f);
});
test('不分发依赖原机授权的内核，允许固定版本备份并拒绝变更的分流数据',t=>{
    const {root,add}=fixture(t);
    const digest=file=>pins[path.basename(file)];
    assert.throws(()=>runtimeFiles(root,digest),/1\.19\.35/);
    add('data/backups/mihomo-previous.exe');
    const known=file=>file.endsWith('previous.exe')?stable35:digest(file);
    assert.equal(Object.keys(runtimeFiles(root,known)).length,4);
    assert.throws(()=>runtimeFiles(root,file=>file.endsWith('geoip.dat')?'unknown':known(file)),/geoip.dat/);
});
test('仅接受干净的出厂数据，使用后允许新建用户数据，静态文件改动仍会报错',t=>{
    const {root,add,manifest}=fixture(t);
    verify(manifest,root,true);
    add('data/subscriptions.json');
    assert.throws(()=>verify(manifest,root,true),/subscriptions/);
    verify(manifest,root);
    fs.appendFileSync(path.join(root,'ui/index.html'),'corrupt');
    assert.throws(()=>verify(manifest,root),/index.html/);
});
