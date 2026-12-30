'use strict';
const path = require('path');
const { PATHS, writeJson } = require('./settings.cjs');
const { readRecord, hasFlags } = require('./proxy-snapshot.cjs');
const inject = require('./inject.cjs');
const win = require('./winproc.cjs');
const windows = require('./windows-integration.cjs');
const { healthy } = require('./net.cjs');

// Windows variable names are case insensitive. Keep one spelling per registry value.
function environment(settings) {
    const seen = new Set();
    // In full-computer mode every app enters the same rule-based listener.
    // Sending all global HTTP traffic to the AI-only gate breaks domestic apps.
    const entry = settings.fullComputer ? { ...settings, aiGuard: undefined } : settings;
    return Object.fromEntries(Object.entries(inject.proxyEnv(entry, { client: false }).set).filter(([name]) => {
        const key = name.toLowerCase();
        if (key === 'adp_proxy_url' || seen.has(key)) return false;
        seen.add(key); return true;
    }));
}
const sameEnv = (actual, expected) => Object.entries(expected).every(([key, value]) => (actual[key] ?? null) === (value ?? null));
const hasPendingRestore = saved => Boolean(saved.applied || saved.pending);
const snapshotError = '原应用代理恢复快照缺失或不完整，未修改当前设置';
function hasRestoreSnapshot(saved) {
    const { before, desired } = saved;
    if (!windows.isRestorableSystem(before?.system) || !windows.isRestorableSystem(desired?.system)) return false;
    const original = before.env, applied = desired.env;
    if (!original || typeof original !== 'object' || Array.isArray(original) ||
        !applied || typeof applied !== 'object' || Array.isArray(applied)) return false;
    const names = Object.keys(applied);
    return ['HTTP_PROXY','HTTPS_PROXY'].every(name => Object.hasOwn(applied, name)) &&
        names.length === Object.keys(original).length &&
        names.every(name => (name === 'NODE_USE_ENV_PROXY' || /^[A-Z][A-Z0-9_]*_PROXY$/.test(name)) &&
            typeof applied[name] === 'string' && Object.hasOwn(original, name) &&
            (original[name] === null || typeof original[name] === 'string'));
}
function create(deps = {}) {
    const file = path.join(deps.stateDir || PATHS.state, 'application-proxy.json');
    const read = deps.readSystem || windows.readSystem, write = deps.writeSystem || windows.writeSystem;
    const readEnv = deps.readEnv || (names => win.getEnvAsync('User', names));
    const readLaunchEnv = deps.readLaunchEnv || (deps.readEnv ? readEnv : win.newUserEnvironment);
    const writeEnv = deps.writeEnv || win.setUserEnvAsync;
    const state = () => readRecord(file, s => !Object.keys(s).length || hasFlags(s));
    let changing = false;
    async function exclusive(task) {
        if (changing) throw new Error('应用代理正在设置，请稍候再试');
        changing = true;
        try { return await task(); } finally { changing = false; }
    }
    async function snapshot(names) {
        const [system, env] = await Promise.all([read(), readEnv(names)]);
        // Windows reports null for an unset variable. An omitted key is a failed read.
        if (!windows.isRestorableSystem(system) || !env ||
            names.some(name => !Object.hasOwn(env, name) || !(env[name] === null || typeof env[name] === 'string'))) {
            throw new Error('未完整读取系统代理或应用变量，未确认恢复快照');
        }
        return { system, env: Object.fromEntries(names.map(name => [name, env[name]])) };
    }
    return {
        recoveryStatus() {
            const saved = state();
            return { restoreAvailable: hasPendingRestore(saved), backupAvailable: hasRestoreSnapshot(saved) };
        },
        async status(settings) {
            const saved = state(), desiredEnv = environment(settings);
            const applied = hasPendingRestore(saved), backupAvailable = hasRestoreSnapshot(saved);
            const names = [...new Set([...Object.keys(desiredEnv), ...Object.keys(backupAvailable ? saved.desired.env : {})])];
            const [current, launchEnvironment] = await Promise.all([snapshot(names), readLaunchEnv(names)]);
            const configurationMatches = backupAvailable && windows.equal(saved.desired.system, windows.desiredSystem(settings, current.system)) && sameEnv(saved.desired.env, desiredEnv);
            return { managed: Boolean(applied && configurationMatches && windows.equal(current.system, saved.desired.system) && sameEnv(current.env, saved.desired.env) && sameEnv(launchEnvironment, desiredEnv)),
                restoreAvailable: applied, backupAvailable, pending: Boolean(saved.pending), proxy: inject.proxyUrl(settings), systemProxy: `http://127.0.0.1:${Number(settings.mixedPort)}`,
                systemMatches: windows.equal(current.system, windows.desiredSystem(settings, current.system)),
                environmentMatches: sameEnv(current.env, desiredEnv), conflicts: saved.conflicts || [],
                launchEnvironmentMatches: sameEnv(launchEnvironment, desiredEnv),
                scope: '系统代理与新启动应用的代理变量；忽略这些设置的应用、UDP 和其它 VPN/TUN 不保证接入。' };
        },
        apply(settings) { return exclusive(async () => {
            const previous = state(), desired = { env: environment(settings) };
            const restoring = hasPendingRestore(previous);
            if (restoring && !hasRestoreSnapshot(previous)) throw new Error(snapshotError);
            if (!await (deps.healthy || healthy)(settings)) throw new Error('网络服务未就绪，未修改应用代理');
            const names = [...new Set([...Object.keys(desired.env), ...Object.keys(restoring ? previous.desired.env : {})])];
            const current = await snapshot(names);
            desired.system = windows.desiredSystem(settings, current.system);
            if (restoring && (!windows.equal(current.system, previous.desired.system) || !sameEnv(current.env, previous.desired.env))) throw new Error('应用代理被其它工具修改，请先还原接入设置；未覆盖新设置');
            // Keep the original value of every earlier variable. Capture newly
            // managed variables before writing them for the first time.
            const before = restoring ? { system: previous.before.system, env: { ...current.env, ...previous.before.env } } : current;
            const applied = restoring ? { ...desired, env: { ...previous.desired.env, ...desired.env } } : desired;
            const record = { applied: false, pending: true, before, desired: applied, at: new Date().toISOString() };
            if (!hasRestoreSnapshot(record)) throw new Error(snapshotError);
            writeJson(file, record);
            try {
                await write(desired.system);
                await writeEnv(desired.env);
                const [after, launchEnvironment] = await Promise.all([snapshot(names), readLaunchEnv(names)]);
                if (!windows.equal(after.system, desired.system) || !sameEnv(after.env, desired.env)) throw new Error('应用代理写入后核对失败');
                if (!sameEnv(launchEnvironment, desired.env)) throw new Error('Windows 新应用启动环境未更新，接入已取消并还原');
                writeJson(file, { ...record, applied: true, pending: false });
            } catch (error) {
                const failures = [];
                for (const rollback of [() => writeEnv(current.env), () => write(current.system)]) {
                    try { await rollback(); } catch { failures.push(true); }
                }
                try { const restored = await snapshot(names); if (!windows.equal(restored.system, current.system) || !sameEnv(restored.env, current.env)) failures.push(true); }
                catch { failures.push(true); }
                if (failures.length) throw new Error('接入失败，部分设置未恢复；请点击还原接入设置。本机备份保存在 data/state/application-proxy.json');
                writeJson(file, previous);
                throw error;
            }
            return { applied: true, launchReady: true, proxy: inject.proxyUrl(settings), systemProxy: `http://127.0.0.1:${Number(settings.mixedPort)}`, message: '网页分流与新应用设置已开启。日常网页使用智能分流；AI 保护状态单独显示，首次使用请确认独立出口后重新打开 AI 应用。' };
        }); },
        restore() { return exclusive(async () => {
            const saved = state();
            if (!hasPendingRestore(saved)) throw new Error('没有需要还原的应用代理记录');
            if (!hasRestoreSnapshot(saved)) throw new Error(snapshotError);
            const names = Object.keys(saved.before.env), current = await snapshot(names), conflicts = [], patch = {};
            if (windows.equal(current.system, saved.desired.system) ||
                (saved.pending && windows.ownedPartial(current.system, saved.before.system, saved.desired.system) &&
                 !windows.equal(current.system, saved.before.system))) {
                writeJson(file, { ...saved, pending:true });
                await write(saved.before.system);
                if (!windows.equal(await read(), saved.before.system)) throw new Error('系统代理还原后核对失败，备份已保留');
            } else if (!windows.equal(current.system, saved.before.system)) conflicts.push('Windows 系统代理');
            for (const name of names) {
                if ((current.env[name] ?? null) === (saved.before.env[name] ?? null)) continue;
                if ((current.env[name] ?? null) === (saved.desired.env[name] ?? null)) patch[name] = saved.before.env[name];
                else conflicts.push(name);
            }
            if (Object.keys(patch).length) {
                await writeEnv(patch);
                if (!sameEnv(await readEnv(names), patch)) throw new Error('用户代理变量还原后核对失败，备份已保留');
            }
            // Keep the transaction recoverable while third-party edits remain.
            writeJson(file, { ...saved, applied: Boolean(conflicts.length), pending: Boolean(conflicts.length), conflicts });
            return { restored: !conflicts.length, conflict: Boolean(conflicts.length), conflicts,
                message: conflicts.length ? `已还原可恢复的接入设置；${conflicts.join('、')} 被其它工具修改，已保留其新值。重新打开应用后生效。` : '已还原接入前的系统代理和用户代理变量。试用期间打开的应用需要退出重开，才能使用原设置。' };
        }); },
    };
}
module.exports = { create, environment };
