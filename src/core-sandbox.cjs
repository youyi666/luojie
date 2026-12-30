'use strict';
// Validate a verified release without sharing the active process, cache, ports or TUN.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const proc = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const yaml = require('js-yaml');
const { PATHS, RESERVED_PORTS, LEGACY_PORT } = require('./settings.cjs');
const integrity = require('./integrity.cjs');
const { restrict } = require('./private-data.cjs');
const { staticCheck, checkResult } = require('./validate.cjs');
const network = require('./net.cjs');

function assertFile(file) {
    if (!fs.lstatSync(file).isFile()) throw new Error('需要普通文件');
}

function verifyCandidate(file, hash) {
    assertFile(file);
    if (crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== hash)
        throw new Error('候选内核 SHA-256 不匹配');
}

function copyRuntime(dir, doc) {
    for (const name of Object.keys(integrity.pins)) {
        if (name === 'mihomo.exe') continue;
        const dest = path.join(dir, name);
        fs.copyFileSync(path.join(PATHS.runtime, name), dest, fs.constants.COPYFILE_EXCL);
        integrity.verify(dest, name);
    }
    if (doc['rule-providers'] || doc['geo-auto-update'] || doc['external-ui'] || doc['geox-url'])
        throw new Error('不支持在线资源');
    if (!fs.lstatSync(PATHS.providers).isDirectory()) throw new Error('订阅目录异常');
    fs.mkdirSync(path.join(dir, 'providers'), {mode:0o700});
    for (const [id, provider] of Object.entries(doc['proxy-providers'] || {})) {
        if (!/^[a-z0-9_-]+$/i.test(id) || provider.type !== 'file' || provider.url ||
            provider.path !== './providers/' + id + '.yaml') throw new Error('只允许本机订阅缓存');
        const src = path.join(PATHS.providers, id + '.yaml');
        assertFile(src);
        fs.copyFileSync(src, path.join(dir, provider.path), fs.constants.COPYFILE_EXCL);
    }
}

// Keep routing and resolution, but opt in to known top-level keys only. In particular
// do not inherit listeners, pipes, tunnels, external UI, DNS binding or an inbound port.
function isolatedConfig(doc, {mixedPort, controllerPort, secret}) {
    const config = {
        'mixed-port': mixedPort, 'bind-address': '127.0.0.1', 'allow-lan': false,
        'external-controller': '127.0.0.1:' + controllerPort, secret,
        'external-controller-cors': {'allow-origins': [], 'allow-private-network': false},
        tun: {enable: false}, 'geo-auto-update': false, 'log-level': 'silent', mode: 'rule',
        profile: {'store-selected': false, 'store-fake-ip': false},
    };
    for (const key of ['ipv6', 'unified-delay', 'tcp-concurrent', 'find-process-mode', 'sniffer',
        'hosts', 'proxies', 'proxy-providers', 'proxy-groups', 'rules', 'dns'])
        if (Object.hasOwn(doc, key)) config[key] = doc[key];
    delete config.dns.listen;
    for (const provider of Object.values(config['proxy-providers'] || {}))
        provider['health-check'] = {enable: false};
    for (const group of config['proxy-groups'] || []) if (group.url) group.lazy = true;
    return yaml.dump(config, {noRefs: true, lineWidth: -1});
}

async function unusedPort(excluded) {
    for (let i = 0; i < 10; i++) {
        const port = await new Promise((resolve, reject) => {
            const server = net.createServer(socket => socket.destroy());
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                const n = server.address().port;
                server.close(() => resolve(n));
            });
        });
        if (!excluded.has(port)) { excluded.add(port); return port; }
    }
    throw new Error('无法分配隔离端口');
}

async function runCandidate(exe, options, ports, version, test) {
    const child = proc.spawn(exe, ['-d', '.', '-f', 'trial.yaml'], {...options, stdio: 'ignore'});
    let closed = false;
    const ended = new Promise(resolve => {
        child.on('error', () => { closed = true; });
        child.once('close', () => { closed = true; resolve(); });
    });
    try {
        const client = network.controller(ports);
        const deadline = Date.now() + 30000;
        while (!closed && Date.now() < deadline) {
            const info = await client.version(600).catch(() => null);
            if (info) {
                if (info.version !== version) throw new Error('隔离内核版本与发行版不符');
                if (await network.tcpOpen(ports.mixedPort) && !closed) {
                    const result = await test({client, mixedPort: ports.mixedPort});
                    if (closed) throw new Error('隔离内核提前退出');
                    return result;
                }
            }
            await sleep(100);
        }
        throw new Error('隔离内核未就绪');
    } finally {
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await ended;
    }
}

async function preflight({bin, sha256, version, settings, test}) {
    let dir;
    let stage = '候选内核 SHA-256 校验';
    try {
        if (!/^[0-9a-f]{64}$/.test(sha256) || !/^v\d+\.\d+\.\d+$/.test(version) || typeof test !== 'function')
            throw new Error('参数无效');
        verifyCandidate(bin, sha256);
        stage = '现有安装完整性校验';
        integrity.verifyRuntime();
        stage = '隔离目录保护';
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luojie-check-'));
        restrict(dir);
        const exe = path.join(dir, 'mihomo.exe');
        fs.copyFileSync(bin, exe, fs.constants.COPYFILE_EXCL);
        stage = '本地配置与订阅校验';
        assertFile(PATHS.config);
        const bytes = fs.readFileSync(PATHS.config);
        const text = bytes.toString('utf8');
        if (staticCheck(text).length) throw new Error('配置未通过静态检查');
        const doc = yaml.load(text);
        copyRuntime(dir, doc);
        fs.writeFileSync(path.join(dir, 'check.yaml'), bytes, {flag: 'wx', mode: 0o600});
        // Omit inherited proxy, controller, certificate logging and process override variables.
        const env = {TEMP: dir, TMP: dir, TMPDIR: dir};
        if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
        const options = {cwd: dir, windowsHide: true, env};
        stage = '候选内核配置检查 (-t)';
        verifyCandidate(exe, sha256);
        const check = await new Promise(resolve => proc.execFile(exe, ['-t', '-d', '.', '-f', 'check.yaml'],
            {...options, timeout: 60000, killSignal: 'SIGKILL'}, (error, stdout, stderr) =>
                resolve(checkResult({error, stdout, stderr, status: error ? error.code : 0}, 60000))));
        if (!check.ok) throw new Error('配置检查未通过');
        stage = '隔离启动与线路验证';
        const excluded = new Set([...RESERVED_PORTS, LEGACY_PORT, settings.mixedPort, settings.controllerPort,
            settings.uiPort, settings.aiGuard?.port, settings.aiGuard?.probePort].map(Number));
        const ports = {mixedPort: await unusedPort(excluded), controllerPort: await unusedPort(excluded),
            secret: crypto.randomBytes(32).toString('hex')};
        const trial = isolatedConfig(doc, ports);
        if (staticCheck(trial).length) throw new Error('隔离配置检查失败');
        fs.writeFileSync(path.join(dir, 'trial.yaml'), trial, {flag: 'wx', mode: 0o600});
        verifyCandidate(exe, sha256);
        const result = await runCandidate(exe, options, ports, version, test);
        stage = '预检期间配置一致性校验';
        if (!bytes.equals(fs.readFileSync(PATHS.config))) throw new Error('配置已变化');
        verifyCandidate(bin, sha256);
        return result;
    } catch {
        // Never forward parser errors, process output, paths or node names to daemon logs.
        throw new Error(stage + '失败');
    } finally {
        if (dir) {
            try { await fs.promises.rm(dir, {recursive: true, force: true, maxRetries: 8, retryDelay: 100}); }
            catch { throw new Error('无法清理预检临时目录'); }
        }
    }
}

module.exports = { preflight };
