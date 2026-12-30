'use strict';
// Account-free acceptance: no sign-up, login, challenge solving, cookies or
// credentials are submitted or exported. Only hostnames/status/routes are kept.
const fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
const {execFile}=require('child_process');
const {PATHS,loadSettings,loadTools,writeJson}=require('../src/settings.cjs');
const {controller}=require('../src/net.cjs');
const yaml=require('js-yaml');
const logFile=path.join(PATHS.logs,'mihomo.log');
const dependencies=['accounts.google.com','challenges.cloudflare.com','hcaptcha.com','cdn.auth0.com'];
const matches=(host,domain)=>host===domain||host.endsWith('.'+domain);
function ipv6ProbeExpectedReject(host, dns, { fixedAttempt, noFallback }) {
 return ['brunhild.challenges.cloudflare.com','hagen.challenges.cloudflare.com'].includes(host)&&fixedAttempt&&noFallback&&
  new Set(dns.map(d=>d.resolver)).size>=2&&[...new Set(dns.map(d=>d.resolver))].every(resolver=>
   dns.some(d=>d.resolver===resolver&&d.type==='A'&&d.answerCount===0)&&dns.some(d=>d.resolver===resolver&&d.type==='AAAA'&&d.answerCount>0));
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const offset=()=>fs.statSync(logFile).size;
function records(start){
 const size=offset(),begin=Math.max(start,size-1024*1024),b=Buffer.alloc(Math.max(0,size-begin)),fd=fs.openSync(logFile,'r');
 try{fs.readSync(fd,b,0,b.length,begin);}finally{fs.closeSync(fd);}
 return b.toString('utf8').split(/\r?\n/).flatMap(line=>{
  const m=line.match(/-->\s+([a-z0-9.-]+):\d+.*?using\s+([^"\r\n]+)/i);
  if(m)return[{host:m[1],route:m[2],outcome:'connected'}];
  const failed=line.match(/\[TCP\] dial (AI_EXIT_PIN|AI_CLAUDE|PROJECT_PROXY|DIRECT)\s+.*?-->\s+([a-z0-9.-]+):\d+ error: ([^"\r\n]+)/i);
  return failed?[{host:failed[2],route:failed[1],outcome:'failed',error:failed[3].slice(0,100)}]:[];
 });
}
async function gateReady(s){
 const state=await require('../src/ai-guard.cjs').readStatus(s);
 if(state.allowed)return;
 const response=await fetch(`http://127.0.0.1:${s.uiPort}/api/access/applications/check`,{method:'POST',redirect:'error',headers:{...require('../src/panel-auth.cjs').header(s.uiPort),'X-ADP':'1','Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(80000)});
 const result=await response.json();if(!result.ok)throw new Error(result.error);
 assert.equal(result.data.allowed,true);
}
async function apply(s){
 const c=controller(s),before=fs.readFileSync(PATHS.config),proxies=(await c.proxies()).proxies;
 const backup=path.join(PATHS.backups,`unified-route-${Date.now()}.yaml`);fs.writeFileSync(backup,before);
 try{await require('../src/computer.cjs').applyKernel(s);}
 catch(error){
  fs.writeFileSync(PATHS.config,before);await c.call('PUT','/configs?force=true',{path:PATHS.config},30000);
  const current=(await c.proxies()).proxies;
  for(const[name,p]of Object.entries(proxies))if(p.now&&current[name]?.all?.includes(p.now))await c.select(name,p.now);
  throw error;
 }
 let closed=0;
 for(const row of (await c.connections()).connections||[]){
  if(dependencies.some(d=>matches(row.metadata?.host||'',d))&&(row.chains||[]).some(v=>['PROJECT_PROXY','DIRECT'].includes(v))){await c.closeConnection(row.id);closed++;}
 }
 await gateReady(s);console.log('APPLIED: source rules validated and loaded; stale dependency connections closed:',closed);
}
async function probe(s,url,port){
 const start=offset(),host=new URL(url).hostname;
 const args=['--noproxy',port?'':'*',...(port?['--proxy',`http://127.0.0.1:${port}`]:[]),'--silent','--max-time','20','--output','NUL','--write-out','%{http_code}',url];
 const r=await new Promise(resolve=>execFile('curl.exe',args,{windowsHide:true,timeout:25000},(e,out)=>resolve({status:Number(out),transportOk:!e})));
 await sleep(120);
 const routes=[...new Set(records(start).filter(v=>v.host===host).map(v=>v.route))];
 const first=port||routes.some(v=>v.startsWith('AI_CLAUDE[ADP_AI_GUARDED_ENTRY]'));
 const pinned=routes.includes(`AI_EXIT_PIN[${s.residential.node}]`);
 const leaks=routes.filter(v=>v.startsWith('PROJECT_PROXY[')||v==='DIRECT');
 const result={host,...r,routes,uniform:Boolean(first&&pinned&&!leaks.length)};
 console.log(JSON.stringify(result));assert.ok(result.uniform,host+' did not prove guarded fixed routing');
 assert.ok(r.transportOk&&r.status>=100,host+' did not receive an HTTPS response');return result;
}
function assertRules(){
 const doc=yaml.load(fs.readFileSync(PATHS.config,'utf8'));
 for(const host of dependencies){
  const rule=doc.rules.find(v=>v.startsWith('DOMAIN-SUFFIX,')&&matches(host,v.split(',')[1]));
  assert.equal(rule,`DOMAIN-SUFFIX,${host},AI_CLAUDE`);
 }
}
async function browser(s,report){
 const {chromium}=require(process.env.PW_DIR||'playwright');
 // A whole-window entry also covers dependencies not in the domain registry.
 const b=await chromium.launch({channel:'msedge',headless:true,proxy:{server:`http://127.0.0.1:${s.aiGuard.port}`},args:['--disable-quic']});
 const start=offset(),hosts=new Set(),failed=new Set(),responses=new Map();
 try{
  const page=await b.newPage();page.on('request',r=>{try{if(/^https?:/.test(r.url()))hosts.add(new URL(r.url()).hostname);}catch{}});
  page.on('response',r=>{try{responses.set(new URL(r.url()).hostname,r.status());}catch{}});
  page.on('requestfailed',r=>{try{failed.add(new URL(r.url()).hostname);}catch{}});
  try{await page.goto('https://claude.ai/login',{waitUntil:'domcontentloaded',timeout:25000});}catch{}
  // Observe the public landing page only; never interact with verification UI.
  await sleep(6000);
  await page.goto('https://example.com/',{waitUntil:'domcontentloaded',timeout:25000});
  await sleep(500);
  // An announced page request need not create its own CONNECT (it may still
  // be pending, cancelled, or share an HTTP/2 connection). Verify such hosts
  // separately in a fresh context, using only their public root URL.
  const additionalHostProbes=[];
  for(const host of [...hosts]){
   if(records(start).some(r=>r.host===host))continue;
   assert.ok(additionalHostProbes.length<8,'Too many unresolved page hosts');
   const isolated=await b.newContext(),probePage=await isolated.newPage();
   let status=null,error=null;
   try{const response=await probePage.goto(`https://${host}/`,{waitUntil:'domcontentloaded',timeout:20000});status=response?.status()||null;}
   catch(e){error=String(e.message).split('\n')[0].slice(0,120);}
   await sleep(200);await isolated.close();additionalHostProbes.push({host,status,error});
  }
  const logs=records(start),rows=[];
  for(const host of hosts){
   const routes=[...new Set(logs.filter(r=>r.host===host).map(r=>r.route))];
   const pinned=routes.includes(`AI_EXIT_PIN[${s.residential.node}]`);
   const fixedAttempt=logs.some(r=>r.host===host&&r.route==='AI_EXIT_PIN'&&r.outcome==='failed');
   const leaked=routes.some(r=>r==='DIRECT'||r.startsWith('PROJECT_PROXY['));
   rows.push({host,status:responses.get(host)||additionalHostProbes.find(v=>v.host===host)?.status||null,requestFailed:failed.has(host),evidence:additionalHostProbes.some(v=>v.host===host)?'separate public-root hostname probe':'page request',routes,routeAttemptPinned:fixedAttempt,reachable:pinned,uniform:(pinned||fixedAttempt)&&!leaked,
    upstreamErrors:logs.filter(r=>r.host===host&&r.outcome==='failed').map(r=>r.error).filter((v,i,a)=>a.indexOf(v)===i)});
  }
  report.browser={accountActions:0,scope:'whole-window HTTP/HTTPS',hosts:rows,additionalHostProbes};
  console.log('BROWSER',JSON.stringify(report.browser));
  assert.ok(rows.some(r=>r.host==='claude.ai'&&r.uniform),'Public Claude request was not observed on the pinned exit');
  assert.ok(rows.some(r=>r.host==='example.com'&&r.uniform),'An unlisted domain did not use the same whole-window exit');
  assert.ok(rows.every(r=>r.uniform),'At least one browser hostname lacks fixed-route evidence');
  report.browser.availabilityWarnings=[];
  for(const row of rows.filter(v=>!v.reachable)){
   assert.ok(['brunhild.challenges.cloudflare.com','hagen.challenges.cloudflare.com'].includes(row.host),'Unreachable required browser dependency: '+row.host);
   // Do not silently waive a failed connection. Record the fixed-route attempt
   // separately and require live, encrypted DNS evidence of IPv6-only service.
   const dns=[];
   for(const base of ['https://cloudflare-dns.com/dns-query','https://dns.google/resolve'])for(const type of ['A','AAAA']){
    const r=await require('../src/net.cjs').httpsGet(`${base}?name=${row.host}&type=${type}`,{proxyPort:s.aiGuard.port,headers:{Accept:'application/dns-json'},timeoutMs:10000});
    const body=JSON.parse(r.body);assert.equal(r.status,200);assert.equal(body.Status,0);
    dns.push({resolver:new URL(base).hostname,type,answerCount:(body.Answer||[]).filter(a=>a.type===(type==='A'?1:28)).length});
   }
   assert.ok(ipv6ProbeExpectedReject(row.host,dns,{fixedAttempt:row.routeAttemptPinned,noFallback:row.uniform}),'Failed host was not independently confirmed IPv6-only on the fixed route');
   row.classification='ipv6ProbeExpectedReject';
   report.browser.availabilityWarnings.push({host:row.host,classification:'ipv6ProbeExpectedReject',routing:'fixed group attempted; no fallback observed',availability:'expected rejection in an IPv4-only environment; not counted as a successful connection',dns,reference:'https://developers.cloudflare.com/cloudflare-challenges/troubleshooting/challenge-solve-issues/#failed-subdomain-network-requests-during-turnstile-challenges'});
  }
 }finally{await b.close();}
}
async function main(){
 const s=loadSettings();assert.ok(s.fullComputer&&s.aiGuard?.enabled&&s.residential?.scope==='ai');
 if(process.argv.includes('--apply'))await apply(s);
 assertRules();await gateReady(s);
 const before=await require('../src/ai-guard.cjs').sample(s);assert.equal(before.ip,s.aiGuard.expectedIp);
 const report={at:new Date().toISOString(),accountActions:0,mode:'native curl ignores proxy variables; normal TUN routing',probes:[]};
 for(const url of ['https://claude.ai/login','https://accounts.google.com/','https://challenges.cloudflare.com/','https://js.hcaptcha.com/1/api.js','https://api.hcaptcha.com/','https://cdn.auth0.com/'])report.probes.push(await probe(s,url));
 await browser(s,report);
 const after=await require('../src/ai-guard.cjs').sample(s);assert.equal(after.ip,before.ip);
 report.fixedIpMatchedBeforeAndAfter=true;report.completeSignupTested=false;
 report.routingAcceptance='passed';report.availabilityOfEveryHostnamePassed=!report.browser.availabilityWarnings.length;
 report.ipv6ProbeExpectedReject=report.browser.availabilityWarnings.filter(r=>r.classification==='ipv6ProbeExpectedReject');
 report.coreBusinessAvailabilityPassed=report.probes.every(r=>r.transportOk&&r.status>=100&&r.status<500)&&report.browser.hosts.filter(r=>r.classification!=='ipv6ProbeExpectedReject').every(r=>r.reachable&&r.status>=100&&r.status<500);
 writeJson(path.join(PATHS.state,'unified-exit-acceptance.json'),report);
 console.log('PASS: unified routing; no account actions performed. Availability warnings:',report.browser.availabilityWarnings.length);
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={ipv6ProbeExpectedReject};
