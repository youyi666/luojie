'use strict';
// Real generated routing + real guard/watchdog, but only owned temporary cores
// and loopback fake airport/residential servers. No account or internet request.
const fs=require('fs'),os=require('os'),path=require('path'),http=require('http'),net=require('net'),dgram=require('dgram');
const assert=require('node:assert/strict'),{spawn}=require('child_process'),yaml=require('js-yaml');
const {PATHS,DEFAULTS,loadTools}=require('../src/settings.cjs');
const {renderConfig}=require('../src/config_builder.cjs');
const network=require('../src/net.cjs'),fronts=require('../src/front-routes.cjs');
const guards=require('../src/ai-guard.cjs'),watchdogs=require('../src/watchdog.cjs');
const {GUARDED_ENTRY}=require('../src/residential.cjs');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const reserve=()=>new Promise((resolve,reject)=>{const server=net.createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const port=server.address().port;server.close(()=>resolve(port));});});
async function reserveMixed(){
    for(let i=0;i<30;i++){
        const udp=dgram.createSocket('udp4'),tcp=net.createServer();let port;
        try{
            await new Promise((resolve,reject)=>{udp.once('error',reject);udp.bind(0,'127.0.0.1',resolve);});
            port=udp.address().port;
            await new Promise((resolve,reject)=>{tcp.once('error',reject);tcp.listen(port,'127.0.0.1',resolve);});
        }catch{port=null;}
        if(tcp.listening)await new Promise(resolve=>tcp.close(resolve));
        try{await new Promise(resolve=>udp.close(resolve));}catch{}
        if(port)return port;
    }
    throw new Error('No loopback TCP/UDP fixture port available');
}
async function until(check,label,timeoutMs=8000){
    const end=Date.now()+timeoutMs;
    while(Date.now()<end){if(await check())return;await sleep(25);}
    throw new Error('Timed out: '+label);
}
async function main(){
    assert.ok(fs.existsSync(PATHS.bin),'需要本机 mihomo 内核');
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adp-watchdog-kernel-'));
    const sockets=new Set(),servers=[],children=[],logs=[];
    let child,guard,watchdog,deny=false,homeHits=0,airportHops=0,samples=0,starts=0,releaseRestart,restartLoaded=false;
    const restartRelease=new Promise(resolve=>{releaseRestart=resolve;});
    const track=socket=>{sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));return socket;};
    const response=(body,status=200)=>`HTTP/1.1 ${status} ${status===200?'OK':'Service Unavailable'}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
    const resultFor=url=>deny?{status:503,body:'fixture temporarily offline'}:{status:200,body:url.includes('/identity/trace')?'ip=8.8.8.8\n':url.includes('/identity/')?'8.8.8.8':'RESIDENTIAL_ONLY'};
    async function local(handler){const server=http.createServer(handler);server.on('connection',track);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));servers.push(server);return server;}
    const request=(port,url)=>new Promise((resolve,reject)=>{
        const started=Date.now(),req=http.get({host:'127.0.0.1',port,path:url,headers:{Host:new URL(url).host},timeout:1800,agent:false},res=>{
            let body='';res.on('data',data=>body+=data);res.on('end',()=>resolve({status:res.statusCode,body,ms:Date.now()-started}));res.on('error',reject);
        });req.once('timeout',()=>req.destroy(new Error('local fixture request timeout')));req.once('error',reject);
    });
    async function stopChild(target){if(target&&target.exitCode===null&&target.signalCode===null){const ended=new Promise(resolve=>target.once('exit',resolve));target.kill();await ended;}}
    try{
        const home=await local((req,res)=>{homeHits++;const r=resultFor(req.url);res.writeHead(r.status);res.end(r.body);});
        home.on('connect',(_req,socket)=>{
            homeHits++;socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            socket.once('data',data=>{const r=resultFor(data.toString('utf8'));socket.end(response(r.body,r.status));});
        });
        const airport=await local((_req,res)=>res.end('ORDINARY_AIRPORT'));
        airport.on('connect',(req,socket)=>{
            // Refuse every non-fixture target; even an accidental domain can
            // never make this fake airport dial outside loopback.
            if(req.url==='ordinary.invalid:80'){
                socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
                socket.once('data',()=>socket.end(response('ORDINARY_AIRPORT')));return;
            }
            if(req.url!==`127.0.0.1:${home.address().port}`){socket.end(response('Non-fixture target refused',503));return;}
            airportHops++;
            const upstream=track(net.connect(home.address().port,'127.0.0.1'));
            upstream.once('connect',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');socket.pipe(upstream);upstream.pipe(socket);});
            socket.once('close',()=>upstream.destroy());upstream.once('close',()=>socket.destroy());
        });
        const mixedPort=await reserveMixed(),controllerPort=await reserve(),probePort=await reserve(),gatePort=await reserve();
        const settings={...DEFAULTS,mixedPort,controllerPort,uiPort:await reserve(),secret:require('crypto').randomBytes(16).toString('hex'),watchdogCooldownSec:0,
            residential:{enabled:true,scope:'ai',node:'home',expectedIp:'8.8.8.8'},
            customProxies:[{name:'home',type:'http',server:'127.0.0.1',port:home.address().port,username:'fixture',password:'fixture',dialerProxy:'US-local-airport'}],
            aiGuard:{...guards.DEFAULTS,enabled:true,port:gatePort,probePort,node:'home',expectedIp:'8.8.8.8',tools:['openai'],intervalSec:60,maxLatencyMs:15000,maxJitterMs:15000,autoResume:true,autoApprove:false,fastRetryMs:0,action:'pause',failureThreshold:1}};
        const doc=yaml.load(renderConfig({settings,frontCandidates:['US-local-airport'],tools:loadTools(),providers:[{id:'fake',kind:'file'}],proxyRules:[],cnRules:[]}));
        assert.ok(!doc.tun?.enable);doc.dns={enable:false};doc.profile={'store-selected':false,'store-fake-ip':false};
        doc.rules=[...doc.rules.filter(rule=>/^DOMAIN-SUFFIX,.*?,AI_(CLAUDE|OPENAI|GEMINI)$/.test(rule)),'DOMAIN-SUFFIX,ordinary.invalid,PROJECT_PROXY','MATCH,REJECT'];
        for(const group of doc['proxy-groups']){
            if(group.type==='url-test'){group.type='select';delete group.url;delete group.interval;delete group.tolerance;}
            if(group.name==='AI_CLAUDE')group.proxies=[GUARDED_ENTRY];
            if(group.name==='PROJECT_PROXY')group.proxies=['PROJECT_US_AUTO'];
        }
        delete doc['proxy-providers'].fake['health-check'];
        fs.mkdirSync(path.join(dir,'providers'));
        fs.writeFileSync(path.join(dir,'providers','fake.yaml'),yaml.dump({proxies:[{name:'US-local-airport',type:'http',server:'127.0.0.1',port:airport.address().port}]}));
        const file=path.join(dir,'test.yaml');fs.writeFileSync(file,yaml.dump(doc));
        const client=network.controller(settings);
        async function spawnCore(){
            child=spawn(PATHS.bin,['-d',dir,'-f',file],{windowsHide:true,stdio:['ignore','pipe','pipe']});children.push(child);starts++;
            child.stdout.on('data',data=>logs.push(String(data)));child.stderr.on('data',data=>logs.push(String(data)));
            await until(async()=>{try{const all=(await client.proxies()).proxies;return all?.ADP_RESIDENTIAL_FRONT?.all?.includes('US-local-airport')&&all?.AI_EXIT_PIN?.all?.includes('home');}catch{return false;}},'owned core groups load');
            return child;
        }
        await spawnCore();
        assert.equal((await client.proxies()).proxies.ADP_RESIDENTIAL_FRONT.now,'REJECT');
        await fronts.activate(settings,client);await client.select('AI_EXIT_PIN','home');
        guard=guards.create(()=>settings,{file:path.join(dir,'guard.json'),notify:async()=>{},
            recoveryState:()=>watchdogs.recoveryState(settings),
            sample:async s=>{
                samples++;
                return guards.sample(s,{
                    get:url=>request(probePort,'http://identity.invalid/identity/'+(url.includes('cloudflare')?'trace':url.includes('amazonaws')?'amazon':'ipify')),
                    probe:()=>request(probePort,'http://platform.invalid/app'),
                });
            }});
        await guard.start();await until(()=>!guard.status().checking,'initial sample');
        for(let attempt=0;attempt<6&&guard.status().streak<3;attempt++)await guard.tick();
        assert.ok(guard.status().streak>=3,JSON.stringify(guard.status()));await guard.resume();
        assert.equal(guard.status().allowed,true);
        assert.equal((await request(gatePort,'http://claude.ai/')).body,'RESIDENTIAL_ONLY');
        assert.ok(airportHops>0&&homeHits>0);
        watchdog=watchdogs.createWatchdog(()=>settings,{
            healthy:s=>network.healthy(s,500),getIntent:()=>({intent:'running'}),configExists:()=>true,
            log:message=>logs.push(message),checkEnvDrift:()=>{},ownedProcess:()=>({pid:child.pid}),
            onRecoveryStart:()=>guard.lock('自有内核恢复中',false,{recoverable:true,terminate:false}),
            start:async()=>{
                await spawnCore();restartLoaded=true;await restartRelease;
                return {action:'restarted',pid:child.pid,notes:[]};
            },
        });
        const firstPid=child.pid;
        await stopChild(child);
        const generation=watchdogs.recoveryState(settings).generation;
        const recovering=watchdog.tick();
        await until(()=>restartLoaded,'watchdog starts owned replacement',12000);
        assert.notEqual(child.pid,firstPid);assert.equal(starts,2);
        assert.equal(watchdogs.recoveryState(settings).active,true);
        assert.equal((await client.proxies()).proxies.ADP_RESIDENTIAL_FRONT.now,'REJECT','fresh kernel must start closed before production recovery hooks');
        assert.equal(guard.status().phase,'recovering');assert.equal(guard.status().allowed,false);
        const before=samples;await guard.tick();
        assert.equal(samples,before,'guard must not sample incomplete recovery and misclassify initial REJECT');
        assert.equal(guard.status().phase,'recovering');
        assert.ok((await request(gatePort,'http://claude.ai/')).status>=400);
        releaseRestart();await recovering;
        assert.equal(watchdogs.recoveryState(settings).active,false);
        assert.ok(watchdogs.recoveryState(settings).generation>=generation+2);
        assert.match(watchdog.status().lastAction,/自愈成功/);
        fronts.inspect(settings,(await client.proxies()).proxies);
        assert.equal((await client.proxies()).proxies.AI_EXIT_PIN.now,'home');
        assert.equal(guard.status().streak,0,'pre-restart samples cannot count as fresh');
        await guard.tick();assert.equal(guard.status().phase,'recovering');assert.equal(guard.status().streak,1);assert.equal(guard.status().allowed,false);
        await guard.tick();assert.equal(guard.status().phase,'protected');assert.equal(guard.status().allowed,true);
        assert.equal((await request(gatePort,'http://claude.ai/')).body,'RESIDENTIAL_ONLY');
        assert.equal((await request(mixedPort,'http://ordinary.invalid/')).body,'ORDINARY_AIRPORT');
        // A temporary transport failure keeps the same approval; two genuinely
        // new agreeing samples restore access without a user re-confirmation.
        deny=true;await guard.tick();assert.equal(guard.status().phase,'recovering');assert.equal(guard.status().allowed,false);
        assert.ok((await request(gatePort,'http://claude.ai/')).status>=400);
        deny=false;await guard.tick();assert.equal(guard.status().allowed,false);assert.equal(guard.status().streak,1);
        await guard.tick();assert.equal(guard.status().allowed,true);assert.equal(guard.status().latest.ip,'8.8.8.8');
        assert.equal(starts,2,'short upstream outage must not restart a healthy core');
        assert.equal((await request(gatePort,'http://claude.ai/')).body,'RESIDENTIAL_ONLY');
        console.log('PASS: owned real Mihomo kill -> watchdog restart -> exact fixed-front + pin restored -> two fresh guard samples auto-resume; temporary same-IP upstream failure recovers; only loopback fixtures');
    }catch(error){console.error(logs.join('').slice(-7000));throw error;}
    finally{
        releaseRestart?.();watchdog?.stop();if(guard)await guard.stop();
        for(const target of children)await stopChild(target);
        for(const socket of sockets)socket.destroy();
        for(const server of servers)await new Promise(resolve=>server.close(resolve));
        assert.ok(path.dirname(path.resolve(dir))===path.resolve(os.tmpdir())&&path.basename(dir).startsWith('adp-watchdog-kernel-'));
        fs.rmSync(dir,{recursive:true,force:true});
    }
}
main().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
