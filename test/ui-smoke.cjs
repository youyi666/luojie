'use strict';
// Preview reads real state. --fixtures-only blocks nonlocal browser traffic and
// serves no real APIs, so the full interaction suite stays offline.
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const fixturesOnly = process.argv.includes('--fixtures-only');
const { routes } = fixturesOnly ? { routes: {} } : require('../src/server.cjs');
const { usageDashboard } = require('../src/usage.cjs');
const fixture = require('./network-ui-fixtures.cjs');
const root = path.resolve(__dirname, '../ui');
const output = path.resolve(__dirname, '../data/ui-preview');
const preview = process.argv.includes('--preview');
const types = { '.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json' };
const readOnlyPosts = new Set(['/api/network/sites/check','/api/network/diagnose','/api/network/lines/test']);

async function main() {
    fs.mkdirSync(output,{recursive:true});
    const server=http.createServer(async(req,res)=>{
        try {
            const url=new URL(req.url,'http://localhost');
            if(req.method!=='GET'&&!(req.method==='POST'&&readOnlyPosts.has(url.pathname))){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({ok:false,error:'当前为只读预览，请在正式面板执行此操作'}));}
            if(url.pathname.startsWith('/api/')){
                if(fixturesOnly){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({ok:false,error:'Fixture API must be intercepted by the browser test'}));}
                const fn=routes[`${req.method} ${url.pathname}`];if(!fn){res.writeHead(404);return res.end();}
                let body={};
                if(req.method==='POST'){const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>65536)throw new Error('请求过大');chunks.push(chunk);}body=JSON.parse(Buffer.concat(chunks).toString()||'{}');}
                const data=await fn(body,url.searchParams);if(url.pathname==='/api/network/overview'&&preview)data.preview=true;
                res.setHeader('Content-Type','application/json');return res.end(JSON.stringify({ok:true,data}));
            }
            const file=path.resolve(root,`.${url.pathname==='/'?'/index.html':url.pathname}`);
            if(!file.startsWith(root+path.sep)||!fs.existsSync(file)){res.writeHead(404);return res.end();}
            res.setHeader('Content-Type',types[path.extname(file)]||'application/octet-stream');res.end(fs.readFileSync(file));
        }catch(error){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:false,error:error.message}));}
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const base=`http://127.0.0.1:${server.address().port}`;
    if(preview){console.log(`只读预览：${base}/#/overview`);return;}
    const {chromium}=require(process.env.PW_DIR||'playwright');
    let browser;
    const errors=[],unhandled=[],writes=[];
    try {
        browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL||'msedge',headless:true,args:['--disable-background-networking','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        const page=await browser.newPage({viewport:{width:1440,height:1100}});
    page.setDefaultTimeout(10000);
    // Keep clipboard and permission checks inside this test page.
    await page.addInitScript(()=>{
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.testCopy=text;}}});
      window.testClicks=new Set();
      document.addEventListener('click',event=>{
        const el=event.target.closest('button');
        if(el?.id)window.testClicks.add(el.id);
      },true);
    });
    const areas = {overview:['home','usage'], nodes:['nodes','subs'],health:['health','diagnose','capture','logs'],prefs:['prefs','access','residential','guard','settings']};
    const idle = async () => page.locator('#workspace:not([aria-busy="true"])').waitFor();
    async function visit(tab){
      const section=Object.keys(areas).find(key=>areas[key].includes(tab));
      const button=page.locator('#primary [data-section="'+section+'"]');
      if(!await button.getAttribute('aria-current')) await button.click();
      await page.locator('#sections button[data-go="'+tab+'"]').click();
      await page.locator('[data-panel="'+tab+'"]:visible').waitFor();
      assert.equal(await page.locator('[data-panel]:visible').count(),1);
      assert.equal(await page.locator('#primary [aria-current]').count(),1);
      assert.equal(await page.locator('#sections [aria-current]').count(),1);
      assert.equal(page.url(),base+'/#/'+section+(areas[section][0]===tab?'':'/'+tab));
    }
    const shot = async (name) => {
      await page.locator('#workspaceMain').evaluate(el=>el.scrollTop=0);
      await page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'});
    };
        const external=[];
        await page.route('**/*',route=>{
            const url=new URL(route.request().url());
            if(url.origin===base)return route.continue();
            external.push(url.origin);return route.abort();
        });
        page.on('pageerror',e=>errors.push(e.message));
        page.on('response',r=>{if(r.status()>=400)errors.push(`${r.status()} ${new URL(r.url()).pathname}`);});
        if(!fixturesOnly){
        await page.goto(base+'/#/overview');
        await page.waitForFunction(()=>state.network!==null,undefined,{timeout:45000});
        await page.waitForFunction(()=>!state.checking,undefined,{timeout:70000});
      assert.equal(await page.title(),'概览 · 络阶');
        assert.equal(await page.locator('.site-row').count(),await page.evaluate(()=>state.network.sites.length));
        await page.screenshot({path:path.join(output,'network-home-live.png'),fullPage:true});
        console.log('真实服务的网络状态与订阅读取通过。继续验证可控的故障和操作场景。');
        }
        for(const asset of ['/manifest.webmanifest','/brand/favicon-16.png','/brand/favicon-32.png','/brand/apple-touch-icon.png','/brand/icon-192.png','/brand/icon-512.png','/brand/icon-maskable-512.png'])assert.equal((await page.request.get(base+asset)).status(),200,asset);

        await page.route('http://127.0.0.1:8000/health',r=>r.fulfill({json:{},headers:{'Access-Control-Allow-Origin':base}}));
        let mode='rule',setupChecks=[];
        const f=fixture();
        const policy=require('../src/line-policy.cjs');
        f.network.regions=policy.regionList.filter(x=>['US','JP','DE'].includes(x.id));
        f.network.regionLimited=true;
        f.network.linePolicies=f.network.scopes.map(s=>({id:s.id,locked:false,policy:null}));
        f.lines.rows.forEach(x=>{x.region=policy.region(x.name);x.multiplier=policy.multiplier(x.name);});
        let nextActivation=false,browserFails=true,codexChecks=0,residentialFails=true;
        Object.assign(f.access.integration.computer,{lastError:'日常线路检测未通过，未接管电脑流量',message:'开启前自动备份，关闭后恢复原设置。'});
        let captureJob={id:'test-capture',state:'running',remainingSec:29,errors:0,domains:[],note:'测试监听记录'};
        const codexJob=()=>({id:'test-codex-'+codexChecks,state:'completed',replyPassed:true,verified:codexChecks>1,message:codexChecks>1?'回复和本次代理证据均已通过':'回复通过，代理路线未确认'});
        const fulfill=(route,data)=>route.fulfill({json:{ok:true,data}});
        await page.route('**/api/**',async route=>{
            const request=route.request(),url=new URL(request.url()),key=url.pathname;
            let body={};if(request.method()==='POST'){assert.equal(request.headers()['x-adp'],'1');body=request.postDataJSON();writes.push({key,body});}
      if(key==='/api/instance')return fulfill(route,{});
      if(key==='/api/session')return fulfill(route,{session:'fixture'});
      if(key==='/api/network/mode'){
        assert.equal(body.expected,mode);mode=body.mode;return fulfill(route,{message:'模式已切换'});
      }
      if(key==='/api/ready'){f.network.engine.healthy=true;return fulfill(route,{ok:true,steps:[]});}
      if(key==='/api/stop'){f.network.engine.healthy=false;return fulfill(route,{refused:false});}
      if(key==='/api/network/heal')return fulfill(route,{message:'已检测线路'});
      if(key==='/api/guard/register'){f.guard.managed=[{pid:body.pid,name:'fixture'}];return fulfill(route,f.guard);}
      if(key==='/api/guard/remove'){f.guard.managed=[];return fulfill(route,f.guard);}
      if(key==='/api/inject/snippet')return fulfill(route,{text:'test-command'});
      if(['/api/inject/terminal','/api/inject/git/apply','/api/inject/git/restore',
        '/api/inject/user-env/apply','/api/inject/user-env/restore','/api/startup/prepare-files'].includes(key))
        return fulfill(route,{message:'测试操作成功'});
      if(key==='/api/apply')return fulfill(route,{reloaded:true});
      if(key==='/api/subs/refresh-active')return fulfill(route,{results:[{name:'测试',ok:true}],applied:true});
      if(key==='/api/subs/verge-scan')return fulfill(route,[{uid:'fixture',name:'测试',current:true,count:1}]);
      if(key==='/api/subs/verge-import')return fulfill(route,body.uids);
      if(key==='/api/subs/set-active'||key==='/api/subs/remove')return fulfill(route,{applied:true});
      if(key==='/api/logs')return fulfill(route,{text:'检查记录 <b>仅文本</b>'});
      if(key==='/api/help/ai-report')return fulfill(route,{text:'测试脱敏报告'});
            if(key==='/api/computer')return fulfill(route,f.access.integration.computer);
            if(key==='/api/traffic')return fulfill(route,{live:{at:new Date().toISOString(),downloadTotal:1200,uploadTotal:210,byTool:{web:{processes:[{name:'chrome.exe',count:1}]}}}});
            if(key==='/api/simple/status')return fulfill(route,require('../src/simple-status.cjs').buildSimpleStatus({
                computer:f.access.integration.computer,mihomo:{healthy:true,running:true},subscriptions:[{enabled:true}],
            }));
            if(key==='/api/network/overview')return fulfill(route,{...f.network,routingMode:mode});
            if(key==='/api/network/dns-check')return fulfill(route,{ok:true,at:new Date().toISOString()});
            if(key==='/api/guard')return fulfill(route,f.guard);
            if(key==='/api/residential')return fulfill(route,f.residential);
            if(key==='/api/residential/setup'){
                if(residentialFails)return route.fulfill({json:{ok:false,error:'配置未能应用，原设置保持不变'}});
                const frontCandidates=f.residential.frontCandidates;
                const candidate=require('../src/residential.cjs').plan({...require('../src/settings.cjs').DEFAULTS,secret:'test'},body,{frontCandidates});
                Object.assign(f.residential,require('../src/residential.cjs').view(candidate,{frontCandidates}));
                Object.assign(f.guard,{enabled:true,active:true,allowed:false,streak:0,config:candidate.aiGuard,reason:'新出口等待确认'});
                f.access.residential={...f.residential,guard:f.guard};
                return fulfill(route,{saved:true,verified:false,message:'独立 IP 配置已保存并应用，请检测并确认出口'});
            }
            if(key==='/api/guard/apps')return fulfill(route,[{pid:99123,name:'claude.exe',path:'C:/test/claude.exe'}]);
            if(key==='/api/guard/config'){f.guard.config={...f.guard.config,...body};f.guard.enabled=body.enabled;f.guard.active=body.enabled;f.guard.allowed=false;f.guard.reason='等待稳定检测';f.guard.streak=0;return fulfill(route,f.guard);}
            if(key==='/api/guard/check'){f.guard.streak++;f.guard.latest={ip:'8.8.8.8',node:f.guard.config.node,ms:100};f.guard.lastCheck=f.at;return fulfill(route,f.guard);}
            if(key==='/api/guard/resume'){f.guard.allowed=true;f.guard.phase='protected';return fulfill(route,f.guard);}
            if(key==='/api/guard/pause'){f.guard.allowed=false;f.guard.phase='locked';f.guard.reason='已手动暂停';return fulfill(route,f.guard);}
            if(key==='/api/network/sites/check')return fulfill(route,f.network.sites.map(s=>s.check));
            if(key==='/api/network/diagnose')return fulfill(route,f.diagnostic);
            if(key==='/api/groups')return fulfill(route,{groups:[],nodes:f.lines.rows.map(r=>({name:r.name,type:'VLESS'}))});
            if(key==='/api/network/lines')return fulfill(route,{...f.lines,at:null,recommended:null});
            if(key==='/api/network/lines/test')return fulfill(route,{...f.lines,at:f.at,recommended:f.lines.rows[0].name,caveat:'测试结果不代表所有网站可用。'});
            if(key==='/api/network/lines/select'){
                const target=f.network.scopes.find(s=>s.id===(body.scope||'default'));
                const plan=f.network.linePolicies.find(p=>p.id===target.id);
                plan.policy=policy.normalize({...body.policy,mode:body.mode||'manual',name:body.name||''});
                const node=body.mode==='follow'?f.network.route.node:policy.selectRows(f.lines.rows,plan.policy)[0].name;
                target.route={...target.route,node,mode:body.mode==='automatic'?'automatic':'manual'};
                if(!body.scope||body.scope==='default')f.network.route=target.route;
                return fulfill(route,{message:'已切换线路，请重新检测需要访问的网站'});
            }
            if(key==='/api/network/site-route')return fulfill(route,{apply:{reloaded:true}});
            if(key==='/api/access/status')return fulfill(route,f.access);
            if(key==='/api/access/client-env'){f.access.sandbox.clientEnv=require('../src/settings.cjs').validateClientEnv(body);return fulfill(route,f.access.sandbox.clientEnv);}
            if(key==='/api/access/open-auth'){require('../src/auth-url.cjs').authUrl(body.url);return fulfill(route,{opened:true,message:'授权页面已送入独立沙盒'});}
            if(key==='/api/access/claude-check')return fulfill(route,{changed:false,verified:false,message:'保护未就绪，未发送目标请求',endpoints:[]});
            if(key==='/api/computer/start'){Object.assign(f.access.integration.computer,{active:true,phase:'on',restoreAvailable:true,tunEnabled:true,device:'LuoJie'});return fulfill(route,{applied:true,message:'全机代理已开启，现在可正常打开应用'});}
            if(key==='/api/computer/stop'){Object.assign(f.access.integration.computer,{active:false,phase:'off',restoreAvailable:false,tunEnabled:false});return fulfill(route,{restored:true,message:'已还原系统代理和用户代理变量'});}
            if(key==='/api/access/apps')return fulfill(route,{proxy:'http://127.0.0.1:17998',apps:[{id:'codex',name:'Codex 后台',state:'old',newConnections:0,oldConnections:2},{id:'antigravity',name:'Antigravity 后台',state:'mixed',newConnections:1,oldConnections:1}]});
            if(key==='/api/access/applications/apply'){Object.assign(f.access.integration.system,{enabled:true,managed:true,server:'127.0.0.1:17998'});Object.assign(f.access.integration.applications,{managed:true,restoreAvailable:true,systemMatches:true,environmentMatches:true,launchEnvironmentMatches:true});return fulfill(route,{applied:true,launchReady:true,message:'网页与应用代理已开启，现在可正常打开应用'});}
            if(key==='/api/access/applications/restore'){Object.assign(f.access.integration.system,{enabled:false,managed:false});Object.assign(f.access.integration.applications,{managed:false,restoreAvailable:false,systemMatches:false,environmentMatches:false,launchEnvironmentMatches:false});return fulfill(route,{restored:true,message:'已还原系统代理和用户代理变量'});}
            if(key==='/api/access/antigravity')return fulfill(route,{opened:false,requiresExit:true,message:'请先完全退出 Antigravity'});
            if(key==='/api/inject/codex-desktop')return fulfill(route,{opened:false,requiresExit:true,message:'请先退出当前 ChatGPT/Codex 桌面应用'});
            if(key==='/api/access/browser')return browserFails?route.fulfill({json:{ok:false,error:'网络准备未通过，应用尚未启动'}}):fulfill(route,{opened:true,message:'独立代理浏览器已打开，已有浏览器保持原状'});
            if(key==='/api/access/codex-check'){if(request.method()==='POST'){codexChecks++;return fulfill(route,{...codexJob(),state:'running',message:'正在验证…'});}return fulfill(route,codexJob());}
            if(key==='/api/access/capture'){if(request.method()==='POST')captureJob={...captureJob,state:'running'};return fulfill(route,captureJob);}
            if(key==='/api/access/capture/stop'){captureJob={...captureJob,state:'completed',remainingSec:0,domains:[{host:'new.example.com',routes:['proxy'],processes:['codex.exe']}]};return fulfill(route,captureJob);}
            if(key==='/api/access/capture/apply')return fulfill(route,{added:body.domains,apply:{reloaded:true}});
            if(key==='/api/access/system/apply'){f.access.integration.system={enabled:true,server:'127.0.0.1:17998',managed:true,backupAvailable:true};return fulfill(route,{applied:true,message:'系统代理已接入'});}
            if(key==='/api/access/system/restore'){Object.assign(f.access.integration.system,{managed:false,enabled:true,server:'other:9000'});return fulfill(route,{restored:false,conflict:true,message:'其它工具已修改设置，未覆盖它的新设置'});}
            if(key==='/api/access/startup'){f.access.integration.startup.enabled=body.enabled;return fulfill(route,{enabled:body.enabled,message:'下次登录生效'});}
            if(key==='/api/access/migration')return fulfill(route,{legacyPort:17997,targetPort:17998,activeLegacyClients:2,legacy:{coreRunning:true,watchdogRunning:false,loginEntries:null,scheduledTasks:2,compatibilityForward:'matched'},message:'只读检查，未修改旧链路',dependencies:[{name:'Windows 系统代理',usesLegacy:true,target:'127.0.0.1:17997'}],services:[{name:'Gemini Adapter',sourceExists:true}],steps:['先保留旧配置，再试迁移单个应用']});
            if(key==='/api/network/sites'){
                const url='https://'+body.url.replace(/^https:\/\//,'').replace(/\/$/,'')+'/';
                f.network.sites=body.remove?f.network.sites.filter(s=>s.url!==body.url):[...f.network.sites,{name:body.name,url,host:new URL(url).hostname,check:null}];
                return fulfill(route,f.network.sites);
            }
            if(key==='/api/subs/quick-add')return fulfill(route,{subscription:{name:'新购买的测试服务',count:2},active:nextActivation,error:nextActivation?null:'配置校验未通过'});
            if(key==='/api/maintenance')return fulfill(route,f.maintenance);
            if(key==='/api/maintenance/check'){f.maintenance.latest={version:'v1.2.4',checkedAt:f.at};return fulfill(route,f.maintenance);}
            if(key==='/api/startup/check')return fulfill(route,{ready:true,headline:'测试环境已准备',summary:'仅使用本地请求桩',checks:setupChecks});
            if(key==='/api/status')return fulfill(route,{proxyUrl:'http://127.0.0.1:17998',systemProxy:{enable:false},userEnv:{applied:false},gitProxy:{},watchdog:{},mihomo:{healthy:f.network.engine.healthy,mixedPort:17998,mixedOpen:f.network.engine.healthy},tools:[]});
            if(key==='/api/usage/dashboard'){
                const d=usageDashboard({usageSnapshotDir:''},{days:Number(url.searchParams.get('days')||14),end:url.searchParams.get('end')||undefined});
                d.available=true;d.byTool.forEach(t=>{t.hasData=true;t.costCny=3;t.tokens=10;});return fulfill(route,d);
            }
            unhandled.push(key);return route.fulfill({json:{ok:false,error:'未预期的测试请求'}});
        });
        await page.goto(base+'/#/overview',{waitUntil:'domcontentloaded'});
        if(!fixturesOnly)await page.reload();
        await page.waitForFunction(()=>document.querySelector('#networkHeadline').textContent.includes('1 个网站'));
        await page.waitForFunction(()=>document.querySelector('#applicationProxyChecks').textContent.includes('上次失败原因：日常线路检测未通过'));
        assert.doesNotMatch(await page.locator('#applicationProxyResult').innerText(),/上次操作未完成/);
        delete f.access.integration.computer.lastError;
        const click=selector=>page.locator(selector).first().click();
        const confirm=async selector=>{await click(selector);await click('#confirmOk');await idle();};
        const cancel=async selector=>{await click(selector);await page.locator('#confirmDialog[open]').waitFor();await page.keyboard.press('Escape');await idle();};
        const jump=async (selector,tab)=>{
          await click(selector);
          await page.locator('[data-panel="'+tab+'"]:visible').waitFor();
          assert.equal(await page.locator('[data-panel]:visible').count(),1);
          assert.equal(new URL(page.url()).pathname,'/');
        };
        const switcher=page.locator('[data-do="power"]');
        await page.waitForFunction(()=>document.querySelector('#simpleHeadline').textContent==='系统代理未开启');
        Object.assign(f.access.integration.system,{enabled:true,server:'127.0.0.1:17998',managed:true});
        await page.evaluate(()=>loadAccess());
        assert.equal(await switcher.getAttribute('aria-checked'),'true');
        assert.equal(await page.locator('[data-do="tun"]').getAttribute('aria-checked'),'false');
        assert.match(await page.locator('#simpleHeadline').innerText(),/系统代理运行中/);
        await page.locator('#simpleApps').filter({hasText:'Chrome'}).waitFor();
    assert.equal(await page.locator('[data-do="power"]').count(),1);
    assert.equal(await page.locator('#dMini,#dReturn,#simpleHomeCard,[data-view],[data-tab],#railAdvanced,.traffic-lights,.window-controls,#btnToggleAdvancedHome').count(),0);
    assert.doesNotMatch(await page.locator('body').textContent(),/托盘预览|高级面板|返回旧版|演示告警/);
    for(const [width,height] of [[1920,1080],[1280,800]]){
      await page.setViewportSize({width,height});
      await shot('connected-'+width+'x'+height);
    }
        await switcher.click();await page.locator('#confirmDialog[open]').waitFor();await page.keyboard.press('Escape');
        await page.locator('[data-do="tun"]').click();await page.locator('#confirmDialog[open]').waitFor();await page.keyboard.press('Escape');
        await page.locator('#workspace:not([aria-busy="true"])').waitFor();
        assert.equal(writes.filter(w=>/^\/api\/(computer|access)\//.test(w.key)).length,0);
        Object.assign(f.access.integration.system,{enabled:false,managed:false});
        await page.evaluate(()=>loadAccess());
        await page.locator('[data-mode="global"]').click();
        await page.locator('#confirmDialog[open]').waitFor();await page.keyboard.press('Escape');
        await page.locator('#workspace:not([aria-busy="true"])').waitFor();
        assert.equal(writes.filter(w=>w.key==='/api/network/mode').length,0);
        await page.locator('#dCurrent').click();await page.locator('#dDrawer').waitFor();
        await page.keyboard.press('Escape');
    await page.locator('#dDrawer[open]').waitFor({state:'detached'});
    for(const choice of ['global','direct','rule']){
      await confirm('[data-mode="'+choice+'"]');
      assert.equal(await page.locator('[data-mode="'+choice+'"]').getAttribute('aria-pressed'),'true');
    }
    await click('[data-do="test"]');await idle();
    assert.match(await page.locator('#dDelay').innerText(),/ms/);
    await click('#dCurrent');await shot('drawer-1280x800');
    await cancel('[data-pick]');await click('#dDrawer [data-do="drawer"]');
    await click('#dCurrent');await confirm('[data-pick]');await click('#dCurrent');
    await confirm('[data-do="auto"]');
    await click('#dCurrent');await jump('#dDrawer [data-go="nodes"]','nodes');
    await jump('[data-panel="nodes"] [data-go="subs"]','subs');await visit('home');
    await jump('#dSub','subs');await visit('home');await jump('#dHealth','health');
    const savedPlans=structuredClone(f.network.subscriptions);
    const [active,disabled,backup]=f.network.subscriptions;
    active.lastError='private provider error';
    disabled.lastError='disabled';
    backup.quota={remaining:0};
    await visit('home');
    await page.evaluate(()=>loadNetwork());
    const alert=page.locator('#subscriptionAlert');
    assert.match(await alert.innerText(),/当前订阅「测试订阅 A」上次更新失败，另有 1 份订阅需关注/);
    await jump('#subscriptionAlert button','subs');
    assert.doesNotMatch(await page.locator('#subscriptionCards').innerText(),/private provider error/);
    assert.match(await page.locator('.plan-warning').first().innerText(),/检查订阅链接/);
    assert.equal(await page.locator('.plan-warning').count(),2);
    active.lastError=null;
    backup.quota={};
    await visit('home');
    await page.evaluate(()=>loadNetwork());
    assert.equal(await alert.isVisible(),false);
    f.network.subscriptions=savedPlans;
    await visit('health');
        assert.match(await page.locator('#simpleSites').innerText(),/网站拒绝请求/);
        await page.locator('[data-do="sites"]').click();
        await page.locator('#workspace:not([aria-busy="true"])').waitFor();
        assert.equal(writes.filter(w=>w.key.startsWith('/api/computer/')).length,0);
    await visit('diagnose');
        assert.match(await page.locator('#siteList').innerText(),/网站限制访问/);
    await visit('subs');
        assert.match(await page.locator('#subscriptionCards').innerText(),/剩余流量未提供/);
        assert.doesNotMatch(await page.locator('#subscriptionCards').innerText(),/无限|永不到期/);
        const nodePlan = page.locator('#subscriptionCards .plan-card').filter({hasText:'节点摘要订阅'});
        assert.match(await nodePlan.innerText(),/647 GB/);assert.match(await nodePlan.innerText(),/2026-12-05/);
        assert.match(await nodePlan.innerText(),/来自订阅节点名称/);
        assert.match(await nodePlan.innerText(),/已用 未提供/);assert.match(await nodePlan.innerText(),/总量 未提供/);
    await visit('home');
    await page.locator('[data-panel="home"] > details summary').click();
        f.network.subscriptions[0].inUse=false;f.network.subscriptions[2].inUse=true;
        await page.evaluate(()=>loadNetwork());assert.match(await page.locator('#networkQuickFacts').innerText(),/647 GB/);assert.match(await page.locator('#networkQuickFacts').innerText(),/2026-12-05/);
        f.network.subscriptions[0].inUse=true;f.network.subscriptions[2].inUse=false;await page.evaluate(()=>loadNetwork());
        await page.screenshot({path:path.join(output,'network-home-states.png'),fullPage:true});

    await visit('diagnose');
        await page.locator('[data-diagnose]').first().click();
        await page.locator('#btnDiagnose').click();await page.locator('#diagnoseResult .next-step').waitFor();
        assert.match(await page.locator('#diagnoseResult').innerText(),/没有观察到该网站的已有连接/);
        assert.match(await page.locator('#diagnoseResult').innerText(),/HTTP 403/);
        assert.match(await page.locator('#diagnoseResult').innerText(),/测试.*不代表你的浏览器/s);
        await page.screenshot({path:path.join(output,'network-diagnose.png'),fullPage:true});
        await page.locator('#diagnoseResult details').last().locator('summary').click();
        await page.locator('[data-site-route="direct"]').click();await page.locator('#confirmDialog[open]').waitFor();await page.keyboard.press('Escape');
        assert.equal(writes.filter(w=>w.key==='/api/network/site-route').length,0);
        await page.locator('[data-site-route="direct"]').click();await page.locator('#confirmOk').click();
        await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('已应用'));
        assert.equal(writes.filter(w=>w.key==='/api/network/site-route').length,1);

    await visit('nodes');await page.locator('#nodeRows .node-item').first().waitFor();
        const beforeSelect=writes.filter(w=>w.key==='/api/network/lines/select').length;
        await page.locator('#btnTestAll').click();await page.locator('#lineRecommendation:not([hidden])').waitFor();
        assert.equal(writes.filter(w=>w.key==='/api/network/lines/select').length,beforeSelect,'测试不能隐式切线');
        await confirm('#lineRecommendation button');
        await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('已切换'));
        assert.equal(writes.filter(w=>w.key==='/api/network/lines/select').length,beforeSelect+1);
        await page.locator('#lineScope').selectOption('claude');
        await page.selectOption('#lineRegion','JP');
        await page.selectOption('#lineSubscription','test-a');
        await page.locator('#nodeRows .node-item').filter({hasText:'日本测试线路'}).waitFor();
        assert.equal(await page.locator('#nodeRows .node-item').count(),1);
        await confirm('#btnLineAuto');
        await page.waitForFunction(()=>document.querySelector('#lineAutomation').textContent.includes('已开启'));
        assert.equal(writes.filter(w=>w.key==='/api/network/lines/select').at(-1).body.scope,'claude');
        await page.screenshot({path:path.join(output,'network-lines.png'),fullPage:true});

        await visit('subs');
        const subscriptionPlan = page.locator('#subscriptionCards .plan-card').filter({hasText:'节点摘要订阅'});
        assert.match(await subscriptionPlan.innerText(),/647 GB/);assert.match(await subscriptionPlan.innerText(),/2026-12-05/);assert.match(await subscriptionPlan.innerText(),/来自订阅节点名称/);
        await page.locator('#subUrl').fill('https://example.com/sub');
        await page.locator('#btnSubAdd').click();await page.locator('#subAddResult:not([hidden])').waitFor();
        assert.match(await page.locator('#subAddResult').innerText(),/尚未确认启用/);
        await click('[data-retry-activate]');await page.locator('#readyResult').waitFor({state:'attached'});
        nextActivation=true;await page.locator('#btnSubAdd').click();
        await page.waitForFunction(()=>document.querySelector('#subAddResult').textContent.includes('已启用'));
        assert.equal(await page.locator('#subUrl').inputValue(),'');
        await page.locator('[data-sub-remove]').first().click();await page.locator('#confirmDialog[open]').waitFor();await page.keyboard.press('Escape');
        assert.equal(writes.filter(w=>w.key==='/api/subs/remove').length,0);

        await visit('settings');await page.locator('#updatePolicies .update-row').first().waitFor();
        await page.locator('#btnCheckUpdates').click();await page.waitForFunction(()=>document.querySelector('#engineReleaseStatus').textContent.includes('v1.2.4'));
        assert.match(await page.locator('#engineReleaseStatus').innerText(),/不会自动下载安装/);
        await page.screenshot({path:path.join(output,'network-updates.png'),fullPage:true});

        await visit('access');await page.waitForFunction(()=>document.querySelector('#accessStatus').textContent.includes('Edge'));
        await page.locator('#btnAccessBrowser').click();await page.waitForFunction(()=>document.querySelector('#accessResult').textContent.includes('尚未打开'));
        browserFails=false;await page.locator('#btnAccessBrowser').click();await page.waitForFunction(()=>document.querySelector('#accessResult').textContent.includes('已打开'));
        assert.match(await page.locator('#sandboxState').innerText(),/Locked/);
        assert.match(await page.locator('#oauthOpenerState').innerText(),/已配置/);
        await page.locator('#clientTimezone').fill('America/New_York');await page.locator('#clientLang').fill('en_US.UTF-8');await page.locator('#clientTelemetry').check();
        await page.locator('#btnClientEnvSave').click();await page.waitForFunction(()=>clientEnvEditing===false);
        assert.deepEqual(f.access.sandbox.clientEnv,{timezone:'America/New_York',lang:'en_US.UTF-8',disableTelemetry:true});
        await page.locator('#btnBrowserFresh').click();await page.waitForTimeout(150);assert.equal(writes.filter(w=>w.key==='/api/access/browser').at(-1).body.fresh,true);
        const resets=()=>writes.filter(w=>w.key==='/api/access/browser'&&w.body.resetProfile).length;
        await page.locator('#btnBrowserReset').click();await page.locator('#confirmDialog[open]').waitFor();await page.keyboard.press('Escape');assert.equal(resets(),0);
        await page.locator('#btnBrowserReset').click();await page.locator('#confirmOk').click();await page.waitForTimeout(150);assert.equal(resets(),1);
        const authUrl='https://auth.example.com/authorize?state=ADP_TEST_PRIVATE&code_challenge=a%2Bb&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fcallback&scope=openid+email';
        await page.locator('#authOpenUrl').fill(authUrl);await page.locator('#btnOpenAuth').click();await page.waitForTimeout(150);
        assert.equal(writes.find(w=>w.key==='/api/access/open-auth').body.url,authUrl);assert.equal(await page.locator('#authOpenUrl').inputValue(),'');
        assert.equal(await page.evaluate(()=>JSON.stringify(localStorage).includes('ADP_TEST_PRIVATE')),false);
        await page.locator('#btnClaudeCheck').click();await page.waitForFunction(()=>document.querySelector('#claudeCheckResult').textContent.includes('未发送目标请求'));
        await page.locator('#btnCodexCheck').click();await page.waitForFunction(()=>document.querySelector('#codexCheckResult').textContent.includes('路线未确认'));
        assert.match(await page.locator('#codexCheckResult').innerText(),/未确认/);
        await page.locator('#btnCodexCheck').click();await page.waitForFunction(()=>document.querySelector('#codexCheckResult').textContent.includes('均已通过'));
    await visit('capture');
        await page.locator('#btnCaptureStart').click();await page.waitForFunction(()=>document.querySelector('#captureProgress').textContent.includes('监听中'));
        assert.equal(await page.locator('#btnCaptureStart').isDisabled(),true);
        await page.locator('#btnCaptureStop').click();await page.locator('.capture-choice').check();await page.locator('#btnCaptureApply').click();await page.locator('#confirmDialog[open]').waitFor();await page.keyboard.press('Escape');
        assert.equal(writes.filter(w=>w.key==='/api/access/capture/apply').length,0);
        await page.locator('#btnCaptureApply').click();await page.locator('#confirmOk').click();await page.waitForFunction(()=>document.querySelector('#captureApplyResult').textContent.includes('新增 1'));
        await page.locator('#btnMigrationAudit').click();await page.waitForFunction(()=>['只读检查','旧内核 · 运行中','旧登录项 · 未知','旧计划任务 · 2 项','仍转发到本机 17998'].every(s=>document.querySelector('#migrationResult').textContent.includes(s)));
    await visit('prefs');
    await page.locator('[data-panel="prefs"] details > summary').click();
        await page.locator('#btnSystemApply').click();await page.locator('#confirmDialog[open]').waitFor();await page.keyboard.press('Escape');assert.equal(writes.filter(w=>w.key==='/api/access/system/apply').length,0);
        await page.locator('#btnSystemApply').click();await page.locator('#confirmOk').click();await page.waitForFunction(()=>document.querySelector('#systemProxyState').textContent.includes('正在使用本软件'));
        await page.locator('#btnSystemRestore').click();await page.waitForFunction(()=>document.querySelector('#systemProxyResult').textContent.includes('未覆盖'));
        await page.locator('[data-do="startup"]').click();await page.locator('#confirmOk').click();await page.waitForFunction(()=>document.querySelector('#startupState').textContent.includes('已设置下次登录'));
    await idle();
        await page.screenshot({path:path.join(output,'network-access.png'),fullPage:true});

        await visit('home');await page.waitForFunction(()=>document.querySelector('#applicationProxyClients').textContent.includes('新旧代理连接并存'));
    const tun=page.locator('[data-do="tun"]');
    await tun.click();await page.locator('#confirmOk').click();await idle();
    assert.equal(await tun.getAttribute('aria-checked'),'true');
    assert.match(await page.locator('#simpleHeadline').innerText(),/全机接管/);
        assert.match(await page.locator('#applicationProxyChecks').textContent(),/虚拟网卡：LuoJie.*17998.*备份：可恢复/);
    await visit('access');
        await page.locator('.client-launch-card > details > summary').click();
        await page.locator('#btnQuickAntigravity').click();await page.waitForFunction(()=>document.querySelector('#launchNoticeTitle').textContent.includes('先完全退出'));
        await page.locator('#btnCodex').click();assert.doesNotMatch(await page.locator('#launchNoticeTitle').innerText(),/就绪/);
    await visit('home');
    await tun.click();await page.locator('#confirmOk').click();await idle();
    assert.equal(await tun.getAttribute('aria-checked'),'false');
    assert.doesNotMatch(await page.locator('#simpleHeadline').innerText(),/100%|0 欺诈分|整台电脑已生效/);
        await page.screenshot({path:path.join(output,'application-proxy.png'),fullPage:true});

        await visit('home');
    await confirm('[data-do="power"]');
    assert.equal(await switcher.getAttribute('aria-checked'),'true');
    await visit('health');await cancel('[data-do="recover"]');
    await visit('home');await confirm('[data-do="power"]');
    assert.equal(await switcher.getAttribute('aria-checked'),'false');
    await jump('#btnGoLines','nodes');
    await page.selectOption('#lineScope','claude');
    assert.equal(await page.inputValue('#lineRegion'),'JP');
    assert.equal(await page.inputValue('#lineSubscription'),'test-a');
    await confirm('#btnLineFollow');
    await page.locator('#nodeFilter').fill('美国');
    await confirm('#nodeRows [data-line]');
    await page.locator('#nodeFilter').fill('');
    await visit('home');await jump('#btnGoSubs','subs');
    await jump('[data-use-sub="test-a"]','nodes');
    await page.waitForFunction(()=>document.querySelector('#lineSubscription').value==='test-a');
    await click('#policyMore summary');
    await page.selectOption('#lineRegion','US');await page.check('#lineFallback');
    await page.check('#lineExclusions [value="JP"]');
    await page.fill('#lineMax','1');assert.equal(await page.locator('#btnLineAuto').isDisabled(),true);
    await page.fill('#lineMax','');await confirm('#btnLineAuto');
    await page.waitForFunction(()=>document.querySelector('#policyStatus').textContent.includes('已保存'));
    const rule=writes.filter(w=>w.key==='/api/network/lines/select').at(-1).body.policy;
    assert.deepEqual(rule,{subscriptionId:'test-a',region:'US',fallback:true,exclude:['JP'],maxMultiplier:null});
    await click('#policyMore summary');await visit('home');
    assert.equal(await page.inputValue('#lineSubscription'),'test-a');
    await page.selectOption('#lineMethod','manual');await page.selectOption('#pinnedNode','美国测试线路');
        await click('#policyMore summary');await page.check('#pinFailover');await click('#policyMore summary');
    await cancel('#btnLineAuto');
        assert.equal(await page.isChecked('#pinFailover'),true);
        await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/network/lines/select')),confirm('#btnLineAuto')]);
    await page.waitForFunction(()=>document.querySelector('#routeEditor').getAttribute('aria-busy')==='false');
        assert.equal(writes.filter(w=>w.key==='/api/network/lines/select').at(-1).body.policy.failover,true);
    await visit('subs');
    await click('#btnRefreshSubs');await page.locator('#subRefreshOut').filter({hasText:'已更新'}).waitFor();
    await click('#subscriptionCards summary');await click('[data-panel="subs"] details.card summary');
    await click('#btnVergeScan');await click('[data-import]');
    await page.locator('#subText').fill('fixture');await click('#btnSubText');
    await jump('#subAddResult [data-go="health"]','health');
    await visit('subs');await confirm('[data-sub-toggle][data-enabled="false"]');await confirm('[data-sub-remove]');
    await visit('health');
    await click('[data-do="dns"]');await idle();assert.match(await page.locator('#dDns').innerText(),/正常/);
    await confirm('[data-do="heal"]');await click('[data-do="copy"]');await idle();
    assert.equal(await page.evaluate(()=>window.testCopy),'测试脱敏报告');
    await click('#startupCheck summary');
    await jump('#simpleSites [data-url]','diagnose');await click('#btnHomeCheck');
    await click('.site-editor summary');
    await page.fill('#siteUrl','example.com');await page.fill('#siteName','<b>仅文本</b>');await click('#siteForm button');
    await page.locator('#siteManageList').filter({hasText:'<b>仅文本</b>'}).waitFor();
    await click('[data-site-remove="https://example.com/"]');
    await click('#btnDiagnose');await page.locator('#diagnoseResult .next-step').waitFor();
    await page.locator('#diagnoseResult details').last().locator('summary').click();
    await click('[data-refresh-from-diagnose]');
    for(const choice of ['proxy','auto'])await confirm('[data-site-route="'+choice+'"]');
    await jump('#diagnoseResult [data-go="nodes"]','nodes');await visit('diagnose');
    await jump('#diagnoseResult [data-go="access"]','access');
    await visit('health');await jump('#btnGoDiagnose','diagnose');
    await visit('logs');
    for(const kind of ['mihomo','watchdog']){
      await click('[data-log="'+kind+'"]');
      await page.locator('#logText').filter({hasText:'<b>仅文本</b>'}).waitFor();
      assert.equal(await page.locator('#logText b').count(),0);
    }
    await visit('prefs');
    await click('[data-do="port"]');await idle();
    assert.equal(await page.evaluate(()=>window.testCopy),'http://127.0.0.1:17998');
    await click('#btnSnippet');await page.locator('#snippet').filter({hasText:'test-command'}).waitFor();
    await click('#btnCopy');
    for(const kind of ['User','Git']){await confirm('#btn'+kind+'Apply');await click('#btn'+kind+'Restore');}
    await jump('[data-panel="prefs"] [data-go="home"]','home');
    await visit('access');
    for(const id of ['btnTerminal','btnCodex','btnQuickOpenClaude','btnQuickOpenChatGPT','btnQuickClaudeTerminal'])await click('#'+id);
    await click('.client-launch-card details details summary');
    await click('#btnRefreshAppProxy');await click('#btnQuickTestGemini');
    await page.locator('#launchNoticeTitle').filter({hasText:'本机中转已回应'}).waitFor();
    await click('#btnCloseLaunchNotice');
    await visit('settings');await click('[data-panel="settings"] summary');
    for(const id of ['btnApply','btnApplyDirect','btnApplyProxy'])await click('#'+id);
    await confirm('#btnStop');await visit('home');await jump('#dAlert button','health');await click('#btnReady');
    setupChecks=['environment','subscriptions','computer','residential','ai-check'].map(target=>({
      title:'检查',status:'warning',message:'需设置',action:{target,label:target}
    }));
    await click('#btnStartupCheck');await click('[data-setup-target="environment"]');
    await click('#btnStartupPrepare');await click('#startupHelp [value="close"]');
    for(const [target,tab] of [['subscriptions','subs'],['computer','home'],['residential','residential'],['ai-check','residential']]){
      await visit('health');await jump('[data-setup-target="'+target+'"]',tab);
    }
    setupChecks=[];
    await jump('[data-panel="residential"] [data-go="guard"]','guard');
    await visit('guard');await page.waitForFunction(()=>document.querySelector('#guardHeadline').textContent.includes('尚未启用'));
        await page.locator('#guardPid option[value="99123"]').waitFor({state:'attached'});
        await page.locator('#guardNode').selectOption('美国测试线路');await page.locator('#guardIp').fill('8.8.8.8');
        const guardWrites=writes.filter(w=>w.key==='/api/guard/config').length;
        await page.locator('#btnGuardSave').click();await page.locator('#confirmDialog button[value="cancel"]').click();assert.equal(writes.filter(w=>w.key==='/api/guard/config').length,guardWrites);
        await page.locator('#btnGuardSave').click();await page.locator('#confirmOk').click();await page.waitForFunction(()=>guardView?.enabled);
        assert.equal(await page.locator('#btnGuardResume').isDisabled(),true);
        for(let i=0;i<3;i++){await page.locator('#btnGuardCheck').click();await page.waitForFunction(n=>guardView.streak>=n,i+1);}
        assert.equal(await page.locator('#btnGuardResume').isDisabled(),false);
        assert.match(await page.locator('#guardHeadline').innerText(),/检测已通过，可恢复连接/);
        await page.locator('#btnGuardResume').click();await page.locator('#confirmOk').click();await page.waitForFunction(()=>guardView.allowed);assert.equal(await page.locator('#guardBanner').isVisible(),false);
        f.guard.latest.checks=[{tool:'gemini',label:'Gemini',status:null,ms:7000,ok:false,error:'TLS probe failed'}];f.guard.platformWarnings=f.guard.latest.checks;
        await page.evaluate(()=>pollGuard());assert.match(await page.locator('#guardHeadline').innerText(),/部分平台待排查/);assert.match(await page.locator('#guardPlatforms').innerText(),/Gemini.*平台检测异常/s);assert.equal(await page.locator('#btnAccessBrowser').isDisabled(),false);
        await page.evaluate(()=>{window.guardTestNotices=[];window.Notification=function(title){window.guardTestNotices.push(title);};Object.defineProperty(window.Notification,'permission',{value:'granted'});});
        f.guard.alerts=[{id:'quiet-diagnostic',reason:'already paused diagnostic',notify:false}];await page.evaluate(()=>pollGuard());assert.equal(await page.evaluate(()=>window.guardTestNotices.length),0);
        f.guard.alerts.push({id:'new-interruption',reason:'connection just paused',notify:true});await page.evaluate(()=>pollGuard());assert.equal(await page.evaluate(()=>window.guardTestNotices.length),1);
        f.guard.alerts=[];f.guard.platformWarnings=[];f.guard.latest.checks=[];await page.evaluate(()=>pollGuard());
        await click('#btnGuardAppsRefresh');await click('#btnGuardUseIp');
        await page.locator('#guardPid').selectOption('99123');await confirm('#btnGuardRegister');
        await click('[data-guard-remove]');await cancel('#btnGuardDisable');
        await page.evaluate(()=>{window.Notification.requestPermission=async()=>'denied';});
        await click('#btnGuardNotify');
        await page.locator('#btnGuardPause').click();await page.waitForFunction(()=>!guardView.allowed);assert.equal(await page.locator('#guardBanner').isVisible(),true);
        await page.evaluate(()=>scrollTo(0,0));await page.screenshot({path:path.join(output,'ai-guard-desktop.png'),fullPage:true});

    await visit('residential');
        if(!await page.locator('#residentialEditor').evaluate(el=>el.open))await page.locator('#residentialEditor > summary').click();
        await page.locator('#residentialServer').fill('gateway.example.com');await page.locator('#residentialPort').fill('12323');await page.locator('#residentialUsername').fill('test-account');await page.locator('#residentialPassword').fill('fixture-password');await page.locator('#residentialExpectedIp').fill('8.8.8.8');
        await page.locator('#residentialDialer').selectOption('美国测试线路');
        const beforeResidential=writes.filter(w=>w.key==='/api/residential/setup').length;
        await page.locator('#btnResidentialSave').click();await page.locator('#confirmDialog button[value="cancel"]').click();assert.equal(writes.filter(w=>w.key==='/api/residential/setup').length,beforeResidential);
        await page.locator('#btnResidentialSave').click();await page.locator('#confirmOk').click();await page.waitForFunction(()=>document.querySelector('#residentialSaveResult').textContent.includes('原设置保持不变'));
        residentialFails=false;await page.locator('#btnResidentialSave').click();await page.locator('#confirmOk').click();await page.waitForFunction(()=>document.querySelector('#residentialSaveResult').textContent.includes('已保存并应用'));
        assert.equal(await page.locator('#residentialPassword').inputValue(),'');assert.equal(writes.filter(w=>w.key==='/api/residential/setup').at(-1).body.scope,'ai');
        assert.match(await page.locator('#residentialHeadline').innerText(),/AI 连接已暂停/);assert.equal(await page.locator('#btnQuickOpenClaude').isDisabled(),true);
        f.guard.autoRecovery=true;f.guard.phase='recovering';await page.evaluate(()=>pollGuard());await page.waitForFunction(()=>document.querySelector('#residentialHeadline').textContent.includes('快检恢复中'));
        f.guard.autoRecovery=false;f.guard.allowed=true;f.guard.phase='protected';await page.evaluate(()=>pollGuard());await page.waitForFunction(()=>document.querySelector('#residentialHeadline').textContent.includes('已连通'));
        assert.equal(await page.locator('#btnQuickOpenClaude').isDisabled(),false);
        f.guard.failures=1;await page.evaluate(()=>pollGuard());await page.waitForFunction(()=>document.querySelector('#residentialHeadline').textContent.includes('快检重试'));
        assert.equal(await page.locator('#btnQuickOpenClaude').isDisabled(),false,'单次检测失败不把客户端入口当成已断开');f.guard.failures=0;
        if(!await page.locator('#btnHomePauseAI').isVisible())await click('[data-panel="residential"] details > summary');
        await click('#residentialEditor > summary');await click('#residentialEditor details summary');
        await click('#btnResidentialFrontRefresh');await cancel('#btnResidentialDisable');await click('#residentialEditor > summary');
        await click('#btnCheckResidential');
        await page.locator('#btnHomePauseAI').click();await page.waitForFunction(()=>document.querySelector('#residentialHeadline').textContent.includes('已暂停'));
    await shot('residential-desktop');
    await jump('#guardBanner button','guard');await click('[data-panel="guard"] summary');
    await visit('usage');await click('#btnUsageLatest');await click('#btnUsageRefresh');await click('[data-panel="usage"] summary');
    assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('button[id]')].map(b=>b.id).filter(id=>!window.testClicks.has(id))),[],'每个具名按钮均需实际点击');
    assert.equal(await page.locator('a:not([target="_blank"])').count(),0);
    assert.deepEqual(await page.evaluate(()=>[...document.styleSheets].map(s=>new URL(s.href).pathname)),['/style.css']);
    assert.equal(await page.evaluate(()=>document.querySelectorAll('[id]').length-new Set([...document.querySelectorAll('[id]')].map(e=>e.id)).size),0);
    assert.deepEqual(unhandled,[]);
    assert.deepEqual(errors,[]);
    for(const [width,height] of [[1920,1080],[1280,800],[768,900],[390,900]]){
      await page.setViewportSize({width,height});
      for(const tab of Object.values(areas).flat()){
        await visit(tab);
                if(tab==='usage')await page.locator('#usageContent[aria-busy="false"]').waitFor();
        const layout=await page.evaluate(()=>{
          const main=document.querySelector('#workspaceMain'),sidebar=document.querySelector('#primary').closest('aside');
          return {width:sidebar.offsetWidth,height:sidebar.offsetHeight,overflow:Math.max(main.scrollWidth-main.clientWidth,document.documentElement.scrollWidth-innerWidth)};
        });
        assert.ok(layout.overflow<=1,tab+' '+width+'px 溢出 '+layout.overflow);
        if(width>=1280){
          assert.equal(layout.width,220);assert.equal(layout.height,height);
          await shot(tab+'-'+width+'x'+height);
        }
      }
    }
    await visit('usage');await page.locator('#usageSummary strong').first().waitFor();
        for(const days of [7,30,14]){await page.locator(`[data-days="${days}"]`).click();await page.waitForFunction(days=>document.querySelector('#usageRange').textContent.includes(`/${days} 天`),days);}
        await page.locator('#usageMetric').selectOption('costCny');assert.match(await page.locator('#usageBreakdown').innerText(),/¥/);
        await page.route('**/api/usage/dashboard?*',route=>route.fulfill({json:{ok:true,data:usageDashboard({usageSnapshotDir:''})}}));
        await page.locator('#btnUsageRefresh').click();await page.waitForFunction(()=>document.querySelector('#tokenChart').textContent.includes('暂无用量记录'));
        await page.unroute('**/api/usage/dashboard?*');
        await page.route('**/api/usage/dashboard?*',route=>route.fulfill({json:{ok:false,error:'测试读取失败'}}));
        await page.locator('#btnUsageRefresh').click();await page.locator('#usageError:not([hidden])').waitFor();assert.equal(await page.locator('#usageContent').isVisible(),false);
        await page.unroute('**/api/usage/dashboard?*');await page.locator('#btnUsageRefresh').click();await page.locator('#usageContent:not([hidden])[aria-busy="false"]').waitFor();
        for(const [legacy,route] of [['home','overview'],['access','prefs/access'],['settings','prefs/settings'],['tools','health/diagnose'],['inject','prefs'],['unknown','overview']]){
          await page.goto(base+'/#/'+legacy);await page.waitForURL(base+'/#/'+route);
          assert.equal(await page.locator('[data-panel]:visible').count(),1);
        }
        await page.goto('about:blank');
        await page.goto(base+'/#pair='+'a'.repeat(64)+'&page=subs');
        await page.waitForURL(base+'/#/nodes/subs');
        await page.locator('[data-panel="subs"]:visible').waitFor();
        assert.equal(await page.evaluate(()=>sessionStorage.getItem('panelSession')),'fixture');
        await visit('nodes');await visit('subs');
        await page.goBack();await page.locator('[data-panel="nodes"]:visible').waitFor();
        await page.goForward();await page.locator('[data-panel="subs"]:visible').waitFor();
        f.network.preview=true;await page.goto(base+'/#/access');await page.reload();await page.waitForFunction(()=>state.network?.preview===true);
        for(const selector of ['#btnCodex','#btnAccessBrowser','#btnSystemApply','[data-do="startup"]','#btnCaptureStart','#btnGuardSave','#btnGuardResume','[data-do="tun"]','#btnQuickAntigravity','#btnCheckResidential','#btnResidentialSave','#btnHomePauseAI','#btnBrowserFresh','#btnBrowserReset','#btnClientEnvSave','#btnOpenAuth','#btnClaudeCheck'])assert.equal(await page.locator(selector).isDisabled(),true);
        assert.equal(await page.locator('#btnMigrationAudit').isDisabled(),false);
        const blocked=await page.request.post(base+'/api/access/system/apply',{headers:{'X-ADP':'1'},data:{}});assert.equal((await blocked.json()).ok,false,'只读服务必须在服务端拒绝写入');
        await page.goto(base+'/brand/preview.html');assert.equal(await page.locator('yw-logo svg').count(),120);
        assert.deepEqual(errors,[]);assert.deepEqual(unhandled,[]);
        assert.deepEqual(external,[],'离线 UI 测试不得请求外部资源');
    console.log('UI 通过，四个一级导航、13 个子视图、抽屉与确认弹窗、网站排障、订阅、选线、接管、保护、用量和只读拦截。1920、1280、768、390px 无横向溢出。');
    }catch(error){if(errors.length||unhandled.length)console.error(errors,unhandled);throw error;}
    finally{if(browser)await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
