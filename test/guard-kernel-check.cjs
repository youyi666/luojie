'use strict';
// Real isolated mihomo + fake local HTTP upstream. No subscription, account, or internet request.
const fs=require('fs');const os=require('os');const path=require('path');const http=require('http');const net=require('net');const assert=require('node:assert/strict');const {spawn}=require('child_process');
const {PATHS}=require('../src/settings.cjs');const {controller}=require('../src/net.cjs');
const reserve=()=>new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
async function main(){
    if(!fs.existsSync(PATHS.bin))throw new Error('需要本机 mihomo 内核完成此验收');
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adp-guard-kernel-')),port=await reserve(),control=await reserve(),secret=require('crypto').randomBytes(16).toString('hex');let child,output='',hits=0;
    const server=http.createServer((_req,res)=>{hits++;res.end('FIXED_ROUTE_ONLY');});await new Promise(r=>server.listen(0,'127.0.0.1',r));
    server.on('connect',(_req,s)=>{hits++;s.on('error',()=>{});s.write('HTTP/1.1 200 Connection Established\r\n\r\n');s.once('data',()=>s.end('HTTP/1.1 200 OK\r\nContent-Length: 16\r\nConnection: close\r\n\r\nFIXED_ROUTE_ONLY'));});
    try{
        fs.writeFileSync(path.join(dir,'provider.yaml'),`proxies:\n  - name: fixed.node+[US]\n    type: http\n    server: 127.0.0.1\n    port: ${server.address().port}\n`);
        const file=path.join(dir,'test.yaml');fs.writeFileSync(file,`allow-lan: false\nexternal-controller: 127.0.0.1:${control}\nsecret: ${secret}\nproxy-providers:\n  fake:\n    type: file\n    path: ./provider.yaml\nproxy-groups:\n  - name: AI_EXIT_PIN\n    type: select\n    proxies: [REJECT]\n    filter: '^fixed\\.node\\+\\[US\\]$'\n    use: [fake]\nlisteners:\n  - name: monitor\n    type: http\n    listen: 127.0.0.1\n    port: ${port}\n    proxy: AI_EXIT_PIN\nrules:\n  - MATCH,DIRECT\n`);
        child=spawn(PATHS.bin,['-d',dir,'-f',file],{windowsHide:true,stdio:['ignore','pipe','pipe']});child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
        const client=controller({controllerPort:control,secret});let ready=false;
        for(let i=0;i<80;i++){try{if((await client.proxies()).proxies?.AI_EXIT_PIN?.all?.includes('fixed.node+[US]')){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}
        assert.ok(ready,output.slice(-2000));const group=(await client.proxies()).proxies.AI_EXIT_PIN;assert.equal(group.now,'REJECT');assert.ok(group.all.includes('fixed.node+[US]'));
        await client.select('AI_EXIT_PIN','fixed.node+[US]');
        const result=await new Promise((resolve,reject)=>{const req=http.get({host:'127.0.0.1',port,path:'http://127.0.0.2:9/',headers:{Host:'127.0.0.2:9'}},res=>{let b='';res.on('data',v=>b+=v);res.on('end',()=>resolve({status:res.statusCode,body:b}));});req.on('error',reject);});
        assert.equal(result.body,'FIXED_ROUTE_ONLY',JSON.stringify({result,hits,log:output.slice(-2500)}));assert.equal(hits,1);
        console.log('PASS: real mihomo provider filtering, initial REJECT, explicit pin and forced listener route; no internet or account requests');
    }finally{
        if(child&&child.exitCode===null){const ended=new Promise(r=>child.once('exit',r));child.kill();await ended;}
        await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});
    }
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
