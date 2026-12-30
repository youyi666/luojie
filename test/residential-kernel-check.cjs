'use strict';
// Generated split rules, real isolated mihomo, local airport + residential
// proxies, and the real Node gate. All destinations stay on loopback.
const fs=require('fs'),os=require('os'),path=require('path'),http=require('http'),net=require('net'),dgram=require('dgram');
const assert=require('node:assert/strict'),{spawn}=require('child_process'),yaml=require('js-yaml');
const {PATHS,DEFAULTS,loadTools}=require('../src/settings.cjs');
const {renderConfig}=require('../src/config_builder.cjs'),{createGate}=require('../src/guard-proxy.cjs');
const {controller}=require('../src/net.cjs'),{GUARDED_ENTRY}=require('../src/residential.cjs');
const reserve=()=>new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
// Windows may exclude a UDP port that is otherwise free for TCP. Mixed binds
// both protocols, so ask UDP for an eligible port and verify TCP before use.
async function reserveMixed(){
    for(let attempt=0;attempt<30;attempt++){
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
    throw new Error('No available loopback TCP/UDP fixture port');
}
async function main(){
    assert.ok(fs.existsSync(PATHS.bin),'需要本机 mihomo 内核');
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adp-residential-kernel-'));
    const owned=new Set(),servers=[];let child,gate,log='',open=false,homeHits=0,airportHops=0,otherHops=0;
    function track(socket){owned.add(socket);socket.on('error',()=>{});socket.once('close',()=>owned.delete(socket));return socket;}
    const response=marker=>`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(marker)}\r\nConnection: close\r\n\r\n${marker}`;
    async function local(handler){const s=http.createServer(handler);s.on('connection',track);await new Promise(r=>s.listen(0,'127.0.0.1',r));servers.push(s);return s;}
    const request=(port,url)=>new Promise((resolve,reject)=>{const r=http.get({host:'127.0.0.1',port,path:url,headers:{Host:new URL(url).host},timeout:4000,agent:false},res=>{let body='';res.on('data',v=>body+=v);res.on('end',()=>resolve({status:res.statusCode,body}));});r.on('timeout',()=>r.destroy(new Error('timeout')));r.on('error',reject);});
    try{
        const home=await local((_req,res)=>{homeHits++;res.end('RESIDENTIAL_ONLY');});
        home.on('connect',(_req,s)=>{homeHits++;s.write('HTTP/1.1 200 Connection Established\r\n\r\n');s.once('data',()=>s.end(response('RESIDENTIAL_ONLY')));});
        const airport=await local((_req,res)=>res.end('ORDINARY_AIRPORT'));
        airport.on('connect',(req,s)=>{
            if(req.url===`127.0.0.1:${home.address().port}`){airportHops++;const upstream=track(net.connect(home.address().port,'127.0.0.1'));upstream.once('connect',()=>{s.write('HTTP/1.1 200 Connection Established\r\n\r\n');s.pipe(upstream);upstream.pipe(s);});s.on('close',()=>upstream.destroy());upstream.on('close',()=>s.destroy());}
            else {s.write('HTTP/1.1 200 Connection Established\r\n\r\n');s.once('data',()=>s.end(response('ORDINARY_AIRPORT')));}
        });
        const direct=await local((_req,res)=>res.end('DOMESTIC_DIRECT'));
        const otherAirport=await local((_req,res)=>res.end('OTHER_AIRPORT'));
        otherAirport.on('connect',(req,s)=>{
            if(req.url===`127.0.0.1:${home.address().port}`){otherHops++;s.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');}
            else{s.write('HTTP/1.1 200 Connection Established\r\n\r\n');s.once('data',()=>s.end(response('OTHER_AIRPORT')));}
        });
        const mixedPort=await reserveMixed(),controllerPort=await reserve(),probePort=await reserve();
        gate=createGate({allowed:()=>open,targetPort:()=>probePort,status:()=>({allowed:open})});const gatePort=await gate.listen(0);
        const s={...DEFAULTS,mixedPort,controllerPort,uiPort:await reserve(),secret:require('crypto').randomBytes(16).toString('hex'),
            residential:{enabled:true,scope:'ai',node:'home',expectedIp:'8.8.8.8'},
            customProxies:[{name:'home',type:'http',server:'127.0.0.1',port:home.address().port,username:'fixture',password:'fixture',dialerProxy:'US-local-airport'}],
            aiGuard:{enabled:true,port:gatePort,probePort,node:'home',expectedIp:'8.8.8.8'}};
        const doc=yaml.load(renderConfig({settings:s,frontCandidates:['US-local-airport','US-other-airport'],tools:loadTools(),providers:[{id:'fake',kind:'file'}],proxyRules:[],cnRules:[]}));
        // Keep the generated AI and dependency rules: testing a hand-written
        // replacement would miss errors in the actual routing configuration.
        doc.dns={enable:false};doc.rules=[...doc.rules.filter(r=>/^DOMAIN-SUFFIX,.*?,AI_(CLAUDE|OPENAI|GEMINI)$/.test(r)),'DOMAIN-SUFFIX,ordinary.invalid,PROJECT_PROXY','MATCH,DIRECT'];
        for(const g of doc['proxy-groups'])if(g.type==='url-test'){g.type='select';delete g.url;delete g.interval;delete g.tolerance;}
        delete doc['proxy-providers'].fake['health-check'];
        fs.mkdirSync(path.join(dir,'providers'));fs.writeFileSync(path.join(dir,'providers','fake.yaml'),yaml.dump({proxies:[{name:'US-local-airport',type:'http',server:'127.0.0.1',port:airport.address().port},{name:'US-other-airport',type:'http',server:'127.0.0.1',port:otherAirport.address().port}]}));
        const file=path.join(dir,'test.yaml');fs.writeFileSync(file,yaml.dump(doc));
        child=spawn(PATHS.bin,['-d',dir,'-f',file],{windowsHide:true,stdio:['ignore','pipe','pipe']});child.stdout.on('data',v=>log+=v);child.stderr.on('data',v=>log+=v);
        const client=controller(s);let ready=false;
        for(let i=0;i<80;i++){
            try{
                const groups=(await client.proxies()).proxies;
                if(groups?.PROJECT_PROXY&&groups?.AI_CLAUDE&&groups?.AI_EXIT_PIN&&groups?.ADP_RESIDENTIAL_FRONT?.all?.includes('US-local-airport')){ready=true;break;}
            }catch{}
            await new Promise(r=>setTimeout(r,100));
        }
        assert.ok(ready,log.slice(-2000));
        await require('../src/front-routes.cjs').activate(s,client);
        await client.select('PROJECT_PROXY','PROJECT_US_AUTO');await client.select('AI_CLAUDE',GUARDED_ENTRY);await client.select('AI_EXIT_PIN','home');
        { const result=await request(mixedPort,`http://127.0.0.1:${direct.address().port}/`);assert.equal(result.body,'DOMESTIC_DIRECT',JSON.stringify({result,log:log.slice(-2500)})); }
        assert.equal((await request(mixedPort,'http://ordinary.invalid/')).body,'ORDINARY_AIRPORT');
        const denied=await request(mixedPort,'http://claude.ai/');assert.ok(denied.status>=400);assert.equal(homeHits,0);
        open=true;assert.equal((await request(mixedPort,'http://claude.ai/')).body,'RESIDENTIAL_ONLY');assert.ok(homeHits>0);assert.ok(airportHops>0,'住宅连接必须经过机场前置');
        await client.select('PROJECT_US_AUTO','US-other-airport');
        assert.equal((await request(mixedPort,'http://ordinary.invalid/')).body,'OTHER_AIRPORT');
        const beforeHops=airportHops;
        assert.equal((await request(mixedPort,'http://claude.ai/')).body,'RESIDENTIAL_ONLY');
        assert.ok(airportHops>beforeHops,'普通自动组改变后住宅仍经过原固定前置');
        assert.equal(otherHops,0,'住宅不得跟随普通自动组切换');
        await client.select('PROJECT_US_AUTO','US-local-airport');
        for(const host of ['accounts.google.com','challenges.cloudflare.com','brunhild.challenges.cloudflare.com','js.hcaptcha.com','api.hcaptcha.com','cdn.auth0.com'])assert.equal((await request(mixedPort,`http://${host}/`)).body,'RESIDENTIAL_ONLY',host);
        open=false;gate.cut();assert.ok((await request(mixedPort,'http://claude.ai/')).status>=400);
        const previousHits=homeHits;
        for(const host of ['accounts.google.com','challenges.cloudflare.com','js.hcaptcha.com','cdn.auth0.com'])assert.ok((await request(mixedPort,`http://${host}/`)).status>=400,host+' must not fall back to an airport');
        assert.equal(homeHits,previousHits);
        assert.equal((await request(mixedPort,`http://127.0.0.1:${direct.address().port}/`)).body,'DOMESTIC_DIRECT');
        assert.equal((await request(mixedPort,'http://ordinary.invalid/')).body,'ORDINARY_AIRPORT');
        console.log('PASS: real generated mixed rules -> Node gate -> pinned listener -> airport -> residential; locking AI preserves ordinary and domestic traffic; no internet requests');
    }catch(error){
        fs.mkdirSync(path.join(PATHS.data,'test-evidence'),{recursive:true});
        fs.writeFileSync(path.join(PATHS.data,'test-evidence','residential-kernel-failure.txt'),String(error.stack||error)+'\n'+log);
        throw error;
    }finally{
        if(gate)await gate.close();
        if(child&&child.exitCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}
        for(const socket of owned)socket.destroy();for(const server of servers)await new Promise(r=>server.close(r));
        assert.ok(path.dirname(path.resolve(dir))===path.resolve(os.tmpdir())&&path.basename(dir).startsWith('adp-residential-kernel-'));
        fs.rmSync(dir,{recursive:true,force:true});
    }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
