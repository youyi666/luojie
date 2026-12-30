'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const netIP = require('net');
const { PATHS, readJson, writeJson, loadTools } = require('./settings.cjs');
const network = require('./net.cjs');
const win = require('./winproc.cjs');
const { createGate, statusKey } = require('./guard-proxy.cjs');
const PIN = 'AI_EXIT_PIN';
const DEFAULTS = { enabled: false, port: 19100, probePort: 19110, node: '', expectedIp: '', action: 'pause', tools: ['openai','claude','gemini'], intervalSec: 30, maxLatencyMs: 10000, maxJitterMs: 5000, autoResume: true, autoApprove: true, allowSingleSource: true, ignoreLatencyJitter: true, fastRetryMs: 3500, failureThreshold: 2 };
const FILE = path.join(PATHS.state, 'ai-guard.json');
const { SOURCES: IDENTITY_SOURCES, sampleIdentity } = require('./exit-identity.cjs');
const IDENTITY_PROBE_URLS = IDENTITY_SOURCES.map(source => source.url);
const MAX_IDENTITY_REQUESTS_PER_SAMPLE = IDENTITY_PROBE_URLS.length;
const CONTROLLER_WAIT = { timeoutMs: 8000, pollMs: 200 };
const config = settings => ({ ...DEFAULTS, ...(settings.aiGuard || {}) });
function validateConfig(value, settings) {
    const c = { ...DEFAULTS, ...value };
    if (typeof c.enabled !== 'boolean' || typeof c.autoResume !== 'boolean' || typeof c.autoApprove !== 'boolean' || typeof c.allowSingleSource !== 'boolean' || typeof c.ignoreLatencyJitter !== 'boolean' || !['pause', 'close'].includes(c.action)) throw new Error('保护策略无效');
    if (!Number.isInteger(c.port) || !Number.isInteger(c.probePort) || c.port < 1024 || c.probePort < 1024 || c.port > 65535 || c.probePort > 65535) throw new Error('保护入口端口无效');
    const ports = [c.port, c.probePort, Number(settings.mixedPort), Number(settings.controllerPort), Number(settings.uiPort)];
    if (new Set(ports).size !== ports.length || [c.port,c.probePort].some(p => [7897,17997].includes(p))) throw new Error('保护入口端口与现有服务冲突');
    for (const [k,min,max] of [['intervalSec',5,60],['maxLatencyMs',500,15000],['maxJitterMs',100,15000]]) if (!Number.isInteger(c[k]) || c[k] < min || c[k] > max) throw new Error('检测间隔或波动阈值无效');
    if (!Number.isInteger(c.failureThreshold) || c.failureThreshold < 1 || c.failureThreshold > 5) throw new Error('连续失败次数应为 1–5');
    if (typeof c.node !== 'string' || c.node.length > 200 || (c.enabled && !c.node)) throw new Error('请先选择固定线路');
    if (!Array.isArray(c.tools) || !c.tools.length || c.tools.some(t => !['openai','claude','gemini','grok'].includes(t))) throw new Error('请选择需要检测的 AI 网站');
    if (typeof c.expectedIp !== 'string' || (c.expectedIp && !publicIp(c.expectedIp))) throw new Error('请填写有效的公网出口 IP');
    return c;
}
function publicIp(ip) {
    // The protected listener uses IPv4; refuse private/special/reflected garbage.
    if (netIP.isIP(ip) !== 4) return false;
    const [a,b] = ip.split('.').map(Number);
    return !([0,10,127].includes(a) || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && [18,19].includes(b)));
}
function identityError(message) { const error = new Error(message); error.kind = 'identity'; error.identityType = 'route'; return error; }
function inspectRoute(all, c) {
    const pin = all[PIN], leaf = all[c.node];
    if (!pin || pin.now !== c.node || !leaf || leaf.now || leaf.all || ['DIRECT','REJECT','PASS'].includes(c.node) || ['Direct','Reject','Pass'].includes(leaf.type)) throw identityError('固定线路未生效或已改变，禁止自动换线');
    return c.node;
}
async function waitForController(settings, deps = {}) {
    const check = deps.healthy || (deps.client ? async () => true : network.healthy);
    const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const now = deps.now || Date.now;
    const timeoutMs = Number.isFinite(deps.controllerTimeoutMs) ? deps.controllerTimeoutMs : CONTROLLER_WAIT.timeoutMs;
    const pollMs = Number.isFinite(deps.controllerPollMs) ? deps.controllerPollMs : CONTROLLER_WAIT.pollMs;
    const maxTries = Math.max(1, Math.ceil(timeoutMs / Math.max(pollMs, 1)) + 1);
    const begin = now();
    for (let i = 0; i < maxTries; i++) {
        const remainingMs = Math.max(1, timeoutMs - (now() - begin));
        if (await check(settings, Math.min(3000, remainingMs)) && now() - begin <= timeoutMs) return true;
        if (i === maxTries - 1 || now() - begin >= timeoutMs) {
            const error = new Error('内核控制器（127.0.0.1:' + (Number(settings.controllerPort) || 19098) + '）未就绪，已保持锁定');
            error.kind = 'controller';
            throw error;
        }
        await sleep(Math.min(pollMs, timeoutMs - (now() - begin)));
    }
    return true;
}
function isTransientProbeError(error) {
    const m = String(error && error.message || error);
    return /disconnected before secure TLS|TLS 握手超时|代理 CONNECT 失败|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ECONNABORTED|EPIPE|EHOSTUNREACH|ENETUNREACH|socket hang up|连接在响应前关闭|等待响应超时|下载超时|TCP 连接超时|context deadline/i.test(m);
}
async function afterDelay(ms, wait) {
    if (!ms) return;
    await (wait || (n => new Promise(resolve => setTimeout(resolve, n))))(ms);
}
async function retryTransient(task, deps = {}) {
    const retries = deps.retries ?? 5, delayMs = deps.delayMs ?? 1500, wait = deps.sleep, now = deps.now || Date.now, budgetMs = deps.budgetMs;
    const started = now();
    let last;
    for (let attempt = 0; attempt <= retries; attempt++) {
        try { return await task(); }
        catch (error) {
            last = error;
            const overBudget = budgetMs != null && (now() - started) >= budgetMs;
            if (error.kind === 'identity' || !isTransientProbeError(error) || attempt === retries || overBudget) throw error;
            await afterDelay(delayMs, wait);
        }
    }
    throw last;
}
async function sample(settings, deps = {}) {
    const c = config(settings), client = (deps.client || network.controller)(settings);
    await waitForController(settings, deps);
    const inspect = all => {
        try {
            inspectRoute(all, c);
            require('./front-routes.cjs').inspect(settings, all);
        } catch (error) {
            if (error.kind === 'identity') error.identityType = 'route';
            throw error;
        }
    };
    const before = await client.proxies(); inspect(before.proxies || {});
    const get = deps.get || ((url) => network.httpsGet(url, { proxyPort: c.probePort, timeoutMs: 7000, maxBytes: 4096, followRedirects: false }));
    const probe = deps.probe || network.probeViaProxy;
    const now = deps.now || Date.now, started = now(), wait = deps.sleep;
    // Preserve the home's sequential sampling: finish identity before probing
    // platforms. Each identity source is attempted once in this bounded round;
    // a failed source may use the independent reserve, never background retries.
    const timings = [];
    let identity;
    try { identity = await sampleIdentity(c, {
        publicIp, serial: true,
        get: async url => {
            const begin = now();
            try { return await get(url); }
            finally { timings.push(Math.max(0, now() - begin)); }
        },
    }); }
    catch (error) {
        if (error.kind === 'identity') error.identityType = 'ip';
        throw error;
    }
    const identityMs = timings.length ? Math.max(...timings) : now() - started;
    const identityObservedAt = new Date(now()).toISOString();
    inspect((await client.proxies()).proxies || {});
    const checks = [];
    for (const t of [...loadTools(),{id:'grok',label:'Grok / xAI',probe:'https://api.x.ai/'}].filter(tool => c.tools.includes(tool.id))) {
        const begin = now();
        try {
            const r = await retryTransient(() => probe(t.probe,c.probePort,7000), { retries:2, delayMs:800, sleep:wait, now });
            const ok = r.status >= 200 && r.status < 500 && ![403,407,429].includes(r.status);
            checks.push({ tool:t.id, label:t.label, status:r.status, ms:r.ms, ok, ...(ok ? {} : {error:`HTTP ${r.status}，平台限制或服务异常`}) });
        } catch(error) { checks.push({tool:t.id,label:t.label,status:null,ms:now()-begin,ok:false,error:String(error.message).slice(0,180)}); }
        await afterDelay(150, wait);
    }
    inspect((await client.proxies()).proxies || {});
    return { ip: identity.ip, sources: identity.sources, sourceWarnings: identity.sourceWarnings,
        node: c.node, ms:identityMs, observedAt:identityObservedAt, durationMs:now()-started, checks };
}
function sameProcess(saved, actual) {
    return Boolean(saved?.created && saved?.path && actual?.created === saved.created && actual?.path && path.resolve(actual.path).toLowerCase() === path.resolve(saved.path).toLowerCase() && actual.pid === saved.pid);
}
function canManage(p) {
    return p?.pid !== process.pid && /^(claude|codex|chatgpt|gemini|grok)\.exe$/i.test(p?.name || '') && Boolean(p.path && p.created);
}
async function notify(message) {
    // Hidden native balloon; persistent UI history remains if Windows suppresses it.
    const safe = String(message).replace(/'/g,"''").slice(0,220);
    await win.runPsAsync(`Add-Type -AssemblyName System.Windows.Forms;Add-Type -AssemblyName System.Drawing;$n=New-Object System.Windows.Forms.NotifyIcon;$n.Icon=[System.Drawing.SystemIcons]::Warning;$n.Visible=$true;$n.ShowBalloonTip(8000,'络阶：AI 出口保护','${safe}',[System.Windows.Forms.ToolTipIcon]::Warning);Start-Sleep -Seconds 9;$n.Dispose()`, {timeout:15000});
}
async function terminateRegistered(p) {
    const file=String(p.path).replace(/'/g,"''"),created=String(p.created).replace(/'/g,"''");
    // Open and retain a process handle before comparing identity; Kill uses that object,
    // so PID reuse between identity inspection and termination cannot target a new process.
    const result=await win.runPsAsync(`$p=[System.Diagnostics.Process]::GetProcessById(${Number(p.pid)});try{$h=$p.Handle;$want=[DateTimeOffset]::Parse('${created}').UtcDateTime;if(-not [string]::Equals($p.MainModule.FileName,'${file}',[StringComparison]::OrdinalIgnoreCase) -or [Math]::Abs(($p.StartTime.ToUniversalTime()-$want).TotalMilliseconds) -gt 10){throw 'AI_PROCESS_IDENTITY_CHANGED'};$p.Kill();'terminated'}finally{$p.Dispose()}`,{timeout:5000});
    return result==='terminated';
}
function create(getSettings, deps = {}) {
    const now = deps.now || Date.now;
    const recovery = () => (deps.recoveryState || require('./watchdog.cjs').recoveryState)(getSettings());
    const file = deps.file || FILE, saved = readJson(file,{});
    const state = { phase:'locked', reason:'正在检测出口连通性…', streak:0, failures:0, latest:null, lastCheck:null, latencyWarning:null, fastRetry:false, alerts:saved.alerts || [], managed:saved.managed || [], actionResults:[], notification:null, monitoring:false };
    let gate, timer, fastTimer, leaseTimer, busy = false, running = false, lastMs = null, allowedUntil = 0, generation = 0;
    let lastNotice = Number(saved.lastNotice) || 0;
    let authorized = false, approved = null, manualPaused = false, identityBlocked = false, consecutiveTimeouts = 0;
    const cfg = () => config(getSettings());
    const frontIdentity = () => {
        const settings = getSettings();
        if (!settings.residential?.enabled) return null;
        const landing = (settings.customProxies || []).find(proxy => proxy.name === settings.residential.node);
        // Compare configuration privately in memory. This is not a measurement
        // of the airport's public source IP, and never enters persisted state.
        return require('crypto').createHash('sha256').update(JSON.stringify({
            node:settings.residential.node,server:landing?.server,port:landing?.port,
            username:landing?.username,password:landing?.password,
            front:landing?.dialerProxy || landing?.['dialer-proxy'],
        })).digest('hex');
    };
    function persist() { writeJson(file,{ alerts:state.alerts, managed:state.managed, lastNotice }); }
    function sameApproval() {
        const c = cfg();
        return Boolean(approved && c.node === approved.node && (c.expectedIp || '') === (approved.expectedIp || '') && c.probePort === approved.probePort && approved.frontIdentity === frontIdentity());
    }
    function allowed() { return running && cfg().enabled && state.phase === 'protected' && sameApproval() && !recovery().active && now() < allowedUntil; }
    function clearFastRetry() { if (fastTimer) { clearTimeout(fastTimer); fastTimer = null; } state.fastRetry = false; }
    function scheduleFastRetry() {
        clearFastRetry();
        const c = cfg();
        if (!running || !c.enabled || manualPaused || identityBlocked || !(c.fastRetryMs > 0)) return;
        const delayMs = Math.min(Math.max(1000, Number(c.fastRetryMs) || 3500) + Math.max(0, consecutiveTimeouts - 1) * 800, 5000);
        state.fastRetry = true;
        fastTimer = setTimeout(() => { fastTimer = null; void tick(); }, delayMs);
        fastTimer.unref?.();
    }
    function status() {
        const c = cfg();
        return { ...state, manualPaused, platformWarnings:(state.latest?.checks || []).filter(r=>r.ok===false), autoRecovery: state.phase === 'recovering', tunnels:gate?.tunnels() || [], checking:busy, enabled:c.enabled, active:running, config:c, proxy:`http://127.0.0.1:${c.port}`, allowed:allowed(), leaseUntil:allowedUntil || null,
            scope:getSettings().fullComputer ? '全机模式中，命中 AI 域名规则的 TCP 请求与显式保护入口请求使用独立出口；UDP/443 被拒绝以促使浏览器回退到 TCP。其它 VPN 和应用自设代理可能影响实际路线。' : '保护使用专用入口及命中 AI 域名规则的 HTTP/HTTPS；需要覆盖忽略系统代理的应用，请开启首页全机代理。',
            reputation:'出口信誉未验证。IP 一致、低延迟不代表住宅 IP、独享或账号不会受限。' };
    }
    async function closeManaged() {
        state.actionResults = [];
        if (cfg().action !== 'close') return;
        for (const p of state.managed) {
            try {
                const current = await (deps.processById || win.processByIdAsync)(p.pid);
                if (!sameProcess(p,current) || !canManage(current)) { state.actionResults.push({pid:p.pid,result:'进程已退出或身份变化，未关闭'}); continue; }
                const ok = deps.kill ? await deps.kill(p.pid) : await terminateRegistered(p);
                state.actionResults.push({pid:p.pid,result:ok?'已请求关闭，未自动重启':'关闭失败，请手动处理'});
            } catch { state.actionResults.push({pid:p.pid,result:'无法确认身份，未关闭'}); }
        }
    }
    async function lock(reason, alert = true, { recoverable = false, terminate = true, manual = false, identity = false } = {}) {
        const wasOpen = state.phase === 'protected';
        generation++;
        clearFastRetry();
        if (manual) manualPaused = true;
        if (identity || (!recoverable && !manual && running)) identityBlocked = true;
        const recovering = !manualPaused && !identity && recoverable && ((authorized && sameApproval() && cfg().autoResume) || cfg().autoApprove) && cfg().action === 'pause';
        if (!recovering) authorized = false;
        allowedUntil = 0; state.phase=recovering?'recovering':'locked'; state.reason=reason; state.streak=0; state.failures=0; lastMs=null; gate?.cut();
        if (alert && (wasOpen || state.alerts.at(-1)?.reason !== reason)) {
            // A monitor that was already locked has not just interrupted any
            // connection. Keep diagnostics in the panel without another popup.
            const shouldNotify = wasOpen && now()-lastNotice>300000;
            if (shouldNotify) {
                lastNotice=now();
                state.notification='连接已暂停，已尝试发送一次 Windows 提醒；暂停期间不重复弹窗';
                Promise.resolve().then(()=> (deps.notify || notify)(reason)).catch(()=>{state.notification='Windows 提醒未送达，请查看面板预警记录';});
            }
            state.alerts.push({id:require('crypto').randomUUID(),at:new Date().toISOString(),reason,notify:shouldNotify}); state.alerts=state.alerts.slice(-50); persist();
        }
        if (wasOpen && terminate) await closeManaged();
        if (recovering) scheduleFastRetry();
    }
    async function transientFailure(reason) {
        if (manualPaused || identityBlocked) return;
        state.failures++; state.streak=0; lastMs=null; consecutiveTimeouts++;
        Promise.resolve().then(() => deps.onTransientFailure?.({ consecutiveTimeouts, failures: state.failures, reason })).catch(() => {});
        if (consecutiveTimeouts >= 3) {
            Promise.resolve().then(() => deps.onRepeatedTimeout?.({ consecutiveTimeouts, reason })).catch(() => {});
        }
        // A single failed monitor request is not proof that all AI traffic is
        // broken. Keep the existing lease, never extend it on a failed sample.
        if (state.phase === 'protected' && allowed() && state.failures < cfg().failureThreshold) {
            state.reason=`检测暂时超时，正在快检重试（${state.failures}/${cfg().failureThreshold}）；保留当前连接且未续租`;
            scheduleFastRetry();
            return;
        }
        await lock(reason,true,{recoverable:true});
    }
    function grantLease(c, r, modeMessage) {
        authorized = true;
        identityBlocked = false;
        approved = { node: c.node, ip: r.ip, expectedIp: c.expectedIp || '', probePort: c.probePort, frontIdentity: frontIdentity() };
        state.phase = 'protected';
        state.failures = 0;
        consecutiveTimeouts = 0;
        clearFastRetry();
        allowedUntil = Date.parse(state.latest.at) + Math.max(c.intervalSec * 2500, 20000);
        const warnText = (r.checks || []).some(v => v.ok === false) ? '；部分平台检测异常，请分别排查' : '';
        const latText = state.latencyWarning ? `（${state.latencyWarning}）` : '';
        state.reason = `${modeMessage}${warnText}${latText}`;
    }
    async function tick() {
        if (busy || !running || !cfg().enabled) return;
        clearFastRetry();
        busy=true;const revision=generation, c=cfg(), recoveryBefore=recovery();
        try {
            if (recoveryBefore.active) {
                if (state.phase === 'protected') await lock('代理内核正在恢复，等待原固定线路重新就绪',false,{recoverable:true,terminate:false});
                scheduleFastRetry();
                return;
            }
            const previous=state.latest;
            const r=await (deps.sample || sample)(getSettings());
            if (!running || !cfg().enabled) return;
            // A confirmed changed public address is never hidden by a recovery
            // marker or its generation bump. Old configuration results still
            // cannot approve a newly configured exit.
            if (c.node === cfg().node && (c.expectedIp || '') === (cfg().expectedIp || '') &&
                ((publicIp(r.ip) && c.expectedIp && r.ip !== c.expectedIp) || r.node !== c.node)) {
                await lock(r.node !== c.node ? '固定线路发生变化' : '出口 IP 变化：检测结果不等于认可出口，保持断开', true, { identity: true });
                return;
            }
            const currentRecovery=recovery();
            if (currentRecovery.active || currentRecovery.generation !== recoveryBefore.generation) {
                if (revision === generation) await lock('内核恢复跨越了本轮检测，等待新的连续稳定样本',false,{recoverable:true,terminate:false});
                return;
            }
            if (revision!==generation) return;
            if (c.node !== cfg().node || (c.expectedIp || '') !== (cfg().expectedIp || '') || c.probePort !== cfg().probePort) { await lock('固定出口配置发生变化，请重新确认', true, { identity: !c.autoApprove }); return; }
            if (state.phase === 'protected' && !sameApproval()) { await lock('固定出口配置发生变化，请重新确认', true, { identity: !c.autoApprove }); return; }
            if (state.phase === 'protected' && now() >= allowedUntil) await lock('检测结果过期，正在重新核对出口', true, { recoverable: true });
            state.latest={...r,at:r.observedAt || new Date(now()).toISOString()};state.lastCheck=new Date(now()).toISOString();
            const ipMismatch = Boolean(c.expectedIp && r.ip !== c.expectedIp);
            const invalidExit = !publicIp(r.ip);
            const latencyIssue = r.ms > c.maxLatencyMs ? '出口 IP 检测耗时超过保护阈值' : lastMs !== null && Math.abs(r.ms - lastMs) > c.maxJitterMs ? '出口 IP 检测耗时波动超过保护阈值' : null;
            lastMs=r.ms;
            if (r.node !== c.node || ipMismatch || invalidExit) {
                const reason = r.node !== c.node ? '固定线路发生变化' : ipMismatch ? `出口 IP 变化：期望 ${c.expectedIp}，当前 ${r.ip}` : '未检测到有效公网 IPv4 出口';
                await lock(reason, true, { identity: r.node !== c.node || ipMismatch });
                return;
            }
            if (latencyIssue && !c.ignoreLatencyJitter) {
                state.latencyWarning = latencyIssue;
                await transientFailure(latencyIssue);
                return;
            }
            state.latencyWarning = latencyIssue ? `${latencyIssue}（${r.ms}ms，未断流）` : null;
            state.failures=0;
            consecutiveTimeouts=0;
            const sameStreak = previous?.node === r.node && (c.expectedIp ? previous?.ip === r.ip : publicIp(previous?.ip || ''));
            state.streak = sameStreak ? state.streak + 1 : 1;

            const canAutoOpen = c.autoApprove && c.action === 'pause' && !manualPaused && !identityBlocked;
            if (state.phase === 'protected') {
                grantLease(c, r, c.expectedIp ? '固定出口已核对，保护中' : `独立出口已连通（${r.ip}），保护中`);
            } else if (state.phase === 'recovering' && (canAutoOpen ? state.streak >= 1 : state.streak >= 2)) {
                if (canAutoOpen) grantLease(c, r, c.expectedIp ? '出口恢复原认可 IP，已静默放行' : `独立出口已恢复（${r.ip}），已静默放行`);
                else await resume({ automatic: true });
            } else if (canAutoOpen) {
                grantLease(c, r, c.expectedIp ? '认可出口核对通过，已自动放行' : `独立出口检测通过（${r.ip}），已自动放行`);
            } else {
                state.reason = manualPaused ? '用户手动暂停了 AI 连接，点击恢复后重新放行'
                    : state.phase === 'recovering' ? `网络恢复检查中（${state.streak}/2），仍使用原认可 IP`
                    : state.streak >= 3 ? '检测连续通过，请确认出口 IP 后恢复' : '正在积累连续稳定检测结果';
            }
        } catch(error) {
            if (!running || !cfg().enabled) return;
            const reason=`检测失败：${String(error.message).slice(0,180)}`;
            const currentRecovery=recovery(), crossed=currentRecovery.active || currentRecovery.generation !== recoveryBefore.generation;
            const identity=error.kind==='identity';
            // Only route snapshots captured across our own recovery epoch are
            // provisional. IP disagreement (and unknown identity failures) must
            // still revoke approval, even when onRecoveryStart invalidated tick.
            if (identity && error.identityType !== 'route' && c.node === cfg().node && (c.expectedIp || '') === (cfg().expectedIp || '')) {
                state.lastCheck=new Date().toISOString();await lock(reason, true, { identity: true });return;
            }
            if (crossed && (!identity || error.identityType === 'route')) {
                if (revision === generation) await lock('内核恢复中的路由尚未就绪，等待新的连续稳定样本',false,{recoverable:true,terminate:false});
                return;
            }
            if(revision!==generation)return;
            state.lastCheck=new Date().toISOString();
            if(identity)await lock(reason, true, { identity: true });else await transientFailure(reason);
        }
        finally { busy=false; }
    }
    async function start() {
        if (running) return;
        const c = cfg();
        state.phase='locked'; state.reason = c.autoApprove ? '正在检测出口，通过后将自动放行…' : '保护进程刚启动，需要重新检测并手动恢复';
        state.streak=0;state.failures=0;state.latest=null;state.latencyWarning=null;lastMs=null;allowedUntil=0;
        authorized=false;approved=null;manualPaused=false;identityBlocked=false;consecutiveTimeouts=0;
        gate=createGate({allowed,targetPort:()=>cfg().probePort,status,statusSecret:()=>statusKey(getSettings())});
        try { await gate.listen(cfg().port); }
        catch {
            // Only reclaim unresponsive listeners that belong to this project.
            try { await (deps.reclaimStale || require('./daemon.cjs').reclaimStale)(getSettings()); } catch { /* keep original bind error */ }
            try { await gate.listen(cfg().port); }
            catch { gate=null;throw new Error('保护入口端口被占用，保护尚未启用'); }
        }
        running=true;state.monitoring=true;
        timer=setInterval(()=>void tick(),1000*cfg().intervalSec);timer.unref();
        leaseTimer=setInterval(()=>{if(state.phase==='protected'&&!allowed())void lock('检测结果过期或固定出口配置改变，已暂停 AI 连接',true,{recoverable:Boolean(sameApproval())});},1000);leaseTimer.unref();
        void tick();
    }
    async function stop() {
        generation++;running=false;clearInterval(timer);clearInterval(leaseTimer);clearFastRetry();await lock('保护服务已停止，旧入口保持断开',false,{terminate:false});state.monitoring=false;
        if(gate){await gate.close();gate=null;}
    }
    async function resume({ automatic = false } = {}) {
        const c=cfg(), r=state.latest;
        const ipMatches = c.expectedIp ? r?.ip === c.expectedIp : publicIp(r?.ip || '');
        const minStreak = automatic ? (c.autoApprove ? 1 : 2) : (c.autoApprove ? 1 : 3);
        if (automatic && (!c.autoResume || state.phase !== 'recovering' || !authorized || !sameApproval())) throw new Error('当前暂停需要手动确认');
        if (!running || !c.enabled || !r || state.streak<minStreak || now()-Date.parse(r.at)>Math.max(c.intervalSec*2500,20000) || !ipMatches || r.node!==c.node) {
            throw new Error(c.expectedIp ? '需先确认固定出口 IP，并完成连续 3 次稳定检测，才能恢复' : '需先完成有效公网出口检测，才能恢复');
        }
        manualPaused=false;identityBlocked=false;consecutiveTimeouts=0;clearFastRetry();
        authorized=true;approved={node:c.node,ip:r.ip,expectedIp:c.expectedIp||'',probePort:c.probePort,frontIdentity:frontIdentity()};
        state.phase='protected';state.failures=0;state.reason=automatic?'原出口检测恢复通过，已自动恢复':(c.expectedIp?'固定出口检测通过，保护中':`独立出口检测通过（${r.ip}），保护中`);allowedUntil=Date.parse(r.at)+Math.max(c.intervalSec*2500,20000);
        return status();
    }
    async function heal() {
        if (manualPaused) return status();
        consecutiveTimeouts=0;clearFastRetry();
        if (!running && cfg().enabled) await start();
        while (busy) await new Promise(r => setTimeout(r, 50));
        const previous = state.latest;
        await tick();
        const c = cfg(), r = state.latest;
        const ipMatches = r && (c.expectedIp ? r.ip === c.expectedIp : publicIp(r.ip || ''));
        if (running && c.enabled && c.autoApprove && c.action === 'pause' && !manualPaused && r !== previous && state.streak > 0 && !allowed() && ipMatches && r.node === c.node && now() - Date.parse(r.at) <= Math.max(c.intervalSec * 2500, 20000)) {
            grantLease(c, r, c.expectedIp ? '链路已刷新，认可出口核对通过并放行' : `链路已刷新，出口 ${r.ip} 已自动放行`);
        }
        return status();
    }
    async function register(pid) {
        if(!Number.isInteger(pid)||pid<=0)throw new Error('进程编号无效');
        const p=await(deps.processById || win.processByIdAsync)(pid);
        if(!canManage(p))throw new Error('只支持身份可确认的 Claude、Codex、ChatGPT、Gemini、Grok 独立进程；共享浏览器和编辑器不自动关闭');
        state.managed=state.managed.filter(v=>v.pid!==pid);state.managed.push({pid:p.pid,name:p.name,path:p.path,created:p.created});persist();return status();
    }
    async function candidates() {
        const raw=await win.runPsAsync(`Get-CimInstance Win32_Process -Filter "Name='claude.exe' OR Name='codex.exe' OR Name='ChatGPT.exe' OR Name='gemini.exe' OR Name='grok.exe'" | Select-Object ProcessId,Name,ExecutablePath,@{n='Created';e={$_.CreationDate.ToString('o')}} | ConvertTo-Json -Compress`);
        const data=raw?JSON.parse(raw):[],rows=Array.isArray(data)?data:[data];
        return rows.map(p=>({pid:p.ProcessId,name:p.Name,path:p.ExecutablePath,created:p.Created})).filter(canManage).map(({pid,name,path:exe})=>({pid,name,path:exe}));
    }
    return {status,start,stop,tick,resume,heal,lock,register,candidates,remove(pid){state.managed=state.managed.filter(p=>p.pid!==pid);persist();return status();}};
}
async function readStatus(settings) {
    const c=config(settings);
    return new Promise((resolve,reject)=>{
        const req=http.get({host:'127.0.0.1',port:c.port,path:'/__adp_guard',headers:{'X-Guard-Key':statusKey(settings)},timeout:1500},res=>{let body='';res.on('data',v=>{body+=v;if(body.length>65536)req.destroy();});res.on('end',()=>{try{resolve(JSON.parse(body));}catch{reject(new Error('保护入口未就绪'));}});});
        req.on('timeout',()=>req.destroy());req.on('error',()=>reject(new Error('出口保护未运行，请先在 AI 出口守护中启用')));
    });
}
function assertStatus(settings, view, now = Date.now()) {
    const c = config(settings);
    if (!c.enabled || view?.allowed !== true || view.phase !== 'protected' || view.active !== true || view.enabled !== true || !Number.isFinite(view.leaseUntil) || view.leaseUntil <= now || view.config?.node !== c.node || (view.config?.expectedIp || '') !== (c.expectedIp || '') || view.config?.probePort !== c.probePort || view.config?.port !== c.port) {
        throw new Error('出口保护处于 Locked / Recovering 或租约已过期，客户端尚未启动；请先在面板检测并连接 AI');
    }
    return view;
}
async function assertReady(settings, deps = {}) {
    const c = config(settings);
    if (!c.enabled && !settings.residential?.enabled) return null;
    if (settings.residential?.enabled && !c.enabled) throw new Error('独立出口配置未同步启用 19100 守护，请重新应用或停用独立 IP');
    return assertStatus(settings, await (deps.readStatus || readStatus)(settings), (deps.now || Date.now)());
}
async function assertProtected(settings, deps = {}) {
    if (!config(settings).enabled) throw new Error('尚未启用 19100 出口保护，客户端尚未启动；请先配置并连接 AI 专线');
    return assertReady(settings, deps);
}
function prepareBackoffMs(reason, failureCount) {
    if (/403|超时|timeout|未就绪|ECONNREFUSED|deadline|PROBE_FORBIDDEN|PROBE_TIMEOUT|独立来源/i.test(reason || '')) {
        return Math.min(1000 * (2 ** Math.max(failureCount - 1, 0)), 4000);
    }
    return 1000;
}
// Clicking the application-access button explicitly requests the configured AI exit.
// Supports both optional expectedIp (any valid public IPv4) and pinned expectedIp.
async function prepare(settings, instance, deps = {}) {
    const c = config(settings);
    if (!c.enabled) return;
    if (c.expectedIp && !publicIp(c.expectedIp)) throw new Error('认可的出口 IP 格式无效');
    const wait = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const backoff = deps.backoffMs || prepareBackoffMs;
    const now = deps.now || Date.now;
    const deadline = now() + 45000;
    const requiredStreak = c.autoApprove ? 1 : 3;
    const assertNotCancelled = () => {
        if (deps.isCancelled?.()) throw new Error('用户已暂停，保持受保护入口断开');
    };
    assertNotCancelled();
    await instance.start();
    while (instance.status().checking) {
        assertNotCancelled();
        if (now() >= deadline) throw new Error('住宅出口检测超时，应用代理尚未接入');
        await wait(Math.min(100, deadline - now()));
    }
    const initial = instance.status();
    if (initial.allowed && now() < deadline) return initial;
    let failures = 0;
    for (let i = 0; i < 15 && now() < deadline; i++) {
        assertNotCancelled();
        while (instance.status().checking) {
            assertNotCancelled();
            if (now() >= deadline) throw new Error('住宅出口检测超时，应用代理尚未接入');
            await wait(Math.min(100, deadline - now()));
        }
        if (now() >= deadline) break;
        await instance.tick();
        assertNotCancelled();
        if (now() >= deadline) break;
        const view = instance.status();
        if (view.latest && ((c.expectedIp && view.latest.ip !== c.expectedIp) || view.latest.node !== c.node)) throw new Error(view.reason || '住宅出口身份未通过');
        if (/两个出口|线路.*变化|出口 IP 变化/.test(view.reason || '')) throw new Error(view.reason);
        if (view.allowed) return view;
        if (view.streak >= requiredStreak) return instance.resume();
        if (!view.streak) {
            failures += 1;
            if (i < 14) await wait(Math.min(backoff(view.reason, failures), Math.max(0, deadline - now())));
        } else {
            failures = 0;
        }
    }
    const reason = instance.status().reason;
    throw new Error('住宅出口未通过连续稳定检测，保持断开' + (reason ? `：${reason}` : ''));
}
module.exports={create,config,validateConfig,publicIp,inspectRoute,sample,isTransientProbeError,sameProcess,canManage,readStatus,assertReady,assertProtected,assertStatus,prepare,waitForController,prepareBackoffMs,PIN,DEFAULTS,IDENTITY_PROBE_URLS,MAX_IDENTITY_REQUESTS_PER_SAMPLE,CONTROLLER_WAIT};
