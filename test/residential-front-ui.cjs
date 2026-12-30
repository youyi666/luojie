'use strict';
// Isolated real-browser check of the residential editor. No production API or
// internet requests; external browser requests are explicitly aborted.
const fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
async function main(){
    const {chromium}=require(process.env.PW_DIR||'playwright-core');
    const browser=await chromium.launch({executablePath:process.env.BROWSER_EXE||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
    try{
        const page=await browser.newPage({viewport:{width:1100,height:1000}});
        await page.route('**/*',route=>route.abort());
        const html=fs.readFileSync(path.join(root,'ui/index.html'),'utf8').replace(/<script src="[^"]+"><\/script>/g,'');
        await page.setContent(html);
        await page.addStyleTag({content:fs.readFileSync(path.join(root,'ui/shared/theme.css'),'utf8')});
        await page.addStyleTag({content:fs.readFileSync(path.join(root,'ui/style.css'),'utf8')});
        await page.evaluate(()=>{
            window.$=s=>document.querySelector(s);
            window.esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
            window.fixture={enabled:true,scope:'ai',server:'gateway.example.com',port:12323,username:'fixture',hasPassword:true,expectedIp:'8.8.8.8',dialerProxy:'PROJECT_US_AUTO',frontPinned:false,frontWarning:'旧自动前置需更换',frontCandidates:['US-fixed <node>','US-other'],policy:{intervalSec:30,maxLatencyMs:10000,maxJitterMs:5000,autoResume:true}};
            window.writes=[];window.lastError=null;
            window.api=async(name,body)=>{
                if(name==='residential')return window.fixture;
                if(name==='residential/setup'){
                    window.writes.push(body);window.fixture={...window.fixture,dialerProxy:body.dialerProxy,frontPinned:true,frontWarning:null};
                    return{message:'已保存并应用'};
                }
                throw new Error('Unexpected API: '+name);
            };
            window.bind=(selector,handler)=>$(selector).addEventListener('click',()=>Promise.resolve(handler()).catch(e=>window.lastError=e.message));
            window.bindForm=(selector,_button,handler)=>$(selector).addEventListener('submit',event=>{event.preventDefault();Promise.resolve(handler()).catch(e=>window.lastError=e.message);});
            window.confirmAction=async()=>true;window.toast=()=>{};window.loadAccess=window.loadNetwork=async()=>{};
        });
        await page.addScriptTag({content:fs.readFileSync(path.join(root,'ui/residential.js'),'utf8')});
        await page.evaluate(async()=>{
            await loadResidential();
            for(let el=$('#residentialEditor');el;el=el.parentElement)if(el.tagName==='DETAILS')el.open=true;
        });
        assert.equal(await page.locator('#residentialDialer option[value="PROJECT_US_AUTO"]').evaluate(el=>el.disabled),true);
        assert.match(await page.locator('#residentialFrontHint').innerText(),/旧自动前置/);
        await page.locator('#btnResidentialSave').click();
        assert.equal(await page.evaluate(()=>writes.length),0,'legacy auto choice cannot submit');
        await page.evaluate(()=>{lastError=null;});
        await page.locator('#residentialDialer').selectOption('US-fixed <node>');
        await page.locator('#btnResidentialSave').click();
        await page.waitForFunction(()=>writes.length===1);
        assert.equal(await page.evaluate(()=>writes[0].dialerProxy),'US-fixed <node>');
        assert.equal(await page.evaluate(()=>lastError),null);
        assert.equal(await page.locator('#residentialPassword').inputValue(),'');
        await page.evaluate(async()=>{fixture.frontCandidates=[];await loadResidential();await $('#btnResidentialFrontRefresh').click();});
        await page.waitForFunction(()=>document.querySelector('#residentialFrontHint').textContent.includes('没有可选'));
        assert.equal(await page.evaluate(()=>writes.length),1,'refresh must not save or change network');
        await page.evaluate(async()=>{fixture.frontCandidates=['US-fixed <node>','US-other'];await $('#btnResidentialFrontRefresh').click();$('#residentialEditor').open=true;});
        const output=path.join(root,'data','front-ui');fs.mkdirSync(output,{recursive:true});
        await page.addStyleTag({content:'.top{position:static!important}'});
        await page.locator('#residentialEditor').screenshot({path:path.join(output,'desktop.png')});
        await page.setViewportSize({width:390,height:1000});
        await page.locator('#residentialEditor').screenshot({path:path.join(output,'mobile.png')});
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'390px layout must not overflow');
        await page.evaluate(()=>{window.applyPreviewState=()=>{};window.dateText=value=>value;});
        await page.addScriptTag({content:fs.readFileSync(path.join(root,'ui/guard.js'),'utf8')});
        await page.evaluate(()=>renderGuard({enabled:true,active:true,allowed:false,autoRecovery:false,streak:3,
            reason:'等待确认',latest:{ip:'8.8.8.8',sources:['amazon','cloudflare'],sourceWarnings:[{source:'ipify',status:403}],checks:[]},
            config:{expectedIp:'8.8.8.8',node:'fixed',autoResume:false},alerts:[],managed:[],proxy:'http://127.0.0.1:19100',scope:'fixture'}));
        assert.match(await page.locator('#guardPlatforms').textContent(),/amazon、cloudflare/);
        assert.match(await page.locator('#guardPlatforms').textContent(),/ipify.*403/);
        assert.match(await page.locator('#guardHeadline').textContent(),/等待确认/,'source fallback must not imply permission');
        console.log('PASS: real browser rejects legacy automatic selection, submits exact fixed node, safely refreshes, and fits 390px. No external requests.');
    }finally{await browser.close();}
}
main().catch(error=>{console.error(error.stack);process.exitCode=1;});
