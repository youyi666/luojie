'use strict';
const fs=require('fs');const path=require('path');const assert=require('node:assert/strict');
const port=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../data/state/development-ui.json'),'utf8')).port;
const base=`http://127.0.0.1:${port}`;
async function main(){
    const instance=await(await fetch(base+'/api/instance')).json();assert.equal(instance.data.version,require('../package.json').version);
    const guard=await(await fetch(base+'/api/guard')).json();assert.equal(guard.ok,true);assert.equal(guard.data.allowed,false);assert.equal(guard.data.enabled,false,'真机只读验收要求尚未启用保护，以免碰到用户的活动配置');
    const rejected=await fetch(base+'/api/guard/pause',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});assert.equal(rejected.status,403);
    const {chromium}=require(process.env.PW_DIR||'playwright');const browser=await chromium.launch({channel:'msedge',headless:true});
    try{
        const page=await browser.newPage({viewport:{width:1440,height:1050}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
        await page.goto(base+'/#/guard');await page.waitForFunction(()=>document.querySelector('#guardHeadline').textContent.includes('尚未启用'));
        assert.equal(await page.locator('#btnGuardResume').isDisabled(),true);assert.match(await page.locator('#guardFacts').innerText(),/未验证/);
        await page.evaluate(()=>scrollTo(0,0));await page.screenshot({path:path.resolve(__dirname,'../data/ui-preview/ai-guard-live-desktop.png'),fullPage:true});
        await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await page.evaluate(()=>scrollTo(0,0));await page.screenshot({path:path.resolve(__dirname,'../data/ui-preview/ai-guard-live-mobile.png'),fullPage:true});
        assert.deepEqual(errors,[]);console.log(`PASS: ${instance.data.version} live guard API, write-header rejection, disabled/unverified states, desktop/mobile UI; no user network or process changes`);
    }finally{await browser.close();}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
