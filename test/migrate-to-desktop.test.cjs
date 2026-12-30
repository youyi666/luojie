'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { planMigration, applyMigration } = require('../scripts/migrate-to-desktop.cjs');

function write(file, content = '{}') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

test('预检只纳入持久化白名单并排除旧进程锁与旧路径启动状态', t => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'luojie-mig-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const oldDir = path.join(base, 'old');
    const newDir = path.join(base, 'desktop', 'app');
    write(path.join(oldDir, 'data', 'settings.json'), '{"matchTarget":"PROJECT_PROXY"}');
    write(path.join(oldDir, 'data', 'subscriptions.json'), '[]');
    write(path.join(oldDir, 'data', 'vault.key'), 'secret-key');
    write(path.join(oldDir, 'data', 'state', 'application-proxy.json'), '{"applied":true}');
    write(path.join(oldDir, 'data', 'state', 'traffic-2026-12-29.json'), '{}');
    write(path.join(oldDir, 'data', 'state', 'daemon.json'), '{"pid":1}');
    write(path.join(oldDir, 'data', 'state', 'windows-integration.json'), '{"startup":{"applied":true}}');
    write(path.join(oldDir, 'data', 'state', 'core-approvals.dpapi'), 'dpapi');
    write(path.join(oldDir, 'data', 'runtime', 'providers', 'sub_abc123.yaml'), 'proxies: []');
    write(path.join(newDir, 'portable.json'), '{"version":"0.4.1"}');

    const plan = planMigration({ fromDir: oldDir, toDir: newDir });
    assert.equal(plan.readyToApply, true);
    assert.equal(plan.targetInstalled, true);
    const rels = plan.items.map(i => i.rel.replace(/\\/g, '/'));
    assert.ok(rels.includes('settings.json'));
    assert.ok(rels.includes('subscriptions.json'));
    assert.ok(rels.includes('vault.key'));
    assert.ok(rels.includes('state/application-proxy.json'));
    assert.ok(rels.includes('state/traffic-2026-12-29.json'));
    assert.ok(rels.includes('runtime/providers/sub_abc123.yaml'));
    assert.equal(rels.some(r => r.includes('daemon.json') || r.includes('windows-integration.json') || r.includes('core-approvals.dpapi')), false);
    assert.ok(plan.skippedExcluded.includes('windows-integration.json'));

    const applied = applyMigration({ fromDir: oldDir, toDir: newDir });
    assert.equal(applied.applied, true);
    assert.equal(fs.existsSync(path.join(newDir, 'data', 'vault.key')), true);
    assert.equal(fs.existsSync(path.join(newDir, 'data', 'state', 'daemon.json')), false);
    assert.equal(fs.existsSync(path.join(newDir, 'data', 'state', 'windows-integration.json')), false);

    // Second apply without --force must refuse to overwrite existing config.
    assert.throws(() => applyMigration({ fromDir: oldDir, toDir: newDir }), /未覆盖/);

    // With --force, a backup is created first.
    const forced = applyMigration({ fromDir: oldDir, toDir: newDir, force: true });
    assert.ok(forced.backupDir && fs.existsSync(path.join(forced.backupDir, 'settings.json')));
});
