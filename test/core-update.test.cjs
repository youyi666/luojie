'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const child = require('node:child_process');
const { switchCore, smoke, selectors } = require('../src/core-update.cjs');
const settings = require('../src/settings.cjs');
const { PATHS } = settings;
const release = require('../src/core-release.cjs');
const integrity = require('../src/integrity.cjs');
const net = require('../src/net.cjs');
const mihomo = require('../src/mihomo.cjs');
const win = require('../src/winproc.cjs');

const order = ['prepare', 'stop', 'replace', 'start', 'verify', 'commit'];
function transaction(failure, recoveryFailure = false) {
    const calls = [];
    const ops = Object.fromEntries([...order, 'recover'].map(step => [step, async () => {
        calls.push(step);
        if (step === failure || (step === 'recover' && recoveryFailure)) throw new Error(step);
    }]));
    return { calls, ops };
}

test('switchCore 仅在备份完成后停机，实测通过后提交', async () => {
    const failed = transaction('prepare');
    await assert.rejects(switchCore(failed.ops), /prepare/);
    assert.deepEqual(failed.calls, ['prepare']);
    const good = transaction();
    assert.equal(await switchCore(good.ops), 'upgraded');
    assert.deepEqual(good.calls, order);
});

test('switchCore 停机、替换、启动、验证、提交任一步失败都只回退一次', async () => {
    for (const step of order.slice(1)) {
        const { ops, calls } = transaction(step);
        assert.equal(await switchCore(ops), 'rolled-back');
        assert.deepEqual(calls, [...order.slice(0, order.indexOf(step) + 1), 'recover']);
    }
    await assert.rejects(switchCore(transaction('start', true).ops), /recover/);
});

function controller() {
    const proxies = {
        GLOBAL: { type: 'Selector', now: 'DIRECT' },
        PROJECT_PROXY: { type: 'Selector', now: 'chosen', all: ['chosen', 'other'] },
        auto: { type: 'URLTest', now: 'other', all: ['other'] }
    };
    return { proxies: async () => ({ proxies }), select: async (name, value) => { proxies[name].now = value; } };
}

test('smoke 在指定端口恢复手选线路，仅接受预期的 HTTPS 状态', async () => {
    const client = controller(), choices = await selectors(client);
    assert.deepEqual(choices, [['PROJECT_PROXY', 'chosen']]);
    await client.select('PROJECT_PROXY', 'other');
    const calls = [];
    await smoke({ client, mixedPort: 23001 }, choices, async (url, port) => {
        calls.push([new URL(url).hostname, port]);
        assert.deepEqual(await selectors(client), choices);
        return { status: 200 };
    });
    assert.deepEqual(calls, [['www.gstatic.com', 23001], ['github.com', 23001]]);
    await assert.rejects(smoke({ client }, choices, async () => ({ status: 403 })), /HTTPS/);
    await assert.rejects(smoke({ client }, choices, async () => { throw new Error('test'); }), /HTTPS/);
    await assert.rejects(smoke({ client }, [['auto', 'other']], async () => ({ status: 204 })), /线路/);
    await assert.rejects(smoke({ client, restoreChoices: false }, [['PROJECT_PROXY', 'other']], async () => ({ status: 204 })), /线路/);
    assert.deepEqual(await selectors(client), choices);
    client.select = async () => {};
    await assert.rejects(smoke({ client }, [['PROJECT_PROXY', 'other']], async () => ({ status: 204 })), /线路/);
});

// 仅在临时目录使用合成文本作为两个版本，所有系统进程、网络、DPAPI 和安装路径均隔离。
// 每个用例重载模块以便在计算事务文件路径、解构系统函数之前安装模拟。
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luojie-update-test-'));
    const original = { ...PATHS }, id = require.resolve('../src/core-update.cjs'), saved = require.cache[id];
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const arch = Object.getOwnPropertyDescriptor(process, 'arch');
    const systemRoot = process.env.SystemRoot;
    t.after(() => {
        require.cache[id] = saved;
        Object.assign(PATHS, original);
        Object.defineProperty(process, 'platform', platform);
        Object.defineProperty(process, 'arch', arch);
        if (systemRoot === undefined) delete process.env.SystemRoot;
        fs.rmSync(dir, { recursive: true, force: true });
    });
    for (const [k, file] of Object.entries(original))
        PATHS[k] = path.join(dir, path.relative(original.root, file));
    for (const folder of [PATHS.state, PATHS.providers, PATHS.backups, path.dirname(PATHS.bin)])
        fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(PATHS.config, 'test');
    fs.writeFileSync(PATHS.settings, '{}');
    fs.writeFileSync(PATHS.bin, 'old');
    const state = {
        settings: { ...settings.DEFAULTS }, config: { mode: 'rule', tun: { enable: false } },
        latest: 'v1.20.1', intent: { intent: 'running' }, active: 'old', starts: [], stops: [],
        journal: path.join(PATHS.state, 'core-swap.json'), bytes: () => fs.readFileSync(PATHS.bin, 'utf8')
    };
    const client = controller();
    client.version = async () => ({ version: state.active === 'old' ? 'v1.20.0' : state.latest });
    client.call = async () => state.config;
    const pid = () => state.active === 'old' ? 10001 : 10002;
    const recordPid = () => fs.writeFileSync(PATHS.mihomoPid,
        JSON.stringify({ pid: pid(), path: PATHS.bin, created: new Date().toISOString() }));
    recordPid();
    t.mock.method(settings, 'loadSettings', () => state.settings);
    t.mock.method(win, 'netstat', () => []);
    t.mock.method(win, 'listenerPids', () => state.active ? [pid()] : []);
    t.mock.method(net, 'controller', () => client);
    t.mock.method(net, 'healthy', async () => true);
    t.mock.method(net, 'tcpOpen', async () => Boolean(state.active));
    t.mock.method(net, 'probeViaProxy', async () => ({ status: state.probeError === state.active ? 500 : 204 }));
    t.mock.method(mihomo, 'getIntent', () => state.intent);
    t.mock.method(mihomo, 'setIntent', (intent, reason) => { state.intent = { intent, reason }; });
    t.mock.method(mihomo, 'start', async () => {
        const version = state.bytes();
        state.starts.push(version);
        if (state.startError?.includes(version)) throw new Error('synthetic private output');
        state.active = version;
        state.intent = { intent: 'running' };
        recordPid();
        return { pid: pid() };
    });
    t.mock.method(integrity, 'verify', () => {});
    t.mock.method(integrity, 'verifyRuntime', () => {});
    t.mock.method(require('../src/core-trust.cjs'), 'remember', () => {});
    t.mock.method(release, 'latestRelease', async () => ({ version: state.latest, digest: '0'.repeat(64) }));
    state.fetch = t.mock.method(release, 'fetchCore', async () => Buffer.from('new'));
    t.mock.method(require('../src/core-sandbox.cjs'), 'preflight', async () => state.trial?.());
    t.mock.method(require('node:timers/promises'), 'setTimeout', async () => {});
    t.mock.method(child, 'execFileSync', () => {
        state.stops.push(state.active);
        state.active = null;
        state.afterStop?.();
    });
    Object.defineProperty(process, 'platform', { value: 'win32' });
    Object.defineProperty(process, 'arch', { value: 'x64' });
    process.env.SystemRoot ??= dir;
    delete require.cache[id];
    state.update = require('../src/core-update.cjs').update;
    return state;
}

test('已是当前版本、拟降级、只检查、关闭或受保护的线路均不下载和停机', async t => {
    const s = fixture(t);
    for (const version of ['v1.20.0', 'v1.19.99']) {
        s.latest = version;
        assert.equal((await s.update()).state, 'current');
    }
    s.latest = 'v1.20.1';
    assert.equal((await s.update({ checkOnly: true })).state, 'available');
    s.intent.intent = 'stopped';
    assert.equal((await s.update()).state, 'inactive');
    s.intent.intent = 'running';
    for (const flag of [{ fullComputer: true }, { aiGuard: { enabled: true } }, { residential: { enabled: true } }]) {
        s.settings = { ...settings.DEFAULTS, ...flag };
        assert.equal((await s.update()).state, 'protected');
    }
    s.settings = { ...settings.DEFAULTS };
    for (const config of [{ mode: 'rule', tun: { enable: true } }, { mode: 'global' }]) {
        s.config = config;
        assert.equal((await s.update()).state, 'protected');
    }
    assert.equal(s.fetch.mock.callCount(), 0);
    assert.deepEqual(s.stops, []);
});

test('预检出错或订阅在预检期间变化，保留原进程并清理临时文件', async t => {
    const s = fixture(t);
    s.trial = () => { throw new Error('synthetic private output'); };
    const report = await s.update();
    assert.equal(report.state, 'failed');
    assert.doesNotMatch(JSON.stringify(report), /synthetic private output/);
    s.trial = () => { s.config.tun.enable = true; };
    assert.equal((await s.update()).state, 'failed');
    s.config.tun.enable = false;
    s.trial = () => fs.writeFileSync(path.join(PATHS.providers, 'sample.yaml'), 'changed');
    assert.equal((await s.update()).state, 'failed');
    assert.equal(s.bytes(), 'old');
    assert.deepEqual(s.stops, []);
    assert.equal(fs.existsSync(s.journal), false);
    assert.equal(fs.readdirSync(PATHS.state).some(f => /candidate|\.lock$/.test(f)), false);
});

test('新版正常工作后提交，保留旧版作为备份', async t => {
    const s = fixture(t);
    const result = await s.update({ scheduled: true });
    assert.equal(result.state, 'upgraded');
    assert.equal(s.active, 'new');
    assert.equal(s.bytes(), 'new');
    assert.equal(fs.readFileSync(path.join(PATHS.backups, 'mihomo-previous.exe'), 'utf8'), 'old');
    assert.equal(fs.existsSync(s.journal), false);
});

test('替换前配置变化回退，新版启动或实测失败后恢复旧版文件和进程', async t => {
    const s = fixture(t);
    s.afterStop = () => fs.appendFileSync(PATHS.config, 'changed');
    assert.equal((await s.update()).state, 'rolled-back');
    assert.deepEqual(s.starts, ['old']);
    s.afterStop = null;
    s.startError = ['new'];
    assert.equal((await s.update()).state, 'rolled-back');
    s.startError = null;
    s.probeError = 'new';
    assert.equal((await s.update()).state, 'rolled-back');
    assert.deepEqual(s.starts, ['old', 'new', 'old', 'new', 'old']);
    assert.deepEqual(s.stops, ['old', 'old', 'old', 'new']);
    assert.equal(s.active, 'old');
    assert.equal(s.bytes(), 'old');
    assert.equal(fs.existsSync(s.journal), false);
});

test('用户在停止旧内核期间关闭代理，更新任务不再替用户重新启动', async t => {
    const s = fixture(t);
    s.afterStop = () => { s.intent = { intent: 'stopped', reason: 'user' }; };
    assert.equal((await s.update()).state, 'rolled-back');
    assert.deepEqual(s.starts, []);
    assert.equal(s.active, null);
    assert.equal(s.bytes(), 'old');
    assert.equal(fs.existsSync(s.journal), false);
});

test('回退重启或实测失败保留恢复信息，只检查不重启，下次任务先恢复', async t => {
    const s = fixture(t);
    s.startError = ['new', 'old'];
    assert.equal((await s.update()).state, 'recovery-needed');
    assert.equal(s.bytes(), 'old');
    assert.equal(s.active, null);
    const journal = JSON.parse(fs.readFileSync(s.journal, 'utf8'));
    assert.equal(journal.oldVersion, 'v1.20.0');
    assert.equal(journal.newVersion, 'v1.20.1');
    assert.equal(journal.from, integrity.hash(PATHS.bin));
    s.startError = null;
    assert.equal((await s.update({ checkOnly: true })).state, 'recovery-needed');
    assert.equal(s.active, null);
    assert.equal(fs.existsSync(s.journal), true);
    s.probeError = 'old';
    assert.equal((await s.update()).state, 'recovery-needed');
    assert.equal(fs.existsSync(s.journal), true);
    s.probeError = null;
    assert.equal((await s.update()).state, 'recovered');
    assert.equal(s.active, 'old');
    assert.equal(fs.existsSync(s.journal), false);
    assert.equal(s.fetch.mock.callCount(), 1);
});
