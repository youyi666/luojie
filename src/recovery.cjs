'use strict';
/** 限时测试的离线救援：不切换代理、不关闭旧代理；失败或到期只恢复诊断通道。 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PATHS, loadSettings, readJson, writeJson } = require('./settings.cjs');
const win = require('./winproc.cjs');
const net = require('./net.cjs');
const windows = require('./windows-integration.cjs');
const inject = require('./inject.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const samePath = (a,b) => Boolean(a && b) && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const LEGACY_PORT = 17997;

function create(deps = {}) {
    const dir = deps.stateDir || path.join(PATHS.state, 'recovery');
    const now = deps.now || Date.now;
    const getSettings = deps.settings || loadSettings;
    const wait = deps.sleep || sleep;
    const snapshotFile = id => {
        if (!/^[a-f0-9-]{36}$/.test(id || '')) throw new Error('恢复记录编号无效');
        return path.join(dir, `${id}.json`);
    };
    const save = record => writeJson(snapshotFile(record.id), record);
    const get = id => {
        id ||= readJson(path.join(dir, 'latest.json'), {}).id;
        if (!id) throw new Error('尚未登记救援快照，请先执行 adp recovery arm');
        const record = readJson(snapshotFile(id), null);
        if (!record || record.id !== id) throw new Error('找不到恢复记录');
        return record;
    };
    const isRescueHealthy = deps.rescueHealthy || (async () => {
        try {
            const [web,ai] = await Promise.all([net.probeViaProxy('https://www.google.com/generate_204',LEGACY_PORT,5000),net.probeViaProxy('https://api.openai.com/v1/models',LEGACY_PORT,5000)]);
            return web.status === 204 && ai.reachable;
        }
        catch { return false; }
    });
    const candidateHealthy = deps.candidateHealthy || (async record => {
        const s = getSettings();
        if (Number(s.mixedPort) !== record.candidate.port || Number(s.controllerPort) !== record.candidate.controller) return false;
        try {
            if (!await net.healthy(s)) return false;
            const [web,ai] = await Promise.all([net.probeViaProxy('https://www.google.com/generate_204',record.candidate.port,5000),net.probeViaProxy('https://api.openai.com/v1/models',record.candidate.port,5000)]);
            return web.status === 204 && ai.reachable;
        }
        catch { return false; }
    });
    const readState = deps.readState || (async () => {
        const [system, env, http, https] = await Promise.all([windows.readSystem(), win.getEnvAsync('User', [...win.PROXY_VARS, 'GEMINI_PROXY']), win.gitGlobalAsync('http.proxy'), win.gitGlobalAsync('https.proxy')]);
        return { system, env, git: { 'http.proxy': http, 'https.proxy': https } };
    });
    const rescuePath = settings => {
        const lab = path.join(settings.legacyWorkspace, '_experiments', 'project_proxy_lab');
        return { file: path.join(lab, 'bin', 'mihomo.exe'), cwd: lab, data: path.join(lab, 'output'), config: path.join(lab, 'output', 'project-mihomo.yaml') };
    };
    const verifyAssets = deps.verifyAssets || (record => {
        try {
            if (!fs.statSync(record.rescue.file).isFile() || !fs.statSync(record.rescue.config).isFile()) return false;
            return Number(require('js-yaml').load(fs.readFileSync(record.rescue.config,'utf8'))['mixed-port']) === LEGACY_PORT;
        } catch { return false; }
    });
    const verifyOwner = deps.verifyOwner || (async record => {
        const rows = await win.netstatAsync();
        const pids = [...new Set(rows.filter(r => r.localPort === LEGACY_PORT && r.state === 'LISTENING').map(r => r.pid))];
        const owners = await Promise.all(pids.map(pid => win.processByIdAsync(pid)));
        return owners.length > 0 && owners.every(p => samePath(p?.path, record.rescue.file));
    });
    const ensureRescue = deps.ensureRescue || (async record => {
        if (!await net.tcpOpen(LEGACY_PORT)) {
            if (!verifyAssets(record)) throw new Error('旧代理内核或本机缓存配置缺失/端口不符，无法离线恢复');
            await win.startIndependent(record.rescue.file, ['-d', record.rescue.data, '-f', record.rescue.config], record.rescue.cwd);
        }
        const until = now() + 15000;
        do {
            if (await net.tcpOpen(LEGACY_PORT)) {
                if (!await verifyOwner(record)) throw new Error('旧端口被其它程序占用，未接管');
                return;
            }
            await wait(300);
        } while (now() < until);
        throw new Error('旧代理未能恢复监听');
    });
    const restoreState = deps.restoreState || (async record => {
        const current = await readState(), before = record.before, conflicts = [];
        const candidateUrl = `http://127.0.0.1:${record.candidate.port}`;
        const expectedEnv = Object.fromEntries(Object.entries(inject.proxyEnv({ ...getSettings(), mixedPort: record.candidate.port, aiGuard: undefined }).set).map(([k,v]) => [k.toLowerCase(),v]));
        if (!windows.equal(current.system,before.system)) {
            if (current.system.ProxyServer?.value === `127.0.0.1:${record.candidate.port}`) await (deps.writeSystem || windows.writeSystem)(before.system);
            else conflicts.push('系统代理被其它工具修改');
        }
        const envPatch = {};
        for (const [key,value] of Object.entries(before.env)) {
            if (current.env[key] === value) continue;
            if (current.env[key] === expectedEnv[key.toLowerCase()]) envPatch[key] = value;
            else conflicts.push(`用户变量 ${key} 被修改`);
        }
        if (Object.keys(envPatch).length) (deps.setUserEnv || win.setUserEnv)(envPatch);
        for (const [key,value] of Object.entries(before.git)) {
            if (current.git[key] === value) continue;
            if (current.git[key] === candidateUrl) (deps.setGitGlobal || win.setGitGlobal)(key,value);
            else conflicts.push(`${key} 被修改`);
        }
        // 同时撤销本项目写入的管理标记，避免恢复后下一次接入误报冲突。
        if (!conflicts.length && record.integrationBefore) {
            const base = deps.integrationDir || PATHS.state;
            const systemFile = path.join(base,'windows-integration.json');
            const systemState = readJson(systemFile,{});
            if (systemState.system?.desired?.ProxyServer?.value === `127.0.0.1:${record.candidate.port}`) {
                writeJson(systemFile,{...systemState,system:record.integrationBefore.system});
            }
            const envFile = path.join(base,'user-env.json'), envState = readJson(envFile,{});
            if (envState.proxy === candidateUrl) writeJson(envFile,record.integrationBefore.env || {...envState,applied:false});
            const gitFile = path.join(base,'git-proxy.json'), gitState = readJson(gitFile,{});
            if (gitState.applied && Object.entries(before.git).every(([k,v])=>gitState.before?.[k] === v)) writeJson(gitFile,record.integrationBefore.git || {...gitState,applied:false});
        }
        return conflicts;
    });
    function view(record) {
        return { id:record.id, status:record.status, rescuePort:LEGACY_PORT, candidatePort:record.candidate.port,
            deadline:new Date(record.deadline).toISOString(), workerPid:record.workerPid, reason:record.reason,
            conflicts:record.conflicts, message:record.message, legacyReachable:record.legacyReachable };
    }
    async function restore(id, reason = '手动救援') {
        let record = get(id);
        const lock = snapshotFile(record.id) + '.lock';
        let handle;
        try { handle = fs.openSync(lock,'wx'); fs.writeFileSync(handle,String(process.pid)); }
        catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const owner = Number(fs.readFileSync(lock,'utf8'));
            try { process.kill(owner,0); throw new Error('救援已在执行，请稍后查看状态'); }
            catch (liveError) { if (liveError.code !== 'ESRCH') throw liveError; }
            fs.unlinkSync(lock);
            return restore(record.id,reason);
        }
        try {
            record.status = 'restoring'; record.reason = reason; save(record);
            await ensureRescue(record);
            record.conflicts = await restoreState(record);
            // 本地启动和设置恢复不依赖外网；恢复后再检测真实连通性。
            record.legacyReachable = await isRescueHealthy();
            record.status = record.conflicts.length || !record.legacyReachable ? 'needs-attention' : 'restored';
            record.message = record.status === 'restored' ? '旧诊断通道已恢复；新代理测试结果需单独判断' : '本机救援已执行，仍有设置冲突或旧代理上游不可达，请查看状态';
            save(record); return view(record);
        } catch (error) {
            record.status = 'failed'; record.message = error.message; save(record); throw error;
        } finally { fs.closeSync(handle); fs.unlinkSync(lock); }
    }
    async function watch(id) {
        let record = get(id);
        if (!['starting','armed'].includes(record.status)) return view(record);
        record.status = 'armed'; record.workerPid = process.pid; save(record);
        let failures = 0;
        while (true) {
            record = get(id);
            if (record.status !== 'armed') return view(record);
            if (now() >= record.deadline) return restore(id,'测试时间到，自动恢复诊断通道');
            let ok = false;
            try { ok = await candidateHealthy(record); } catch { /* 探测异常也算故障 */ }
            // 手动救援可能在探测期间结束，不再覆盖它的结果。
            if (get(id).status !== 'armed') return view(get(id));
            failures = ok ? 0 : failures + 1;
            if (failures >= 2) return restore(id,'新代理连续两轮不可达，自动恢复诊断通道');
            await wait(Math.min(3000, Math.max(0, record.deadline - now())));
        }
    }
    async function arm(settings, { seconds = 120 } = {}) {
        seconds = Number(seconds);
        if (!Number.isInteger(seconds) || seconds < 30 || seconds > 600) throw new Error('救援计时须为 30–600 秒');
        if (![settings.mixedPort,settings.controllerPort].every(p=>Number.isInteger(Number(p)) && Number(p)>=1024 && Number(p)<=65535)) throw new Error('新代理端口配置无效');
        if (Number(settings.mixedPort) === LEGACY_PORT || settings.aiGuard?.enabled) throw new Error('限时测试需要独立的新代理端口，且先保持出口守护关闭');
        const previousId = readJson(path.join(dir,'latest.json'),{}).id;
        const previous = previousId ? get(previousId) : null;
        if (previous && ['starting','armed','restoring'].includes(previous.status)) throw new Error('已有救援计时；先查看 recovery status 或执行 rescue');
        let record = { id:crypto.randomUUID(), status:'starting', createdAt:now(), deadline:now()+seconds*1000,
            candidate:{port:Number(settings.mixedPort),controller:Number(settings.controllerPort)}, rescue:rescuePath(settings), before:await readState() };
        const integrationDir = deps.integrationDir || PATHS.state;
        record.integrationBefore = { system:readJson(path.join(integrationDir,'windows-integration.json'),{}).system,
            env:readJson(path.join(integrationDir,'user-env.json'),null),git:readJson(path.join(integrationDir,'git-proxy.json'),null) };
        if (!verifyAssets(record)) throw new Error('旧代理内核或缓存配置未通过检查，不能登记离线救援');
        if (!await verifyOwner(record) || !await isRescueHealthy()) throw new Error('旧诊断通道尚未验证，不能进入停用测试');
        const usesCandidate = value => /(?:127\.0\.0\.1|localhost):/.test(String(value)) && String(value).includes(`:${record.candidate.port}`);
        if (usesCandidate(record.before.system.ProxyServer?.value) || Object.values(record.before.env).some(usesCandidate) || Object.values(record.before.git).some(usesCandidate)) throw new Error('请先将诊断环境恢复到旧代理，再登记救援快照');
        save(record); writeJson(path.join(dir,'latest.json'),{id:record.id});
        try {
            const pid = await (deps.launch || win.startIndependent)(process.execPath,[__filename,'--watch',record.id],PATHS.root);
            for (let i=0;i<30;i++) {
                const live = get(record.id);
                if (live.status === 'armed' && live.workerPid === pid) return view(live);
                if (!['starting','armed'].includes(live.status)) throw new Error('恢复程序提前结束，请查看 recovery status');
                await wait(200);
            }
            throw new Error('未收到独立恢复程序的就绪确认，禁止关闭旧代理');
        } catch (error) {
            record = get(record.id);
            if (record.status === 'starting') { record.status='failed';record.message=error.message;save(record); }
            throw error;
        }
    }
    return { arm, restore, watch, status:id=>view(get(id)) };
}
if (require.main === module) {
    const [mode,id] = process.argv.slice(2);
    if (mode !== '--watch') { console.error('使用 adp recovery arm 或 adp rescue');process.exitCode=1; }
    else create().watch(id).catch(error=>{console.error(error.message);process.exitCode=1;});
}
module.exports = { create };
