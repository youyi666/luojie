'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),net=require('net');
const {SOURCES,sampleIdentity}=require('../src/exit-identity.cjs');
const expected='8.8.8.8';
const publicIp=ip=>net.isIPv4(ip)&&!ip.startsWith('10.')&&!ip.startsWith('127.');
const ok=body=>({status:200,body});
test('家里串行模式同一时刻只有一个来源请求，身份异议不启动下一个来源',async()=>{
    let active=0,maxActive=0;
    const f=fixture({ipify:async()=>{active++;maxActive=Math.max(maxActive,active);await new Promise(r=>setImmediate(r));active--;return ok(expected);},
        amazon:async()=>{active++;maxActive=Math.max(maxActive,active);await new Promise(r=>setImmediate(r));active--;return ok(expected);}});
    assert.equal((await sampleIdentity({expectedIp:expected},{...f,serial:true})).ip,expected);
    assert.equal(maxActive,1);assert.deepEqual(f.calls,['ipify','amazon']);
    const changed=fixture({ipify:ok('1.1.1.1'),amazon:ok(expected)});
    await assert.rejects(sampleIdentity({expectedIp:expected},{...changed,serial:true}),e=>e.kind==='identity');
    assert.deepEqual(changed.calls,['ipify']);
});
function fixture(responses){
    const calls=[];
    return {calls,publicIp,get:async url=>{
        const source=SOURCES.find(source=>source.url===url).id;calls.push(source);
        const response=responses[source];
        if(response instanceof Error)throw response;
        return typeof response==='function'?response():response;
    }};
}

test('原双来源并发且成功时不访问备用，返回顺序稳定的来源信息',async()=>{
    let resolveFirst,resolveSecond;
    const f=fixture({ipify:()=>new Promise(r=>resolveFirst=r),amazon:()=>new Promise(r=>resolveSecond=r)});
    const pending=sampleIdentity({expectedIp:expected},f);
    await new Promise(r=>setImmediate(r));
    assert.deepEqual(f.calls,['ipify','amazon']);
    resolveSecond(ok(expected));resolveFirst(ok(expected+'\n'));
    assert.deepEqual(await pending,{ip:expected,sources:['ipify','amazon'],sourceWarnings:[]});
});

test('ipify 403 时 Amazon 和 Cloudflare 一致才通过，保留检测服务异常信息',async()=>{
    const f=fixture({ipify:{status:403,body:'private-response'},amazon:ok(expected),cloudflare:ok('fl=abc\nip='+expected+'\ncolo=AAA\n')});
    assert.deepEqual(await sampleIdentity({expectedIp:expected},f),{ip:expected,sources:['amazon','cloudflare'],
        sourceWarnings:[{source:'ipify',status:403,errorCode:'HTTP_STATUS'}]});
    assert.deepEqual(f.calls,['ipify','amazon','cloudflare']);
});

test('两个主来源均失败时，备用来源独自成功也不能放行',async()=>{
    const f=fixture({ipify:{status:403},amazon:new Error('private-password'),cloudflare:ok('ip='+expected)});
    await assert.rejects(sampleIdentity({expectedIp:expected},f),e=>e.code==='INSUFFICIENT_SOURCES'&&/两个独立来源/.test(e.message));
    assert.deepEqual(f.calls,['ipify','amazon','cloudflare']);
});

test('主来源出现有效不同 IP 立即拒绝，不用备用多数掩盖变化',async()=>{
    const f=fixture({ipify:ok(expected),amazon:ok('1.1.1.1'),cloudflare:ok('ip='+expected)});
    await assert.rejects(sampleIdentity({expectedIp:expected},f),e=>e.kind==='identity'&&/不一致/.test(e.message));
    assert.deepEqual(f.calls,['ipify','amazon']);
});

test('双方一致但均为非认可出口时拒绝，不查询备用',async()=>{
    const f=fixture({ipify:ok('1.1.1.1'),amazon:ok('1.1.1.1')});
    await assert.rejects(sampleIdentity({expectedIp:expected},f),e=>e.kind==='identity'&&/IP 变化/.test(e.message));
    assert.deepEqual(f.calls,['ipify','amazon']);
});

test('有效地址变化不等待尚未完成的另一个主请求',async()=>{
    let finish;
    const f=fixture({ipify:ok('1.1.1.1'),amazon:()=>new Promise(r=>finish=r)});
    try {await assert.rejects(sampleIdentity({expectedIp:expected},f),e=>e.kind==='identity');}
    finally {finish(ok(expected));}
    assert.deepEqual(f.calls,['ipify','amazon']);
});

test('备用与成功主来源不一致时也立即拒绝',async()=>{
    const f=fixture({ipify:{status:403},amazon:ok(expected),cloudflare:ok('ip=1.1.1.1')});
    await assert.rejects(sampleIdentity({expectedIp:expected},f),e=>e.kind==='identity'&&/不一致/.test(e.message));
});

test('Cloudflare 必须存在唯一、严格的有效 ip 字段',async()=>{
    for(const body of ['ip='+expected+'\nip='+expected,'ip='+expected+'\n IP =1.1.1.1','ip=not-an-ip','ip=','ip=127.0.0.1','ip= '+expected,'private='+expected]){
        const f=fixture({ipify:{status:403},amazon:ok(expected),cloudflare:ok(body)});
        await assert.rejects(sampleIdentity({expectedIp:expected},f),e=>e.code==='INSUFFICIENT_SOURCES');
    }
});

test('任一合法 IPv6 响应视为身份异常，不忽略后靠备用通过',async()=>{
    const f=fixture({ipify:ok('2606:4700:4700::1111'),amazon:ok(expected),cloudflare:ok('ip='+expected)});
    await assert.rejects(sampleIdentity({expectedIp:expected},f),e=>e.kind==='identity'&&/IPv6/.test(e.message));
    assert.deepEqual(f.calls,['ipify','amazon']);
    const reserve=fixture({ipify:{status:403},amazon:ok(expected),cloudflare:ok('ip=2606:4700:4700::1111')});
    await assert.rejects(sampleIdentity({expectedIp:expected},reserve),e=>e.kind==='identity');
});

test('未填认可地址仍必须有两个一致来源，冲突不通过',async()=>{
    const f=fixture({ipify:ok(expected),amazon:ok(expected)});
    assert.equal((await sampleIdentity({},f)).ip,expected);
    await assert.rejects(sampleIdentity({},fixture({ipify:ok(expected),amazon:ok('1.1.1.1')})),e=>e.kind==='identity');
});

test('错误消息、未知错误码和原始正文不会泄漏至成功诊断或失败对象',async()=>{
    const secret='PRIVATE_PASSWORD_IN_ERROR';
    const failure=Object.assign(new Error('http://user:'+secret+'@proxy'),{code:secret});
    const result=await sampleIdentity({expectedIp:expected},fixture({ipify:failure,amazon:ok(expected),cloudflare:ok('ip='+expected)}));
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE_PASSWORD|http:\/\/user/);
    assert.equal(result.sourceWarnings[0].errorCode,'TRANSPORT_ERROR');
    let caught;
    try {await sampleIdentity({expectedIp:expected},fixture({ipify:failure,amazon:{status:403,body:secret},cloudflare:ok('ip='+expected)}));}
    catch(e){caught=e;}
    assert.ok(caught);
    assert.doesNotMatch(JSON.stringify({message:caught.message,...caught}),/PRIVATE_PASSWORD|http:\/\/user/);
});

test('注入请求永不完成时仍有有界超时，不无限等待或无限重试',async()=>{
    const f=fixture({ipify:()=>new Promise(()=>{}),amazon:ok(expected),cloudflare:ok('ip='+expected)});
    const result=await sampleIdentity({expectedIp:expected},{...f,timeoutMs:5});
    assert.deepEqual(result.sources,['amazon','cloudflare']);
    assert.equal(result.sourceWarnings[0].errorCode,'SOURCE_TIMEOUT');
    assert.deepEqual(f.calls,['ipify','amazon','cloudflare']);
});

test('allowSingleSource 模式：单源可信且无异议时直接通过，双主源均超时才启用备用，任何陌生冲突 IP 仍立即报警',async()=>{
    const singlePrimary=fixture({ipify:new Error('ETIMEDOUT'),amazon:ok(expected),cloudflare:()=>new Promise(()=>{})});
    const r1=await sampleIdentity({expectedIp:expected,allowSingleSource:true},singlePrimary);
    assert.equal(r1.ip,expected);
    assert.deepEqual(r1.sources,['amazon']);
    assert.deepEqual(singlePrimary.calls,['ipify','amazon'],'已有可信主源通过时不额外阻塞等待第三源');

    const reserveOnly=fixture({ipify:new Error('ETIMEDOUT'),amazon:{status:502},cloudflare:ok('ip='+expected)});
    const r2=await sampleIdentity({expectedIp:'',allowSingleSource:true},reserveOnly);
    assert.equal(r2.ip,expected);
    assert.deepEqual(r2.sources,['cloudflare']);
    assert.equal(r2.sourceWarnings.length,2);

    const conflict=fixture({ipify:ok(expected),amazon:ok('1.1.1.1')});
    await assert.rejects(sampleIdentity({expectedIp:'',allowSingleSource:true},conflict),e=>e.kind==='identity'&&/不一致/.test(e.message));

    const foreign=fixture({ipify:new Error('ETIMEDOUT'),amazon:ok('1.1.1.1')});
    await assert.rejects(sampleIdentity({expectedIp:expected,allowSingleSource:true},foreign),e=>e.kind==='identity'&&/IP 变化/.test(e.message));
});
