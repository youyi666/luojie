'use strict';
// Historical retirement stopped the lab proxy and added a Windows loopback
// forward 127.0.0.1:17997 -> the new mixed-port. That forward has been
// reversed. --restore removes only that documented mapping.
// --retire keeps the old one-shot retirement path and must not be used
// when the lab proxy should own 17997 itself.
const fs = require('fs'), path = require('path');
const { execFileSync } = require('child_process');
const { PATHS, loadSettings, writeJson, readJson } = require('../src/settings.cjs');
const win = require('../src/winproc.cjs');
const { healthy, controller, tcpOpen } = require('../src/net.cjs');
const file = path.join(PATHS.state, 'legacy-retirement.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = v => `'${String(v).replace(/'/g, "''")}'`;
const LISTEN_HOST = '127.0.0.1';
const LISTEN_PORT = '17997';

function showPortproxy() {
    return execFileSync('netsh.exe', ['interface', 'portproxy', 'show', 'v4tov4'], { encoding: 'utf8', windowsHide: true });
}

function hasForward(mappings, connectPort) {
    const re = new RegExp('^\\s*' + LISTEN_HOST.replace(/\./g, '\\.') + '\\s+' + LISTEN_PORT + '\\s+127\\.0\\.0\\.1\\s+' + String(connectPort) + '\\s*$', 'm');
    return re.test(String(mappings || ''));
}

function deleteLegacyForward() {
    execFileSync('netsh.exe', ['interface', 'portproxy', 'delete', 'v4tov4', 'listenaddress=' + LISTEN_HOST, 'listenport=' + LISTEN_PORT], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
}

function restore() {
    const s = loadSettings();
    const connectPort = Number(s.mixedPort) || 17998;
    const previous = readJson(file, {});
    const before = showPortproxy();
    const present = hasForward(before, connectPort) || hasForward(before, 17998);
    if (present) deleteLegacyForward();
    const after = showPortproxy();
    if (hasForward(after, connectPort) || hasForward(after, 17998)) {
        throw new Error('Failed to remove the 127.0.0.1:17997 compatibility forward.');
    }
    writeJson(file, {
        ...previous,
        phase: 'restored',
        compatibilityForward: null,
        compatibilityForwardRemoved: true,
        restoredListen: LISTEN_HOST + ':' + LISTEN_PORT,
        removedTarget: '127.0.0.1:' + connectPort,
        restoredAt: new Date().toISOString()
    });
    return { phase: 'restored', deleted: present, listen: LISTEN_HOST + ':' + LISTEN_PORT };
}

async function worker(id) {
    const s = loadSettings();
    const oldRoot = path.join(s.legacyWorkspace, '_experiments', 'project_proxy_lab');
    const oldCore = path.join(oldRoot, 'bin', 'mihomo.exe');
    if (!fs.existsSync(oldCore)) throw new Error('Legacy core identity cannot be checked.');
    if (!await healthy(s) || !(await controller(s).call('GET','/configs')).tun?.enable) throw new Error('New full-computer gateway is not healthy.');
    const gate = await (await fetch('http://127.0.0.1:' + s.aiGuard.port + '/__adp_guard')).json();
    if (!gate.allowed) throw new Error('New AI exit is locked; legacy gateway has not been stopped.');
    const mappings = showPortproxy();
    if (mappings.split(/\r?\n/).some(l => /^\s*127\.0\.0\.1\s+17997\s/.test(l))) throw new Error('A pre-existing legacy-port forward must be reviewed first.');
    writeJson(file,{id,pid:process.pid,phase:'prepared',oldCore,newPort:s.mixedPort,previousMappings:mappings,at:new Date().toISOString()});
    let stopped = false, forwarding = false;
    try {
        await win.runPsAsync("$ErrorActionPreference='Stop';& " + q(path.join(oldRoot,'stop_lab_mihomo.ps1')) + " -IUnderstandThisDisconnectsActiveClients",{timeout:30000});
        stopped = true;
        execFileSync('netsh.exe',['interface','portproxy','add','v4tov4','listenaddress=127.0.0.1','listenport=17997','connectaddress=127.0.0.1','connectport=' + s.mixedPort],{windowsHide:true,encoding:'utf8',timeout:15000});
        forwarding = true;
        for(let i=0;i<40;i++){if(await tcpOpen(17997))break;await sleep(250);}
        const status = execFileSync('curl.exe',['--noproxy','','--proxy','http://127.0.0.1:17997','--max-time','20','--silent','--output','NUL','--write-out','%{http_code}','https://www.google.com/generate_204'],{encoding:'utf8',windowsHide:true,timeout:25000});
        if(status.trim()!=='204')throw new Error('Compatibility forward did not pass the connectivity check.');
        const all=await win.processesAsync();
        if(all.some(p=>p.path && p.path.toLowerCase()===oldCore.toLowerCase()||p.cmd.includes(path.join(oldRoot,'watch_lab_mihomo.ps1'))))throw new Error('A legacy process is still running.');
        writeJson(file,{...readJson(file,{}),phase:'retired',oldCoreStopped:true,watchdogStopped:true,compatibilityForward:{listen:'127.0.0.1:17997',target:'127.0.0.1:' + s.mixedPort},connectivityStatus:204,completedAt:new Date().toISOString()});
    } catch(e) {
        if(forwarding)try{deleteLegacyForward();}catch{}
        if(stopped)try{await win.runPsAsync('& ' + q(path.join(oldRoot,'start_lab_mihomo.ps1')),{timeout:60000});}catch{}
        writeJson(file,{...readJson(file,{}),phase:'failed',error:e.message});
        throw e;
    }
}

async function retire() {
    const id=require('crypto').randomUUID();
    const pid=await win.startIndependent(process.execPath,[__filename,'--worker',id],PATHS.root);
    for(let i=0;i<150;i++){
        const result=readJson(file,{});
        if(result.id===id&&['retired','failed'].includes(result.phase)){console.log(JSON.stringify(result));if(result.phase==='failed')process.exitCode=1;return;}
        await sleep(500);
    }
    throw new Error('Worker ' + pid + ' still running; check data/state/legacy-retirement.json.');
}

async function main(){
    const action = process.argv[2];
    if (action === '--worker') return worker(process.argv[3]);
    if (action === '--restore') {
        const result = restore();
        console.log(JSON.stringify(result));
        return;
    }
    if (action === '--retire') return retire();
    console.error('Usage: node scripts/retire-legacy.cjs --restore | --retire');
    console.error('Default is no longer retirement. Use --restore to remove only the documented 127.0.0.1:17997 compatibility forward; --retire is the old one-shot retirement and will stop the lab proxy.');
    process.exitCode = 1;
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
