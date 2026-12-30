'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { deflateRawSync } = require('node:zlib');
const { latestRelease, fetchCore, compareVersions } = require('../src/core-release.cjs');

const root = 'https://github.com/MetaCubeX/mihomo/releases';
const platform = 'mihomo-windows-amd64-compatible';
const version = 'v1.20.1', name = `${platform}-${version}.zip`, url = `${root}/download/${version}/${name}`;
const asset = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/2';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const exe = Buffer.alloc(512);
exe.write('MZ');
exe.writeUInt32LE(128, 60);
exe.write('PE', 128);
exe.writeUInt16LE(0x8664, 132);
exe.writeUInt16LE(0x20b, 152);

function archive(content = exe, filename = platform + '.exe') {
    const raw = deflateRawSync(content);
    const local = Buffer.alloc(30 + filename.length);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(filename.length, 26);
    local.write(filename, 30);
    const central = Buffer.alloc(46 + filename.length);
    central.writeUInt32LE(0x02014b50);
    local.copy(central, 6, 4, 28);
    central.write(filename, 46);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(central.length, 12);
    end.writeUInt32LE(local.length + raw.length, 16);
    return Buffer.concat([local, raw, central, end]);
}
const zip = archive();
function metadata(bytes = zip) {
    return {
        tag_name: version, html_url: `${root}/tag/${version}`, draft: false, prerelease: false,
        assets: [{ name, state: 'uploaded', size: bytes.length, digest: 'sha256:' + sha(bytes), browser_download_url: url }]
    };
}

// 仅替换传输层，保留真实的跳转判断、逐块读取、校验和解压逻辑。
function github(t) {
    const queue = [], seen = [];
    t.mock.method(https, 'get', (target, options, onResponse) => {
        seen.push({ url: target.href, headers: options.headers });
        assert.ok(queue.length, '发生了多余的请求');
        const reply = queue.shift();
        const req = new EventEmitter();
        const res = Readable.from([Buffer.isBuffer(reply) ? reply : Buffer.from(JSON.stringify(reply))]);
        res.statusCode = reply.redirect ? 302 : reply.status || 200;
        res.headers = { location: reply.redirect };
        res.once('close', () => req.emit('close'));
        process.nextTick(() => onResponse(res));
        return req;
    });
    return { queue, seen };
}

test('稳定版按数值比较，识别回退版本，拒绝无效或预发布版本', () => {
    assert.equal(compareVersions('v1.19.35', '1.19.9'), 1);
    assert.equal(compareVersions('v1.19.35', 'v1.20.0'), -1);
    assert.equal(compareVersions('v1.20.0', '2.0.0'), -1);
    assert.equal(compareVersions('1.19.20', 'v1.19.20'), 0);
    for (const invalid of ['v1.2.3-beta', 'v1.2.3+build', '1.2', '1.02.3', '1.2.3/..', null])
        assert.throws(() => compareVersions(version, invalid), /版本号无效/);
});

test('只用官方稳定版的 compatible 包，限制跳转且不传递凭据', async t => {
    const { queue, seen } = github(t);
    const info = metadata();
    info.assets.unshift({ name: 'mihomo-windows-amd64-v3-v1.20.1.zip' });
    queue.push(info, { redirect: asset }, zip);
    const release = await latestRelease({ proxyPort: 12345 });
    assert.deepEqual(release, { version, digest: sha(zip), size: zip.length, url });
    assert.equal(Object.isFrozen(release), true);
    assert.deepEqual(await fetchCore(release, { proxyPort: 12345 }), exe);
    assert.deepEqual(seen.map(r => r.url), ['https://api.github.com/repos/MetaCubeX/mihomo/releases/latest', url, asset]);
    for (const r of seen) assert.deepEqual(Object.keys(r.headers).sort(), ['Accept', 'User-Agent']);
});

test('拒绝伪造发布者、预发布、重复资源和不可信摘要', async t => {
    const { queue } = github(t);
    for (const change of [
        r => r.html_url = 'https://example.org/releases/tag/' + version,
        r => r.prerelease = true, r => r.draft = true, r => r.tag_name = 'v1.2.3-rc1',
        r => r.assets.push(r.assets[0]), r => r.assets[0].name = 'other.zip',
        r => r.assets[0].browser_download_url = url + '?alternate',
        r => r.assets[0].digest = 'sha256:123', r => r.assets[0].digest = null,
        r => r.assets[0].size = 70 * 1024 * 1024, r => r.assets[0].state = 'new'
    ]) {
        const info = metadata();
        change(info);
        queue.push(info);
        await assert.rejects(latestRelease(), /无效/);
    }
    queue.push({ redirect: asset }, { status: 403 });
    await assert.rejects(latestRelease(), /拒绝/);
    await assert.rejects(latestRelease(), /403/);
});

test('缓存的发布信息需要重新核对，禁止替换下载源、摘要或降级', async t => {
    const { queue, seen } = github(t);
    queue.push(metadata());
    const release = await latestRelease();
    for (const patch of [{ url: 'https://example.org' }, { digest: '0'.repeat(64) }, { version: 'v1.19.8' }]) {
        queue.push(metadata());
        await assert.rejects(fetchCore({ ...release, ...patch }), /不符/);
    }
    assert.ok(seen.every(r => r.url === seen[0].url));
    queue.push(metadata(), zip);
    assert.deepEqual(await fetchCore({ ...release }), exe);
});

test('拒绝跳转到第三方、降级、携带凭据或二次跳转', async t => {
    const { queue } = github(t);
    queue.push(metadata());
    const release = await latestRelease();
    for (const redirect of [
        'https://localhost/', asset.replace('https:', 'http:'), asset.replace('.com/', '.com.example.org/'),
        asset.replace('https://', 'https://user@'), asset.replace('.com/', '.com:8080/'), 'broken'
    ]) {
        queue.push({ redirect });
        await assert.rejects(fetchCore(release), /跳转/);
    }
    queue.push({ redirect: asset }, { redirect: asset });
    await assert.rejects(fetchCore(release), /多次跳转/);
});

test('校验大小与 SHA-256，拒绝篡改、截断和超长包', async t => {
    const { queue } = github(t);
    const modified = Buffer.from(zip);
    modified[31] ^= 1;
    queue.push(metadata(), modified, zip.subarray(0, -1), Buffer.concat([zip, zip]));
    const release = await latestRelease();
    await assert.rejects(fetchCore(release), /SHA-256/);
    await assert.rejects(fetchCore(release), /大小/);
    await assert.rejects(fetchCore(release), /过大/);
});

test('即使摘要正确也拒绝路径、额外条目、异常长度、非 x64 文件', async t => {
    const { queue } = github(t);
    const multiple = archive(), large = archive(), alteredName = archive(), arm = Buffer.from(exe);
    multiple.writeUInt16LE(2, multiple.length - 12);
    large.writeUInt32LE(0xffffffff, 22);
    large.writeUInt32LE(0xffffffff, large.readUInt32LE(large.length - 6) + 24);
    alteredName[30] ^= 1;
    arm.writeUInt16LE(0xaa64, 132);
    for (const bytes of [archive(exe, '../mihomo.exe'), multiple, large, alteredName, archive(arm), Buffer.alloc(64)]) {
        queue.push(metadata(bytes), bytes);
        await assert.rejects(fetchCore(await latestRelease()), /ZIP|x64/);
    }
});
