'use strict';
const fs=require('fs');
const path=require('path');
const win=require('./winproc.cjs');
const {LEGACY_PORT:legacyPort}=require('./settings.cjs');

// Only counts leave PowerShell. Task arguments and Run values can contain secrets.
const startupAudit = String.raw`
$ErrorActionPreference='Stop'
$pattern='(?i)(?:^|[\\/])project_proxy_lab[\\/]|(?:watch|start)_lab_mihomo\.ps1\b'
$tasks=$null
$run=$null
try {
    $tasks=@(Get-ScheduledTask | Where-Object {
        $actions=@($_.Actions | Where-Object {
            ($_.Execute+' '+$_.Arguments+' '+$_.WorkingDirectory) -match $pattern
        })
        $actions.Count -gt 0
    }).Count
} catch { $tasks=$null }
try {
    $key=Get-Item -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $run=@($key.GetValueNames() | Where-Object { $key.GetValue($_) -match $pattern }).Count
} catch { $run=$null }
@{tasks=$tasks;run=$run} | ConvertTo-Json -Compress
`;

function compatibilityForward(output,targetPort){
    if(typeof output!=='string') return 'unknown';
    const rows=output.split(/\r?\n/).map(line=>line.trim().split(/\s+/))
        .filter(([host,port])=>['127.0.0.1','0.0.0.0','*'].includes(host) && port===String(legacyPort));
    if(!rows.length) return 'absent';
    const [[host,,target,port]]=rows;
    return rows.length===1 && host==='127.0.0.1' && target==='127.0.0.1' &&
        port===String(targetPort) && Number(targetPort)!==legacyPort ? 'matched' : 'unexpected';
}

async function auditLegacy(get,root,targetPort){
    const optional=async task=>{try {return await task();} catch {return null;}};
    const [processes,forward,startup]=await Promise.all([
        optional(()=>get.processesAsync()),
        optional(()=>get.runPsAsync('& "$env:SystemRoot/System32/netsh.exe" interface portproxy show v4tov4; if ($LASTEXITCODE) {throw "netsh"}',{timeout:8000})),
        optional(async()=>JSON.parse(await get.runPsAsync(startupAudit,{timeout:15000})))
    ]);
    const lab=root?path.win32.join(root,'_experiments','project_proxy_lab').toLowerCase():'';
    const core=lab?path.win32.join(lab,'bin','mihomo.exe'):'';
    const watcher=lab?path.win32.join(lab,'watch_lab_mihomo.ps1'):'';
    const count=value=>Number.isSafeInteger(value) && value>=0 ? value : null;
    const running=predicate=>Array.isArray(processes) ? processes.some(predicate) : null;
    return {
        coreRunning:core?running(p=>p.path?.toLowerCase()===core):null,
        watchdogRunning:watcher?running(p=>p.cmd?.toLowerCase().includes(watcher)):null,
        scheduledTasks:count(startup?.tasks), loginEntries:count(startup?.run),
        compatibilityForward:compatibilityForward(forward,targetPort)
    };
}
function usesLegacy(value){return new RegExp(`(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):${legacyPort}(?:\\b|/)`,'i').test(String(value||''));}
function safeTarget(value){if(!value)return'未设置';try{const u=new URL(value);return`${u.protocol}//${u.hostname}${u.port?':'+u.port:''}`;}catch{return usesLegacy(value)?`本机旧代理 :${legacyPort}`:'其它设置（未展示完整内容）';}}
async function audit(settings,deps={}){
    const get=deps.win||win;
    const root=settings.legacyWorkspace||'';
    const [system,gitHttp,gitHttps,env,connections,legacy]=await Promise.all([
        get.systemProxyAsync(),get.gitGlobalAsync('http.proxy'),get.gitGlobalAsync('https.proxy'),
        get.getEnvAsync('User'),get.netstatAsync(),auditLegacy(get,root,settings.mixedPort)
    ]);
    const current=[{id:'system',name:'Windows 系统代理',usesLegacy:usesLegacy(system?.server),target:system?.enable?safeTarget(system.server):'未开启'},
        {id:'git',name:'Git 全局代理',usesLegacy:usesLegacy(gitHttp)||usesLegacy(gitHttps),target:safeTarget(gitHttps||gitHttp)},
        {id:'env',name:'后续应用继承的用户代理',usesLegacy:Object.values(env).some(usesLegacy),target:Object.values(env).some(usesLegacy)?`旧代理 :${legacyPort}`:'未发现指向旧端口的用户代理'}];
    const clients=[...new Set(connections.filter(c=>c.remotePort===legacyPort&&/^(127\.0\.0\.1|::1)$/.test(c.remoteHost)&&c.state==='ESTABLISHED').map(c=>c.pid))];
    const services=[['gateway','AI Gateway / Gemini Adapter','00_Core_Infrastructure/ai_gateway'],['tailscale','Tailscale 转发与出口网关','00_Core_Infrastructure/private_network'],['download','Jackett / qBittorrent','_experiments/qbit_revive'],['entry','旧开发网络与登录入口','00_Core_Infrastructure/entrypoints']].map(([id,name,relative])=>({id,name,sourceExists:Boolean(root)&&(deps.exists||fs.existsSync)(path.join(root,relative)),state:'needs-check',detail:'尚未核对实际运行配置及真实请求，不能视为已迁移。'}));
    return{at:new Date().toISOString(),legacyPort,targetPort:Number(settings.mixedPort),changed:false,
        dependencies:current,activeLegacyClients:clients.length,services,legacy,
        steps:['保留旧代理配置及 Windows、Git、用户环境的原值；不要先关闭旧代理。','先在独立代理浏览器或单个应用试用新端口，验证真实请求。','分别核对 Gemini Adapter、AI Gateway、下载服务、Tailscale 与出口网关的配置和失败回退。','逐项迁移并记录真实请求结果；失败时按备份恢复该项。','所有消费者验收通过，并确认旧端口无剩余依赖后，再停用旧入口。'],
        message:'本次仅检查依赖并生成迁移顺序，没有修改旧业务链路。没有发现当前连接也不代表没有定时或后台消费者。'};
}
module.exports={audit,usesLegacy,safeTarget};
