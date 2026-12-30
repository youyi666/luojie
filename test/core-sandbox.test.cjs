'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const proc = require('node:child_process');
const { EventEmitter } = require('node:events');
const yaml = require('js-yaml');
const { PATHS, DEFAULTS } = require('../src/settings.cjs');
const { renderConfig } = require('../src/config_builder.cjs');
const integrity = require('../src/integrity.cjs');
const network = require('../src/net.cjs');
const { preflight } = require('../src/core-sandbox.cjs');

// Generated synthetic profile, mock kernel and mock controller. No live service or subscription.
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-fixture-'));
    const saved = {...PATHS};
    Object.assign(PATHS, {runtime: root, providers: path.join(root, 'providers'), config: path.join(root, 'config.yaml')});
    t.after(() => {
        Object.assign(PATHS, saved);
        fs.rmSync(root, {recursive: true, force: true});
    });
    const settings = {...DEFAULTS, fullComputer:true, secret:crypto.randomBytes(16).toString('hex')};
    const doc = yaml.load(renderConfig({settings, providers:[{id:'sample'}], tools:[], cnRules:[], proxyRules:[]}));
    doc.dns.listen = '127.0.0.1:5533';
    doc.listeners = [{name:'test', type:'http', port:1234}];
    doc['socks-port'] = 1235;
    doc['external-controller-pipe'] = 'test-pipe';
    const save = () => fs.writeFileSync(PATHS.config, yaml.dump(doc));
    save();
    fs.mkdirSync(PATHS.providers);
    fs.writeFileSync(path.join(PATHS.providers,'sample.yaml'), 'proxies: []');
    const geo = Object.keys(integrity.pins).filter(name => name !== 'mihomo.exe');
    for (const name of geo) fs.writeFileSync(path.join(root,name), name);
    const bin = path.join(root, 'candidate.exe');
    fs.writeFileSync(bin,'synthetic candidate');
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(bin)).digest('hex');
    const options = {bin, sha256, version:'v1.20.1', settings, test:async () => 'verified'};
    const state = {geo, root, options, doc, save, version:options.version};
    state.baseline = t.mock.method(integrity,'verifyRuntime',() => {});
    state.copies = t.mock.method(integrity,'verify',(file,name) => assert.equal(fs.readFileSync(file,'utf8'),name));
    state.check = t.mock.method(proc,'execFile',(exe,args,opts,done) => {
        state.temp = opts.cwd;
        state.checked = fs.readFileSync(path.join(opts.cwd,args.at(-1)), 'utf8');
        if (state.corrupt) fs.appendFileSync(exe,'changed');
        done(null, state.failCheck ? 'synthetic private output' : 'test is successful', '');
    });
    state.start = t.mock.method(proc,'spawn',(exe,args,opts) => {
        state.started = yaml.load(fs.readFileSync(path.join(opts.cwd,args.at(-1)),'utf8'));
        state.cache = fs.readFileSync(path.join(opts.cwd,'providers','sample.yaml'),'utf8');
        const child = Object.assign(new EventEmitter(), {pid:12345, exitCode:null, signalCode:null});
        child.kill = () => { state.stopped = true; child.emit('close'); return true; };
        return child;
    });
    t.mock.method(network,'tcpOpen',async port => port === state.ports.mixedPort);
    t.mock.method(network,'controller',ports => {
        state.ports = ports;
        return {version:async () => ({version:state.version})};
    });
    return state;
}

test('preflight checks the original profile, starts only on isolated ports and returns the probe result', async t => {
    const s = fixture(t);
    const original = fs.readFileSync(PATHS.config,'utf8');
    const result = await preflight({...s.options, test:async ({client,mixedPort}) => ({mixedPort, ...await client.version()})});
    const {mixedPort, controllerPort, secret} = s.ports;
    assert.deepEqual(result, {mixedPort,version:s.options.version});
    assert.equal(s.baseline.mock.callCount(),1);
    assert.equal(s.copies.mock.callCount(), s.geo.length);
    assert.equal(s.checked,original);
    assert.equal(s.check.mock.calls[0].arguments[1][0],'-t');
    assert.equal(s.check.mock.calls[0].arguments[2].env.HTTP_PROXY,undefined);
    assert.equal(s.start.mock.calls[0].arguments[2].cwd,s.temp);
    assert.equal(s.start.mock.calls[0].arguments[2].stdio,'ignore');
    assert.notEqual(s.start.mock.calls[0].arguments[0],s.options.bin);
    assert.notEqual(s.temp,s.root);
    assert.equal(new Set([mixedPort,controllerPort,DEFAULTS.mixedPort,DEFAULTS.controllerPort]).size,4);
    assert.notEqual(secret,s.doc.secret);
    assert.equal(s.started.secret,secret);
    assert.equal(s.started['external-controller'],'127.0.0.1:' + controllerPort);
    assert.equal(s.started['mixed-port'],mixedPort);
    assert.equal(s.started['allow-lan'],false);
    assert.equal(s.started['bind-address'],'127.0.0.1');
    assert.deepEqual(s.started.tun,{enable:false});
    for (const key of ['listeners','socks-port','external-controller-pipe']) assert.equal(s.started[key],undefined);
    assert.equal(s.started.dns.listen,undefined);
    assert.deepEqual(s.started.dns.nameserver,s.doc.dns.nameserver);
    assert.deepEqual(s.started.rules,s.doc.rules);
    assert.deepEqual(s.started['proxy-groups'].map(g=>g.name),s.doc['proxy-groups'].map(g=>g.name));
    assert.equal(s.started['proxy-providers'].sample['health-check'].enable,false);
    assert.equal(s.cache,'proxies: []');
    assert.equal(fs.readFileSync(PATHS.config,'utf8'),original);
    assert.ok(s.stopped);
    assert.ok(!fs.existsSync(s.temp));
});

test('preflight requires the supplied hash and existing runtime integrity before any execution', async t => {
    const s = fixture(t);
    await assert.rejects(preflight({...s.options,sha256:'0'.repeat(64)}), /SHA-256/);
    await assert.rejects(preflight({...s.options,bin:s.root}), /SHA-256/);
    s.baseline.mock.mockImplementation(() => { throw new Error('failure'); });
    await assert.rejects(preflight(s.options), /完整性/);
    assert.equal(s.check.mock.callCount(),0);
    assert.equal(s.start.mock.callCount(),0);
});

test('preflight rejects provider path traversal and remote providers before configuration test', async t => {
    const s = fixture(t);
    s.doc['proxy-providers'].sample.path = '../outside.yaml';
    s.save();
    await assert.rejects(preflight(s.options), /本地配置/);
    s.doc['proxy-providers'].sample.type = 'http';
    s.save();
    await assert.rejects(preflight(s.options), /本地配置/);
    assert.equal(s.check.mock.callCount(),0);
    assert.equal(s.start.mock.callCount(),0);
});

test('preflight refuses failed -t or candidate substitution and removes private files', async t => {
    const s = fixture(t);
    s.failCheck = true;
    await assert.rejects(preflight(s.options), /^Error: 候选内核配置检查 \(-t\)失败$/);
    assert.ok(!fs.existsSync(s.temp));
    s.failCheck = false;
    s.corrupt = true;
    await assert.rejects(preflight(s.options));
    assert.equal(s.start.mock.callCount(),0);
    assert.ok(!fs.existsSync(s.temp));
});

test('version mismatch and failing probes both terminate the child without disclosing raw errors', async t => {
    const s = fixture(t);
    const probe = t.mock.fn(async () => { throw new Error('synthetic private output'); });
    s.version = 'v1.18.1';
    await assert.rejects(preflight({...s.options,test:probe}), /隔离启动/);
    assert.equal(probe.mock.callCount(),0);
    assert.ok(s.stopped);
    assert.ok(!fs.existsSync(s.temp));
    s.version = s.options.version;
    s.stopped = false;
    await assert.rejects(preflight({...s.options,test:probe}), /^Error: 隔离启动与线路验证失败$/);
    assert.equal(probe.mock.callCount(),1);
    assert.ok(s.stopped);
    assert.ok(!fs.existsSync(s.temp));
});

test('concurrent changes to active profile invalidate preflight without overwriting them', async t => {
    const s = fixture(t);
    const test = async () => { fs.appendFileSync(PATHS.config, '# changed'); return true; };
    await assert.rejects(preflight({...s.options,test}), /一致性/);
    assert.match(fs.readFileSync(PATHS.config,'utf8'), /# changed$/);
    assert.ok(s.stopped);
    assert.ok(!fs.existsSync(s.temp));
});
