'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {once} = require('node:events');
const {hash, pins, verifyRuntime} = require('../src/integrity.cjs');
const root=path.resolve(__dirname,'..');
const runtime=new Set(Object.keys(pins).filter(f=>f!=='mihomo.exe').map(f=>'data/runtime/'+f));

// Only initial, immutable package files belong in the archive. After first
// launch user data is intentionally outside this manifest.
function inventory(folder) {
    const files={};
    function walk(prefix) {
        for (const item of fs.readdirSync(path.join(folder,prefix),{withFileTypes:true})) {
            const name=prefix+item.name, file=path.join(folder,name);
            if (item.isDirectory()) { walk(name+'/'); continue; }
            if (!item.isFile() || (name.startsWith('data/') && !runtime.has(name)) ||
                (name.startsWith('bin/') && !['bin/mihomo.exe','bin/node.exe','bin/LuoJie.Tray.exe'].includes(name)) ||
                /(^|\/)\.env($|\.)|\.(key|log|dpapi|bak|db|pem|pfx)$/i.test(name))
                throw new Error('压缩包不应包含 '+name);
            if(name!=='portable.json') files[name]=hash(file);
        }
    }
    walk('');
    return files;
}
function verify(manifest, folder=root, pristine=false) {
    if (manifest.format!==1 || !manifest.files || manifest.node!==process.version || process.arch!=='x64')
        throw new Error('运行环境与发布清单不一致');
    const files=manifest.files;
    for (const f of ['bin/node.exe','bin/mihomo.exe','bin/LuoJie.Tray.exe','src/server.cjs','ui/index.html',
        'node_modules/js-yaml/package.json','scripts/launch-client.ps1',...runtime])
        if (!Object.hasOwn(files,f)) throw new Error('清单缺少 '+f);
    const actual=pristine ? inventory(folder) : null;
    if (actual && Object.keys(actual).length!==Object.keys(files).length) throw new Error('文件数量不匹配');
    for (const [name,digest] of Object.entries(files)) {
        if (/[\\:]/.test(name) || name.split('/').some(s=>!s || s==='.' || s==='..') || !/^[a-f0-9]{64}$/.test(digest))
            throw new Error('发布清单格式错误');
        // The updater may have replaced this binary. verifyRuntime checks the
        // built-in pins or a verified, machine-bound upgrade receipt below.
        if (!pristine && (name==='bin/mihomo.exe' || runtime.has(name))) continue;
        const file=path.join(folder,name);
        if (!fs.existsSync(file) || (actual ? actual[name] : hash(file))!==digest) throw new Error('请检查 '+name);
    }
}
async function smoke() {
    // Called only on a fresh extraction. No listeners on production ports,
    // subscriptions, website checks, TUN, startup registration or proxy changes.
    const dir=path.join(root,'data/runtime');
    const config=path.join(dir,'check.yaml');
    fs.writeFileSync(config,'allow-lan: false\ntun: {enable: false}\ngeo-auto-update: false\nrules: [ "MATCH,DIRECT" ]\n',{flag:'wx'});
    try {
        execFileSync(path.join(root,'bin/mihomo.exe'),['-t','-d',dir,'-f',config],{timeout:15000,windowsHide:true});
    } finally { fs.unlinkSync(config); }
    const server=require('../src/server.cjs').serve({isolated:true});
    await once(server,'listening');
    try {
        const {port}=server.address(), base='http://127.0.0.1:'+port;
        const options={redirect:'error',signal:AbortSignal.timeout(30000)};
        const page=await fetch(base+'/',options);
        if (!page.ok || !(await page.text()).includes('app.js')) throw new Error('面板页面未就绪');
        const headers=require('../src/panel-auth.cjs').header(port);
        const response=await fetch(base+'/api/startup/check',{...options,headers});
        const {data}=await response.json();
        const missing=data?.checks?.filter(c=>c.status==='missing').map(c=>c.id);
        if (!response.ok || missing?.join(',')!=='subscriptions') throw new Error('首次启动检查异常 '+missing);
        console.log('PASS: offline runtime, Mihomo -t, authenticated loopback panel, empty subscriptions');
    } finally {
        server.close();
        server.closeAllConnections();
    }
}
async function main() {
    const pristine=process.argv.includes('--smoke');
    verify(JSON.parse(fs.readFileSync(path.join(root,'portable.json'),'utf8')),root,pristine);
    verifyRuntime();
    require('js-yaml').load('ready: true');
    if (pristine) await smoke();
}
if(require.main===module) main().then(()=>process.exit(0),e=>{console.log(e.message);process.exit(1);});
module.exports={inventory,verify};
