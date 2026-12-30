'use strict';
// Print operational facts only. Never print passwords, subscription URLs or controller secrets.
const {loadSettings}=require('../src/settings.cjs');
const {controller,healthy}=require('../src/net.cjs');
async function main(){
 const s=loadSettings(),c=controller(s);
 console.log(JSON.stringify({node:process.version,ports:[s.mixedPort,s.controllerPort,s.uiPort],residential:{enabled:s.residential?.enabled,scope:s.residential?.scope,configured:Boolean(s.residential?.expectedIp)},guard:{enabled:s.aiGuard?.enabled,interval:s.aiGuard?.intervalSec},healthy:await healthy(s)}));
 for(const endpoint of ['/version','/configs'])try{const r=await c.call('GET',endpoint);console.log(endpoint,JSON.stringify(endpoint==='/configs'?{tun:r.tun,mode:r.mode,ipv6:r.ipv6,mixed:r['mixed-port']}:r));}catch(e){console.log(endpoint,e.message);}
 for(const port of [s.uiPort,s.aiGuard?.port||19100])try{const r=await fetch(`http://127.0.0.1:${port}/${port===s.uiPort?'api/instance':'__adp_guard'}`,{signal:AbortSignal.timeout(2500)});const v=await r.json();console.log('service',port,JSON.stringify(port===s.uiPort?v:{allowed:v.allowed,reason:v.reason,streak:v.streak}));}catch{console.log('service',port,'unavailable');}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
