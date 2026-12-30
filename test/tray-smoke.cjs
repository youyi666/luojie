'use strict';
// Run after scripts/build-tray.ps1. The copied tray only sees the loopback
// fixture below. No production panel, saved network settings or shell icon.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {randomBytes,createHash}=require('node:crypto');
const http=require('node:http');
const {once}=require('node:events');
const {execFile}=require('node:child_process');
const run=require('node:util').promisify(execFile);
const assert=require('node:assert/strict');
const subscriptionHealth=require('../ui/subscription-health.js');

async function main(){
    if(process.platform!=='win32'){console.log('Native tray snapshots require Windows');return;}
    const source=path.resolve(__dirname,'..');
    const folder=fs.mkdtempSync(path.join(os.tmpdir(),'luojie-ui-'));
    const output=path.join(source,'data','tray-preview');
    const exe=path.join(folder,'bin','LuoJie.Tray.exe');
    const key=randomBytes(32).toString('hex');
    const rootId=createHash('sha256').update(folder.toLowerCase()).digest('hex').slice(0,16);
    const names=['德国 02','美国 10 · 原生线路','美国 04 · 低延迟线路','德国 03 · 法兰克福','日本 01 · 东京','美国 08 · 西雅图','美国 12','美国 16','日本 05'];
    let state,denied=0,traffic=0;
    const warnings={
        online:{quota:{daysLeft:7},inUse:true},
        backup:{lastError:'private failure details'},
        lost:{quota:{expired:true,daysLeft:0}},
        tun:{quota:{remaining:10,total:100}},
        pending:{quota:{remaining:0}},
        idle:{quota:{daysLeft:0}},
        failed:{count:0},
        short:{quota:{daysLeft:8,remaining:11,total:100}}
    };
    const plans=()=>[
        {id:'one',name:'测试订阅',enabled:true,loaded:true,...warnings[state]},
        {id:'two',name:'备用',enabled:state==='online',quota:{expired:true}}
    ];
    const server=http.createServer((req,res)=>{
        const id=req.url.slice(5);
        if(req.method!=='GET'||!req.url.startsWith('/api/')||(id!=='instance'&&req.headers['x-adp-token']!==key)){
            denied++;res.writeHead(403);res.end();return;
        }
        const enabled=state!=='idle';
        const rows=names.slice(0,state==='empty'?0:state==='short'?2:names.length).map((name,i)=>({
            name,region:'DE',subscriptions:[{id:'one'}],state:state==='unknown'&&!i?'unknown':state==='failed'&&!i?'failed':'responsive',delay:state==='unknown'&&!i?null:state==='failed'&&!i?0:[222,203,169,244,99,236,190,133,156][i]
        }));
        const node=state==='blocked'||state==='empty'?'REJECT':names[0];
        const model={
            instance:{app:'ai-dev-proxy',rootId},
            'access/status':{integration:{proxy:'127.0.0.1:19000',computer:{active:state==='tun',restoreAvailable:state==='tun'||state==='pending'},
                system:{enabled:enabled&&state!=='tun',server:'127.0.0.1:19000',managed:true},applications:{}}},
            'network/overview':{engine:{healthy:state!=='lost',running:state!=='lost'},
                route:{node,mode:'manual',blocked:state==='blocked',resolved:true,onBackup:state==='backup'},
                routingMode:state==='direct'?'direct':'rule',linePolicies:[{id:'default',policy:{mode:'manual'}}],
                subscriptions:plans(),regions:[{id:'DE',name:'德国'}]},
            'network/lines':{rows},
            traffic:{live:{at:new Date().toISOString(),downloadTotal:traffic*1996000,uploadTotal:traffic*117400}}
        };
        if(id==='traffic')traffic++;
        if(!model[id])denied++;
        res.setHeader('Content-Type','application/json; charset=utf-8');
        res.end(JSON.stringify({ok:!!model[id],data:model[id]}));
    });
    try {
        for(const sub of ['bin','data/state','ui/brand'])fs.mkdirSync(path.join(folder,sub),{recursive:true});
        fs.mkdirSync(output,{recursive:true});
        for(const file of ['bin/LuoJie.Tray.exe','ui/brand/favicon-32.png'])fs.copyFileSync(path.join(source,file),path.join(folder,file));
        server.listen(0,'127.0.0.1');await once(server,'listening');
        const uiPort=server.address().port;
        fs.writeFileSync(path.join(folder,'data/settings.json'),JSON.stringify({uiPort}));
        fs.writeFileSync(path.join(folder,'data/state/panel-'+uiPort+'.key'),key);
        const icons=new Map();
        for(const [fixture,expected] of Object.entries({online:'Online',idle:'Idle',failed:'Lost',lost:'Lost',backup:'Online',blocked:'Lost',tun:'Online',pending:'Lost',direct:'Idle',empty:'Lost',unknown:'Idle',short:'Online'})){
            state=fixture;traffic=0;
            const {stdout}=await run(exe,['--snapshot'],{cwd:folder,windowsHide:true,timeout:18000});
            assert.ok(stdout.includes('state='+expected),fixture+': '+stdout);
            const alerts=subscriptionHealth(plans());
            const notice=Buffer.from(stdout.match(/notice=(\S*)/)[1],'base64').toString();
            const headline=alerts.length ? (alerts[0].plan.inUse?'当前订阅':'订阅')+alerts[0].reasons[0] : '';
            assert.equal(notice,headline+(alerts.length>1?' · 共 2 份需关注':''),fixture);
            assert.equal(denied,0,'Unexpected tray request');
            const icon=fs.readFileSync(path.join(folder,'tray-icon.png'));
            const hash=createHash('sha256').update(icon).digest('hex');
            if(icons.has(expected))assert.equal(icons.get(expected),hash);
            icons.set(expected,hash);
            const png=fs.readFileSync(path.join(folder,'tray-preview.png'));
            assert.equal(png.readUInt32BE(16),330);
            assert.ok(png.readUInt32BE(20)<620);
            fs.writeFileSync(path.join(output,fixture+'.png'),png);
            fs.writeFileSync(path.join(output,fixture+'-icon.png'),icon);
            console.log(fixture,expected,png.readUInt32BE(20));
        }
        assert.equal(new Set(icons.values()).size,3);
    }finally{
        server.close();
        fs.rmSync(folder,{recursive:true,force:true,maxRetries:3});
    }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
