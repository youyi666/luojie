'use strict';
/**
 * Safe legacy-to-installed-desktop data migration helper.
 * Default mode is read-only dry-run; pass --apply to copy persistent user data
 * from a legacy checkout or unpacked app-* folder into %LOCALAPPDATA%\LuoJieDesktop\app.
 * Stale process locks, machine-bound core receipts, and old startup paths are excluded.
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT_FILES = ['settings.json', 'subscriptions.json', 'vault.key'];
const STATE_FILES = ['application-proxy.json', 'line-quality.json', 'intent.json'];
const EXCLUDED_STATE_FILES = [
    'daemon.json', 'resident.json', 'mihomo.json', 'windows-integration.json',
    'core-schedule.json', 'core-approvals.dpapi',
];

function isTrafficFile(name) {
    return /^traffic-\d{4}-\d{2}-\d{2}\.json$/.test(name);
}

function isProviderCacheFile(name) {
    return /^sub_[a-z0-9]+\.(?:yaml|yml|txt)$/i.test(name);
}

function defaultDesktopApp(env = process.env) {
    if (!env.LOCALAPPDATA) return null;
    return path.join(env.LOCALAPPDATA, 'LuoJieDesktop', 'app');
}

function planMigration({ fromDir, toDir }) {
    if (!fromDir) throw new Error('请通过 --from=<旧目录> 指定来源目录');
    const sourceRoot = path.resolve(fromDir);
    const targetRoot = path.resolve(toDir || defaultDesktopApp() || '');
    if (!targetRoot) throw new Error('无法定位安装版目录 %LOCALAPPDATA%\\LuoJieDesktop\\app');
    if (sourceRoot.toLowerCase() === targetRoot.toLowerCase()) {
        throw new Error('来源目录与目标目录相同，无需迁移');
    }
    const sourceData = path.join(sourceRoot, 'data');
    if (!fs.existsSync(sourceData) || !fs.statSync(sourceData).isDirectory()) {
        throw new Error('来源目录缺少 data 文件夹：' + sourceRoot);
    }
    const targetData = path.join(targetRoot, 'data');
    const items = [];
    for (const file of ROOT_FILES) {
        const src = path.join(sourceData, file);
        if (fs.existsSync(src) && fs.statSync(src).isFile()) {
            items.push({ rel: file, src, dst: path.join(targetData, file), group: 'root' });
        }
    }
    const srcState = path.join(sourceData, 'state');
    if (fs.existsSync(srcState) && fs.statSync(srcState).isDirectory()) {
        for (const name of fs.readdirSync(srcState)) {
            if (STATE_FILES.includes(name) || isTrafficFile(name)) {
                const src = path.join(srcState, name);
                if (fs.statSync(src).isFile()) {
                    items.push({ rel: path.join('state', name), src, dst: path.join(targetData, 'state', name), group: 'state' });
                }
            }
        }
    }
    const srcProviders = path.join(sourceData, 'runtime', 'providers');
    if (fs.existsSync(srcProviders) && fs.statSync(srcProviders).isDirectory()) {
        for (const name of fs.readdirSync(srcProviders)) {
            if (isProviderCacheFile(name)) {
                const src = path.join(srcProviders, name);
                if (fs.statSync(src).isFile()) {
                    items.push({ rel: path.join('runtime', 'providers', name), src, dst: path.join(targetData, 'runtime', 'providers', name), group: 'providers' });
                }
            }
        }
    }
    const existingTargetFiles = ROOT_FILES.filter(f => fs.existsSync(path.join(targetData, f)));
    const skippedExcluded = EXCLUDED_STATE_FILES.filter(f => fs.existsSync(path.join(srcState, f)));
    return {
        sourceRoot,
        targetRoot,
        targetInstalled: fs.existsSync(path.join(targetRoot, 'portable.json')),
        items,
        existingTargetFiles,
        skippedExcluded,
        readyToApply: items.length > 0 && existingTargetFiles.length === 0,
    };
}

function applyMigration(options) {
    const plan = planMigration(options);
    if (!plan.items.length) throw new Error('来源目录没有可迁移的配置或订阅文件');
    if (plan.existingTargetFiles.length && !options.force) {
        throw new Error('目标目录已有配置（' + plan.existingTargetFiles.join('、') + '），未覆盖；确认要覆盖请加 --force');
    }
    let backupDir = null;
    const targetData = path.join(plan.targetRoot, 'data');
    if (plan.existingTargetFiles.length && fs.existsSync(targetData)) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        backupDir = path.join(path.dirname(plan.targetRoot), 'migration-backup-' + stamp);
        fs.cpSync(targetData, backupDir, { recursive: true });
    }
    for (const item of plan.items) {
        fs.mkdirSync(path.dirname(item.dst), { recursive: true });
        fs.copyFileSync(item.src, item.dst);
    }
    return {
        applied: true,
        copied: plan.items.map(i => i.rel),
        skippedExcluded: plan.skippedExcluded,
        backupDir,
        nextSteps: [
            '停止旧目录中仍在运行的 resident / server / mihomo / LuoJie.Tray 进程',
            '如有旧版登录启动项（YouyiWorksLuoJie）或旧目录内核更新任务，请先移除后再在新安装版重新开启',
            '从桌面「络阶」打开新安装版并检查线路与网站连通性',
        ],
    };
}

function parseCli(argv) {
    const out = { fromDir: '', toDir: '', apply: false, force: false };
    for (const arg of argv) {
        if (arg === '--apply') out.apply = true;
        else if (arg === '--force') out.force = true;
        else if (arg.startsWith('--from=')) out.fromDir = arg.slice(7);
        else if (arg.startsWith('--to=')) out.toDir = arg.slice(5);
    }
    return out;
}

if (require.main === module) {
    try {
        const opts = parseCli(process.argv.slice(2));
        const result = opts.apply ? applyMigration(opts) : { dryRun: true, ...planMigration(opts) };
        console.log(JSON.stringify(result, null, 2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { planMigration, applyMigration, ROOT_FILES, STATE_FILES, EXCLUDED_STATE_FILES };
