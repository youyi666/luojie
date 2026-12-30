'use strict';
// Isolated core with only loopback probes, no system proxy or TUN.
const {spawn}=require('node:child_process'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{once}=require('node:events');
const {PATHS}=require('../src/settings.cjs'),{controller}=require('../src/net.cjs');
const assert=require('node:assert/strict');
async function check(){
    const server=require('node:net').createServer().listen(0,'127.0.0.1');
    await once(server,'listening');
    const controllerPort=server.address().port, secret=require('node:crypto').randomUUID();
    server.close();await once(server,'close');
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adp-pool-test-'));
    const config={secret,'external-controller':'127.0.0.1:'+controllerPort,profile:{'store-selected':true},
        proxies:[{name:'a',type:'direct'},{name:'b',type:'direct'}],
        'proxy-groups':[{name:'PROJECT_AUTO',type:'url-test',proxies:['a','b'],url:'http://127.0.0.1:1/',interval:600},{name:'PROJECT_PROXY',type:'select',proxies:['PROJECT_AUTO','a']}],
        rules:['MATCH,REJECT']};
    fs.writeFileSync(path.join(dir,'config.yaml'),JSON.stringify(config));
    const child=spawn(PATHS.bin,['-d',dir],{windowsHide:true,stdio:'ignore'});
    try{
        const c=controller({controllerPort,secret});
        for(let i=0;i<60;i++){if(await c.version().catch(()=>false))break;await new Promise(r=>setTimeout(r,100));}
        const before=(await c.proxies()).proxies;
        assert.ok(!before.PROJECT_AUTO.fixed);
        await c.select('PROJECT_PROXY','a');
        await c.select('PROJECT_AUTO',before.PROJECT_AUTO.now);
        assert.equal((await c.proxy('PROJECT_AUTO')).fixed,before.PROJECT_AUTO.now);
        await c.call('PUT','/configs?force=true',{path:path.join(dir,'config.yaml')},15000);
        const pinned=(await c.proxies()).proxies;
        assert.ok(pinned.PROJECT_AUTO.fixed);
        await c.select('PROJECT_PROXY','PROJECT_AUTO');
        const {restoreSelections}=require('../src/computer.cjs');
        await restoreSelections(c,pinned);
        assert.equal((await c.proxy('PROJECT_PROXY')).now,'a');
        assert.ok(!(await c.proxy('PROJECT_AUTO')).fixed);
        await restoreSelections(c,(await c.proxies()).proxies);
        assert.ok(!(await c.proxy('PROJECT_AUTO')).fixed);
        console.log('独立内核验证通过，自动组已解除固定，手选线路保留。');
    }finally{
        if(child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}
        if(path.dirname(dir)===path.resolve(os.tmpdir()) && path.basename(dir).startsWith('adp-pool-test-'))fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
    }
}
check().catch(e=>{console.error(e.message);process.exitCode=1;});
