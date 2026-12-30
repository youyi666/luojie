'use strict';
// Read-only screenshots of the running panel. Redaction only touches the
// capture browser DOM; no settings, selections, apps or guard state are changed.
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { PATHS, DEFAULTS, readJson } = require('../src/settings.cjs');

const setting = readJson(PATHS.settings, {});
const day = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit' }).format(new Date());
const base = new URL(process.env.ADP_CAPTURE_URL || `http://127.0.0.1:${setting.uiPort || DEFAULTS.uiPort}`);
if (base.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(base.hostname)) throw new Error('截图仅支持本机面板 HTTP 地址');
const out = path.join(PATHS.root, 'docs', 'screenshots', day);
const sizes = [{id:'desktop',name:'桌面',width:1440,height:1000},{id:'tablet',name:'平板',width:768,height:1024},{id:'mobile',name:'手机',width:390,height:844}];
const tabs = [['home','网络首页'],['access','应用接入'],['guard','AI 出口守护'],['diagnose','网站排障'],['nodes','线路'],['subs','我的订阅'],['settings','更新与设置'],['usage','AI 用量']];
const ready = { home:()=>state.network && integrationState && residentialFormLoaded && !state.checking,
    access:()=>integrationState && !document.querySelector('#accessStatus').textContent.includes('正在读取'),
    guard:()=>guardFormLoaded, diagnose:()=>state.network,
    nodes:()=>state.lines, subs:()=>state.network,
    settings:()=>!document.querySelector('#versionInfo').textContent.includes('正在读取') && document.querySelector('#updatePolicies').children.length>0,
    usage:()=>document.querySelector('#usageContent').getAttribute('aria-busy')==='false' };
const readPosts = new Set(['/api/network/sites/check','/api/network/diagnose','/api/network/lines/test']);
function playwright() {
    const locations = [process.env.PW_DIR, 'playwright', path.join(process.env.USERPROFILE || '', '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright')].filter(Boolean);
    for (const location of locations) { try { return require(location); } catch {} }
    throw new Error('需要 Playwright；安装到测试环境或用 PW_DIR 指向模块目录');
}
function getJson(route) {
    return new Promise((resolve,reject)=>{
        const req=http.get(new URL(route,base),{agent:false,timeout:10000},res=>{
            let text='';res.on('data',v=>text+=v);res.on('end',()=>{try{const value=JSON.parse(text);if(!value.ok)throw new Error('面板接口未就绪');resolve(value.data);}catch(error){reject(error);}});
        });req.on('timeout',()=>req.destroy(new Error('面板超时')));req.on('error',reject);
    });
}
function privateValues() {
    const values = [setting.secret,setting.residential?.expectedIp,setting.aiGuard?.expectedIp];
    for (const proxy of setting.customProxies || []) values.push(proxy.server,proxy.username,proxy.password);
    const subscriptions=readJson(PATHS.subscriptions,[]);
    for (const item of Array.isArray(subscriptions)?subscriptions:[]) if (item.url) {
        values.push(item.url);
        try { for (const value of new URL(item.url).searchParams.values()) if(value.length>=6)values.push(value); } catch {}
    }
    return [...new Set(values.filter(v=>typeof v==='string'&&v.length>=4&&!['localhost','127.0.0.1'].includes(v)))].sort((a,b)=>b.length-a.length);
}
const html = s => String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function redact(page, values) {
    await page.evaluate(list=>{
        const clean = raw => {
            let text=String(raw);
            for(const value of list)text=text.split(value).join('已脱敏');
            return text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g,ip=>{
                const [a,b]=ip.split('.').map(Number);
                return a===127||a===10||(a===192&&b===168)||(a===172&&b>=16&&b<=31)||(a===100&&b>=64&&b<=127)||a===0 ? ip : '公网 IP（已脱敏）';
            });
        };
        const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
        let node;while((node=walker.nextNode()))if(!['SCRIPT','STYLE','NOSCRIPT'].includes(node.parentElement?.tagName)){const next=clean(node.nodeValue);if(next!==node.nodeValue)node.nodeValue=next;}
        for(const input of document.querySelectorAll('input,textarea')){
            if(input.type==='password')input.value='';
            else if(!['checkbox','radio','number','date'].includes(input.type))input.value=clean(input.value);
            if(input.placeholder)input.placeholder=clean(input.placeholder);
        }
    }, values);
    const exposed=await page.evaluate(()=>document.body.innerText+'\n'+[...document.querySelectorAll('input,textarea')].map(e=>e.value).join('\n'));
    assert.ok(!values.some(value=>exposed.includes(value)),'截图页面仍含私密字段，已停止保存');
}
async function main() {
    const instance=await getJson('/api/instance');
    fs.mkdirSync(out,{recursive:true});
    const {chromium}=playwright(),browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL||'msedge',headless:true});
    const captures=[],errors=[],blockedWrites=[],values=privateValues();
    try {
        const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1,locale:'zh-CN',timezoneId:'Asia/Shanghai',reducedMotion:'reduce'});
        // Suppress periodic refresh in this read-only capture context. Initial
        // loaders and explicit read-only probes still run normally.
        await context.addInitScript(()=>{window.setInterval=()=>0;});
        await context.route('**/api/**',async route=>{
            const req=route.request(),url=new URL(req.url());
            if(req.method()!=='GET'&&!readPosts.has(url.pathname)){
                blockedWrites.push(`${req.method()} ${url.pathname}`);
                return route.fulfill({status:403,json:{ok:false,error:'截图模式禁止配置写入'}});
            }
            if (url.origin !== base.origin) return route.abort();
        return route.continue({headers:{...req.headers(), ...require('../src/panel-auth.cjs').header(base.port)}});
        });
        async function capture(page,tab,label,variant='default',variantName='默认视图') {
            for(const size of sizes) {
                await page.setViewportSize({width:size.width,height:size.height});
                await page.evaluate(()=>scrollTo(0,0));
                await redact(page,values);
                await page.evaluate(()=>document.fonts.ready);
                const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);
                assert.equal(overflow,false,`${tab}/${variant}/${size.id} 存在横向溢出`);
                const relative=`${size.id}/${String(tabs.findIndex(t=>t[0]===tab)+1).padStart(2,'0')}-${tab}-${variant}.png`;
                const target=path.join(out,relative);fs.mkdirSync(path.dirname(target),{recursive:true});
                const buffer=await page.screenshot({path:target,fullPage:true,animations:'disabled'});
                captures.push({tab,label,variant,variantName,device:size.id,deviceName:size.name,viewportWidth:size.width,width:buffer.readUInt32BE(16),height:buffer.readUInt32BE(20),file:relative});
            }
        }
        for(const [tab,label] of tabs) {
            const page=await context.newPage();page.on('pageerror',error=>errors.push({tab,error:error.message}));
            // Enter through the homepage and use the actual navigation so the
            // shared Windows integration status has finished loading as well.
            await page.goto(`${base.origin}/#/home`,{waitUntil:'domcontentloaded'});
            await page.waitForFunction(ready.home,{},{timeout:90000});
            await page.waitForLoadState('networkidle',{timeout:90000});
            if(tab!=='home')await page.locator(`#tabs [data-tab="${tab}"]`).click();
            await page.waitForFunction(ready[tab],{},{timeout:90000});
            await page.waitForLoadState('networkidle',{timeout:90000});
            assert.equal(await page.locator('#pageError').isVisible(),false,`${label}加载失败`);
            await capture(page,tab,label);
            const detailCount=await page.locator(`#tab-${tab} details`).count();
            if(detailCount) {
                await page.locator(`#tab-${tab} details`).evaluateAll(list=>list.forEach(d=>{d.open=true;}));
                await capture(page,tab,label,'expanded','全部详情展开');
            }
            if(tab==='diagnose') {
                await page.locator('#diagnoseUrl').fill('https://www.google.com/');
                await page.locator('#btnDiagnose').click();
                await page.locator('#diagnoseResult .next-step').waitFor({timeout:90000});
                await page.locator('#tab-diagnose details').evaluateAll(list=>list.forEach(d=>{d.open=true;}));
                await capture(page,tab,label,'result','真实只读排障结果');
            }
            if(tab==='usage') for(const days of [7,30]) {
                await page.locator(`[data-days="${days}"]`).click();
                await page.waitForFunction(days=>dashboard?.days===days&&document.querySelector('#usageContent').getAttribute('aria-busy')==='false',days);
                await capture(page,tab,label,`${days}-days`,`${days} 天统计与详情`);
            }
            console.log(`${label}：已保存桌面 / 平板 / 手机完整截图${detailCount?'及展开视图':''}`);
            await page.close();
        }
        const brand=await context.newPage();await brand.goto(`${base.origin}/brand/preview.html`);await brand.locator('yw-logo svg').first().waitFor();await brand.setViewportSize({width:1440,height:1000});
        const brandFile='desktop/09-brand-preview.png',buffer=await brand.screenshot({path:path.join(out,brandFile),fullPage:true,animations:'disabled'});
        captures.push({tab:'brand',label:'品牌组件预览（辅助页）',variant:'preview',variantName:'组件预览',device:'desktop',deviceName:'桌面',viewportWidth:1440,width:buffer.readUInt32BE(16),height:buffer.readUInt32BE(20),file:brandFile});
        await brand.close();await context.close();
        assert.deepEqual(errors,[],'前端脚本运行错误');assert.deepEqual(blockedWrites,[],'截图流程触发了非只读操作');
    } finally { await browser.close(); }
    const manifest={date:day,timezone:'Asia/Shanghai',capturedAt:new Date().toISOString(),source:base.origin,appVersion:instance.version,buildId:instance.buildId,live:true,redacted:true,blockedWriteRequests:blockedWrites,pageErrors:errors,sizes,count:captures.length,captures};
    fs.writeFileSync(path.join(out,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
    const table=tabs.map(([id,label])=>{
        const images=captures.filter(c=>c.tab===id&&c.variant==='default');
        return `| ${label} | ${sizes.map(s=>{const c=images.find(c=>c.device===s.id);return `[${s.width}px](${c.file})`;}).join(' | ')} |`;
    }).join('\n');
    const extra=captures.filter(c=>c.variant!=='default').map(c=>`| ${c.label} · ${c.variantName} | ${c.deviceName} | [${c.width} × ${c.height}](${c.file}) |`).join('\n');
    fs.writeFileSync(path.join(out,'README.md'),`# 前端全页面截图 · ${day}\n\n来自正在运行的正式面板（v${manifest.appVersion}），共 **${captures.length} 张完整 PNG**。覆盖 8 个主页面的桌面、平板与手机视图，另含详情展开、真实网站排障结果、7/30 天用量及品牌辅助页。\n\n[打开截图画廊](index.html) · [机器可读清单](manifest.json) · [项目说明](../../../README.md) · [架构拓扑](../../ARCHITECTURE.md)\n\n采集时区 Asia/Shanghai；时间 ${manifest.capturedAt}（UTC）。截图反映采集时各页面的真实状态，可能包含检测重试、未知或限制响应；没有用测试数据替换真实结果。账号、密码和住宅/公网 IP 已在截图浏览器的 DOM 中脱敏，未改本机配置。\n\n## 主页面\n\n| 页面 | 桌面 | 平板 | 手机 |\n| --- | --- | --- | --- |\n${table}\n\n## 展开与辅助视图\n\n| 页面与状态 | 设备 | 完整截图 |\n| --- | --- | --- |\n${extra}\n\n## 采集说明\n\n- 尺寸：1440 × 1000、768 × 1024、390 × 844；PNG 为整页长截图，实际高度见链接或 manifest。\n- 页面 CSS 与脚本均来自正式面板；仅停止截图浏览器自己的周期刷新，以避免截屏中途数据变化。\n- 仅读取状态、展开详情、切换用量周期，以及发送无账号的网站连通性探测；不改订阅、线路、系统代理或守护，不启动/结束客户端。\n- 页面加载错误 0，横向溢出 0，非只读请求 0。截图采集不等于账号对话或故障恢复验收。\n- 可在项目根目录运行 \`npm run screenshots\` 重新采集；需要面板、Playwright 与浏览器。可用 \`ADP_CAPTURE_URL\` / \`PW_DIR\` / \`BROWSER_CHANNEL\` 指定环境。\n`);
    const cards=captures.map(c=>`<a class="shot" data-device="${c.device}" href="${html(c.file)}" target="_blank"><div class="photo"><img src="${html(c.file)}" loading="lazy" alt="${html(c.label+' '+c.variantName+' '+c.deviceName)}"></div><div class="info"><strong>${html(c.label)}</strong><span>${html(c.variantName)} · ${c.deviceName}</span><small>${c.width} × ${c.height} · 点击查看原图</small></div></a>`).join('');
    fs.writeFileSync(path.join(out,'index.html'),`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>络阶 · 全页面截图 ${day}</title><style>body{margin:0;background:#121311;color:#e8e5d9;font:15px/1.6 system-ui,sans-serif}main{max-width:1440px;margin:auto;padding:32px}h1{margin-bottom:6px}p{color:#b9b8ae}nav{display:flex;gap:12px;flex-wrap:wrap;margin:24px 0}button{padding:10px 20px;border:1px solid #59513b;border-radius:9px;background:#24241f;color:inherit;cursor:pointer}button.on{background:#e2bd75;color:#1a1710}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:20px}.shot{border:1px solid #37382e;border-radius:12px;overflow:hidden;color:inherit;text-decoration:none;background:#1d1e19}.shot[hidden]{display:none}.photo{height:260px;overflow:hidden;background:#090a08}.photo img{width:100%;display:block}.info{padding:16px}.info span,.info small{display:block;color:#b9b8ae}a{color:#e2bd75}footer{margin-top:32px}</style><main><h1>络阶 · 前端全部页面</h1><p>${day} · 正式面板 v${html(instance.version)} · ${captures.length} 张完整截图 · 账号与公网 IP 已脱敏</p><nav><button data-filter="desktop" class="on">桌面 1440px</button><button data-filter="tablet">平板 768px</button><button data-filter="mobile">手机 390px</button><button data-filter="all">全部截图</button></nav><section class="grid">${cards}</section><footer><a href="README.md">截图目录与采集说明</a> · <a href="manifest.json">完整清单</a></footer></main><script>function filter(value){document.querySelectorAll('.shot').forEach(c=>c.hidden=value!=='all'&&c.dataset.device!==value);document.querySelectorAll('button').forEach(b=>b.classList.toggle('on',b.dataset.filter===value));}document.querySelectorAll('button').forEach(b=>b.onclick=()=>filter(b.dataset.filter));filter('desktop');</script></html>`);
    console.log(`完成：${captures.length} 张，目录 ${out}`);
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
