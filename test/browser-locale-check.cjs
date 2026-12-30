'use strict';
// Real Edge profile + local fake HTTP proxy. No account or internet requests.
const fs=require('fs'),os=require('os'),path=require('path'),http=require('http'),assert=require('node:assert/strict');
const {DEFAULTS,writeJson}=require('../src/settings.cjs');
const {browserPlan}=require('../src/access.cjs');
const {initializePreferences}=require('../src/browser-sandbox.cjs');
async function main(){
    const {chromium}=require(process.env.PW_DIR||'playwright');
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'adp-real-locale-'));let context;
    let observed;
    const sockets=new Set();
    const server=http.createServer((req,res)=>{
        if(req.url==='http://adp-locale.test/probe')observed=req.headers['accept-language'];
        res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><html lang="en"><title>Local language check</title><body>Local language check</body></html>');
    });
    server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));s.on('error',error=>{if(error.code!=='ECONNRESET')throw error;});});
    server.on('connect',(_req,s)=>s.end('HTTP/1.1 502 No external access\r\nConnection: close\r\n\r\n'));
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    try{
        const settings={...DEFAULTS,clientEnv:{lang:'en_US.UTF-8'},aiGuard:{enabled:true,port:server.address().port}};
        const plan=browserPlan(settings,{urls:['https://example.com/']},{dataDir});
        const preferences=path.join(plan.profile,'Default','Preferences');writeJson(preferences,{intl:{accept_languages:'ja,zh-CN,en,en-GB,en-US',selected_languages:'ja,zh-CN,en,en-GB,en-US'}});initializePreferences(plan);
        assert.equal(JSON.parse(fs.readFileSync(preferences,'utf8')).intl.accept_languages,'en-US,en');
        assert.equal(JSON.parse(fs.readFileSync(preferences,'utf8')).intl.selected_languages,'en-US,en');
        context=await chromium.launchPersistentContext(plan.profile,{executablePath:plan.file,headless:true,args:plan.args.filter(a=>a.startsWith('--')&&!a.startsWith('--user-data-dir='))});
        const page=await context.newPage();await page.goto('http://adp-locale.test/probe',{waitUntil:'domcontentloaded',timeout:15000});
        const language=await page.evaluate(()=>({language:navigator.language,languages:[...navigator.languages]}));
        assert.equal(language.language,'en-US');assert.deepEqual(language.languages,['en-US','en']);assert.match(observed,/^en-US,en(?:;q=0\.9)?$/);
        console.log(JSON.stringify({passed:true,acceptLanguage:observed,...language,externalRequestsForwarded:0}));
    }finally{
        if(context)await context.close();for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));fs.rmSync(dataDir,{recursive:true,force:true});
    }
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={main};
