'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { PATHS, writeJson } = require('./settings.cjs');
const inject = require('./inject.cjs');
const access = require('./access.cjs');
const win = require('./winproc.cjs');
const guard = require('./ai-guard.cjs');
const network = require('./net.cjs');

async function openAuth(settings, url, options = {}, deps = {}) {
    const target = require('./auth-url.cjs').authUrl(url);
    try {
        await guard.assertReady(settings, deps);
        return await (deps.launchBrowser || access.launchBrowser)(settings, { browser: options.browser || 'auto', urls: [target], auth: true }, deps);
    } catch {
        // Spawn errors may contain the entire argv, including OAuth secrets.
        throw new Error('授权页面未打开：请确认代理服务（或已开启的 19100 出口保护）就绪，并检查沙盒浏览器；完整授权地址未记入日志');
    }
}

function sandboxStatus(settings, status) {
    const guardEnabled = Boolean(guard.config(settings).enabled || settings.residential?.enabled);
    let allowed = !guardEnabled;
    if (guardEnabled) {
        try { guard.assertStatus(settings, status); allowed = true; } catch { /* Display fail-closed state. */ }
    }
    const env = require('./settings.cjs').validateClientEnv(settings.clientEnv);
    return { gate: !guardEnabled ? 'Standard' : allowed ? 'Protected' : status?.phase === 'recovering' ? 'Recovering' : 'Locked', allowed,
        leaseUntil: guardEnabled ? status?.leaseUntil || null : null, extensionsDisabled: true, webrtcProtected: true, dnsIsolated: true,
        configurationOnly: true, clientEnv: env, browserLocale: require('./browser-locale.cjs').sandboxLocale(), oauth: { configured: fs.existsSync(path.join(PATHS.root, 'scripts/safe-browser-opener.cjs')),
            browser: inject.browserOpener(), fallback: 'adp open-auth', windowsDefaultBrowserMayIgnore: true } };
}

/** Account-free diagnostics: only status, controller GETs and public HTTPS GETs.
 * Never launches Claude, opens credential files, prepares or resumes the gate. */
async function claudeCheck(settings, deps = {}) {
    const c = guard.config(settings);
    const guardEnabled = Boolean(c.enabled || settings.residential?.enabled);
    const readStatus = deps.readStatus || guard.readStatus;
    const env = inject.childEnv(settings, { tool: 'claude' });
    const expected = inject.proxyEnv(settings, { tool: 'claude' }).set;
    const keys = ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','NODE_USE_ENV_PROXY','BROWSER','TZ','LANG','LC_ALL','CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC','DISABLE_TELEMETRY','DO_NOT_TRACK'];
    const report = { changed: false, credentialsAccessed: false, at: new Date().toISOString(), verified: false,
        environment: Object.fromEntries(keys.map(k => [k, { injected: Object.hasOwn(expected, k), matchesCurrentProcess: process.env[k] === env[k] }])),
        oauth: sandboxStatus(settings, null).oauth, endpoints: [], guard: { allowed: !guardEnabled, phase: guardEnabled ? 'unavailable' : 'disabled' } };
    const client = deps.client || network.controller(settings);
    if (!guardEnabled) {
        for (const url of ['https://api.anthropic.com/v1/models','https://claude.ai/login']) {
            const host = new URL(url).hostname;
            const row = { host, status: null, reachable: false, routeVerified: false, evidence: [] };
            try {
                const result = await (deps.probe || network.probeViaProxy)(url, Number(settings.mixedPort), 8000, { onConnected: async ({ sourcePort }) => {
                    if (!Number.isInteger(sourcePort) || sourcePort <= 0) return;
                    const connections = await client.connections().catch(() => ({ connections: [] }));
                    for (const connection of connections.connections || []) {
                        if (connection.metadata?.host !== host || Number(connection.metadata?.sourcePort) !== sourcePort) continue;
                        const chains = connection.chains || [];
                        if (chains.length && !chains.includes('DIRECT') && !chains.includes('REJECT')) {
                            row.evidence.push({ entryPort: Number(settings.mixedPort), host, sourcePort, chains });
                        }
                    }
                } });
                row.status = result.status;
                row.reachable = result.status >= 100 && result.status < 500;
                row.routeVerified = row.evidence.length > 0;
            } catch { row.error = '端点探测失败或未取得本次连接证据'; }
            report.endpoints.push(row);
        }
        report.verified = report.endpoints.length === 2 && report.endpoints.every(r => r.reachable && r.routeVerified);
        report.message = report.verified ? '当前处于标准订阅池模式（未启用独立 IP），公共端点与代理由已确认' : '端点可达性或代理路由证据未全部确认';
        return report;
    }
    let view;
    try {
        view = await readStatus(settings);
        report.guard = { allowed: false, phase: view.phase, leaseUntil: view.leaseUntil };
        await guard.assertProtected(settings, { readStatus: async () => view });
        report.guard.allowed = true;
    } catch { report.message = '保护未就绪或租约失效，未发送目标请求；请在面板检测并连接 AI'; return report; }
    try {
        guard.inspectRoute((await client.proxies()).proxies || {}, c);
        for (const url of ['https://api.anthropic.com/v1/models','https://claude.ai/login']) {
            await guard.assertProtected(settings, { readStatus });
            const host = new URL(url).hostname;
            const row = { host, status: null, reachable: false, routeVerified: false, evidence: [] };
            try {
                const result = await (deps.probe || network.probeViaProxy)(url, c.port, 8000, { onConnected: async ({ sourcePort }) => {
                    if (!Number.isInteger(sourcePort) || sourcePort <= 0) return;
                    const [current, connections] = await Promise.all([readStatus(settings), client.connections()]);
                    guard.assertStatus(settings, current);
                    const relays = (current.tunnels || []).filter(t => t.sourcePort === sourcePort && t.host === host);
                    for (const connection of connections.connections || []) {
                        if (connection.metadata?.host !== host || !relays.some(t => t.upstreamPort === Number(connection.metadata?.sourcePort))) continue;
                        const chains = connection.chains || [];
                        if (chains.includes(guard.PIN) && chains.includes(c.node) && !chains.some(v => ['DIRECT','REJECT','PROJECT_PROXY'].includes(v))) {
                            row.evidence.push({ entryPort: c.port, fixedListenerPort: c.probePort, host, sourcePort, upstreamPort: Number(connection.metadata.sourcePort), chains });
                        }
                    }
                } });
                row.status = result.status;
                row.reachable = result.status >= 100 && result.status < 500;
                row.routeVerified = row.evidence.length > 0;
            } catch { row.error = '端点探测失败或未取得本次连接证据'; }
            report.endpoints.push(row);
        }
        guard.inspectRoute((await client.proxies()).proxies || {}, c);
        await guard.assertProtected(settings, { readStatus });
        report.verified = report.endpoints.length === 2 && report.endpoints.every(r => r.reachable && r.routeVerified);
    } catch { report.message = '诊断期间保护或固定线路发生变化，未通过验证'; return report; }
    report.message = report.verified ? '公共端点与本次固定链路证据已确认；未验证账号、授权回调或模型回复' : '端点可达性和本次链路证据未全部确认，不代表账号或模型可用';
    return report;
}

function vscodePlan(settings, deps = {}) {
    const exists = deps.exists || fs.existsSync;
    const command = (deps.resolveCommand || inject.resolveCommand)('code');
    const candidates = [path.resolve(path.dirname(command),'..','Code.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Programs/Microsoft VS Code/Code.exe'),
        path.join(process.env.ProgramFiles || '', 'Microsoft VS Code/Code.exe')];
    const file = candidates.find(exists);
    if (!file) throw new Error('未找到 VS Code 安装，请先安装或将 code 加入 PATH');
    const data = deps.dataDir || PATHS.data;
    const profile = path.join(data,'client-profiles',`vscode-${Number(settings.mixedPort)}`);
    const folder = path.join(data,'client-workspace');
    const extensions = path.join(deps.userProfile || process.env.USERPROFILE,'.vscode','extensions');
    const proxy = inject.proxyUrl(settings);
    const { set } = inject.proxyEnv(settings);
    return { file, profile, folder, proxy, extensions,
        args:['--new-window',`--user-data-dir=${profile}`,`--extensions-dir=${extensions}`,`--proxy-server=${proxy}`,folder],
        preferences:{'http.proxy':proxy,'http.proxySupport':'override','extensions.autoUpdate':false,'extensions.autoCheckUpdates':false,
            'workbench.startupEditor':'none','window.title':`新代理客户端验收 :${Number(settings.mixedPort)} · \${activeEditorShort}\${separator}\${appName}`,
            'chatgpt.openOnStartup':true,'claudeCode.attachOpenFile':false,'claudeCode.autosave':false,
            'claudeCode.environmentVariables':Object.entries(set).map(([name,value])=>({name,value})),
            'terminal.integrated.env.windows':{...set,SSLKEYLOGFILE:null}} };
}

async function launchVSCode(settings, deps = {}) {
    const plan = vscodePlan(settings,deps);
    await (deps.ensureNetwork || access.ensureNetwork)(settings);
    await (deps.assertGuard || guard.assertReady)(settings);
    const marker = path.join(plan.profile,'adp-owner.json');
    const settingsFile = path.join(plan.profile,'User','settings.json');
    const exists = deps.exists || fs.existsSync;
    const read = deps.read || (file=>JSON.parse(fs.readFileSync(file,'utf8')));
    if (exists(marker) && read(marker).root !== PATHS.root) throw new Error('测试配置目录属于其它项目，未覆盖');
    if (!exists(marker) && exists(settingsFile)) throw new Error('测试目录已有非本项目的配置，未覆盖');
    const previous = exists(settingsFile) ? read(settingsFile) : {};
    const mkdir = deps.mkdir || fs.mkdirSync;
    mkdir(path.dirname(settingsFile),{recursive:true});mkdir(plan.folder,{recursive:true});
    (deps.write || writeJson)(marker,{root:PATHS.root});
    (deps.write || writeJson)(settingsFile,{...previous,...plan.preferences});
    await (deps.assertGuard || guard.assertReady)(settings);
    const child = (deps.spawn || spawn)(plan.file,plan.args,{env:inject.childEnv(settings),detached:true,stdio:'ignore',windowsHide:false});
    await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',()=>reject(new Error('VS Code 测试窗口未能启动')));});
    child.unref();
    let startedPid=child.pid;
    if (!deps.spawn) {
        await new Promise(r=>setTimeout(r,2000));
        const live=await win.processByIdAsync(child.pid);
        if (!live || !live.cmd.toLowerCase().includes(plan.profile.toLowerCase())) {
            const existing=win.processes('Code.exe').find(p=>!/(?:^|\s)--type=/.test(p.cmd) && p.cmd.toLowerCase().includes(plan.profile.toLowerCase()));
            if(!existing)throw new Error('VS Code 测试进程未保持运行，请重新从资源管理器双击试用入口');
            startedPid=existing.pid;
        }
    }
    const confirmWindow=deps.confirmWindow || (async pid=>{
        const result=await win.runPsAsync(`$p=Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue;@{visible=($null -ne $p -and $p.MainWindowHandle -ne 0)}|ConvertTo-Json -Compress`);
        return JSON.parse(result).visible===true;
    });
    const windowConfirmed=await confirmWindow(startedPid);
    return {opened:windowConfirmed,launchRequested:true,pid:startedPid,proxy:plan.proxy,profile:plan.profile,verified:false,
        message:windowConfirmed?'已打开“新代理客户端验收”窗口。请分别在 Codex 和 Claude Code 扩展发送一条测试消息；收到回复并确认本次进程经过新端口后才算通过。':'已发出测试窗口启动请求，但未确认可见窗口。请从资源管理器双击 scripts/try-vscode.cmd，不将本次启动记为验收通过。'};
}

function desktopRoots(processes) {
    return processes.filter(p=>p.name?.toLowerCase()==='chatgpt.exe' && /[\\/]OpenAI\.Codex_[^\\/]+[\\/]/i.test(p.path || '') && !/(?:^|\s)--type=/.test(p.cmd || ''));
}
async function launchDesktop(settings,deps = {}) {
    const processes = deps.processes || win.processesAsync;
    if (desktopRoots(await processes()).length) return {opened:false,requiresExit:true,verified:false,
        message:'请先退出当前 ChatGPT/Codex 桌面应用，再双击 scripts/try-desktop.cmd。当前没有修改任何代理设置。'};
    await (deps.ensureNetwork || access.ensureNetwork)(settings);
    const discover = deps.discover || (async()=>JSON.parse(await win.runPsAsync("@(Get-StartApps | Where-Object {$_.AppID -match '^OpenAI\\.Codex_[^!]+!App$'} | Select-Object -ExpandProperty AppID)|ConvertTo-Json -Compress")));
    const found = await discover();
    const apps = found == null ? [] : Array.isArray(found) ? found : [found];
    if (apps.length !== 1) throw new Error('未能唯一确认当前 ChatGPT/Codex 安装入口');
    const names = [...win.PROXY_VARS,'GEMINI_PROXY'];
    const before = await (deps.getEnv || win.getEnvAsync)('User',names);
    const backup = path.join(deps.dataDir || PATHS.data,'backups',`desktop-client-${Date.now()}.json`);
    (deps.write || writeJson)(backup,{at:new Date().toISOString(),values:before});
    const values = inject.proxyEnv(settings).set;
    const lower = Object.fromEntries(Object.entries(values).map(([k,v])=>[k.toLowerCase(),v]));
    const set = Object.fromEntries(names.map(k=>[k,lower[k.toLowerCase()]]));
    const setEnv = deps.setEnv || win.setUserEnvAsync;
    const wait = deps.sleep || (ms=>new Promise(r=>setTimeout(r,ms)));
    let root,runtimeReady=false;
    try {
        await setEnv(set);
        const activate = deps.activate || (app=>win.runPsAsync(`Start-Process -FilePath explorer.exe -ArgumentList 'shell:AppsFolder\\${app.replace(/'/g,"''")}' -WindowStyle Hidden`));
        await activate(apps[0]);
        for(let i=0;i<30;i++) {
            await wait(1000);
            const all=await processes();root=desktopRoots(all)[0];
            if (!root) continue;
            const descendants=new Set([root.pid]);
            for(let n=0;n<6;n++)for(const p of all)if(descendants.has(p.ppid))descendants.add(p.pid);
            if (all.some(p=>p.name?.toLowerCase()==='codex.exe' && descendants.has(p.pid))) {runtimeReady=true;break;}
        }
        if (!root) throw new Error('桌面应用未启动；原代理设置已保留在本机备份中');
        return {opened:true,pid:root.pid,runtimeReady,proxy:inject.proxyUrl(settings),verified:false,backup,
            message:runtimeReady?'已用新代理启动桌面应用；请发送一条测试消息。用户代理已还原，已有其它程序继续使用原设置。测试窗口异常时，退出后按平常方式重开，使用旧诊断通道。':'桌面窗口已出现，但未确认原生运行时启动；用户代理已还原，本次尚未验收通过。'};
    } finally {
        try { await setEnv(before); }
        catch { throw new Error(`桌面启动桥接还原失败，请从备份恢复用户代理：${backup}`); }
    }
}
function antigravityPlan(settings, deps = {}) {
    const env = deps.env || process.env, exists = deps.exists || fs.existsSync;
    const command = (deps.resolveCommand || inject.resolveCommand)('antigravity');
    const candidates = [path.resolve(path.dirname(command), '..', 'Antigravity.exe'),
        path.join(env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'Antigravity.exe'),
        path.join(env.ProgramFiles || '', 'Antigravity', 'Antigravity.exe')];
    const file = candidates.find(exists);
    if (!file) throw new Error('未找到 Antigravity 安装，请先安装或将 antigravity 加入 PATH');
    return { file, proxy: inject.proxyUrl(settings), args: ['--new-window', `--proxy-server=${inject.proxyUrl(settings)}`, '--disable-quic'] };
}
async function launchAntigravity(settings, deps = {}) {
    const processes = deps.processes || win.processesAsync;
    const before = await processes();
    if (before.some(p => /^antigravity\.exe$/i.test(p.name))) return { opened: false, requiresExit: true, verified: false,
        message: '请先保存工作并完全退出 Antigravity（包括托盘后台），再点击试用；已运行的后台仍保留旧代理。' };
    const plan = antigravityPlan(settings, deps);
    await (deps.ensureNetwork || access.ensureNetwork)(settings);
    const child = (deps.spawn || spawn)(plan.file, plan.args, { env: inject.childEnv(settings), detached: true, stdio: 'ignore', windowsHide: false });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => reject(new Error('Antigravity 未能启动，请检查安装位置'))); });
    child.unref();
    return { opened: false, launchRequested: true, pid: child.pid, proxy: plan.proxy, verified: false,
        message: `已发出 Antigravity 启动请求，界面和新后台均带上代理 ${plan.proxy}。窗口打开后发送测试消息，再刷新接入状态确认；启动请求不代表连接验证通过。` };
}
function descendants(roots, all) {
    const ids = new Set(roots.map(p => p.pid));
    for (let i = 0; i < all.length; i++) {
        const size = ids.size;
        for (const p of all) if (ids.has(p.ppid)) ids.add(p.pid);
        if (size === ids.size) break;
    }
    return ids;
}
async function connectionStatus(settings, deps = {}) {
    const [all, rows] = await Promise.all([(deps.processes || win.processesAsync)(), (deps.netstat || win.netstatAsync)()]);
    const port = Number(new URL(inject.proxyUrl(settings)).port);
    const currentPorts = new Set([port, ...(settings.fullComputer ? [Number(settings.mixedPort)] : [])]);
    const codexTree = descendants(desktopRoots(all), all);
    const gravityTree = descendants(all.filter(p => /^antigravity\.exe$/i.test(p.name)), all);
    const groups = [
        { id: 'codex', name: 'Codex 后台', processes: all.filter(p => codexTree.has(p.pid) && /^codex\.exe$/i.test(p.name)), running: codexTree.size > 0 },
        { id: 'antigravity', name: 'Antigravity 后台', processes: all.filter(p => gravityTree.has(p.pid) && /^language_server.*\.exe$/i.test(p.name)), running: gravityTree.size > 0 },
    ];
    return { proxy: inject.proxyUrl(settings), at: new Date().toISOString(), apps: groups.map(group => {
        const ids = new Set(group.processes.map(p => p.pid));
        const connections = rows.filter(r => ids.has(r.pid) && r.state === 'ESTABLISHED' && /^(127\.0\.0\.1|::1)$/.test(r.remoteHost));
        const fresh = connections.filter(r => currentPorts.has(r.remotePort)).length;
        const old = connections.filter(r => !currentPorts.has(r.remotePort) && [17997, 7897, Number(settings.mixedPort)].includes(r.remotePort)).length;
        return { id: group.id, name: group.name, running: group.running, backendRunning: ids.size > 0,
            state: fresh && old ? 'mixed' : old ? 'old' : fresh ? 'new' : group.running ? 'unobserved' : 'stopped', newConnections: fresh, oldConnections: old };
    }) };
}
module.exports = { vscodePlan,launchVSCode,desktopRoots,launchDesktop,antigravityPlan,launchAntigravity,connectionStatus,openAuth,sandboxStatus,claudeCheck };
