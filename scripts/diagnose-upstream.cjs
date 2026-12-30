'use strict';
const {loadSettings}=require('../src/settings.cjs');const {controller}=require('../src/net.cjs');
async function main(){const s=loadSettings(),c=controller(s),p=(await c.proxies()).proxies;
 for(const n of ['PROJECT_PROXY','PROJECT_US_AUTO','PROJECT_AUTO','AI_EXIT_PIN'])console.log(n,JSON.stringify({now:p[n]?.now,alive:p[n]?.alive,delay:p[n]?.history?.at(-1)?.delay}));
 console.log('candidates',JSON.stringify(Object.entries(p).filter(([,v])=>!v.all&&v.history?.at(-1)?.delay>0).sort((a,b)=>a[1].history.at(-1).delay-b[1].history.at(-1).delay).slice(0,8).map(([name,v])=>({name,delay:v.history.at(-1).delay}))));
 if(process.argv.includes('--sample'))try{const v=await require('../src/ai-guard.cjs').sample(s);console.log('sample',JSON.stringify({ipMatches:v.ip===s.aiGuard.expectedIp,ms:v.ms,checks:v.checks}));}catch(e){console.log('sampleError',e.message);}
 if(process.argv.includes('--test-front'))for(const n of ['PROJECT_US_AUTO','PROJECT_AUTO'])try{console.log('frontTest',n,JSON.stringify(await c.groupDelay(n,'https://www.gstatic.com/generate_204',5000)));}catch(e){console.log(n,e.message);}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
