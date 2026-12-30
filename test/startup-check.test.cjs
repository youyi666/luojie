'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path');
const { createStartupCheck } = require('../src/startup-check.cjs');
const { DEFAULTS } = require('../src/settings.cjs');
function fixture() {
    const root = path.join('C:', 'test-luojie');
    const paths = { root, data: path.join(root, 'data'), runtime: path.join(root, 'data', 'runtime'), bin: path.join(root, 'bin', 'mihomo.exe'), providers: path.join(root, 'data', 'runtime', 'providers') };
    const present = new Set([root, paths.data, paths.bin, path.join(paths.runtime, 'Country.mmdb'), path.join(paths.runtime, 'geoip.dat'), path.join(paths.runtime, 'geosite.dat'), path.join(paths.providers, 'sub_aaaaaa.yaml')]);
    const settings = { ...DEFAULTS, secret: 'controller-private-secret', residential: { enabled: true, node: 'fixed', expectedIp: '203.0.113.8', scope: 'ai' },
        customProxies: [{ name: 'fixed', server: 'proxy.example', port: 1234, username: 'private-account', password: 'private-password' }],
        aiGuard: { enabled: true, node: 'fixed', expectedIp: '203.0.113.8' } };
    const deps = { paths, exists: file => present.has(file), access: () => {}, platform: 'win32', nodeVersion: '22.0.0', elevated: async () => true,
        subscriptions: () => [{ id: 'sub_aaaaaa', enabled: true, url: 'https://subscription.invalid/?token=private-token' }],
        live: async () => ({ guard: { allowed: true }, computer: { active: true, phase: 'on' } }) };
    return { settings, deps, paths, present, inspect: () => createStartupCheck(deps)(settings) };
}
test('完整环境返回就绪，不泄露订阅凭据或代理密码，不改写设置', async () => {
    const f = fixture(), before = JSON.stringify(f.settings);
    const view = await f.inspect(); assert.equal(view.ready, true); assert.equal(view.configurationReady, true);
    for (const secret of ['controller-private-secret', 'private-account', 'private-password', 'private-token']) assert.equal(JSON.stringify(view).includes(secret), false);
    assert.equal(JSON.stringify(f.settings), before);
});
test('首次使用明确指出缺内核、数据和订阅；独立出口为可选项不阻塞启动检查', async () => {
    const f = fixture(); f.present.clear(); f.deps.subscriptions = () => []; delete f.settings.residential; f.settings.aiGuard = { enabled: false };
    const view = await f.inspect(); assert.equal(view.ready, false);
    for (const [id, target] of [['engine', 'environment'], ['subscriptions', 'subscriptions']]) {
        const item = view.checks.find(c => c.id === id); assert.equal(item.status, 'missing'); assert.equal(item.action.target, target);
    }
    const aiItem = view.checks.find(c => c.id === 'ai-exit');
    assert.equal(aiItem.status, 'info');

    const readyNoIp = fixture(); delete readyNoIp.settings.residential; readyNoIp.settings.aiGuard = { enabled: false };
    const readyView = await readyNoIp.inspect();
    assert.equal(readyView.ready, true);
    assert.equal(readyView.configurationReady, true);
});
test('默认 MMDB 模式不能用单独的 geoip.dat 代替 Country.mmdb', async () => {
    const f = fixture(); f.present.delete(path.join(f.paths.runtime, 'Country.mmdb')); f.present.add(path.join(f.paths.runtime, 'geoip.dat'));
    assert.equal((await f.inspect()).checks.find(c => c.id === 'engine').status, 'missing');
});
test('缺少内核校验要求的 geoip.dat 时指出文件名', async () => {
    const f = fixture(); f.present.delete(path.join(f.paths.runtime, 'geoip.dat'));
    const item = (await f.inspect()).checks.find(c => c.id === 'engine');
    assert.equal(item.status, 'missing'); assert.match(item.message, /geoip\.dat/);
});
test('订阅未启用或缺缓存时提示导入与更新，不把仅保存的链接当成可用线路', async () => {
    const f = fixture(); f.deps.subscriptions = () => [{ id: 'sub_aaaaaa', enabled: false }];
    assert.match((await f.inspect()).checks.find(c => c.id === 'subscriptions').message, /尚无启用/);
    f.deps.subscriptions = () => [{ id: 'sub_bbbbbb', enabled: true }];
    assert.match((await f.inspect()).checks.find(c => c.id === 'subscriptions').message, /缓存/);
});
test('独立出口缺密码或认可 IP 不合法时列出缺项，保护策略不同步也不能通过', async () => {
    const f = fixture(); f.settings.customProxies[0].password = ''; f.settings.residential.expectedIp = '127.0.0.1';
    const item = (await f.inspect()).checks.find(c => c.id === 'ai-exit'); assert.match(item.message, /密码/); assert.match(item.message, /认可出口 IP/); assert.equal(item.status, 'missing');
    f.settings.customProxies[0].password = 'private-password'; f.settings.residential.expectedIp = '203.0.113.9';
    assert.match((await f.inspect()).checks.find(c => c.id === 'ai-exit').message, /不一致/);
});
test('手动暂停与未恢复事务提供操作入口，检查本身不尝试解除暂停', async () => {
    const f = fixture(); let reads = 0;
    f.deps.live = async () => { reads++; return { guard: { allowed: false, reason: '用户手动暂停了 AI 连接' }, computer: { phase: 'recovery' } }; };
    const view = await f.inspect(); assert.equal(reads, 1); assert.equal(view.configurationReady, true); assert.equal(view.ready, false);
    assert.equal(view.checks.find(c => c.id === 'recovery').action.target, 'computer');
    assert.match(view.checks.find(c => c.id === 'ai-connection').message, /手动暂停/);
});
test('权限、目录可写性、Node 版本及错误端口都有明确提示', async () => {
    const f = fixture(); f.deps.elevated = async () => false; f.deps.nodeVersion = '18.0.0'; f.deps.access = () => { throw new Error('denied'); }; f.settings.mixedPort = 7897;
    const view = await f.inspect();
    for (const id of ['runtime', 'storage', 'network-config']) assert.equal(view.checks.find(c => c.id === id).status, 'missing');
    assert.match(view.checks.find(c => c.id === 'permissions').message, /桌面/);
});
test('系统代理或应用代理已开启时，网络开关如实提示且不误导开启全机接管', async () => {
    const f = fixture();
    delete f.settings.residential;
    f.settings.aiGuard = { enabled: false };
    f.deps.live = async () => ({ guard: { allowed: true }, computer: { active: false, phase: 'off' }, applications: { managed: true } });
    const view = await f.inspect();
    assert.match(view.checks.find(c => c.id === 'network-state').message, /系统代理已开启/);
});
