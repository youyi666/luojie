'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {setTimeout:sleep} = require('node:timers/promises');
const {PATHS, loadSettings, atomicWrite, readJson, assertPortsAllowed} = require('./settings.cjs');
const net = require('./net.cjs');
const mihomo = require('./mihomo.cjs');
const integrity = require('./integrity.cjs');
const release = require('./core-release.cjs');
const {preflight} = require('./core-sandbox.cjs');

const statusFile = path.join(PATHS.state,'core-update.json');
const journal = path.join(PATHS.state,'core-swap.json');
const lock = path.join(PATHS.state,'core-update.lock');
const backup = path.join(PATHS.backups,'mihomo-previous.exe');
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const now = () => new Date().toISOString();
const save = (file,obj) => atomicWrite(file,JSON.stringify(obj,null,2));
const portBusy = async s => (await net.tcpOpen(s.mixedPort)) || (await net.tcpOpen(s.controllerPort));

// Retain the selected routes across a process switch, including selectors
// backed by subscription providers. Never unpin the main route to pass a test.
async function selectors(client) {
    const {proxies} = await client.proxies();
    const pairs = Object.entries(proxies).filter(([name,p]) =>
        name !== 'GLOBAL' && p.type === 'Selector' && p.now).map(([name,p]) => [name,p.now]);
    if (!proxies.PROJECT_PROXY?.now) throw new Error('主线路未就绪');
    return pairs.sort(([a],[b]) => a.localeCompare(b));
}

async function smoke({client, mixedPort, restoreChoices=true}, choices, probe = net.probeViaProxy) {
    let {proxies} = await client.proxies();
    // The controller can accept requests a little before file providers are ready.
    for (let i=0; i<20 && choices.some(([g,n])=>!proxies[g]?.all?.includes(n)); i++) {
        await sleep(200);
        ({proxies}=await client.proxies());
    }
    for (const [group,selected] of choices) {
        const p = proxies[group];
        if (p?.type !== 'Selector' || !p.all?.includes(selected)) throw new Error('无法沿用已选线路');
        if (restoreChoices && p.now !== selected) await client.select(group,selected);
    }
    const check = new Map(await selectors(client));
    if (choices.some(([g,n]) => check.get(g)!==n)) throw new Error('线路恢复失败');
    for (const url of ['https://www.gstatic.com/generate_204','https://github.com/']) {
        const result = await probe(url,mixedPort,8000).catch(()=>null);
        if (result?.status === (url.includes('gstatic') ? 204 : 200)) return;
    }
    throw new Error('代理 HTTPS 检查失败');
}

function owner(settings) {
    const rec = readJson(PATHS.mihomoPid,null);
    if (!Number.isInteger(rec?.pid) || rec.pid<1 || rec.path?.toLowerCase() !== PATHS.bin.toLowerCase() ||
        !Number.isFinite(Date.parse(rec.created))) throw new Error('内核记录异常');
    const win = require('./winproc.cjs');
    const rows = win.netstat();
    for (const port of [settings.mixedPort,settings.controllerPort]) {
        const ids = win.listenerPids(port,rows);
        if (ids.length!==1 || ids[0]!==rec.pid) throw new Error('内核端口与进程不匹配');
    }
    return rec;
}

// Normal jobs never elevate. During migration the existing process may belong
// to an elevated panel. Only the identity-bound stop helper can request UAC.
function stopOwned(s, expectedPid, prompt) {
    const rec = owner(s);
    if (rec.pid!==expectedPid) throw new Error('运行进程已变化');
    const helper = path.join(PATHS.root,'scripts','stop-old-core.ps1');
    const shell = path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
    const args = ['-NoProfile','-NonInteractive','-File',helper,'-CorePid',String(rec.pid),
        '-CreatedMs',String(Date.parse(rec.created)),'-MixedPort',String(Number(s.mixedPort)),
        '-ControllerPort',String(Number(s.controllerPort))];
    const opts = {stdio:'pipe',windowsHide:true,timeout:30000};
    try {
        execFileSync(shell,args,opts);
    } catch (e) {
        if (!prompt || e.status !== 1) throw e;
        const quoted = args.map(a => '"'+a+'"').join(' ').replaceAll("'","''");
        const command = "$ErrorActionPreference='Stop'; $p=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe')"+
            " -ArgumentList '"+quoted+"' -WindowStyle Hidden -Verb RunAs -Wait -PassThru; exit $p.ExitCode";
        execFileSync(shell,['-NoProfile','-NonInteractive','-Command',command],{...opts,timeout:180000});
    }
}

// The journal never contains a URL, secret, selector or executable path.
// A failed start must restore the old bytes before bringing the port back.
async function switchCore(ops) {
    await ops.prepare();
    try {
        await ops.stop();
        await ops.replace();
        await ops.start();
        await ops.verify();
        await ops.commit();
        return 'upgraded';
    } catch {
        await ops.recover();
        return 'rolled-back';
    }
}

async function restore(s, tx, choices) {
    const current = integrity.hash(PATHS.bin);
    if (current!==tx.from && current!==tx.to) throw new Error('内核被外部更改，保留现场');
    if (current===tx.to) {
        integrity.verify(backup,'mihomo.exe');
        if (integrity.hash(backup)!==tx.from) throw new Error('回退文件不匹配');
        if (await portBusy(s)) stopOwned(s,owner(s).pid,false);
        const temp = path.join(PATHS.state,'restore-'+crypto.randomUUID()+'.exe');
        fs.copyFileSync(backup,temp,fs.constants.COPYFILE_EXCL);
        try {
            if (integrity.hash(temp)!==tx.from) throw new Error('备份已变化');
            fs.renameSync(temp,PATHS.bin);
        } finally { fs.rmSync(temp,{force:true}); }
    }
    integrity.verifyRuntime();
    const state = mihomo.getIntent();
    if (state.intent==='stopped' && state.reason!=='core-update') {
        fs.unlinkSync(journal);
        return;
    }
    if (!await portBusy(s)) await mihomo.start(s);
    const client = net.controller(s);
    if ((await client.version()).version!==tx.oldVersion) throw new Error('旧版尚未恢复');
    mihomo.setIntent('running','core-update rollback');
    await smoke({client,mixedPort:s.mixedPort,restoreChoices:false},choices || await selectors(client));
    fs.unlinkSync(journal);
}

function snapshot() {
    const f = [PATHS.config, PATHS.settings,...fs.readdirSync(PATHS.providers).sort()
        .filter(n=>n.endsWith('.yaml')).map(n=>path.join(PATHS.providers,n))];
    return f.map(integrity.hash).join(':');
}

function lockUpdate() {
    const pid = readJson(lock,{})?.pid;
    if (Number.isInteger(pid) && pid>0) {
        try { process.kill(pid,0); return false; }
        catch (e) { if (e.code!=='ESRCH') return false; }
        fs.unlinkSync(lock);
    } else if (fs.existsSync(lock) && Date.now()-fs.statSync(lock).mtimeMs>3600000) {
        fs.unlinkSync(lock);
    }
    try { fs.writeFileSync(lock,JSON.stringify({pid:process.pid}),{flag:'wx'}); }
    catch (e) { if (e.code==='EEXIST') return false; throw e; }
    return true;
}

async function update({scheduled=false, prompt=false, checkOnly=false}={}) {
    if (process.platform!=='win32' || process.arch!=='x64') throw new Error('需要 Windows x64');
    if (!lockUpdate()) return {state:'busy'};
    const report = {checkedAt:now(), scheduled};
    function record(state) {
        const result = {...report,state,at:now()};
        save(statusFile,result);
        return result;
    }
    const candidate = path.join(PATHS.state,'candidate-'+crypto.randomUUID()+'.exe');
    try {
        report.stage='现有安装';
        const s=loadSettings({readOnly:true}), client=net.controller(s), proxyPort=Number(s.mixedPort);
        assertPortsAllowed(s);
        if (fs.existsSync(journal)) {
            report.stage='恢复上次未完成的升级';
            if (checkOnly || s.fullComputer || s.aiGuard?.enabled || s.residential?.enabled)
                return record('recovery-needed');
            if (await net.healthy(s)) {
                const active=await client.call('GET','/configs');
                if (active.tun?.enable || active.mode!=='rule') return record('recovery-needed');
            }
            await restore(s,readJson(journal,null));
            return record('recovered');
        }
        integrity.verifyRuntime();
        if (mihomo.getIntent().intent!=='running' || !await net.healthy(s)) return record('inactive');
        const live=await client.version();
        report.current=live.version;
        report.stage='检查官方稳定版';
        const latest=await release.latestRelease({proxyPort});
        report.latest=latest.version;
        if (release.compareVersions(latest.version,live.version)<=0) return record('current');
        if (checkOnly) return record('available');
        // A standalone user job cannot take ownership of a protected or TUN session.
        if (s.fullComputer || s.aiGuard?.enabled || s.residential?.enabled) return record('protected');
        const config=await client.call('GET','/configs');
        if (config.tun?.enable || config.mode!=='rule') return record('protected');
        report.stage='验证当前线路';
        const rec=owner(s), from=integrity.hash(PATHS.bin), stamp=snapshot();
        const choices=await selectors(client);
        await smoke({client,mixedPort:proxyPort,restoreChoices:false},choices);
        report.stage='校验官方发布包';
        const bytes=await release.fetchCore(latest,{proxyPort});
        const to=digest(bytes);
        if (from===to || (latest.version==='v1.19.35' && to!==integrity.stable35))
            throw new Error('新旧版本或摘要不匹配');
        fs.writeFileSync(candidate,bytes,{flag:'wx',flush:true});
        report.stage='隔离预检';
        await preflight({bin:candidate,sha256:to,version:latest.version,settings:s,
            test:trial => smoke(trial,choices)});
        const tx={oldVersion:live.version,newVersion:latest.version,from,to};
        const unchanged = () => {
            if (stamp!==snapshot() || fs.existsSync(path.join(PATHS.state,'pending-change.json')) ||
                integrity.hash(PATHS.bin)!==from || integrity.hash(candidate)!==to)
                throw new Error('预检后配置或内核有变化');
        };
        let started;
        const state = await switchCore({
            async prepare() {
                report.stage='备份与进程核对';
                const active=await client.call('GET','/configs');
                if (active.tun?.enable || active.mode!=='rule' ||
                    mihomo.getIntent().intent!=='running' || owner(s).pid!==rec.pid ||
                    JSON.stringify(await selectors(client))!==JSON.stringify(choices)) throw new Error('线路已切换');
                unchanged();
                atomicWrite(backup,fs.readFileSync(PATHS.bin));
                if (integrity.hash(backup)!==from) throw new Error('备份失败');
                require('./core-trust.cjs').remember(latest,to,from);
                save(journal,tx);
            },
            async stop() {
                report.stage='停止旧内核';
                if (mihomo.getIntent().intent!=='running') throw new Error('状态变更');
                mihomo.setIntent('stopped','core-update');
                stopOwned(s,rec.pid,prompt && !scheduled);
                if (await portBusy(s)) throw new Error('端口仍在使用');
            },
            replace() {
                report.stage='替换内核';
                unchanged();
                if (mihomo.getIntent().reason!=='core-update') throw new Error('用户已切换状态');
                fs.renameSync(candidate,PATHS.bin);
                if (integrity.hash(PATHS.bin)!==to) throw new Error('安装校验失败');
            },
            async start() {
                report.stage='启动新版';
                started=await mihomo.start(s);
            },
            async verify() {
                report.stage='验证实际线路';
                for (let i=0;i<2;i++) {
                    if (i) await sleep(1800);
                    if (owner(s).pid!==started.pid || (await client.version()).version!==latest.version)
                        throw new Error('升级后版本或进程不匹配');
                    await smoke({client,mixedPort:proxyPort,restoreChoices:false},choices);
                }
            },
            commit() {
                fs.unlinkSync(journal);
                report.previous=live.version;
                report.current=latest.version;
            },
            async recover() {
                await restore(s,tx,choices);
            }
        });
        return record(state);
    } catch (e) {
        // Network and parser exceptions can contain a signed URL or a node secret.
        if (/^(?:E[A-Z_]+|ERR_[A-Z_]+)$/.test(e.code||'')) report.code=e.code;
        return record(fs.existsSync(journal)?'recovery-needed':'failed');
    } finally {
        try {fs.rmSync(candidate,{force:true});}
        finally {fs.rmSync(lock,{force:true});}
    }
}
module.exports={update, smoke, selectors, switchCore, statusFile};
