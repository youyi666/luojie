'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {controller} = require('../src/net.cjs');

const name = '测试 节点/A +?#';
const id = 'source/1';
const leaf = {name, type:'VLESS', alive:true, history:[{delay:12}]};
const group = {name:'GROUP', type:'Selector', all:[name], now:name};
const url = 'https://test.invalid/ping?a=1&b=2';
const query = '?url=' + encodeURIComponent(url) + '&timeout=4000';
const providerPath = '/providers/proxies/' + encodeURIComponent(id) + '/' + encodeURIComponent(name);
const directPath = '/proxies/' + encodeURIComponent(name);

async function fixture(t) {
    const calls = [];
    const replies = new Map([
        ['/proxies', {proxies:{GROUP:group}}],
        ['/providers/proxies', {providers:{[id]:{vehicleType:'File',proxies:[leaf]}}}],
        [providerPath, leaf], [providerPath+'/healthcheck'+query, {delay:123}],
        ['/proxies/GROUP',group], ['/proxies/GROUP/delay'+query, {delay:34}],
    ]);
    const server = http.createServer((req,res) => {
        calls.push(req.method+' '+req.url);
        const reply = replies.get(req.url) || {status:404};
        res.writeHead(reply.status || 200, {'Content-Type':'application/json'});
        res.end(JSON.stringify(reply));
    });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    t.after(() => server.close());
    const create = () => controller({controllerPort:server.address().port});
    return {client:create(),create,replies,calls};
}

test('legacy merged responses and native group requests never require provider calls', async t => {
    const {client,replies,calls} = await fixture(t);
    const old = {proxies:{GROUP:group,[name]:leaf}};
    replies.set('/proxies',old);
    replies.set(directPath,leaf);
    replies.set(directPath+'/delay'+query,{delay:12});
    assert.deepEqual(await client.proxies(),old);
    assert.deepEqual(await client.proxy(name),leaf);
    assert.deepEqual(await client.delay(name,url,4000),{delay:12});
    assert.deepEqual(await client.proxy('GROUP'),group);
    assert.deepEqual(await client.delay('GROUP',url,4000),{delay:34});
    assert.equal(calls.length,5);
    assert.ok(calls.every(path=>path.startsWith('GET /proxies')));
});

test('new controller combines the split list and reuses a single provider read for overview and lines', async t => {
    const {client,calls} = await fixture(t);
    const [all,providers] = await Promise.all([client.proxies(),client.providers()]);
    assert.deepEqual(all.proxies[name],leaf);
    assert.deepEqual(providers.providers[id].proxies,[leaf]);
    assert.deepEqual(await client.providers(),providers);
    assert.deepEqual(await client.proxy(name),leaf);
    assert.deepEqual(await client.delay(name,url,4000),{delay:123});
    assert.deepEqual(calls, ['GET /proxies','GET /providers/proxies','GET '+providerPath,'GET '+providerPath+'/healthcheck'+query]);
});

test('standalone lookup and delay handle HTTP 404 through the matching provider', async t => {
    const {client,create,calls} = await fixture(t);
    assert.deepEqual(await client.proxy(name),leaf);
    assert.deepEqual(await create().delay(name,url,4000),{delay:123});
    assert.deepEqual(calls, [
        'GET '+directPath,'GET /providers/proxies',
        'GET '+directPath+'/delay'+query,'GET /providers/proxies','GET '+providerPath+'/healthcheck'+query,
    ]);
});

test('watchdog gets fresh data and subscriptions cannot shadow groups or prototype properties', async t => {
    const {client,replies} = await fixture(t);
    const view = replies.get('/providers/proxies');
    view.providers[id].proxies.push({...leaf,name:'GROUP'}, {...leaf,name:'__proto__'});
    view.providers.builtin = {vehicleType:'Compatible',proxies:[leaf]};
    const current = (await client.call('GET','/proxies',null,3000)).proxies;
    assert.deepEqual(current.GROUP,group);
    assert.equal(Object.getPrototypeOf(current),Object.prototype);
    assert.deepEqual(current[name],leaf);
    view.providers[id].proxies = [{...leaf,alive:false}];
    const updated = (await client.call('GET','/proxies',null,3000)).proxies;
    assert.equal(updated[name].alive,false);
});

test('never retries a real timeout, authorization or upstream failure on another route', async t => {
    const {client,replies,calls} = await fixture(t);
    for (const status of [401,403,503,504]) {
        replies.set(directPath+'/delay'+query,{status});
        await assert.rejects(client.delay(name,url,4000),{statusCode:status});
    }
    assert.equal(calls.length,4);
    replies.set(providerPath+'/healthcheck'+query,{status:504});
    replies.delete(directPath+'/delay'+query);
    await assert.rejects(client.delay(name,url,4000),{statusCode:504});
    assert.equal(calls.length,7);
});

test('missing, ambiguous and inaccessible subscriptions fail closed', async t => {
    const {client,replies,create,calls} = await fixture(t);
    const view = replies.get('/providers/proxies');
    view.providers.other = {vehicleType:'File',proxies:[leaf]};
    const all = (await client.proxies()).proxies;
    assert.equal(Object.hasOwn(all,name),false);
    await assert.rejects(client.delay(name,url,4000), /同名/);
    await assert.rejects(client.proxy('unknown'),{statusCode:404});
    replies.set('/providers/proxies',{status:503});
    await assert.rejects(create().proxies(),{statusCode:503});
    assert.ok(calls.every(path=>!path.includes('healthcheck')));
});
