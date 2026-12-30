'use strict';
// Read-only audit. Print only hostnames, route groups and timestamps, never
// request paths, cookies, passwords, subscription addresses or account data.
const fs=require('fs'),path=require('path');
const {PATHS,loadSettings}=require('../src/settings.cjs');
const {controller}=require('../src/net.cjs');
async function main(){
 const s=loadSettings(),c=controller(s),p=(await c.proxies()).proxies;
 console.log('selected',JSON.stringify(Object.fromEntries(['AI_CLAUDE','AI_OPENAI','AI_GEMINI','AI_EXIT_PIN'].map(k=>[k,p[k]?.now]))));
 const file=path.join(PATHS.logs,'mihomo.log'),size=fs.statSync(file).size,fd=fs.openSync(file,'r'),b=Buffer.alloc(Math.min(size,2*1024*1024));
 try{fs.readSync(fd,b,0,b.length,size-b.length);}finally{fs.closeSync(fd);}
 const rows=new Map();
 for(const line of b.toString('utf8').split(/\r?\n/)){
  const m=line.match(/-->\s+([a-z0-9.-]+):\d+.*?using\s+([^"\r\n]+)/i);if(!m)continue;
  if(!/(claude|anthropic|clau\.de|persona|hcaptcha|recaptcha|turnstile|accounts\.google|auth0|workos|arkoselabs|challenges\.cloudflare)/i.test(m[1]))continue;
  const stamp=line.match(/time="([^"]+)"/)?.[1];
  const k=m[1]+'|'+m[2];const row=rows.get(k)||{host:m[1],route:m[2],first:stamp,count:0};row.last=stamp;row.count++;rows.set(k,row);
 }
 console.log('recentLogWindowBytes',b.length);
 for(const row of rows.values())console.log(JSON.stringify(row));
 const sample=await require('../src/ai-guard.cjs').sample(s);
 console.log('liveExit',JSON.stringify({matchesApprovedIp:sample.ip===s.aiGuard.expectedIp,ms:sample.ms,checks:sample.checks}));
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
