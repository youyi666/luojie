'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path');
const {EventEmitter}=require('events');
const {DEFAULTS,writeJson}=require('../src/settings.cjs');
const access=require('../src/access.cjs'),sandbox=require('../src/browser-sandbox.cjs'),inject=require('../src/inject.cjs');
const {browserLocale}=require('../src/browser-locale.cjs');
const settings={...DEFAULTS,clientEnv:{timezone:'',lang:'en_US.UTF-8',disableTelemetry:false},aiGuard:{enabled:true,port:19100}};
function fixture(t){
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'adp-locale-'));t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
    return {dataDir,candidates:[['edge','C:/edge.exe']],exists:()=>true,processes:async()=>[],ensureNetwork:async()=>{},assertGuard:async()=>{},spawn:()=>{const c=new EventEmitter();c.pid=1;c.unref=()=>{};queueMicrotask(()=>c.emit('spawn'));return c;}};
}
test('POSIX 语言规范化为 BCP-47 和首选语言列表，不改变 CLI LANG',()=>{
    for(const input of ['en_US.UTF-8','en_US.utf8@modifier','en_US','EN_us','en-US'])assert.deepEqual(browserLocale(input),{lang:'en-US',acceptLanguages:'en-US,en'});
    assert.deepEqual(browserLocale('zh_Hant_TW.UTF-8'),{lang:'zh-Hant-TW',acceptLanguages:'zh-Hant-TW,zh'});
    assert.deepEqual(browserLocale('en'),{lang:'en',acceptLanguages:'en'});
    assert.equal(inject.proxyEnv(settings).set.LANG,'en_US.UTF-8');
    assert.throws(()=>browserLocale('en--US'),/浏览器语言无效/);
});
test('独立浏览器固定美国英语，包括空语言、POSIX 和其它 CLI 语言',t=>{
    const deps=fixture(t),plan=access.browserPlan(settings,{},deps);
    assert.ok(plan.args.includes('--lang=en-US'));assert.ok(plan.args.includes('--accept-lang=en-US,en'));assert.ok(!plan.args.some(a=>a.includes('UTF-8')));
    for(const lang of ['', 'C.UTF-8','POSIX','ja_JP.UTF-8','zh_CN.UTF-8']){
        const p=access.browserPlan({...settings,clientEnv:{lang}}, {}, deps);
        assert.ok(p.args.includes('--lang=en-US'));assert.ok(p.args.includes('--accept-lang=en-US,en'));
        sandbox.initializePreferences(p);
        assert.equal(JSON.parse(fs.readFileSync(path.join(p.profile,'Default','Preferences'),'utf8')).intl.selected_languages,'en-US,en');
    }
});
test('初始化首选项纠正日语 Accept-Language，合并保留其它浏览器和 intl 设置',t=>{
    const deps=fixture(t),plan=access.browserPlan(settings,{},deps),file=path.join(plan.profile,'Default','Preferences');
    writeJson(file,{intl:{accept_languages:'ja,zh-CN,en,en-GB,en-US',selected_languages:'ja,zh-CN,en,en-GB,en-US',other:'keep'},appearance:{theme:'keep'}});
    sandbox.initializePreferences(plan);
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{intl:{accept_languages:'en-US,en',selected_languages:'en-US,en',other:'keep'},appearance:{theme:'keep'}});
});
test('新建及重置沙盒都在浏览器进程启动前写入英文首选项',async t=>{
    const deps=fixture(t);let spawns=0;
    deps.spawn=(_file,args)=>{
        const profile=args.find(a=>a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
        assert.equal(JSON.parse(fs.readFileSync(path.join(profile,'Default','Preferences'),'utf8')).intl.accept_languages,'en-US,en');
        assert.equal(JSON.parse(fs.readFileSync(path.join(profile,'Default','Preferences'),'utf8')).intl.selected_languages,'en-US,en');
        assert.ok(args.includes('--accept-lang=en-US,en'));spawns++;
        const c=new EventEmitter();c.pid=1;c.unref=()=>{};queueMicrotask(()=>c.emit('spawn'));return c;
    };
    await access.launchBrowser(settings,{fresh:true},deps);const plan=access.browserPlan(settings,{},deps);
    writeJson(path.join(plan.profile,'Default','Preferences'),{intl:{accept_languages:'ja'}});
    await access.launchBrowser(settings,{resetProfile:true},deps);assert.equal(spawns,2);
});
test('拒绝复用缺少 Accept-Language 参数的旧进程；兼容运行中进程不写其首选项',async t=>{
    const deps=fixture(t),plan=access.browserPlan(settings,{},deps),file=path.join(plan.profile,'Default','Preferences');
    deps.processes=async()=>[{cmd:plan.args.filter(a=>!a.startsWith('--accept-lang=')).map(a=>`"${a}"`).join(' ')}];
    await assert.rejects(access.launchBrowser(settings,{},deps),/旧保护参数/);
    deps.processes=async()=>[{cmd:plan.args.map(a=>`"${a}"`).join(' ')}];writeJson(file,{intl:{accept_languages:'en-US,en',selected_languages:'ja'},existing:'keep'});
    const stale=fs.readFileSync(file,'utf8');await assert.rejects(access.launchBrowser(settings,{},deps),/语言首选项不符/);assert.equal(fs.readFileSync(file,'utf8'),stale);
    writeJson(file,{intl:{accept_languages:'en-US,en',selected_languages:'en-US,en'},existing:'keep'});
    const before=fs.readFileSync(file,'utf8');await access.launchBrowser(settings,{},deps);assert.equal(fs.readFileSync(file,'utf8'),before);
});
test('首选项损坏或 Default 是目录链接时拒绝写入，保留原文件与外部数据',t=>{
    const deps=fixture(t),plan=access.browserPlan(settings,{},deps),file=path.join(plan.profile,'Default','Preferences');
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'broken');
    assert.throws(()=>sandbox.initializePreferences(plan),/损坏/);assert.equal(fs.readFileSync(file,'utf8'),'broken');
    const second=access.browserPlan(settings,{fresh:true},deps),outside=path.join(deps.dataDir,'outside');fs.mkdirSync(outside);fs.mkdirSync(second.profile);
    fs.symlinkSync(outside,path.join(second.profile,'Default'),'junction');
    assert.throws(()=>sandbox.initializePreferences(second),/链接/);assert.deepEqual(fs.readdirSync(outside),[]);
});
