'use strict';
const {loadSettings}=require('../src/settings.cjs');
const {httpsGet,controller}=require('../src/net.cjs');
async function main(){
 const s=loadSettings(),host='brunhild.challenges.cloudflare.com';
 for(const base of ['https://cloudflare-dns.com/dns-query','https://dns.google/resolve'])for(const type of ['A','AAAA']){
  try{const r=await httpsGet(`${base}?name=${host}&type=${type}`,{proxyPort:s.aiGuard.port,headers:{Accept:'application/dns-json'},timeoutMs:10000});
   const j=JSON.parse(r.body);console.log(JSON.stringify({resolver:new URL(base).hostname,type,status:r.status,dnsStatus:j.Status,answers:j.Answer?.map(a=>({type:a.type,data:a.data}))||[]}));
  }catch(e){console.log(JSON.stringify({resolver:new URL(base).hostname,error:e.message}));}
 }
 try{const r=await controller(s).call('GET',`/dns/query?name=${host}&type=A`);console.log('kernelDNS',JSON.stringify(r));}catch(e){console.log('kernelDNS',e.message);}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
