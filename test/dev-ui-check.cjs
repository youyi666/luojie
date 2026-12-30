'use strict';
// Checks a running isolated panel without applying settings, launching apps, or sending model requests.
const assert=require('node:assert/strict');
const http=require('http');
const path=require('path');
const fs=require('fs');
async function main(){
    const target=new URL(process.env.ADP_DEV_URL||'http://127.0.0.1:0');
    assert.equal(target.hostname,'127.0.0.1');assert.notEqual(target.port,'0','设置 ADP_DEV_URL 为 npm run dev 输出的地址');
    const base=target.origin;
    const auth=require('../src/panel-auth.cjs');
    const instance=await(await fetch(base+'/api/instance')).json();assert.equal(instance.data.version,require('../package.json').version);
    const overview=await(await fetch(base+'/api/network/overview',{headers:auth.header(target.port),redirect:'error'})).json();assert.equal(overview.data.development,true);
    const denied=await fetch(base+'/api/access/browser',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});assert.equal(denied.status,403);
    const rebinding=await new Promise((resolve,reject)=>{http.get(base+'/api/instance',{headers:{Host:'untrusted.invalid'}},r=>{r.resume();resolve(r.statusCode);}).on('error',reject);});assert.equal(rebinding,403);
    const {chromium}=require(process.env.PW_DIR||'playwright');const browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL||'msedge',headless:true});
    try{
        const page=await browser.newPage({viewport:{width:1440,height:1050}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
        await page.goto(await auth.panelUrl(target.port));await page.waitForFunction(()=>!!sessionStorage.panelSession);await page.goto(base+'/#/access');await page.waitForFunction(()=>!document.querySelector('#accessStatus').textContent.includes('正在读取'));
        await page.locator('#developmentNotice:not([hidden])').waitFor();assert.equal(await page.locator('#btnAccessBrowser').isDisabled(),false);
        await page.locator('#btnMigrationAudit').click();await page.waitForFunction(()=>document.querySelector('#migrationResult').textContent.includes('本次仅检查'));
        const dir=path.resolve(__dirname,'../data/ui-preview');fs.mkdirSync(dir,{recursive:true});
        await page.evaluate(()=>scrollTo(0,0));
        await page.screenshot({path:path.join(dir,'access-live-desktop.png'),fullPage:true});
        await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
        await page.evaluate(()=>scrollTo(0,0));
        await page.screenshot({path:path.join(dir,'access-live-mobile.png'),fullPage:true});assert.deepEqual(errors,[]);
        console.log('真实开发面板通过：v0.2 身份、独立端口、Host/X-ADP 防护、系统与登录启动只读状态、迁移检查、桌面与手机布局。未执行设置写入或应用启动。');
    }finally{await browser.close();}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
