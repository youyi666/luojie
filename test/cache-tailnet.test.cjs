'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),yaml=require('js-yaml');
const {DEFAULTS,loadTools}=require('../src/settings.cjs');
const {renderConfig}=require('../src/config_builder.cjs');
const {cachedConfigMatches}=require('../src/watchdog.cjs');
const {staticCheck}=require('../src/validate.cjs');
const settings={...DEFAULTS,fullComputer:true,secret:'synthetic'};
function rendered(){
 return yaml.load(renderConfig({settings,tools:loadTools(),providers:[{id:'lab',kind:'file'}],proxyRules:['DOMAIN-SUFFIX,google.com,PROJECT_PROXY','DOMAIN-SUFFIX,anthropic.com,PROJECT_PROXY'],cnRules:['DOMAIN-SUFFIX,jd.com,DIRECT']}));
}
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lj-bypass-test-')),file=path.join(dir,'synthetic.yaml');
 t.after(()=>{if(fs.existsSync(file))fs.unlinkSync(file);fs.rmdirSync(dir)});
 return d=>{const s=yaml.dump(d);fs.writeFileSync(file,s);return {accepted:cachedConfigMatches(settings,file),errors:staticCheck(s)}};
}
test('the current generated full capture profile is restartable',t=>{
 assert.deepEqual(fixture(t)(rendered()),{accepted:true,errors:[]});
});
for(const [label,breakIt] of [
 ['tailnet v4',d=>d.tun['route-exclude-address']=d.tun['route-exclude-address'].filter(x=>x!=='100.64.0.0/10')],
 ['tailnet v6',d=>d.tun['route-exclude-address']=d.tun['route-exclude-address'].filter(x=>x!=='fd7a:115c:a1e0::/48')],
 ['direct DNS',d=>d.dns['fake-ip-filter']=d.dns['fake-ip-filter'].filter(x=>x!=='+.ts.net')],
 ['DNS whitelist',d=>d.dns['fake-ip-filter-mode']='whitelist'],
 ['control service',d=>d.rules=d.rules.filter(x=>!x.startsWith('PROCESS-NAME,tailscaled.exe,'))],
 ['tailnet suffix',d=>d.rules=d.rules.filter(x=>!x.startsWith('DOMAIN-SUFFIX,ts.net,'))],
 ['conflicting order',d=>d.rules.unshift('DOMAIN-SUFFIX,ts.net,PROJECT_PROXY')],
 ['strict routes',d=>d.tun['strict-route']=false]
]){
 test('reject an unsafe cached profile before restart: '+label,t=>{
   const d=rendered();breakIt(d);const r=fixture(t)(d);
   assert.equal(r.accepted,false);assert(r.errors.some(x=>x.includes('Tailscale')));
 });
}