'use strict';
// A separate Mihomo with disposable local ports and two loopback HTTP proxies.
// Never loads the installed provider cache, DNS, system proxy or TUN.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawn}=require('node:child_process'),http=require('node:http');
const {once}=require('node:events'),assert=require('node:assert/strict');
const {controller}=require('../src/net.cjs');
const {PATHS}=require('../src/settings.cjs');
const policy=require('../src/line-policy.cjs');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function main(){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'luojie-lines-'));
    const servers=[];
    let core;
    async function listen(){
        const s=http.createServer((req,res)=>{
            if(s.down)return req.destroy();
            setTimeout(()=>{res.writeHead(204);res.end();},28);
        }).listen(0,'127.0.0.1');
        servers.push(s);await once(s,'listening');return s;
    }
    try{
        const us=await listen(),jp=await listen(),probe=await listen(),port=await listen();
        const controllerPort=port.address().port,secret=require('node:crypto').randomUUID();
        const c=controller({controllerPort,secret});
        const url='http://127.0.0.1:'+probe.address().port+'/generate_204';
        for(const server of [us,jp])server.on('connect',(req,socket)=>{
            if(server.down || req.url!=='127.0.0.1:'+probe.address().port)return socket.destroy();
            const peer=require('node:net').connect(probe.address().port,'127.0.0.1',()=>{
                socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
                socket.pipe(peer).pipe(socket);
            });
            peer.on('error',()=>socket.destroy());
            socket.on('error',()=>peer.destroy());
        });
        port.close();await once(port,'close');
        const item={id:'default',group:'PROJECT_PROXY',policy:policy.normalize({subscriptionId:'a',mode:'automatic',region:'US',fallback:true,exclude:['HK']})};
        const list=[{id:'a'},{id:'b'}];
        const rows=[];
        const config={secret,'external-controller':'127.0.0.1:'+controllerPort,profile:{'store-selected':true},
            'proxy-providers':{},rules:['MATCH,REJECT']};
        const primary='US [fast]+(x1)';
        for(const {id} of list){
            const names=id==='a'?[primary,'JP 1','HK 1']:['US 2','HK 2'];
            const proxies=names.map(name=>{
                rows.push({name,region:policy.region(name),subscriptions:[{id}]});
                return {name,type:'http',server:'127.0.0.1',port:(name===primary?us:jp).address().port};
            });
            fs.writeFileSync(path.join(dir,id+'.yaml'),JSON.stringify({proxies}));
            config['proxy-providers'][id]={type:'file',path:'./'+id+'.yaml'};
        }
        const file=path.join(dir,'config.yaml');
        function write(rule,verified=false){
            config['proxy-groups']=policy.compile(item.id,item.group,rule,rows,list,url,verified);
            fs.writeFileSync(file,JSON.stringify(config));
        }
        async function start(){
            core=spawn(PATHS.bin,['-d',dir],{windowsHide:true,stdio:'ignore'});
            for(let i=0;i<80;i++){
                if(await c.version().catch(()=>false))return;
                if(core.exitCode!=null)break;
                await pause(100);
            }
            throw new Error('test core failed to start');
        }
        async function stop(){
            if(core && core.exitCode==null){const exited=once(core,'exit');core.kill();await exited;}
        }
        const now=async()=>{
            const all=(await c.proxies()).proxies;
            let name=item.group;
            for(let i=0;i<6 && all[name]?.now;i++)name=all[name].now;
            return name;
        };
        write(item.policy);await start();
        assert.deepEqual((await c.proxy('ADP_LINE_default_FIRST')).all,[primary]);
        assert.deepEqual((await c.proxy('ADP_LINE_default_NEXT')).all,['JP 1']);
        await policy.verify(c,item,url);assert.equal(await now(),primary);
        us.down=true;us.closeAllConnections();
        await policy.verify(c,item,url);assert.equal(await now(),'JP 1');
        us.down=false;await policy.verify(c,item,url);assert.equal(await now(),primary);
        await stop();await start();await policy.verify(c,item,url);assert.equal(await now(),primary);
        item.policy=policy.normalize({mode:'manual',name:'US 2',subscriptionId:'b'});
        write(item.policy);await c.call('PUT','/configs?force=true',{path:file});
        await policy.verify(c,item,url);assert.equal(await now(),'US 2');
        await stop();await start();await policy.verify(c,item,url);assert.equal(await now(),'US 2');
        item.policy=policy.normalize({mode:'manual',name:primary,failover:true});
        write(item.policy,true);await c.call('PUT','/configs?force=true',{path:file});
        await policy.verify(c,item,url);assert.equal(await now(),primary);
        assert.equal((await c.proxy('ADP_LINE_default')).all.length,2);
        us.down=true;us.closeAllConnections();
        await policy.verify(c,item,url);assert.equal(await now(),'US 2');
        await stop();await start();await policy.verify(c,item,url);assert.equal(await now(),'US 2');
        us.down=false;await policy.verify(c,item,url);assert.equal(await now(),primary);
        rows.find(x=>x.name==='US 2').quality={rank:95};
        item.policy=policy.normalize({mode:'automatic',region:'US'});
        write(item.policy,true);await c.call('PUT','/configs?force=true',{path:file});
        await policy.verify(c,item,url);assert.equal(await now(),'US 2');
        console.log('verified manual failover, restart, return and scored selection passed');
        console.log('isolated kernel: provider isolation, preferred region, fallback, recovery, reload and restart passed');
    } finally {
        if(core && core.exitCode==null){const exited=once(core,'exit');core.kill();await exited;}
        for(const s of servers){s.closeAllConnections();s.close();}
        fs.rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:200});
    }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
