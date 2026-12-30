'use strict';
// A recoverable, persisted transaction owns full-computer routing. HTTP and
// environment proxy settings alone cannot capture proxy-unaware applications.
const path = require('path');
const { PATHS, writeJson, loadSettings, saveSettings } = require('./settings.cjs');
const { readRecord } = require('./proxy-snapshot.cjs');
const { controller, healthy } = require('./net.cjs');
const win = require('./winproc.cjs');
const mihomo = require('./mihomo.cjs');

async function restoreSelections(client, previous) {
    const current = (await client.proxies()).proxies || {};
    await require('./front-routes.cjs').releaseAutoPools(client, current);
    for (const [name, group] of Object.entries(previous)) {
        if (group.type === 'Selector' && current[name]?.type === 'Selector' &&
            group.now && current[name].all?.includes(group.now)) {
            await client.select(name, group.now);
        }
    }
}

async function applyKernel(settings) {
    const c = controller(settings);
    // Removal of interception must not depend on regenerating a valid config.
    if (!settings.fullComputer) await c.call('PATCH', '/configs', { tun: { enable: false } }, 15000);
    const groups = (await c.proxies()).proxies || {};
    // Recovery must also work offline, without subscription or DNS downloads.
    await require('./config_builder.cjs').build({ settings, resolve: false });
    const checked = require('./validate.cjs').validate();
    if (!checked.ok) throw new Error(`配置校验未通过：${checked.errors.join('；')}`);
    await c.call('PUT', '/configs?force=true', { path: PATHS.config }, 30000);
    const select = async () => {
        await restoreSelections(c, groups);
        await require('./front-routes.cjs').activate(settings, c);
        if (settings.aiGuard?.enabled) await c.select('AI_EXIT_PIN', settings.aiGuard.node);
    };
    await select();
    const live = await c.call('GET', '/configs');
    if (Boolean(live.tun?.enable) !== Boolean(settings.fullComputer)) throw new Error('全机接管未通过内核核对');
    if (settings.fullComputer) {
        try { await verifyAdapter(); }
        catch {
            // A healthy core started earlier by a non-admin login process
            // cannot create TUN. Relaunch only our own core from this elevated
            // panel, retaining selections; never kill another VPN's process.
            await mihomo.stop(settings, { force: true });
            await mihomo.start(settings);
            await select();
            await verifyAdapter();
        }
    }
}
async function restoreKernel(settings, wasRunning, deps = {}) {
    if (await (deps.healthy || healthy)(settings)) return (deps.applyKernel || applyKernel)(settings);
    // A stuck controller must not leave DNS/routes behind. Only our executable
    // is stopped; legacy 17997 and other VPN clients are never terminated.
    await (deps.stop || mihomo.stop)(settings, { force: true });
    await (deps.build || require('./config_builder.cjs').build)({ settings, resolve: false });
    if (wasRunning) {
        await (deps.start || mihomo.start)(settings);
        await (deps.activateFront || require('./front-routes.cjs').activate)(settings, (deps.controller || controller)(settings));
    }
}
async function inspectAdapter() {
    // Read the live network-interface view while Windows initializes Wintun.
    const text = await win.runPsAsync("$ErrorActionPreference='Stop';$a=[System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()|Where-Object Name -eq 'LuoJie'|Select-Object -First 1;$up=$a -and $a.OperationalStatus -eq [System.Net.NetworkInformation.OperationalStatus]::Up;$routes=0;if($up){$index=$a.GetIPProperties().GetIPv4Properties().Index;$routes=@(Get-NetRoute -InterfaceIndex $index -AddressFamily IPv4 -ErrorAction Stop).Count};@{up=[bool]$up;routes=$routes}|ConvertTo-Json -Compress", { timeout: 10000 });
    return JSON.parse(text);
}
async function verifyAdapter({ inspect = inspectAdapter, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), timeoutMs = 45000, pollMs = 500 } = {}) {
    const deadline = now() + timeoutMs;
    let last = null, queryFailed = false;
    do {
        try {
            last = await inspect(); queryFailed = false;
            if (last?.up && last.routes > 0) return last;
        } catch { queryFailed = true; }
        const remaining = deadline - now();
        if (remaining <= 0) break;
        await sleep(Math.min(pollMs, remaining));
    } while (now() < deadline);
    throw new Error(queryFailed ? 'Windows 网络状态查询未完成，未确认全机接管就绪' : last?.up ? '虚拟网卡已启动，但接管路由未在等待时间内就绪' : '虚拟网卡未在等待时间内就绪；请检查虚拟网卡驱动及代理内核权限');
}

function snapshotWithoutError(saved) {
    const { error, ...rest } = saved || {};
    return rest;
}
const gitProxyKeys = ['http.proxy', 'https.proxy'];
const snapshotError = '原全机代理恢复快照缺失或不完整，未修改当前设置';
function requireRestoreSnapshot(saved) {
    const { before, appsTouched, gitProxy } = saved;
    const port = typeof gitProxy === 'string' && /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(gitProxy);
    if (typeof before?.running !== 'boolean' || before.fullComputer !== false ||
        typeof appsTouched !== 'boolean' || (saved.phase === 'on' && !appsTouched) ||
        !port || Number(port[1]) < 1 || Number(port[1]) > 65535 ||
        !before.git || Object.keys(before.git).length !== gitProxyKeys.length ||
        !gitProxyKeys.every(name => Object.hasOwn(before.git, name) &&
            (before.git[name] === null || typeof before.git[name] === 'string'))) {
        throw new Error(snapshotError);
    }
}
function activeMessage(settings) {
    return settings.aiGuard?.enabled ? '全机代理已开启，AI 使用受保护的独立出口。'
        : '全机代理已开启，AI 按当前线路规则分流。';
}
function statusMessage(saved, active, settings) {
    if (active) return activeMessage(settings);
    if (saved.phase === 'on') return '接管状态异常，请关闭还原后重新开启。';
    if (['starting', 'recovery'].includes(saved.phase)) {
        return saved.error ? (`上次操作未完成：${saved.error}。原设置备份仍保存在本机。`) : '上次操作尚待恢复，请先关闭并恢复原设置。';
    }
    return '开启前自动备份，关闭后恢复原设置。';
}
function create(deps = {}) {
    const file = path.join(deps.stateDir || PATHS.state, 'computer-session.json');
    const get = deps.getSettings || loadSettings;
    const save = deps.saveSettings || saveSettings;
    const apps = deps.applications || require('./application-proxy.cjs').create();
    const isHealthy = deps.healthy || healthy;
    const activate = deps.applyKernel || applyKernel;
    const inspectKernel = deps.inspectKernel || (async s => (await controller(s).call('GET', '/configs')).tun);
    const hasAdapter = deps.hasAdapter || (() => {
        const addresses = require('node:os').networkInterfaces().LuoJie;
        return Array.isArray(addresses) && addresses.some(a => !a.internal && (a.family === 'IPv4' || a.family === 4));
    });
    function captureReady(settings,tun) {
        if (!tun?.enable || !settings.fullComputer) return false;
        try {
            return !require('./watchdog.cjs').recoveryState(settings).active &&
                !deps.adapterPending?.() && hasAdapter() === true;
        } catch { return false; }
    }
    const elevated = deps.elevated || (async () => (await win.runPsAsync("([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)")).toLowerCase() === 'true');
    const readGit = deps.readGit || (name => win.gitGlobalAsync(name, { strict: true }));
    const writeGit = deps.writeGit || (async (name, value) => win.setGitGlobal(name, value));
    const record = () => readRecord(file, s => ['off','starting','on','recovery'].includes(s.phase));
    const store = value => writeJson(file, value);
    let busy = false;
    const lock = async task => {
        if (busy) throw new Error('全机代理正在切换，请稍候');
        busy = true; try { return await task(); } finally { busy = false; }
    };
    async function checkBackups(saved, settings) {
        requireRestoreSnapshot(saved);
        if (!saved.appsTouched) return false;
        // Check the journal without depending on live Windows or network probes.
        // A prior rollback can already have restored the application settings.
        const appState = apps.recoveryStatus ? apps.recoveryStatus() : await apps.status(settings);
        if ((appState.restoreAvailable || saved.phase === 'on') && !appState.backupAvailable) {
            throw new Error('原应用代理恢复快照缺失或不完整，未修改当前设置');
        }
        return appState.restoreAvailable;
    }
    async function restore(saved, checkedRestoreApps) {
        const s = get(), conflicts = [];
        const restoreApps = checkedRestoreApps ?? await checkBackups(saved, s);
        // Persist the disabled intent before removing the virtual interface, so
        // subsequent reloads and watchdog recovery cannot re-enable it.
        if (s.fullComputer !== saved.before.fullComputer) save({ fullComputer: saved.before.fullComputer });
        // Restore each independently owned setting even when the core cannot
        // reload or another program has locked one of the Git settings.
        const rollbackFailures = [];
        async function restorePart(label, task) {
            try { await task(); }
            catch (e) { rollbackFailures.push(label + ' - ' + e.message); }
        }
        await restorePart('内核', async () => {
            if (deps.applyKernel) await activate(get());
            else await restoreKernel(get(), saved.before.running);
        });
        if (restoreApps) await restorePart('应用代理', async () => {
            const restored = await apps.restore();
            if (restored.conflict) conflicts.push(...restored.conflicts);
            else if (!restored.restored) throw new Error('还原结果未确认');
        });
        for (const name of gitProxyKeys) {
            const before = saved.before.git[name];
            await restorePart(name, async () => {
                const current = await readGit(name);
                if (current === before) return;
                if (current !== saved.gitProxy) { conflicts.push(name); return; }
                await writeGit(name, before);
                if (await readGit(name) !== before) throw new Error('还原后核对失败');
            });
        }
        if (rollbackFailures.length) {
            if (conflicts.length) rollbackFailures.push('已保留外部修改 ' + conflicts.join(', '));
            throw new Error(rollbackFailures.join('；'));
        }
        // Restore ordinary networking even when AI verification is unavailable.
        if (conflicts.length) {
            store({ ...saved, phase: 'recovery', conflicts });
            return { restored: false, conflict: true, message: `接管已关闭；${conflicts.join('、')} 被其它软件修改，保留其新设置。原始快照仍保留。` };
        }
        if (!saved.before.running) {
            await (deps.stopKernel || (s => mihomo.stop(s, { force: true })))(get());
        }
        // Restore ordinary networking first, even if the fixed AI exit is offline.
        // The independent rescue worker deliberately has no running guard instance.
        let guardWarning = null;
        if (saved.before.running && get().aiGuard?.enabled && deps.prepareGuard) {
            try { await deps.prepareGuard(); }
            catch (error) { guardWarning = `AI 专线尚未通过重新核对，保持暂停：${error.message}`; }
        }
        const lastError = saved.error || saved.lastError;
        store({ ...snapshotWithoutError(saved), phase: 'off', restoredAt: new Date().toISOString(), conflicts: [], guardWarning, ...(lastError ? { lastError } : {}) });
        return { restored: true, ...(guardWarning ? { guardWarning } : {}), message: '全机代理已关闭，已恢复开启前的系统代理、应用变量和 Git 设置。使用期间打开的应用请退出重开。' + (guardWarning || '') };
    }
    return {
        async status() {
            const s = get();
            let saved;
            try {
                saved = record();
                if (saved.phase === 'on') await checkBackups(saved, s);
                if ((!saved.phase || saved.phase === 'off') && s.fullComputer) throw new Error(snapshotError);
            } catch (error) {
                saved = { phase: 'recovery', error: error.message };
            }
            let tun = null;
            try { tun = await inspectKernel(s); } catch { /* Distinguish service failure from off. */ }
            const active = saved.phase === 'on' && captureReady(s,tun);
            return { active, phase: saved.phase || 'off', restoreAvailable: ['on', 'starting', 'recovery'].includes(saved.phase),
                busy, tunEnabled: Boolean(tun?.enable), device: tun?.device || null,
                message: statusMessage(saved, active, s) + (saved.guardWarning || ''),
                lastError: saved.lastError || (saved.phase === 'off' ? saved.error : null) || null,
                conflicts: saved.conflicts || [] };
        },
        start() { return lock(async () => {
            let old = record();
            if (old.phase === 'on') {
                await checkBackups(old, get());
                if (captureReady(get(), await inspectKernel(get()))) {
                    // Revalidate a newly locked AI gate after a panel restart.
                    if (get().aiGuard?.enabled) await deps.prepareGuard();
                    return { applied: true, message: activeMessage(get()) };
                }
                throw new Error('上次接管异常，请先关闭并恢复原设置，再重新开启');
            }
            // Active start heals leftover starting/recovery from a crash or failed
            // rollback, then continues into a fresh open (including AI re-sample).
            // Conflicts that still need the original snapshot keep refusing.
            if (['starting', 'recovery'].includes(old.phase)) {
                try {
                    const healed = await restore(old);
                    old = record();
                    if (old.phase !== 'off') {
                        throw new Error(healed.message || '上次操作尚待恢复，请先关闭并恢复原设置');
                    }
                } catch (error) {
                    if (['starting', 'recovery'].includes(record().phase)) {
                        throw new Error(`上次操作尚待恢复且自动归位失败：${error.message}。请先关闭并恢复原设置`);
                    }
                    throw error;
                }
            }
            if (!await elevated()) throw new Error('全机接管需要管理员权限。请双击项目根目录的「启动网络助手.cmd」，在 Windows 提示中允许后再开启。');
            const s = get();
            if (s.fullComputer) throw new Error('已有未登记的全机接管设置，请先恢复后再开启');
            const beforeApps = await apps.status(s);
            // Never overwrite a previous application's restoration snapshot.
            if (beforeApps.restoreAvailable) throw new Error('检测到旧版应用接入记录，请先在应用接入中还原旧设置，再开启全机代理');
            const git = Object.fromEntries(await Promise.all(gitProxyKeys.map(async n => [n, await readGit(n)])));
            const saved = { phase: 'starting', at: new Date().toISOString(), before: { running: await isHealthy(s), fullComputer: Boolean(s.fullComputer), git }, appsTouched: false, gitProxy: `http://127.0.0.1:${s.mixedPort}` };
            requireRestoreSnapshot(saved);
            store(saved);
            try {
                const ready = await (deps.ready || require('./ready.cjs').ready)(s);
                if (!ready.ok) throw new Error('日常线路检测未通过，未接管电脑流量');
                if (s.aiGuard?.enabled) await deps.prepareGuard();
                save({ fullComputer: true });
                await activate(get());
                // A pre-switch check cannot authorize a newly reloaded listener.
                if (get().aiGuard?.enabled) await deps.prepareGuard();
                saved.appsTouched = true; store(saved);
                await apps.apply(get());
                for (const name of Object.keys(git)) await writeGit(name, saved.gitProxy);
                for (const name of Object.keys(git)) if (await readGit(name) !== saved.gitProxy) throw new Error('Git 代理写入核对失败');
                await (deps.verifyTraffic || verifyTraffic)(get());
                store({ ...saved, phase: 'on' });
                return { applied: true, message: activeMessage(get()) };
            } catch (error) {
                try { const result = await restore(saved); if (!result.restored) throw new Error(result.message); }
                catch (rollback) { store({ ...saved, phase: 'recovery', error: rollback.message }); throw new Error(`开启未完成：${error.message}；恢复尚未完成：${rollback.message}。请点击关闭并恢复原设置。`); }
                store({ ...snapshotWithoutError(record()), lastError: error.message });
                throw new Error(`开启未完成，已恢复原设置：${error.message}`);
            }
        }); },
        stop() { return lock(async () => {
            const saved = record();
            if ((!saved.phase || saved.phase === 'off') && get().fullComputer) throw new Error(snapshotError);
            if (!['on', 'starting', 'recovery'].includes(saved.phase)) return { restored: true, message: '全机代理已经关闭' };
            // A failed preflight must not downgrade 'on' to a partially restored
            // session: another attempt would then overlook a missing app record.
            const restoreApps = await checkBackups(saved, get());
            try { return await restore(saved, restoreApps); }
            catch (error) { store({ ...saved, phase: 'recovery', error: error.message }); throw error; }
        }); },
    };
}
async function verifyTraffic() {
    // Native curl explicitly ignores every HTTP proxy variable and uses normal
    // Windows routing. This verifies the TUN path, not merely the mixed listener.
    const { execFile } = require('child_process');
    await new Promise((resolve, reject) => {
        execFile('curl.exe', ['--noproxy', '*', '--fail', '--max-time', '25', '--silent', '--output', 'NUL', 'https://www.google.com/generate_204'], { windowsHide: true, timeout: 30000 }, e => e ? reject(new Error('不使用代理变量的实际联网检测失败')) : resolve());
    });
}
module.exports = { restoreSelections, create, applyKernel, restoreKernel, verifyAdapter, verifyTraffic };
